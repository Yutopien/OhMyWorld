import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain';
import { JsonStorageBackend } from '@deepseek-ai/dsh-storage-json';
import { afterEach, expect, it, vi } from 'vitest';
import { RoomMessageBus } from '../../src/bus';
import { ApprovalManager, TaskManager } from '../../src/domain';
import { RunLedger } from '../../src/storage';
import type { RoomConfigSnapshot } from '../../src/types';

const scope = { roomId: 'room', runId: 'run' };
const root = { source: 'model', agentId: 'root', senderTurn: 'plan-turn' } as const;
const user = { source: 'user', userId: 'user' } as const;
const draft = {
  localId: 'deliverable', title: '交付报告', objective: '编写报告', acceptance: ['附上证据'],
  assigneeId: 'writer', execution: 'existing-member', writeScope: ['report.txt'], dependsOn: [], priority: 'normal',
} as const;
const plan = { summary: '报告草案', tasks: [draft] };
const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function setup(executionMode: NonNullable<RoomConfigSnapshot['executionMode']> = 'approval-required', planVersion = 0) {
  const workspace = await mkdtemp(join(tmpdir(), 'room-r09-'));
  cleanups.push(() => rm(workspace, { recursive: true, force: true }));
  const backend = new JsonStorageBackend(join(workspace, 'ledger'));
  cleanups.push(() => backend.close());
  const context = { emit: vi.fn(), logger: { warn: vi.fn() }, storage: { backend: { get: () => backend } } };
  const facility = new DomainFacility(context as unknown as ConstructorParameters<typeof DomainFacility>[0], { backend: 'json' });
  const ledger = await RunLedger.open(facility);
  cleanups.push(() => ledger.close());
  const bus = new RoomMessageBus({
    ledger, runtime: { forDelivery: vi.fn(async () => { throw new Error('验收不允许实际投递'); }) },
    authorize: () => true, readSenderTurn: () => undefined, canReadReport: () => false,
    dispatchCommitted: () => false, buildContext: message => message.content,
    systemBinding: (request, reader) => request.taskId ? reader.get('tasks', request.taskId)?.assigneeId : undefined,
  });
  cleanups.push(() => bus.close());
  const now = () => 1_800_000_000_000;
  let id = 0;
  const newId = () => `r09-${++id}`;
  const tasks = new TaskManager({ ledger, appendAssignment: bus.append.bind(bus), now, newId });
  const approvals = new ApprovalManager({ ledger, tasks, now, newId });
  await ledger.transaction(tx => {
    tx.put('rooms', {
      roomId: scope.roomId, mode: 'supervisor', title: '计划审批', status: 'active', lastEventSeq: 0,
      configSnapshot: { configVersion: 1, executionMode, workingDirectory: workspace },
      budget: { limit: 1000, policy: 'alert' }, createdAt: now(), updatedAt: now(),
    });
    tx.put('runs', { ...scope, mode: 'supervisor', status: 'running', configVersion: 1, planVersion, activeGateCount: 0, updatedAt: now() });
    for (const agentId of ['root', 'writer']) {
      tx.put('agents', {
        agentId, roomId: scope.roomId, sessionId: `${agentId}-session`, name: agentId, role: '成员', lifecycle: 'resident',
        inRoster: true, status: 'active', promptProfile: {}, provider: 'provider', model: 'model', exitGate: 'none', tools: {}, skills: [],
        ...(agentId === 'writer' ? { parentAgentId: 'root' } : {}),
      });
    }
  });
  const run = () => ledger.get('runs', scope.runId);
  const planApproval = (planId: string) => {
    const found = approvals.listApprovals(scope).find(approval => approval.gateType === 'plan_approval' && approval.subjectId === planId);
    if (!found) throw new Error('计划缺少审批');
    return found;
  };
  return { ledger, tasks, approvals, run, planApproval };
}

it('R-09 并发提交相同草案只发一个服务端版本，待审时只公开草案和审批', async () => {
  const { ledger, tasks, approvals, run, planApproval } = await setup('approval-required', 7);
  const temporary = {
    localId: 'verify', parentLocalId: draft.localId, title: '复核报告', objective: '核对报告', acceptance: [],
    execution: 'temporary-agent', temporaryRolePrompt: '核验证据来源', dependsOn: [draft.localId], writeScope: [], priority: 'normal',
  };
  const initialAgents = ledger.list('agents');
  const [first, second] = await Promise.all([
    approvals.submitPlan(scope, root, { ...plan, tasks: [draft, temporary] }),
    approvals.submitPlan(scope, root, { tasks: [{ ...draft, parentLocalId: null }, temporary], summary: plan.summary }),
  ]);
  const { planId } = first;
  expect([first, second]).toEqual(expect.arrayContaining([
    { accepted: true, planId, planVersion: 8, status: 'submitted' },
    { accepted: true, replay: true, planId, planVersion: 8 },
  ]));
  expect(ledger.list('plans')).toMatchObject([{
    planId, planVersion: 8, status: 'submitted', materializeStatus: 'pending', digest: expect.stringMatching(/^[a-f0-9]{64}$/),
    content: { tasks: [{ localId: draft.localId, assigneeId: 'writer' }, { localId: temporary.localId, execution: 'temporary-agent' }] },
  }]);
  expect(approvals.listApprovals(scope)).toEqual([planApproval(planId)]);
  expect(planApproval(planId)).toMatchObject({ status: 'pending', outputDigest: ledger.get('plans', planId)?.digest });
  expect(run()).toMatchObject({ planVersion: 8, pendingPlanId: planId, status: 'waiting_approval', activeGateCount: 1 });
  expect(run()?.currentPlanId).toBeUndefined();
  expect(ledger.list('tasks')).toEqual([]);
  expect(tasks.listTasks(scope, user)).toEqual([]);
  expect(ledger.list('mailbox')).toEqual([]);
  expect(ledger.list('agents')).toEqual(initialAgents);
});

it('R-09 并发提交不同草案只接受一份，落选内容不改变待批指针或版本', async () => {
  const { ledger, approvals, run, planApproval } = await setup();
  const alternatives = [plan, { ...plan, tasks: [{ ...draft, objective: '复写报告' }] }];
  const outcomes = await Promise.allSettled(alternatives.map(async input => ({ input, receipt: await approvals.submitPlan(scope, root, input) })));
  const winner = outcomes.find(result => result.status === 'fulfilled');
  const loser = outcomes.find(result => result.status === 'rejected');
  if (!winner || !loser) throw new Error('两个并发草案应一成一败');
  const { input, receipt } = winner.value;
  const { planId } = receipt;
  expect(receipt).toEqual({ accepted: true, planId, planVersion: 1, status: 'submitted' });
  expect(loser.reason).toMatchObject({ code: 'plan/version-conflict' });
  expect(ledger.list('plans')).toMatchObject([{ planId, planVersion: 1, content: { tasks: input.tasks } }]);
  expect(approvals.listApprovals(scope)).toEqual([planApproval(planId)]);
  expect(run()).toMatchObject({ pendingPlanId: planId, planVersion: 1, activeGateCount: 1 });
});

it('R-09 运行中的新计划被驳回后可原样重交，旧决策保留意见且不影响新待批指针或执行次数', async () => {
  const { ledger, approvals, run, planApproval } = await setup();
  const first = await approvals.submitPlan(scope, root, plan);
  await approvals.decide(scope, user, { approvalId: planApproval(first.planId).approvalId, decision: 'approve' });
  const [original] = ledger.list('tasks');
  if (!original) throw new Error('已批准计划缺少任务');
  await ledger.update('tasks', original.taskId, task => ({ ...task, status: 'running', attempt: 3, claimedTurn: 'existing-turn' }));
  const previousTasks = ledger.list('tasks');
  const previousMessages = ledger.list('mailbox');
  const revised = { summary: '追加复核', tasks: [{ ...draft, objective: '补充复核报告' }] };
  const rejected = await approvals.submitPlan(scope, root, revised);
  expect(rejected).toMatchObject({ planVersion: 2 });
  expect(run()).toMatchObject({ planVersion: 2, pendingPlanId: rejected.planId, currentPlanId: first.planId, status: 'running' });
  const approvalId = planApproval(rejected.planId).approvalId;
  const rejection = { approvalId, decision: 'reject', comment: '请列出复核依据' } as const;
  const decision = await approvals.decide(scope, user, rejection);
  expect(decision).toMatchObject({ approvalId, status: 'rejected', comment: rejection.comment, decidedBy: user.userId });
  expect(ledger.get('plans', rejected.planId)?.status).toBe('rejected');
  expect(run()?.pendingPlanId).toBeUndefined();
  expect(run()).toMatchObject({ planVersion: 2, currentPlanId: first.planId, activeGateCount: 0 });
  expect(ledger.list('tasks')).toEqual(previousTasks);
  expect(ledger.list('mailbox')).toEqual(previousMessages);

  const resubmitted = await approvals.submitPlan(scope, root, revised);
  expect(resubmitted).toMatchObject({ planVersion: 3, status: 'submitted' });
  expect(resubmitted.planId).not.toBe(rejected.planId);
  const fresh = planApproval(resubmitted.planId);
  expect(fresh.approvalId).not.toBe(approvalId);
  expect(fresh.outputDigest).toBe(decision.outputDigest);
  await expect(approvals.decide(scope, user, { approvalId, decision: 'approve' })).rejects.toMatchObject({ code: 'approval/conflict' });
  await expect(approvals.decide(scope, user, rejection)).resolves.toEqual(decision);
  expect(planApproval(rejected.planId)).toEqual(decision);
  expect(planApproval(resubmitted.planId)).toEqual(fresh);
  expect(run()).toMatchObject({ planVersion: 3, currentPlanId: first.planId, pendingPlanId: resubmitted.planId, activeGateCount: 1 });
  expect(ledger.list('tasks')).toEqual(previousTasks);
  expect(ledger.list('mailbox')).toEqual(previousMessages);

  await approvals.decide(scope, user, { approvalId: fresh.approvalId, decision: 'approve' });
  expect(run()).toMatchObject({ planVersion: 3, currentPlanId: resubmitted.planId, activeGateCount: 0 });
  expect(run()?.pendingPlanId).toBeUndefined();
  expect(ledger.get('tasks', original.taskId)).toEqual(previousTasks[0]);
  expect(ledger.get('plans', resubmitted.planId)).toMatchObject({ status: 'approved', materializeStatus: 'completed' });
});

it('R-09 自主执行模式拒绝提交计划且不消耗版本', async () => {
  const { ledger, approvals, run } = await setup('autonomous');
  const before = run();
  await expect(approvals.submitPlan(scope, root, plan)).rejects.toMatchObject({ code: 'plan/not-approval-mode' });
  expect(run()).toEqual(before);
  expect(ledger.list('plans')).toEqual([]);
  expect(approvals.listApprovals(scope)).toEqual([]);
});

it('R-09 客户端带版本或提供非法任务树时不写入草案、审批及待批指针', async () => {
  const { ledger, approvals, run } = await setup();
  const before = run();
  await expect(approvals.submitPlan(scope, root, { ...plan, planVersion: 1 }))
    .rejects.toMatchObject({ code: 'plan/version-conflict' });
  const { assigneeId: _assigneeId, ...unassigned } = draft;
  const invalidTrees = [
    [],
    [draft, { ...draft, title: '重复任务编号' }],
    [{ ...draft, parentLocalId: 'other-plan-task' }],
    [{ ...draft, dependsOn: ['other-plan-task'] }],
    [{ ...draft, parentLocalId: 'review' }, { ...draft, localId: 'review', parentLocalId: draft.localId }],
    [{ ...draft, dependsOn: ['review'] }, { ...draft, localId: 'review', dependsOn: [draft.localId] }],
    [{ ...draft, writeScope: ['../outside.txt'] }],
    [unassigned],
    [{ ...unassigned, execution: 'temporary-agent' }],
  ];
  for (const tasks of invalidTrees) {
    await expect(approvals.submitPlan(scope, root, { ...plan, tasks })).rejects.toMatchObject({ code: 'plan/invalid-tree' });
  }
  expect(run()).toEqual(before);
  expect(ledger.list('plans')).toEqual([]);
  expect(approvals.listApprovals(scope)).toEqual([]);
  expect(ledger.list('tasks')).toEqual([]);
  expect(ledger.list('mailbox')).toEqual([]);
});
