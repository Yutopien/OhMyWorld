import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain';
import { JsonStorageBackend } from '@deepseek-ai/dsh-storage-json';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { apply, inject } from '../../src';
import { RunLedger, ledgerDomainSpec } from '../../src/storage';
import type { LedgerChange, LedgerMessageDraft, LedgerTableName, LedgerTransaction } from '../../src/storage';
import { tableSchemas } from '../../src/types';
import type { MailboxRecord, TableRecords } from '../../src/types';

const now = 1_800_000_000_000;
const roomId = 'room-1';
const runId = 'run-1';
const agentId = 'agent-1';
const taskId = 'task-1';
const model = { provider: 'channel', model: 'model' };
const rows = {
  artifacts: {
    artifactId: 'artifact-1', roomId, runId, subjectType: 'task', subjectId: taskId, attempt: 2,
    source: 'output.txt', historyPath: '.multiagent/history/output.txt', sha256: 'ab'.repeat(32), size: 42, createdAt: now,
  },
  rooms: {
    roomId, mode: 'supervisor', title: '交付房间', status: 'active', lastEventSeq: 0,
    budget: { limit: 1000, policy: 'alert' }, deliveryPolicy: 'conservative',
    configSnapshot: { configVersion: 1, model }, createdAt: now, updatedAt: now,
  },
  agents: {
    agentId, roomId, sessionId: 'session-worker', name: '专员', role: '交付', lifecycle: 'resident',
    inRoster: true, status: 'active', promptProfile: { rolePrompt: '负责交付' }, ...model, exitGate: 'none',
    tools: {}, skills: [],
  },
  plans: {
    planId: 'plan-2', runId, planVersion: 2, status: 'submitted', materializeStatus: 'pending',
    summary: '计划草案', content: { tasks: [] }, digest: 'plan-digest', submittedBy: 'root',
    createdAt: now, submittedAt: now,
  },
  tasks: {
    taskId, roomId, runId, title: '验收单', objective: '生成验收单', status: 'pending', taskVersion: 1,
    attempt: 1, retryCount: 0, reworkCount: 0, createdBy: 'user', acceptance: [], writeScope: [],
    dependsOn: [], priority: 'normal', createdAt: now, updatedAt: now,
  },
  pipelines: { pipelineId: 'pipeline-1', roomId, templateVersion: 1, nodes: [], edges: [], agentBindings: {} },
  pipeline_runs: {
    runId, roomId, pipelineId: 'pipeline-1', status: 'running', params: {}, startedAt: now, updatedAt: now,
  },
  pipeline_steps: {
    stepRunId: 'step-1', runId, nodeId: 'node-1', status: 'running', attempt: 1, retryCount: 0, reworkCount: 0,
    lastEventSeq: 0,
  },
  checkpoints: {
    checkpointId: 'checkpoint-1', runId, subjectType: 'task', subjectId: taskId,
    status: 'running', attempt: 1, lastEventSeq: 0, createdAt: now,
  },
  runs: {
    runId, roomId, mode: 'supervisor', status: 'running', configVersion: 1, planVersion: 1,
    currentPlanId: 'plan-1', activeGateCount: 0, startedAt: now, updatedAt: now,
  },
  approvals: {
    approvalId: 'approval-2', roomId, runId, gateType: 'plan_approval', subjectType: 'plan',
    subjectId: 'plan-2', outputDigest: 'plan-digest', downstreamRefs: [], status: 'pending',
    requestedBy: 'root', createdAt: now,
  },
  audit: {
    auditId: 'audit-1', roomId, actorId: 'user', action: 'create', targetType: 'task', targetId: taskId,
    detail: {}, createdAt: now,
  },
  mailbox: {
    messageId: 'internal-result', roomId, runId, from: agentId, to: 'orchestrator', kind: 'node_result',
    content: '已生成', status: 'completed', idempotencyKey: 'result-1', attempt: 1, createdAt: now,
  },
  reports: {
    reportId: 'report-1', roomId, runId, fromAgentId: 'root', toAgentId: agentId, taskId,
    summary: '进展摘要', hasReworkRequest: true, createdAt: now,
  },
  interrupts: { interruptId: 'interrupt-1', roomId, agentId, turnSeq: 1, toolCallId: 'tool-1', outcome: 'unknown', createdAt: now },
} satisfies TableRecords;

function message(messageId: string, overrides: Partial<LedgerMessageDraft> = {}): LedgerMessageDraft {
  return {
    messageId, roomId, runId, from: 'root', to: agentId, targetId: agentId, senderSessionId: 'root-session',
    kind: 'notice', content: '消息正文', status: 'queued', deliveryIntent: 'progress', deliveryMode: 'immediate',
    idempotencyKey: messageId, attempt: 1, createdAt: now, ...overrides,
  };
}

const reportMessage = message(rows.reports.reportId, {
  kind: 'task_report', taskId, payload: { reworkRequest: { reason: '请补充验收证据' } },
});
const assignedTask = { ...rows.tasks, status: 'assigned', taskVersion: 2, assigneeId: agentId } as const;
const assignment = message('assignment-1', { kind: 'task_assign', taskId, taskVersion: 2 });
const pendingRun = { ...rows.runs, status: 'waiting_approval', planVersion: 2, pendingPlanId: rows.plans.planId } as const;

type MediumWrite = () => Promise<void>;
type MediumOpen = JsonStorageBackend['kv']['open'];
const roots: string[] = [];
const backends: JsonStorageBackend[] = [];

afterEach(async () => {
  await Promise.all(backends.splice(0).map(backend => backend.close()));
  await Promise.all(roots.splice(0).map(path => rm(path, { force: true, recursive: true })));
});

function openStore(root: string) {
  const backend = new JsonStorageBackend(root);
  backends.push(backend);
  const emit = vi.fn<(event: string) => void>();
  const warn = vi.fn<(message: string) => void>();
  let remaining = 0;
  let when: 'before' | 'after' = 'before';
  const write = vi.fn(async (operation: MediumWrite) => {
    const interrupted = --remaining === 0;
    if (interrupted && when === 'before') throw new Error('模拟进程中断');
    await operation();
    if (interrupted) throw new Error('模拟进程中断');
  });
  const open: MediumOpen = async descriptor => {
    const unit = await backend.kv.open(descriptor);
    const setGlobal = unit.setGlobal.bind(unit);
    const putRecord = unit.putRecord.bind(unit);
    unit.setGlobal = value => write(() => setGlobal(value));
    unit.putRecord = (table, key, value) => write(() => putRecord(table, key, value));
    return unit;
  };
  const context = { emit, logger: { warn }, storage: { backend: { get: () => ({ kv: { open } }) } } };
  const storage = new DomainFacility(context as unknown as ConstructorParameters<typeof DomainFacility>[0], { backend: 'json' });
  return {
    storage, write, emit, warn,
    failAt(writeNumber: number, direction: typeof when) {
      remaining = writeNumber;
      when = direction;
    },
  };
}

async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'multiagent-ledger-'));
  roots.push(root);
  const store = openStore(root);
  const ledger = await RunLedger.open(store.storage);
  return { root, store, ledger };
}

const missingFields = [
  ['rooms', 'budget'], ['agents', 'sessionId'], ['plans', 'planVersion'], ['tasks', 'taskVersion'],
  ['pipelines', 'nodes'], ['pipeline_runs', 'pipelineId'], ['pipeline_steps', 'nodeId'],
  ['checkpoints', 'subjectId'], ['runs', 'planVersion'], ['approvals', 'outputDigest'], ['audit', 'actorId'],
  ['mailbox', 'idempotencyKey'], ['reports', 'hasReworkRequest'], ['interrupts', 'toolCallId'], ['artifacts', 'sha256'],
] as const satisfies readonly [LedgerTableName, string][];

function without<N extends LedgerTableName>(name: N, field: string): TableRecords[N] {
  return Object.fromEntries(Object.entries(rows[name]).filter(([key]) => key !== field)) as TableRecords[N];
}

function keyFor(name: LedgerTableName): string {
  const key: unknown = Object.getOwnPropertyDescriptor(rows[name], tableSchemas[name].primaryKey)?.value;
  if (typeof key !== 'string') throw new Error(`无效的 ${name} 测试主键`);
  return key;
}

describe('运行账本校验与乐观版本', () => {
  it.each(missingFields)('%s 的 put 和 update 都在触碰后端之前拒绝坏数据', async (name, field) => {
    const { ledger, store, root } = await setup();
    const key = keyFor(name);
    const invalid = without(name, field);
    await expect(ledger.put(name, invalid)).rejects.toMatchObject({ code: 'ledger/invalid-record' });
    expect(store.write).not.toHaveBeenCalled();
    if (name === 'reports') await ledger.transaction(tx => tx.writeReport(reportMessage, rows.reports));
    else await ledger.put(name, rows[name]);
    expect(ledger.get(name, key)).toEqual(rows[name]);
    store.write.mockClear();
    await expect(ledger.update(name, key, () => invalid)).rejects.toMatchObject({ code: 'ledger/invalid-record' });
    expect(store.write).not.toHaveBeenCalled();
    expect(ledger.list(name)).toEqual([rows[name]]);
    await ledger.close();
    const reopened = await RunLedger.open(openStore(root).storage);
    expect(reopened.get(name, key)).toEqual(rows[name]);
    await reopened.close();
  });

  it('同一任务的两个旧版本请求只有第一个成功，第二个不执行变换', async () => {
    const { ledger } = await setup();
    await ledger.put('tasks', rows.tasks, 'missing');
    const first = ledger.update('tasks', taskId, row => ({ ...row, taskVersion: 2, title: '新版' }), 1);
    const staleChange = vi.fn(() => ({ ...rows.tasks, taskVersion: 2 }));
    const second = ledger.update('tasks', taskId, staleChange, 1);
    const settled = await Promise.allSettled([first, second]);
    expect(settled).toMatchObject([
      { status: 'fulfilled', value: { taskVersion: 2, title: '新版' } },
      { status: 'rejected', reason: { code: 'task/version-conflict' } },
    ]);
    expect(staleChange).not.toHaveBeenCalled();
    expect(ledger.get('tasks', taskId)?.title).toBe('新版');
  });

  it('拒绝修改主键，拒绝覆盖已有记录的创建条件，并且读写副本互相隔离', async () => {
    const { ledger, store } = await setup();
    const task = { ...rows.tasks, acceptance: ['校验交付'] };
    const saved = await ledger.put('tasks', task);
    store.write.mockClear();
    task.acceptance.push('修改输入');
    saved.acceptance.push('修改返回');
    ledger.get('tasks', taskId)?.acceptance.push('修改查询');
    await expect(ledger.update('tasks', taskId, row => ({ ...row, taskId: '另一个' }))).rejects
      .toMatchObject({ code: 'ledger/invalid-transaction' });
    await expect(ledger.put('tasks', task, 'missing')).rejects.toMatchObject({ code: 'task/version-conflict' });
    expect(store.write).not.toHaveBeenCalled();
    expect(ledger.get('tasks', taskId)?.acceptance).toEqual(['校验交付']);
  });

  it('读取缺少产物表的旧版账本，保留旧任务并按 attempt 校验新产物版本', async () => {
    const { root, ledger } = await setup();
    await ledger.put('tasks', rows.tasks);
    await ledger.close();
    const file = join(root, 'multiagent_room.json');
    const stored = JSON.parse(await readFile(file, 'utf8')) as { unit: { version: number }; tables: Record<string, unknown> };
    expect(stored.unit.version).toBe(1);
    delete stored.tables.artifacts;
    await writeFile(file, JSON.stringify(stored));
    const upgraded = await RunLedger.open(openStore(root).storage);
    expect(upgraded.list('artifacts')).toEqual([]);
    expect(upgraded.get('tasks', taskId)).toEqual(rows.tasks);
    const { artifactId, attempt } = rows.artifacts;
    await upgraded.put('artifacts', rows.artifacts, 'missing');
    await expect(upgraded.update('artifacts', artifactId, row => row, attempt - 1)).rejects
      .toMatchObject({ code: 'ledger/version-conflict' });
    const updated = await upgraded.update('artifacts', artifactId, row => ({ ...row, role: '交付' }), attempt);
    await upgraded.close();
    const reopened = await RunLedger.open(openStore(root).storage);
    expect(reopened.get('tasks', taskId)).toEqual(rows.tasks);
    expect(reopened.get('artifacts', artifactId)).toEqual(updated);
    await reopened.close();
  });

  it('注册正确域名和十五表，并拒绝不兼容的磁盘版本', async () => {
    const { root, ledger } = await setup();
    expect(ledgerDomainSpec.name).toBe('multiagent_room');
    expect(Object.keys(ledgerDomainSpec.tables).sort()).toEqual(Object.keys(tableSchemas).sort());
    await ledger.put('tasks', rows.tasks);
    await ledger.close();
    const file = join(root, 'multiagent_room.json');
    const stored = JSON.parse(await readFile(file, 'utf8')) as { unit: { version: number } };
    stored.unit.version = ledgerDomainSpec.version + 1;
    await writeFile(file, JSON.stringify(stored));
    await expect(RunLedger.open(openStore(root).storage)).rejects.toMatchObject({ code: 'version-mismatch' });
  });

  it('启动时拒绝磁盘中损坏的业务行或待补齐日志', async () => {
    const { root, ledger } = await setup();
    await ledger.put('tasks', rows.tasks);
    await ledger.close();
    const file = join(root, 'multiagent_room.json');
    const payload = await readFile(file, 'utf8');
    const stored = JSON.parse(payload) as { tables: { tasks: Record<string, unknown> } };
    stored.tables.tasks[taskId] = without('tasks', 'taskVersion');
    await writeFile(file, JSON.stringify(stored));
    await expect(RunLedger.open(openStore(root).storage)).rejects.toMatchObject({ code: 'invalid-record' });
    await writeFile(file, JSON.stringify({
      ...JSON.parse(payload) as object,
      global: { intents: [], pending: [{ table: 'tasks', key: taskId, before: rows.tasks, after: {} }] },
    }));
    await expect(RunLedger.open(openStore(root).storage)).rejects.toMatchObject({ code: 'invalid-record' });
  });
});

interface TransactionCase {
  name: string;
  seed?: (ledger: RunLedger) => Promise<unknown>;
  stage(tx: LedgerTransaction): unknown;
  changes: LedgerChange[];
  before: unknown[];
  after: unknown[];
}

const transactions: TransactionCase[] = [
  {
    name: '消息和分配的序号', stage: tx => tx.enqueueMessage(message('notice-1')),
    changes: [{ table: 'mailbox', key: 'notice-1' }], before: [undefined],
    after: [{ ...message('notice-1'), sequenceNo: 1 }],
  },
  {
    name: '任务和指派消息', seed: ledger => ledger.put('tasks', rows.tasks),
    stage: tx => tx.writeTaskAssignment(assignedTask, assignment, 1),
    changes: [{ table: 'tasks', key: taskId }, { table: 'mailbox', key: assignment.messageId }],
    before: [rows.tasks, undefined], after: [assignedTask, { ...assignment, sequenceNo: 1 }],
  },
  {
    name: '汇报消息和同编号索引', stage: tx => tx.writeReport(reportMessage, rows.reports),
    changes: [{ table: 'reports', key: rows.reports.reportId }, { table: 'mailbox', key: rows.reports.reportId }],
    before: [undefined, undefined], after: [rows.reports, { ...reportMessage, sequenceNo: 1 }],
  },
  {
    name: '计划、审批和运行的待批指针', seed: ledger => ledger.put('runs', rows.runs),
    stage: tx => tx.writePlanSubmission(rows.plans, rows.approvals, pendingRun, 1),
    changes: [{ table: 'plans', key: rows.plans.planId }, { table: 'approvals', key: rows.approvals.approvalId },
      { table: 'runs', key: runId }],
    before: [undefined, undefined, rows.runs], after: [rows.plans, rows.approvals, pendingRun],
  },
];

const interruptionCases = transactions.flatMap(scenario =>
  Array.from({ length: scenario.changes.length + 1 }, (_, step) => ({ name: scenario.name, step: step + 1, scenario })),
);

function readGroup(ledger: RunLedger, scenario: TransactionCase) {
  return scenario.changes.map(({ table, key }) => ledger.get(table, key));
}

function readLists(ledger: RunLedger, scenario: TransactionCase) {
  return scenario.changes.map(({ table }) => ledger.list(table));
}

function expectedLists(records: unknown[]) {
  return records.map(record => record === undefined ? [] : [record]);
}

describe('联合提交中断与补齐', () => {
  it.each(interruptionCases)('$name 在第 $step 次原子写之后中断，重开前后均只读到完整提交', async ({ scenario, step }) => {
    const { root, ledger, store } = await setup();
    await scenario.seed?.(ledger);
    const listener = vi.fn();
    ledger.subscribe(listener);
    const intermediate: { point: unknown[]; list: unknown[][] }[] = [];
    store.emit.mockImplementation(() => {
      intermediate.push({ point: readGroup(ledger, scenario), list: readLists(ledger, scenario) });
    });
    store.failAt(step, 'after');
    await expect(ledger.transaction(scenario.stage)).rejects.toThrow('模拟进程中断');
    expect(intermediate).toEqual(Array.from({ length: step - 1 }, () => ({
      point: scenario.before, list: expectedLists(scenario.before),
    })));
    expect(readGroup(ledger, scenario)).toEqual(scenario.before);
    expect(readLists(ledger, scenario)).toEqual(expectedLists(scenario.before));
    expect(listener).not.toHaveBeenCalled();
    await expect(ledger.recover()).rejects.toMatchObject({ code: 'ledger/reopen-required' });
    await ledger.close();

    const restarted = openStore(root);
    const reopened = await RunLedger.open(restarted.storage);
    expect(readGroup(reopened, scenario)).toEqual(scenario.before);
    expect(readLists(reopened, scenario)).toEqual(expectedLists(scenario.before));
    await expect(reopened.transaction(scenario.stage)).rejects.toMatchObject({ code: 'ledger/invalid-transaction' });
    const notification = vi.fn();
    reopened.subscribe(changes => notification(changes, readGroup(reopened, scenario)));
    await reopened.recover();
    await reopened.recover();
    expect(readLists(reopened, scenario)).toEqual(expectedLists(scenario.after));
    expect(notification).toHaveBeenCalledExactlyOnceWith(scenario.changes, scenario.after);
    await reopened.close();

    const clean = await RunLedger.open(openStore(root).storage);
    expect(readGroup(clean, scenario)).toEqual(scenario.after);
    const duplicate = vi.fn();
    clean.subscribe(duplicate);
    await clean.recover();
    expect(duplicate).not.toHaveBeenCalled();
    await clean.close();
  });

  it('第一笔持久日志未落盘时不消耗消息序号', async () => {
    const { root, ledger, store } = await setup();
    store.failAt(1, 'before');
    await expect(ledger.transaction(tx => tx.enqueueMessage(message('lost')))).rejects.toThrow('模拟进程中断');
    await ledger.close();
    const reopened = await RunLedger.open(openStore(root).storage);
    await reopened.recover();
    expect(reopened.list('mailbox')).toEqual([]);
    expect(await reopened.transaction(tx => tx.enqueueMessage(message('first')))).toMatchObject({ sequenceNo: 1 });
  });

  it('提交标记已落盘但返回失败时，重开直接读到完整结果', async () => {
    const { root, ledger, store } = await setup();
    const listener = vi.fn();
    ledger.subscribe(listener);
    store.failAt(4, 'after');
    await expect(ledger.transaction(tx => tx.writeReport(reportMessage, rows.reports))).rejects.toThrow('模拟进程中断');
    expect(ledger.get('reports', rows.reports.reportId)).toBeUndefined();
    expect(listener).not.toHaveBeenCalled();
    await ledger.close();
    const reopened = await RunLedger.open(openStore(root).storage);
    const notify = vi.fn();
    reopened.subscribe(notify);
    await reopened.recover();
    expect(reopened.get('reports', rows.reports.reportId)).toEqual(rows.reports);
    expect(reopened.get('mailbox', rows.reports.reportId)).toEqual({ ...reportMessage, sequenceNo: 1 });
    expect(notify).not.toHaveBeenCalled();
  });

  it('第二次补齐再中断时仍可重开补齐，期间没有半条汇报', async () => {
    const { root, ledger, store } = await setup();
    store.failAt(2, 'after');
    await expect(ledger.transaction(tx => tx.writeReport(reportMessage, rows.reports))).rejects.toThrow('模拟进程中断');
    await ledger.close();
    const repairing = openStore(root);
    const reopened = await RunLedger.open(repairing.storage);
    repairing.failAt(2, 'after');
    await expect(reopened.recover()).rejects.toThrow('模拟进程中断');
    expect(reopened.list('reports')).toEqual([]);
    expect(reopened.list('mailbox')).toEqual([]);
    await reopened.close();
    const clean = await RunLedger.open(openStore(root).storage);
    await clean.recover();
    expect(clean.list('reports')).toEqual([rows.reports]);
    expect(clean.list('mailbox')).toEqual([{ ...reportMessage, sequenceNo: 1 }]);
  });

  it('校验失败会撤销整组待写记录，拒绝缺少投影或关联错误的联合写入', async () => {
    const { ledger, store } = await setup();
    await ledger.put('runs', rows.runs);
    store.write.mockClear();
    await expect(ledger.transaction(tx => tx.enqueueMessage(reportMessage))).rejects
      .toMatchObject({ code: 'ledger/invalid-transaction' });
    await expect(ledger.put('reports', rows.reports)).rejects.toMatchObject({ code: 'ledger/invalid-transaction' });
    await expect(ledger.transaction(tx => tx.writeReport(reportMessage, { ...rows.reports, hasReworkRequest: false })))
      .rejects.toMatchObject({ code: 'ledger/invalid-transaction' });
    await expect(ledger.transaction(tx => tx.writeTaskAssignment(assignedTask, { ...assignment, taskVersion: 1 }, 1)))
      .rejects.toMatchObject({ code: 'ledger/invalid-transaction' });
    await expect(ledger.transaction(tx => tx.writePlanSubmission(rows.plans, rows.approvals, pendingRun, 0)))
      .rejects.toMatchObject({ code: 'ledger/version-conflict' });
    await expect(ledger.transaction(tx => tx.writePlanSubmission(rows.plans, rows.approvals,
      { ...pendingRun, currentPlanId: rows.plans.planId }, 1))).rejects.toMatchObject({ code: 'ledger/invalid-transaction' });
    expect(store.write).not.toHaveBeenCalled();
    expect(ledger.get('runs', runId)).toEqual(rows.runs);
    expect(ledger.list('plans')).toEqual([]);
    expect(ledger.list('approvals')).toEqual([]);
    expect(ledger.list('reports')).toEqual([]);
    expect(ledger.list('mailbox')).toEqual([]);
  });

  it('调用方捕获联合操作的校验错误后，仍不能提交已暂存的半套数据', async () => {
    const { ledger, store } = await setup();
    await ledger.put('tasks', rows.tasks);
    await ledger.transaction(tx => tx.enqueueMessage(message(assignment.messageId)));
    store.write.mockClear();
    await expect(ledger.transaction(tx => {
      expect(() => tx.writeTaskAssignment(assignedTask, assignment, 1)).toThrow();
    })).rejects.toMatchObject({ code: 'ledger/version-conflict' });
    expect(store.write).not.toHaveBeenCalled();
    expect(ledger.get('tasks', taskId)).toEqual(rows.tasks);
    expect(ledger.get('mailbox', assignment.messageId)?.kind).toBe('notice');
  });

  it('通知可读取整组数据，监听器异常与取消订阅不影响提交', async () => {
    const { root, ledger: initial } = await setup();
    await initial.close();
    const observerError = vi.fn();
    const ledger = await RunLedger.open(openStore(root).storage, observerError);
    ledger.subscribe(() => { throw new Error('监听器报错'); });
    const listener = vi.fn();
    const unsubscribe = ledger.subscribe(() => listener(ledger.list('reports').length, ledger.list('mailbox').length));
    await ledger.transaction(tx => tx.writeReport(reportMessage, rows.reports));
    expect(listener).toHaveBeenCalledExactlyOnceWith(1, 1);
    expect(observerError).toHaveBeenCalledTimes(1);
    unsubscribe();
    await ledger.update('reports', rows.reports.reportId, row => ({ ...row, readAt: now, readBy: 'user' }));
    expect(listener).toHaveBeenCalledTimes(1);
    expect(ledger.get('mailbox', rows.reports.reportId)?.status).toBe('queued');
  });
});

it('并发按发送会话与目标独立编号，重开继续最大号且更新回执时保留序号', async () => {
  const { ledger, root } = await setup();
  const messages = await Promise.all(Array.from({ length: 5 }, (_, i) =>
    ledger.transaction(tx => tx.enqueueMessage(message(`notice-${i}`))),
  ));
  expect(messages.map(entry => entry.sequenceNo)).toEqual([1, 2, 3, 4, 5]);
  const separate = await ledger.transaction(tx => [
    tx.enqueueMessage(message('different-target', { to: 'other', targetId: 'other' })),
    tx.enqueueMessage(message('different-sender', { senderSessionId: 'other-session' })),
    tx.enqueueMessage(message('same-pair-6')), tx.enqueueMessage(message('same-pair-7')),
  ]);
  expect(separate.map(entry => entry.sequenceNo)).toEqual([1, 1, 6, 7]);
  await ledger.close();
  const reopened = await RunLedger.open(openStore(root).storage);
  const later = await reopened.transaction(tx => tx.enqueueMessage(message('later')));
  expect(later.sequenceNo).toBe(8);
  await expect(reopened.update('mailbox', later.messageId, row => ({ ...row, sequenceNo: 1 })))
    .rejects.toMatchObject({ code: 'ledger/invalid-transaction' });
  await expect(reopened.put('mailbox', { ...later, messageId: '绕过序号' })).rejects
    .toMatchObject({ code: 'ledger/invalid-transaction' });
  const delivered: MailboxRecord = await reopened.update('mailbox', later.messageId, row => ({ ...row, status: 'delivered' }));
  expect(delivered).toMatchObject({ status: 'delivered', sequenceNo: 8 });
});

it.each(['creating', 'deleting', 'stopping'] as const)('%s 操作并发只允许执行一次，重启仍保留意图与终态', async action => {
  const { ledger, root } = await setup();
  const request = { key: `${action}-1`, targetId: agentId, action };
  const effect = vi.fn();
  await Promise.all([request, request].map(async input => {
    if (!(await ledger.beginIntent(input)).replay) effect();
  }));
  expect(effect).toHaveBeenCalledTimes(1);
  await ledger.close();
  const reopened = await RunLedger.open(openStore(root).storage);
  expect(reopened.listPendingIntents()).toEqual([{ ...request, status: 'pending' }]);
  expect(await reopened.beginIntent(request)).toEqual({ intent: { ...request, status: 'pending' }, replay: true });
  await expect(reopened.beginIntent({ ...request, targetId: 'wrong' })).rejects.toMatchObject({ code: 'ledger/intent-conflict' });
  expect(await reopened.finishIntent(request.key)).toEqual({ ...request, status: 'completed' });
  expect(await reopened.finishIntent(request.key)).toEqual({ ...request, status: 'completed' });
  await reopened.close();
  const finished = await RunLedger.open(openStore(root).storage);
  expect(finished.listPendingIntents()).toEqual([]);
  expect(await finished.beginIntent(request)).toEqual({ intent: { ...request, status: 'completed' }, replay: true });
});

it('Host 等账本补齐后才发布服务，卸载会关闭域并允许重新打开', async () => {
  const { ledger, root, store } = await setup();
  store.failAt(2, 'after');
  await expect(ledger.transaction(tx => tx.writeReport(reportMessage, rows.reports))).rejects.toThrow('模拟进程中断');
  await ledger.close();
  const restarted = openStore(root);
  const disposers: (() => Promise<void>)[] = [];
  const provide = vi.fn((name: string, active: RunLedger) => {
    expect(name).toBe('multiagentRoomLedger');
    expect(active.list('reports')).toEqual([rows.reports]);
    expect(active.list('mailbox')).toHaveLength(1);
  });
  expect(inject).toEqual(['storageDomain']);
  await apply({
    storageDomain: restarted.storage, logger: { warn: restarted.warn }, provide,
    effect: setupEffect => disposers.push(setupEffect()),
  });
  expect(provide).toHaveBeenCalledTimes(1);
  expect(disposers).toHaveLength(1);
  await Promise.all(disposers.map(dispose => dispose()));
  const reopened = await RunLedger.open(restarted.storage);
  expect(reopened.list('reports')).toEqual([rows.reports]);
});
