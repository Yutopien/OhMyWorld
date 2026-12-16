import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain';
import { JsonStorageBackend } from '@deepseek-ai/dsh-storage-json';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RunCoordinator, RoomOperations, RoundtableConsensus, RoundtableDiscussion, RoundtableScheduling, UserInputFanout } from '../../src/application';
import { RoomMessageBus } from '../../src/bus';
import { ApprovalManager, CompletionWriter, TaskManager } from '../../src/domain';
import { EventHandlers } from '../../src/events';
import type { RoomEventSource } from '../../src/events';
import { readCompletedTurnTexts, readTurnInputSources } from '../../src/runtime';
import { registerTopology } from '../../src/topology';
import type { ConsensusGenerator, RoundtableSchedulingOptions } from '../../src/application';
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
    archive: vi.fn(async (record: AgentRecord) => { tempArchives.push(record); }),
  };
  const notices: string[] = [];
  const sessionEvents = new Map<string, unknown[]>();
  const followup = vi.fn<(message: unknown) => void>();
  const nativeRoot = { id: root.agentId, session: { id: root.sessionId }, status: 'idle' as const,
    followup, inbox: { nextStep: [], nextTurn: [], clear: vi.fn() }, model: { select: vi.fn() },
    cancel: vi.fn(), whenIdle: async () => {},
  };
  const temporaryFollowup = vi.fn<(message: unknown) => void>();
  const workerFollowup = vi.fn<(message: unknown) => void>();
  let workerOnline = false;
  const runtime = {
    forDelivery: async (agent: AgentRecord) => {
      if (agent.agentId === root.agentId) return { kind: 'ready' as const, agent: nativeRoot };
      if (agent.lifecycle === 'temporary' || (workerOnline && agent.agentId === worker.agentId)) {
        return { kind: 'ready' as const, agent: { ...nativeRoot, id: agent.agentId, session: { id: agent.sessionId },
          followup: agent.lifecycle === 'temporary' ? temporaryFollowup : workerFollowup } };
      }
      return { kind: 'creating' as const };
    },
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
    readTurnInputSources: (sessionId, turn) => readTurnInputSources(sessionEvents.get(sessionId) ?? [], turn),
    now: () => clock, newId,
  });
  const operations = new RoomOperations({ ledger, completions, coordinator, publish: request => bus.publish(request),
    model: { tasks, messages: { ledger, bus } }, now: () => clock });
  const events = new EventHandlers({ bus, coordinator, locate: sessionId =>
    ledger.list('agents').some(agent => agent.sessionId === sessionId) ? { roomId } : undefined });
  return {
    workspace, ledger, room, run, root, worker, reviewer, tasks, approvals, completions, approvalWriter, bus, coordinator, operations, events,
    temporary, notices, tempCreates, tempArchives, sessionEvents, followup, temporaryFollowup, workerFollowup,
    bringWorkerOnline() { workerOnline = true; },
    completionNotices() { return ledger.list('mailbox').filter(message => message.kind === 'system_notice'); },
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

describe('并行工序调度与合流', () => {
  async function start(bindings = { A: 'worker', B: 'reviewer', C: 'worker' }, gate: AgentRecord['exitGate'] = 'none') {
    const f = await fixture({ mode: 'pipeline', workerExitGate: gate });
    await f.ledger.put('pipelines', { pipelineId: 'dag', roomId, agentBindings: bindings,
      nodes: Object.keys(bindings).map(nodeId => ({ nodeId, role: nodeId, inputContract: {}, outputContract: {}, completionCriteria: '验收' })),
      edges: [{ from: 'B', to: 'C' }, { from: 'A', to: 'C' }] });
    await f.coordinator.startPipeline({ ...scope, pipelineId: 'dag' });
    const step = (nodeId: string) => f.ledger.list('pipeline_steps').find(row => row.nodeId === nodeId)!;
    const claim = async (nodeId: keyof typeof bindings, withFile = true) => {
      const agentId = bindings[nodeId];
      const sessionId = f.ledger.get('agents', agentId)!.sessionId;
      const turn = `turn-${nodeId}`;
      const message = f.assignment(step(nodeId).stepRunId)!;
      const evidence = { kind: 'multiagent-room', messageId: message.messageId, runId, from: message.from };
      await f.bus.onInboxReceipt({ kind: 'inserted', sessionId, evidence });
      await f.bus.onInboxReceipt({ kind: 'claimed', sessionId, turn, evidence });
      await f.coordinator.onInboxClaimed({ ...scope, sessionId, turn });
      expect(step(nodeId).status).toBe('running');
      return async () => {
        const { stepRunId, attempt } = step(nodeId);
        const folder = `.multiagent/artifacts/${runId}/${stepRunId}`;
        await mkdir(join(f.workspace, folder), { recursive: true });
        const artifacts = withFile ? [{ path: `${folder}/report.txt` }] : [];
        if (withFile) await writeFile(join(f.workspace, folder, 'report.txt'), nodeId);
        await writeFile(join(f.workspace, folder, 'manifest.json'), JSON.stringify({ runId, stepRunId, nodeId, attempt,
          status: 'completed', summary: '已完成', artifacts, data: {}, createdAt: now }));
        await f.approvalWriter.writeNodeResult(scope, { source: 'model', agentId, senderTurn: turn }, {
          taskId: stepRunId, status: 'completed', summary: '已完成', payload: {}, artifacts, attempt });
        await f.coordinator.onNodeResultCommitted(scope);
        return () => f.coordinator.onTurnEnd({ ...scope, sessionId, turn, outcome: 'completed' });
      };
    };
    async function complete(node: keyof typeof bindings, withFile = true) {
      const submit = await claim(node, withFile);
      const endTurn = await submit();
      await endTurn();
    }
    return { ...f, step, claim, complete };
  }

  it('双根同时执行，逆序完成，收轮后合流一次，重建协调器不重复派发', async () => {
    const f = await start();
    expect(f.dispatchRequests().map(row => row.targetId)).toEqual(['worker', 'reviewer']);
    const a = await f.claim('A');
    const b = await f.claim('B');
    await (await b())();
    const end = await a();
    expect(f.dispatchRequests()).toHaveLength(2);
    const restarted = new RunCoordinator({ ledger: f.ledger, bus: f.bus, tasks: f.tasks,
      readTurnOutcome: async (_session, turn) => turn === 'turn-B' ? 'completed' : undefined });
    await restarted.reconcile(scope);
    expect(f.dispatchRequests()).toHaveLength(2);
    await Promise.all([end(), f.coordinator.reconcile(scope)]);
    const restore = new RunCoordinator({ ledger: f.ledger, bus: f.bus, tasks: f.tasks, readTurnOutcome: async () => 'completed' });
    expect((await restore.reconcile(scope)).dispatched).toEqual([]);
    expect(f.dispatchRequests()).toHaveLength(3);
    const msg = f.assignment(f.step('C').stepRunId)!;
    expect(msg.content).toContain(JSON.stringify([f.step('A').outputRef, f.step('B').outputRef]));
    expect(msg.content).not.toContain('"upstreamManifest":');
    const finish = await (await f.claim('C'))();
    expect(f.ledger.get('runs', runId)?.status).toBe('running');
    await finish();
    expect(f.ledger.get('pipeline_runs', runId)?.status).toBe('completed');
  });

  it('同一成员串行执行独立分支，即使重复调度也保留已入队的工序', async () => {
    const f = await start({ A: 'worker', B: 'worker', C: 'reviewer' });
    await f.coordinator.reconcile(scope);
    expect(f.dispatchRequests()).toHaveLength(1);
    const end = await (await f.claim('A'))();
    expect(f.dispatchRequests()).toHaveLength(1);
    await end();
    expect(f.assignment(f.step('B').stepRunId)).toBeDefined();
    expect(f.assignment(f.step('C').stepRunId)).toBeUndefined();
  });

  it('上游只有清单且内容被替换时也拒绝合流', async () => {
    const f = await start();
    await f.complete('B', false);
    await writeFile(join(f.workspace, f.step('B').outputRef!), '{}');
    await f.complete('A', false);
    expect(f.ledger.list('artifacts')).toEqual([]);
    expect(f.step('C')).toMatchObject({ status: 'needs_review', reviewReason: 'artifact_integrity' });
    expect(f.dispatchRequests()).toHaveLength(2);
  });

  it('没有收轮证据或结果记录与摘要不符时不放行', async () => {
    const f = await start();
    const submit = await f.claim('A');
    const endTurn = await submit();
    await f.complete('B');
    expect(f.dispatchRequests()).toHaveLength(2);
    await f.ledger.put('pipeline_steps', { ...f.step('A'), outputDigest: '不匹配' });
    await endTurn();
    expect(f.dispatchRequests()).toHaveLength(2);
    expect(f.step('C').status).toBe('pending');
  });

  it('单支审批不阻断另一成员，放行前核验每个直接前驱的实际归档', async () => {
    const f = await start(undefined, 'user');
    await f.complete('A');
    await f.complete('B');
    expect(f.dispatchRequests()).toHaveLength(2);
    const card = f.ledger.list('approvals')[0]!;
    const file = f.ledger.list('artifacts').find(row => row.subjectId === f.step('B').stepRunId)!;
    await writeFile(join(f.workspace, file.historyPath), '被篡改');
    await f.approvals.decide(scope, user, { approvalId: card.approvalId, decision: 'approve' });
    await f.coordinator.onApprovalDecided(scope);
    expect(f.step('C')).toMatchObject({ status: 'needs_review', reviewReason: 'artifact_integrity' });
    expect(f.dispatchRequests()).toHaveLength(2);
  });
});

describe('Task 6.2 运行协调与任务推进', () => {
  it('主控收工复核按待办原因放行或拒绝，并在放行时写审计', async () => {
    const f = await fixture();
    // 存在可派发任务时不能收工。
    await f.ledger.put('tasks', task('A'));
    expect(f.coordinator.pendingWorkForRoot(scope, 'root')).toContain('runnable_work');
    expect(await f.coordinator.concludeRootTurn(scope, 'root', f.root.sessionId, 'turn-a'))
      .toMatchObject({ concluded: false, reasons: expect.arrayContaining(['runnable_work']) });
    expect(f.ledger.list('audit').some(row => row.action === 'run/root-concluded')).toBe(false);

    // 任务结算后没有待办，允许收工并记录审计。
    await f.ledger.put('tasks', { ...f.ledger.get('tasks', 'A')!, status: 'completed', completionSource: 'node_result' });
    expect(f.coordinator.pendingWorkForRoot(scope, 'root')).toEqual([]);
    expect(await f.coordinator.concludeRootTurn(scope, 'root', f.root.sessionId, 'turn-a')).toEqual({ concluded: true });
    expect(f.ledger.list('audit').find(row => row.action === 'run/root-concluded'))
      .toMatchObject({ roomId, actorId: 'root', targetType: 'run', targetId: runId });

    // 非主控不能收工。
    expect(f.coordinator.pendingWorkForRoot(scope, 'worker')).toEqual(['not_root']);
  });

  it('运行终止或房间归档后不再允许收工', async () => {
    const f = await fixture();
    await f.ledger.put('tasks', { ...task('A'), status: 'completed', completionSource: 'node_result' });
    await f.ledger.update('runs', runId, row => ({ ...row, status: 'cancelled' }));
    expect(f.coordinator.pendingWorkForRoot(scope, 'root')).toEqual(['run_finished']);
    expect(await f.coordinator.concludeRootTurn(scope, 'root', f.root.sessionId, 'turn-a')).toMatchObject({ concluded: false });
  });

  it('收工被拒后补完待办即可放行，重复收工不重复写审计', async () => {
    const f = await fixture();
    const waiting = await f.bus.publish({
      roomId, runId, actor: { source: 'model', agent: f.worker }, senderSessionId: f.worker.sessionId,
      senderTurn: 'turn-a', to: f.root.agentId, kind: 'question', content: '请确认口径', idempotencyKey: 'q-1',
    });
    const row = f.ledger.get('mailbox', waiting.messageId)!;
    await f.bus.onInboxReceipt({ kind: 'inserted', sessionId: f.root.sessionId,
      evidence: { kind: 'multiagent-room', messageId: row.messageId, runId: row.runId, from: row.from } });
    expect(f.coordinator.pendingWorkForRoot(scope, 'root')).toContain('open_question');
    expect(await f.coordinator.concludeRootTurn(scope, 'root', f.root.sessionId, 'turn-a')).toMatchObject({ concluded: false });

    await f.ledger.update('mailbox', waiting.messageId, message => ({ ...message, status: 'completed' }));
    expect(f.coordinator.pendingWorkForRoot(scope, 'root')).not.toContain('open_question');
    expect(await f.coordinator.concludeRootTurn(scope, 'root', f.root.sessionId, 'turn-a')).toEqual({ concluded: true });
    expect(await f.coordinator.concludeRootTurn(scope, 'root', f.root.sessionId, 'turn-a')).toEqual({ concluded: true });
    expect(f.ledger.list('audit').filter(row => row.action === 'run/root-concluded')).toHaveLength(1);
  });

  it('普通任务待指派时多次调度不产生虚拟消息、失联提醒或临时成员', async () => {
    const f = await fixture();
    const { assigneeId: _unused, ...pending } = task('waiting', { status: 'pending', execution: 'existing-member' });
    await f.seedTask(pending);
    await f.coordinator.reconcile(scope);
    await f.coordinator.reconcile(scope);
    expect(f.ledger.get('tasks', 'waiting')).toEqual(pending);
    expect(f.ledger.list('mailbox')).toEqual([]);
    expect(f.tempCreates).toEqual([]);
    expect(f.notices).toEqual([]);
  });

  it('旧指派送达后改验收，迟来的旧领取回执不能让旧版结果入账', async () => {
    const f = await fixture();
    const manager = new TaskManager({ ledger: f.ledger, appendAssignment: f.bus.append.bind(f.bus), now: () => now });
    await f.seedTask(task('A', { execution: 'existing-member' }));
    await f.coordinator.reconcile(scope);
    const first = f.assignment('A')!;
    const evidence = { kind: 'multiagent-room', messageId: first.messageId, runId, from: first.from };
    const sessionId = f.worker.sessionId;
    await f.bus.onInboxReceipt({ kind: 'inserted', sessionId, evidence });
    await manager.updateTask(scope, user, { taskId: 'A', taskVersion: 1, acceptance: ['v2'] });
    expect(f.dispatchRequests()).toEqual(expect.arrayContaining([
      expect.objectContaining({ taskVersion: 1, status: 'delivered' }),
      expect.objectContaining({ taskVersion: 2, status: 'queued' }),
    ]));
    await f.bus.onInboxReceipt({ kind: 'claimed', sessionId, turn: 'turn-a', evidence });
    await f.coordinator.onInboxClaimed({ ...scope, sessionId, turn: 'turn-a', messageId: first.messageId });
    await expect(f.completions.writeNodeResult(scope, { source: 'model', agentId: 'worker', senderTurn: 'turn-a' }, resultInput('A')))
      .rejects.toMatchObject({ code: 'node/version-conflict' });
    expect(f.ledger.get('tasks', 'A')).toMatchObject({ taskVersion: 2, acceptance: ['v2'], attempt: 1 });
    expect(f.ledger.list('mailbox').filter(row => row.kind === 'node_result')).toEqual([]);
  });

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

  it('领取后拒绝合同变更，取消后迟到的结果和收轮都不能放行下游', async () => {
    const f = await fixture();
    await f.seedTask(task('B', { assigneeId: 'reviewer', dependsOn: ['A'] }));
    await f.seedTaskAndClaim(task('A'));
    const original = f.ledger.get('tasks', 'A');
    expect(original).toMatchObject({ status: 'running', claimedTurn: 'turn-a' });
    const contract = { taskId: 'A', taskVersion: 1 };
    for (const change of [{ acceptance: ['补充验收'] }, { writeScope: ['new.md'] }, { assigneeId: 'reviewer' }]) {
      await expect(f.tasks.updateTask(scope, user, { ...contract, ...change }))
        .rejects.toMatchObject({ code: 'task/update-conflict' });
    }
    expect(f.ledger.get('tasks', 'A')).toEqual(original);
    expect(f.dispatchRequests()).toHaveLength(1);
    expect(f.ledger.list('audit').filter(row => row.action === 'task_update')).toEqual([]);
    await f.tasks.updateTask(scope, user, { ...contract, status: 'cancelled' });
    await expect(f.completions.writeNodeResult(scope, { source: 'model', agentId: 'worker', senderTurn: 'turn-a' }, resultInput('A')))
      .rejects.toMatchObject({ code: 'node/version-conflict' });
    await f.coordinator.onTurnEnd({ ...scope, sessionId: f.worker.sessionId, turn: 'turn-a', outcome: 'completed' });
    await f.coordinator.reconcile(scope);
    expect(f.ledger.get('tasks', 'A')).toMatchObject({ status: 'cancelled', taskVersion: 2, attempt: 1 });
    expect(f.ledger.list('checkpoints')).toMatchObject([{ subjectId: 'A', attempt: 1, status: 'stopped' }]);
    expect(f.ledger.list('mailbox').filter(row => row.kind === 'node_result')).toEqual([]);
    expect(f.dispatchRequests().filter(row => row.taskId === 'B')).toEqual([]);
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
    expect(f.completionNotices()).toEqual([]);

    await f.coordinator.onTurnEnd({ roomId, runId, sessionId: f.worker.sessionId, turn: 'turn-a', outcome: 'completed' });
    expect(f.dispatchRequests().filter(message => message.taskId === 'B')).toHaveLength(1);
    await f.coordinator.onTurnEnd({ roomId, runId, sessionId: f.worker.sessionId, turn: 'turn-a', outcome: 'completed' });
    await f.coordinator.onNodeResultCommitted(scope);
    await f.bus.flush();
    expect(f.dispatchRequests().filter(message => message.taskId === 'B')).toHaveLength(1);
    expect(f.completionNotices()).toMatchObject([{ to: f.root.agentId, senderTurn: 'turn-a',
      content: expect.stringContaining('任务「A」的完成结果') }]);
    expect(f.followup).toHaveBeenCalledOnce();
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
    expect(f.completionNotices()).toEqual([]);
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
    expect(f.completionNotices()).toMatchObject([{ to: f.root.agentId, content: expect.stringContaining('已提交') }]);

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
    expect(f.completionNotices()).toEqual([]);
  });

  it.each([false, true])('顺序流水线按 A→B 交接，前序结果与匹配收轮齐备后校验已登记的产物，缺失=%s', async missing => {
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
    if (missing) await f.ledger.put('artifacts', {
      artifactId: 'a'.repeat(64), roomId, runId, subjectType: 'pipeline_step', subjectId: stepA, attempt: 1,
      source: 'A.txt', historyPath: 'history/A.txt', sha256: '0'.repeat(64), size: 10, createdAt: now,
    });
    await f.ledger.put('mailbox', {
      messageId: 'result-a', roomId, runId, from: 'worker', to: 'orchestrator', kind: 'node_result', content: 'A 完成',
      status: 'completed', idempotencyKey: 'result-a', attempt: 1, createdAt: now, senderSessionId: f.worker.sessionId,
      senderTurn: 'turn-a', taskId: stepA, taskVersion: 1, payload: { status: 'completed', outputDigest: 'digest-a' },
    });
    await f.coordinator.onTurnEnd({ roomId, runId, sessionId: f.worker.sessionId, turn: 'turn-a', outcome: 'completed' });
    const next = f.ledger.list('mailbox').find(message => message.kind === 'task_assign' && message.taskId === stepB);
    if (missing) {
      expect(next).toBeUndefined();
      expect(f.ledger.get('pipeline_steps', stepB)).toMatchObject({ status: 'needs_review', reviewReason: 'artifact_integrity' });
      expect(f.ledger.get('runs', runId)?.status).toBe('needs_review');
      expect(f.ledger.list('audit')).toContainEqual(expect.objectContaining({ action: 'dispatch/artifact-integrity', targetId: stepB }));
      return;
    }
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
    await f.bus.flush();
    expect(f.completionNotices()).toMatchObject([
      { to: f.root.agentId, correlationId: 'result-a', content: expect.stringContaining('工序「A」的完成结果') },
      { to: f.root.agentId, correlationId: 'result-b', content: expect.stringContaining('工序「B」的完成结果') },
    ]);
    expect(f.followup).toHaveBeenCalledTimes(2);
  });

  it('用户直聊只向主控通知事实，不携带用户正文', async () => {
    const f = await fixture();
    const receipt = await f.operations.notifyDirectChat(scope, { targetAgentId: 'worker', actorId: 'user' });
    expect(receipt).toBeDefined();
    const notice = f.ledger.get('mailbox', receipt!.messageId);
    expect(notice).toMatchObject({ kind: 'system_notice', to: 'root', content: '用户与成员「worker」进行了直接对话' });
    expect(notice?.content).not.toContain('用户正文');
  });

  it('专员建临时子任务后，由同一总线派发、领取、回问、答复和汇报', async () => {
    const f = await fixture();
    f.bringWorkerOnline();
    await f.seedTask(task('parent', { status: 'running', claimedTurn: 'create-turn' }));
    const call = (agent: AgentRecord, turn: string, callId: string) => ({ agentId: agent.agentId, sessionId: agent.sessionId, turn, callId });
    const { taskId } = await f.operations.createModelTask(call(f.worker, 'create-turn', 'create'), {
      title: '核对数据', objective: '核对样本', parentTaskId: 'parent', execution: 'temporary-agent', temporaryRolePrompt: '校验员',
      acceptance: [], writeScope: [], dependsOn: [], priority: 'normal',
    });
    const assigned = f.ledger.get('tasks', taskId)!;
    const agent = f.ledger.get('agents', assigned.assigneeId!)!;
    const assignment = f.assignment(taskId)!;
    expect(assigned).toMatchObject({ status: 'assigned', temporaryParentAgentId: f.worker.agentId });
    expect(agent).toMatchObject({ lifecycle: 'temporary', inRoster: false, currentTaskId: taskId, parentAgentId: f.worker.agentId,
      skills: [], tools: { deny: ['bash', 'write'], allowTemporaryOverride: false },
    });
    expect(assignment).toMatchObject({ kind: 'task_assign', from: f.worker.agentId, senderSessionId: f.worker.sessionId,
      to: agent.agentId, taskId, taskVersion: 1, deliveryMode: 'barrier' });
    await f.bus.flush();
    expect(f.temporaryFollowup).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      source: { kind: 'multiagent-room', messageId: assignment.messageId, runId, from: f.worker.agentId },
      content: [{ type: 'text', text: '核对样本' }],
    }));
    const assignmentEvidence = f.temporaryFollowup.mock.calls[0]?.[0] as object;
    await f.events.handle({ type: 'agent/inbox/inserted', sessionId: agent.sessionId, message: assignmentEvidence });
    expect(f.ledger.get('tasks', taskId)?.status).toBe('assigned');
    await f.events.handle({ type: 'agent/inbox/claimed', sessionId: agent.sessionId,
      message: { ...assignmentEvidence, turn: 'work-turn', messageId: assignment.messageId } });
    expect(f.ledger.get('tasks', taskId)).toMatchObject({ status: 'running', claimedTurn: 'work-turn' });

    const workCall = call(agent, 'work-turn', 'question');
    await expect(f.operations.sendModelMessage(workCall, { to: f.root.agentId, kind: 'question', content: '跨层询问' }))
      .rejects.toMatchObject({ code: 'room/forbidden-target' });
    const { receipt: question, conclude } = await f.operations.sendModelMessage(workCall, {
      to: 'supervisor', kind: 'question', content: '请确认验收口径',
    });
    expect(conclude).toBe(true);
    await f.events.handle({ type: 'turn/end', sessionId: agent.sessionId, turn: 'work-turn', outcome: 'completed' });
    await f.bus.flush();
    const questionEvidence = f.workerFollowup.mock.calls[0]?.[0];
    expect(questionEvidence).toMatchObject({ source: { messageId: question.messageId } });
    await f.events.handle({ type: 'agent/inbox/inserted', sessionId: f.worker.sessionId, message: questionEvidence });
    await f.coordinator.onDeliverySignal({ kind: 'inserted', message: f.ledger.get('mailbox', question.messageId)! });
    expect(f.ledger.get('tasks', taskId)).toMatchObject({ status: 'awaiting_reply', pendingQuestionIds: [question.messageId] });

    const { receipt: reply } = await f.operations.sendModelMessage(call(f.worker, 'reply', 'reply'), {
      to: agent.name, kind: 'notice', content: '口径已确认', correlationId: question.messageId,
    });
    await f.bus.flush();
    const replyEvidence = f.temporaryFollowup.mock.lastCall?.[0] as object;
    expect(replyEvidence).toMatchObject({ source: { messageId: reply.messageId } });
    await f.events.handle({ type: 'agent/inbox/claimed', sessionId: agent.sessionId,
      message: { ...replyEvidence, turn: 'continue-turn', messageId: reply.messageId } });
    expect(f.ledger.get('tasks', taskId)).toMatchObject({ status: 'running', claimedTurn: 'continue-turn' });

    const { receipt: report } = await f.operations.sendModelMessage(call(agent, 'continue-turn', 'report'), {
      to: 'supervisor', kind: 'task_report', taskId, content: '样本已核对', payload: { summary: '核对完毕' },
    });
    expect(f.ledger.get('mailbox', report.messageId)?.content).toBe('样本已核对');
    expect(f.ledger.get('reports', report.messageId)).toMatchObject({ reportId: report.messageId, taskId,
      fromAgentId: agent.agentId, toAgentId: f.worker.agentId, summary: '核对完毕' });
  });

  it('临时执行者使用任务选定角色的技能，跨 attempt 复用并在终局释放', async () => {
    const f = await fixture();
    const tempTask = task('T', { status: 'pending', execution: 'temporary-agent', temporaryRoleTemplateId: 'architect',
      temporaryRolePrompt: '临时角色', temporaryRoleSkills: ['office'],
    });
    delete tempTask.assigneeId;
    await f.ledger.put('tasks', tempTask);
    const [first, replay] = await Promise.all([f.coordinator.reconcile(scope), f.coordinator.reconcile(scope)]);
    const bound = f.ledger.get('tasks', 'T');
    expect(bound).toMatchObject({ status: 'assigned', execution: 'temporary-agent' });
    expect(bound?.assigneeId).toBeDefined();
    expect(f.temporary.create).toHaveBeenCalledTimes(1);
    const agentId = bound!.assigneeId!;
    const temporary = f.ledger.get('agents', agentId)!;
    const { sessionId } = temporary;
    expect(temporary).toMatchObject({ skills: ['office'], tools: { deny: ['bash', 'write'], allowTemporaryOverride: false } });
    const assignment = f.assignment('T')!;
    expect(first.dispatched).toEqual([{ subjectId: 'T', agentId, messageId: assignment.messageId }]);
    expect(replay).toEqual(first);
    expect(f.dispatchRequests()).toHaveLength(1);
    await f.bus.flush();
    const evidence = f.temporaryFollowup.mock.calls[0]?.[0];
    await f.bus.onInboxReceipt({ kind: 'claimed', sessionId, turn: 'first-attempt', evidence });

    await f.ledger.put('tasks', { ...bound!, status: 'ready', attempt: 2 });
    const retry = await f.coordinator.reconcile(scope);
    expect(f.temporary.create).toHaveBeenCalledTimes(1);
    expect(f.ledger.get('tasks', 'T')?.assigneeId).toBe(agentId);
    expect(f.ledger.get('agents', agentId)?.sessionId).toBe(sessionId);
    expect(retry.dispatched[0]?.messageId).not.toBe(assignment.messageId);
    expect(f.dispatchRequests().map(message => message.payload?.executionAttempt)).toEqual([1, 2]);

    await f.ledger.put('tasks', { ...f.ledger.get('tasks', 'T')!, status: 'completed', completionSource: 'node_result' });
    expect(await f.coordinator.releaseTemporary(scope, 'T')).toBe(true);
    expect(f.temporary.archive).toHaveBeenCalledTimes(1);
    expect(f.ledger.get('agents', agentId)?.status).toBe('archived');
  });

  it.each(['create', 'publish', 'missing', 'archived'] as const)('临时执行者不可用（%s）时转待核验', async failure => {
    const f = await fixture();
    const row = task('T', { status: 'pending', execution: 'temporary-agent', temporaryRolePrompt: '临时角色' });
    delete row.assigneeId;
    if (failure === 'create') f.temporary.create.mockRejectedValueOnce(new Error('原生创建失败'));
    if (failure === 'publish') vi.spyOn(f.bus, 'publish').mockRejectedValueOnce(new Error('消息入队失败'));
    if (failure === 'missing' || failure === 'archived') {
      row.assigneeId = 'previous-agent';
      if (failure === 'archived') await f.ledger.put('agents', member(row.assigneeId, {
        lifecycle: 'temporary', inRoster: false, status: 'archived', currentTaskId: row.taskId,
      }));
    }
    await f.seedTask(row);
    expect(await f.coordinator.reconcile(scope)).toEqual({ dispatched: [], reviewed: ['T'] });
    expect(f.ledger.get('tasks', 'T')).toMatchObject({ status: 'needs_review', reviewReason: 'assignee_unavailable' });
    expect(f.dispatchRequests()).toHaveLength(0);
    expect(f.notices).toContain('assignee_unavailable:T');
    if (row.assigneeId !== undefined) {
      expect(f.temporary.create).not.toHaveBeenCalled();
      expect(f.ledger.get('tasks', 'T')?.assigneeId).toBe(row.assigneeId);
    }
    if (failure === 'create') {
      const attempts = f.ledger.list('agents').filter(agent => agent.lifecycle === 'temporary');
      expect(attempts).toHaveLength(1);
      expect(attempts[0]?.status).toBe('archived');
      expect(attempts[0]?.currentTaskId).toBeUndefined();
    }
  });

  it('审批通过并发布完整计划后，临时执行者继承房间快照中角色的技能', async () => {
    const f = await fixture();
    await f.ledger.update('rooms', roomId, room => ({ ...room,
      configSnapshot: { ...room.configSnapshot, executionMode: 'approval-required', members: [{
        localId: 'verification', name: '校验员', role: 'researcher',
        promptProfile: { templateId: 'researcher', rolePrompt: '校验员' }, skills: ['office-docx'],
      }] },
    }));
    const plan = await f.approvals.submitPlan(scope, { source: 'model', agentId: f.root.agentId, senderTurn: 'plan-turn' }, {
      summary: '核对样本', tasks: [{ localId: 'verify', title: '样本复核', objective: '核对样本', execution: 'temporary-agent',
        temporaryRoleTemplateId: 'researcher', acceptance: [], writeScope: [], dependsOn: [], priority: 'normal' }],
    });
    expect((await f.coordinator.reconcile(scope)).dispatched).toEqual([]);
    expect(f.temporary.create).not.toHaveBeenCalled();
    expect(f.ledger.list('tasks')).toHaveLength(0);
    const approval = f.approvals.listApprovals(scope).find(card => card.gateType === 'plan_approval' && card.subjectId === plan.planId);
    if (!approval) throw new Error('计划缺少审批记录');
    await f.approvals.decide(scope, user, { approvalId: approval.approvalId, decision: 'approve' });
    await f.coordinator.onApprovalDecided(scope);
    const [published] = f.ledger.list('tasks');
    expect(published).toMatchObject({ planId: plan.planId, temporaryParentAgentId: f.root.agentId, status: 'assigned' });
    expect(f.temporary.create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      parentAgentId: f.root.agentId, skills: ['office-docx'], tools: { deny: ['bash', 'write'], allowTemporaryOverride: false },
    }), f.root);
    expect(f.dispatchRequests()).toMatchObject([{ taskId: published?.taskId, from: f.root.agentId, targetId: published?.assigneeId }]);
  });

  it('圆桌广播只投给常驻成员，临时执行者不能借广播发言', async () => {
    const f = await fixture({ mode: 'roundtable' });
    const agent = member('temporary', { lifecycle: 'temporary', inRoster: false, currentTaskId: 'T' });
    await f.ledger.put('agents', agent);
    await f.seedTask(task('T', { execution: 'temporary-agent', assigneeId: agent.agentId }));
    const publish = (sender: AgentRecord) => f.bus.publish({
      roomId, runId, actor: { source: 'model', agent: sender }, senderSessionId: sender.sessionId, senderTurn: 'broadcast-turn',
      to: 'broadcast', kind: 'notice', content: '房间通知', idempotencyKey: 'broadcast',
    });
    await expect(publish(agent)).rejects.toMatchObject({ code: 'room/forbidden-target' });
    const receipt = await publish(f.root);
    expect(receipt.messageIds.map(id => f.ledger.get('mailbox', id)?.targetId).sort())
      .toEqual([f.reviewer.agentId, f.worker.agentId].sort());
    expect(f.temporaryFollowup).not.toHaveBeenCalled();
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

  async function schedulingFixture(maxRounds = 10, roundtableStrategy?: string, consult?: RoundtableSchedulingOptions['consult']) {
    const f = await roundtableFixture();
    const root = member(roomId, { sessionId: roomId });
    delete root.parentAgentId;
    const charlie = member('charlie');
    await f.ledger.transaction(tx => {
      tx.update('agents', f.root.agentId, row => ({ ...row, status: 'archived', inRoster: false }));
      tx.put('agents', root);
      for (const [index, actor] of [f.beta, f.alpha, charlie].entries()) {
        tx.put('agents', { ...actor, parentAgentId: roomId });
        tx.put('audit', { auditId: `join-${index}`, roomId, actorId: 'user', action: 'create', targetType: 'agent',
          targetId: actor.agentId, detail: {}, createdAt: now + index });
      }
      tx.put('agents', member('temp', { lifecycle: 'temporary', inRoster: false }));
      tx.put('agents', member('archived', { status: 'archived', inRoster: false }));
      tx.update('rooms', roomId, row => ({ ...row, configSnapshot: { ...row.configSnapshot, maxRounds, ...(roundtableStrategy && { roundtableStrategy }) } }));
    });
    type InboxMessage = { source: Record<string, unknown>; content: [{ text: string }] };
    const deliveries: { sessionId: string; content: string; source: Record<string, unknown>; native?: InboxMessage }[] = [];
    const fanout = new UserInputFanout({ ledger: f.ledger, deliver: (actor, input) => {
      deliveries.push({ sessionId: actor.sessionId, content: input.content, source: input.source });
    } });
    const errors = vi.fn();
    const onChange = vi.fn();
    const turnEvents = new Map<string, unknown[]>();
    const readInputs = (sessionId: string, turn: string) => readTurnInputSources(turnEvents.get(sessionId) ?? [], turn);
    const bus: RoomMessageBus = new RoomMessageBus({ ledger: f.ledger,
      authorize: (input): boolean => input.actor.source !== 'model' || scheduling.acceptsDiscussionMessages(input.roomId),
      allowDelivery: (message): boolean => scheduling.allowDelivery(message),
      systemBinding: () => undefined, dispatchCommitted: () => false, canReadReport: () => false,
      buildContext: row => row.content, readSenderTurn: () => undefined, onError: errors,
      runtime: { forDelivery: async actor => ({ kind: 'ready', agent: {
        id: actor.agentId, session: { id: actor.sessionId }, status: 'idle',
        inbox: { nextStep: [], nextTurn: [], clear: () => {} }, model: { select: () => {} },
        cancel: () => {}, whenIdle: async () => {},
        followup: (message: InboxMessage) => {
          deliveries.push({ sessionId: actor.sessionId, source: message.source, content: message.content[0].text, native: message });
        },
      } }) },
    });
    cleanups.push(() => bus.close());
    const scheduling = new RoundtableScheduling({ ledger: f.ledger, bus, fanout, onChange, onError: errors, readTurnInputSources: readInputs, ...(consult && { consult }) });
    const unsubscribe = f.ledger.subscribe(changes => {
      if (changes.some(change => change.table === 'agents' || change.table === 'mailbox')) scheduling.onRoomChanged(roomId);
    });
    cleanups.push(async () => { unsubscribe(); scheduling.close(); });
    const tasks = new TaskManager({ ledger: f.ledger, appendAssignment: bus.append.bind(bus) });
    const coordinator = new RunCoordinator({ ledger: f.ledger, tasks, bus, roundtableScheduling: scheduling, readTurnInputSources: readInputs });
    const events = new EventHandlers({ bus, coordinator, locate: () => ({ roomId }), onError: errors,
      onInboxDiscarded: (id, sessionId, evidence) => scheduling.onInboxDiscarded(id, sessionId, evidence) });
    const end = async (sessionId: string, turn: number, source?: Record<string, unknown>, outcome: 'completed' | 'aborted' = 'completed') => {
      turnEvents.set(sessionId, [...(turnEvents.get(sessionId) ?? []), { type: 'turn/start', data: { turn } },
        ...(source ? [{ type: 'user/message', data: { source } }] : []), { type: 'turn/end', data: { turn, reason: { kind: outcome } } }]);
      await events.handle({ type: 'turn/end', sessionId, turn, outcome });
    };
    const send = (id: string, text = '请交换意见') => scheduling.onUserInput(roomId, { originalMessageId: id, text });
    const broadcasts = () => deliveries.filter(item => item.source.broadcast === true);
    const completeBroadcast = async (index: number, turn: number, outcome?: 'completed' | 'aborted') => {
      const item = broadcasts()[index]!;
      await end(item.sessionId, turn, item.source, outcome);
    };
    return { ...f, root, charlie, scheduling, bus, events, end, send, broadcasts, completeBroadcast, deliveries, errors, onChange };
  }

  it('竞价单飞、逐题重收，点名优先，恢复后拒绝已排过的原话', async () => {
    const consult = vi.fn(async (actor: AgentRecord) => actor.agentId === 'charlie' ? '95' : '20');
    const f = await schedulingFixture(2, 'bidding', consult);
    f.send('a'); f.send('a'); f.send('b', '@alpha 开始');
    f.scheduling.onRoomChanged(roomId);
    await vi.waitFor(() => expect(f.broadcasts()).toHaveLength(1));
    expect(consult.mock.calls.map(([actor]) => actor.agentId)).toEqual(['beta', 'alpha', 'charlie']);
    for (let i = 0; i < 3; i++) await f.completeBroadcast(i, i + 1);
    await vi.waitFor(() => expect(f.broadcasts()).toHaveLength(4));
    expect(f.broadcasts().map(row => row.sessionId)).toEqual([f.charlie, f.beta, f.alpha, f.alpha].map(m => m.sessionId));
    expect(consult).toHaveBeenCalledTimes(6);
    for (let i = 3; i < 6; i++) await f.completeBroadcast(i, i + 1);
    expect(f.scheduling.waitingForDecision(roomId)).toBe(true);
    const orders = f.ledger.list('audit').filter(row => row.action === 'roundtable/order');
    expect(orders).toHaveLength(2);
    expect(JSON.stringify(orders)).not.toContain('请交换意见');
    await vi.waitFor(() => expect(f.ledger.list('audit').filter(row => row.action === 'roundtable/progress')).toHaveLength(2));
    f.scheduling.stop(roomId);
    f.scheduling.onRoomChanged(roomId);
    expect(f.scheduling.waitingForDecision(roomId)).toBe(true);
    expect(await f.scheduling.decide(roomId, 'user', 'continue')).toBe(true);
    f.scheduling.stop(roomId);
    f.send('b');
    expect(f.scheduling.waitingForDecision(roomId)).toBe(false);
    expect(consult).toHaveBeenCalledTimes(6);
  });

  it('征询途中移出最高分成员，异常和非法分数按轮转兜底', async () => {
    let resolve!: (value: string) => void;
    const promise = new Promise<string>(accept => { resolve = accept; });
    const pending = { promise, resolve };
    const f = await schedulingFixture(10, 'bidding', async actor => {
      if (actor.agentId === 'beta') return pending.promise;
      if (actor.agentId === 'alpha') throw new Error('未响应');
      return '101';
    });
    f.send('a');
    await f.ledger.update('agents', 'beta', row => ({ ...row, inRoster: false }));
    pending.resolve('100');
    await vi.waitFor(() => expect(f.broadcasts()[0]?.sessionId).toBe(f.alpha.sessionId));
    expect(f.errors).toHaveBeenCalledTimes(1);
  });

  it('整轮超时按已收分数排序，不等待忽略取消的模型', async () => {
    const deadline = new AbortController();
    const consult = vi.fn(async (actor: AgentRecord) => {
      if (actor.agentId === 'charlie') return new Promise<string>(() => { deadline.abort(); });
      return actor.agentId === 'alpha' ? '90' : '20';
    });
    const f = await schedulingFixture(10, 'bidding', consult);
    const timer = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(deadline.signal);
    try {
      f.send('slow');
      expect(timer).toHaveBeenCalledWith(30_000);
      await vi.waitFor(() => expect(f.broadcasts()[0]?.sessionId).toBe(f.alpha.sessionId));
      expect(consult).toHaveBeenCalledTimes(3);
    } finally { timer.mockRestore(); }
  });

  it('停止期间撤销征询，迟到分数不唤醒成员', async () => {
    let resolve!: (value: string) => void;
    const promise = new Promise<string>(accept => { resolve = accept; });
    const pending = { promise, resolve };
    const consult = vi.fn(async (_actor: AgentRecord, _system: string, _input: string, signal: AbortSignal) => {
      expect(signal.aborted).toBe(false);
      return pending.promise;
    });
    const f = await schedulingFixture(10, 'bidding', consult);
    f.send('stop');
    f.scheduling.stop(roomId);
    expect(consult.mock.calls[0]?.[3].aborted).toBe(true);
    pending.resolve('100');
    await new Promise(resolve => setImmediate(resolve));
    expect(consult).toHaveBeenCalledTimes(1);
    expect(f.broadcasts()).toHaveLength(0);
    expect(f.ledger.list('audit').some(row => row.action === 'roundtable/order')).toBe(false);
  });

  it('动态接力由上一席选择下一人，候选不含已发言者', async () => {
    const consult = vi.fn(async (_actor: AgentRecord, _system: string, _input: string) => 'charlie');
    const f = await schedulingFixture(10, 'swarm', consult);
    f.send('topic');
    await vi.waitFor(() => expect(f.broadcasts()[0]?.sessionId).toBe(f.beta.sessionId));
    expect(consult).not.toHaveBeenCalled();
    await f.completeBroadcast(0, 1);
    await vi.waitFor(() => expect(f.broadcasts()[1]?.sessionId).toBe(f.charlie.sessionId));
    expect(consult.mock.calls[0]?.[0].agentId).toBe('beta');
    expect(consult.mock.calls[0]?.[2]).not.toContain('beta');
  });

  it('MoA 只向末席交付独立提案，审计中不保留提案', async () => {
    const f = await schedulingFixture(10, 'moa', async actor => '独立草稿-' + actor.agentId);
    f.send('topic');
    await vi.waitFor(() => expect(f.broadcasts()).toHaveLength(1));
    await f.completeBroadcast(0, 1); await f.completeBroadcast(1, 2);
    expect(f.broadcasts().slice(0, 2).every(row => !row.content.includes('独立草稿'))).toBe(true);
    expect(f.broadcasts()[2]?.content).toContain('独立草稿-beta');
    expect(f.broadcasts()[2]?.content).toContain('独立草稿-alpha');
    expect(JSON.stringify(f.ledger.list('audit'))).not.toContain('独立草稿');
  });

  it('黑板按缺口评分，定向消息不进入征询或公共资料', async () => {
    const consult = vi.fn(async (actor: AgentRecord, _system: string, _input: string) => actor.agentId === 'alpha' ? '85' : '0');
    const f = await schedulingFixture(10, 'blackboard', consult);
    await f.bus.publish({ roomId, actor: { source: 'model', agent: f.alpha }, senderSessionId: f.alpha.sessionId,
      senderTurn: '1', kind: 'notice', to: f.root.agentId, content: '私有资料', idempotencyKey: 'private' });
    f.send('topic');
    await vi.waitFor(() => expect(f.broadcasts()[0]?.sessionId).toBe(f.alpha.sessionId));
    expect(f.broadcasts()[0]?.content).toContain('公共黑板');
    expect(f.broadcasts()[0]?.content).not.toContain('私有资料');
    expect(consult.mock.calls.every(call => !call[2].includes('私有资料'))).toBe(true);
  });

  it('陪审团一人一票，越界选票不计', async () => {
    const f = await schedulingFixture(10, 'jury', async actor => actor.agentId === 'alpha' ? 'temp' : 'alpha');
    f.send('topic');
    await vi.waitFor(() => expect(f.broadcasts()[0]?.sessionId).toBe(f.alpha.sessionId));
    expect(f.broadcasts()[0]?.content).toContain('2 票');
  });

  it('自定义注册只调整顺序，卸载后旧快照按经典顺序继续', async () => {
    const unregister = registerTopology('last-first', () => ['temp', 'charlie', 'charlie']);
    try {
      const f = await schedulingFixture(10, 'last-first');
      f.send('first');
      await vi.waitFor(() => expect(f.broadcasts()[0]?.sessionId).toBe(f.charlie.sessionId));
      unregister();
      f.scheduling.stop(roomId);
      f.send('next');
      await vi.waitFor(() => expect(f.broadcasts()[1]?.sessionId).toBe(f.beta.sessionId));
    } finally { unregister(); }
  });

  it('主持人默认不参与轮转，房间开启后纳入参与者集合', async () => {
    // 默认配置：主持人（无 parentAgentId）不进入轮转。
    const off = await schedulingFixture();
    off.send('topic');
    expect(off.broadcasts().map(item => item.sessionId)).not.toContain(roomId);

    // 新房间开启 hostParticipates：主持人成为参与者，轮到时会收到广播。
    const on = await schedulingFixture();
    await on.ledger.update('rooms', roomId, row => ({ ...row,
      configSnapshot: { ...row.configSnapshot, hostParticipates: true } }));
    on.send('topic-host');
    const sessions = on.broadcasts().map(item => item.sessionId);
    // 主持人已进入参与者集合，随着轮转推进会轮到它。
    for (let turn = 1; turn <= 4 && !sessions.includes(roomId); turn += 1) {
      const index = on.broadcasts().length - 1;
      await on.completeBroadcast(index, turn);
      sessions.push(...on.broadcasts().slice(index + 1).map(item => item.sessionId));
    }
    expect(sessions).toContain(roomId);
    expect(on.errors).not.toHaveBeenCalled();
    expect(off.errors).not.toHaveBeenCalled();
  });

  it('主持人参与讨论时其定向消息纳入圆桌调度，关闭时按普通消息处理', async () => {
    // 关闭时：给主持人的定向消息不属于讨论消息，不会占用发言席位。
    const off = await schedulingFixture();
    await off.bus.publish({ roomId, actor: { source: 'model', agent: off.alpha }, senderSessionId: off.alpha.sessionId,
      senderTurn: '1', kind: 'notice', to: off.root.agentId, content: '关闭时的定向消息', idempotencyKey: 'mention-off' });
    off.send('topic');
    expect(off.broadcasts().map(item => item.sessionId)).not.toContain(roomId);

    // 开启时：主持人属于参与者集合，轮转推进会轮到它。
    const on = await schedulingFixture();
    await on.ledger.update('rooms', roomId, row => ({ ...row,
      configSnapshot: { ...row.configSnapshot, hostParticipates: true } }));
    on.send('topic-host');
    const seen = on.broadcasts().map(item => item.sessionId);
    for (let turn = 1; turn <= 4 && !seen.includes(roomId); turn += 1) {
      const index = on.broadcasts().length - 1;
      await on.completeBroadcast(index, turn);
      seen.push(...on.broadcasts().slice(index + 1).map(item => item.sessionId));
    }
    expect(seen).toContain(roomId);
    expect(off.errors).not.toHaveBeenCalled();
    expect(on.errors).not.toHaveBeenCalled();
  });

  it('生产调度优先安排用户点名者，之后按加入顺序接续且不会被私聊或重复收轮推进', async () => {
    const f = await schedulingFixture();
    f.send('topic', '@alpha 请先发言');
    f.send('topic', '重复的原生通知');
    expect(f.broadcasts().map(item => item.sessionId)).toEqual([f.alpha.sessionId]);
    await f.end(f.alpha.sessionId, 1, { kind: 'user' });
    expect(f.broadcasts()).toHaveLength(1);
    await f.completeBroadcast(0, 2);
    expect(f.broadcasts().map(item => item.sessionId)).toEqual([f.alpha.sessionId, f.charlie.sessionId]);
    await f.completeBroadcast(0, 2);
    expect(f.broadcasts()).toHaveLength(2);
    await f.completeBroadcast(1, 3);
    await f.completeBroadcast(2, 4);
    expect(f.broadcasts().map(item => item.sessionId)).toEqual([f.alpha.sessionId, f.charlie.sessionId, f.beta.sessionId]);
    expect(f.broadcasts().every(item => item.content === '【广播】@alpha 请先发言' && item.source.originalMessageId === 'topic')).toBe(true);
    expect(f.ledger.list('mailbox').every(row => row.kind === 'system_notice')).toBe(true);
    expect(f.errors).not.toHaveBeenCalled();
  });

  it('把已提交的举手和有回执关联的定向回复交给同一调度策略', async () => {
    const f = await schedulingFixture();
    const hand = await f.bus.publish({ roomId, actor: { source: 'model', agent: f.charlie }, senderSessionId: f.charlie.sessionId,
      senderTurn: '1', kind: 'notice', to: roomId, payload: { handRaise: true }, content: '我想发言', idempotencyKey: 'raise' });
    f.send('topic');
    expect(f.broadcasts().map(item => item.sessionId)).toEqual([f.charlie.sessionId]);
    const reply = await f.bus.publish({ roomId, actor: { source: 'model', agent: f.root }, senderSessionId: f.root.sessionId,
      senderTurn: '1', kind: 'question', to: f.charlie.agentId, correlationId: hand.messageId,
      content: '请说说你的依据', idempotencyKey: 'reply' });
    await f.end(f.root.sessionId, 1);
    expect(f.ledger.get('mailbox', reply.messageId)?.status).toBe('queued');
    await f.completeBroadcast(0, 2);
    await vi.waitFor(() => expect(f.deliveries.some(item => item.source.messageId === reply.messageId)).toBe(true));
    expect(f.broadcasts()).toHaveLength(1);
    const input = f.deliveries.find(item => item.source.messageId === reply.messageId)!;
    await f.events.handle({ type: 'agent/inbox/claimed', sessionId: input.sessionId,
      message: { ...input.native, turn: 3, messageId: reply.messageId } });
    await f.end(input.sessionId, 3, input.source);
    expect(f.broadcasts().map(item => item.sessionId)).toEqual([f.charlie.sessionId, f.beta.sessionId]);
    await f.completeBroadcast(1, 4);
    await f.completeBroadcast(2, 5);
    f.send('next');
    expect(f.broadcasts().at(-1)?.sessionId).toBe(f.charlie.sessionId);
    expect(f.errors).not.toHaveBeenCalled();
  });

  it('轮次上限暂停广播和定向消息，只有用户决定能继续或结束', async () => {
    const f = await schedulingFixture(1);
    f.send('first');
    f.send('second');
    expect(f.broadcasts()[0]?.sessionId).toBe(f.beta.sessionId);
    await f.completeBroadcast(0, 1);
    await f.completeBroadcast(1, 2);
    await f.completeBroadcast(2, 3);
    expect(f.scheduling.waitingForDecision(roomId)).toBe(true);
    expect(f.broadcasts()).toHaveLength(3);
    expect(f.onChange).toHaveBeenCalledExactlyOnceWith(roomId);
    expect(await f.scheduling.decide(roomId, 'user', 'continue')).toBe(true);
    expect(f.broadcasts()[3]?.source.originalMessageId).toBe('second');
    expect(await f.scheduling.decide(roomId, 'user', 'finish')).toBe(false);
    await f.completeBroadcast(3, 4);
    await f.completeBroadcast(4, 5);
    await f.completeBroadcast(5, 6);
    expect(f.scheduling.waitingForDecision(roomId)).toBe(true);
    const notice = await f.bus.publish({ roomId, actor: { source: 'model', agent: f.root }, senderSessionId: f.root.sessionId,
      senderTurn: '1', kind: 'notice', to: f.alpha.agentId, content: '还有一个问题', idempotencyKey: 'waiting' });
    f.send('unsent');
    await f.bus.flush();
    expect(f.ledger.get('mailbox', notice.messageId)?.status).toBe('queued');
    expect(await f.scheduling.decide(roomId, 'user', 'finish')).toBe(true);
    expect(f.scheduling.waitingForDecision(roomId)).toBe(false);
    expect(f.ledger.get('mailbox', notice.messageId)?.status).toBe('discarded');
    expect(f.ledger.list('audit')).toContainEqual(expect.objectContaining({ action: 'roundtable/finish', actorId: 'user' }));
    await expect(f.bus.publish({ roomId, actor: { source: 'model', agent: f.root }, senderSessionId: f.root.sessionId,
      senderTurn: '2', kind: 'notice', to: f.alpha.agentId, content: '迟到的点名', idempotencyKey: 'late' }))
      .rejects.toMatchObject({ code: 'room/forbidden-target' });
    f.send('new');
    expect(f.scheduling.acceptsDiscussionMessages(roomId)).toBe(true);
    expect(f.broadcasts().slice(6).map(item => item.source.originalMessageId)).toEqual(['new']);
  });

  it('异常收轮、原生清队列和名册移除会释放席位，终止后旧事件不能恢复待发输入', async () => {
    const f = await schedulingFixture(1);
    f.send('topic');
    await f.completeBroadcast(0, 1, 'aborted');
    const discarded = f.broadcasts()[1]!;
    await f.events.handle({ type: 'agent/inbox/discarded', sessionId: discarded.sessionId, message: { source: discarded.source } });
    expect(f.broadcasts().map(item => item.sessionId)).toEqual([f.beta.sessionId, f.alpha.sessionId, f.charlie.sessionId]);
    f.send('second');
    await f.ledger.update('agents', f.charlie.agentId, row => ({ ...row, status: 'archived', inRoster: false }));
    expect(f.broadcasts()[3]?.sessionId).toBe(f.alpha.sessionId);
    expect(f.scheduling.waitingForDecision(roomId)).toBe(false);
    f.scheduling.stop(roomId);
    await f.completeBroadcast(3, 2);
    expect(f.broadcasts()).toHaveLength(4);
    expect(f.errors).not.toHaveBeenCalled();
  });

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

  it('圆桌只为房间广播和主持人点名送出完成回执，每个回合只投递一次', async () => {
    const f = await fixture({ mode: 'roundtable' });
    const listeners = new Map<string, Parameters<RoomEventSource['on']>[1]>();
    const onActivityChanged = vi.fn();
    const detach = new EventHandlers({ bus: f.bus, coordinator: f.coordinator, onActivityChanged,
      locate: sessionId => [f.root, f.worker, f.reviewer].some(agent => agent.sessionId === sessionId) ? { roomId } : undefined,
    }).attach({ on(event, fn) { listeners.set(event, fn); return () => { listeners.delete(event); }; } });
    const broadcast = { kind: 'multiagent-room', roomId, broadcast: true, originalMessageId: 'user-1' };
    const end = (turn: number, kind = 'completed') => ({ type: 'turn/end', data: { turn, reason: { kind } } });
    const events = (turn: number, source: object, kind?: string) => [
      { type: 'turn/start', data: { turn } }, { type: 'user/message', data: { source } }, end(turn, kind),
    ];
    f.sessionEvents.set(f.worker.sessionId, [
      ...events(1, broadcast), ...events(2, { kind: 'user' }), ...events(3, broadcast, 'aborted'),
    ]);
    const workerSession = { id: f.worker.sessionId };
    const emit = listeners.get('session/event')!;
    emit(workerSession, end(1));
    emit(workerSession, end(1));
    emit(workerSession, end(2));
    emit(workerSession, end(3, 'aborted'));
    emit({ id: f.root.sessionId }, end(1));
    await vi.waitFor(() => expect(f.followup).toHaveBeenCalledOnce());
    await f.bus.flush();
    const [notice] = f.completionNotices();
    expect(f.completionNotices()).toHaveLength(1);
    expect(notice).toMatchObject({ to: f.root.agentId, senderSessionId: f.worker.sessionId, senderTurn: '1',
      content: '【圆桌回合完成】worker已完成本轮发言。' });
    expect(f.followup).toHaveBeenCalledWith(expect.objectContaining({
      source: { kind: 'multiagent-room', messageId: notice?.messageId, from: 'orchestrator' },
    }));

    const mention = await f.bus.publish({ roomId, actor: { source: 'model', agent: f.root }, senderSessionId: f.root.sessionId,
      senderTurn: '2', to: f.reviewer.agentId, kind: 'notice', content: '请发言', idempotencyKey: 'call-reviewer' });
    const source = { kind: 'multiagent-room', from: f.root.agentId, messageId: mention.messageId };
    f.sessionEvents.set(f.reviewer.sessionId, events(1, source));
    emit({ id: f.reviewer.sessionId }, end(1));
    await vi.waitFor(() => expect(f.followup).toHaveBeenCalledTimes(2));
    expect(f.completionNotices()).toHaveLength(2);

    listeners.get('agent/status')!({ agent: { session: { id: 'outside-room' } }, status: 'idle' });
    listeners.get('agent/status')!({ agent: { session: workerSession }, status: 'idle' });
    expect(onActivityChanged).toHaveBeenCalledExactlyOnceWith(roomId);
    detach();
    expect(listeners.size).toBe(0);
  });

  const summary = { revision: 99, settled: ['方案 A'], disputes: ['性能取舍'], stances: { alpha: '支持' } };

  async function discussionFixture(generate: ConsensusGenerator) {
    const f = await fixture({ mode: 'roundtable' });
    const third = member('third');
    const temporary = member('temporary', { lifecycle: 'temporary', inRoster: false });
    await f.ledger.put('agents', third);
    await f.ledger.put('agents', temporary);
    let noticeId = 0;
    const start = () => {
      const consensus = new RoundtableConsensus({ generate, async notify(notice) {
        await f.bus.publish({ roomId, actor: { source: 'system', actorId: 'orchestrator' }, senderSessionId: f.root.sessionId,
          to: f.root.agentId, kind: 'system_notice', content: notice.content, idempotencyKey: `consensus-failed-${++noticeId}` });
      } });
      const discussion = new RoundtableDiscussion({ ledger: f.ledger, consensus,
        async readUtterances(id) { return readCompletedTurnTexts(f.sessionEvents.get(id) ?? []); },
      });
      const coordinator = new RunCoordinator({ ledger: f.ledger, tasks: f.tasks, bus: f.bus, roundtable: discussion });
      const events = new EventHandlers({ bus: f.bus, coordinator, locate: () => ({ roomId }) });
      cleanups.push(async () => discussion.close());
      return { discussion, events, consensus };
    };
    let endedAt = now;
    const record = (speaker: AgentRecord, turn: number, text: string, options: { direct?: boolean; mixed?: boolean; abort?: boolean } = {}) => {
      const events = f.sessionEvents.get(speaker.sessionId) ?? [];
      events.push({ type: 'turn/start', data: { turn } }, {
        type: 'user/message', data: { source: options.direct ? { kind: 'user' } : {
          kind: 'multiagent-room', roomId, broadcast: true, originalMessageId: 'topic',
        } },
      }, ...(options.mixed ? [{ type: 'user/message', data: { source: { kind: 'user' } } }] : []),
      { type: 'assistant/message', data: { turn, message: { content: [{ type: 'reasoning', text: '内部推理' }, { type: 'text', text }] } } },
      { type: 'turn/end', time: ++endedAt,
        data: { turn, reason: { kind: options.abort ? 'aborted' : 'completed' } } });
      f.sessionEvents.set(speaker.sessionId, events);
    };
    const round = start();
    const emit = (speaker: AgentRecord, turn: number) => round.events.handle({ type: 'turn/end', sessionId: speaker.sessionId, turn, outcome: 'completed' });
    const speak = async (speaker: AgentRecord, turn: number, text: string) => { record(speaker, turn, text); await emit(speaker, turn); };
    return { ...f, ...round, third, temporary, start, record, emit, speak };
  }

  it('四人圆桌等三个成员发言齐全，只给下一次请求注入同一份三栏', async () => {
    const generate = vi.fn<ConsensusGenerator>(async () => summary);
    const f = await discussionFixture(generate);
    await f.speak(f.root, 1, '主持串场');
    await f.speak(f.temporary, 1, '临时成员');
    f.record(f.worker, 1, '私聊', { direct: true });
    await f.emit(f.worker, 1);
    f.record(f.worker, 2, '中断发言', { abort: true });
    await f.emit(f.worker, 2);
    f.record(f.worker, 3, '私聊与广播同时进入回合', { mixed: true });
    await f.emit(f.worker, 3);
    await f.speak(f.worker, 4, '方案 A');
    await f.emit(f.worker, 4);
    await f.speak(f.third, 1, '可落地');
    expect(generate).not.toHaveBeenCalled();
    expect(f.discussion.prompt(f.root)).toBe('');
    await f.speak(f.reviewer, 1, '关注性能');
    await vi.waitFor(() => expect(f.consensus.snapshot(roomId)?.revision).toBe(1));
    expect(generate).toHaveBeenCalledTimes(1);
    expect(generate.mock.calls[0]?.[0].utterances).toEqual(['worker：方案 A', 'third：可落地', 'reviewer：关注性能']);
    const prompts = [f.root, f.worker, f.third, f.reviewer].map(agent => f.discussion.prompt(agent));
    expect(new Set(prompts).size).toBe(1);
    expect(JSON.parse(prompts[0]!)).toEqual({ roundtable: { consensus: { ...summary, revision: 1 } } });
    expect(f.discussion.prompt(f.temporary)).toBe('');
    expect(f.ledger.list('mailbox')).toEqual([]);
  });

  it('生成期间忙碌也照常收轮，失败保留旧版并通过总线通知主持人', async () => {
    let reject: (error: Error) => void = () => {};
    const generate = vi.fn<ConsensusGenerator>(async () => summary);
    generate.mockImplementationOnce(async () => summary).mockImplementationOnce(() => new Promise((_, fail) => { reject = fail; }));
    const f = await discussionFixture(generate);
    const speakRound = async (turn: number) => {
      for (const speaker of [f.worker, f.reviewer, f.third]) await f.speak(speaker, turn, `发言 ${turn}`);
    };
    await speakRound(1);
    await vi.waitFor(() => expect(f.consensus.snapshot(roomId)?.revision).toBe(1));
    const previous = f.discussion.prompt(f.root);
    await speakRound(2);
    await vi.waitFor(() => expect(generate).toHaveBeenCalledTimes(2));
    await speakRound(3);
    expect(generate).toHaveBeenCalledTimes(2);
    expect(f.discussion.prompt(f.root)).toBe(previous);
    reject(new Error('模型超时'));
    await vi.waitFor(() => expect(f.consensus.snapshot(roomId)?.revision).toBe(2));
    expect(generate).toHaveBeenCalledTimes(3);
    expect(generate.mock.calls[2]?.[0]).toMatchObject({ previous: { revision: 1 }, utterances: [
      'worker：发言 2', 'reviewer：发言 2', 'third：发言 2', 'worker：发言 3', 'reviewer：发言 3', 'third：发言 3',
    ] });
    expect(f.completionNotices()).toMatchObject([{ to: f.root.agentId, kind: 'system_notice', content: expect.stringContaining('下一轮将重试') }]);
  });

  it('重新装配后按原生历史重建，归档与终止丢弃已取消的生成', async () => {
    const generate = vi.fn<ConsensusGenerator>(async () => summary);
    const f = await discussionFixture(generate);
    f.record(f.third, 1, '历史第三位');
    f.record(f.worker, 1, '历史第一位');
    f.record(f.reviewer, 1, '历史第二位');
    await f.emit(f.reviewer, 1);
    await vi.waitFor(() => expect(f.consensus.snapshot(roomId)?.revision).toBe(1));
    f.discussion.close();
    const restarted = f.start();
    expect(restarted.discussion.prompt(f.root)).toBe('');
    f.record(f.worker, 2, '重启后的未完整轮');
    await restarted.events.handle({ type: 'turn/end', sessionId: f.worker.sessionId, turn: 2, outcome: 'completed' });
    await vi.waitFor(() => expect(restarted.consensus.snapshot(roomId)?.revision).toBe(1));
    expect(generate.mock.calls[1]?.[0].utterances).toEqual(['third：历史第三位', 'worker：历史第一位', 'reviewer：历史第二位']);

    let release: (result: typeof summary) => void = () => {};
    generate.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    await f.ledger.update('agents', f.third.agentId, row => ({ ...row, status: 'archived', inRoster: false }));
    f.record(f.reviewer, 2, '名册调整后最后一位');
    await restarted.events.handle({ type: 'turn/end', sessionId: f.reviewer.sessionId, turn: 2, outcome: 'completed' });
    await vi.waitFor(() => expect(generate).toHaveBeenCalledTimes(3));
    restarted.discussion.stop(roomId);
    expect(generate.mock.calls[2]?.[2].aborted).toBe(true);
    release(summary);
    await vi.waitFor(() => expect(restarted.discussion.prompt(f.root)).toContain('"revision":1'));
    await f.ledger.update('rooms', roomId, row => ({ ...row, status: 'archived', archivedAt: now, archivedBy: 'user' }));
    await restarted.events.handle({ type: 'turn/end', sessionId: f.reviewer.sessionId, turn: 2, outcome: 'completed' });
    expect(generate).toHaveBeenCalledTimes(3);
    expect(restarted.discussion.prompt(f.root)).toBe('');
  });

  it('首次摘要失败不阻塞，下一次用累积发言生成第一版', async () => {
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
