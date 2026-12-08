import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain';
import { JsonStorageBackend } from '@deepseek-ai/dsh-storage-json';
import { expect, it, vi } from 'vitest';
import { RoomOperations } from '../../src/application';
import { RoomMessageBus } from '../../src/bus';
import { ApprovalManager, TaskManager, checkRoomPermission } from '../../src/domain';
import type { CreateTaskInput, TaskActor } from '../../src/domain';
import { RunLedger } from '../../src/storage';
import type { AgentRecord } from '../../src/types';

const scope = { roomId: 'room', runId: 'run' };
const model = (agentId: string): TaskActor => ({ source: 'model', agentId, senderTurn: 'turn' });
const user = { source: 'user', userId: 'user' } as const;
const system = { source: 'system', actorId: 'coordinator' } as const;
const draft: CreateTaskInput = { title: '复核', objective: '核对报告', execution: 'existing-member',
  acceptance: [], writeScope: [], dependsOn: [], priority: 'normal' };

function member(agentId: string, parentAgentId?: string, overrides: Partial<AgentRecord> = {}): AgentRecord {
  return { agentId, roomId: scope.roomId, sessionId: `${agentId}-session`, name: agentId, role: '成员', lifecycle: 'resident',
    inRoster: true, status: 'active', promptProfile: { rolePrompt: '角色' }, provider: 'provider', model: 'model',
    exitGate: 'none', tools: {}, skills: [], ...(parentAgentId === undefined ? {} : { parentAgentId }), ...overrides,
  };
}

async function withManager(test: (manager: TaskManager, ledger: RunLedger, operations: RoomOperations) => Promise<void>) {
  const workspace = await mkdtemp(join(tmpdir(), 'room-r02-'));
  const backend = new JsonStorageBackend(workspace);
  try {
    const context = { emit: vi.fn(), logger: { warn: vi.fn() }, storage: { backend: { get: () => backend } } };
    const ledger = await RunLedger.open(new DomainFacility(context as unknown as ConstructorParameters<typeof DomainFacility>[0], { backend: 'json' }));
    try {
      const bus = new RoomMessageBus({ ledger, runtime: { forDelivery: vi.fn(async () => { throw new Error('验收不允许实际投递'); }) },
        authorize: () => true, readSenderTurn: () => undefined, canReadReport: () => false,
        dispatchCommitted: () => false, buildContext: message => message.content,
        systemBinding: (request, reader) => request.taskId ? reader.get('tasks', request.taskId)?.assigneeId : undefined,
      });
      try {
        await ledger.transaction(tx => {
          tx.put('rooms', { roomId: scope.roomId, mode: 'supervisor', title: '协作', status: 'active', lastEventSeq: 0,
            configSnapshot: { configVersion: 1, workingDirectory: workspace }, budget: { limit: 1000, policy: 'alert' }, createdAt: 1, updatedAt: 1 });
          tx.put('runs', { ...scope, mode: 'supervisor', status: 'running', configVersion: 1, planVersion: 0, activeGateCount: 0, updatedAt: 1 });
          for (const agent of [member('root'), member('writer', 'root'), member('reviewer', 'root'), member('helper', 'writer'),
            member('archived', 'root', { status: 'archived' }), member('temporary', 'root', { lifecycle: 'temporary', inRoster: false }),
            member('outsider', undefined, { roomId: 'other-room' })]) tx.put('agents', agent);
        });
        await test(new TaskManager({ ledger, appendAssignment: bus.append.bind(bus),
          systemBinding: (_reader, task) => task.assigneeId }), ledger,
        new RoomOperations({ ledger, model: { messages: { ledger, bus } } }));
      } finally { await bus.close(); }
    } finally { await ledger.close(); }
  } finally {
    await backend.close();
    await rm(workspace, { recursive: true, force: true });
  }
}

it('R-02 主控只派直属，专员只在自己接下的任务下向直属建子任务', () => withManager(async (manager, ledger) => {
  const parent = await manager.createTask(scope, model('root'), { ...draft, assigneeId: 'writer' });
  for (const assigneeId of ['helper', 'root']) {
    await expect(manager.createTask(scope, model('root'), { ...draft, assigneeId })).rejects.toMatchObject({ code: 'room/forbidden-target' });
  }
  await expect(manager.createTask(scope, model('writer'), { ...draft, assigneeId: 'helper' })).rejects.toMatchObject({ code: 'room/forbidden-target' });
  await expect(manager.createTask(scope, model('writer'), { ...draft, parentTaskId: parent.taskId, assigneeId: 'reviewer' }))
    .rejects.toMatchObject({ code: 'room/forbidden-target' });
  const child = await manager.createTask(scope, model('writer'), { ...draft, parentTaskId: parent.taskId, assigneeId: 'helper' });
  const update = { taskId: child.taskId, taskVersion: 1, acceptance: ['附证据'] };
  await expect(manager.updateTask(scope, model('reviewer'), update)).rejects.toMatchObject({ code: 'room/forbidden-target' });
  await expect(manager.updateTask(scope, model('writer'), { ...update, taskId: parent.taskId })).rejects.toMatchObject({ code: 'room/forbidden-target' });
  expect(await manager.updateTask(scope, model('writer'), update)).toMatchObject({ taskVersion: 2 });
  expect(await manager.updateTask(scope, model('root'), { ...update, taskVersion: 2 })).toMatchObject({ taskVersion: 3 });
  expect(ledger.list('mailbox').find(message => message.taskId === child.taskId && message.taskVersion === 3))
    .toMatchObject({ targetId: 'helper', senderTurn: 'turn', from: 'root', payload: { isUpdate: true } });
  expect(ledger.list('tasks')).toHaveLength(2);
}));

it('R-02 用户可选跨层级常驻，模型修改待分配任务时仍不可跨支路指派', () => withManager(async (manager, ledger) => {
  const pending = await manager.createTask(scope, model('root'), draft);
  await expect(manager.updateTask(scope, model('root'), { taskId: pending.taskId, taskVersion: 1, assigneeId: 'helper' }))
    .rejects.toMatchObject({ code: 'room/forbidden-target' });
  expect(await manager.updateTask(scope, user, { taskId: pending.taskId, taskVersion: 1, assigneeId: 'helper' }))
    .toMatchObject({ status: 'assigned', taskVersion: 2 });
  expect(await manager.createTask(scope, user, { ...draft, assigneeId: 'root' })).toMatchObject({ status: 'assigned' });
  for (const assigneeId of ['temporary', 'archived', 'outsider']) {
    await expect(manager.createTask(scope, user, { ...draft, assigneeId })).rejects.toMatchObject({ code: 'room/unknown-target' });
  }
  await expect(manager.createTask(scope, model('outsider'), draft)).rejects.toMatchObject({ code: 'room/forbidden-target' });
  expect(() => manager.listTasks(scope, model('outsider'))).toThrowError(expect.objectContaining({ code: 'room/forbidden-target' }));
  expect(ledger.list('mailbox').map(message => message.targetId).sort()).toEqual(['helper', 'root']);
}));

it('R-02 系统只能派给持久化授权的人选，待分配任务不会被系统自行挑人', () => withManager(async (manager, ledger) => {
  const created = await manager.createTask(scope, user, draft);
  const assignment = { taskId: created.taskId, taskVersion: 1, assigneeId: 'writer' };
  await expect(manager.createTask(scope, system, { ...draft, assigneeId: 'writer' })).rejects.toMatchObject({ code: 'room/forbidden-target' });
  await expect(manager.updateTask(scope, system, assignment)).rejects.toMatchObject({ code: 'room/forbidden-target' });
  await ledger.update('tasks', created.taskId, task => ({ ...task, assigneeId: 'writer' }));
  await expect(manager.updateTask(scope, system, { ...assignment, assigneeId: 'reviewer' })).rejects.toMatchObject({ code: 'room/forbidden-target' });
  expect(await manager.updateTask(scope, system, assignment)).toMatchObject({ status: 'assigned', taskVersion: 2 });
  expect(ledger.list('mailbox')).toMatchObject([{ from: 'coordinator', targetId: 'writer', taskVersion: 2 }]);
}));

it('R-02 计划中每层任务都只能指派给提交者直属的常驻成员', () => withManager(async (tasks, ledger) => {
  await ledger.update('rooms', scope.roomId, room => ({
    ...room, configSnapshot: { ...room.configSnapshot, executionMode: 'approval-required' },
  }));
  const approvals = new ApprovalManager({ ledger, tasks });
  const parent = { ...draft, localId: 'delivery', parentLocalId: null, assigneeId: 'writer' };
  const child = { ...draft, localId: 'review', parentLocalId: parent.localId, assigneeId: 'reviewer' };
  for (const assigneeId of ['helper', 'root', 'archived', 'temporary', 'outsider']) {
    await expect(approvals.submitPlan(scope, model('root'), {
      summary: '交付与复核', tasks: [parent, { ...child, assigneeId }],
    })).rejects.toMatchObject({ code: 'plan/invalid-tree' });
  }
  expect(ledger.get('runs', scope.runId)).toMatchObject({ planVersion: 0, activeGateCount: 0 });
  expect(ledger.list('plans')).toEqual([]);
  expect(approvals.listApprovals(scope)).toEqual([]);
  expect(ledger.list('tasks')).toEqual([]);
  expect(ledger.list('mailbox')).toEqual([]);

  const plan = await approvals.submitPlan(scope, model('root'), { summary: '交付与复核', tasks: [parent, child] });
  const [approval] = approvals.listApprovals(scope);
  if (!approval) throw new Error('计划缺少审批');
  expect(approval).toMatchObject({ gateType: 'plan_approval', subjectId: plan.planId, status: 'pending' });
  await approvals.decide(scope, user, { approvalId: approval.approvalId, decision: 'approve' });

  const materialized = ledger.list('tasks');
  expect(materialized).toHaveLength(2);
  const parentTask = materialized.find(task => task.planLocalId === parent.localId);
  if (!parentTask) throw new Error('计划缺少已物化的父任务');
  expect(parentTask).toMatchObject({ planId: plan.planId, assigneeId: 'writer' });
  expect(materialized.find(task => task.planLocalId === child.localId)).toMatchObject({
    planId: plan.planId, parentTaskId: parentTask.taskId, assigneeId: 'reviewer',
  });
}));

it('R-02 只有活跃的常驻主控模型可以提交计划', () => withManager(async (tasks, ledger) => {
  await ledger.update('rooms', scope.roomId, room => ({
    ...room, configSnapshot: { ...room.configSnapshot, executionMode: 'approval-required' },
  }));
  const approvals = new ApprovalManager({ ledger, tasks });
  const input = { summary: '复核计划', tasks: [{ ...draft, localId: 'review', assigneeId: 'writer' }] };
  for (const actor of [user, system]) {
    await expect(approvals.submitPlan(scope, actor, input)).rejects.toThrow();
  }
  await expect(approvals.submitPlan(scope, model('writer'), {
    ...input, tasks: [{ ...draft, localId: 'review', assigneeId: 'helper' }],
  })).rejects.toThrow();
  await ledger.update('agents', 'root', agent => ({ ...agent, status: 'creating' }));
  await expect(approvals.submitPlan(scope, model('root'), input)).rejects.toThrow();
  await ledger.update('agents', 'root', agent => ({ ...agent, status: 'active', lifecycle: 'temporary', inRoster: false }));
  await expect(approvals.submitPlan(scope, model('root'), input)).rejects.toThrow();
  expect(ledger.get('runs', scope.runId)).toMatchObject({ planVersion: 0, activeGateCount: 0 });
  expect(ledger.list('plans')).toEqual([]);
  expect(approvals.listApprovals(scope)).toEqual([]);
}));

it('R-02 模型派发消息必须指向自己的直属成员及本次任务合同绑定', () => withManager(async (manager, ledger, operations) => {
  const parent = await manager.createTask(scope, model('root'), { ...draft, assigneeId: 'writer' });
  const child = await manager.createTask(scope, model('writer'), { ...draft, parentTaskId: parent.taskId, assigneeId: 'helper' });
  const call = { agentId: 'writer', sessionId: 'writer-session', turn: 'turn', callId: 'direct-assignment' };
  const message = { kind: 'task_assign', to: 'helper', content: '按合同执行', taskId: child.taskId, taskVersion: 1 } as const;
  const size = ledger.list('mailbox').length;
  await expect(operations.sendModelMessage(call, { ...message, to: 'reviewer' })).rejects.toMatchObject({ code: 'room/forbidden-target' });
  await expect(operations.sendModelMessage(call, { ...message, taskId: parent.taskId })).rejects.toMatchObject({ code: 'room/forbidden-target' });
  await expect(operations.sendModelMessage(call, { ...message, taskVersion: 2 })).rejects.toMatchObject({ code: 'task/version-conflict' });
  expect(ledger.list('mailbox')).toHaveLength(size);
  const response = await operations.sendModelMessage(call, message);
  expect(response).toMatchObject({ conclude: false, receipt: { accepted: true, delivery: 'queued' } });
  expect(ledger.get('mailbox', response.receipt.messageId)).toMatchObject({ targetId: 'helper', taskId: child.taskId, taskVersion: 1, senderTurn: 'turn' });
  expect(ledger.list('mailbox')).toHaveLength(size + 1);
}));

it('R-02 流水线系统只认工序绑定，节点不能横派，圆桌和辩论不派任务', () => {
  const root = member('root');
  const writer = member('writer', 'root');
  const reviewer = member('reviewer', 'root');
  const common = { roomId: scope.roomId, rootAgentId: root.agentId, kind: 'task_assign', actor: system } as const;
  expect(checkRoomPermission({ ...common, mode: 'pipeline', target: writer, bindingAgentId: writer.agentId })).toEqual({ allowed: true });
  expect(checkRoomPermission({ ...common, mode: 'pipeline', target: reviewer, bindingAgentId: writer.agentId }))
    .toEqual({ allowed: false, code: 'room/forbidden-target' });
  expect(checkRoomPermission({ ...common, mode: 'pipeline', target: reviewer, actor: { source: 'model', agent: writer } }))
    .toEqual({ allowed: false, code: 'room/forbidden-target' });
  for (const mode of ['roundtable', 'debate'] as const) {
    expect(checkRoomPermission({ ...common, mode, actor: { source: 'model', agent: root }, target: writer }))
      .toEqual({ allowed: false, code: 'room/invalid-kind' });
  }
});
