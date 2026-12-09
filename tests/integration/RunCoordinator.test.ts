import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain';
import { JsonStorageBackend } from '@deepseek-ai/dsh-storage-json';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RunCoordinator, RoomOperations, RoundtableConsensus, UserInputFanout } from '../../src/application';
import { RoomMessageBus } from '../../src/bus';
import { ApprovalManager, CompletionWriter, TaskManager } from '../../src/domain';
import { EventHandlers } from '../../src/events';
import { RunLedger } from '../../src/storage';
import type { AgentRecord, RoomRecord, RunRecord, TaskRecord } from '../../src/types';

const now = 1_800_000_000_000;
const roomId = 'room';
const runId = 'run';
const scope = { roomId, runId };
const user = { source: 'user', userId: 'user' } as const;
const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.useRealTimers();
});

const model = { provider: 'provider', model: 'model' };

function member(agentId: string, overrides: Partial<AgentRecord> = {}): AgentRecord {
  return {
    agentId, sessionId: `${agentId}-session`, roomId, name: agentId, role: '执行', lifecycle: 'resident', inRoster: true,
    status: 'active', promptProfile: {}, ...model, tools: {}, skills: [], exitGate: 'none',
    ...(agentId === 'root' ? {} : { parentAgentId: 'root' }), ...overrides,
  };
}

function task(id: string, overrides: Partial<TaskRecord> = {}): TaskRecord {
  return {
    roomId, runId, taskId: id, taskVersion: 1, attempt: 1, retryCount: 0, reworkCount: 0, status: 'assigned',
    assigneeId: 'worker', title: id, objective: `完成 ${id}`, acceptance: [], writeScope: [], dependsOn: [],
    priority: 'normal', createdBy: 'root', createdAt: now, updatedAt: now, ...overrides,
  };
}

async function fixture(options: { workerExitGate?: AgentRecord['exitGate']; mode?: RoomRecord['mode'] } = {}) {
  const mode = options.mode ?? 'supervisor';
  const workspace = await mkdtemp(join(tmpdir(), 'room-coordinator-'));
  cleanups.push(() => rm(workspace, { recursive: true, force: true }));
  const backend = new JsonStorageBackend(join(workspace, 'ledger'));
  cleanups.push(() => backend.close());
  const context = { emit: vi.fn(), logger: { warn: vi.fn() }, storage: { backend: { get: () => backend } } };
  const ledger = await RunLedger.open(new DomainFacility(
    context as unknown as ConstructorParameters<typeof DomainFacility>[0], { backend: 'json' },
  ));
  cleanups.push(() => ledger.close());
  let clock = now;
  let id = 0;
  const newId = () => `id-${++id}`;
  const root = member('root');
  const worker = member('worker', options.workerExitGate === undefined ? {} : { exitGate: options.workerExitGate });
  const reviewer = member('reviewer');
  const room: RoomRecord = {
    roomId, mode, title: '协作房间', status: 'active', lastEventSeq: 5,
    configSnapshot: { configVersion: 1, workingDirectory: workspace, executionMode: 'autonomous' },
    budget: { limit: 100_000, policy: 'alert' }, createdAt: now, updatedAt: now,
  };
  const run: RunRecord = { roomId, runId, mode, status: 'running', configVersion: 1, planVersion: 0, activeGateCount: 0, updatedAt: now };
  await ledger.transaction(tx => {
    tx.put('rooms', room);
    tx.put('runs', run);
    for (const agent of [root, worker, reviewer]) tx.put('agents', agent);
  });
  const tasks = new TaskManager({ ledger, appendAssignment: () => { throw new Error('测试不经过任务创建入口'); }, now: () => clock, newId });
  const approvals = new ApprovalManager({ ledger, tasks, now: () => clock, newId });
  const completions = new CompletionWriter({ ledger, tasks, now: () => clock, newId });
  const approvalWriter = new CompletionWriter({
    ledger, tasks, now: () => clock, newId,
    stageNodeApproval: (tx, facts) => approvals.stageNodeApproval(tx, facts),
  });
  const tempCreates: AgentRecord[] = [];
  const tempArchives: AgentRecord[] = [];
  const temporary = {
    create: vi.fn(async (record: AgentRecord) => { tempCreates.push(record); }),
    dispatch: vi.fn(async () => ({ messageId: `temporary-dispatch-${tempCreates.length}` })),
    archive: vi.fn(async (record: AgentRecord) => { tempArchives.push(record); }),
  };
  const notices: string[] = [];
  const runtime = {
    forDelivery: async () => ({ kind: 'creating' as const }),
  };
  const bus = new RoomMessageBus({
    ledger, runtime, authorize: () => true, systemBinding: request => request.to,
    dispatchCommitted: (message, reader) => {
      if (message.taskId === undefined) return false;
      const taskRow = reader.get('tasks', message.taskId);
      if (taskRow) return taskRow.assigneeId === message.targetId;
      const step = reader.get('pipeline_steps', message.taskId);
      const pipelineRun = message.runId === undefined ? undefined : reader.get('pipeline_runs', message.runId);
      const pipeline = pipelineRun === undefined ? undefined : reader.get('pipelines', pipelineRun.pipelineId);
      return step !== undefined && pipeline !== undefined && pipeline.agentBindings[step.nodeId] === message.targetId;
    },
    canReadReport: () => true, buildContext: message => message.content, readSenderTurn: () => undefined,
    now: () => clock, newId,
  });
  cleanups.push(async () => { await bus.close(); });
  const coordinator = new RunCoordinator({
    ledger, tasks, bus, temporary, notify: notice => { notices.push(`${notice.kind}:${notice.subjectId ?? ''}`); },
    now: () => clock, newId,
  });
  const operations = new RoomOperations({ ledger, completions, coordinator, publish: request => bus.publish(request), now: () => clock });
  return {
    workspace, ledger, room, run, root, worker, reviewer, tasks, approvals, completions, approvalWriter, bus, coordinator, operations,
    temporary, notices, tempCreates, tempArchives,
    advance(ms: number) { clock += ms; },
    seedTask(row: TaskRecord) { return ledger.put('tasks', row); },
    async seedTaskAndClaim(row: TaskRecord, turn = 'turn-a') {
      await ledger.put('tasks', row);
      await coordinator.reconcile(scope);
      const assignment = ledger.list('mailbox').find(message => message.kind === 'task_assign' && message.taskId === row.taskId && message.status === 'queued');
      if (!assignment) throw new Error('缺少任务指派消息');
      const evidence = { kind: 'multiagent-room', messageId: assignment.messageId, runId: assignment.runId, from: assignment.from };
      await bus.onInboxReceipt({ kind: 'inserted', sessionId: worker.sessionId, evidence });
      await bus.onInboxReceipt({ kind: 'claimed', sessionId: worker.sessionId, turn, evidence });
      await coordinator.onInboxClaimed({ roomId, runId, sessionId: worker.sessionId, turn });
      return assignment;
    },
    assignment(taskId: string) {
      return ledger.list('mailbox').find(message => message.kind === 'task_assign' && message.taskId === taskId);
    },
    dispatchRequests() {
      return ledger.list('mailbox').filter(message => message.kind === 'task_assign');
    },
  };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

const resultInput = (taskId: string, overrides: Record<string, unknown> = {}) => ({
  taskId, taskVersion: 1, attempt: 1, status: 'completed' as const, summary: '已完成', artifacts: [], payload: {}, ...overrides,
});

describe('Task 6.2 运行协调与任务推进', () => {
  it('排队、送达、领取三个事件只在领取时写开工与开始检查点', async () => {
    const f = await fixture();
    await f.ledger.put('tasks', task('A'));
    await f.coordinator.reconcile(scope);
    const assignment = f.assignment('A');
    expect(assignment?.status).toBe('queued');
    expect(f.ledger.get('tasks', 'A')?.status).toBe('assigned');
    expect(f.ledger.list('checkpoints')).toEqual([]);

    await f.bus.onInboxReceipt({ kind: 'inserted', sessionId: f.worker.sessionId, evidence: {
      kind: 'multiagent-room', messageId: assignment!.messageId, runId: assignment!.runId, from: assignment!.from,
    } });
    expect(f.ledger.get('tasks', 'A')?.status).toBe('assigned');
    expect(f.ledger.list('checkpoints')).toEqual([]);

    await f.bus.onInboxReceipt({ kind: 'claimed', sessionId: f.worker.sessionId, turn: 'turn-a', evidence: {
      kind: 'multiagent-room', messageId: assignment!.messageId, runId: assignment!.runId, from: assignment!.from,
    } });
    await f.coordinator.onInboxClaimed({ roomId, runId, sessionId: f.worker.sessionId, turn: 'turn-a' });
    expect(f.ledger.get('tasks', 'A')).toMatchObject({ status: 'running', claimedTurn: 'turn-a' });
    expect(f.ledger.list('checkpoints')).toMatchObject([{ subjectType: 'task', subjectId: 'A', status: 'running', attempt: 1 }]);
  });

  it('缺结果、回合不符或审批未过都不派下游，三项齐备后只派一次', async () => {
    const f = await fixture();
    await f.ledger.put('tasks', task('A'));
    await f.ledger.put('tasks', task('B', { assigneeId: 'reviewer', dependsOn: ['A'] }));
    await f.seedTaskAndClaim(task('A'));

    await f.completions.writeNodeResult(scope, { source: 'model', agentId: 'worker', senderTurn: 'turn-a' }, resultInput('A'));
    await f.coordinator.onNodeResultCommitted(scope);
    expect(f.dispatchRequests().filter(message => message.taskId === 'B')).toHaveLength(0);

    await f.coordinator.onTurnEnd({ roomId, runId, sessionId: f.worker.sessionId, turn: 'wrong-turn', outcome: 'completed' });
    expect(f.dispatchRequests().filter(message => message.taskId === 'B')).toHaveLength(0);

    await f.coordinator.onTurnEnd({ roomId, runId, sessionId: f.worker.sessionId, turn: 'turn-a', outcome: 'completed' });
    expect(f.dispatchRequests().filter(message => message.taskId === 'B')).toHaveLength(1);
    await f.coordinator.onTurnEnd({ roomId, runId, sessionId: f.worker.sessionId, turn: 'turn-a', outcome: 'completed' });
    await f.coordinator.onNodeResultCommitted(scope);
    expect(f.dispatchRequests().filter(message => message.taskId === 'B')).toHaveLength(1);
  });

  it('结果先落库时收轮与结果回调的先后顺序不影响唯一一次派发', async () => {
    const f = await fixture();
    await f.ledger.put('tasks', task('A'));
    await f.ledger.put('tasks', task('B', { assigneeId: 'reviewer', dependsOn: ['A'] }));
    await f.seedTaskAndClaim(task('A'));
    await f.completions.writeNodeResult(scope, { source: 'model', agentId: 'worker', senderTurn: 'turn-a' }, resultInput('A'));

    await f.coordinator.onTurnEnd({ roomId, runId, sessionId: f.worker.sessionId, turn: 'turn-a', outcome: 'completed' });
    await f.coordinator.onNodeResultCommitted(scope);
    expect(f.dispatchRequests().filter(message => message.taskId === 'B')).toHaveLength(1);
  });

  it('缺结果且没有提问时转待核验，不派下游', async () => {
    const f = await fixture();
    await f.ledger.put('tasks', task('A'));
    await f.ledger.put('tasks', task('B', { assigneeId: 'reviewer', dependsOn: ['A'] }));
    await f.seedTaskAndClaim(task('A'));
    await f.coordinator.onTurnEnd({ roomId, runId, sessionId: f.worker.sessionId, turn: 'turn-a', outcome: 'completed' });
    expect(f.ledger.get('tasks', 'A')).toMatchObject({ status: 'needs_review', reviewReason: 'missing_result' });
    expect(f.dispatchRequests().filter(message => message.taskId === 'B')).toHaveLength(0);
  });

  it('异常收轮直接转待核验并通知，不派下游', async () => {
    const f = await fixture();
    await f.ledger.put('tasks', task('A'));
    await f.ledger.put('tasks', task('B', { assigneeId: 'reviewer', dependsOn: ['A'] }));
    await f.seedTaskAndClaim(task('A'));
    await f.coordinator.onTurnEnd({ roomId, runId, sessionId: f.worker.sessionId, turn: 'turn-a', outcome: 'aborted' });
    expect(f.ledger.get('tasks', 'A')).toMatchObject({ status: 'needs_review', reviewReason: 'turn_aborted' });
    expect(f.dispatchRequests().filter(message => message.taskId === 'B')).toHaveLength(0);
    expect(f.notices).toContain('turn_failed:A');
  });

  it('节点审批未通过时下游保持阻塞，批准后只派发一次', async () => {
    const f = await fixture({ workerExitGate: 'user' });
    await f.ledger.put('tasks', task('A'));
    await f.ledger.put('tasks', task('B', { assigneeId: 'reviewer', dependsOn: ['A'] }));
    await f.seedTaskAndClaim(task('A'));
    await f.approvalWriter.writeNodeResult(scope, { source: 'model', agentId: 'worker', senderTurn: 'turn-a' }, resultInput('A'));
    const card = f.approvals.listApprovals(scope).find(row => row.gateType === 'node_exit' && row.status === 'pending');
    expect(card).toBeDefined();
    await f.coordinator.onTurnEnd({ roomId, runId, sessionId: f.worker.sessionId, turn: 'turn-a', outcome: 'completed' });
    expect(f.dispatchRequests().filter(message => message.taskId === 'B')).toHaveLength(0);

    await f.approvals.decide(scope, user, { approvalId: card!.approvalId, decision: 'approve' });
    await f.coordinator.onApprovalDecided(scope);
    expect(f.dispatchRequests().filter(message => message.taskId === 'B')).toHaveLength(1);
  });

  it('只有已送达提问进入等待回复，全部答复后恢复执行，24 小时只提醒', async () => {
    const f = await fixture();
    await f.ledger.put('tasks', task('A'));
    await f.seedTaskAndClaim(task('A'));
    const question = await f.bus.publish({
      roomId, runId, actor: { source: 'model', agent: f.worker }, senderSessionId: f.worker.sessionId, senderTurn: 'turn-a',
      to: f.root.agentId, kind: 'question', content: '请确认验收口径', idempotencyKey: 'question-1',
    });
    const questionRow = f.ledger.get('mailbox', question.messageId)!;
    await f.coordinator.onTurnEnd({ roomId, runId, sessionId: f.worker.sessionId, turn: 'turn-a', outcome: 'completed' });
    expect(f.ledger.get('tasks', 'A')?.status).toBe('running');

    await f.bus.onInboxReceipt({ kind: 'inserted', sessionId: f.root.sessionId, evidence: {
      kind: 'multiagent-room', messageId: questionRow.messageId, runId: questionRow.runId, from: questionRow.from,
    } });
    await f.coordinator.onDeliverySignal({ kind: 'inserted', message: f.ledger.get('mailbox', question.messageId)! });
    expect(f.ledger.get('tasks', 'A')).toMatchObject({ status: 'awaiting_reply', pendingQuestionIds: [question.messageId] });
    expect(f.ledger.list('checkpoints')).toMatchObject([{ status: 'awaiting_reply' }]);
    await f.coordinator.onDeliverySignal({ kind: 'inserted', message: f.ledger.get('mailbox', question.messageId)! });
    expect(f.ledger.get('tasks', 'A')).toMatchObject({ status: 'awaiting_reply', pendingQuestionIds: [question.messageId] });

    expect(await f.coordinator.checkReplyWait(scope)).toBe(0);
    f.advance(24 * 60 * 60 * 1000);
    expect(await f.coordinator.checkReplyWait(scope)).toBe(1);
    expect(await f.coordinator.checkReplyWait(scope)).toBe(0);

    const reply = await f.bus.publish({
      roomId, runId, actor: { source: 'model', agent: f.root }, senderSessionId: f.root.sessionId, senderTurn: 'reply-turn',
      to: f.worker.agentId, kind: 'notice', content: '已确认', correlationId: question.messageId, idempotencyKey: 'reply-1',
    });
    const replyRow = f.ledger.get('mailbox', reply.messageId)!;
    await f.bus.onInboxReceipt({ kind: 'inserted', sessionId: f.worker.sessionId, evidence: {
      kind: 'multiagent-room', messageId: replyRow.messageId, runId: replyRow.runId, from: replyRow.from,
    } });
    await f.bus.onInboxReceipt({ kind: 'claimed', sessionId: f.worker.sessionId, turn: 'reply-turn', evidence: {
      kind: 'multiagent-room', messageId: replyRow.messageId, runId: replyRow.runId, from: replyRow.from,
    } });
    await f.coordinator.onInboxClaimed({ roomId, runId, sessionId: f.worker.sessionId, turn: 'reply-turn' });
    expect(f.ledger.get('tasks', 'A')).toMatchObject({ status: 'running', claimedTurn: 'reply-turn' });
    expect(f.ledger.get('tasks', 'A')?.pendingQuestionIds).toBeUndefined();
  });

  it('人工完成按依赖直接放行下游', async () => {
    const f = await fixture();
    await f.ledger.put('tasks', task('A', { status: 'needs_review', assigneeId: 'worker' }));
    await f.ledger.put('tasks', task('B', { assigneeId: 'reviewer', dependsOn: ['A'] }));
    await f.operations.completeManually(scope, 'user', { taskId: 'A', completionNote: '已核验产物', artifactsConfirmed: true });
    expect(f.ledger.get('tasks', 'A')).toMatchObject({ status: 'completed', completionSource: 'manual' });
    expect(f.dispatchRequests().filter(message => message.taskId === 'B')).toHaveLength(1);
  });

  it('顺序流水线按 A→B 交接，前序结果与匹配收轮齐备后才派下一工序', async () => {
    const f = await fixture({ mode: 'pipeline' });
    await f.ledger.put('pipelines', {
      pipelineId: 'pipeline', roomId,
      nodes: [
        { nodeId: 'A', role: '执行', inputContract: {}, outputContract: {}, completionCriteria: '交出 A' },
        { nodeId: 'B', role: '复核', inputContract: {}, outputContract: {}, completionCriteria: '交出 B' },
      ],
      edges: [{ from: 'A', to: 'B' }], agentBindings: { A: 'worker', B: 'reviewer' },
    });
    const { firstStepId, stepRunIds } = await f.coordinator.startPipeline({ roomId, runId, pipelineId: 'pipeline' });
    const [stepA, stepB] = stepRunIds;
    if (!stepA || !stepB) throw new Error('顺序流水线未写入两道工序');
    expect(firstStepId).toBe(stepA);
    expect(stepRunIds).toEqual([expect.stringMatching(/^[a-f0-9]{32}$/), expect.stringMatching(/^[a-f0-9]{32}$/)]);
    expect(new Set(stepRunIds).size).toBe(2);
    const assignment = f.ledger.list('mailbox').find(message => message.kind === 'task_assign' && message.taskId === stepA);
    expect(assignment).toBeDefined();
    const evidence = { kind: 'multiagent-room', messageId: assignment!.messageId, runId: assignment!.runId, from: assignment!.from };
    await f.bus.onInboxReceipt({ kind: 'inserted', sessionId: f.worker.sessionId, evidence });
    await f.bus.onInboxReceipt({ kind: 'claimed', sessionId: f.worker.sessionId, turn: 'turn-a', evidence });
    await f.coordinator.onInboxClaimed({ roomId, runId, sessionId: f.worker.sessionId, turn: 'turn-a' });
    expect(f.ledger.get('pipeline_steps', stepA)?.status).toBe('running');

    const completed: Parameters<typeof f.ledger.put<'pipeline_steps'>>[1] = {
      ...f.ledger.get('pipeline_steps', stepA)!, status: 'completed', completionSource: 'node_result',
      outputRef: 'manifest.json', outputDigest: 'digest-a', claimedTurn: 'turn-a',
    };
    await f.ledger.put('pipeline_steps', completed);
    await f.ledger.put('mailbox', {
      messageId: 'result-a', roomId, runId, from: 'worker', to: 'orchestrator', kind: 'node_result', content: 'A 完成',
      status: 'completed', idempotencyKey: 'result-a', attempt: 1, createdAt: now, senderSessionId: f.worker.sessionId,
      senderTurn: 'turn-a', taskId: stepA, taskVersion: 1, payload: { status: 'completed', outputDigest: 'digest-a' },
    });
    await f.coordinator.onTurnEnd({ roomId, runId, sessionId: f.worker.sessionId, turn: 'turn-a', outcome: 'completed' });
    const next = f.ledger.list('mailbox').find(message => message.kind === 'task_assign' && message.taskId === stepB);
    expect(next).toMatchObject({ targetId: 'reviewer' });
    expect(next?.content).toContain('"upstreamManifest":"manifest.json"');
    expect(next?.content).toContain(`.multiagent/artifacts/${runId}/${stepB}/manifest.json`);
    const second = f.ledger.get('pipeline_steps', stepB)!;
    await f.ledger.put('pipeline_steps', { ...second, status: 'completed', completionSource: 'node_result',
      outputRef: 'manifest-b.json', outputDigest: 'digest-b', claimedTurn: 'turn-b' });
    await f.ledger.put('mailbox', {
      messageId: 'result-b', roomId, runId, from: 'reviewer', to: 'orchestrator', kind: 'node_result', content: 'B 完成',
      status: 'completed', idempotencyKey: 'result-b', attempt: 1, createdAt: now, senderSessionId: f.reviewer.sessionId,
      senderTurn: 'turn-b', taskId: stepB, taskVersion: 1, payload: { status: 'completed', outputDigest: 'digest-b' },
    });
    await f.coordinator.onNodeResultCommitted(scope);
    expect(f.ledger.get('runs', runId)?.status).toBe('running');
    await f.coordinator.onTurnEnd({ ...scope, sessionId: f.reviewer.sessionId, turn: 'turn-b', outcome: 'completed' });
    expect(f.ledger.get('runs', runId)?.status).toBe('completed');
    expect(f.ledger.get('pipeline_runs', runId)).toMatchObject({ status: 'completed' });
    expect(f.ledger.get('pipeline_runs', runId)?.currentStepId).toBeUndefined();
  });

  it('用户直聊只向主控通知事实，不携带用户正文', async () => {
    const f = await fixture();
    const receipt = await f.operations.notifyDirectChat(scope, { targetAgentId: 'worker', actorId: 'user' });
    expect(receipt).toBeDefined();
    const notice = f.ledger.get('mailbox', receipt!.messageId);
    expect(notice).toMatchObject({ kind: 'system_notice', to: 'root', content: '用户与成员「worker」进行了直接对话' });
    expect(notice?.content).not.toContain('用户正文');
  });

  it('临时执行者只创建绑定一次，跨 attempt 复用并在终局释放', async () => {
    const f = await fixture();
    const tempTask = task('T', { status: 'pending', execution: 'temporary-agent', temporaryRolePrompt: '临时角色' });
    delete tempTask.assigneeId;
    await f.ledger.put('tasks', tempTask);
    await f.coordinator.reconcile(scope);
    const bound = f.ledger.get('tasks', 'T');
    expect(bound).toMatchObject({ status: 'assigned', execution: 'temporary-agent' });
    expect(bound?.assigneeId).toBeDefined();
    expect(f.temporary.create).toHaveBeenCalledTimes(1);
    const agentId = bound!.assigneeId!;

    await f.coordinator.reconcile(scope);
    expect(f.temporary.create).toHaveBeenCalledTimes(1);

    await f.ledger.put('tasks', { ...bound!, status: 'ready', attempt: 2 });
    await f.coordinator.reconcile(scope);
    expect(f.temporary.create).toHaveBeenCalledTimes(1);
    expect(f.ledger.get('tasks', 'T')?.assigneeId).toBe(agentId);

    await f.ledger.put('tasks', { ...f.ledger.get('tasks', 'T')!, status: 'completed', completionSource: 'node_result' });
    expect(await f.coordinator.releaseTemporary(scope, 'T')).toBe(true);
    expect(f.temporary.archive).toHaveBeenCalledTimes(1);
    expect(f.ledger.get('agents', agentId)?.status).toBe('archived');
  });

  it('释放临时执行者前取消未决审批', async () => {
    const f = await fixture();
    const temp = member('temp', { lifecycle: 'temporary', inRoster: false, status: 'active', parentAgentId: 'root' });
    await f.ledger.transaction(tx => {
      tx.put('agents', temp);
      tx.put('tasks', task('T', { status: 'cancelled', assigneeId: temp.agentId, execution: 'temporary-agent', temporaryParentAgentId: 'root' }));
      tx.put('approvals', {
        approvalId: 'gate-1', roomId, runId, gateType: 'node_exit', subjectType: 'agent', subjectId: temp.agentId,
        taskId: 'T', attempt: 1, outputDigest: 'digest', downstreamRefs: [], status: 'pending', requestedBy: temp.agentId, createdAt: now,
      });
    });
    expect(await f.coordinator.releaseTemporary(scope, 'T')).toBe(true);
    expect(f.ledger.get('approvals', 'gate-1')?.status).toBe('cancelled');
    expect(f.ledger.get('agents', temp.agentId)?.status).toBe('archived');
  });
});

describe('Task 6.2 圆桌广播与共识快照', () => {
  async function roundtableFixture() {
    const workspace = await mkdtemp(join(tmpdir(), 'room-roundtable-'));
    cleanups.push(() => rm(workspace, { recursive: true, force: true }));
    const backend = new JsonStorageBackend(join(workspace, 'ledger'));
    cleanups.push(() => backend.close());
    const context = { emit: vi.fn(), logger: { warn: vi.fn() }, storage: { backend: { get: () => backend } } };
    const ledger = await RunLedger.open(new DomainFacility(
      context as unknown as ConstructorParameters<typeof DomainFacility>[0], { backend: 'json' },
    ));
    cleanups.push(() => ledger.close());
    const room: RoomRecord = {
      roomId, mode: 'roundtable', title: '圆桌', status: 'active', lastEventSeq: 0,
      configSnapshot: { configVersion: 1 }, budget: { limit: 1000, policy: 'alert' }, createdAt: now, updatedAt: now,
    };
    const root = member('root');
    const alpha = member('alpha');
    const beta = member('beta');
    await ledger.transaction(tx => {
      tx.put('rooms', room);
      tx.put('agents', root);
      tx.put('agents', alpha);
      tx.put('agents', beta);
    });
    return { ledger, root, alpha, beta };
  }

  it('用户广播逐成员注入原生消息，业务 mailbox 不出现用户发言', async () => {
    const f = await roundtableFixture();
    const delivered: { member: string; content: string; original: string }[] = [];
    const fanout = new UserInputFanout({
      ledger: f.ledger,
      readRootInput: async () => [{ originalMessageId: 'user-1', text: '大家先看方案 A' }],
      deliver: (m, message) => { delivered.push({ member: m.agentId, content: message.content, original: message.source.originalMessageId }); },
    });
    const result = await fanout.fanout(roomId);
    expect([...result.deliveredTo].sort()).toEqual(['alpha', 'beta']);
    expect(delivered).toHaveLength(2);
    expect(delivered.every(item => item.content.includes('大家先看方案 A') && item.content.includes('广播'))).toBe(true);
    expect(delivered.every(item => item.original === 'user-1')).toBe(true);
    expect(f.ledger.list('mailbox')).toEqual([]);
  });

  it('摘要失败沿用旧快照并提醒，下一轮用累积发言重试并给所有成员同一份快照', async () => {
    const f = await roundtableFixture();
    const attempts: { previous?: { revision: number }; utterances: readonly string[] }[] = [];
    let fail = true;
    const consensus = new RoundtableConsensus({
      generate: async input => {
        attempts.push({ ...(input.previous === undefined ? {} : { previous: input.previous }), utterances: input.utterances });
        if (fail) throw new Error('摘要服务不可用');
        return { revision: 99, settled: ['方案 A'], disputes: ['性能取舍'], stances: { alpha: '支持', beta: '观望' } };
      },
      notify: () => {},
    });
    consensus.record(roomId, ['第一轮发言']);
    const first = await consensus.refresh(roomId);
    expect(first.ok).toBe(false);
    expect(consensus.snapshot(roomId)).toBeUndefined();
    fail = false;
    consensus.record(roomId, ['第二轮发言']);
    const second = await consensus.refresh(roomId);
    expect(second).toMatchObject({ ok: true, snapshot: { revision: 1, settled: ['方案 A'], disputes: ['性能取舍'] } });
    expect(attempts[1]?.utterances).toEqual(['第一轮发言', '第二轮发言']);
    expect(consensus.snapshot(roomId)?.revision).toBe(1);
  });
});

describe('Task 6.2 原生事件翻译', () => {
  it('turn/end 与 inbox 事件分别交给总线回执和协调器，user_input 触发圆桌广播', async () => {
    const onSenderTurnEnd = vi.fn(async () => {});
    const onInboxReceipt = vi.fn(async () => {});
    const onAgentCreated = vi.fn();
    const onTurnEnd = vi.fn(async () => {});
    const onInboxClaimed = vi.fn(async () => {});
    const fanoutOne = vi.fn(async () => {});
    const handlers = new EventHandlers({
      bus: { onSenderTurnEnd, onInboxReceipt, onAgentCreated },
      coordinator: { onTurnEnd, onInboxClaimed },
      locate: sessionId => sessionId === 'worker-session' ? { roomId, runId } : sessionId === 'root-session' ? { roomId } : undefined,
      fanout: { fanoutOne },
    });
    await handlers.handle({ type: 'turn/end', sessionId: 'worker-session', turn: 'turn-1', outcome: 'completed' });
    expect(onSenderTurnEnd).toHaveBeenCalledWith('worker-session', 'turn-1', 'completed');
    expect(onTurnEnd).toHaveBeenCalledWith({ roomId, runId, sessionId: 'worker-session', turn: 'turn-1', outcome: 'completed' });
    await handlers.handle({ type: 'agent/inbox/claimed', sessionId: 'worker-session', message: { turn: 'turn-1', messageId: 'm-1' } });
    expect(onInboxClaimed).toHaveBeenCalledWith({ roomId, runId, sessionId: 'worker-session', turn: 'turn-1', messageId: 'm-1' });
    expect(onInboxReceipt).toHaveBeenCalledWith({ kind: 'claimed', sessionId: 'worker-session', turn: 'turn-1', evidence: { turn: 'turn-1', messageId: 'm-1' } });
    await handlers.handle({ type: 'user_input', sessionId: 'root-session', input: { originalMessageId: 'u-1', text: '发言' } });
    expect(fanoutOne).toHaveBeenCalledWith(roomId, { originalMessageId: 'u-1', text: '发言' });
    handlers.handle({ type: 'agent/created', member: member('new') });
    expect(onAgentCreated).toHaveBeenCalledOnce();
  });
});
