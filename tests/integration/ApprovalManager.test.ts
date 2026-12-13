import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain';
import { JsonStorageBackend } from '@deepseek-ai/dsh-storage-json';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApprovalManager, artifactDirectory, CompletionWriter, TaskManager } from '../../src/domain';
import type { NodeResultInput, TaskActor } from '../../src/domain';
import { RunLedger } from '../../src/storage';
import type { AgentRecord, RoomRecord, RunRecord, TaskRecord } from '../../src/types';

const scope = { roomId: 'room', runId: 'run' };
const epoch = 1_800_000_000_000;
const user = { source: 'user', userId: 'user' } as const;
const system = { source: 'system', actorId: 'orchestrator' } as const;
const turn = 'claimed-turn';
const artifact = { path: 'delivery.txt', role: 'output' };
const interruption = '模拟任务树发布中断';
const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function model(agentId: string): TaskActor { return { source: 'model', agentId, senderTurn: turn }; }
const supervisor = model('root');

function member(agentId: string, exitGate: AgentRecord['exitGate'] = 'none'): AgentRecord {
  return {
    agentId, roomId: scope.roomId, sessionId: `session-${agentId}`, name: agentId, role: '交付',
    lifecycle: 'resident', inRoster: true, status: 'active', promptProfile: {}, provider: 'channel', model: 'shared-model',
    tools: {}, skills: [], exitGate, ...(agentId === 'root' ? {} : { parentAgentId: 'root' }),
  };
}

function task(taskId: string, overrides: Partial<TaskRecord> = {}): TaskRecord {
  return {
    ...scope, taskId, title: taskId, objective: '交付可核验的产物', status: 'pending',
    taskVersion: 1, attempt: 1, retryCount: 0, reworkCount: 0, assigneeId: 'writer', createdBy: 'root',
    acceptance: [], writeScope: [], dependsOn: [], priority: 'normal', createdAt: epoch, updatedAt: epoch,
    ...overrides,
  };
}

function result(taskId: string, overrides: Partial<NodeResultInput> = {}): NodeResultInput {
  return { taskId, taskVersion: 1, attempt: 1, status: 'completed', summary: '已交付产物', artifacts: [], payload: {}, ...overrides };
}

const draftTask = {
  localId: 'prepare', parentLocalId: null, title: '准备交付资料', objective: '整理可核验的材料',
  acceptance: ['资料齐备'], execution: 'existing-member', assigneeId: 'writer', writeScope: ['delivery.txt'],
  dependsOn: [] as string[], priority: 'normal',
};
const draft = {
  summary: '先整理资料，再复核，最后生成摘要',
  tasks: [
    { ...draftTask, localId: 'review', parentLocalId: 'prepare', title: '复核资料', assigneeId: 'reviewer', dependsOn: ['prepare'] },
    draftTask,
    { localId: 'summarize', parentLocalId: 'prepare', title: '摘录结论', objective: '归纳复核意见', acceptance: [],
      execution: 'temporary-agent', temporaryRolePrompt: '只摘录复核结论', writeScope: [], dependsOn: ['review'], priority: 'normal' },
  ],
};

type PublicationFault = 'journal' | 'second-task';

async function setup(executionMode: 'approval-required' | 'autonomous' = 'approval-required', mode: RoomRecord['mode'] = 'supervisor') {
  const workspace = await mkdtemp(join(tmpdir(), 'room-approval-'));
  cleanups.push(() => rm(workspace, { force: true, recursive: true }));
  let clock = epoch;
  let id = 0;
  const now = () => clock;
  const newId = () => `approval-test-${++id}`;
  const appendAssignment = vi.fn((): never => { throw new Error('审批事务不得提前派发'); });
  const interrupt = vi.fn((): never => { throw new Error(interruption); });

  async function open() {
    const backend = new JsonStorageBackend(join(workspace, 'ledger'));
    cleanups.push(() => backend.close());
    let fault: PublicationFault | undefined;
    let taskWritesBeforeFault = 0;
    const kvOpen: JsonStorageBackend['kv']['open'] = async descriptor => {
      const store = await backend.kv.open(descriptor);
      const setGlobal = store.setGlobal.bind(store);
      const putRecord = store.putRecord.bind(store);
      store.setGlobal = async value => {
        if (fault === 'journal') interrupt();
        await setGlobal(value);
      };
      store.putRecord = async (table, key, value) => {
        if (fault === 'second-task' && table === 'tasks' && taskWritesBeforeFault === 1) interrupt();
        await putRecord(table, key, value);
        if (fault === 'second-task' && table === 'tasks') taskWritesBeforeFault++;
      };
      return store;
    };
    const context = { emit: vi.fn(), logger: { warn: vi.fn() }, storage: { backend: { get: () => ({ kv: { open: kvOpen } }) } } };
    const storage = new DomainFacility(context as unknown as ConstructorParameters<typeof DomainFacility>[0], { backend: 'json' });
    const ledger = await RunLedger.open(storage);
    cleanups.push(() => ledger.close());
    const options = { ledger, now, newId };
    const tasks = new TaskManager({ ...options, appendAssignment });
    const manager = new ApprovalManager({ ...options, tasks });
    const writer = new CompletionWriter({ ...options, tasks, stageNodeApproval: (tx, facts) => manager.stageNodeApproval(tx, facts) });
    return {
      ledger, tasks, manager, writer,
      armPublicationFault(point: PublicationFault) { fault = point; },
      readPlan(planId: string) {
        return {
          plan: ledger.get('plans', planId), run: ledger.get('runs', scope.runId),
          card: ledger.list('approvals').find(row => row.gateType === 'plan_approval' && row.subjectId === planId),
          tree: tasks.listTasks(scope, user), rows: ledger.list('tasks'), mail: ledger.list('mailbox'),
        };
      },
    };
  }

  const initial = await open();
  const room: RoomRecord = {
    roomId: scope.roomId, mode, title: '交接房间', status: 'active', lastEventSeq: 10,
    configSnapshot: { configVersion: 1, workingDirectory: workspace, executionMode },
    budget: { limit: 1000, policy: 'alert' }, createdAt: epoch, updatedAt: epoch,
  };
  const run: RunRecord = { ...scope, mode, status: 'running', configVersion: 1, planVersion: 0, activeGateCount: 0, updatedAt: epoch };
  await initial.ledger.transaction(tx => {
    tx.put('rooms', room);
    tx.put('runs', run);
    for (const agent of [member('root'), member('writer', 'user'), member('reviewer'), member('second', 'user')]) tx.put('agents', agent);
  });
  return {
    ...initial, open, interrupt, appendAssignment, workspace,
    advance(ms = 1) { clock += ms; },
    seedTasks(...rows: TaskRecord[]) { return initial.ledger.transaction(tx => { for (const row of rows) tx.put('tasks', row); }); },
    async putFile(path: string, contents: string) {
      const target = join(workspace, path);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, contents);
    },
  };
}

type Services = Awaited<ReturnType<typeof setup>>;

async function submit(s: Services) {
  const receipt = await s.manager.submitPlan(scope, supervisor, draft);
  const cards = await s.manager.listApprovals(scope);
  const card = cards.find(row => row.gateType === 'plan_approval' && row.subjectId === receipt.planId);
  if (!card) throw new Error('计划提交后缺少审批记录');
  return { ...receipt, approvalId: card.approvalId };
}

async function nodeCard(s: Services, taskId: string) {
  const card = (await s.manager.listApprovals(scope)).find(row => row.gateType === 'node_exit' && row.taskId === taskId && row.status === 'pending');
  if (!card) throw new Error(`执行 ${taskId} 缺少待审交接记录`);
  return card;
}

function approvalState(ledger: RunLedger) {
  return {
    plans: ledger.list('plans'), runs: ledger.list('runs'), tasks: ledger.list('tasks'), approvals: ledger.list('approvals'),
    audit: ledger.list('audit'), mailbox: ledger.list('mailbox'), checkpoints: ledger.list('checkpoints'),
  };
}

function expectPublished(s: Pick<Services, 'readPlan'>, planId: string, version: number) {
  const { plan, run, card, rows, tree } = s.readPlan(planId);
  expect(plan).toMatchObject({ status: 'approved', materializeStatus: 'completed', planVersion: version });
  expect(run).toMatchObject({ currentPlanId: planId, status: 'running', activeGateCount: 0 });
  expect(run?.pendingPlanId).toBeUndefined();
  expect(card).toMatchObject({ status: 'approved', decidedBy: user.userId });
  expect(rows).toHaveLength(3);
  const root = rows.find(row => row.planLocalId === 'prepare');
  const review = rows.find(row => row.planLocalId === 'review');
  const summary = rows.find(row => row.planLocalId === 'summarize');
  if (!root || !review || !summary) throw new Error('已发布任务缺少计划条目');
  for (const row of rows) expect(row).toMatchObject({ planId, planVersion: version, taskVersion: 1, attempt: 1 });
  expect(review).toMatchObject({ parentTaskId: root.taskId, dependsOn: [root.taskId], assigneeId: 'reviewer' });
  expect(summary).toMatchObject({ parentTaskId: root.taskId, dependsOn: [review.taskId], execution: 'temporary-agent',
    temporaryRolePrompt: '只摘录复核结论', temporaryParentAgentId: 'root' });
  expect(summary.assigneeId).toBeUndefined();
  expect(tree).toMatchObject([{ taskId: root.taskId, children: expect.arrayContaining([
    expect.objectContaining({ taskId: review.taskId }), expect.objectContaining({ taskId: summary.taskId }),
  ]) }]);
  expect(tree[0]?.children).toHaveLength(2);
}

describe('Task 5.3 计划批准与任务树发布', () => {
  it.each([[0, true], [100, false], [Number.MAX_SAFE_INTEGER, true]] as const)(
    '用量为 %s、是否有完成样本为 %s 时省略无效估算', async (used, hasSample) => {
      const s = await setup();
      await s.ledger.update('rooms', scope.roomId, row => ({ ...row, tokenUsage: {
        uncachedInputTokens: used, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0,
      } }));
      if (hasSample) await s.seedTasks(task('done', { status: 'completed' }));
      const { planId } = await submit(s);
      expect(s.ledger.get('plans', planId)).not.toHaveProperty('estimatedBudget');
    },
  );

  it('按本房间四桶用量和已发布的完成任务估算，重放沿用原值，拒绝客户端报价', async () => {
    const s = await setup();
    const tokenUsage = { uncachedInputTokens: 11, cacheReadTokens: 20, cacheWriteTokens: 30, outputTokens: 40 };
    await s.ledger.update('rooms', scope.roomId, row => ({ ...row, tokenUsage }));
    await s.seedTasks(task('a', { status: 'completed' }), task('b', { status: 'completed' }), task('pending'),
      task('foreign', { status: 'completed', roomId: 'other' }),
      task('hidden', { status: 'completed', planId: 'not-published', planVersion: 1, planLocalId: 'hidden' }));
    await expect(s.manager.submitPlan(scope, supervisor, { ...draft, estimatedBudget: 1 }))
      .rejects.toMatchObject({ code: 'plan/invalid-tree' });
    const { planId } = await submit(s);
    const plan = s.ledger.get('plans', planId)!;
    expect(plan.estimatedBudget).toBe(152);
    expect(plan.content).not.toHaveProperty('estimatedBudget');
    await s.ledger.update('rooms', scope.roomId, row => ({ ...row, tokenUsage: { ...tokenUsage, outputTokens: 1000 } }));
    expect(await submit(s)).toMatchObject({ planId, replay: true });
    expect(s.ledger.get('plans', planId)).toEqual(plan);
  });

  it('待批时只公开草案，先提交用户决定，再一次公开完整任务树及其关系', async () => {
    const s = await setup();
    const membersBefore = s.ledger.list('agents');
    const { planId, planVersion, approvalId } = await submit(s);
    const submitted = s.readPlan(planId);
    expect(submitted.plan?.estimatedBudget).toBeUndefined();
    expect(submitted).toMatchObject({
      plan: { status: 'submitted', materializeStatus: 'pending', summary: draft.summary, content: { tasks: expect.arrayContaining([
        expect.objectContaining({ localId: 'review', parentLocalId: 'prepare', dependsOn: ['prepare'] }),
        expect.objectContaining({ localId: 'prepare' }),
        expect.objectContaining({ localId: 'summarize', execution: 'temporary-agent' }),
      ]) }, digest: expect.stringMatching(/^[a-f0-9]{64}$/) },
      card: { approvalId, status: 'pending', subjectId: planId, subjectType: 'plan', requestedBy: 'root' },
      run: { pendingPlanId: planId, status: 'waiting_approval', activeGateCount: 1 }, tree: [], rows: [], mail: [],
    });
    expect(submitted.card?.outputDigest).toBe(submitted.plan?.digest);
    expect(submitted.run?.currentPlanId).toBeUndefined();
    expect(s.ledger.list('agents')).toEqual(membersBefore);
    await expect(s.manager.decide(scope, supervisor, { approvalId, decision: 'approve' })).rejects.toThrow();
    expect(s.readPlan(planId)).toEqual(submitted);

    const observe = vi.fn(() => s.readPlan(planId));
    const unsubscribe = s.ledger.subscribe(() => { observe(); });
    await expect(s.manager.decide(scope, user, { approvalId, decision: 'approve' }))
      .resolves.toMatchObject({ approvalId, status: 'approved', decidedBy: user.userId });
    unsubscribe();

    expect(observe).toHaveBeenCalledTimes(2);
    const [decision, publication] = observe.mock.results.map(entry => entry.value);
    expect(decision).toMatchObject({
      plan: { status: 'approved', materializeStatus: 'running' }, card: { approvalId, status: 'approved' },
      run: { currentPlanId: planId, activeGateCount: 0 }, tree: [], rows: [], mail: [],
    });
    expect(decision?.run?.pendingPlanId).toBeUndefined();
    expect(publication).toEqual(s.readPlan(planId));
    expectPublished(s, planId, planVersion);
    expect(s.ledger.list('agents')).toEqual(membersBefore);
  });

  it.each([
    { name: '发布日志写入前', point: 'journal' },
    { name: '第二条任务记录写入前', point: 'second-task' },
  ] as const)('$name中断后重开账本，补齐整树且反复物化不重复建任务', async ({ point }) => {
    const s = await setup();
    const { planId, planVersion, approvalId } = await submit(s);
    const observed: ReturnType<typeof s.readPlan>[] = [];
    s.ledger.subscribe(() => {
      const snapshot = s.readPlan(planId);
      observed.push(snapshot);
      if (snapshot.plan?.materializeStatus === 'running') s.armPublicationFault(point);
    });

    await expect(s.manager.decide(scope, user, { approvalId, decision: 'approve' })).rejects.toThrow(interruption);
    expect(s.interrupt).toHaveBeenCalledTimes(1);
    expect(observed).toHaveLength(1);
    expect(observed[0]).toMatchObject({ plan: { status: 'approved', materializeStatus: 'running' },
      card: { status: 'approved' }, tree: [], rows: [], mail: [] });
    expect(s.readPlan(planId)).toEqual(observed[0]);
    await s.ledger.close();

    const reopened = await s.open();
    expect(reopened.readPlan(planId)).toEqual(observed[0]);
    const afterRestart = vi.fn(() => reopened.readPlan(planId));
    reopened.ledger.subscribe(() => { afterRestart(); });
    await reopened.ledger.recover();
    if (point === 'journal') expect(reopened.readPlan(planId)).toEqual(observed[0]);
    else expectPublished(reopened, planId, planVersion);
    await reopened.manager.materializePlan(scope, planId);
    expectPublished(reopened, planId, planVersion);
    const published = reopened.readPlan(planId);
    await reopened.manager.materializePlan(scope, planId);
    expect(reopened.readPlan(planId)).toEqual(published);
    expect(afterRestart).toHaveBeenCalledTimes(1);
    expect(await reopened.manager.listApprovals(scope)).toEqual([published.card]);
    expect(s.appendAssignment).not.toHaveBeenCalled();
  });

  it('拒绝自主执行模式、依赖成环和越界写入的计划，且不改任何业务记录', async () => {
    const auto = await setup('autonomous');
    const beforeAuto = approvalState(auto.ledger);
    await expect(auto.manager.submitPlan(scope, supervisor, draft)).rejects.toMatchObject({ code: 'plan/not-approval-mode' });
    expect(approvalState(auto.ledger)).toEqual(beforeAuto);

    const s = await setup();
    const before = approvalState(s.ledger);
    for (const tasks of [
      [{ ...draftTask, dependsOn: ['loop'] }, { ...draftTask, localId: 'loop', dependsOn: ['prepare'] }],
      [{ ...draftTask, writeScope: ['../escape.txt'] }],
    ]) {
      await expect(s.manager.submitPlan(scope, supervisor, { ...draft, tasks })).rejects.toMatchObject({ code: 'plan/invalid-tree' });
      expect(approvalState(s.ledger)).toEqual(before);
    }
  });

  it('同一待批草案可原样重放，物化重新核对变更后的写入范围', async () => {
    const s = await setup();
    const { planId, planVersion, approvalId } = await submit(s);
    const room = s.ledger.get('rooms', scope.roomId);
    if (!room) throw new Error('缺少房间记录');
    const { workingDirectory, ...configSnapshot } = room.configSnapshot;
    expect(workingDirectory).toBe(s.workspace);
    await s.ledger.put('rooms', { ...room, configSnapshot });
    await expect(s.manager.submitPlan(scope, supervisor, draft))
      .resolves.toMatchObject({ accepted: true, replay: true, planId, planVersion });
    await expect(s.manager.decide(scope, user, { approvalId, decision: 'approve' }))
      .rejects.toMatchObject({ code: 'plan/invalid-tree' });
    expect(s.readPlan(planId)).toMatchObject({ plan: { status: 'approved', materializeStatus: 'failed' },
      card: { status: 'approved' }, tree: [], rows: [], mail: [] });
    await s.ledger.put('rooms', room);
    await s.manager.materializePlan(scope, planId);
    await s.manager.decide(scope, user, { approvalId, decision: 'approve' });
    expect(s.readPlan(planId)).toMatchObject({ plan: { materializeStatus: 'failed', materializeError: expect.any(String) }, rows: [] });
    await expect(s.manager.retryPlanMaterialization(scope, supervisor, planId)).rejects.toMatchObject({ code: 'approval/forbidden' });
    const retries = await Promise.allSettled([s.manager.retryPlanMaterialization(scope, user, planId),
      s.manager.retryPlanMaterialization(scope, user, planId)]);
    expect(retries.filter(item => item.status === 'fulfilled')).toHaveLength(1);
    expect(s.ledger.list('audit').filter(row => row.action === 'plan/materialize-retry')).toMatchObject([{ actorId: user.userId }]);
    expect(s.ledger.get('plans', planId)).not.toHaveProperty('materializeError');
    expectPublished(s, planId, planVersion);
  });

  it('批准先提交而终止随后生效时，保留用户决定并停止尚未发布的草案', async () => {
    const s = await setup();
    const { planId, approvalId } = await submit(s);
    const [decision] = await Promise.all([
      s.manager.decide(scope, user, { approvalId, decision: 'approve' }),
      s.manager.cancelForTermination(scope, user),
    ]);
    expect(decision).toMatchObject({ approvalId, status: 'approved' });
    expect(s.readPlan(planId)).toMatchObject({ plan: { status: 'approved', materializeStatus: 'failed' },
      run: { currentPlanId: planId, status: 'cancelled', activeGateCount: 0 }, card: decision, tree: [], rows: [], mail: [] });
    await expect(s.manager.retryPlanMaterialization(scope, user, planId)).rejects.toMatchObject({ code: 'approval/conflict' });
    await expect(s.manager.decide(scope, user, { approvalId, decision: 'approve' })).resolves.toEqual(decision);
    expect(s.ledger.list('audit').filter(row => row.action === 'approval/approved')).toHaveLength(1);
  });

  it('已有分支继续执行，新计划待审时重放旧决定保留新待批指针', async () => {
    const s = await setup();
    const first = await s.manager.submitPlan(scope, supervisor, { summary: '原计划', tasks: [draftTask] });
    const firstCard = (await s.manager.listApprovals(scope))[0];
    if (!firstCard) throw new Error('原计划缺少审批记录');
    const oldRequest = { approvalId: firstCard.approvalId, decision: 'approve' } as const;
    const oldDecision = await s.manager.decide(scope, user, oldRequest);
    const [branch] = s.ledger.list('tasks');
    if (!branch) throw new Error('原计划缺少已发布分支');
    await s.ledger.update('tasks', branch.taskId, row => ({ ...row, status: 'running', claimedTurn: turn, attempt: 2 }));

    s.advance();
    const next = await submit(s);
    expect(s.ledger.get('runs', scope.runId)).toMatchObject({
      status: 'running', currentPlanId: first.planId, pendingPlanId: next.planId, activeGateCount: 1,
    });
    const before = approvalState(s.ledger);
    await expect(s.manager.decide(scope, user, oldRequest)).resolves.toEqual(oldDecision);
    expect(approvalState(s.ledger)).toEqual(before);
    await s.writer.writeNodeResult(scope, model('writer'), result(branch.taskId, { attempt: 2 }));
    expect(s.ledger.get('runs', scope.runId)).toMatchObject({ status: 'waiting_approval', pendingPlanId: next.planId, activeGateCount: 1 });

    const comment = '沿用已完成分支，后续工作需要重新梳理';
    await expect(s.manager.decide(scope, user, { approvalId: next.approvalId, decision: 'reject', comment }))
      .resolves.toMatchObject({ status: 'rejected', comment });
    expect(s.ledger.get('tasks', branch.taskId)).toMatchObject({ planId: first.planId, status: 'completed', attempt: 2 });
    expect(s.ledger.list('tasks')).toHaveLength(1);
    expect(s.ledger.get('runs', scope.runId)).toMatchObject({ currentPlanId: first.planId, activeGateCount: 0 });
    expect(s.ledger.get('runs', scope.runId)?.pendingPlanId).toBeUndefined();
    expect(s.ledger.list('audit')).toContainEqual(expect.objectContaining({ actorId: user.userId,
      detail: expect.objectContaining({ comment }) }));
  });
});

describe('Task 5.3 节点交接审批', () => {
  it('旧配置不能漏掉真实下游，也不能把其他任务纳入审批', async () => {
    const s = await setup('autonomous');
    await s.ledger.update('agents', 'writer', row => ({ ...row, exitGateConfig: { downstreamRefs: ['a', 'other'] } }));
    await s.seedTasks(task('source', { status: 'running', claimedTurn: turn }), task('a', { dependsOn: ['source'] }),
      task('b', { dependsOn: ['source'] }), task('other'));
    await s.writer.writeNodeResult(scope, model('writer'), result('source'));
    const card = await nodeCard(s, 'source');
    expect([...card.downstreamRefs].sort()).toEqual(['a', 'b']);
    for (const id of ['a', 'b']) expect(s.ledger.get('tasks', id)?.blockedByApprovalIds).toEqual([card.approvalId]);
    expect(s.ledger.get('tasks', 'other')?.status).toBe('pending');
  });

  it('只接受当前执行的有效产物，结果、检查点、审批及下游阻塞同时提交，重启重报仍只有一张卡', async () => {
    const s = await setup('autonomous');
    await s.seedTasks(task('upstream', { status: 'running', claimedTurn: turn, attempt: 2 }),
      task('downstream', { assigneeId: 'reviewer', dependsOn: ['upstream'] }));
    const input = result('upstream', { attempt: 2, artifacts: [artifact] });
    const observe = vi.fn(() => approvalState(s.ledger));
    s.ledger.subscribe(() => { observe(); });
    const before = approvalState(s.ledger);
    await expect(s.writer.writeNodeResult(scope, model('writer'), { ...input, attempt: 1 }))
      .rejects.toMatchObject({ code: 'node/conflict' });
    await expect(s.writer.writeNodeResult(scope, model('writer'), input)).rejects.toMatchObject({ code: 'node/artifact-missing' });
    expect(approvalState(s.ledger)).toEqual(before);
    expect(observe).not.toHaveBeenCalled();

    await s.putFile(artifact.path, '可核验的交付内容');
    const receipt = await s.writer.writeNodeResult(scope, model('writer'), input);
    const card = await nodeCard(s, 'upstream');
    const digest = s.ledger.get('tasks', 'upstream')?.outputDigest;
    expect(card).toMatchObject({ ...scope, subjectType: 'agent', subjectId: 'writer', taskId: 'upstream',
      attempt: 2, outputDigest: digest, downstreamRefs: ['downstream'], requestedBy: 'writer' });
    expect(digest).toMatch(/^[a-f0-9]{64}$/);
    expect(observe).toHaveBeenCalledTimes(1);
    expect(observe.mock.results[0]?.value).toMatchObject({
      runs: [{ status: 'waiting_approval', activeGateCount: 1 }], approvals: [card],
      tasks: expect.arrayContaining([
        expect.objectContaining({ taskId: 'upstream', status: 'completed', outputDigest: digest, completionSource: 'node_result' }),
        expect.objectContaining({ taskId: 'downstream', status: 'blocked', blockedByApprovalIds: [card.approvalId] }),
      ]),
      checkpoints: [{ subjectId: 'upstream', attempt: 2, status: 'completed', outputDigest: digest }],
      mailbox: [{ kind: 'node_result', taskId: 'upstream', attempt: 2, payload: { outputDigest: digest } }],
    });

    await s.ledger.update('agents', 'writer', row => ({ ...row, exitGate: 'none' }));
    await s.ledger.close();
    s.advance(3 * 24 * 60 * 60 * 1000);
    const reopened = await s.open();
    await reopened.ledger.recover();
    const replay = vi.fn();
    reopened.ledger.subscribe(replay);
    const previous = approvalState(reopened.ledger);
    await expect(reopened.writer.writeNodeResult(scope, model('writer'), input))
      .resolves.toEqual({ accepted: true, replay: true, originalResult: receipt });
    expect(await reopened.manager.listApprovals(scope)).toEqual([card]);
    expect(reopened.ledger.get('tasks', 'downstream')).toMatchObject({ status: 'blocked', blockedByApprovalIds: [card.approvalId] });
    expect(approvalState(reopened.ledger)).toEqual(previous);
    expect(replay).not.toHaveBeenCalled();
  });

  it('相同模型按成员分别开关，过程汇报、失败、阻塞、人工完成和末端交付均不开卡', async () => {
    const s = await setup('autonomous');
    await s.seedTasks(
      task('reporting', { status: 'running', claimedTurn: turn }),
      task('off', { assigneeId: 'reviewer', status: 'running', claimedTurn: turn }),
      task('failed', { status: 'running', claimedTurn: turn }),
      task('blocked', { status: 'running', claimedTurn: turn }),
      task('manual', { status: 'needs_review' }),
      task('terminal', { status: 'running', claimedTurn: turn }),
      ...['reporting', 'off', 'failed', 'blocked', 'manual'].map(id => task(`after-${id}`, { dependsOn: [id] })),
    );
    await s.ledger.transaction(tx => tx.writeReport({
      ...scope, messageId: 'report', kind: 'task_report', taskId: 'reporting', from: 'writer', to: 'root', targetId: 'root',
      senderSessionId: 'session-writer', senderTurn: turn, content: '先汇报当前进度', status: 'queued',
      idempotencyKey: 'report', deliveryMode: 'immediate', deliveryIntent: 'progress', attempt: 1, createdAt: epoch,
    }, { ...scope, reportId: 'report', taskId: 'reporting', fromAgentId: 'writer', toAgentId: 'root',
      summary: '正在核查', hasReworkRequest: false, createdAt: epoch }));
    expect(s.ledger.get('agents', 'reviewer')).toMatchObject({ provider: 'channel', model: 'shared-model', exitGate: 'none' });
    expect(s.ledger.get('agents', 'writer')).toMatchObject({ provider: 'channel', model: 'shared-model', exitGate: 'user' });
    await s.writer.writeNodeResult(scope, model('reviewer'), result('off'));
    await s.writer.writeNodeResult(scope, model('writer'), result('failed', { status: 'failed' }));
    await s.writer.writeNodeResult(scope, model('writer'), result('blocked', { status: 'blocked' }));
    await s.writer.completeManually(scope, user, { taskId: 'manual', attempt: 1, completionNote: '已核对结果', artifactsConfirmed: true });
    await s.writer.writeNodeResult(scope, model('writer'), result('terminal'));
    expect(await s.manager.listApprovals(scope)).toEqual([]);
    expect(s.ledger.get('runs', scope.runId)?.activeGateCount).toBe(0);
    expect(s.ledger.get('tasks', 'reporting')?.status).toBe('running');
    expect(s.ledger.get('tasks', 'manual')?.completionSource).toBe('manual');
    expect(s.ledger.get('tasks', 'terminal')?.status).toBe('completed');
    for (const downstream of s.ledger.list('tasks').filter(row => row.taskId.startsWith('after-'))) {
      expect(downstream.blockedByApprovalIds ?? []).toEqual([]);
    }
    expect(s.ledger.list('mailbox').filter(row => row.kind === 'node_result').map(row => row.taskId))
      .toEqual(expect.arrayContaining(['off', 'failed', 'blocked', 'terminal']));
    expect(s.ledger.list('mailbox').filter(row => row.taskId === 'manual')).toEqual([]);
  });

  it('汇合任务等两个上游都获批，独立分支照常完成，只有用户可决定且驳回要写意见', async () => {
    const s = await setup('autonomous');
    await s.seedTasks(task('a', { status: 'running', claimedTurn: turn }),
      task('b', { assigneeId: 'second', status: 'running', claimedTurn: turn }),
      task('merge', { assigneeId: 'reviewer', dependsOn: ['a', 'b'] }),
      task('independent', { assigneeId: 'reviewer', status: 'running', claimedTurn: turn }));
    await s.writer.writeNodeResult(scope, model('writer'), result('a'));
    const first = await nodeCard(s, 'a');
    s.advance();
    await s.writer.writeNodeResult(scope, model('second'), result('b'));
    const second = await nodeCard(s, 'b');
    expect(await s.manager.listApprovals(scope)).toEqual([first, second]);
    expect(s.ledger.get('tasks', 'merge')).toMatchObject({ status: 'blocked', attempt: 1,
      blockedByApprovalIds: expect.arrayContaining([first.approvalId, second.approvalId]) });
    expect(s.ledger.get('tasks', 'merge')?.blockedByApprovalIds).toHaveLength(2);
    expect(s.ledger.get('runs', scope.runId)).toMatchObject({ status: 'running', activeGateCount: 2 });

    const before = approvalState(s.ledger);
    for (const actor of [model('root'), model('writer'), system]) {
      await expect(s.manager.decide(scope, actor, { approvalId: first.approvalId, decision: 'approve' })).rejects.toThrow();
      await expect(s.manager.decide(scope, actor, { approvalId: second.approvalId, decision: 'reject', comment: '请修改' })).rejects.toThrow();
    }
    await expect(s.manager.decide(scope, user, { approvalId: second.approvalId, decision: 'reject', comment: '  ' })).rejects.toThrow();
    expect(approvalState(s.ledger)).toEqual(before);

    await s.writer.writeNodeResult(scope, model('reviewer'), result('independent'));
    expect(s.ledger.get('tasks', 'independent')?.status).toBe('completed');
    expect(s.ledger.get('runs', scope.runId)).toMatchObject({ status: 'waiting_approval', activeGateCount: 2 });
    const firstDecision = await s.manager.decide(scope, user, { approvalId: first.approvalId, decision: 'approve' });
    expect(firstDecision).toMatchObject({ status: 'approved', decidedBy: user.userId });
    expect(s.ledger.get('tasks', 'merge')).toMatchObject({ status: 'blocked', blockedByApprovalIds: [second.approvalId] });
    expect(s.ledger.get('runs', scope.runId)).toMatchObject({ status: 'waiting_approval', activeGateCount: 1 });
    const secondDecision = await s.manager.decide(scope, user, { approvalId: second.approvalId, decision: 'approve' });
    expect(s.ledger.get('tasks', 'merge')).toMatchObject({ status: 'ready', attempt: 1 });
    expect(s.ledger.get('tasks', 'merge')?.blockedByApprovalIds ?? []).toEqual([]);
    expect(s.ledger.get('runs', scope.runId)).toMatchObject({ status: 'running', activeGateCount: 0 });
    expect(await s.manager.listApprovals(scope)).toEqual([firstDecision, secondDecision]);
    expect(s.ledger.list('mailbox').map(row => row.kind)).toEqual(['node_result', 'node_result', 'node_result']);
  });

  it.each([
    { archive: '完好', tampered: false, status: 'completed', attempt: 1 },
    { archive: '被改写', tampered: true, status: 'ready', attempt: 2 },
  ])('批准时核验此前归档，下游存档$archive时按证据决定是否复用', async ({ tampered, status, attempt }) => {
    const s = await setup('autonomous');
    await s.ledger.update('agents', 'writer', row => ({ ...row, exitGate: 'none' }));
    await s.seedTasks(task('a', { status: 'running', claimedTurn: turn }),
      task('b', { assigneeId: 'reviewer', dependsOn: ['a'] }));
    const downstreamArtifact = { path: 'review.txt', role: 'output' };
    await s.putFile(artifact.path, '上游产物保持相同');
    await s.putFile(downstreamArtifact.path, '此前的下游产物');
    const input = result('a', { artifacts: [artifact] });
    await s.writer.writeNodeResult(scope, model('writer'), input);
    const originalDigest = s.ledger.get('tasks', 'a')?.outputDigest;
    await s.ledger.update('tasks', 'b', row => ({ ...row, status: 'running', claimedTurn: turn }));
    await s.writer.writeNodeResult(scope, model('reviewer'), result('b', { artifacts: [downstreamArtifact] }));
    const previous = s.ledger.get('tasks', 'b');
    if (!previous?.artifactRef) throw new Error('下游缺少归档产物');

    await s.tasks.rework(scope, user, { taskId: 'a', attempt: 1, reason: '上游重新核对' });
    await s.ledger.transaction(tx => {
      tx.update('agents', 'writer', row => ({ ...row, exitGate: 'user' }));
      tx.update('tasks', 'a', row => ({ ...row, status: 'running', claimedTurn: turn }));
    });
    await s.writer.writeNodeResult(scope, model('writer'), { ...input, attempt: 2 });
    const card = await nodeCard(s, 'a');
    expect(card).toMatchObject({ attempt: 2, outputDigest: originalDigest });
    expect(s.ledger.get('tasks', 'b')).toMatchObject({ status: 'invalidated', attempt: 1, lastCompletedArtifactRef: previous.artifactRef });
    if (tampered) await s.putFile(previous.artifactRef, '被改写的历史内容');

    const observe = vi.fn(() => ({ card: s.ledger.get('approvals', card.approvalId), downstream: s.ledger.get('tasks', 'b') }));
    s.ledger.subscribe(() => { observe(); });
    await s.manager.decide(scope, user, { approvalId: card.approvalId, decision: 'approve' });
    expect(observe).toHaveBeenCalledTimes(1);
    expect(observe.mock.results[0]?.value).toMatchObject({ card: { status: 'approved' }, downstream: { status, attempt } });
    if (!tampered) expect(s.ledger.get('tasks', 'b')?.artifactRef).toBe(previous.artifactRef);
  });

  it.each(['a', 'b'])('并行审批先放行 %s，仅解除自己的阻塞，分叉与合流分别核对全部边', async first => {
    const s = await setup('autonomous', 'pipeline');
    const ids = ['a', 'b', 'join', 'side'];
    await s.ledger.transaction(tx => {
      tx.put('pipelines', { pipelineId: 'pipeline', roomId: scope.roomId,
        nodes: ids.map(nodeId => ({ nodeId, role: '执行', inputContract: {}, outputContract: {}, completionCriteria: '完成' })),
        edges: [{ from: 'a', to: 'join' }, { from: 'a', to: 'side' }, { from: 'b', to: 'join' }],
        agentBindings: { a: 'writer', b: 'second', join: 'reviewer', side: 'writer' } });
      tx.put('pipeline_runs', { ...scope, pipelineId: 'pipeline', status: 'running', currentStepId: 'side', params: {}, updatedAt: epoch });
      for (const nodeId of ids) tx.put('pipeline_steps', { runId: scope.runId, stepRunId: `${nodeId}-step`, nodeId,
        attempt: 1, retryCount: 0, reworkCount: 0, lastEventSeq: 0,
        ...(nodeId === 'a' || nodeId === 'b' ? { status: 'running', claimedTurn: turn } : { status: 'pending' }) });
    });
    for (const nodeId of ['a', 'b']) {
      const stepRunId = `${nodeId}-step`;
      await s.putFile(`${artifactDirectory(scope.runId, stepRunId)}/manifest.json`, JSON.stringify({
        runId: scope.runId, stepRunId, nodeId, attempt: 1, status: 'completed', summary: '完成', artifacts: [], data: {}, createdAt: epoch,
      }));
      const receipt = await s.writer.writeNodeResult(scope, model(nodeId === 'a' ? 'writer' : 'second'), result(stepRunId));
      if (nodeId === 'a') {
        expect(receipt).not.toHaveProperty('nextTaskId');
        expect(s.ledger.get('runs', scope.runId)).toMatchObject({ status: 'running', activeGateCount: 1 });
      }
    }
    const cards = s.manager.listApprovals(scope);
    const card = (id: string) => cards.find(row => row.pipelineStepId === `${id}-step`)!;
    expect(card('a').downstreamRefs).toEqual(['join-step', 'side-step']);
    expect(card('b').downstreamRefs).toEqual(['join-step']);
    expect(s.ledger.get('runs', scope.runId)).toMatchObject({ status: 'waiting_approval', activeGateCount: 2 });
    const approve = (id: string) => s.manager.decide(scope, user, { approvalId: card(id).approvalId, decision: 'approve' });
    const other = first === 'a' ? 'b' : 'a';
    await approve(first);
    expect(s.ledger.get('pipeline_steps', 'join-step')).toMatchObject({ status: 'blocked', blockedByApprovalIds: [card(other).approvalId] });
    expect(s.ledger.get('pipeline_steps', 'side-step')?.status).toBe(first === 'a' ? 'ready' : 'blocked');
    expect(s.ledger.get('runs', scope.runId)?.activeGateCount).toBe(1);
    await approve(other);
    for (const id of ['side-step', 'join-step']) expect(s.ledger.get('pipeline_steps', id))
      .toMatchObject({ status: 'ready', blockedByApprovalIds: [] });
    expect(s.ledger.get('runs', scope.runId)).toMatchObject({ status: 'running', activeGateCount: 0 });
  });

  it('流水线用工序运行编号绑定审批，清单校验通过后才阻塞并放行下一工序', async () => {
    const s = await setup('autonomous', 'pipeline');
    await s.ledger.transaction(tx => {
      tx.put('pipelines', { pipelineId: 'pipeline', roomId: scope.roomId,
        nodes: ['produce', 'review'].map(nodeId => ({ nodeId, role: '交接', inputContract: {}, outputContract: {}, completionCriteria: '可核验' })),
        edges: [{ from: 'produce', to: 'review' }], agentBindings: { produce: 'writer', review: 'reviewer' } });
      tx.put('pipeline_runs', { ...scope, pipelineId: 'pipeline', status: 'running', currentStepId: 'produce', params: {}, updatedAt: epoch });
      tx.put('pipeline_steps', { runId: scope.runId, stepRunId: 'produce-step', nodeId: 'produce', status: 'running',
        attempt: 2, retryCount: 0, reworkCount: 0, claimedTurn: turn, lastEventSeq: 9 });
      tx.put('pipeline_steps', { runId: scope.runId, stepRunId: 'review-step', nodeId: 'review', status: 'pending',
        attempt: 1, retryCount: 0, reworkCount: 0, lastEventSeq: 0 });
    });
    const path = `${artifactDirectory(scope.runId, 'produce-step')}/manifest.json`;
    const input = result('produce-step', { attempt: 2, artifacts: [artifact] });
    await s.putFile(artifact.path, '工序产物');
    await expect(s.writer.writeNodeResult(scope, model('writer'), input)).rejects.toMatchObject({ code: 'node/artifact-missing' });
    expect(await s.manager.listApprovals(scope)).toEqual([]);
    await s.putFile(path, JSON.stringify({ runId: scope.runId, stepRunId: 'produce-step', nodeId: 'produce', attempt: 2,
      status: 'completed', summary: input.summary, artifacts: [artifact], data: {}, createdAt: epoch }));
    await s.writer.writeNodeResult(scope, model('writer'), input);
    const [card] = await s.manager.listApprovals(scope);
    if (!card) throw new Error('流水线缺少交接审批');
    expect(card).toMatchObject({ gateType: 'node_exit', subjectType: 'agent', subjectId: 'writer',
      pipelineStepId: 'produce-step', attempt: 2, downstreamRefs: ['review-step'], status: 'pending',
      outputDigest: s.ledger.get('pipeline_steps', 'produce-step')?.outputDigest });
    expect(card.taskId).toBeUndefined();
    expect(s.ledger.get('pipeline_steps', 'review-step')).toMatchObject({ status: 'blocked', blockedByApprovalIds: [card.approvalId] });
    expect(s.ledger.get('pipeline_runs', scope.runId)?.status).toBe('waiting_approval');

    await s.manager.decide(scope, user, { approvalId: card.approvalId, decision: 'approve' });
    expect(s.ledger.get('pipeline_steps', 'review-step')).toMatchObject({ status: 'ready', attempt: 1 });
    expect(s.ledger.get('pipeline_runs', scope.runId)).toMatchObject({ status: 'running', currentStepId: 'review' });
    expect(s.ledger.get('runs', scope.runId)?.activeGateCount).toBe(0);
  });

  it('执行返工使原未决卡失效，旧决定无法放行下游', async () => {
    const s = await setup('autonomous');
    await s.seedTasks(task('upstream', { status: 'running', claimedTurn: turn }),
      task('downstream', { assigneeId: 'reviewer', dependsOn: ['upstream'] }));
    await s.writer.writeNodeResult(scope, model('writer'), result('upstream'));
    const card = await nodeCard(s, 'upstream');
    await s.tasks.rework(scope, user, { taskId: 'upstream', attempt: 1, reason: '另开一次执行补充资料' });
    const history = await s.manager.listApprovals(scope);
    expect(history).toMatchObject([{ approvalId: card.approvalId, status: 'superseded', attempt: 1 }]);
    expect(s.ledger.get('tasks', 'upstream')).toMatchObject({ status: 'ready', attempt: 2 });
    expect(s.ledger.get('runs', scope.runId)?.activeGateCount).toBe(0);
    const before = approvalState(s.ledger);
    await expect(s.manager.decide(scope, user, { approvalId: card.approvalId, decision: 'approve' }))
      .rejects.toMatchObject({ code: 'approval/conflict' });
    expect(approvalState(s.ledger)).toEqual(before);
  });

  it('交付摘要已变化时拒绝旧审批并退出待审，旧卡不能放行下游', async () => {
    const s = await setup('autonomous');
    await s.seedTasks(task('upstream', { status: 'running', claimedTurn: turn }),
      task('downstream', { assigneeId: 'reviewer', dependsOn: ['upstream'] }));
    await s.writer.writeNodeResult(scope, model('writer'), result('upstream'));
    const card = await nodeCard(s, 'upstream');
    await s.ledger.update('tasks', 'upstream', row => ({ ...row, outputDigest: 'f'.repeat(64) }));
    await expect(s.manager.decide(scope, user, { approvalId: card.approvalId, decision: 'approve' }))
      .rejects.toMatchObject({ code: 'approval/conflict' });
    await s.manager.supersedeStale(scope, system);
    await s.writer.reconcileRework(scope, 'upstream');
    expect(s.manager.listApprovals(scope)).toMatchObject([{ approvalId: card.approvalId, status: 'superseded' }]);
    expect(s.ledger.get('runs', scope.runId)?.activeGateCount).toBe(0);
    expect(s.ledger.get('tasks', 'downstream')).toMatchObject({ status: 'blocked', blockedByApprovalIds: [] });
  });

  it('终止先于并发批准时一次取消两类待审及阻塞任务，已失效的下游证据可在重启后查询', async () => {
    const s = await setup();
    const { planId, approvalId } = await submit(s);
    await s.seedTasks(task('upstream', { status: 'running', claimedTurn: turn }),
      task('downstream', { assigneeId: 'reviewer', dependsOn: ['upstream'] }),
      task('invalidated', { assigneeId: 'reviewer', dependsOn: ['upstream'], status: 'invalidated',
        lastCompletedAttempt: 1, lastCompletedArtifactRef: 'prior.txt' }));
    s.advance();
    await s.writer.writeNodeResult(scope, model('writer'), result('upstream'));
    const node = await nodeCard(s, 'upstream');
    expect((await s.manager.listApprovals(scope)).map(row => row.approvalId)).toEqual([approvalId, node.approvalId]);
    const observe = vi.fn(() => approvalState(s.ledger));
    s.ledger.subscribe(() => { observe(); });
    const race = await Promise.allSettled([
      s.manager.cancelForTermination(scope, user),
      s.manager.decide(scope, user, { approvalId, decision: 'approve' }),
    ]);
    expect(race).toMatchObject([{ status: 'fulfilled' }, { status: 'rejected', reason: { code: 'approval/conflict' } }]);
    expect(observe).toHaveBeenCalledTimes(1);
    expect(s.ledger.get('plans', planId)).toMatchObject({ status: 'cancelled' });
    expect(s.ledger.get('runs', scope.runId)).toMatchObject({ status: 'cancelled', activeGateCount: 0 });
    expect(s.ledger.get('runs', scope.runId)?.pendingPlanId).toBeUndefined();
    expect(s.ledger.get('tasks', 'downstream')?.status).toBe('cancelled');
    expect(s.ledger.get('tasks', 'invalidated')).toMatchObject({ status: 'invalidated', attempt: 1, lastCompletedArtifactRef: 'prior.txt' });
    expect(s.ledger.list('tasks').filter(row => row.planId === planId)).toEqual([]);
    expect(s.ledger.list('mailbox').map(row => row.kind)).toEqual(['node_result']);
    const cancelled = await s.manager.listApprovals(scope);
    expect(cancelled).toMatchObject([{ approvalId, status: 'cancelled' }, { approvalId: node.approvalId, status: 'cancelled' }]);

    await s.ledger.close();
    const reopened = await s.open();
    await reopened.ledger.recover();
    expect(await reopened.manager.listApprovals(scope)).toEqual(cancelled);
    expect(reopened.ledger.get('runs', scope.runId)?.status).toBe('cancelled');
    expect(reopened.ledger.get('tasks', 'invalidated')?.lastCompletedArtifactRef).toBe('prior.txt');
  });
});
