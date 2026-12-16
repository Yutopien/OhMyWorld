import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain';
import { JsonStorageBackend } from '@deepseek-ai/dsh-storage-json';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RoomOperations } from '../../src/application';
import { PromptExperiment } from '../../src/application/prompt-experiment';
import type { RoundtableModelRequest } from '../../src/runtime';
import { RoomMessageBus } from '../../src/bus';
import { ROOM_HOST_PATH } from '../../src/contracts/room-actions';
import { roomPhase } from '../../src/contracts';
import type { RoomDashboardEntry, RoomAction, RoomChangePoll, RoomCreateSettings, RoomHostRequest, RoomHostResult, RoomQuery, RoomSkillOption } from '../../src/contracts';
import type { RoomApprovalView, RoomReadView, RoomReportDetailView, RoomTimelineEventView } from '../../src/contracts/room-views';
import { ApprovalManager, BudgetMonitor, RoomSetup, TaskManager, TemplateCatalog } from '../../src/domain';
import { artifactObjectPath, storeArtifact } from '../../src/domain/ArtifactRegistry';
import { registerRoomEndpoints, RoomEndpoints } from '../../src/host-api/room-endpoints';
import type { RoomHostPorts, RoomWebContext } from '../../src/host-api';
import { templateStorageSpec, templateStore } from '../../src/host-api/template-store';
import { MailboxReconciliation, RecoveryCoordinator } from '../../src/recovery';
import { RunLedger } from '../../src/storage';
import type { LedgerMessageDraft } from '../../src/storage';
import type { AgentRecord, RoomRecord, TaskRecord } from '../../src/types';
import { RoomReadModels } from '../../src/views/room-read-models';

const owner = { userId: 'owner' };
const guest = { userId: 'guest' };
const main = { roomId: 'room-a', runId: 'run-a' };
const other = { roomId: 'room-b', runId: 'run-b' };
const thirdRoomId = 'room-c';
const workerId = 'writer';
const reviewerId = 'reviewer';
const epoch = 1_800_000_000_000;
const cleanups: (() => void | Promise<void>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function member(id: string, roomId = main.roomId, options: Partial<AgentRecord> = {}): AgentRecord {
  return {
    agentId: id, roomId, sessionId: id, name: id, role: '执行', lifecycle: 'resident', inRoster: true, status: 'active',
    promptProfile: {}, provider: 'channel', model: 'model', tools: {}, skills: [], exitGate: 'none', ...options,
  };
}

function task(id: string, options: Partial<TaskRecord> = {}): TaskRecord {
  return {
    ...main, taskId: id, title: id, objective: '核对交付材料', acceptance: [], writeScope: [], dependsOn: [],
    status: 'pending', attempt: 1, retryCount: 0, reworkCount: 0, taskVersion: 1, priority: 'normal',
    createdBy: main.roomId, createdAt: epoch, updatedAt: epoch, ...options,
  };
}

function unwrap<T>(result: RoomHostResult<unknown>): T {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.value as T;
}

describe('实验台 Host', () => {
  const query = { type: 'experimentSteps', agentId: workerId } as const;
  const turn = (text: string) => [
    { type: 'turn/start', data: { turn: 4 } },
    { type: 'user/message', data: { source: { kind: 'multiagent-room', roomId: main.roomId }, content: [{ type: 'text', text }] } },
    { type: 'user/message', data: { source: { kind: 'runtime-context', form: 'snapshot' }, content: [{ type: 'text', text: '内部环境' }] } },
    { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '原结果' }] } } },
    { type: 'turn/end', data: { turn: 4 } },
  ];
  const request = (stepId: string, prompts = ['甲', '乙']) => ({ roomId: main.roomId, operation: 'action',
    action: { type: 'experiment', agentId: workerId, expectedPromptVersion: 1, stepId, prompts } } as const);
  type Steps = { steps: { id: string; text: string }[] };

  it('重读同一成员的已结束回合，隔离原始数据并仅结算每次模型调用的末份用量', async () => {
    const f = await fixture();
    const input = '任务派发与上游路径 manifest.json';
    f.lab.events.mockResolvedValue([...turn(input), ...turn('未结束').slice(0, -1)]);
    const { steps } = await f.query<Steps>(query);
    expect(steps.map(step => step.text)).toEqual([input]);
    const before = f.ledger.list('tasks');
    const result = await f.send(request(steps[0]!.id));
    expect(result).toMatchObject({ ok: true, value: { results: [{ text: '实验输出', tokens: 128 }, { text: '实验输出', tokens: 128 }] } });
    expect(f.lab.events.mock.calls).toEqual([[workerId], [workerId]]);
    const calls = f.lab.stream.mock.calls.map(([call]) => call);
    expect(calls).toHaveLength(2);
    for (const [index, call] of calls.entries()) {
      expect(call.system).toContain('主管模式\n\n' + (index ? '乙' : '甲'));
      expect(call.messages).toEqual([{ role: 'user', content: [{ type: 'text', text: input }] }]);
      expect(call).not.toHaveProperty('tools');
    }
    expect(f.ledger.list('tasks')).toEqual(before);
    expect(f.nativeMessage).not.toHaveBeenCalled();
    const audit = f.ledger.list('audit').filter(row => row.action === 'experiment/usage');
    expect(audit).toHaveLength(2);
    expect(audit[0]?.detail).toMatchObject({ inputTokens: 120, cacheReadTokens: 20, outputTokens: 8 });
    expect(JSON.stringify(audit)).not.toMatch(/实验输出|任务派发|甲|乙/);
    expect(f.lab.budget.refreshRoom).toHaveBeenCalledTimes(2);
  });

  it('拒绝越权、过期、变更输入和重复提交，第二次预算拒绝后不再请求模型', async () => {
    const f = await fixture();
    for (const [roomId, user] of [[other.roomId, owner], [main.roomId, guest]] as const) {
      expect(await f.send({ roomId, operation: 'query', query }, user)).toMatchObject({ ok: false });
    }
    expect(f.lab.events).not.toHaveBeenCalled();
    f.lab.events.mockResolvedValue(turn('原始'));
    const id = (await f.query<Steps>(query)).steps[0]!.id;
    const req = request(id);
    for (const prompts of [[], ['甲', '甲'], ['甲', '乙', '丙']]) expect(await f.send(request(id, prompts))).toMatchObject({ ok: false });
    expect(await f.send({ ...req, action: { ...req.action, expectedPromptVersion: 2 } })).toMatchObject({ ok: false });
    f.lab.events.mockResolvedValueOnce(turn('已变更'));
    expect(await f.send(req)).toMatchObject({ ok: false });
    const entered = barrier(), release = barrier();
    f.lab.budget.admitRoomRequest.mockImplementationOnce(async () => { entered.resolve(); await release.promise; })
      .mockRejectedValueOnce(new Error('已熔断'));
    const first = f.send(req);
    await entered.promise;
    expect(await f.send(req)).toMatchObject({ ok: false, error: { code: 'room/busy' } });
    release.resolve();
    expect(await first).toMatchObject({ ok: false });
    expect(f.lab.stream).toHaveBeenCalledTimes(1);
    expect(await f.send(request(id, ['甲']))).toMatchObject({ ok: true });
    await f.ledger.put('agents', { ...f.ledger.get('agents', workerId)!, status: 'archived' });
    expect(await f.send(req)).toMatchObject({ ok: false });
    expect(f.lab.stream).toHaveBeenCalledTimes(2);
  });
});

function barrier() {
  let resolve = () => {};
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

async function fixture(executionMode: 'approval-required' | 'autonomous' = 'autonomous', durableTemplates = false, gitWorktrees = false) {
  const workspace = await mkdtemp(join(tmpdir(), 'room-host-'));
  cleanups.push(() => rm(workspace, { recursive: true, force: true }));
  const backend = new JsonStorageBackend(join(workspace, 'ledger'));
  cleanups.push(() => backend.close());
  let publicationGate: { entered(): void; release: Promise<void> } | undefined;
  const open: JsonStorageBackend['kv']['open'] = async descriptor => {
    const store = await backend.kv.open(descriptor);
    const put = store.putRecord.bind(store);
    store.putRecord = async (table, key, value) => {
      await put(table, key, value);
      if (table !== 'tasks' || !publicationGate) return;
      const gate = publicationGate;
      publicationGate = undefined;
      gate.entered();
      await gate.release;
    };
    return store;
  };
  const storageContext = { emit: vi.fn(), logger: { warn: vi.fn() }, storage: { backend: { get: () => ({ kv: { open } }) } } };
  const facility = new DomainFacility(storageContext as unknown as ConstructorParameters<typeof DomainFacility>[0], { backend: 'json' });
  const ledger = await RunLedger.open(facility);
  cleanups.push(() => ledger.close());
  const room = (roomId: string, limit: number): RoomRecord => ({
    roomId, title: '同名房间', mode: 'supervisor', status: 'active', configSnapshot: { configVersion: 1, workingDirectory: workspace, executionMode, ...(gitWorktrees && { gitWorktrees }) },
    lastEventSeq: 20, budget: { limit, policy: 'alert' }, createdAt: epoch, updatedAt: epoch,
  });
  await ledger.transaction(tx => {
    for (const [scope, limit] of [[main, 1000], [other, 2000]] as const) {
      tx.put('rooms', room(scope.roomId, limit));
      tx.put('runs', { ...scope, mode: 'supervisor', status: 'running', configVersion: 1, planVersion: 0, activeGateCount: 0, updatedAt: epoch });
      tx.put('agents', member(scope.roomId, scope.roomId));
    }
    tx.put('agents', member(workerId, main.roomId, { parentAgentId: main.roomId, currentTaskId: 'manual-check', exitGate: 'user' }));
    tx.put('agents', member(reviewerId, main.roomId, { parentAgentId: main.roomId }));
    tx.put('agents', member('temporary', main.roomId, { parentAgentId: workerId, lifecycle: 'temporary', inRoster: false, status: 'archived' }));
  });
  const bus = new RoomMessageBus({ ledger, startupReconciliation: true,
    runtime: { forDelivery: async () => { throw new Error('测试不触发原生投递'); } },
    authorize: () => true, systemBinding: () => undefined, dispatchCommitted: () => false,
    canReadReport: (roomId, userId) => roomId === main.roomId && userId === owner.userId,
    buildContext: message => message.content, readSenderTurn: () => undefined, now: () => epoch,
  });
  cleanups.push(() => bus.close());
  const tasks = new TaskManager({ ledger, appendAssignment: bus.append.bind(bus), now: () => epoch });
  const approvals = new ApprovalManager({ ledger, tasks, now: () => epoch });
  const nativeArchive = vi.fn(async (_member: AgentRecord) => {});
  const nativeStop = vi.fn(async (_member: AgentRecord) => {});
  const nativeClear = vi.fn(async (_member: AgentRecord) => {});
  const nativeRestore = vi.fn(async (_member: AgentRecord) => true);
  const nativeMessage = vi.fn(async (_member: AgentRecord, _text: string, _mode: 'chat' | 'steer') => {});
  const coordinator = {
    startPipeline: async () => { throw new Error('未启动流水线'); },
    onApprovalDecided: vi.fn(async () => ({ dispatched: [], reviewed: [] })),
    reconcile: vi.fn(async () => ({ dispatched: [], reviewed: [] })),
    releaseTemporary: async () => false, withSchedulingLock: async <T>(_roomId: string, work: () => Promise<T>) => work(),
    recoverReadiness: async () => {}, bindFailureHandler: () => () => {},
  };
  const monitor = new BudgetMonitor({ ledger, readUsage: async () => undefined, stop: async () => {} });
  const resolveRole = vi.fn(async (_room: RoomRecord, templateId: string) => templateId === 'arch'
    ? { role: 'architect', rolePrompt: '设计架构', skills: ['office', 'office-docx'] } : undefined);
  const decideDebate = vi.fn(async () => {});
  const decideRoundtable = vi.fn(async (_roomId: string, _userId: string, _decision: 'continue' | 'finish') => false);
  const durable = durableTemplates ? templateStore(await facility.open(templateStorageSpec), vi.fn()) : undefined;
  if (durable) cleanups.push(durable.close);
  const templates = new TemplateCatalog({ store: durable?.store ?? { list: () => [], put: () => {}, remove: () => {} }, validatePipeline: () => [] });
  const validateModel = vi.fn<ConstructorParameters<typeof RoomSetup>[0]['validateModel']>();
  const setup = new RoomSetup({ ledger, catalog: templates, validateModel, validatePipeline: () => [], now: () => epoch });
  const operations: RoomOperations = new RoomOperations({ ledger, now: () => epoch,
    budget: { monitor, authorize: request => request.userId === owner.userId },
    users: { ledger, tasks, approvals, reports: bus, coordinator, directMessage: nativeMessage, resolveRole,
      debate: { decide: decideDebate }, roundtableScheduling: { decide: decideRoundtable }, validateModel: model => setup.validateModel(model),
      members: {
        create: async () => { throw new Error('该用例未装配原生建员'); },
        async remove(roomId, actor, input) {
          const member = ledger.get('agents', input.agentId);
          const successor = input.mode === 'reassign' ? ledger.get('agents', input.reassignToAgentId) : undefined;
          if (!member || member.roomId !== roomId) throw new Error('缺少待移除成员');
          await operations.disposeMemberTasks(member, successor ? { mode: 'reassign', successor } : { mode: 'terminate' }, actor);
          return ledger.put('agents', { ...member, status: 'archived', inRoster: false });
        },
        updateConfig: async () => { throw new Error('该用例未调用成员角色设置'); },
      },
      rename: async (_roomId, text) => text.trim(),
    },
    lifecycle: { ledger, approvals, authorize: request => request.userId === owner.userId,
      runtime: { archive: nativeArchive, restore: nativeRestore, stop: nativeStop, clearQueue: nativeClear, release: async () => {} } },
  });
  const mailbox = new MailboxReconciliation({ ledger, now: () => epoch });
  const recovery = new RecoveryCoordinator({ ledger, coordinator, approvals, tasks, operations, mailbox,
    authorize: (roomId, actor) => roomId === main.roomId && actor.source === 'user' && actor.userId === owner.userId,
    sessions: { read: async sessionId => sessionId === reviewerId ? { header: {}, events: [
      { type: 'tool/result', data: { turn: 9, toolCallId: 'not-started-call', code: 'TOOL_NOT_STARTED' } },
    ] } : undefined }, runtime: { forDelivery: async () => { throw new Error('测试不触发原生投递'); },
      continueExecution: async () => ({ turn: '10' }) }, now: () => epoch,
  });
  const views = new RoomReadModels({ ledger,
    readActivity: agent => agent.agentId === workerId ? { activity: 'waiting_input', lastActivityAt: epoch + 6 } : 'idle',
    readSession: async sessionId => sessionId === workerId
      ? [{ type: 'assistant/message', seq: 7, timestamp: epoch + 5, messageId: 'native-source' }] : [],
  });
  const resolveSession = vi.fn<RoomHostPorts['resolveSession']>(async (user, roomId) => user.userId === owner.userId ||
    (user.userId === guest.userId && roomId === other.roomId)
    ? { sessionId: roomId, agentId: roomId, workspace, sandbox: 'workspace-write', title: '同名房间' } : undefined);
  const listSkills = vi.fn<NonNullable<RoomHostPorts['listSkills']>>(async () => [
    { name: 'office', description: '处理办公文件', whenToUse: '办公文档', modelInvocable: true },
    { name: 'user-guide', description: '用户命令', modelInvocable: false },
  ]);
  const events = vi.fn(async (_id: string): Promise<unknown[]> => []);
  const stream = vi.fn(function* (_request: RoundtableModelRequest) {
    yield { type: 'usage', usage: { inputTokens: 111, outputTokens: 7 } };
    yield { type: 'usage', usage: { inputTokens: 120, cacheReadTokens: 20, outputTokens: 8 } };
    yield { type: 'block-end', block: { type: 'text', text: '实验输出' } };
    yield { type: 'finish', reason: { kind: 'stop' } };
  });
  const budget = { admitRoomRequest: vi.fn(async (_id: string) => {}), refreshRoom: vi.fn(async (_id: string) => {}) };
  const experiment = new PromptExperiment({ ledger, events, budget, signal: new AbortController().signal,
    modePrompt: { supervisor: '主管模式', pipeline: '流水线', roundtable: '圆桌', debate: '辩论' },
    async *stream(request) { yield* stream(request); },
  });
  const endpoints = new RoomEndpoints({ ledger, views, operations, templates, setup, recovery, resolveSession, listSkills, experiment,
    isAgentBusy: id => id === workerId });
  cleanups.push(() => endpoints.close());
  return {
    ledger, approvals, endpoints, coordinator, nativeArchive, nativeRestore, nativeMessage, nativeStop, nativeClear, resolveSession,
    listSkills, resolveRole, workspace, decideRoundtable, decideDebate, validateModel, lab: { events, stream, budget },
    holdPublication() {
      const entered = barrier();
      const release = barrier();
      publicationGate = { entered: entered.resolve, release: release.promise };
      cleanups.push(release.resolve);
      return { entered: entered.promise, release: release.resolve };
    },
    send: (request: RoomHostRequest, user = owner) => endpoints.handle(user, request),
    query: <T>(query: RoomQuery, roomId = main.roomId) => endpoints.handle(owner, { roomId, operation: 'query', query }).then(unwrap<T>),
    action: (action: RoomAction, roomId = main.roomId) => endpoints.handle(owner, { roomId, operation: 'action', action }),
    poll: (cursor?: RoomChangePoll['cursor'], roomId = main.roomId) => endpoints.handle(owner, {
      roomId, operation: 'changes', ...(cursor === undefined ? {} : { cursor }),
    }).then(unwrap<RoomChangePoll>),
  };
}

const rootModel = { source: 'model', agentId: main.roomId, senderTurn: '1' } as const;
const itemDraft = {
  localId: 'prepare', parentLocalId: null, title: '准备资料', objective: '整理可核验的材料',
  acceptance: ['资料齐全'], execution: 'existing-member', assigneeId: workerId, writeScope: ['delivery.txt'],
  dependsOn: [], priority: 'normal',
};
const draft = { summary: '先完成资料，再复核', tasks: [itemDraft,
  { ...itemDraft, localId: 'review', parentLocalId: 'prepare', title: '复核资料', assigneeId: reviewerId, dependsOn: ['prepare'] }] };

function assignment(messageId: string, taskId: string, targetId = workerId): LedgerMessageDraft {
  return { ...main, messageId, taskId, taskVersion: 1, from: main.roomId, to: targetId, targetId, kind: 'task_assign',
    content: '内部任务指令', status: 'suspended', idempotencyKey: messageId, attempt: 1, createdAt: epoch,
    senderSessionId: main.roomId, deliveryMode: 'barrier', deliveryIntent: 'dispatch', suspendedAt: epoch, suspendReason: 'room_terminated',
  };
}

const forbidden = { ok: false, error: { code: 'room/forbidden' } };

it('产物列表限定房间和运行，校验不接受客户端路径、其他房间或未授权访问', async () => {
  const f = await fixture();
  const row = { ...main, artifactId: 'a'.repeat(64), subjectType: 'task', subjectId: 'report', attempt: 1,
    source: 'result.txt', historyPath: `.multiagent/artifacts/${main.runId}/report/history/task/1/${'b'.repeat(64)}/files/0/result.txt`,
    sha256: 'c'.repeat(64), size: 3, createdAt: epoch } as const;
  const foreign = { ...row, ...other, artifactId: 'd'.repeat(64) };
  const mixed = { ...row, runId: other.runId, artifactId: 'e'.repeat(64) };
  await f.ledger.transaction(tx => { for (const item of [row, foreign, mixed]) tx.put('artifacts', item); });
  expect(await f.query({ type: 'artifacts' })).toEqual([row]);
  const request = { roomId: main.roomId, operation: 'query', query: { type: 'verifyArtifact', artifactId: row.artifactId } } as const;
  expect(await f.send(request, guest)).toMatchObject(forbidden);
  expect(await f.query(request.query)).toBe('missing');
  for (const artifactId of [foreign.artifactId, mixed.artifactId, 'unknown']) {
    expect(await f.send({ ...request, query: { ...request.query, artifactId } })).toMatchObject(forbidden);
  }
  expect(await f.send({ ...request, query: { ...request.query, path: '../other' } } as RoomHostRequest))
    .toMatchObject({ ok: false, error: { code: 'room/invalid-request' } });
});

it('同工作区两房复用相同内容对象，访问权和历史副本核验仍按房间隔离', async () => {
  const f = await fixture();
  const bytes = Buffer.from('相同的交付内容');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const register = async (scope: typeof main) => {
    const row = { ...scope, artifactId: createHash('sha256').update(scope.roomId).digest('hex'),
      subjectType: 'task', subjectId: 'report', attempt: 1, source: 'result.txt', sha256, size: bytes.length, createdAt: epoch,
      historyPath: `.multiagent/artifacts/${scope.runId}/report/history/task/1/${'b'.repeat(64)}/files/0/result.txt` } as const;
    const path = join(f.workspace, row.historyPath);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, bytes);
    storeArtifact(f.workspace, row);
    await f.ledger.put('artifacts', row);
    return row;
  };
  const a = await register(main);
  const b = await register(other);
  const check = (roomId: string, artifactId: string, user = owner) =>
    f.send({ roomId, operation: 'query', query: { type: 'verifyArtifact', artifactId } }, user);
  expect(unwrap(await check(main.roomId, a.artifactId))).toBe('verified');
  expect(unwrap(await check(other.roomId, b.artifactId, guest))).toBe('verified');
  expect(unwrap(await f.send({ roomId: other.roomId, operation: 'query', query: { type: 'artifacts' } }, guest))).toEqual([b]);
  expect(await check(other.roomId, a.artifactId, guest)).toMatchObject(forbidden);
  expect(await check(main.roomId, a.artifactId, guest)).toMatchObject(forbidden);
  expect(await check(main.roomId, b.artifactId)).toMatchObject(forbidden);
  await writeFile(join(f.workspace, a.historyPath), Buffer.alloc(bytes.length));
  expect(unwrap(await check(main.roomId, a.artifactId))).toBe('corrupt');
  expect(unwrap(await check(other.roomId, b.artifactId, guest))).toBe('verified');
  // 复原 A 的历史，再单独破坏共用对象，区分两种故障的影响范围。
  await writeFile(join(f.workspace, a.historyPath), bytes);
  expect(unwrap(await check(main.roomId, a.artifactId))).toBe('verified');
  await writeFile(join(f.workspace, artifactObjectPath(sha256)), Buffer.alloc(bytes.length));
  expect(unwrap(await check(main.roomId, a.artifactId))).toBe('corrupt');
  expect(unwrap(await check(other.roomId, b.artifactId, guest))).toBe('corrupt');
  expect(await check(other.roomId, a.artifactId, guest)).toMatchObject(forbidden);
});

it('摘要和原文先核验根会话，拒绝任意路径、额外身份和多引用', async () => {
  const f = await fixture();
  const ref = `[Ref: m${'a'.repeat(24)}]`;
  const request = { roomId: main.roomId, operation: 'query', query: { type: 'recall', ref } } as const;
  expect(await f.send(request, guest)).toMatchObject(forbidden);
  expect(await f.send({ ...request, query: { type: 'memory' } }, guest)).toMatchObject(forbidden);
  for (const query of [{ type: 'recall', ref: '../etc' }, { type: 'recall', ref: ref + ref },
    { type: 'recall', ref, agentId: workerId }, { type: 'memory', roomId: other.roomId }]) {
    expect(await f.endpoints.handle(owner, { ...request, query })).toMatchObject({ ok: false, error: { code: 'room/invalid-request' } });
  }
  expect(await f.send(request)).toMatchObject({ ok: false, error: { code: 'room/recall-unavailable' } });
});

describe('跨房间只读大厅', () => {
  const request = { roomId: main.roomId, operation: 'query', query: { type: 'dashboard' } } as const;

  it('只聚合名单、运行和待审批，区分四桶总量、零与未知，不读取轨迹', async () => {
    const f = await fixture();
    await f.ledger.update('rooms', main.roomId, row => ({ ...row, mode: 'roundtable', tokenUsage: {
      uncachedInputTokens: 1, cacheReadTokens: 2, cacheWriteTokens: 4, outputTokens: 8,
    } }));
    const card = { ...main, gateType: 'plan_approval', subjectType: 'plan', subjectId: 'plan', requestedBy: workerId,
      outputDigest: 'private', status: 'pending', createdAt: epoch } as const;
    await f.ledger.transaction(tx => {
      tx.put('approvals', { ...card, approvalId: 'plan', downstreamRefs: [] });
      tx.put('approvals', { ...card, approvalId: 'node', downstreamRefs: [], gateType: 'node_exit', subjectType: 'agent',
        subjectId: workerId, taskId: 'task', attempt: 1 });
      tx.put('approvals', { ...card, approvalId: 'closed', downstreamRefs: [], status: 'approved' });
      tx.put('approvals', { ...card, approvalId: 'foreign', downstreamRefs: [], runId: other.runId });
    });
    const detail = await f.query<RoomReadView>({ type: 'room' });
    const list = vi.spyOn(f.ledger, 'list');
    const rows = await f.query<RoomDashboardEntry[]>(request.query);
    expect(list.mock.calls.map(([table]) => table).sort()).toEqual(['agents', 'approvals', 'rooms', 'runs']);
    expect(rows).toEqual(expect.arrayContaining([
      { roomId: main.roomId, title: '同名房间', mode: 'roundtable', status: 'active', phase: '等待输入', memberCount: 3,
        tokens: 15, approvals: [{ approvalId: 'node', kind: 'node_exit', createdAt: epoch },
          { approvalId: 'plan', kind: 'plan_approval', createdAt: epoch }] },
      { roomId: other.roomId, title: '同名房间', mode: 'supervisor', status: 'active', phase: '运行中', memberCount: 1,
        tokens: null, approvals: [] },
    ]));
    expect(roomPhase(detail)).toBe('等待输入');
    expect(roomPhase({ ...detail, roundtableWaiting: true })).toBe('等待轮次决定');
    expect(detail.pendingApprovalCount).toBe(2);
    await f.ledger.update('rooms', other.roomId, row => ({ ...row, status: 'archived', tokenUsage: {
      uncachedInputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0,
    } }));
    expect(unwrap(await f.send({ ...request, roomId: other.roomId }, guest))).toEqual([
      expect.objectContaining({ roomId: other.roomId, phase: '已归档', tokens: 0 }),
    ]);
  });

  it('仅已授权的已建房间可发起，逐根会话限并发核验并跳过失败或错配项', async () => {
    const f = await fixture();
    expect(await f.send(request, guest)).toMatchObject(forbidden);
    expect(await f.send({ ...request, roomId: thirdRoomId })).toMatchObject(forbidden);
    const source = f.ledger.get('rooms', main.roomId)!;
    await f.ledger.transaction(tx => {
      for (let i = 0; i < 9; i++) tx.put('rooms', { ...source, roomId: `hidden-${i}` });
    });
    let active = 0;
    let peak = 0;
    f.resolveSession.mockClear().mockImplementation(async (_, roomId) => {
      peak = Math.max(peak, ++active);
      await Promise.resolve();
      active--;
      if (roomId === 'hidden-0') throw new Error('不可读');
      if (roomId === 'hidden-1') return undefined;
      return { sessionId: roomId === 'hidden-2' ? main.roomId : roomId, sandbox: 'read-only',
        workspace: roomId === 'hidden-2' || !roomId.startsWith('hidden-') ? f.workspace : 'elsewhere' };
    });
    const rows = await f.query<RoomDashboardEntry[]>(request.query);
    expect(rows.map(row => row.roomId).sort()).toEqual([main.roomId, other.roomId]);
    expect(f.resolveSession).toHaveBeenCalledTimes(11);
    expect(f.resolveSession.mock.calls.every(([user, , access]) => user === owner && access === 'read')).toBe(true);
    expect(peak).toBe(4);
  });
});

it('圆桌轮次决定只接受已授权用户与明确的继续或结束操作', async () => {
  const f = await fixture();
  const action = { type: 'roundtableDecision', decision: 'finish' } as const;
  expect(await f.action(action)).toMatchObject({ ok: false, error: { code: 'room/lifecycle-conflict' } });
  expect(f.decideRoundtable).not.toHaveBeenCalled();
  await f.ledger.update('rooms', main.roomId, row => ({ ...row, mode: 'roundtable' }));
  expect(await f.send({ roomId: main.roomId, operation: 'action', action }, guest)).toMatchObject(forbidden);
  expect(await f.endpoints.handle(owner, { roomId: main.roomId, operation: 'action',
    action: { type: 'roundtableDecision', decision: 'skip' } })).toMatchObject({ ok: false, error: { code: 'room/invalid-request' } });
  expect(f.decideRoundtable).not.toHaveBeenCalled();
  expect(await f.action(action)).toMatchObject({ ok: false, error: { code: 'room/lifecycle-conflict' } });
  f.decideRoundtable.mockResolvedValueOnce(true);
  expect(await f.action({ type: 'roundtableDecision', decision: 'continue' })).toEqual({ ok: true, value: { accepted: true } });
  expect(f.decideRoundtable.mock.calls).toEqual([[main.roomId, owner.userId, 'finish'], [main.roomId, owner.userId, 'continue']]);
});

describe('v0.2.1 技能目录与临时角色', () => {
  it('只读根 Session 的技能目录，合并本房间失效技能并拒绝越权查询', async () => {
    const f = await fixture();
    await f.ledger.put('agents', member(workerId, main.roomId, { parentAgentId: main.roomId, skills: ['office', 'retired-skill'] }));
    await f.ledger.put('agents', member(reviewerId, main.roomId, { parentAgentId: main.roomId, skills: ['retired-skill'] }));
    await f.ledger.put('agents', member(other.roomId, other.roomId, { skills: ['private-skill'] }));
    const members = f.ledger.list('agents');
    const cursor = await f.poll();
    f.resolveSession.mockResolvedValueOnce({ sessionId: main.roomId, workspace: f.workspace, sandbox: 'read-only' });
    expect(await f.query<RoomSkillOption[]>({ type: 'skills' })).toEqual([
      { name: 'office', description: '处理办公文件', whenToUse: '办公文档', modelInvocable: true, installed: true },
      { name: 'user-guide', description: '用户命令', modelInvocable: false, installed: true },
      { name: 'retired-skill', description: '', modelInvocable: false, installed: false },
    ]);
    expect(f.resolveSession).toHaveBeenCalledWith(owner, main.roomId, 'read');
    expect(f.listSkills).toHaveBeenCalledExactlyOnceWith({ sessionId: main.roomId, workspace: f.workspace, sandbox: 'read-only' });
    const request = { roomId: main.roomId, operation: 'query', query: { type: 'skills' } } as const;
    expect(await f.endpoints.handle(undefined, request)).toMatchObject(forbidden);
    expect(await f.send(request, guest)).toMatchObject(forbidden);
    expect(f.listSkills).toHaveBeenCalledTimes(1);
    expect(f.ledger.list('agents')).toEqual(members);
    expect(await f.poll(cursor.cursor)).toEqual({ cursor: cursor.cursor, changed: false });
  });

  it('建房前仅查询原生目录，不创建房间或 Agent', async () => {
    const f = await fixture();
    expect(await f.query<RoomSkillOption[]>({ type: 'skills' }, thirdRoomId)).toHaveLength(2);
    expect(f.resolveSession).toHaveBeenCalledWith(owner, thirdRoomId, 'create');
    expect(f.listSkills).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sessionId: thirdRoomId, workspace: f.workspace }));
    expect(f.ledger.get('rooms', thirdRoomId)).toBeUndefined();
    expect(f.ledger.get('agents', thirdRoomId)).toBeUndefined();
  });

  it('任务表单显式选角色时复制技能，即使覆盖提示词也保留技能', async () => {
    const f = await fixture();
    const draft: Extract<RoomAction, { type: 'createTask' }>['input'] = {
      title: '核对', objective: '核对架构', execution: 'temporary-agent',
      acceptance: [], writeScope: [], dependsOn: [], priority: 'normal',
    };
    const selected = unwrap<{ taskId: string }>(await f.action({ type: 'createTask', runId: main.runId,
      input: { ...draft, temporaryRoleTemplateId: 'arch', temporaryRolePrompt: '复核设计稿' },
    }));
    const custom = unwrap<{ taskId: string }>(await f.action({ type: 'createTask', runId: main.runId,
      input: { ...draft, temporaryRolePrompt: '自定义执行者' },
    }));
    expect(f.ledger.get('tasks', selected.taskId)).toMatchObject({ temporaryRolePrompt: '复核设计稿', temporaryRoleSkills: ['office', 'office-docx'] });
    expect(f.ledger.get('tasks', custom.taskId)).not.toHaveProperty('temporaryRoleSkills');
    expect(f.resolveRole).toHaveBeenCalledTimes(1);
  });
});

describe('Task 8.2 房间 Host 接口', () => {
  it('隔离同工作区同名房间的预算、任务、写入、审批和轮询，并拒绝伪造来源', async () => {
    const f = await fixture();
    await f.ledger.put('tasks', task('only-a'));
    await f.ledger.put('tasks', task('only-b', other));
    const [roomA, roomB] = await Promise.all([f.query<RoomReadView>({ type: 'room' }), f.query<RoomReadView>({ type: 'room' }, other.roomId)]);
    expect(roomA).toMatchObject({ roomId: main.roomId, title: '同名房间', budget: { limit: 1000 }, runs: [{ tasks: [{ taskId: 'only-a' }] }] });
    expect(roomB).toMatchObject({ roomId: other.roomId, title: '同名房间', budget: { limit: 2000 }, runs: [{ tasks: [{ taskId: 'only-b' }] }] });

    const cursor = (await f.poll()).cursor;
    expect(await f.send({ roomId: main.roomId, operation: 'query', query: { type: 'room' } }, guest)).toMatchObject(forbidden);
    expect(await f.send({ roomId: main.roomId, operation: 'action', action: { type: 'rename', title: '越权写入' } }, guest)).toMatchObject(forbidden);
    expect(await f.send({ roomId: main.roomId, operation: 'action', action: { type: 'approve', runId: main.runId, approvalId: 'foreign' } }, guest))
      .toMatchObject(forbidden);
    expect(await f.send({ roomId: main.roomId, operation: 'changes', cursor }, guest)).toMatchObject(forbidden);
    expect(await f.send({ roomId: other.roomId, operation: 'action', action: { type: 'approve', runId: main.runId, approvalId: 'foreign' } }, guest))
      .toMatchObject(forbidden);
    expect(await f.send({ roomId: other.roomId, operation: 'query', query: { type: 'approvals', filter: { runId: main.runId } } }, guest))
      .toMatchObject(forbidden);
    expect(await f.action({ type: 'steer', agentId: other.roomId, text: '越权写入' })).toMatchObject(forbidden);
    expect(await f.endpoints.handle(undefined, { roomId: main.roomId, operation: 'query', query: { type: 'room' } })).toMatchObject(forbidden);
    expect(await f.endpoints.handle(owner, { roomId: main.roomId, operation: 'action', userId: 'guest',
      action: { type: 'rename', title: '伪造用户', actor: { source: 'model' } } }))
      .toMatchObject({ ok: false, error: { code: 'room/invalid-request' } });
    expect((await f.poll(cursor)).changed).toBe(false);
    unwrap(await f.action({ type: 'rename', title: '  已核验标题  ' }, other.roomId));
    expect(await f.poll(cursor)).toEqual({ changed: false, cursor });
    expect(f.ledger.get('rooms', main.roomId)?.title).toBe('同名房间');
    expect(f.ledger.get('rooms', other.roomId)?.title).toBe('已核验标题');
    unwrap(await f.action({ type: 'create', settings: { mode: 'roundtable', model: { provider: 'channel', model: 'model' },
      budget: { policy: 'alert', limit: 3500 } } }, thirdRoomId));
    expect(f.ledger.get('rooms', thirdRoomId)).toMatchObject({ mode: 'roundtable', title: '同名房间', budget: { limit: 3500 } });
  });

  it('Host 只在圆桌接受已注册策略，并从快照返回选择', async () => {
    const f = await fixture();
    const create = (mode: string, roundtableStrategy: unknown) => f.endpoints.handle(owner, { roomId: thirdRoomId,
      operation: 'action', action: { type: 'create', settings: { mode, model: { provider: 'channel', model: 'model' },
        config: { roundtableStrategy } } } });
    for (const value of ['not-installed', 'constructor', 'bidding ', { id: 'jury' }]) {
      expect(await create('roundtable', value)).toMatchObject({ ok: false, error: { code: 'room/invalid-request' } });
    }
    expect(await create('supervisor', 'jury')).toMatchObject({ ok: false, error: { code: 'room/invalid-request' } });
    expect(f.ledger.get('rooms', thirdRoomId)).toBeUndefined();
    expect(await create('roundtable', 'bidding')).toMatchObject({ ok: true });
    expect(f.ledger.get('rooms', thirdRoomId)?.configSnapshot.roundtableStrategy).toBe('bidding');
  });

  it('辩论 Host 严格核验建房参数、根会话输入与用户裁决', async () => {
    const f = await fixture();
    const debate = { topic: '公共交通应免费', pro: '甲', con: '乙', maxRounds: 1 };
    const settings = { mode: 'debate', model: { provider: 'channel', model: 'model' } } as const;
    const invalid = { ok: false, error: { code: 'room/invalid-request' } };
    const raw = (action: unknown) => f.endpoints.handle(owner, { roomId: thirdRoomId, operation: 'action', action });
    for (const bad of [settings, { ...settings, debate, mode: 'supervisor' }, { ...settings, debate, selection: {} },
      { ...settings, debate, config: { maxRounds: 3 } }, ...[{ maxRounds: 0 }, { maxRounds: 21 }, { maxRounds: 1.5 },
        { pro: ' 乙 ' }, { con: '主持人' }, { pro: ' ' }, { topic: ' ' }, { extra: true }]
        .map(change => ({ ...settings, debate: { ...debate, ...change } }))]) {
      expect(await raw({ type: 'create', settings: bad })).toMatchObject(invalid);
    }
    unwrap(await f.action({ type: 'create', settings: { ...settings, debate } }, thirdRoomId));
    const pro = f.ledger.get('rooms', thirdRoomId)!.configSnapshot.debate!.pro;
    for (const blocked of [{ type: 'chat', agentId: pro, text: '越权' }, { type: 'steer', agentId: thirdRoomId, text: '越权' },
      { type: 'createMember', input: { name: '第三人' } }, { type: 'settings', maxRounds: 10 }, { type: 'terminateAll' }]) {
      expect(await raw(blocked)).toMatchObject(forbidden);
    }
    expect(f.nativeMessage).not.toHaveBeenCalled();
    unwrap(await f.action({ type: 'chat', agentId: thirdRoomId, text: '开始' }, thirdRoomId));
    expect(f.nativeMessage).toHaveBeenCalledWith(expect.objectContaining({ agentId: thirdRoomId }), '开始', 'chat');
    const action = { type: 'debateDecision', decision: 'draw', version: 0 } as const;
    for (const patch of [{ version: -1 }, { version: 0.5 }, { decision: 'finish' }, { userId: 'fake' }]) {
      expect(await raw({ ...action, ...patch })).toMatchObject(invalid);
    }
    expect(await f.action(action)).toMatchObject(forbidden);
    expect(f.decideDebate).not.toHaveBeenCalled();
    unwrap(await f.action(action, thirdRoomId));
    expect(f.decideDebate).toHaveBeenCalledExactlyOnceWith(thirdRoomId, owner.userId, 'draw', 0, undefined);
    const basis = { note: '证据不足', argumentIds: [] };
    for (const patch of [{ decision: 'retry', basis }, { basis: { ...basis, note: ' ' } },
      { basis: { ...basis, note: '字'.repeat(2001) } }, { basis: { ...basis, argumentIds: ['a', 'a'] } },
      { basis: { ...basis, inputIds: ['a', 'a'] } }, { basis: { ...basis, inputIds: [' '] } },
      { basis: { ...basis, inputIds: [{ text: '伪造原话' }] } }, { basis: { ...basis, actorId: 'fake' } }]) {
      expect(await raw({ ...action, ...patch })).toMatchObject(invalid);
    }
    expect(f.decideDebate).toHaveBeenCalledTimes(1);
    unwrap(await f.action({ ...action, basis }, thirdRoomId));
    expect(f.decideDebate).toHaveBeenLastCalledWith(thirdRoomId, owner.userId, 'draw', 0, basis);
  });

  it.each(['archiveRoom', 'stopForBudget'] as const)('辩论发言遇到 %s 时清除在途引用，等待用户重试', async operation => {
    const f = await fixture();
    unwrap(await f.action({ type: 'create', settings: { mode: 'debate', model: { provider: 'channel', model: 'model' },
      debate: { topic: '公共交通应免费', pro: '甲', con: '乙', maxRounds: 2 } } }, thirdRoomId));
    const run = f.ledger.list('runs').find(row => row.roomId === thirdRoomId)!;
    await f.ledger.put('runs', { ...run, debate: { ...run.debate!, phase: 'speaking', version: 3,
      inputs: [{ id: 'm' }], active: { id: 'turn', inputIds: ['m'] } } }, run.planVersion);
    unwrap(await f.action({ type: operation }, thirdRoomId));
    if (operation === 'archiveRoom') unwrap(await f.action({ type: 'restoreRoom' }, thirdRoomId));
    const updated = f.ledger.get('runs', run.runId)!;
    expect(updated.status).toBe('running');
    expect(updated.debate).toEqual({ version: 4, phase: 'blocked', arguments: [], inputs: [{ id: 'm' }],
      reason: operation === 'archiveRoom' ? 'interrupted' : 'budget_exhausted' });
    const waiting = { ...run.debate!, phase: 'waiting' as const, version: 9 };
    await f.ledger.put('runs', { ...updated, debate: waiting }, updated.planVersion);
    unwrap(await f.action({ type: operation }, thirdRoomId));
    if (operation === 'archiveRoom') unwrap(await f.action({ type: 'restoreRoom' }, thirdRoomId));
    expect(f.ledger.get('runs', run.runId)?.debate?.phase).toBe('waiting');
  });

  it('建房省略总预算时默认为零，也接受显式零并保留正整数成员预算', async () => {
    const f = await fixture();
    const settings = { mode: 'roundtable', model: { provider: 'channel', model: 'model' } } as const;
    const invalidRequest = { ok: false, error: { code: 'room/invalid-request' } };
    const create = (roomId: string, limits: Pick<RoomCreateSettings, 'budget' | 'rootBudget'> = {}) =>
      f.action({ type: 'create', settings: { ...settings, ...limits } }, roomId);
    expect(await create('negative-room', { budget: { limit: -1, policy: 'alert' } })).toMatchObject(invalidRequest);
    expect(await create('zero-member', { rootBudget: { limit: 0, policy: 'alert' } })).toMatchObject(invalidRequest);
    expect(unwrap(await create(thirdRoomId))).toMatchObject({ room: { budget: { limit: 0, policy: 'alert' } } });
    expect(unwrap(await create('zero-room', { budget: { limit: 0, policy: 'terminate' }, rootBudget: { limit: 40, policy: 'alert' } })))
      .toMatchObject({ room: { budget: { limit: 0, policy: 'terminate' } }, root: { budget: { limit: 40 } } });
    expect(await f.action({ type: 'raiseBudget', limit: 0, agentId: 'zero-room' }, 'zero-room')).toMatchObject(invalidRequest);
    expect(unwrap(await f.action({ type: 'raiseBudget', limit: 75 }, 'zero-room'))).toBe(true);
    expect(f.ledger.get('rooms', 'zero-room')?.budget).toEqual({ limit: 75, policy: 'terminate' });
    expect(unwrap(await f.action({ type: 'raiseBudget', limit: 0 }, 'zero-room'))).toBe(true);
    expect(f.ledger.get('rooms', 'zero-room')?.budget).toEqual({ limit: 0, policy: 'terminate' });
    expect(f.ledger.get('agents', 'zero-room')?.budget?.limit).toBe(40);
  });

  it('模板迁移绑定已核验工作区，拒绝伪造路径、越权操作和未经确认的写入', async () => {
    const f = await fixture('autonomous', true);
    const before = f.ledger.get('rooms', main.roomId);
    const bundle = { format: 'multiagent-room.templates', version: 1, templates: [{ kind: 'role', templateId: 'editor',
      name: '编辑', version: 1, role: { role: '编辑', rolePrompt: '核对原文' } }] };
    const { fingerprint } = await f.query<{ fingerprint: string }>({ type: 'previewTemplateImport', bundle });
    const action = { type: 'importTemplates', bundle, fingerprint, confirmed: true, replace: [] } satisfies RoomAction;
    const request = { operation: 'action', roomId: main.roomId, action } as const;
    expect(await f.send(request, guest)).toMatchObject({ ok: false, error: { code: 'room/forbidden' } });
    for (const patch of [{ workspace: '../other' }, { confirmed: false }]) {
      expect(await f.endpoints.handle(owner, { ...request, action: { ...action, ...patch } })).toMatchObject({ ok: false });
    }
    expect(await f.query({ type: 'exportTemplates' })).toMatchObject({ templates: [] });
    expect(await f.action(action)).toEqual({ ok: true, value: { written: 1, skipped: 0 } });
    expect(f.resolveSession).toHaveBeenLastCalledWith(owner, main.roomId, 'write');
    expect(await f.query({ type: 'exportTemplates', selection: { kind: 'role', templateId: 'editor' } })).toEqual(bundle);
    expect(f.ledger.get('rooms', main.roomId)).toEqual(before);
    expect(await f.action(action)).toMatchObject({ ok: false, error: { code: 'template/version-conflict' } });
  });

  it('建房保存高级设置，后续按字段合并并可清除人数上限', async () => {
    const f = await fixture();
    const config = { maxDepth: 5, maxMembers: 1, retryLimit: 1, reworkLimit: 5, timeoutMinutes: 12 };
    const model = { provider: 'channel', model: 'model' };
    const otherRoom = f.ledger.get('rooms', other.roomId);
    unwrap(await f.action({ type: 'create', settings: { mode: 'roundtable', model,
      config: { ...config, maxRounds: 8, summarizationModel: model },
    } }, thirdRoomId));
    const read = () => f.query<RoomReadView>({ type: 'room' }, thirdRoomId).then(room => room.configSnapshot);
    expect(await read()).toMatchObject({ ...config, maxRounds: 8, summarizationModel: model });

    const cursor = (await f.poll(undefined, thirdRoomId)).cursor;
    const updated = await Promise.all([
      f.action({ type: 'settings', maxDepth: 1, maxMembers: 8, retryLimit: 5 }, thirdRoomId),
      f.action({ type: 'settings', reworkLimit: 1, timeoutMinutes: 1 }, thirdRoomId),
    ]);
    for (const result of updated) expect(unwrap(result)).toEqual({ accepted: true });
    expect((await f.poll(cursor, thirdRoomId)).changed).toBe(true);
    const snapshot = await read();
    expect(snapshot).toMatchObject({ maxDepth: 1, maxMembers: 8, retryLimit: 5, reworkLimit: 1, timeoutMinutes: 1,
      maxRounds: 8, summarizationModel: model, model, workingDirectory: f.workspace,
    });
    unwrap(await f.action({ type: 'settings', maxMembers: null }, thirdRoomId));
    const { maxMembers: _cleared, ...expected } = snapshot;
    expect(await read()).toEqual(expected);
    expect(f.ledger.get('rooms', other.roomId)).toEqual(otherRoom);
  });

  it('无效或越权的高级设置请求不会修改快照或写入审计', async () => {
    const f = await fixture();
    const before = f.ledger.get('rooms', main.roomId);
    const audits = f.ledger.list('audit');
    const invalidRequest = { ok: false, error: { code: 'room/invalid-request' } };
    const base = { mode: 'roundtable', model: { provider: 'channel', model: 'model' } };
    for (const config of [{ maxDepth: 0 }, { maxDepth: 6 }, { maxMembers: 0 }, { maxMembers: Number.MAX_SAFE_INTEGER + 1 },
      { retryLimit: 6 }, { retryLimit: 1.5 }, { reworkLimit: 0 }, { reworkLimit: 6 }, { timeoutMinutes: -1 }, { timeoutMinutes: '5' }]) {
      expect(await f.endpoints.handle(owner, { roomId: main.roomId, operation: 'action',
        action: { type: 'settings', ...config, maxRounds: 4 },
      })).toMatchObject(invalidRequest);
      expect(await f.endpoints.handle(owner, { roomId: thirdRoomId, operation: 'action',
        action: { type: 'create', settings: { ...base, config } },
      })).toMatchObject(invalidRequest);
    }
    const request = { roomId: main.roomId, operation: 'action', action: { type: 'settings', timeoutMinutes: 5 } } as const;
    expect(await f.send(request, guest)).toMatchObject(forbidden);
    expect(f.ledger.get('rooms', main.roomId)).toEqual(before);
    expect(f.ledger.get('rooms', thirdRoomId)).toBeUndefined();
    expect(f.ledger.list('audit')).toEqual(audits);
    unwrap(await f.action({ type: 'archiveRoom' }));
    expect(await f.send(request)).toMatchObject({ ok: false, error: { code: 'room/read-only' } });
    expect(f.ledger.get('rooms', main.roomId)?.configSnapshot).toEqual(before?.configSnapshot);
  });

  it('已有圆桌可新增、更换或清除摘要模型，并保留房间模型和同时保存的设置', async () => {
    const f = await fixture();
    const model = { provider: 'channel', model: 'model' };
    const light = { provider: 'light', model: 'summary' };
    const replacement = { provider: 'another', model: 'summary' };
    const roomId = thirdRoomId;
    unwrap(await f.action({ type: 'create', settings: { mode: 'roundtable', model } }, roomId));
    f.validateModel.mockClear();
    const config = () => f.query<RoomReadView>({ type: 'room' }, roomId).then(room => room.configSnapshot);
    expect(await config()).not.toHaveProperty('summarizationModel');

    const cursor = (await f.poll(undefined, roomId)).cursor;
    expect(unwrap(await f.action({ type: 'settings', summarizationModel: light }, roomId))).toEqual({ accepted: true });
    expect((await f.poll(cursor, roomId)).changed).toBe(true);
    expect(await config()).toMatchObject({ model, summarizationModel: light });

    const results = await Promise.all([
      f.action({ type: 'settings', summarizationModel: replacement }, roomId),
      f.action({ type: 'settings', maxRounds: 7 }, roomId),
    ]);
    for (const result of results) expect(unwrap(result)).toEqual({ accepted: true });
    expect(await config()).toMatchObject({ model, maxRounds: 7, summarizationModel: replacement });
    expect(f.validateModel.mock.calls).toEqual([[light], [replacement]]);

    unwrap(await f.action({ type: 'settings', summarizationModel: null }, roomId));
    expect(await config()).toMatchObject({ model, maxRounds: 7 });
    expect(await config()).not.toHaveProperty('summarizationModel');
    expect(f.validateModel).toHaveBeenCalledTimes(2);
    expect(f.ledger.list('audit').filter(row => row.roomId === roomId && row.action === 'room/settings')).toHaveLength(4);
  });

  it('非法引用、不可用模型和越权的摘要设置请求都不提交配置', async () => {
    const f = await fixture();
    const model = { provider: 'channel', model: 'model' };
    const summary = { provider: 'channel', model: 'old-summary' };
    const roomId = thirdRoomId;
    unwrap(await f.action({ type: 'create', settings: { mode: 'roundtable', model, config: { summarizationModel: summary } } }, roomId));
    f.validateModel.mockClear();
    const before = f.ledger.get('rooms', roomId);
    const audits = f.ledger.list('audit');
    const cursor = (await f.poll(undefined, roomId)).cursor;
    const newModel = { provider: 'missing', model: 'new-summary' };
    const request = { roomId, operation: 'action', action: { type: 'settings', maxRounds: 5, summarizationModel: newModel } } as const;
    expect(await f.send(request, guest)).toMatchObject(forbidden);
    expect(await f.action(request.action)).toMatchObject(forbidden);
    expect(await f.action({ type: 'settings', summarizationModel: null })).toMatchObject(forbidden);
    for (const invalid of [{ ...newModel, apiKey: 'unexpected-field' }, { provider: 'missing' }, { ...newModel, provider: ' ' }]) {
      expect(await f.endpoints.handle(owner, { ...request, action: { ...request.action, summarizationModel: invalid } }))
        .toMatchObject({ ok: false, error: { code: 'room/invalid-request' } });
    }
    expect(f.validateModel).not.toHaveBeenCalled();
    f.validateModel.mockRejectedValueOnce(new Error('渠道缺失'));
    expect(await f.send(request)).toMatchObject({ ok: false, error: {
      code: 'room/model-unavailable', message: expect.stringContaining('DSH 设置'),
    } });
    expect(f.validateModel).toHaveBeenCalledExactlyOnceWith(newModel);
    expect(f.ledger.get('rooms', roomId)).toEqual(before);
    expect(f.ledger.list('audit')).toEqual(audits);
    expect((await f.poll(cursor, roomId)).changed).toBe(false);

    unwrap(await f.action({ type: 'archiveRoom' }, roomId));
    expect(await f.send(request)).toMatchObject({ ok: false, error: { code: 'room/read-only' } });
    expect(f.ledger.get('rooms', roomId)?.configSnapshot).toEqual(before?.configSnapshot);
    expect(f.validateModel).toHaveBeenCalledTimes(1);
  });

  it('终止后保留已批准的失败记录，关闭重试入口并拒绝旧请求', async () => {
    const f = await fixture('approval-required');
    const { planId } = await f.approvals.submitPlan(main, rootModel, draft);
    const [card] = await f.query<RoomApprovalView[]>({ type: 'approvals' });
    await f.ledger.update('agents', workerId, row => ({ ...row, status: 'archived' }));
    expect(await f.action({ type: 'approve', runId: main.runId, approvalId: card!.approvalId }))
      .toMatchObject({ ok: false, error: { code: 'plan/invalid-tree' } });
    unwrap(await f.action({ type: 'terminateRun', runId: main.runId }));
    const view = await f.query<RoomReadView>({ type: 'room' });
    expect(view.approvals[0]).toMatchObject({ status: 'approved', plan: { materializeStatus: 'failed', canRetryMaterialization: false } });
    expect(await f.action({ type: 'retryPlanMaterialization', runId: main.runId, planId })).toMatchObject({ ok: false });
    expect(f.ledger.list('tasks')).toEqual([]);
    expect(f.coordinator.reconcile).not.toHaveBeenCalled();
  });

  it('仅授权用户可重试当前失败计划，重试成功后才调度一次', async () => {
    const f = await fixture('approval-required');
    const { planId } = await f.approvals.submitPlan(main, rootModel, draft);
    const action = { type: 'retryPlanMaterialization', runId: main.runId, planId } as const;
    const [card] = await f.query<RoomApprovalView[]>({ type: 'approvals' });
    expect(await f.action(action)).toMatchObject({ ok: false });
    await f.ledger.update('agents', workerId, row => ({ ...row, status: 'archived' }));
    expect(await f.action({ type: 'approve', runId: main.runId, approvalId: card!.approvalId })).toMatchObject({ ok: false });
    const view = await f.query<RoomReadView>({ type: 'room' });
    expect(view.pendingApprovalCount).toBe(0);
    expect(view.approvals[0]?.plan).toMatchObject({ canRetryMaterialization: true, materializeError: expect.any(String) });
    expect(await f.send({ operation: 'action', roomId: main.roomId, action }, guest)).toMatchObject(forbidden);
    expect(await f.action({ ...action, runId: other.runId }, other.roomId)).toMatchObject({ ok: false });
    expect(await f.action(action)).toMatchObject({ ok: false });
    expect(f.coordinator.reconcile).not.toHaveBeenCalled();
    expect(f.ledger.list('tasks')).toEqual([]);
    await f.ledger.update('agents', workerId, row => ({ ...row, status: 'active' }));
    expect(unwrap(await f.action(action))).toEqual({ planId, materializeStatus: 'completed' });
    expect(await f.action(action)).toMatchObject({ ok: false });
    expect(f.coordinator.reconcile).toHaveBeenCalledExactlyOnceWith(main);
    expect(f.ledger.list('tasks')).toHaveLength(2);
    expect(f.ledger.list('approvals')).toHaveLength(1);
    expect((await f.query<RoomReadView>({ type: 'room' })).approvals[0]?.plan?.canRetryMaterialization).toBe(false);
  });

  it('展示待批计划与物化进度，在第二笔提交后只刷新一次完整任务树', async () => {
    const f = await fixture('approval-required');
    const submitted = await f.approvals.submitPlan(main, rootModel, draft);
    const [card] = await f.query<RoomApprovalView[]>({ type: 'approvals' });
    expect(card).toMatchObject({ status: 'pending', plan: { planId: submitted.planId, planVersion: 1,
      materializeStatus: 'pending', publishedTaskIds: [], content: { tasks: expect.arrayContaining([
        expect.objectContaining({ assigneeId: workerId, acceptance: ['资料齐全'], writeScope: ['delivery.txt'] }),
      ]) } } });
    const cursor = (await f.poll()).cursor;
    const gate = f.holdPublication();
    const result = f.action({ type: 'approve', runId: main.runId, approvalId: card!.approvalId });
    try {
      const first = await Promise.race([gate.entered.then(() => undefined), result]);
      expect(first).toBeUndefined();
      const inProgress = await f.query<RoomReadView>({ type: 'room' });
      expect(inProgress.approvals[0]).toMatchObject({ status: 'approved', plan: { materializeStatus: 'running', publishedTaskIds: [] } });
      expect(inProgress.runs[0]?.tasks).toEqual([]);
      expect(inProgress.runs[0]?.taskTree).toEqual([]);
      expect(inProgress.timeline.some(event => event.sourceTable === 'tasks')).toBe(false);
      const progress = await f.poll(cursor);
      expect(progress).toEqual({ changed: true, cursor: { ...cursor, version: cursor.version + 1 } });
      expect(await f.poll(progress.cursor)).toEqual({ changed: false, cursor: progress.cursor });
    } finally {
      gate.release();
    }
    unwrap(await result);
    const published = await f.query<RoomReadView>({ type: 'room' });
    expect(published.approvals[0]).toMatchObject({ status: 'approved', decidedBy: owner.userId,
      plan: { materializeStatus: 'completed', publishedTaskIds: expect.arrayContaining(published.runs[0]!.tasks.map(row => row.taskId)) } });
    expect(published.runs[0]?.tasks).toHaveLength(2);
    expect(published.runs[0]?.taskTree).toMatchObject([{ title: '准备资料', children: [{ title: '复核资料', children: [] }] }]);
    const finished = await f.poll({ ...cursor, version: cursor.version + 1 });
    expect(finished).toEqual({ changed: true, cursor: { ...cursor, version: cursor.version + 2 } });
    expect(await f.poll(finished.cursor)).toEqual({ changed: false, cursor: finished.cursor });
  });

  it('独立投影成员活动、节点审批和回复，并沿恢复消息、检查点与轨迹定位证据', async () => {
    const f = await fixture();
    await f.ledger.transaction(tx => {
      const run = tx.get('runs', main.runId)!;
      tx.put('runs', { ...run, status: 'needs_review', reviewReason: 'tool_outcome_unknown', currentTaskId: 'manual-check' });
      tx.put('tasks', task('manual-check', { status: 'needs_review', assigneeId: workerId, claimedTurn: '8', reviewReason: 'tool_outcome_unknown' }));
      tx.put('tasks', task('safe-check', { status: 'needs_review', assigneeId: reviewerId, claimedTurn: '9', reviewReason: 'interrupted_turn_open' }));
      tx.put('tasks', task('follow-up', { status: 'awaiting_reply', assigneeId: reviewerId, dependsOn: ['manual-check'],
        pendingQuestionIds: ['question'], blockedByApprovalIds: ['node-current'] }));
      tx.put('tasks', task('temporary-done', { status: 'completed', assigneeId: 'temporary' }));
      for (const [taskId, lastEventSeq] of [['manual-check', 12], ['safe-check', 13]] as const) tx.put('checkpoints', {
        checkpointId: `checkpoint-${taskId}`, runId: main.runId, subjectType: 'task', subjectId: taskId, status: 'needs_review', attempt: 1,
        lastEventSeq, createdAt: epoch, artifactRef: `out/${taskId}.json`, outputDigest: 'digest',
      });
      tx.put('interrupts', { interruptId: 'unknown-effect', roomId: main.roomId, agentId: workerId, turnSeq: 8,
        toolCallId: 'unknown-call', outcome: 'unknown', createdAt: epoch });
      tx.put('interrupts', { interruptId: 'tool-not-started', roomId: main.roomId, agentId: reviewerId, turnSeq: 9,
        toolCallId: 'not-started-call', outcome: 'known', resolution: 'TOOL_NOT_STARTED', createdAt: epoch });
      const nodeCard = { ...main, gateType: 'node_exit', subjectType: 'agent', subjectId: workerId, taskId: 'manual-check',
        attempt: 1, outputDigest: 'digest', downstreamRefs: ['follow-up'], requestedBy: workerId, createdAt: epoch } as const;
      tx.put('approvals', { ...nodeCard, downstreamRefs: [...nodeCard.downstreamRefs], approvalId: 'node-current', status: 'pending' });
      tx.put('approvals', { ...nodeCard, downstreamRefs: [...nodeCard.downstreamRefs], approvalId: 'node-old', status: 'rejected', comment: '补证据' });
      tx.enqueueMessage(assignment('suspended-for-task', 'manual-check'));
    });
    const view = await f.query<RoomReadView>({ type: 'room' });
    expect(JSON.parse(JSON.stringify(view))).toEqual(view);
    expect(view.members.map(row => row.agentId)).not.toContain('temporary');
    expect(view.members.find(row => row.agentId === workerId)).toMatchObject({ status: 'active', activity: 'waiting_input', lastActivityAt: epoch + 6 });
    expect(view.nodes.find(row => row.agentId === workerId)).toMatchObject({ currentExecution: { subjectId: 'manual-check' },
      waitingForApproval: true, needsReview: true, canSetExitGate: true });
    expect(view.edges).toEqual(expect.arrayContaining([expect.objectContaining({ from: workerId, to: reviewerId, kind: 'dependency' })]));
    expect(view.runs[0]?.tasks).toEqual(expect.arrayContaining([
      expect.objectContaining({ taskId: 'follow-up', status: 'awaiting_reply', waitingForApproval: true, pendingQuestionIds: ['question'] }),
      expect.objectContaining({ taskId: 'temporary-done', assignee: expect.objectContaining({ status: 'archived', sessionId: 'temporary' }) }),
    ]));
    const history = await f.query<RoomApprovalView[]>({ type: 'approvals', filter: { subjectType: 'task', subjectId: 'manual-check' } });
    expect(history.map(card => card.status)).toEqual(['pending', 'rejected']);
    expect(history[1]).toMatchObject({ comment: '补证据', artifacts: [{ ref: 'out/manual-check.json' }] });
    expect(view.timeline.find(event => event.contentRef === 'native-source')).toMatchObject({
      role: '执行', sourceId: `${workerId}:7`, trajectory: { sessionId: workerId, eventSeq: 7 },
    });
    expect(view.recovery[0]).toMatchObject({ runId: main.runId, canContinue: [{ execution: { subjectId: 'safe-check', attempt: 1 } }],
      needsReview: [{ execution: { subjectId: 'manual-check', attempt: 1 }, lastEventSeq: 12,
        lastCheckpoint: { checkpointId: 'checkpoint-manual-check' }, interrupts: [{ toolCallId: 'unknown-call', outcome: 'unknown' }],
        messageIds: ['suspended-for-task'], artifacts: [{ ref: 'out/manual-check.json' }], trajectory: { sessionId: workerId, turn: '8' } }],
      messages: [{ messageId: 'suspended-for-task', contentRef: 'suspended-for-task', canDiscard: true, executions: [{ subjectId: 'manual-check' }] }],
    });
    const continued = unwrap(await f.action({ type: 'recover', runId: main.runId, action: { type: 'continue' } }));
    expect(continued).toMatchObject({ continued: ['safe-check'], needsReview: ['manual-check'], waiting: ['follow-up'] });
    expect(f.ledger.get('tasks', 'safe-check')).toMatchObject({ status: 'running', claimedTurn: '10', attempt: 1 });
    expect(f.ledger.get('tasks', 'manual-check')).toMatchObject({ status: 'needs_review', claimedTurn: '8', attempt: 1 });
    unwrap(await f.action({ type: 'recover', runId: main.runId, action: { type: 'discard_message', messageId: 'suspended-for-task' } }));
    expect(f.ledger.get('mailbox', 'suspended-for-task')?.status).toBe('discarded');
    unwrap(await f.action({ type: 'display', memberId: workerId, visible: false }));
    expect((await f.query<RoomTimelineEventView[]>({ type: 'timeline' })).some(event => event.contentRef === 'native-source')).toBe(false);
  });

  it('按依赖顺序呈现工序、交接审批和 manifest，并保留执行对象的原生回合', async () => {
    const f = await fixture();
    await f.ledger.transaction(tx => {
      tx.put('rooms', { ...tx.get('rooms', main.roomId)!, mode: 'pipeline' });
      tx.put('runs', { ...tx.get('runs', main.runId)!, mode: 'pipeline', status: 'waiting_approval' });
      const node = (nodeId: string, role: string) => ({ nodeId, role, inputContract: {}, outputContract: {}, completionCriteria: '验证产物清单' });
      tx.put('pipelines', { roomId: main.roomId, pipelineId: 'verified-chain', nodes: [node('review', '复核'), node('prepare', '准备')],
        edges: [{ from: 'prepare', to: 'review' }], agentBindings: { prepare: workerId, review: reviewerId } });
      tx.put('pipeline_runs', { ...main, pipelineId: 'verified-chain', status: 'waiting_approval', params: { version: 3 },
        currentStepId: 'review-step', updatedAt: epoch });
      const step = { runId: main.runId, attempt: 1, retryCount: 0, reworkCount: 0, lastEventSeq: 16 };
      tx.put('pipeline_steps', { ...step, stepRunId: 'review-step', nodeId: 'review', status: 'blocked', blockedByApprovalIds: ['step-gate'] });
      tx.put('pipeline_steps', { ...step, stepRunId: 'prepare-step', nodeId: 'prepare', status: 'completed', claimedTurn: '8',
        outputRef: 'out/manifest.json', outputDigest: 'manifest-digest' });
      tx.put('approvals', { ...main, approvalId: 'step-gate', gateType: 'node_exit', subjectType: 'agent', subjectId: workerId,
        pipelineStepId: 'prepare-step', attempt: 1, outputDigest: 'manifest-digest', downstreamRefs: ['review-step'],
        status: 'pending', requestedBy: workerId, createdAt: epoch });
    });
    const view = await f.query<RoomReadView>({ type: 'room' });
    expect(view.runs[0]).toMatchObject({ pipelineRun: { currentStepId: 'review-step', params: { version: 3 } }, pipelineSteps: [
      { stepRunId: 'prepare-step', definition: { role: '准备' }, assigneeId: workerId,
        artifacts: [{ kind: 'manifest', ref: 'out/manifest.json' }], trajectory: { sessionId: workerId, turn: '8' } },
      { stepRunId: 'review-step', definition: { role: '复核' }, assigneeId: reviewerId,
        predecessorStepIds: ['prepare-step'], waitingForApproval: true },
    ] });
    expect(view.edges).toEqual(expect.arrayContaining([expect.objectContaining({ from: workerId, to: reviewerId, kind: 'pipeline', label: '复核' })]));
    expect(view.nodes.find(row => row.agentId === reviewerId)?.canSetExitGate).toBe(false);
    expect(await f.query<RoomApprovalView[]>({ type: 'approvals', filter: { subjectType: 'pipeline_step', subjectId: 'prepare-step' } }))
      .toMatchObject([{ approvalId: 'step-gate', artifacts: [{ kind: 'manifest', ref: 'out/manifest.json' }] }]);
  });

  it('从原消息读取汇报，打开后记录已读审计，并让归档房间保持可读', async () => {
    const f = await fixture();
    const original = '完整汇报原文';
    const reportMessage = 'report-original';
    await f.ledger.transaction(tx => tx.writeReport({ ...main, messageId: reportMessage, from: workerId, to: main.roomId,
      kind: 'task_report', targetId: main.roomId, content: original, status: 'delivered', idempotencyKey: reportMessage,
      attempt: 1, createdAt: epoch, deliveredAt: epoch, senderSessionId: workerId, senderTurn: '6',
      deliveryMode: 'immediate', deliveryIntent: 'progress', payload: { reworkRequest: { reason: '需要补证据' } } }, {
      ...main, reportId: reportMessage, fromAgentId: workerId, toAgentId: main.roomId, summary: '汇报摘要', hasReworkRequest: true, createdAt: epoch,
    }));
    const view = await f.query<RoomReadView>({ type: 'room' });
    expect(view.reports[0]).toMatchObject({ reportId: reportMessage, messageId: reportMessage, summary: '汇报摘要',
      trajectory: { sessionId: workerId, turn: '6' } });
    expect(JSON.stringify(view)).not.toContain(original);
    const detail = await f.query<RoomReportDetailView>({ type: 'report', reportId: reportMessage });
    expect(detail).toMatchObject({ content: original, reworkRequest: { reason: '需要补证据' } });
    expect(detail.report.readAt).toBeUndefined();
    unwrap(await f.action({ type: 'openReport', reportId: reportMessage }));
    expect(f.ledger.get('reports', reportMessage)).toMatchObject({ readBy: owner.userId, readAt: epoch });
    expect(f.ledger.get('mailbox', reportMessage)?.status).toBe('delivered');
    expect(f.ledger.list('audit')).toEqual(expect.arrayContaining([
      expect.objectContaining({ action: 'report/open', targetId: reportMessage, actorId: owner.userId }),
    ]));
    unwrap(await f.action({ type: 'steer', agentId: workerId, text: '立即校对最后一页' }));
    expect(f.nativeMessage).toHaveBeenCalledWith(expect.objectContaining({ agentId: workerId }), '立即校对最后一页', 'steer');
    unwrap(await f.action({ type: 'archiveRoom' }));
    expect(f.nativeArchive).toHaveBeenCalledWith(expect.objectContaining({ agentId: main.roomId }));
    expect((await f.query<RoomReadView>({ type: 'room' })).status).toBe('archived');
    expect((await f.query<RoomReportDetailView>({ type: 'report', reportId: reportMessage })).content).toBe(original);
    expect(await f.action({ type: 'rename', title: '归档时不可改' })).toMatchObject({ ok: false, error: { code: 'room/read-only' } });
    unwrap(await f.action({ type: 'restoreRoom' }));
    expect(f.nativeRestore).toHaveBeenCalledWith(expect.objectContaining({ agentId: main.roomId }));
    expect((await f.query<RoomReadView>({ type: 'room' })).status).toBe('active');
  });

  it('即使房主传入确认标志也不能把房间或成员归档升级为物理删除', async () => {
    const f = await fixture();
    const before = () => ({ rooms: f.ledger.list('rooms'), agents: f.ledger.list('agents'),
      runs: f.ledger.list('runs'), audit: f.ledger.list('audit') });
    const initial = before();
    for (const action of [
      { type: 'hardDeleteRoom', confirm: true }, { type: 'hardDeleteMember', agentId: workerId, confirm: true },
      { type: 'archiveRoom', hardDelete: true }, { type: 'archiveMember', agentId: workerId, hardDelete: true },
    ]) {
      expect(await f.endpoints.handle(owner, { roomId: main.roomId, operation: 'action', action }))
        .toMatchObject({ ok: false, error: { code: 'room/invalid-request' } });
    }
    expect(before()).toEqual(initial);
    expect(f.nativeArchive).not.toHaveBeenCalled();
    expect(f.nativeStop).not.toHaveBeenCalled();
  });

  it('归档中途失败时保留意图，恢复先补齐原归档审计且不复活已单独归档的成员', async () => {
    const f = await fixture();
    unwrap(await f.action({ type: 'archiveMember', agentId: workerId }));
    const worker = f.ledger.get('agents', workerId);
    const otherRun = f.ledger.get('runs', other.runId);
    f.nativeArchive.mockClear().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('模拟第二个会话归档失败'));
    expect(await f.action({ type: 'archiveRoom' })).toMatchObject({ ok: false });
    expect(f.nativeArchive).toHaveBeenCalledTimes(2);
    expect(f.ledger.get('rooms', main.roomId)).toMatchObject({ status: 'archived', archivedBy: owner.userId });
    const history = () => f.ledger.list('audit').filter(row => row.targetType === 'room' && row.targetId === main.roomId);
    const intents = history().filter(row => row.action === 'lifecycle/intent' && row.detail.operation === 'archiveRoom');
    expect(intents).toHaveLength(1);
    expect(history().filter(row => row.action === 'archive')).toHaveLength(0);
    const archiveId = intents[0]!.auditId;
    unwrap(await f.action({ type: 'restoreRoom' }));
    expect(history().filter(row => row.action === 'archive')).toEqual([
      expect.objectContaining({ actorId: owner.userId, detail: expect.objectContaining({ lifecycleIntentId: archiveId }) }),
    ]);
    expect(history().find(row => row.action === 'restore')?.detail.archiveId).toBe(archiveId);
    expect(f.ledger.get('agents', workerId)).toEqual(worker);
    expect(f.ledger.get('agents', reviewerId)).toMatchObject({ status: 'active', inRoster: true });
    expect(f.ledger.get('runs', main.runId)?.status).toBe('needs_review');
    expect(f.ledger.get('runs', other.runId)).toEqual(otherRun);
  });

  it('受控 Host 分别执行单成员清队列和整房终止', async () => {
    const f = await fixture();
    unwrap(await f.action({ type: 'clearQueue', agentId: workerId }));
    expect(f.nativeClear).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ agentId: workerId }));
    expect(f.nativeStop).not.toHaveBeenCalled();
    expect(f.ledger.get('runs', main.runId)?.status).toBe('running');
    unwrap(await f.action({ type: 'terminateAll' }));
    expect(f.nativeStop.mock.calls.map(([target]) => target.agentId)).toEqual([main.roomId, reviewerId, workerId]);
    expect(f.nativeClear).toHaveBeenCalledTimes(1);
    expect(f.ledger.get('runs', main.runId)?.status).toBe('cancelled');
    expect(f.ledger.get('runs', other.runId)?.status).toBe('running');
  });

  it.each([true, false])('恢复成员时原会话存在=%s，成员始终留在常驻名单之外', async exists => {
    const f = await fixture();
    const initial = await f.query<RoomReadView>({ type: 'room' });
    const rosterIds = initial.members.map(row => row.agentId).filter(id => id !== workerId);
    expect(initial.inactiveMembers ?? []).toEqual([]);
    expect(await f.action({ type: 'archiveMember', agentId: main.roomId })).toMatchObject(forbidden);
    unwrap(await f.action({ type: 'archiveMember', agentId: workerId }));
    expect(f.nativeArchive).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ agentId: workerId }));
    const archived = await f.query<RoomReadView>({ type: 'room' });
    expect(archived.members.map(row => row.agentId)).toEqual(rosterIds);
    expect(archived.nodes.map(row => row.agentId)).not.toContain(workerId);
    expect(archived.inactiveMembers).toMatchObject([{ agentId: workerId, status: 'archived', inRoster: false,
      trajectory: { sessionId: workerId } }]);
    expect(await f.query({ type: 'memberSettings', agentId: workerId })).toMatchObject({ provider: 'channel' });
    f.nativeRestore.mockResolvedValueOnce(exists);
    unwrap(await f.action({ type: 'restoreMember', agentId: workerId }));
    expect(f.nativeRestore).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ agentId: workerId }));
    const restored = await f.query<RoomReadView>({ type: 'room' });
    expect(restored.members.map(row => row.agentId)).toEqual(rosterIds);
    expect(restored.inactiveMembers).toMatchObject([{ agentId: workerId, status: exists ? 'active' : 'orphaned', inRoster: false }]);
  });

  it('成员移交先停止旧执行，按明确授权给接手人开新次数并保留检查点', async () => {
    const f = await fixture();
    await f.ledger.put('tasks', task('handoff', { status: 'running', claimedTurn: '3', assigneeId: workerId }));
    const result = unwrap<{ status: string }>(await f.action({ type: 'removeMember', agentId: workerId,
      mode: 'reassign', reassignToAgentId: reviewerId }));
    expect(result.status).toBe('archived');
    expect(f.nativeStop).toHaveBeenCalledWith(expect.objectContaining({ agentId: workerId }));
    expect(f.nativeClear).toHaveBeenCalledWith(expect.objectContaining({ agentId: workerId }));
    expect(f.ledger.get('tasks', 'handoff')).toMatchObject({ status: 'ready', assigneeId: reviewerId, attempt: 2, taskVersion: 2 });
    expect(f.ledger.get('tasks', 'handoff')).not.toHaveProperty('claimedTurn');
    expect(f.ledger.list('checkpoints')).toContainEqual(expect.objectContaining({ subjectId: 'handoff', status: 'stopped', attempt: 1 }));
    expect(f.ledger.list('audit')).toContainEqual(expect.objectContaining({ targetId: 'handoff', actorId: owner.userId, action: 'member/reassign' }));
  });

  it('经认证的原生 HTTP 路由从根会话建立房间并返回可序列化查询与变更', async () => {
    const f = await fixture();
    const register = vi.fn<RoomWebContext['webServer']['register']>(() => () => {});
    const admit = vi.fn<RoomWebContext['connection']['admit']>(() => ({ peer: { principal: { kind: 'owner' } } }));
    cleanups.push(registerRoomEndpoints({ webServer: { register }, connection: { admit } }, f.endpoints));
    const route = register.mock.calls[0]![0];
    const request = async (body: unknown) => {
      const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), {
        method: 'POST', headers: { 'content-type': 'application/json; charset=utf-8' },
      });
      const writeHead = vi.fn();
      const end = vi.fn<(value: string) => void>();
      await route.handler(req as unknown as IncomingMessage, { writeHead, end } as unknown as ServerResponse);
      return { status: writeHead.mock.calls[0]?.[0], body: JSON.parse(end.mock.calls[0]![0]) as RoomHostResult<unknown> };
    };
    const roomId = thirdRoomId;
    const templates = await request({ roomId, operation: 'query', query: { type: 'templates', kind: 'role' } });
    expect(templates.status).toBe(200);
    expect(unwrap<unknown[]>(templates.body)).toHaveLength(6);
    const response = await request({ roomId, operation: 'action', action: { type: 'create', settings: { mode: 'supervisor',
      title: '通过原生路由建房', model: { provider: 'channel', model: 'model' }, budget: { limit: 500, policy: 'alert' },
      rootBudget: { limit: 80, policy: 'terminate' }, deliveryPolicy: 'responsive',
    } } });
    expect(response.status).toBe(200);
    expect(unwrap(response.body)).toMatchObject({ initialRunId: `${roomId}:initial`, root: { budget: { limit: 80 } } });
    expect(unwrap((await request({ roomId, operation: 'query', query: { type: 'room' } })).body)).toMatchObject({
      roomId, rootAgentId: roomId, title: '通过原生路由建房', deliveryPolicy: 'responsive',
    });
    const cursor = (await f.poll(undefined, roomId)).cursor;
    f.endpoints.noteSessionChange(roomId);
    expect(unwrap((await request({ roomId, operation: 'changes', cursor })).body)).toMatchObject({ changed: true });
    admit.mockReturnValueOnce({ rejection: 401 });
    expect((await request({ roomId, operation: 'query', query: { type: 'room' } })).status).toBe(401);
  });

  it('原生 HTTP 路由在读取请求体前拒绝非 owner', async () => {
    const f = await fixture();
    const register = vi.fn<RoomWebContext['webServer']['register']>(() => () => {});
    cleanups.push(registerRoomEndpoints({ webServer: { register }, connection: { admit: () => ({ peer: { principal: { kind: 'guest' } } }) } },
      f.endpoints));
    const route = register.mock.calls[0]![0];
    expect(route).toMatchObject({ kind: 'exact', path: ROOM_HOST_PATH });
    const iterator = vi.fn();
    const writeHead = vi.fn();
    const end = vi.fn();
    await route.handler({ method: 'POST', headers: { 'content-type': 'application/json' }, iterator } as unknown as IncomingMessage,
      { writeHead, end } as unknown as ServerResponse);
    expect(writeHead).toHaveBeenCalledWith(403, expect.objectContaining({ 'cache-control': 'no-store' }));
    expect(end).toHaveBeenCalledWith(expect.stringContaining('room/forbidden'));
    expect(iterator).not.toHaveBeenCalled();
    expect(f.resolveSession).not.toHaveBeenCalled();
  });
});

it('只有隔离房间用户可管理本房成员工作树，禁止路径注入、无确认、忙碌或只读写入', async () => {
  const f = await fixture('autonomous', false, true);
  const list = await f.query<{ agentId: string }[]>({ type: 'treeMembers' });
  expect(list.map(item => item.agentId).sort()).toEqual([workerId, reviewerId, 'temporary'].sort());
  const action = { type: 'mergeTree', agentId: workerId, fingerprint: '0'.repeat(64), confirm: true } as const;
  const request = { roomId: main.roomId, operation: 'action', action } as const;
  expect(await f.send(request, guest)).toMatchObject(forbidden);
  for (const agentId of [main.roomId, other.roomId]) expect(await f.action({ ...action, agentId })).toMatchObject(forbidden);
  expect(await f.action(action)).toMatchObject({ ok: false, error: { code: 'worktree/busy' } });
  for (const extra of [{ confirm: false }, { directory: '../outside' }, { target: 'main' }]) {
    expect(await f.action({ ...action, ...extra } as RoomAction)).toMatchObject({ ok: false, error: { code: 'room/invalid-request' } });
  }
  f.resolveSession.mockResolvedValueOnce({ sessionId: main.roomId, workspace: f.workspace, sandbox: 'read-only' });
  expect(await f.action(action)).toMatchObject(forbidden);
  const shared = await fixture();
  expect(await shared.action(action)).toMatchObject(forbidden);
});
