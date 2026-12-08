import { mkdtemp, rm } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain';
import { JsonStorageBackend } from '@deepseek-ai/dsh-storage-json';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RoomOperations } from '../../src/application';
import { RoomMessageBus } from '../../src/bus';
import { ROOM_HOST_PATH } from '../../src/contracts/room-actions';
import type { RoomAction, RoomChangePoll, RoomHostRequest, RoomHostResult, RoomQuery } from '../../src/contracts/room-actions';
import type { RoomApprovalView, RoomReadView, RoomReportDetailView, RoomTimelineEventView } from '../../src/contracts/room-views';
import { ApprovalManager, RoomSetup, TaskManager, TemplateCatalog } from '../../src/domain';
import { registerRoomEndpoints, RoomEndpoints } from '../../src/host-api/room-endpoints';
import type { RoomWebContext } from '../../src/host-api/room-endpoints';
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

function barrier() {
  let resolve = () => {};
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

async function fixture(executionMode: 'approval-required' | 'autonomous' = 'autonomous') {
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
  const ledger = await RunLedger.open(new DomainFacility(
    storageContext as unknown as ConstructorParameters<typeof DomainFacility>[0], { backend: 'json' },
  ));
  cleanups.push(() => ledger.close());
  const room = (roomId: string, limit: number): RoomRecord => ({
    roomId, title: '同名房间', mode: 'supervisor', status: 'active', configSnapshot: { configVersion: 1, workingDirectory: workspace, executionMode },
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
  const operations: RoomOperations = new RoomOperations({ ledger, now: () => epoch,
    users: { ledger, tasks, approvals, reports: bus, coordinator, directMessage: nativeMessage,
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
  const templates = new TemplateCatalog({ store: { list: () => [], put: () => {}, remove: () => {} }, validatePipeline: () => [] });
  const setup = new RoomSetup({ ledger, catalog: templates, validateModel: () => {}, validatePipeline: () => [], now: () => epoch });
  const views = new RoomReadModels({ ledger,
    readActivity: agent => agent.agentId === workerId ? { activity: 'waiting_input', lastActivityAt: epoch + 6 } : 'idle',
    readSession: async sessionId => sessionId === workerId
      ? [{ type: 'assistant/message', seq: 7, timestamp: epoch + 5, messageId: 'native-source' }] : [],
  });
  const resolveSession = vi.fn(async (user: { userId: string }, roomId: string) => user.userId === owner.userId ||
    (user.userId === guest.userId && roomId === other.roomId)
    ? { sessionId: roomId, agentId: roomId, workspace, sandbox: 'workspace-write' as const, title: '同名房间' } : undefined);
  const endpoints = new RoomEndpoints({ ledger, views, operations, templates, setup, recovery, resolveSession });
  cleanups.push(() => endpoints.close());
  return {
    ledger, approvals, endpoints, nativeArchive, nativeRestore, nativeMessage, nativeStop, nativeClear, resolveSession,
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
