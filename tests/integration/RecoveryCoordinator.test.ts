import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain';
import { JsonStorageBackend } from '@deepseek-ai/dsh-storage-json';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RoomOperations, RunCoordinator } from '../../src/application';
import type { NodeFailureSignal } from '../../src/application';
import { RoomMessageBus } from '../../src/bus';
import { ApprovalManager, CompletionWriter, TaskManager } from '../../src/domain';
import { EventHandlers } from '../../src/events';
import { apply } from '../../src';
import { MailboxReconciliation, RecoveryCoordinator, recoveryToolEvidence, sessionRecoveryReaders } from '../../src/recovery';
import type { MailboxReconciliationNotice, RecoveryCoordinatorOptions, RecoveryNotice, RetrySafetyEvidence } from '../../src/recovery';
import type { RuntimeSessionSnapshot } from '../../src/runtime';
import { RunLedger } from '../../src/storage';
import type { AgentRecord, ApprovalRecord, MailboxRecord, RoomRecord, RunRecord, TaskRecord } from '../../src/types';

const base = 1_800_000_000_000;
const scope = { roomId: 'room', runId: 'run' };
const user = { source: 'user', userId: 'alice' } as const;
const rootActor = { source: 'model', agentId: 'root' } as const;
const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  vi.useRealTimers();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function member(agentId: string, overrides: Partial<AgentRecord> = {}): AgentRecord {
  return {
    roomId: scope.roomId, agentId, sessionId: `${agentId}-session`, name: agentId, role: '执行', lifecycle: 'resident', status: 'active',
    inRoster: true, promptProfile: {}, provider: 'p', model: 'm', tools: {}, skills: [], exitGate: 'none',
    ...(agentId === 'root' ? {} : { parentAgentId: 'root' }), ...overrides,
  };
}

function task(taskId: string, overrides: Partial<TaskRecord> = {}): TaskRecord {
  return {
    ...scope, taskId, taskVersion: 1, attempt: 1, retryCount: 0, reworkCount: 0, status: 'running',
    claimedTurn: '7', assigneeId: 'worker', title: taskId, objective: taskId, acceptance: [], writeScope: [], dependsOn: [],
    priority: 'normal', createdBy: 'root', createdAt: base, updatedAt: base, ...overrides,
  };
}

function message(messageId: string, status: MailboxRecord['status'], overrides: Partial<MailboxRecord> = {}): MailboxRecord {
  return {
    ...scope, messageId, status, senderSessionId: 'root-session', senderTurn: '1', targetId: 'worker', from: 'root', to: 'worker',
    kind: 'notice', content: messageId, sequenceNo: 1, deliveryMode: 'barrier', deliveryIntent: 'final', idempotencyKey: messageId,
    attempt: 1, createdAt: base, ...overrides,
  };
}

function approval(approvalId: string, taskId: string, overrides: Partial<ApprovalRecord> = {}): ApprovalRecord {
  return { ...scope, approvalId, gateType: 'node_exit', subjectType: 'agent', subjectId: 'worker', taskId, attempt: 1,
    outputDigest: 'digest', downstreamRefs: [], status: 'pending', createdAt: base, requestedBy: 'worker', ...overrides };
}

function end(turn: string, kind: string) { return { type: 'turn/end', data: { turn, reason: { kind } } }; }
function tool(turn: string, toolCallId: string, code: string) { return { type: 'tool/result', data: { turn, toolCallId, error: { code } } }; }

async function fixture(options: { safety?: RetrySafetyEvidence; config?: Partial<RoomRecord['configSnapshot']> } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'room-recovery-'));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  const backend = new JsonStorageBackend(join(directory, 'ledger'));
  cleanups.push(() => backend.close());
  const context = { emit: vi.fn(), logger: { warn: vi.fn() }, storage: { backend: { get: () => backend } } };
  const storage = new DomainFacility(context as unknown as ConstructorParameters<typeof DomainFacility>[0], { backend: 'json' });
  const ledger = await RunLedger.open(storage);
  cleanups.push(() => ledger.close());
  let clock = base;
  let serial = 0;
  const now = () => clock;
  const newId = () => `recovery-id-${++serial}`;
  const room: RoomRecord = { roomId: scope.roomId, mode: 'supervisor', title: '房间', status: 'active', lastEventSeq: 9,
    configSnapshot: { configVersion: 1, executionMode: 'autonomous', workingDirectory: directory, ...options.config },
    budget: { limit: 100_000, policy: 'alert' }, createdAt: base, updatedAt: base };
  const run: RunRecord = { ...scope, mode: room.mode, status: 'running', configVersion: 1, planVersion: 0, activeGateCount: 0, updatedAt: base };
  await ledger.transaction(tx => {
    tx.put('rooms', room);
    tx.put('runs', run);
    for (const agent of [member('grandchild', { parentAgentId: 'worker' }), member('worker'), member('root')]) tx.put('agents', agent);
  });
  const snapshots = new Map<string, RuntimeSessionSnapshot<unknown, unknown>>();
  function setSession(agentId: string, events: readonly unknown[], inbox: readonly unknown[] = []) {
    snapshots.set(`${agentId}-session`, { header: {}, events, inbox: { 'next-turn': inbox, 'next-step': [] } });
  }
  for (const id of ['root', 'worker', 'grandchild']) setSession(id, []);
  const sessions = { read: vi.fn(async (id: string) => snapshots.get(id)) };
  const reader = sessionRecoveryReaders(sessions);
  const notices: RecoveryNotice[] = [];
  const mailNotices: MailboxReconciliationNotice[] = [];
  const checked: { agentId: string; status: string | undefined }[] = [];
  const followup = vi.fn();
  const nativeRuntime = {
    forDelivery: vi.fn(async (agent: AgentRecord) => {
      checked.push({ agentId: agent.agentId, status: ledger.get('runs', scope.runId)?.status });
      if (!snapshots.get(agent.sessionId)) return { kind: 'unknown-target', reason: 'session_missing', code: 'room/unknown-target' } as const;
      return { kind: 'ready', agent: { id: agent.agentId, status: 'idle', session: { id: agent.sessionId },
        model: { select: vi.fn() }, inbox: { nextStep: [], nextTurn: [], clear: vi.fn() }, whenIdle: async () => {}, cancel: vi.fn(), followup } } as const;
    }),
    continueExecution: vi.fn<NonNullable<RecoveryCoordinatorOptions['runtime']['continueExecution']>>(async () => ({ turn: 'continued-8' })),
  };
  const queue = new Map([['worker', ['排队输入']], ['root', ['主控输入']], ['grandchild', ['孙级输入']]]);
  const lifecycle = {
    stop: vi.fn(async (_agent: AgentRecord) => {}),
    clearQueue: vi.fn(async (agent: AgentRecord) => { queue.set(agent.agentId, []); }),
    archive: vi.fn(async (agent: AgentRecord) => { queue.set(agent.agentId, []); }),
    restore: vi.fn(async (agent: AgentRecord) => snapshots.has(agent.sessionId)),
    release: vi.fn(async (_agent: AgentRecord) => {}),
  };
  const bus = new RoomMessageBus({ ledger, runtime: nativeRuntime, authorize: () => true, canReadReport: () => true,
    systemBinding: request => request.to, dispatchCommitted: () => true, buildContext: row => row.content,
    readInboxEvidence: reader.readInboxEvidence, readSenderTurn: (_session, turn) => turn === '2' ? 'interrupted' : undefined,
    startupReconciliation: true, now, newId,
  });
  cleanups.push(() => bus.close());
  const mailbox = new MailboxReconciliation({ ledger, ...reader, now, newId, notify: notice => { mailNotices.push(notice); }, flush: () => bus.flush() });
  const tasks = new TaskManager({ ledger, now, newId, appendAssignment: () => { throw new Error('测试仅使用恢复后的调度入口'); } });
  const approvals = new ApprovalManager({ ledger, tasks, now, newId });
  const completions = new CompletionWriter({ ledger, tasks, now, newId });
  const coordinator = new RunCoordinator({ ledger, tasks, bus, readTurnOutcome: reader.readSenderTurn, now, newId });
  const operations = new RoomOperations({ ledger, coordinator, completions, now, newId,
    lifecycle: { ledger, runtime: lifecycle, approvals, authorize: input => input.userId === user.userId },
  });
  const retrySafety = vi.fn(async (_failure: NodeFailureSignal) => options.safety);
  const reconcileIntent = vi.fn(async () => true);
  const recoveryOptions: RecoveryCoordinatorOptions = { ledger, coordinator, approvals, tasks, operations, runtime: nativeRuntime, mailbox, sessions,
    retrySafety, reconcileIntent, authorize: (_room, actor) => actor.source === 'model' || actor.source === 'user' && actor.userId === user.userId,
    notify: notice => { notices.push(notice); }, now, newId };
  const recovery = new RecoveryCoordinator(recoveryOptions);
  const detach = recovery.attach();
  cleanups.push(async () => { detach(); });
  return { backend, storage, ledger, room, run, directory, now, setSession, snapshots, notices, mailNotices, checked, followup,
    nativeRuntime, lifecycle, queue, bus, mailbox, tasks, approvals, coordinator, operations, recovery, recoveryOptions, retrySafety, reconcileIntent,
    advance(ms: number) { clock += ms; },
    async seedMessage(row: MailboxRecord) {
      const { kind, senderSessionId, targetId, sequenceNo, ...draft } = row;
      if (kind === 'node_result' || !senderSessionId || !targetId) throw new Error('需要房间投递消息');
      const saved = await ledger.transaction(tx => tx.enqueueMessage({ ...draft, kind, senderSessionId, targetId }));
      expect(saved.sequenceNo).toBe(sequenceNo);
    },
    async checkpoint(subjectId: string) {
      await ledger.put('checkpoints', { checkpointId: `check-${subjectId}`, runId: scope.runId, subjectType: 'task', subjectId,
        attempt: 1, status: 'running', inputRef: 'original-input', lastEventSeq: 7, createdAt: base });
    },
  };
}

function failure(subjectId: string, kind: NodeFailureSignal['kind'], attempt = 1): NodeFailureSignal {
  return { ...scope, subjectId, attempt, kind };
}

const safe = { stopped: true, noExternalEffects: true, ordinaryError: true };

function nativeMessage(row: MailboxRecord) {
  return { role: 'user', id: `native-${row.messageId}`, content: [], source: { kind: 'multiagent-room', from: row.from, messageId: row.messageId, runId: row.runId } };
}

describe('Task 7.1 启动对账和用户恢复', () => {
  it('重启续建时复核失败不阻断启动，下一次启动不自动重试', async () => {
    const f = await fixture({ config: { executionMode: 'approval-required' } });
    await f.ledger.transaction(tx => {
      tx.put('runs', { ...f.run, currentPlanId: 'plan', planVersion: 1 }, 0);
      tx.put('plans', { planId: 'plan', runId: scope.runId, status: 'approved', materializeStatus: 'running', planVersion: 1,
        submittedBy: 'root', digest: 'digest', summary: '任务', createdAt: base, submittedAt: base, decidedAt: base,
        content: { tasks: [{ localId: 'first', title: '准备', objective: '整理资料', execution: 'existing-member',
          assigneeId: 'missing', acceptance: [], writeScope: [], dependsOn: [], priority: 'normal' }] } });
    });
    await f.recovery.startup();
    expect(f.ledger.get('plans', 'plan')).toMatchObject({ status: 'approved', materializeStatus: 'failed' });
    await f.ledger.put('agents', member('missing'));
    f.setSession('missing', []);
    await new RecoveryCoordinator(f.recoveryOptions).startup();
    expect(f.ledger.list('audit').filter(row => row.action === 'plan/materialize-failed')).toHaveLength(1);
    expect(f.ledger.list('tasks')).toEqual([]);
    expect(f.ledger.get('plans', 'plan')?.materializeStatus).toBe('failed');
  });

  it('模拟三个原生刷盘边界与进程中断，按补闭结果区分工具未开始和副作用未知', async () => {
    const f = await fixture();
    const patch = await readFile(new URL('../../cordis.patch.yml', import.meta.url), 'utf8');
    expect(patch).toContain('dsh-session-checkpoint-policy');
    expect(patch).toContain('dsh-session-persistence-jsonl');
    const path = join(f.directory, 'crash-log.jsonl');
    const durable: unknown[] = [];
    async function flush(event: unknown) {
      durable.push(event);
      await writeFile(path, durable.map(item => JSON.stringify(item)).join('\n'), 'utf8');
    }
    await flush({ type: 'agent/pre-step', data: { turn: '7' } });
    await flush({ type: 'agent/request', data: { turn: '7' } });
    await flush({ type: 'tool/call', data: { turn: '7', toolCallId: 'called' } });
    const persisted = (await readFile(path, 'utf8')).split('\n').map((item): unknown => JSON.parse(item));
    expect(persisted.map(item => (item as { type: string }).type)).toEqual(['agent/pre-step', 'agent/request', 'tool/call']);
    const completedByNative = [...persisted, tool('7', 'called', 'TOOL_OUTCOME_UNKNOWN'), tool('8', 'not-called', 'TOOL_NOT_STARTED'),
      { type: 'step/end', data: { turn: '7' } }, end('7', 'interrupted'), end('8', 'interrupted')];
    expect(recoveryToolEvidence(completedByNative)).toEqual([
      { turn: '7', turnSeq: 7, toolCallId: 'called', code: 'TOOL_OUTCOME_UNKNOWN' },
      { turn: '8', turnSeq: 8, toolCallId: 'not-called', code: 'TOOL_NOT_STARTED' },
    ]);
    f.setSession('worker', completedByNative);
    await f.ledger.put('tasks', task('unknown'));
    await f.ledger.put('tasks', task('safe', { claimedTurn: '8' }));
    await f.checkpoint('unknown');
    await f.checkpoint('safe');
    await f.recovery.startup();
    expect(f.ledger.get('tasks', 'unknown')?.reviewReason).toBe('tool_outcome_unknown');
    expect(f.ledger.get('tasks', 'safe')?.reviewReason).toBe('interrupted_turn_open');
    expect(f.ledger.list('interrupts').map(row => row.outcome)).toEqual(['unknown', 'known']);
    const result = await f.recovery.act(scope, user, { type: 'continue' });
    expect(result).toMatchObject({ continued: ['safe'], needsReview: ['unknown'] });
    expect(f.nativeRuntime.continueExecution).toHaveBeenCalledOnce();
    expect(f.ledger.get('tasks', 'safe')).toMatchObject({ status: 'running', attempt: 1, claimedTurn: 'continued-8' });
    await expect(f.recovery.act(scope, user, { type: 'retry', subjectId: 'unknown', attempt: 1 })).rejects.toThrow('核验');
    await expect(f.recovery.act(scope, user, { type: 'skip', subjectId: 'unknown' })).rejects.toThrow('核验');
    await f.recovery.act(scope, user, { type: 'retry', subjectId: 'unknown', attempt: 1, verified: true });
    expect(f.ledger.get('tasks', 'unknown')?.attempt).toBe(2);
  });

  it('旧结果省略回合时只在原步骤内匹配，已开始与未开始结论冲突时保留核验', () => {
    expect(recoveryToolEvidence([
      { type: 'tool/call', data: { turnSeq: 7, step: 1, call: { id: 'old' } } },
      { type: 'tool/result', data: { callId: 'old', result: { error: { code: 'TOOL_NOT_STARTED' } } } },
      { type: 'tool/call', data: { turn: 7, step: 1, callId: 'another' } },
      { type: 'step/end', data: { turn: 7, step: 1 } },
      { type: 'tool/result', data: { callId: 'another', code: 'TOOL_NOT_STARTED' } },
    ])).toEqual([{ turn: '7', turnSeq: 7, step: '1', toolCallId: 'old', code: 'TOOL_OUTCOME_UNKNOWN' }]);
  });

  it('旧账本中的未知结果优先于残缺的会话投影，更新普通中断原因并拒绝未核验跳过', async () => {
    const f = await fixture();
    f.setSession('worker', [tool('7', 'b', 'TOOL_NOT_STARTED'), end('7', 'interrupted')]);
    await f.ledger.put('tasks', task('old', { status: 'needs_review', reviewReason: 'interrupted_turn_open' }));
    await f.checkpoint('old');
    await f.ledger.put('runs', { ...f.run, status: 'needs_review', reviewReason: 'interrupted_turn_open' }, 0);
    await f.ledger.put('interrupts', { interruptId: 'old', roomId: scope.roomId, agentId: 'worker', turnSeq: 7,
      toolCallId: 'a', outcome: 'unknown', createdAt: base });
    await f.recovery.startup();
    expect(f.ledger.get('runs', scope.runId)?.reviewReason).toBe('tool_outcome_unknown');
    expect(f.ledger.get('checkpoints', 'check-old')?.error).toBe('tool_outcome_unknown');
    await expect(f.recovery.act(scope, user, { type: 'continue' })).resolves.toMatchObject({ continued: [], needsReview: ['old'] });
    await expect(f.recovery.act(scope, user, { type: 'skip', subjectId: 'old' })).rejects.toThrow('核验');
  });

  it('同一编号跨步骤和跨回合复用，旧回合未知不污染新回合，重复结果不增写', async () => {
    const f = await fixture();
    const first = { type: 'tool/result', data: { turn: 7, step: 1, message: { toolCallId: 'a' }, code: 'TOOL_NOT_STARTED' } };
    const second = { type: 'tool/result', data: { turn: 7, step: 2, message: { source: { kind: 'tool', callId: 'a' } },
      error: { code: 'TOOL_OUTCOME_UNKNOWN' } } };
    f.setSession('worker', [first, first, { type: 'tool/call', data: { turn: 7, step: 2, callId: 'a' } }, second,
      end('7', 'interrupted'), { type: 'turn/start', data: { turn: 8 } },
      { type: 'tool/result', data: { call: { id: 'a' }, result: { error: { code: 'TOOL_NOT_STARTED' } } } }, end('8', 'interrupted')]);
    for (const turn of ['7', '8']) {
      await f.ledger.put('tasks', task(turn, { claimedTurn: turn }));
      await f.checkpoint(turn);
    }
    await f.recovery.startup();
    expect(f.ledger.list('interrupts').map(row => [row.turnSeq, row.outcome])).toEqual([[7, 'known'], [7, 'unknown'], [8, 'known']]);
    await expect(f.recovery.act(scope, user, { type: 'continue' })).resolves.toMatchObject({ continued: ['8'], needsReview: ['7'] });
    expect(f.nativeRuntime.continueExecution).toHaveBeenCalledOnce();
  });

  it.each([{}, { toolCallId: ' ' }, { callId: 'a', message: { toolCallId: 'b' } },
    { message: { toolCallId: 'a', source: { callId: 'b' } } }])('编号缺失或冲突时不捏造证据，也不允许其他调用放行 %j', async fields => {
    const f = await fixture();
    f.setSession('worker', [{ type: 'tool/result', data: { turn: 7, ...fields, error: { code: 'TOOL_OUTCOME_UNKNOWN' } } },
      tool('7', 'safe', 'TOOL_NOT_STARTED'), end('7', 'interrupted')]);
    await f.ledger.put('tasks', task('uncertain'));
    await f.checkpoint('uncertain');
    await f.recovery.startup();
    expect(f.ledger.list('interrupts').map(row => row.toolCallId)).toEqual(['safe']);
    expect(f.ledger.get('tasks', 'uncertain')?.reviewReason).toBe('tool_outcome_unknown');
    await expect(f.recovery.act(scope, user, { type: 'continue' })).resolves.toMatchObject({ continued: [] });
    expect(f.nativeRuntime.continueExecution).not.toHaveBeenCalled();
  });

  it('同一回合有未开始和结果未知的调用，重启后两次继续均保留待核验与外部文件', async () => {
    const f = await fixture();
    const output = join(f.directory, 'already-written.txt');
    await writeFile(output, '写入已发生，回执尚未落盘');
    f.setSession('worker', [tool('7', 'second', 'TOOL_NOT_STARTED'), tool('7', 'first', 'TOOL_OUTCOME_UNKNOWN'), end('7', 'interrupted')]);
    await f.ledger.put('tasks', task('mixed'));
    await f.checkpoint('mixed');
    await f.recovery.startup();
    for (let i = 0; i < 2; i++) {
      await expect(f.recovery.act(scope, user, { type: 'continue', subjectId: 'mixed' }))
        .resolves.toMatchObject({ continued: [], needsReview: ['mixed'] });
    }
    expect(f.nativeRuntime.continueExecution).not.toHaveBeenCalled();
    expect(f.ledger.get('tasks', 'mixed')).toMatchObject({ status: 'needs_review', reviewReason: 'tool_outcome_unknown', attempt: 1 });
    expect(f.ledger.list('interrupts')).toHaveLength(2);
    expect(await readFile(output, 'utf8')).toBe('写入已发生，回执尚未落盘');
  });

  it.each([false, true])('DSH 同一步补闭两条结果，原生和旧版混用=%s，重复启动后仍需人工核验', async mixed => {
    const f = await fixture();
    // 取自原生 interruptedTurnClosers，调用编号在 message 内，保留实际归属字段。
    const result = (callId: string, code: string) => ({
      type: 'tool/result', surfaceOp: 'append',
      data: { turn: 7, step: 1, ...(mixed && callId === 'second' ? { toolCallId: callId } : {}),
        message: { toolCallId: callId, source: { kind: 'tool', callId }, isError: true }, error: { code } },
    });
    f.setSession('worker', [
      { type: 'turn/start', data: { turn: 7 } }, { type: 'step/start', data: { turn: 7, step: 1 } },
      { type: 'assistant/message', data: { turn: 7, step: 1, message: { content: ['first', 'second'].map(id => ({ type: 'tool-call', id })) } } },
      { type: 'tool/call', data: { turn: 7, step: 1, callId: 'first' } },
      result('first', 'TOOL_OUTCOME_UNKNOWN'), result('second', 'TOOL_NOT_STARTED'),
      { type: 'step/end', data: { turn: 7, step: 1 } }, { type: 'turn/end', data: { turn: 7, reason: { kind: 'interrupted' } } },
    ]);
    await f.ledger.put('tasks', task('native', mixed ? { status: 'needs_review', reviewReason: 'interrupted_turn_open' } : {}));
    await f.checkpoint('native');
    await f.recovery.startup();
    await expect(f.recovery.act(scope, user, { type: 'continue' })).resolves.toMatchObject({ continued: [], needsReview: ['native'] });
    expect(f.nativeRuntime.continueExecution).not.toHaveBeenCalled();
    expect(f.ledger.get('tasks', 'native')).toMatchObject({ status: 'needs_review', attempt: 1, reviewReason: 'tool_outcome_unknown' });
    const rows = f.ledger.list('interrupts');
    expect(rows).toMatchObject([{ toolCallId: 'first', turnSeq: 7, outcome: 'unknown' },
      { toolCallId: 'second', turnSeq: 7, outcome: 'known', resolution: 'TOOL_NOT_STARTED' }]);
    const notices = f.notices.length;
    f.advance(1000);
    await new RecoveryCoordinator(f.recoveryOptions).startup();
    expect(f.notices).toHaveLength(notices);
    expect(f.ledger.list('interrupts')).toEqual(rows);
    await expect(f.recovery.act(scope, user, { type: 'skip', subjectId: 'native' })).rejects.toThrow('核验');
    await expect(f.recovery.act(scope, user, { type: 'retry', subjectId: 'native', attempt: 1 })).rejects.toThrow('核验');
    await expect(f.recovery.act(scope, user, { type: 'complete', input: { taskId: 'native', attempt: 1,
      completionNote: '尚未核验', artifactsConfirmed: true } })).rejects.toThrow('核验');
  });

  it('先补齐意图并把在跑节点转待核验，再沿父子顺序恢复，归档和创建中成员不唤醒', async () => {
    const f = await fixture();
    await f.ledger.beginIntent({ key: 'creation-intent', action: 'creating', targetId: 'worker' });
    await f.ledger.put('agents', member('missing'));
    await f.ledger.put('agents', member('creating', { status: 'creating' }));
    await f.ledger.put('agents', member('archived', { status: 'archived', inRoster: false }));
    await f.ledger.put('tasks', task('lost', { assigneeId: 'missing' }));
    await f.ledger.put('tasks', task('lag'));
    await f.recovery.startup();
    expect(f.checked.map(row => row.agentId)).toEqual(['root', 'worker', 'missing', 'grandchild']);
    expect(f.checked.every(row => row.status === 'needs_review')).toBe(true);
    expect(f.reconcileIntent).toHaveBeenCalledOnce();
    expect(f.ledger.listPendingIntents()).toEqual([]);
    expect(f.ledger.get('agents', 'missing')?.status).toBe('orphaned');
    expect(f.ledger.get('agents', 'creating')?.status).toBe('creating');
    expect(f.ledger.get('tasks', 'lost')?.reviewReason).toBe('session_missing');
    expect(f.ledger.get('tasks', 'lag')?.reviewReason).toBe('checkpoint_lag');
  });

  it('保留当前审批，将旧执行次数或摘要不匹配的未决审批移出队列，历史驳回可查', async () => {
    const f = await fixture();
    await f.ledger.put('tasks', task('completed', { status: 'completed', outputDigest: 'digest' }));
    for (const card of [approval('valid', 'completed'), approval('old-attempt', 'completed', { attempt: 2 }),
      approval('old-digest', 'completed', { outputDigest: 'different' }), approval('rejected', 'completed', { status: 'rejected', comment: '需改进' })]) {
      await f.ledger.put('approvals', card);
    }
    await f.recovery.startup();
    expect(f.ledger.get('approvals', 'valid')?.status).toBe('pending');
    expect(f.ledger.get('approvals', 'old-attempt')?.status).toBe('superseded');
    expect(f.ledger.get('approvals', 'old-digest')?.status).toBe('superseded');
    expect(f.ledger.get('approvals', 'rejected')).toMatchObject({ status: 'rejected', comment: '需改进' });
  });

  it('逐任务继续等待回复、复查依赖、失效后新开执行，不使用界面焦点', async () => {
    const f = await fixture();
    await f.ledger.put('runs', { ...f.run, currentTaskId: 'wrong-focus' });
    for (const row of [task('waiting', { status: 'awaiting_reply', pendingQuestionIds: ['question'], waitingSince: base }),
      task('skipped-upstream', { status: 'skipped' }), task('unknown-upstream', { status: 'needs_review', reviewReason: 'tool_outcome_unknown' }),
      task('ready-after-reply', { status: 'blocked', dependsOn: ['skipped-upstream'] }),
      task('invalidated', { status: 'invalidated', dependsOn: ['skipped-upstream'] }),
      task('blocked', { status: 'blocked', dependsOn: ['unknown-upstream'] })]) await f.ledger.put('tasks', row);
    await f.recovery.startup();
    const result = await f.recovery.act(scope, user, { type: 'continue' });
    expect(result).toMatchObject({ waiting: ['waiting'], needsReview: ['unknown-upstream'] });
    expect(f.ledger.get('tasks', 'waiting')?.status).toBe('awaiting_reply');
    expect(f.ledger.get('tasks', 'blocked')?.status).toBe('blocked');
    expect(f.ledger.get('tasks', 'invalidated')).toMatchObject({ status: 'assigned', attempt: 2 });
    expect(f.ledger.get('tasks', 'ready-after-reply')?.attempt).toBe(2);
    expect(f.ledger.get('runs', scope.runId)?.currentTaskId).toBe('wrong-focus');
  });

  it('人工核验完成复用同一写入服务并按依赖放行，留下备注与检查点', async () => {
    const f = await fixture();
    await f.ledger.put('runs', { ...f.run, status: 'needs_review' });
    await f.ledger.put('tasks', task('manual', { status: 'needs_review' }));
    await f.ledger.put('tasks', task('downstream', { status: 'blocked', dependsOn: ['manual'] }));
    await f.ledger.put('approvals', approval('manual-gate', 'manual'));
    await f.recovery.act(scope, user, { type: 'complete', input: {
      taskId: 'manual', attempt: 1, completionNote: '已对照产物', artifactsConfirmed: true,
    } });
    expect(f.ledger.get('tasks', 'manual')).toMatchObject({ status: 'completed', completionSource: 'manual', completionNote: '已对照产物' });
    expect(f.ledger.list('checkpoints')).toContainEqual(expect.objectContaining({ subjectId: 'manual', status: 'completed' }));
    expect(f.ledger.get('approvals', 'manual-gate')?.status).toBe('cancelled');
    expect(f.ledger.get('tasks', 'downstream')?.status).toBe('assigned');
    expect(f.ledger.list('mailbox').some(row => row.kind === 'node_result')).toBe(false);
  });

  it('用户跳过留下检查点，只有其他上游也满足时才派发，并关闭临时执行者未决审批', async () => {
    const f = await fixture();
    await f.ledger.put('agents', member('temporary', { lifecycle: 'temporary', inRoster: false }));
    await f.ledger.put('tasks', task('held', { status: 'needs_review', assigneeId: 'temporary', execution: 'temporary-agent' }));
    await f.ledger.put('tasks', task('another', { status: 'needs_review' }));
    await f.ledger.put('tasks', task('unblocked', { status: 'blocked', dependsOn: ['held'] }));
    await f.ledger.put('tasks', task('still-blocked', { status: 'blocked', dependsOn: ['held', 'another'] }));
    await f.ledger.put('approvals', approval('temporary-card', 'held', { subjectId: 'temporary' }));
    await f.recovery.act(scope, user, { type: 'skip', subjectId: 'held' });
    expect(f.ledger.get('tasks', 'held')?.status).toBe('skipped');
    expect(f.ledger.list('checkpoints')).toContainEqual(expect.objectContaining({ status: 'skipped', subjectId: 'held' }));
    expect(f.ledger.get('approvals', 'temporary-card')?.status).toBe('cancelled');
    expect(f.ledger.get('agents', 'temporary')?.status).toBe('archived');
    expect(f.ledger.get('tasks', 'unblocked')?.status).toBe('assigned');
    expect(f.ledger.get('tasks', 'still-blocked')?.status).toBe('blocked');
  });
});

describe('Task 7.1 九态消息及挂起复核', () => {
  it('按原生收件和收轮证据对账九态，送达缺证据不重投，待核验消息继续挂起', async () => {
    const f = await fixture();
    f.setSession('root', [end('1', 'completed'), end('2', 'interrupted')]);
    const rows = [message('queued', 'queued', { sequenceNo: 1 }), message('delivering', 'delivering', { sequenceNo: 2 }),
      message('delivered', 'delivered', { sequenceNo: 3 }), message('claimed', 'claimed', { sequenceNo: 4, claimedTurn: '3' }),
      message('suspended', 'suspended', { sequenceNo: 5 }), message('failed', 'failed', { sequenceNo: 6 }),
      message('dead', 'dead_letter', { sequenceNo: 7 }), message('discarded', 'discarded', { sequenceNo: 8 }),
      message('completed', 'completed', { sequenceNo: 9 }), message('open', 'queued', { sequenceNo: 10, senderTurn: 'open', deliveryMode: 'immediate' }),
      message('abnormal', 'queued', { sequenceNo: 11, senderTurn: '2' })];
    f.setSession('worker', [end('3', 'completed')], [nativeMessage(rows[1]!)]);
    for (const row of rows) await f.seedMessage(row);
    await f.mailbox.startup(scope.roomId);
    const statuses = Object.fromEntries(f.ledger.list('mailbox').map(row => [row.messageId, row.status]));
    expect(statuses).toEqual({ queued: 'queued', delivering: 'delivered', delivered: 'delivered', claimed: 'completed', suspended: 'suspended',
      failed: 'failed', dead: 'dead_letter', discarded: 'discarded', completed: 'completed', open: 'queued', abnormal: 'suspended' });
    expect(f.mailNotices).toContainEqual(expect.objectContaining({ kind: 'needs_review', reason: 'delivery_unconfirmed', message: expect.objectContaining({ messageId: 'delivered' }) }));
    expect(f.mailNotices).toContainEqual(expect.objectContaining({ kind: 'needs_review', reason: 'sender_turn_open', message: expect.objectContaining({ messageId: 'open' }) }));
    expect(f.followup).not.toHaveBeenCalled();
  });

  it('逐条核验版本、执行次数、原生 Inbox 和用户丢弃，审计记录每个决定', async () => {
    const f = await fixture();
    await f.ledger.put('tasks', task('execution', { status: 'assigned', taskVersion: 2, attempt: 2 }));
    const baseMessage = { kind: 'task_assign', taskId: 'execution', taskVersion: 2, payload: { executionAttempt: 2 } } as const;
    const rows = [message('version', 'suspended', { ...baseMessage, taskVersion: 1 }),
      message('attempt', 'suspended', { ...baseMessage, sequenceNo: 2, payload: { executionAttempt: 1 } }),
      message('found', 'suspended', { ...baseMessage, sequenceNo: 3 }), message('discard', 'suspended', { sequenceNo: 4 })];
    f.setSession('worker', [], [nativeMessage(rows[2]!)]);
    for (const row of rows) await f.seedMessage(row);
    await f.mailbox.startup(scope.roomId);
    expect(f.ledger.list('mailbox').every(row => row.status === 'suspended')).toBe(true);
    for (const row of rows.slice(0, 3)) await f.recovery.act(scope, user, { type: 'resume_message', messageId: row.messageId });
    await f.recovery.act(scope, user, { type: 'discard_message', messageId: 'discard' });
    expect(f.ledger.get('mailbox', 'version')?.status).toBe('dead_letter');
    expect(f.ledger.get('mailbox', 'attempt')?.status).toBe('dead_letter');
    expect(f.ledger.get('mailbox', 'found')?.status).toBe('delivered');
    expect(f.ledger.get('mailbox', 'discard')?.status).toBe('discarded');
    expect(f.followup).not.toHaveBeenCalled();
    expect(f.ledger.list('audit').map(row => row.action)).toEqual(['resume', 'resume', 'resume', 'discard']);
  });

  it('查明未送达时按 2、8、30 秒退避，耗尽后进死信并记录审计', async () => {
    const f = await fixture();
    f.setSession('root', [end('1', 'completed')]);
    await f.seedMessage(message('retrying', 'delivering'));
    const delays = [2_000, 8_000, 30_000];
    for (const [index, delay] of delays.entries()) {
      await f.mailbox.startup(scope.roomId);
      expect(f.ledger.get('mailbox', 'retrying')).toMatchObject({ status: 'queued', attempt: index + 2, nextAttemptAt: f.now() + delay });
      f.advance(delay);
      await f.ledger.update('mailbox', 'retrying', row => ({ ...row, status: 'delivering' }));
    }
    await f.mailbox.startup(scope.roomId);
    expect(f.ledger.get('mailbox', 'retrying')?.status).toBe('dead_letter');
    expect(f.ledger.list('audit')).toContainEqual(expect.objectContaining({ targetId: 'retrying', action: 'dead_letter' }));
  });

  it('用户确认异常发送轮后保持原序和屏障，第二次启动用原生收件证据阻止重复触发', async () => {
    const f = await fixture();
    f.setSession('root', [end('2', 'interrupted')]);
    const first = message('first', 'queued', { senderTurn: '2' });
    const second = message('second', 'queued', { senderTurn: '2', sequenceNo: 2 });
    await f.seedMessage(first);
    await f.seedMessage(second);
    await f.recovery.startup();
    await f.bus.finishStartupReconciliation(scope.roomId);
    expect(f.followup).not.toHaveBeenCalled();
    await f.recovery.act(scope, user, { type: 'resume_message', messageId: 'second' });
    expect(f.followup).not.toHaveBeenCalled();
    await f.recovery.act(scope, user, { type: 'resume_message', messageId: 'first' });
    expect(f.followup).toHaveBeenCalledOnce();
    f.setSession('worker', [], [nativeMessage(first)]);
    await f.mailbox.startup(scope.roomId);
    await f.bus.flush();
    expect(f.followup.mock.calls.map(([input]) => input.source.messageId)).toEqual(['first', 'second']);
    f.setSession('worker', [], [nativeMessage(first), nativeMessage(second)]);
    await new RecoveryCoordinator(f.recoveryOptions).startup();
    expect(f.followup).toHaveBeenCalledTimes(2);
    expect(f.ledger.get('mailbox', 'second')).toMatchObject({ status: 'delivered', sequenceNo: 2, deliveryMode: 'barrier' });
    expect(f.ledger.list('audit').filter(row => row.action === 'resume')).toHaveLength(2);
  });

  it('已领取工作正常收轮但缺业务结果时只结案消息并交人工核验，送达未知的工作挂起', async () => {
    const f = await fixture();
    f.setSession('root', [end('1', 'completed')]);
    f.snapshots.set('worker-session', { header: {}, events: [end('7', 'completed')] });
    await f.ledger.put('tasks', task('claimed-task'));
    await f.ledger.put('tasks', task('pending-task', { status: 'assigned' }));
    await f.seedMessage(message('work', 'claimed', { kind: 'task_assign', taskId: 'claimed-task', taskVersion: 1, claimedTurn: '7' }));
    await f.seedMessage(message('unknown', 'delivering', { kind: 'task_assign', taskId: 'pending-task', taskVersion: 1, sequenceNo: 2 }));
    await f.mailbox.startup(scope.roomId);
    expect(f.ledger.get('mailbox', 'work')?.status).toBe('completed');
    expect(f.ledger.get('tasks', 'claimed-task')?.status).toBe('needs_review');
    expect(f.ledger.get('mailbox', 'unknown')?.status).toBe('suspended');
    expect(f.ledger.get('tasks', 'pending-task')?.status).toBe('needs_review');
  });
});

describe('Task 7.1 失败分流和分级处置', () => {
  it.each(['stopped', 'noExternalEffects', 'ordinaryError'] as const)('超时重试缺少 %s 就只提醒和待核验', async missing => {
    const f = await fixture({ safety: { ...safe, [missing]: false } });
    await f.ledger.put('tasks', task('timeout'));
    await f.checkpoint('timeout');
    f.advance(30 * 60_000 - 1);
    await f.recovery.checkTimeouts();
    expect(f.ledger.get('tasks', 'timeout')?.status).toBe('running');
    f.advance(1);
    await f.recovery.checkTimeouts();
    expect(f.ledger.get('tasks', 'timeout')).toMatchObject({ status: 'needs_review', attempt: 1, retryCount: 0, reviewReason: 'timeout' });
    expect(f.notices).toContainEqual(expect.objectContaining({ reason: 'timeout' }));
    expect(f.lifecycle.stop).not.toHaveBeenCalled();
  });

  it('安全条件齐全也只允许一次超时重试，普通失败用独立的重试次数', async () => {
    const f = await fixture({ safety: safe });
    await f.ledger.put('tasks', task('retry', { reworkCount: 1 }));
    await f.checkpoint('retry');
    f.advance(30 * 60_000);
    await f.recovery.checkTimeouts();
    expect(f.ledger.get('tasks', 'retry')).toMatchObject({ status: 'assigned', attempt: 2, retryCount: 1, reworkCount: 1 });
    await f.ledger.update('tasks', 'retry', row => ({ ...row, status: 'running' }));
    await f.recovery.onFailure(failure('retry', 'timeout', 2));
    expect(f.ledger.get('tasks', 'retry')).toMatchObject({ status: 'needs_review', attempt: 2, retryCount: 1, reworkCount: 1 });
    await f.ledger.put('tasks', task('ordinary', { reworkCount: 2 }));
    await Promise.all([f.recovery.onFailure(failure('ordinary', 'ordinary_error')), f.recovery.onFailure(failure('ordinary', 'ordinary_error'))]);
    expect(f.ledger.get('tasks', 'ordinary')).toMatchObject({ attempt: 2, retryCount: 1, reworkCount: 2 });
  });

  it.each(['user_stop', 'budget_exhausted', 'provider_auth', 'tool_outcome_unknown', 'blocked'] as const)(
    '%s 有单独处置路径且不消耗失败重试次数', async kind => {
      const f = await fixture({ safety: safe });
      await f.ledger.put('tasks', task('work', { status: kind === 'blocked' ? 'blocked' : 'running' }));
      await f.recovery.onFailure(failure('work', kind));
      expect(f.ledger.get('tasks', 'work')).toMatchObject({ retryCount: 0, attempt: 1,
        ...(kind === 'blocked' ? { status: 'blocked' } : { status: 'needs_review', reviewReason: kind }) });
      expect(f.retrySafety).not.toHaveBeenCalled();
      if (kind === 'provider_auth') expect(f.notices[0]?.content).toContain('DSH 设置');
    },
  );

  it('原生模型请求重试和同轮自修正不算节点失败，匹配回合的鉴权错误才派给恢复层', async () => {
    const f = await fixture({ safety: safe });
    await f.ledger.put('tasks', task('node'));
    let listener: ((payload: unknown, event?: unknown) => void) | undefined;
    const handlers = new EventHandlers({ bus: f.bus, coordinator: f.coordinator, locate: () => scope });
    const detach = handlers.attach({ on: (name, fn) => { if (name === 'session/event') listener = fn; } });
    cleanups.push(async () => { detach(); });
    await handlers.handle({ type: 'llm/retry-started', sessionId: 'worker-session' });
    listener?.({ id: 'worker-session' }, { type: 'tool/result', data: { turn: '7', result: '自修正' } });
    expect(f.ledger.get('tasks', 'node')?.retryCount).toBe(0);
    listener?.({ id: 'worker-session' }, { type: 'turn/end', data: { turn: '6', reason: { kind: 'error', error: { status: 401 } } } });
    listener?.({ id: 'worker-session' }, { type: 'turn/end', data: { turn: '7', reason: { kind: 'error', error: { status: 401 } } } });
    await vi.waitFor(() => expect(f.ledger.get('tasks', 'node')?.reviewReason).toBe('provider_auth'));
    expect(f.ledger.get('tasks', 'node')?.retryCount).toBe(0);
  });

  it('审批接续发现返工耗尽时交主管，重复审批通知不会重复升级', async () => {
    const f = await fixture();
    await f.ledger.put('tasks', task('rework', { status: 'needs_review', reviewReason: 'rework_limit', reworkCount: 2 }));
    await f.coordinator.onApprovalDecided(scope);
    await f.coordinator.onApprovalDecided(scope);
    expect(f.notices).toEqual([expect.objectContaining({ reason: 'rework_limit', recipients: ['root'] })]);
    expect(f.ledger.get('tasks', 'rework')).toMatchObject({ retryCount: 0, reworkCount: 2 });
  });

  it('次数耗尽先交主管，连续两轮失败升级用户，主管越权恢复动作被拒', async () => {
    const f = await fixture({ safety: safe });
    await f.ledger.put('tasks', task('exhausted', { retryCount: 3 }));
    await f.recovery.onFailure(failure('exhausted', 'ordinary_error'));
    expect(f.ledger.get('tasks', 'exhausted')?.reviewReason).toBe('retry_limit');
    expect(f.notices.filter(row => row.reason === 'retry_limit').map(row => row.recipients)).toEqual([['root']]);
    await f.recovery.reportEscalation(scope, rootActor, 'exhausted', 'reassign', true);
    expect(f.notices).toHaveLength(1);
    await f.recovery.reportEscalation(scope, rootActor, 'exhausted', 'revise', true);
    expect(f.notices.at(-1)).toMatchObject({ reason: 'supervisor_escalated', recipients: ['user'] });
    await expect(f.recovery.act(scope, rootActor, { type: 'skip', subjectId: 'exhausted' })).rejects.toThrow('无权');
    await expect(f.recovery.act(scope, rootActor, { type: 'complete', input: { taskId: 'exhausted', attempt: 1, completionNote: '检查', artifactsConfirmed: true } })).rejects.toThrow('无权');
    await expect(f.operations.terminateRun(scope, 'root')).rejects.toThrow('授权');
  });
});

describe('Task 7.1 原生停止、软归档与 Host 装配', () => {
  it('普通停止保留原生队列，独立清队列不改变运行账本，终止先停止排程并关闭审批', async () => {
    const f = await fixture();
    await f.ledger.put('tasks', task('work'));
    await f.checkpoint('work');
    await f.ledger.put('approvals', approval('open-gate', 'work'));
    await f.seedMessage(message('queued', 'queued'));
    await f.seedMessage(message('delivered', 'delivered', { sequenceNo: 2 }));
    await f.operations.stopMember(scope.roomId, user.userId, 'worker');
    expect(f.queue.get('worker')).toEqual(['排队输入']);
    const taskBeforeClear = f.ledger.get('tasks', 'work');
    await f.operations.clearQueue(scope.roomId, user.userId, 'grandchild');
    expect(f.queue.get('grandchild')).toEqual([]);
    expect(f.ledger.get('tasks', 'work')).toEqual(taskBeforeClear);
    f.lifecycle.stop.mockImplementation(async () => {
      expect(f.ledger.get('runs', scope.runId)?.status).toBe('cancelled');
      expect((await f.coordinator.reconcile(scope)).dispatched).toEqual([]);
    });
    await f.operations.terminateAll(scope.roomId, user.userId);
    expect(f.ledger.get('mailbox', 'queued')).toMatchObject({ status: 'suspended', suspendReason: 'room_terminated' });
    expect(f.ledger.get('mailbox', 'delivered')?.status).toBe('delivered');
    expect(f.ledger.get('checkpoints', 'check-work')).toBeDefined();
    expect(f.ledger.get('approvals', 'open-gate')?.status).toBe('cancelled');
    expect(f.queue.get('worker')).toEqual(['排队输入']);
  });

  it('软归档清队列并保留历史，整房恢复原常驻名单，单独恢复成员不回名单', async () => {
    const f = await fixture();
    await f.ledger.put('tasks', task('finished', { status: 'completed', artifactRef: 'artifact' }));
    await f.seedMessage(message('queued', 'queued'));
    await f.operations.archiveMember(scope.roomId, user.userId, 'grandchild');
    await f.operations.restoreMember(scope.roomId, user.userId, 'grandchild');
    expect(f.ledger.get('agents', 'grandchild')).toMatchObject({ status: 'active', inRoster: false });
    await f.operations.archiveRoom(scope.roomId, user.userId);
    expect(f.queue.get('root')).toEqual([]);
    expect(f.ledger.get('rooms', scope.roomId)).toMatchObject({ status: 'archived', archivedBy: 'alice' });
    expect(f.ledger.get('mailbox', 'queued')).toMatchObject({ status: 'suspended', suspendReason: 'archive' });
    f.snapshots.delete('worker-session');
    await f.operations.restoreRoom(scope.roomId, user.userId);
    expect(f.ledger.get('rooms', scope.roomId)).toMatchObject({ status: 'active' });
    expect(f.ledger.get('agents', 'root')).toMatchObject({ status: 'active', inRoster: true });
    expect(f.ledger.get('agents', 'worker')?.status).toBe('orphaned');
    expect(f.ledger.get('agents', 'grandchild')?.inRoster).toBe(false);
    expect(f.ledger.get('runs', scope.runId)?.status).toBe('needs_review');
    expect(f.ledger.get('tasks', 'finished')).toMatchObject({ status: 'completed', artifactRef: 'artifact' });
  });

  it('原生终止在中间失败时保留意图，启动补齐前不重复写业务终态', async () => {
    const f = await fixture();
    await f.ledger.put('tasks', task('work'));
    f.lifecycle.stop.mockRejectedValueOnce(new Error('模拟原生进程退出'));
    await expect(f.operations.terminateAll(scope.roomId, user.userId)).rejects.toThrow('进程退出');
    expect(f.ledger.get('runs', scope.runId)?.status).toBe('cancelled');
    await f.recovery.startup();
    expect(f.ledger.list('audit').filter(row => row.action === 'terminate_all')).toHaveLength(1);
    await f.operations.recoverLifecycleIntents();
    expect(f.ledger.list('audit').filter(row => row.action === 'terminate_all')).toHaveLength(1);
  });

  it('Host 完成对账后才挂事件和解除启动投递保护，卸载时解除事件和定时检查', async () => {
    const f = await fixture();
    await f.ledger.put('tasks', task('work'));
    const states: string[] = [];
    const disposers: (() => Promise<void>)[] = [];
    const binding = { handlers: new EventHandlers({ bus: f.bus, coordinator: f.coordinator, locate: () => scope }),
      source: { on: vi.fn(() => { states.push('events'); return () => { states.push('detach'); }; }) } };
    const { ledger: _existing, ...options } = f.recoveryOptions;
    await f.bus.close();
    await f.ledger.close();
    const context = { storageDomain: f.storage, logger: { warn: vi.fn() }, roomEvents: binding,
      effect: (setup: () => () => Promise<void>) => { disposers.push(setup()); },
      provide: vi.fn(), createRoomRecovery: (ledger: RunLedger) => ({ options: { ...options,
        approvals: new ApprovalManager({ ledger, tasks: new TaskManager({ ledger, appendAssignment: () => { throw new Error('启动不派活'); } }) }),
        mailbox: new MailboxReconciliation({ ledger }), operations: { ...options.operations, recoverLifecycleIntents: async () => {} },
        runtime: { forDelivery: async () => {
          expect(ledger.get('tasks', 'work')?.status).toBe('needs_review');
          return { kind: 'creating' } as const;
        } },
      },
        ready: () => { states.push('ready'); }, finishStartup: (roomId: string) => { states.push(`bus:${roomId}`); },
      }) };
    cleanups.push(async () => { for (const dispose of disposers.splice(0).reverse()) await dispose(); });
    await apply(context);
    expect(states[0]).toBe('ready');
    expect(states.at(-1)).toBe('bus:room');
    expect(context.provide).toHaveBeenCalledOnce();
    for (const dispose of disposers.splice(0).reverse()) await dispose();
    expect(states.filter(state => state === 'detach')).toHaveLength(states.filter(state => state === 'events').length);
  });
});
