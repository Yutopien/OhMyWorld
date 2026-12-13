import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain';
import { JsonStorageBackend } from '@deepseek-ai/dsh-storage-json';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RoomMessageBus } from '../../src/bus';
import { artifactDirectory, CompletionWriter, TaskManager } from '../../src/domain';
import type { CompletionWriterDependencies, CreateTaskInput, TaskActor, TaskManagerDependencies, UpdateTaskInput } from '../../src/domain';
import { ExecutionGraph } from '../../src/domain/TaskManager';
import type { NativeAgent } from '../../src/runtime';
import { RunLedger } from '../../src/storage';
import type { AgentRecord, MailboxRecord, PlanRecord, RoomRecord, RunRecord, TaskRecord } from '../../src/types';

const scope = { roomId: 'room', runId: 'run' };
const now = 1_800_000_000_000;
const user = { source: 'user', userId: 'user' } as const;
const model = (agentId = 'root', senderTurn = 'turn-1'): TaskActor => ({ source: 'model', agentId, senderTurn });
const cleanup: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
});

function member(agentId: string, parentAgentId?: string): AgentRecord {
  return { agentId, roomId: scope.roomId, sessionId: `${agentId}-session`, name: agentId, role: '交付', lifecycle: 'resident',
    inRoster: true, status: 'active', promptProfile: { rolePrompt: '完成任务' }, provider: 'channel', model: 'model',
    exitGate: 'none', tools: {}, skills: [], ...(parentAgentId === undefined ? {} : { parentAgentId }),
  };
}

type DraftFixture = { [Key in keyof CreateTaskInput]: Exclude<CreateTaskInput[Key], undefined> };

function draft(overrides: Partial<DraftFixture> = {}): DraftFixture {
  return { title: '写验收单', objective: '记录验收步骤', execution: 'existing-member', acceptance: ['可复核'],
    writeScope: ['deliverables/check.md'], dependsOn: [], priority: 'normal', ...overrides };
}

function taskRow(taskId: string, overrides: Partial<TaskRecord> = {}): TaskRecord {
  return { ...scope, taskId, status: 'pending', taskVersion: 1, attempt: 1, retryCount: 0, reworkCount: 0,
    title: '存量任务', objective: '准备资料', acceptance: [], writeScope: [], dependsOn: [], priority: 'normal',
    createdBy: 'root', createdAt: now, updatedAt: now, ...overrides };
}

async function setup(executionMode: 'approval-required' | 'autonomous' = 'autonomous') {
  const workspace = await mkdtemp(join(tmpdir(), 'room-task-'));
  cleanup.push(() => rm(workspace, { recursive: true, force: true }));
  let writesUntilFailure: number | undefined;
  const openLedger = async () => {
    const backend = new JsonStorageBackend(join(workspace, 'ledger'));
    cleanup.push(() => backend.close());
    const open: JsonStorageBackend['kv']['open'] = async descriptor => {
      const store = await backend.kv.open(descriptor);
      const putRecord = store.putRecord.bind(store);
      store.putRecord = async (table, key, record) => {
        if (writesUntilFailure !== undefined && --writesUntilFailure === 0) throw new Error('模拟第二条记录落盘中断');
        await putRecord(table, key, record);
      };
      return store;
    };
    const context = { emit: vi.fn(), logger: { warn: vi.fn() }, storage: { backend: { get: () => ({ kv: { open } }) } } };
    const ledger = await RunLedger.open(new DomainFacility(context as unknown as ConstructorParameters<typeof DomainFacility>[0], { backend: 'json' }));
    cleanup.push(() => ledger.close());
    return ledger;
  };
  const ledger = await openLedger();
  const room: RoomRecord = { roomId: scope.roomId, mode: 'supervisor', title: '房间', status: 'active', lastEventSeq: 0,
    configSnapshot: { configVersion: 1, workingDirectory: workspace, executionMode }, budget: { limit: 1000, policy: 'alert' },
    createdAt: now, updatedAt: now,
  };
  const run: RunRecord = { ...scope, mode: 'supervisor', status: 'running', configVersion: 1, planVersion: 0,
    activeGateCount: 0, updatedAt: now,
  };
  await ledger.transaction(tx => {
    tx.put('rooms', room);
    tx.put('runs', run);
    for (const agent of [member('root'), member('writer', 'root'), member('reviewer', 'root'), member('helper', 'writer')]) {
      tx.put('agents', agent);
    }
  });
  const followup = vi.fn<(message: unknown) => void>();
  const errors: unknown[] = [];
  const bus = new RoomMessageBus({
    ledger, runtime: { async forDelivery(record) {
      const agent: NativeAgent & { followup(message: unknown): void } = { id: record.agentId, session: { id: record.sessionId }, status: 'running',
        inbox: { nextTurn: [], nextStep: [], clear() {} }, model: { select() {} }, cancel() {}, async whenIdle() {}, followup };
      return { kind: 'ready', agent };
    } }, authorize: () => true, canReadReport: () => false, buildContext: message => message.content,
    systemBinding: (request, reader) => request.taskId ? reader.get('tasks', request.taskId)?.assigneeId : undefined,
    dispatchCommitted: (message, reader) => !!message.taskId && reader.get('tasks', message.taskId)?.status === 'assigned',
    readSenderTurn: () => undefined, now: () => now, onError: error => errors.push(error),
  });
  cleanup.push(async () => { await bus.close(); expect(errors).toEqual([]); });
  let ids = 0;
  const newId = vi.fn(() => `task-manager-${++ids}`);
  const deps = { ledger, now: () => now, newId, appendAssignment: bus.append.bind(bus) } satisfies TaskManagerDependencies;
  const manager = new TaskManager(deps);
  const create = (input: Partial<DraftFixture> = {}, actor = model()) => manager.createTask(scope, actor, draft(input));
  const update = (taskId: string, changes: Omit<UpdateTaskInput, 'taskId' | 'taskVersion'>,
    taskVersion = 1, actor = model()) => manager.updateTask(scope, actor, { taskId, taskVersion, ...changes });
  return { manager, deps, create, update, ledger, room, run, bus, followup, newId, openLedger,
    interruptAssignmentCommit() { writesUntilFailure = 2; },
  };
}

type Fixture = Awaited<ReturnType<typeof setup>>;

function messages(fixture: Fixture, taskId: string): MailboxRecord[] {
  return fixture.ledger.list('mailbox').filter(row => row.taskId === taskId).sort((a, b) => (a.taskVersion ?? 0) - (b.taskVersion ?? 0));
}

function approvePlan(fixture: Fixture, tasks: PlanRecord['content']['tasks']) {
  return fixture.ledger.transaction(tx => {
    tx.put('plans', { planId: 'plan', runId: scope.runId, status: 'approved', planVersion: 1, materializeStatus: 'running',
      digest: 'test-plan', summary: '先写文档再验收', submittedBy: 'root', content: { tasks }, createdAt: now, submittedAt: now });
    tx.put('runs', { ...fixture.run, currentPlanId: 'plan', planVersion: 1 });
  });
}

const source = (message: MailboxRecord) => ({ kind: 'multiagent-room', messageId: message.messageId,
  runId: message.runId, from: message.from });

describe('Task 5.1 任务合同与已提交任务树', () => {
  it('无负责人时任务先等待，指派后任务、审计和带版本的消息一次可见', async () => {
    const s = await setup();
    const created = await s.create();
    expect(created.taskId).toMatch(/\S/);
    expect(created).toEqual({ accepted: true, taskId: created.taskId, status: 'pending', taskVersion: 1 });
    expect(messages(s, created.taskId)).toEqual([]);
    const observed = vi.fn(() => ({ task: s.ledger.get('tasks', created.taskId), messages: messages(s, created.taskId) }));
    const off = s.ledger.subscribe(changes => { if (changes.some(change => change.table === 'tasks')) observed(); });
    expect(await s.update(created.taskId, { assigneeId: 'writer' })).toMatchObject({ status: 'assigned', taskVersion: 2 });
    off();
    expect(observed).toHaveBeenCalledTimes(1);
    expect(observed.mock.results[0]?.value).toMatchObject({ task: { assigneeId: 'writer', taskVersion: 2 },
      messages: [{ targetId: 'writer', taskVersion: 2, deliveryIntent: 'dispatch', deliveryMode: 'barrier', status: 'queued' }] });
    expect(s.ledger.list('audit')).toContainEqual(expect.objectContaining({ action: 'task_update', actorId: 'root',
      targetId: created.taskId, detail: expect.objectContaining({ taskVersion: 2, previousVersion: 1 }) }));
  });

  it('拒绝另一次运行的父任务和依赖，以及自依赖和存量依赖环', async () => {
    const s = await setup();
    await s.ledger.transaction(tx => {
      tx.put('runs', { ...s.run, runId: 'other-run' });
      tx.put('tasks', taskRow('foreign', { runId: 'other-run' }));
      tx.put('tasks', taskRow('cycle-a', { dependsOn: ['cycle-b'] }));
      tx.put('tasks', taskRow('cycle-b', { dependsOn: ['cycle-a'] }));
    });
    for (const input of [{ parentTaskId: 'foreign' }, { dependsOn: ['foreign'] }, { dependsOn: ['cycle-a'] }]) {
      await expect(s.create(input)).rejects.toMatchObject({ code: 'task/invalid-tree' });
    }
    s.newId.mockReturnValueOnce('self');
    await expect(s.create({ dependsOn: ['self'] })).rejects.toMatchObject({ code: 'task/invalid-tree' });
    expect(s.ledger.list('tasks')).toHaveLength(3);
    expect(s.ledger.list('audit')).toEqual([]);
  });

  it('房间成员可按根任务和状态查询公开树，并保留原父级和依赖', async () => {
    const s = await setup();
    const parent = await s.create({ assigneeId: 'writer', title: '主任务' });
    const child = await s.create({ parentTaskId: parent.taskId, dependsOn: [parent.taskId], title: '验收子任务' }, model('writer'));
    const other = await s.create({ title: '独立任务' });
    expect(s.manager.listTasks(scope, model('reviewer'), { rootTaskId: parent.taskId })).toEqual([
      expect.objectContaining({ taskId: parent.taskId, children: [expect.objectContaining({ taskId: child.taskId,
        parentTaskId: parent.taskId, dependsOn: [parent.taskId], title: '验收子任务', attempt: 1, createdAt: now, children: [] })] }),
    ]);
    expect(s.manager.listTasks(scope, user, { status: 'pending' }).map(row => row.taskId)).toEqual([child.taskId, other.taskId]);
    expect(s.manager.listTasks(scope, user, { rootTaskId: 'missing' })).toEqual([]);
  });

  it('写入范围必须在工作区内，越界创建或修订均不记账', async () => {
    const s = await setup();
    await expect(s.create({ writeScope: ['../escape.txt'], assigneeId: 'writer' })).rejects.toMatchObject({ code: 'task/invalid-write-scope' });
    const task = await s.create({ writeScope: [] });
    await expect(s.update(task.taskId, { writeScope: ['../escape.txt'] })).rejects.toMatchObject({ code: 'task/invalid-write-scope' });
    expect(s.ledger.get('tasks', task.taskId)).toMatchObject({ writeScope: [], taskVersion: 1 });
    expect(s.ledger.list('audit')).toHaveLength(1);
    expect(s.ledger.list('mailbox')).toEqual([]);
  });

  it('并发修订只接受相同旧版本中的一个，旧版本和非法改派给出不同错误', async () => {
    const s = await setup();
    const task = await s.create({ assigneeId: 'writer' });
    const results = await Promise.allSettled([
      s.update(task.taskId, { acceptance: ['甲'] }), s.update(task.taskId, { acceptance: ['乙'] }),
    ]);
    expect(results).toEqual([
      { status: 'fulfilled', value: expect.objectContaining({ taskVersion: 2 }) },
      { status: 'rejected', reason: expect.objectContaining({ code: 'task/version-conflict' }) },
    ]);
    expect(s.ledger.get('tasks', task.taskId)).toMatchObject({ acceptance: ['甲'], taskVersion: 2 });
    await expect(s.update(task.taskId, { assigneeId: 'reviewer' }, 2)).rejects.toMatchObject({ code: 'task/update-conflict' });
    expect(messages(s, task.taskId)).toHaveLength(2);
  });

  it('跨发送会话的修订不能抢在首派前，首派原生入队后才投递新合同', async () => {
    const s = await setup();
    const task = await s.create({ assigneeId: 'writer' });
    await s.ledger.put('rooms', { ...s.room, deliveryPolicy: 'responsive' });
    const changed = await s.update(task.taskId, { acceptance: ['含截图'], writeScope: ['deliverables/screenshots'] }, 1, user);
    expect(changed).toMatchObject({ taskVersion: 2, status: 'assigned' });
    const [initial, revision] = messages(s, task.taskId);
    if (!initial || !revision) throw new Error('测试缺少首派或修订消息');
    expect(initial).toMatchObject({ taskVersion: 1, deliveryMode: 'barrier', payload: { executionAttempt: 1 } });
    expect(revision).toMatchObject({ taskVersion: 2, deliveryMode: 'immediate', payload: {
      isUpdate: true, acceptance: ['含截图'], writeScope: ['deliverables/screenshots'], executionAttempt: 1 },
    });
    await s.bus.flush();
    expect(s.followup).not.toHaveBeenCalled();
    await s.bus.onSenderTurnEnd('root-session', 'turn-1', 'completed');
    await s.bus.flush();
    expect(s.followup).toHaveBeenCalledTimes(1);
    expect(s.ledger.get('mailbox', revision.messageId)?.status).toBe('queued');
    await s.bus.onInboxReceipt({ kind: 'inserted', sessionId: 'writer-session', evidence: source(initial) });
    await s.bus.flush();
    expect(s.followup).toHaveBeenCalledTimes(2);
    expect(s.ledger.get('mailbox', revision.messageId)?.status).toBe('delivering');
  });

  it('入队函数失败或返空回执时不发布任务、消息或审计', async () => {
    const s = await setup();
    const broken = new TaskManager({ ...s.deps, appendAssignment(tx, assignment) {
      s.bus.append(tx, assignment);
      throw new Error('模拟入队中断');
    } });
    await expect(broken.createTask(scope, model(), draft({ assigneeId: 'writer' }))).rejects.toThrow('模拟入队中断');
    const empty = new TaskManager({ ...s.deps, appendAssignment: () => ({ messageId: 'not-staged' }) });
    await expect(empty.createTask(scope, model(), draft({ assigneeId: 'writer' }))).rejects.toMatchObject({ code: 'task/invalid-assignment' });
    expect(s.ledger.list('tasks')).toEqual([]);
    expect(s.ledger.list('mailbox')).toEqual([]);
    expect(s.ledger.list('audit')).toEqual([]);
  });

  it('任务先落盘而指派写入中断时，重开账本可一次补齐任务、消息和审计', async () => {
    const s = await setup();
    const before = await s.create();
    const listener = vi.fn();
    s.ledger.subscribe(listener);
    s.interruptAssignmentCommit();
    await expect(s.update(before.taskId, { assigneeId: 'writer' })).rejects.toThrow('模拟第二条记录落盘中断');
    expect(s.ledger.get('tasks', before.taskId)).toMatchObject({ taskVersion: 1, status: 'pending' });
    expect(messages(s, before.taskId)).toEqual([]);
    expect(listener).not.toHaveBeenCalled();
    await s.bus.close();
    await s.ledger.close();
    const reopened = await s.openLedger();
    const recovered = vi.fn();
    reopened.subscribe(recovered);
    expect(reopened.get('tasks', before.taskId)).toMatchObject({ taskVersion: 1, status: 'pending' });
    expect(reopened.list('mailbox')).toEqual([]);
    await reopened.recover();
    await reopened.recover();
    expect(recovered).toHaveBeenCalledTimes(1);
    expect(reopened.get('tasks', before.taskId)).toMatchObject({ taskVersion: 2, status: 'assigned', assigneeId: 'writer' });
    expect(reopened.list('mailbox')).toMatchObject([{ taskId: before.taskId, taskVersion: 2, targetId: 'writer' }]);
    expect(reopened.list('audit').filter(record => record.action === 'task_update')).toHaveLength(1);
  });

  it.each(['pending', 'assigned', 'running'] as const)('%s 可以单独取消并提升合同版本', async status => {
    const s = await setup();
    const created = await s.create(status === 'pending' ? {} : { assigneeId: 'writer' });
    const task = s.ledger.get('tasks', created.taskId);
    if (!task) throw new Error('测试缺少任务');
    if (status === 'running') {
      await s.ledger.transaction(tx => {
        tx.put('tasks', { ...task, status, claimedTurn: 'received-turn' });
        tx.put('checkpoints', { checkpointId: 'checkpoint', runId: scope.runId, subjectType: 'task', subjectId: task.taskId,
          status: 'running', attempt: 1, lastEventSeq: 0, createdAt: now });
      });
      await expect(s.update(task.taskId, { acceptance: ['新条件'] })).rejects.toMatchObject({ code: 'task/update-conflict' });
    }
    await expect(s.update(task.taskId, { status: 'cancelled', acceptance: [] })).rejects.toMatchObject({ code: 'task/update-conflict' });
    expect(await s.update(task.taskId, { status: 'cancelled' })).toMatchObject({ status: 'cancelled', taskVersion: 2 });
    expect(s.ledger.list('audit')).toContainEqual(expect.objectContaining({ action: 'task_cancel', targetId: task.taskId }));
    expect(messages(s, task.taskId).map(message => message.status)).toEqual(status === 'pending' ? [] : ['failed']);
    if (status === 'running') expect(s.ledger.get('checkpoints', 'checkpoint')?.status).toBe('stopped');
    await s.bus.onSenderTurnEnd('root-session', 'turn-1', 'completed');
    await s.bus.flush();
    expect(s.followup).not.toHaveBeenCalled();
  });

  it.each(['completed', 'failed', 'blocked', 'cancelled'] as const)('%s 既不能改合同也不能再次取消', async status => {
    const s = await setup();
    await s.ledger.put('tasks', taskRow('settled', { status }));
    await expect(s.update('settled', { status: 'cancelled' })).rejects.toMatchObject({ code: 'task/update-conflict' });
    await expect(s.update('settled', { acceptance: [] })).rejects.toMatchObject({ code: 'task/update-conflict' });
    expect(s.ledger.get('tasks', 'settled')?.taskVersion).toBe(1);
  });

  it('拒绝通过任务编辑伪造完成，临时执行须配置角色且只持久化创建者关系', async () => {
    const s = await setup();
    await expect(s.create({ execution: 'temporary-agent' })).rejects.toMatchObject({ code: 'task/invalid-input' });
    await expect(s.create({ execution: 'temporary-agent', temporaryRolePrompt: '执行', assigneeId: 'writer' }))
      .rejects.toMatchObject({ code: 'task/invalid-input' });
    const task = await s.create({ execution: 'temporary-agent', temporaryRoleTemplateId: 'checker' }, user);
    expect(s.ledger.get('tasks', task.taskId)).toMatchObject({ execution: 'temporary-agent', temporaryParentAgentId: 'root',
      temporaryRoleTemplateId: 'checker', createdBy: 'user', status: 'pending' });
    const parent = await s.create({ assigneeId: 'writer' });
    const child = await s.create({ parentTaskId: parent.taskId, execution: 'temporary-agent', temporaryRolePrompt: '复核' }, model('writer'));
    expect(s.ledger.get('tasks', child.taskId)).toMatchObject({ temporaryParentAgentId: 'writer', temporaryRolePrompt: '复核' });
    await expect(s.update(task.taskId, { assigneeId: 'writer' })).rejects.toMatchObject({ code: 'task/update-conflict' });
    await expect(s.update(task.taskId, { status: 'completed' as 'cancelled' })).rejects.toMatchObject({ code: 'task/update-conflict' });
    expect(s.ledger.list('agents')).toHaveLength(4);
    expect(messages(s, task.taskId)).toEqual([]);
  });
});

describe('Task 5.1 已授权计划写入边界', () => {
  it('审批模式的主任务从计划写入，批准物化后才可沿父任务或依赖增补任务', async () => {
    const s = await setup('approval-required');
    await expect(s.create()).rejects.toMatchObject({ code: 'task/plan-required' });
    await approvePlan(s, [{ ...draft({ assigneeId: 'writer' }), localId: 'root-task' }]);
    await s.ledger.transaction(tx => s.manager.writeApprovedTask(tx, scope, 'plan', 'root-task', new Map([['root-task', 'planned']])));
    await expect(s.create({ parentTaskId: 'planned' }, model('writer'))).rejects.toMatchObject({ code: 'task/plan-required' });
    await expect(s.create({ dependsOn: ['planned'] }, user)).rejects.toMatchObject({ code: 'task/plan-required' });
    await s.ledger.update('plans', 'plan', plan => ({ ...plan, materializeStatus: 'completed' }));
    await expect(s.create({}, user)).rejects.toMatchObject({ code: 'task/plan-required' });
    await expect(s.create({ dependsOn: ['missing'] }, user)).rejects.toMatchObject({ code: 'task/invalid-tree' });
    expect(await s.create({ parentTaskId: 'planned' }, model('writer'))).toMatchObject({ status: 'pending' });
    expect(await s.create({ dependsOn: ['planned'] }, user)).toMatchObject({ status: 'pending' });
  });

  it('以草案条目幂等续建并解析引用，只有整棵树提交后才展示，写入本身不派发', async () => {
    const s = await setup('approval-required');
    const ids = new Map([['parent', 'planned-root'], ['child', 'planned-child']]);
    await expect(s.ledger.transaction(tx => s.manager.writeApprovedTask(tx, scope, 'plan', 'child', ids)))
      .rejects.toMatchObject({ code: 'task/plan-required' });
    await approvePlan(s, [
      { ...draft({ assigneeId: 'writer' }), localId: 'parent' },
      { ...draft({ dependsOn: ['parent'], execution: 'temporary-agent', temporaryRolePrompt: '核验' }), localId: 'child', parentLocalId: 'parent' },
    ]);
    const write = (id: string) => s.ledger.transaction(tx => s.manager.writeApprovedTask(tx, scope, 'plan', id, ids));
    const first = await write('child');
    expect(first).toMatchObject({ taskId: 'planned-child', planLocalId: 'child', parentTaskId: 'planned-root',
      planId: 'plan', planVersion: 1, dependsOn: ['planned-root'], temporaryParentAgentId: 'root', taskVersion: 1 });
    expect(await write('child')).toEqual(first);
    expect(s.manager.listTasks(scope, user)).toEqual([]);
    await expect(s.update(first.taskId, { acceptance: ['变更'] }, 1, user)).rejects.toMatchObject({ code: 'task/not-found' });
    expect(await write('parent')).toMatchObject({ status: 'pending', assigneeId: 'writer', taskVersion: 1 });
    expect(s.manager.listTasks(scope, user)).toEqual([]);
    expect(s.ledger.list('mailbox')).toEqual([]);
    await s.ledger.update('plans', 'plan', plan => ({ ...plan, materializeStatus: 'completed' }));
    expect(s.manager.listTasks(scope, user)).toMatchObject([{ taskId: 'planned-root', children: [{ taskId: 'planned-child' }] }]);
  });

  it('拒绝批准草案中的依赖环、越界写入和重复映射', async () => {
    const s = await setup('approval-required');
    const ids = new Map([['a', 'first'], ['b', 'second']]);
    const write = (mapping = ids) => s.ledger.transaction(tx => s.manager.writeApprovedTask(tx, scope, 'plan', 'a', mapping));
    await approvePlan(s, [{ ...draft({ dependsOn: ['b'] }), localId: 'a' }, { ...draft({ dependsOn: ['a'] }), localId: 'b' }]);
    await expect(write()).rejects.toMatchObject({ code: 'task/invalid-tree' });
    await approvePlan(s, [{ ...draft({ writeScope: ['../escape'] }), localId: 'a' }, { ...draft(), localId: 'b' }]);
    await expect(write()).rejects.toMatchObject({ code: 'task/invalid-write-scope' });
    await expect(write(new Map([['a', 'same'], ['b', 'same']]))).rejects.toMatchObject({ code: 'task/invalid-tree' });
    expect(s.ledger.list('tasks')).toEqual([]);
  });
});

async function setupRework() {
  const s = await setup();
  const workspace = s.room.configSnapshot.workingDirectory;
  if (!workspace) throw new Error('测试缺少工作区');
  const writer = (stageNodeApproval?: CompletionWriterDependencies['stageNodeApproval']) =>
    new CompletionWriter({ ledger: s.ledger, tasks: s.manager, now: () => now, newId: s.newId,
      ...(stageNodeApproval === undefined ? {} : { stageNodeApproval }) });
  const resultWriter = writer();
  const complete = async (taskId: string, contents: string, api = resultWriter, assigneeId = 'writer') => {
    await writeFile(join(workspace, `${taskId}.txt`), contents);
    const row = await s.ledger.update('tasks', taskId, task => ({ ...task, status: 'running', claimedTurn: 'work-turn', assigneeId }));
    await api.writeNodeResult(scope, model(assigneeId, 'work-turn'), { taskId, taskVersion: row.taskVersion,
      attempt: row.attempt, status: 'completed', summary: `交付 ${taskId}`, artifacts: [{ path: `${taskId}.txt` }], payload: {} });
    const record = s.ledger.get('tasks', taskId);
    if (!record?.artifactRef) throw new Error('测试缺少产物引用');
    return { ...record, artifactRef: record.artifactRef };
  };
  const task = (id: string) => s.ledger.get('tasks', id);
  const rework = (taskId: string, attempt = 1, actor: TaskActor = user) => s.manager.rework(scope, actor,
    { taskId, attempt, reason: '补齐验收资料' });
  await s.ledger.transaction(tx => {
    for (const [taskId, dependsOn] of [['a', []], ['x', []], ['b', ['a', 'x']], ['c', ['b']], ['pending', ['a']]] as const) {
      tx.put('tasks', taskRow(taskId, { dependsOn: [...dependsOn] }));
    }
  });
  const baseline = async () => {
    const a = await complete('a', '甲旧产物');
    await complete('x', '另一输入');
    const b = await complete('b', '乙旧产物');
    const c = await complete('c', '丙旧产物');
    return { a, b, c };
  };
  return { ...s, workspace, writer, complete, task, baseline, rework };
}

describe('Task 5.2 前向返工和完整输入核验', () => {
  it('从结果页重开原运行，只使直接已执行下游失效，输入全相同时复用旧产物', async () => {
    const s = await setupRework();
    const old = await s.baseline();
    await s.ledger.update('runs', scope.runId, row => ({ ...row, status: 'completed' }));
    expect(await s.rework('a')).toEqual({ taskId: 'a', attempt: 2, status: 'ready' });
    expect(s.ledger.get('runs', scope.runId)?.status).toBe('running');
    expect(s.task('a')).toMatchObject({ reworkCount: 1, retryCount: 0, lastCompletedAttempt: 1, lastCompletedArtifactRef: old.a.artifactRef });
    expect(s.task('b')).toMatchObject({ status: 'invalidated', attempt: 1, lastCompletedAttempt: 1,
      lastCompletedInputDigest: old.b.inputDigest, lastCompletedArtifactRef: old.b.artifactRef });
    expect(s.task('c')).toMatchObject({ status: 'completed', attempt: 1 });
    expect(s.task('pending')).toMatchObject({ status: 'pending', attempt: 1 });
    const repeated = await s.complete('a', '甲旧产物');
    expect(repeated.artifactRef).not.toBe(old.a.artifactRef);
    expect(repeated.outputDigest).toBe(old.a.outputDigest);
    expect(await readFile(join(s.workspace, old.a.artifactRef), 'utf8')).toBe('甲旧产物');
    expect(s.task('b')).toMatchObject({ status: 'completed', attempt: 1, reworkCount: 0, artifactRef: old.b.artifactRef });
    expect(s.task('c')?.artifactRef).toBe(old.c.artifactRef);
    expect(s.ledger.list('audit').filter(row => row.action === 'rework/restore-downstream').map(row => row.targetId)).toEqual(['b']);
  });

  it('甲的产物不变但另一上游的产物变化时，乙开新次数，随后才向丙逐层传递', async () => {
    const s = await setupRework();
    const old = await s.baseline();
    await s.rework('a');
    await s.rework('x');
    await s.complete('x', '另一输入更新');
    expect(s.task('b')).toMatchObject({ status: 'invalidated', attempt: 1 });
    expect(s.task('c')).toMatchObject({ status: 'completed', attempt: 1 });
    await s.complete('a', '甲旧产物');
    expect(s.task('b')).toMatchObject({ status: 'ready', attempt: 2, reworkCount: 1, lastCompletedArtifactRef: old.b.artifactRef });
    expect(s.task('c')).toMatchObject({ status: 'invalidated', attempt: 1, lastCompletedArtifactRef: old.c.artifactRef });
    await s.complete('b', '乙收到新输入');
    expect(s.task('c')).toMatchObject({ status: 'ready', attempt: 2, reworkCount: 1 });
    expect(s.task('pending')).toMatchObject({ status: 'pending', attempt: 1 });
    expect(await readFile(join(s.workspace, old.b.artifactRef), 'utf8')).toBe('乙旧产物');
  });

  it('上游产物变化时先等当前审批，通过后才让直接失效对象开新次数', async () => {
    const s = await setupRework();
    const old = await s.baseline();
    await s.rework('a');
    await s.ledger.update('agents', 'writer', row => ({ ...row, exitGate: 'user' }));
    const stage = vi.fn<NonNullable<CompletionWriterDependencies['stageNodeApproval']>>((tx, facts) => {
      tx.put('approvals', { ...facts.scope, approvalId: 'gate', gateType: 'node_exit', subjectType: 'agent',
        subjectId: facts.agentId, taskId: facts.subjectId, attempt: facts.attempt, outputDigest: facts.outputDigest,
        downstreamRefs: [...facts.downstreamIds], status: 'pending', requestedBy: facts.agentId, createdAt: facts.now });
      tx.update('tasks', 'b', row => ({ ...row, blockedByApprovalIds: ['gate'] }));
    });
    const api = s.writer(stage);
    const fresh = await s.complete('a', '甲产物变化', api);
    expect(fresh.outputDigest).not.toBe(old.a.outputDigest);
    expect(stage).toHaveBeenCalledTimes(1);
    expect(s.task('b')).toMatchObject({ status: 'invalidated', attempt: 1 });
    expect(s.task('c')?.status).toBe('completed');
    expect(s.ledger.get('runs', scope.runId)).toMatchObject({ status: 'waiting_approval', activeGateCount: 1 });
    await api.reconcileRework(scope, 'a');
    expect(s.task('b')?.attempt).toBe(1);
    await s.ledger.update('approvals', 'gate', row => ({ ...row, status: 'approved', decidedBy: 'user', decidedAt: now }));
    await api.reconcileRework(scope, 'a');
    expect(s.task('b')).toMatchObject({ status: 'ready', attempt: 2 });
    expect(s.task('c')).toMatchObject({ status: 'invalidated', attempt: 1 });
    expect(s.ledger.get('runs', scope.runId)).toMatchObject({ status: 'running', activeGateCount: 0 });
    await api.reconcileRework(scope, 'a');
    expect(s.task('b')?.attempt).toBe(2);
  });

  it('旧产物无法核验时，即使所有输入一致也得重跑', async () => {
    const s = await setupRework();
    const old = await s.baseline();
    await s.rework('a');
    await writeFile(join(s.workspace, old.b.artifactRef), '旧文件已被修改');
    await s.complete('a', '甲旧产物');
    expect(s.task('b')).toMatchObject({ status: 'ready', attempt: 2, lastCompletedArtifactRef: old.b.artifactRef });
    expect(s.ledger.list('audit').some(row => row.action === 'rework/restore-downstream')).toBe(false);
  });

  it('人工核验已归档的同一份结果后，可直接恢复输入未变的下游', async () => {
    const s = await setupRework();
    const old = await s.baseline();
    await s.rework('a');
    await s.ledger.update('agents', 'writer', row => ({ ...row, exitGate: 'user' }));
    const api = s.writer((tx, facts) => {
      if (facts.subjectId !== 'a') return;
      tx.put('approvals', { ...facts.scope, approvalId: 'review-gate', gateType: 'node_exit', subjectType: 'agent',
        subjectId: facts.agentId, taskId: facts.subjectId, attempt: facts.attempt, outputDigest: facts.outputDigest,
        downstreamRefs: ['b'], status: 'pending', requestedBy: facts.agentId, createdAt: facts.now });
      tx.update('tasks', 'b', row => ({ ...row, blockedByApprovalIds: ['review-gate'] }));
    });
    const redone = await s.complete('a', '甲旧产物', api);
    expect(s.task('b')?.status).toBe('invalidated');
    await s.ledger.transaction(tx => {
      tx.update('tasks', 'a', row => ({ ...row, status: 'needs_review' }));
      tx.update('runs', scope.runId, row => ({ ...row, status: 'needs_review' }));
    });
    await api.completeManually(scope, user, { taskId: 'a', attempt: 2, completionNote: '核对了归档文件', artifactsConfirmed: true });
    expect(s.task('a')).toMatchObject({ status: 'completed', completionSource: 'manual', outputDigest: old.a.outputDigest,
      artifactRef: redone.artifactRef });
    expect(s.task('b')).toMatchObject({ status: 'completed', attempt: 1, artifactRef: old.b.artifactRef });
    expect(s.ledger.get('approvals', 'review-gate')?.status).toBe('cancelled');
  });

  it('终止后复核不会重跑失效下游，旧产物和执行次数仍可查', async () => {
    const s = await setupRework();
    const old = await s.baseline();
    await s.rework('a');
    await s.ledger.update('runs', scope.runId, row => ({ ...row, status: 'cancelled' }));
    await s.writer().reconcileRework(scope, 'a');
    expect(s.task('b')).toMatchObject({ status: 'invalidated', attempt: 1, lastCompletedArtifactRef: old.b.artifactRef });
    expect(await readFile(join(s.workspace, old.b.artifactRef), 'utf8')).toBe('乙旧产物');
  });

  it('直属上级可返工，跨层不行，下级通过汇报把返工请求交给上级裁定', async () => {
    const s = await setupRework();
    await s.complete('a', '直属专员产物', undefined, 'writer');
    await s.complete('x', '子专员产物', undefined, 'helper');
    await expect(s.rework('x', 1, model('root'))).rejects.toMatchObject({ code: 'room/forbidden-target' });
    await expect(s.rework('a', 1, model('helper'))).rejects.toMatchObject({ code: 'room/forbidden-target' });
    await expect(s.rework('a', 1, { source: 'system', actorId: 'orchestrator' })).rejects.toMatchObject({ code: 'room/forbidden-target' });
    const request = { taskId: 'a', reason: '请上级补充文件' };
    const report = await s.bus.publish({ ...scope, taskId: 'a', kind: 'task_report', to: 'supervisor',
      actor: { source: 'model', agent: member('helper', 'writer') }, senderSessionId: 'helper-session', senderTurn: 'report-turn',
      content: '请裁定返工', payload: { reworkRequest: request }, idempotencyKey: 'report-rework', turnAction: 'end' });
    const [id] = report.messageIds;
    expect(id && s.ledger.get('mailbox', id)).toMatchObject({ kind: 'task_report', payload: { reworkRequest: request } });
    expect(s.task('a')).toMatchObject({ status: 'completed', attempt: 1 });
    await expect(s.rework('x', 1, model('writer'))).resolves.toMatchObject({ attempt: 2 });
    await expect(s.rework('a', 1, model('root'))).resolves.toMatchObject({ attempt: 2 });
    await expect(s.rework('a', 1)).rejects.toMatchObject({ code: 'task/attempt-conflict' });
  });

  it('失败重试与返工独立计数，超限转待核验，等待依赖不消耗失败次数', async () => {
    const s = await setupRework();
    const retry = (taskId: string, attempt: number) => s.manager.retryFailed(scope, user, { taskId, attempt, reason: '已核验可重试' });
    await s.ledger.update('tasks', 'a', row => ({ ...row, status: 'blocked' }));
    await expect(retry('a', 1)).rejects.toMatchObject({ code: 'task/retry-conflict' });
    expect(s.task('a')).toMatchObject({ retryCount: 0, reworkCount: 0, attempt: 1 });
    await s.ledger.update('tasks', 'a', row => ({ ...row, status: 'failed' }));
    await expect(retry('a', 1)).resolves.toMatchObject({ status: 'ready', attempt: 2 });
    await s.complete('a', '重试后的产物');
    await s.rework('a', 2);
    await s.complete('a', '第一次返工');
    await s.rework('a', 3);
    const completed = await s.complete('a', '第二次返工');
    await expect(s.rework('a', 4)).resolves.toMatchObject({ status: 'needs_review', attempt: 4 });
    expect(s.task('a')).toMatchObject({ retryCount: 1, reworkCount: 2, reviewReason: 'rework_limit', artifactRef: completed.artifactRef });
    expect(s.ledger.list('checkpoints').filter(row => row.subjectId === 'a').map(row => row.attempt)).toEqual([2, 3, 4]);
  });

  it('流水线重做时保留旧清单和文件，同样的输出使下一工序沿用整套旧产物', async () => {
    const s = await setup();
    const workspace = s.room.configSnapshot.workingDirectory;
    if (!workspace) throw new Error('测试缺少工作区');
    const api = new CompletionWriter({ ledger: s.ledger, tasks: s.manager, now: () => now, newId: s.newId });
    await s.ledger.transaction(tx => {
      tx.put('rooms', { ...s.room, mode: 'pipeline' });
      tx.put('runs', { ...s.run, mode: 'pipeline' });
      tx.put('pipelines', { pipelineId: 'p', roomId: scope.roomId, nodes: ['a', 'b'].map(nodeId => ({
        nodeId, role: '验证', inputContract: {}, outputContract: {}, completionCriteria: '文件可核验',
      })), edges: [{ from: 'a', to: 'b' }], agentBindings: { a: 'writer', b: 'writer' } });
      tx.put('pipeline_runs', { ...scope, pipelineId: 'p', status: 'running', params: {}, currentStepId: 'a', updatedAt: now });
      for (const nodeId of ['a', 'b']) tx.put('pipeline_steps', { runId: scope.runId, stepRunId: `step-${nodeId}`,
        nodeId, status: 'pending', attempt: 1, retryCount: 0, reworkCount: 0, lastEventSeq: 0 });
    });
    const finish = async (nodeId: string, contents: string) => {
      const stepRunId = `step-${nodeId}`;
      const turn = `${stepRunId}-turn`;
      const row = await s.ledger.update('pipeline_steps', stepRunId, step => ({ ...step, status: 'running', claimedTurn: turn }));
      const directory = artifactDirectory(scope.runId, stepRunId);
      const path = `${directory}/output.txt`;
      await mkdir(join(workspace, directory), { recursive: true });
      await writeFile(join(workspace, path), contents);
      await writeFile(join(workspace, directory, 'manifest.json'), JSON.stringify({
        runId: scope.runId, stepRunId, nodeId, attempt: row.attempt, status: 'completed', summary: `第 ${row.attempt} 次完成`,
        data: { reviewed: true }, artifacts: [{ path, role: 'output', mime: 'text/plain' }], createdAt: now + row.attempt,
      }));
      await api.writeNodeResult(scope, model('writer', turn), {
        taskId: stepRunId, attempt: row.attempt, status: 'completed', summary: '交付文件', artifacts: [{ path }], payload: {},
      });
      const output = s.ledger.get('pipeline_steps', stepRunId);
      if (!output?.outputRef) throw new Error('测试缺少工序清单');
      return { ...output, outputRef: output.outputRef };
    };
    const a = await finish('a', '甲文件');
    const b = await finish('b', '乙文件');
    await expect(s.manager.rework(scope, model('root'), { taskId: 'step-a', attempt: 1, reason: '复核' }))
      .resolves.toMatchObject({ status: 'ready', attempt: 2 });
    expect(s.ledger.get('pipeline_steps', 'step-b')?.status).toBe('invalidated');
    const redone = await finish('a', '甲文件');
    expect(redone.outputDigest).toBe(a.outputDigest);
    expect(redone.outputRef).not.toBe(a.outputRef);
    expect(s.ledger.get('pipeline_steps', 'step-b')).toMatchObject({ status: 'completed', attempt: 1, outputRef: b.outputRef });
    expect(s.ledger.get('pipeline_runs', scope.runId)?.currentStepId).toBeUndefined();
    const manifest = await readFile(join(workspace, a.outputRef), 'utf8');
    expect(JSON.parse(manifest)).toMatchObject({ attempt: 1, artifacts: [{ mime: 'text/plain', role: 'output' }] });
    const archivedFiles = s.ledger.list('mailbox').find(message => message.taskId === 'step-a' && message.attempt === 1)?.artifacts;
    expect(archivedFiles).toHaveLength(1);
    const archivedPath = archivedFiles?.[0]?.path;
    if (!archivedPath) throw new Error('测试缺少历史文件');
    expect(await readFile(join(workspace, archivedPath), 'utf8')).toBe('甲文件');
  });

  it('合流按全部前驱编号、摘要与次数取证，返工只冻结所选祖先可达的工序', async () => {
    const s = await setup();
    const nodes = ['a', 'b', 'join', 'tail', 'side'];
    await s.ledger.transaction(tx => {
      tx.put('rooms', { ...s.room, mode: 'pipeline' });
      tx.put('runs', { ...s.run, mode: 'pipeline' });
      tx.put('pipelines', { pipelineId: 'p', roomId: scope.roomId, nodes: nodes.map(nodeId => ({
        nodeId, role: '执行', inputContract: {}, outputContract: {}, completionCriteria: '复核',
        ...(nodeId === 'join' ? { reworkTo: 'b' } : {}),
      })), edges: [{ from: 'b', to: 'join' }, { from: 'a', to: 'join' }, { from: 'join', to: 'tail' }, { from: 'a', to: 'side' }],
      agentBindings: { a: 'writer', b: 'reviewer', join: 'root', tail: 'reviewer', side: 'writer' } });
      tx.put('pipeline_runs', { ...scope, pipelineId: 'p', status: 'running', params: {}, currentStepId: 'side', updatedAt: now });
      for (const nodeId of nodes) tx.put('pipeline_steps', { runId: scope.runId, stepRunId: `step-${nodeId}`, nodeId,
        status: nodeId === 'side' ? 'running' : 'completed', attempt: 1, retryCount: 0, reworkCount: 0, lastEventSeq: 1,
        ...(nodeId === 'side' ? { claimedTurn: 'side-turn' } : { outputDigest: nodeId, outputRef: `${nodeId}.json` }) });
    });
    const digest = () => {
      const graph = new ExecutionGraph(s.ledger, scope);
      return graph.inputDigest(graph.require('step-join'));
    };
    const original = digest();
    expect(original).toEqual(expect.any(String));
    await s.ledger.update('pipelines', 'p', row => ({ ...row, edges: [...row.edges].reverse() }));
    expect(digest()).toBe(original);
    await s.ledger.update('pipeline_steps', 'step-a', row => ({ ...row, attempt: 2 }));
    expect(digest()).not.toBe(original);
    const second = digest();
    await s.ledger.update('pipeline_steps', 'step-b', row => ({ ...row, outputDigest: 'new-b' }));
    expect(digest()).not.toBe(second);
    const before = s.ledger.get('pipeline_steps', 'step-side');
    await expect(s.manager.rework(scope, user, { taskId: 'step-join', attempt: 1, reason: '复核第二输入' }))
      .resolves.toEqual({ taskId: 'step-b', attempt: 2, status: 'ready' });
    expect(digest()).toBeUndefined();
    expect(s.ledger.get('pipeline_steps', 'step-side')).toEqual(before);
    expect(s.ledger.get('pipeline_steps', 'step-a')).toMatchObject({ status: 'completed', attempt: 2 });
    for (const id of ['step-join', 'step-tail']) expect(s.ledger.get('pipeline_steps', id))
      .toMatchObject({ status: 'invalidated', attempt: 1, reworkCount: 0 });
    await s.ledger.transaction(tx => {
      tx.put('pipeline_steps', { ...tx.get('pipeline_steps', 'step-b')!, status: 'completed', outputDigest: 'new-b' });
      s.manager.reconcileDownstream(tx, scope, 'step-b', () => true);
    });
    expect(s.ledger.get('pipeline_steps', 'step-join')).toMatchObject({ status: 'ready', attempt: 2, reworkCount: 1 });
    expect(s.ledger.get('pipeline_steps', 'step-tail')).toMatchObject({ status: 'invalidated', attempt: 1 });
  });

  it('流水线从配置的前序工序返工，只给实际重做者计数并永久保留驳回意见', async () => {
    const s = await setup();
    await s.ledger.transaction(tx => {
      tx.put('rooms', { ...s.room, mode: 'pipeline' });
      tx.put('runs', { ...s.run, mode: 'pipeline' });
      tx.put('pipelines', { pipelineId: 'p', roomId: scope.roomId, nodes: ['a', 'b', 'c'].map(nodeId => ({
        nodeId, role: '验证', inputContract: {}, outputContract: {}, completionCriteria: '文件可核验',
        ...(nodeId === 'c' ? { reworkTo: 'b' } : {}),
      })), edges: [{ from: 'a', to: 'b' }, { from: 'b', to: 'c' }], agentBindings: { a: 'root', b: 'reviewer', c: 'writer' } });
      tx.put('pipeline_runs', { ...scope, pipelineId: 'p', status: 'running', params: {}, currentStepId: 'c', updatedAt: now });
      for (const nodeId of ['a', 'b', 'c']) {
        tx.put('pipeline_steps', { runId: scope.runId, stepRunId: `step-${nodeId}`, nodeId, status: 'completed',
          attempt: 1, retryCount: 0, reworkCount: 0, outputRef: `${nodeId}.json`, outputDigest: `${nodeId}-digest`,
          lastEventSeq: 0, inputDigest: `${nodeId}-input` });
      }
      tx.put('approvals', { ...scope, approvalId: 'rejection', gateType: 'node_exit', subjectType: 'agent', subjectId: 'writer',
        pipelineStepId: 'step-c', attempt: 1, status: 'rejected', outputDigest: 'c-digest', requestedBy: 'writer', downstreamRefs: [],
        createdAt: now, comment: '请工序乙补充数据', decidedBy: 'user', decidedAt: now });
    });
    const input = { taskId: 'step-c', attempt: 1, reason: '请工序乙补充数据' };
    await expect(s.manager.rework(scope, model('writer'), input)).rejects.toMatchObject({ code: 'room/forbidden-target' });
    const rejected = { ...input, approvalId: 'rejection' };
    const system = { source: 'system', actorId: 'orchestrator' } as const;
    const receipt = { taskId: 'step-b', attempt: 2, status: 'ready' };
    expect(await s.manager.rework(scope, system, rejected)).toEqual(receipt);
    expect(await s.manager.rework(scope, system, rejected)).toEqual(receipt);
    expect(s.ledger.get('pipeline_steps', 'step-a')).toMatchObject({ status: 'completed', attempt: 1, outputRef: 'a.json' });
    expect(s.ledger.get('pipeline_steps', 'step-b')).toMatchObject({ status: 'ready', attempt: 2, reworkCount: 1,
      lastCompletedArtifactRef: 'b.json' });
    expect(s.ledger.get('pipeline_steps', 'step-c')).toMatchObject({ status: 'invalidated', attempt: 1, reworkCount: 0,
      lastCompletedArtifactRef: 'c.json' });
    expect(s.ledger.get('pipeline_runs', scope.runId)?.currentStepId).toBe('b');
    expect(s.ledger.get('approvals', 'rejection')).toMatchObject({ status: 'rejected', comment: '请工序乙补充数据' });
    expect(s.ledger.list('audit').filter(row => row.action === 'rework/start')).toMatchObject([{ targetId: 'step-b',
      detail: { sourceId: 'step-c', sourceAttempt: 1, approvalId: 'rejection', attempt: 2 } }]);
  });
});
