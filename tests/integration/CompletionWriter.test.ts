import { execFileSync } from 'node:child_process';
import { provisionTree } from '../../src/domain/GitWorktrees';
import { createHash } from 'node:crypto';
import { link, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { artifactObjectPath, verifyArtifact } from '../../src/domain/ArtifactRegistry';
import { deliverTreeInputs, verifyArchivedOutput } from '../../src/domain/CompletionWriter';
import { ExecutionGraph } from '../../src/domain/TaskManager';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain';
import { JsonStorageBackend } from '@deepseek-ai/dsh-storage-json';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CompletionWriter, TaskManager } from '../../src/domain';
import type { TaskActor } from '../../src/domain';
import { RunLedger } from '../../src/storage';
import type { LedgerTableName } from '../../src/storage';
import { tableSchemas } from '../../src/types';
import type { AgentRecord, CheckpointRecord, PipelineNode, PipelineStepRecord, RoomRecord, RunRecord, TaskRecord } from '../../src/types';

type NodeResult = Parameters<CompletionWriter['writeNodeResult']>[2];
type StageApproval = NonNullable<ConstructorParameters<typeof CompletionWriter>[0]['stageNodeApproval']>;

const scope = { roomId: 'room', runId: 'run' };
const now = 1_800_000_000_000;
const taskId = 'delivery-task';
const downstreamId = 'review-task';
const turn = 'claimed-turn';
const report = { path: 'deliverables/report.txt', role: 'report' };
const cleanups: (() => Promise<void>)[] = [];

const model = (agentId = 'writer', senderTurn = turn): TaskActor => ({ source: 'model', agentId, senderTurn });
const result = (overrides: Partial<NodeResult> = {}): NodeResult => ({
  taskId, taskVersion: 2, attempt: 2, status: 'completed', summary: '已完成交付', artifacts: [], payload: {}, ...overrides,
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function member(agentId: string, overrides: Partial<AgentRecord> = {}): AgentRecord {
  return {
    agentId, roomId: scope.roomId, sessionId: `${agentId}-session`, name: agentId, role: '交付',
    lifecycle: 'resident', inRoster: true, status: 'active', promptProfile: {}, provider: 'channel', model: 'model',
    tools: {}, skills: [], exitGate: 'none', ...overrides,
  };
}

function runningTask(id = taskId, overrides: Partial<TaskRecord> = {}): TaskRecord {
  return {
    ...scope, taskId: id, taskVersion: 2, attempt: 2, retryCount: 0, reworkCount: 0, status: 'running',
    assigneeId: 'writer', claimedTurn: turn, title: '交付验收单', objective: '记录验收证据',
    acceptance: [], writeScope: ['deliverables'], dependsOn: [], priority: 'normal', createdBy: 'root',
    createdAt: now - 100, updatedAt: now - 10, ...overrides,
  };
}

function checkpoint(subjectId = taskId, overrides: Partial<CheckpointRecord> = {}): CheckpointRecord {
  return {
    checkpointId: `${subjectId}-checkpoint`, runId: scope.runId, subjectType: 'task', subjectId,
    attempt: 2, status: 'running', lastEventSeq: 7, createdAt: now - 10, ...overrides,
  };
}

async function setup(mode: RoomRecord['mode'] = 'supervisor', exitGate: AgentRecord['exitGate'] = 'none', isolated = false) {
  const temp = await mkdtemp(join(tmpdir(), 'room-completion-'));
  cleanups.push(() => rm(temp, { force: true, recursive: true }));
  const workspace = isolated ? join(temp, 'repo') : temp;
  if (isolated) {
    await mkdir(workspace);
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)));
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args], { cwd: workspace, env });
    git('init', '-q', '-b', 'main');
    git('commit', '-q', '--allow-empty', '-m', 'fixture');
  }
  const durableWrite = vi.fn();
  let recordsUntilFailure = 0;
  const openLedger = async () => {
    const backend = new JsonStorageBackend(join(workspace, 'ledger'));
    cleanups.push(() => backend.close());
    const open: JsonStorageBackend['kv']['open'] = async descriptor => {
      const store = await backend.kv.open(descriptor);
      const putRecord = store.putRecord.bind(store);
      const setGlobal = store.setGlobal.bind(store);
      store.putRecord = async (table, key, value) => {
        durableWrite();
        if (recordsUntilFailure > 0 && --recordsUntilFailure === 0) throw new Error('模拟第二条业务记录落盘中断');
        await putRecord(table, key, value);
      };
      store.setGlobal = async value => {
        durableWrite();
        await setGlobal(value);
      };
      return store;
    };
    const context = { emit: vi.fn(), logger: { warn: vi.fn() }, storage: { backend: { get: () => ({ kv: { open } }) } } };
    const facility = new DomainFacility(context as unknown as ConstructorParameters<typeof DomainFacility>[0], { backend: 'json' });
    const ledger = await RunLedger.open(facility);
    cleanups.push(() => ledger.close());
    return ledger;
  };
  const ledger = await openLedger();
  const room: RoomRecord = {
    roomId: scope.roomId, mode, title: '交付房间', status: 'active', lastEventSeq: 8,
    configSnapshot: { configVersion: 1, workingDirectory: workspace, ...(isolated && { gitWorktrees: true }), executionMode: 'autonomous' },
    budget: { limit: 1000, policy: 'alert' }, createdAt: now - 100, updatedAt: now - 10,
  };
  const run: RunRecord = {
    ...scope, mode, status: 'running', configVersion: 1, planVersion: 0, activeGateCount: 0, updatedAt: now - 10,
  };
  await ledger.transaction(tx => {
    tx.put('rooms', room);
    tx.put('runs', run);
    tx.put('agents', member('root'));
    tx.put('agents', member('writer', { parentAgentId: 'root', exitGate }));
    tx.put('agents', member('reviewer', { parentAgentId: 'root' }));
  });
  const appendAssignment = vi.fn((): never => { throw new Error('节点结果阶段不可提前派发任务'); });
  let id = 0;
  const makeWriter = (store = ledger, stageNodeApproval?: StageApproval) => new CompletionWriter({
    ledger: store, tasks: new TaskManager({ ledger: store, appendAssignment, now: () => now }),
    now: () => now, newId: () => `completion-${++id}`, ...(stageNodeApproval ? { stageNodeApproval } : {}),
  });
  const putFile = async (path: string, data: string) => {
    const target = join(workspace, path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, data);
  };
  return {
    ledger, openLedger, workspace, room, run, durableWrite, makeWriter, putFile, appendAssignment,
    interruptCommit() { recordsUntilFailure = 2; },
  };
}

async function setupTask(options: { task?: Partial<TaskRecord>; downstream?: boolean; gate?: AgentRecord['exitGate'] } = {}) {
  const s = await setup('supervisor', options.gate);
  await s.ledger.transaction(tx => {
    tx.put('tasks', runningTask(taskId, options.task));
    tx.put('checkpoints', checkpoint());
    if (options.downstream) {
      const { claimedTurn: _claimedTurn, ...next } = runningTask(downstreamId, {
        assigneeId: 'reviewer', status: 'pending', attempt: 1, taskVersion: 1, dependsOn: [taskId],
      });
      tx.put('tasks', next);
    }
  });
  s.durableWrite.mockClear();
  return s;
}

function committed(ledger: RunLedger) {
  const tables = Object.keys(tableSchemas) as LedgerTableName[];
  return Object.fromEntries(tables.map(table => [table, ledger.list(table)]));
}

const stageApproval: StageApproval = (tx, facts) => {
  tx.put('approvals', {
    ...facts.scope, approvalId: 'node-approval', gateType: 'node_exit', subjectType: 'agent', subjectId: facts.agentId,
    ...(facts.subjectType === 'task' ? { taskId: facts.subjectId } : { pipelineStepId: facts.subjectId }),
    attempt: facts.attempt, outputDigest: facts.outputDigest, downstreamRefs: [...facts.downstreamIds],
    status: 'pending', requestedBy: facts.agentId, createdAt: facts.now,
  });
};

const rejectedReports: { name: string; actor: TaskActor; input: NodeResult; task?: Partial<TaskRecord>; code: string }[] = [
  { name: '错误执行者', actor: model('reviewer'), input: result(), code: 'node/not-assigned' },
  { name: '旧合同版本', actor: model(), input: result({ taskVersion: 1 }), code: 'node/version-conflict' },
  { name: '旧执行次数', actor: model(), input: result({ attempt: 1 }), code: 'node/conflict' },
  { name: '未开工状态', actor: model(), input: result(), task: { status: 'assigned' }, code: 'node/not-running' },
  { name: '旧领取回合', actor: model('writer', 'old-turn'), input: result(), code: 'node/conflict' },
];

async function expectRejected(
  s: Awaited<ReturnType<typeof setup>>, actor: TaskActor, input: NodeResult, code: string | RegExp,
) {
  const writer = s.makeWriter();
  const before = committed(s.ledger);
  const error = { code: typeof code === 'string' ? code : expect.stringMatching(code) };
  expect(() => writer.lookupNodeResult(scope, actor, input)).toThrow(expect.objectContaining(error));
  await expect(writer.writeNodeResult(scope, actor, input)).rejects.toMatchObject(error);
  expect(committed(s.ledger)).toEqual(before);
  expect(s.durableWrite).not.toHaveBeenCalled();
}

describe('2.7 工作区内容寻址产物库', () => {
  it('多块同内容只存一个对象，逐源登记，重放不读源，双份证据独立核验', async () => {
    const s = await setupTask();
    const text = '跨块完整性'.repeat(120_000);
    const second = { path: 'second.txt' };
    for (const ref of [report, second]) await s.putFile(ref.path, text);
    const input = result({ artifacts: [report, second] });
    const writer = s.makeWriter();
    await writer.writeNodeResult(scope, model(), input);
    const rows = s.ledger.list('artifacts');
    expect(rows).toHaveLength(2);
    const hash = createHash('sha256').update(text).digest('hex');
    const object = join(s.workspace, artifactObjectPath(hash));
    expect(await readdir(dirname(dirname(object)))).toEqual([hash]);
    for (const row of rows) {
      expect(row).toMatchObject({ ...scope, subjectType: 'task', subjectId: taskId, attempt: 2, sha256: hash,
        size: Buffer.byteLength(text), createdAt: now });
      await expect(verifyArtifact(s.workspace, row)).resolves.toBe('verified');
    }
    await rm(join(s.workspace, report.path));
    await expect(writer.writeNodeResult(scope, model(), input)).resolves.toMatchObject({ replay: true });
    expect(s.ledger.list('artifacts')).toEqual(rows);
    const graph = new ExecutionGraph(s.ledger, scope);
    const verify = () => verifyArchivedOutput(graph, graph.require(taskId));
    expect(verify()).toBe(true);
    const row = rows[0]!;
    await expect(verifyArtifact(s.workspace, { ...row, historyPath: '../outside' })).resolves.toBe('corrupt');
    await writeFile(object, text.slice(0, -1) + '改');
    expect(verify()).toBe(false);
    await expect(verifyArtifact(s.workspace, row)).resolves.toBe('corrupt');
    expect((await readFile(join(s.workspace, row.historyPath), 'utf8')) === text).toBe(true);
    await writeFile(object, text);
    await s.putFile(row.historyPath, 'tampered');
    await expect(verifyArtifact(s.workspace, row)).resolves.toBe('corrupt');
    await expect(verifyArtifact(s.workspace, rows[1]!)).resolves.toBe('verified');
    expect(verify()).toBe(false);
    await rm(object);
    await expect(verifyArtifact(s.workspace, rows[1]!)).resolves.toBe('missing');
    await link(join(s.workspace, rows[1]!.historyPath), object);
    await expect(verifyArtifact(s.workspace, rows[1]!)).resolves.toBe('corrupt');
  });

  it('损坏对象禁止覆盖，失败不提交账本，删除坏对象后可复用既有历史重提', async () => {
    const s = await setupTask();
    const path = artifactObjectPath(createHash('sha256').update('good').digest('hex'));
    await s.putFile(report.path, 'good');
    await s.putFile(path, 'evil');
    const submit = () => s.makeWriter().writeNodeResult(scope, model(), result({ artifacts: [report] }));
    const before = committed(s.ledger);
    await expect(submit()).rejects.toMatchObject({ code: 'node/artifact-invalid' });
    expect(committed(s.ledger)).toEqual(before);
    expect(await readFile(join(s.workspace, path), 'utf8')).toBe('evil');
    await rm(dirname(join(s.workspace, path)), { recursive: true });
    await expect(submit()).resolves.toMatchObject({ accepted: true });
    expect(s.ledger.list('artifacts')).toHaveLength(1);
  });

  it('人工复核不可把损坏的历史副本当作新源重新登记，同一源返工按 attempt 保留版本', async () => {
    const s = await setupTask();
    const writer = s.makeWriter();
    await s.putFile(report.path, 'v2');
    await writer.writeNodeResult(scope, model(), result({ artifacts: [report] }));
    const row = s.ledger.list('artifacts')[0]!;
    await s.ledger.update('tasks', taskId, task => ({ ...task, status: 'needs_review' }));
    await s.putFile(row.historyPath, 'xx');
    const before = committed(s.ledger);
    await expect(writer.completeManually(scope, { source: 'user', userId: 'reviewer' }, {
      taskId, artifactsConfirmed: true, completionNote: '已核验',
    })).rejects.toMatchObject({ code: 'node/artifact-invalid' });
    expect(committed(s.ledger)).toEqual(before);
    await s.ledger.transaction(tx => {
      tx.put('tasks', runningTask(taskId, { attempt: 3, claimedTurn: 'retry' }));
      tx.put('checkpoints', checkpoint(taskId, { checkpointId: 'retry-checkpoint', attempt: 3 }));
    });
    await s.putFile(report.path, 'v3');
    await writer.writeNodeResult(scope, model('writer', 'retry'), result({ attempt: 3, artifacts: [report] }));
    const versions = s.ledger.list('artifacts').sort((a, b) => a.attempt - b.attempt);
    expect(versions).toMatchObject([row, { attempt: 3, source: report.path }]);
    await expect(verifyArtifact(s.workspace, versions[1]!)).resolves.toBe('verified');
  });

  it('拒绝通过目录链接在工作区之外创建内容对象', async () => {
    const s = await setupTask();
    const other = await mkdtemp(join(tmpdir(), 'room-external-'));
    cleanups.push(() => rm(other, { recursive: true, force: true }));
    await s.putFile(report.path, 'safe');
    await mkdir(join(s.workspace, '.multiagent'), { recursive: true });
    await symlink(other, join(s.workspace, '.multiagent/registry'), 'junction');
    await expect(s.makeWriter().writeNodeResult(scope, model(), result({ artifacts: [report] })))
      .rejects.toMatchObject({ code: 'node/artifact-invalid' });
    expect(await readdir(other)).toEqual([]);
    expect(s.ledger.list('artifacts')).toEqual([]);
  });
});

describe('Task 5.2 节点结果与联合写入', () => {
  it.each(rejectedReports)('拒绝$name，未知结果查询和直接上报均不写盘', async ({ actor, input, task, code }) => {
    const s = await setupTask(task ? { task } : {});
    await expectRejected(s, actor, input, code);
  });

  it('另一运行的任务和未物化计划中的任务均不能上报或获准重提', async () => {
    const s = await setupTask({ task: { planId: 'pending-tree', planVersion: 1, planLocalId: 'unpublished' } });
    await s.ledger.transaction(tx => {
      tx.put('runs', { ...s.run, runId: 'old-run' });
      tx.put('tasks', runningTask('old-task', { runId: 'old-run' }));
      tx.put('runs', { ...s.run, planVersion: 1, currentPlanId: 'pending-tree' });
      tx.put('plans', {
        runId: scope.runId, planId: 'pending-tree', status: 'approved', materializeStatus: 'running', planVersion: 1,
        summary: '生成任务树', content: { tasks: [] }, digest: 'tree-digest', submittedBy: 'root',
        createdAt: now - 100, submittedAt: now - 100,
      });
    });
    s.durableWrite.mockClear();
    await expectRejected(s, model(), result({ taskId: 'old-task' }), /^node\//);
    await expectRejected(s, model(), result(), /^node\//);
  });

  it('名单外已绑定的临时执行者可以提交本任务，不能提交别的任务', async () => {
    const temporary = member('temporary', { parentAgentId: 'root', lifecycle: 'temporary', inRoster: false, currentTaskId: taskId });
    const s = await setupTask({ task: {
      assigneeId: temporary.agentId, execution: 'temporary-agent', temporaryParentAgentId: 'root', temporaryRolePrompt: '生成临时报告',
    } });
    await s.ledger.transaction(tx => {
      tx.put('agents', temporary);
      tx.put('tasks', runningTask('other-task'));
    });
    s.durableWrite.mockClear();
    const actor = model(temporary.agentId);
    await expectRejected(s, actor, result({ taskId: 'other-task' }), 'node/not-assigned');
    const writer = s.makeWriter();
    expect(writer.lookupNodeResult(scope, actor, result())).toEqual({ accepted: false, canResubmit: true });
    expect(s.durableWrite).not.toHaveBeenCalled();
    await expect(writer.writeNodeResult(scope, actor, result())).resolves.toMatchObject({ accepted: true, taskId, status: 'completed' });
    expect(s.ledger.list('mailbox')).toMatchObject([{ kind: 'node_result', from: temporary.agentId, taskId }]);
    expect(s.ledger.get('tasks', 'other-task')?.status).toBe('running');
  });

  it('提交一次即能回放相同结果，兼容嵌套对象键序并拒绝内容或状态冲突', async () => {
    const s = await setupTask({ downstream: true, gate: 'user' });
    await s.putFile(report.path, '已通过验收');
    const stage = vi.fn(stageApproval);
    const writer = s.makeWriter(s.ledger, stage);
    const notes = '已人工核对数据';
    const input = result({ artifacts: [report], payload: { info: { b: 2, a: 1 }, verdict: true }, notes });
    const reordered = result({ notes, payload: { verdict: true, info: { a: 1, b: 2 } },
      artifacts: [{ role: report.role, path: report.path }] });
    const past = checkpoint(taskId, { checkpointId: 'previous-attempt', attempt: 1, status: 'failed' });
    await s.ledger.put('checkpoints', past);
    const observed = vi.fn(() => committed(s.ledger));
    s.ledger.subscribe(() => { observed(); });

    const originalResult = await writer.writeNodeResult(scope, model(), input);
    expect(originalResult).toMatchObject({ accepted: true, taskId, status: 'completed' });
    expect(observed).toHaveBeenCalledTimes(1);
    const task = s.ledger.get('tasks', taskId);
    expect(task).toMatchObject({ status: 'completed', taskVersion: 2, attempt: 2, completionSource: 'node_result',
      inputDigest: expect.any(String), outputDigest: expect.any(String) });
    if (!task?.artifactRef) throw new Error('任务缺少归档产物引用');
    const archivedReport = task.artifactRef;
    expect(archivedReport).toMatch(/^\.multiagent\/artifacts\/run\/delivery-task\/history\/.+\/report\.txt$/);
    expect(stage).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
      scope, subjectType: 'task', subjectId: taskId, attempt: 2, agentId: 'writer', outputDigest: task.outputDigest,
      downstreamIds: [downstreamId], now,
    });
    expect(observed.mock.results[0]?.value).toMatchObject({
      tasks: expect.arrayContaining([expect.objectContaining({ taskId, status: 'completed', artifactRef: archivedReport })]),
      runs: [{ ...scope, status: 'waiting_approval' }],
      mailbox: [{ ...scope, kind: 'node_result', to: 'orchestrator', from: 'writer', status: 'completed',
        taskId, taskVersion: 2, attempt: 2, senderTurn: turn, content: input.summary, artifacts: [{ ...report, path: archivedReport }],
        payload: { status: 'completed', payload: input.payload, notes, outputDigest: task.outputDigest } }],
      checkpoints: expect.arrayContaining([
        past, expect.objectContaining({ subjectType: 'task', subjectId: taskId, attempt: 2, status: 'completed',
          summary: input.summary, artifactRef: archivedReport, outputDigest: task.outputDigest }),
      ]),
      audit: [{ roomId: scope.roomId, actorId: 'writer', targetId: taskId }],
      approvals: [{ approvalId: 'node-approval', taskId, attempt: 2, status: 'pending', outputDigest: task.outputDigest }],
    });
    expect(s.appendAssignment).not.toHaveBeenCalled();

    await rm(join(s.workspace, report.path));
    expect(await readFile(join(s.workspace, archivedReport), 'utf8')).toBe('已通过验收');
    const replay = { accepted: true, replay: true, originalResult };
    const before = committed(s.ledger);
    s.durableWrite.mockClear();
    expect(writer.lookupNodeResult(scope, model(), reordered)).toEqual(replay);
    await expect(writer.writeNodeResult(scope, model(), reordered)).resolves.toEqual(replay);
    const changed = { ...input, summary: '正文已替换' };
    expect(() => writer.lookupNodeResult(scope, model(), changed)).toThrow(expect.objectContaining({ code: 'node/result-mismatch' }));
    await expect(writer.writeNodeResult(scope, model(), changed)).rejects.toMatchObject({ code: 'node/result-mismatch' });
    const anotherStatus = { ...input, status: 'failed' } as const;
    expect(() => writer.lookupNodeResult(scope, model(), anotherStatus)).toThrow(expect.objectContaining({ code: 'node/conflict' }));
    await expect(writer.writeNodeResult(scope, model(), anotherStatus)).rejects.toMatchObject({ code: 'node/conflict' });
    expect(() => writer.lookupNodeResult(scope, model('reviewer'), input)).toThrow(expect.objectContaining({ code: 'node/not-assigned' }));
    expect(committed(s.ledger)).toEqual(before);
    expect(s.durableWrite).not.toHaveBeenCalled();
    expect(observed).toHaveBeenCalledTimes(1);
    expect(stage).toHaveBeenCalledTimes(1);
  });

  it('文件校验失败零写入，同一执行回合补齐产物后可以重提', async () => {
    const s = await setupTask({ downstream: true, gate: 'user' });
    const stage = vi.fn(stageApproval);
    const writer = s.makeWriter(s.ledger, stage);
    const input = result({ artifacts: [report] });
    const before = committed(s.ledger);
    await expect(writer.writeNodeResult(scope, model(), input)).rejects.toMatchObject({ code: 'node/artifact-missing' });
    expect(writer.lookupNodeResult(scope, model(), input)).toEqual({ accepted: false, canResubmit: true });
    expect(committed(s.ledger)).toEqual(before);
    expect(s.durableWrite).not.toHaveBeenCalled();
    expect(stage).not.toHaveBeenCalled();
    await s.putFile(report.path, '补齐交付文件');
    await expect(writer.writeNodeResult(scope, model(), input)).resolves.toMatchObject({ accepted: true, status: 'completed' });
    expect(stage).toHaveBeenCalledTimes(1);
  });

  it.each([['failed', 'failed'], ['blocked', 'stopped']] as const)(
    '上报 %s 写入 %s 检查点，保留执行计数且不触发节点审批', async (status, checkpointStatus) => {
      const s = await setupTask({ downstream: true, gate: 'user' });
      const stage = vi.fn(stageApproval);
      const writer = s.makeWriter(s.ledger, stage);
      const input = result({ status, summary: '缺少上游证据' });
      const originalResult = await writer.writeNodeResult(scope, model(), input);
      expect(originalResult).toEqual({ accepted: true, taskId, status });
      expect(s.ledger.get('tasks', taskId)).toMatchObject({ status, attempt: 2, retryCount: 0, reworkCount: 0 });
      expect(s.ledger.list('checkpoints')).toMatchObject([{ subjectId: taskId, attempt: 2, status: checkpointStatus }]);
      expect(s.ledger.list('mailbox')).toMatchObject([{ kind: 'node_result', to: 'orchestrator', taskId, content: input.summary }]);
      expect(writer.lookupNodeResult(scope, model(), input)).toEqual({ accepted: true, replay: true, originalResult });
      expect(stage).not.toHaveBeenCalled();
      expect(s.ledger.list('approvals')).toEqual([]);
      expect(s.appendAssignment).not.toHaveBeenCalled();
    },
  );

  it('产物指纹随文件内容改变，输入指纹反映依赖，请求摘要单独用于重放', async () => {
    const s = await setupTask();
    await s.ledger.transaction(tx => {
      tx.put('tasks', runningTask('second'));
      tx.put('tasks', runningTask('dependent', { dependsOn: [taskId] }));
    });
    const stage = vi.fn(stageApproval);
    const writer = s.makeWriter(s.ledger, stage);
    const withArtifact = result({ artifacts: [report], payload: { passed: true } });
    await s.putFile(report.path, '同一份产物');
    await writer.writeNodeResult(scope, model(), withArtifact);
    await writer.writeNodeResult(scope, model(), { ...withArtifact, taskId: 'second', summary: '另一种结果描述' });
    await s.putFile(report.path, '相同路径上的新内容');
    await writer.writeNodeResult(scope, model(), { ...withArtifact, taskId: 'dependent' });
    const first = s.ledger.get('tasks', taskId);
    const second = s.ledger.get('tasks', 'second');
    const dependent = s.ledger.get('tasks', 'dependent');
    expect(first).toMatchObject({ inputDigest: expect.any(String), outputDigest: expect.any(String) });
    expect(second?.outputDigest).toBe(first?.outputDigest);
    expect(dependent).toMatchObject({ inputDigest: expect.any(String), outputDigest: expect.any(String) });
    expect(dependent?.inputDigest).not.toBe(first?.inputDigest);
    expect(dependent?.outputDigest).not.toBe(first?.outputDigest);
    expect(writer.lookupNodeResult(scope, model(), withArtifact)).toMatchObject({ accepted: true, replay: true });
    expect(stage).not.toHaveBeenCalled();
  });

  it('审批回调暂存后抛错时整笔写入丢弃，原回合可再次提交', async () => {
    const s = await setupTask({ downstream: true, gate: 'user' });
    const stage = vi.fn(stageApproval).mockImplementationOnce((tx, facts) => {
      stageApproval(tx, facts);
      throw new Error('模拟审批回调中断');
    });
    const writer = s.makeWriter(s.ledger, stage);
    const before = committed(s.ledger);
    const listener = vi.fn();
    s.ledger.subscribe(listener);
    await expect(writer.writeNodeResult(scope, model(), result())).rejects.toThrow('模拟审批回调中断');
    expect(committed(s.ledger)).toEqual(before);
    expect(s.durableWrite).not.toHaveBeenCalled();
    expect(listener).not.toHaveBeenCalled();
    expect(writer.lookupNodeResult(scope, model(), result())).toEqual({ accepted: false, canResubmit: true });
    await expect(writer.writeNodeResult(scope, model(), result())).resolves.toMatchObject({ accepted: true, status: 'completed' });
    expect(listener).toHaveBeenCalledTimes(1);
    expect(s.ledger.list('approvals')).toHaveLength(1);
    expect(s.ledger.list('mailbox')).toHaveLength(1);
  });

  it('第二条业务记录落盘中断后，重开并补齐账本才发布结果和审批', async () => {
    const s = await setupTask({ downstream: true, gate: 'user' });
    const stage = vi.fn(stageApproval);
    const writer = s.makeWriter(s.ledger, stage);
    const listener = vi.fn();
    s.ledger.subscribe(listener);
    const before = committed(s.ledger);
    const input = result();
    s.interruptCommit();
    await expect(writer.writeNodeResult(scope, model(), input)).rejects.toThrow('模拟第二条业务记录落盘中断');
    expect(committed(s.ledger)).toEqual(before);
    expect(listener).not.toHaveBeenCalled();
    await s.ledger.close();

    const reopened = await s.openLedger();
    expect(committed(reopened)).toEqual(before);
    const recovered = vi.fn();
    reopened.subscribe(recovered);
    await reopened.recover();
    await reopened.recover();
    const restoredWriter = s.makeWriter(reopened, stage);
    const replay = restoredWriter.lookupNodeResult(scope, model(), input);
    expect(replay).toMatchObject({ accepted: true, replay: true, originalResult: { accepted: true, taskId, status: 'completed' } });
    await expect(restoredWriter.writeNodeResult(scope, model(), input)).resolves.toEqual(replay);
    expect(recovered).toHaveBeenCalledTimes(1);
    expect(stage).toHaveBeenCalledTimes(1);
    expect(committed(reopened)).toMatchObject({
      tasks: expect.arrayContaining([expect.objectContaining({ taskId, status: 'completed' })]),
      checkpoints: [{ subjectId: taskId, status: 'completed' }],
      mailbox: [{ taskId, kind: 'node_result', to: 'orchestrator', status: 'completed' }],
      audit: [{ targetId: taskId, actorId: 'writer' }],
      approvals: [{ approvalId: 'node-approval', taskId, status: 'pending' }],
    });
  });
});

async function parallelLeaves() {
  const s = await setup('pipeline');
  const ids = ['start', 'left', 'right'];
  await s.ledger.transaction(tx => {
    tx.put('pipelines', { pipelineId: 'pipeline', roomId: scope.roomId,
      nodes: ids.map(nodeId => ({ nodeId, role: '执行', inputContract: {}, outputContract: {}, completionCriteria: '交付' })),
      edges: [{ from: 'start', to: 'left' }, { from: 'start', to: 'right' }],
      agentBindings: { start: 'root', left: 'writer', right: 'reviewer' } });
    tx.put('pipeline_runs', { ...scope, pipelineId: 'pipeline', status: 'running', currentStepId: 'left', params: {}, updatedAt: now });
    for (const nodeId of ids) tx.put('pipeline_steps', { runId: scope.runId, stepRunId: `step-${nodeId}`, nodeId,
      attempt: 1, retryCount: 0, reworkCount: 0, lastEventSeq: 0,
      ...(nodeId === 'start' ? { status: 'completed', outputDigest: 'root-output' } : { status: 'running', claimedTurn: turn }) });
  });
  const writer = s.makeWriter();
  const manifest = (nodeId: string, status: 'completed' | 'failed') => s.putFile(`.multiagent/artifacts/run/step-${nodeId}/manifest.json`,
    JSON.stringify({ runId: scope.runId, stepRunId: `step-${nodeId}`, nodeId, status, attempt: 1, summary: '结果', artifacts: [], data: {}, createdAt: now }));
  const finish = async (nodeId: string, status: 'completed' | 'failed') => {
    await manifest(nodeId, status);
    return writer.writeNodeResult(scope, model(nodeId === 'left' ? 'writer' : 'reviewer'),
      result({ taskId: `step-${nodeId}`, taskVersion: 1, attempt: 1, status }));
  };
  return { ...s, writer, manifest, finish };
}

it('首个叶工序失败不终止其他执行中的分支，另一叶仍能独立上报', async () => {
  const s = await parallelLeaves();
  await s.finish('right', 'failed');
  expect(s.ledger.get('runs', scope.runId)?.status).toBe('running');
  expect(s.ledger.get('pipeline_steps', 'step-left')?.status).toBe('running');
  await s.finish('left', 'completed');
  expect(s.ledger.get('pipeline_steps', 'step-right')?.status).toBe('failed');
  expect(new ExecutionGraph(s.ledger, scope).isSettled()).toBe(false);
  expect(s.ledger.get('runs', scope.runId)?.status).not.toBe('completed');
});

it('人工完成非指针叶子时等全部分支放行，最后一叶完成才结项', async () => {
  const s = await parallelLeaves();
  for (const node of ['right', 'left']) {
    const id = `step-${node}`;
    await s.ledger.update('pipeline_steps', id, row => ({ ...row, status: 'needs_review' }));
    await s.manifest(node, 'completed');
    await s.writer.completeManually(scope, { source: 'user', userId: 'user' },
      { taskId: id, attempt: 1, completionNote: '已验收', artifactsConfirmed: true });
    expect(s.ledger.get('runs', scope.runId)?.status).toBe(node === 'right' ? 'running' : 'completed');
    expect(s.ledger.get('pipeline_runs', scope.runId)?.currentStepId).toBe(node === 'right' ? 'left' : undefined);
  }
  expect(s.ledger.list('mailbox')).toHaveLength(0);
});

it('最后一个在跑分支完成才进入待核验，人工核验不得代替并行叶的模型收轮', async () => {
  const s = await parallelLeaves();
  await s.ledger.update('pipeline_steps', 'step-right', row => ({ ...row, status: 'needs_review' }));
  await s.finish('left', 'completed');
  for (const table of ['runs', 'pipeline_runs'] as const) expect(s.ledger.get(table, scope.runId)?.status).toBe('needs_review');
  await s.manifest('right', 'completed');
  await s.writer.completeManually(scope, { source: 'user', userId: 'user' },
    { taskId: 'step-right', attempt: 1, completionNote: '已验收', artifactsConfirmed: true });
  expect(new ExecutionGraph(s.ledger, scope).isSettled()).toBe(true);
  for (const table of ['runs', 'pipeline_runs'] as const) expect(s.ledger.get(table, scope.runId)?.status).toBe('running');
  expect(s.ledger.list('mailbox').map(row => row.taskId)).toEqual(['step-left']);
});

it('同一成员不可同时领取两个并行工序，前驱返工后旧领取不能上报', async () => {
  const s = await parallelLeaves();
  await s.ledger.update('pipelines', 'pipeline', row => ({ ...row, agentBindings: { ...row.agentBindings, right: 'writer' } }));
  await expect(s.finish('left', 'completed')).rejects.toMatchObject({ code: 'node/conflict' });
  await s.ledger.update('pipeline_steps', 'step-right', row => ({ ...row, status: 'pending' }));
  await s.ledger.update('pipeline_steps', 'step-start', row => ({ ...row, status: 'ready', attempt: 2 }));
  await expect(s.finish('left', 'completed')).rejects.toMatchObject({ code: 'node/conflict' });
  expect(s.ledger.list('mailbox')).toHaveLength(0);
});

async function setupPipeline(isolated = false) {
  const s = await setup('pipeline', isolated ? 'none' : 'user', isolated);
  const first: PipelineStepRecord = {
    runId: scope.runId, stepRunId: 'produce-step', nodeId: 'produce-node', status: 'running',
    attempt: 2, retryCount: 0, reworkCount: 0, claimedTurn: turn, lastEventSeq: 7,
  };
  const next: PipelineStepRecord = {
    runId: scope.runId, stepRunId: 'review-step', nodeId: 'review-node', status: 'pending',
    attempt: 1, retryCount: 0, reworkCount: 0, lastEventSeq: 0,
  };
  const node = (nodeId: string): PipelineNode => ({ nodeId, role: '工序', inputContract: {}, outputContract: {}, completionCriteria: '产物通过校验' });
  await s.ledger.transaction(tx => {
    tx.put('pipelines', {
      pipelineId: 'pipeline', roomId: scope.roomId,
      nodes: [{ ...node(first.nodeId), outputSchema: { type: 'object', required: ['passed'], properties: { passed: { type: 'boolean' } } } },
        node(next.nodeId)],
      edges: [{ from: first.nodeId, to: next.nodeId }], agentBindings: { [first.nodeId]: 'writer', [next.nodeId]: 'reviewer' },
    });
    tx.put('pipeline_runs', {
      ...scope, pipelineId: 'pipeline', status: 'running', params: {}, currentStepId: first.nodeId, updatedAt: now - 10,
    });
    tx.put('pipeline_steps', first);
    tx.put('pipeline_steps', next);
    tx.put('checkpoints', checkpoint(first.stepRunId, { subjectType: 'pipeline_step' }));
  });
  s.durableWrite.mockClear();
  return { ...s, first, next };
}

it('流水线校验清单输出，以工序运行编号记录结果并用节点编号推进当前工序', async () => {
  const s = await setupPipeline();
  const { first, next } = s;
  const stage = vi.fn(stageApproval);
  const writer = s.makeWriter(s.ledger, stage);
  const manifest = `.multiagent/artifacts/${scope.runId}/${first.stepRunId}/manifest.json`;
  const input: NodeResult = {
    taskId: first.stepRunId, attempt: first.attempt, status: 'completed', summary: '已生成工序产物',
    artifacts: [report], payload: { passed: true },
  };
  const writeManifest = (passed: boolean | string, claims: { size?: number; sha256?: string } = {}) => s.putFile(manifest, JSON.stringify({
    runId: scope.runId, stepRunId: first.stepRunId, nodeId: first.nodeId, attempt: first.attempt, status: input.status,
    summary: input.summary, artifacts: [{ ...report, ...claims }], data: { passed }, createdAt: now,
  }));
  await s.putFile(report.path, '流水线验收结果');
  await writeManifest('类型错误');
  const before = committed(s.ledger);
  await expect(writer.writeNodeResult(scope, model(), input)).rejects.toMatchObject({ code: 'node/artifact-invalid' });
  expect(committed(s.ledger)).toEqual(before);
  expect(s.durableWrite).not.toHaveBeenCalled();
  expect(stage).not.toHaveBeenCalled();

  for (const invalid of [{ size: 0 }, { sha256: 'f'.repeat(64) }]) {
    await writeManifest(true, invalid);
    await expect(writer.writeNodeResult(scope, model(), input)).rejects.toMatchObject({ code: 'node/artifact-invalid' });
    expect(committed(s.ledger)).toEqual(before);
  }
  await writeManifest(true, { size: Buffer.byteLength('流水线验收结果'),
    sha256: createHash('sha256').update('流水线验收结果').digest('hex').toUpperCase() });
  const originalResult = await writer.writeNodeResult(scope, model(), input);
  expect(originalResult).toEqual({ accepted: true, taskId: first.stepRunId, status: 'completed', nextTaskId: next.stepRunId });
  const step = s.ledger.get('pipeline_steps', first.stepRunId);
  expect(step).toMatchObject({ status: 'completed', completionSource: 'node_result', outputDigest: expect.any(String) });
  if (!step?.outputRef) throw new Error('工序缺少归档清单引用');
  expect(step.outputRef).toMatch(/^\.multiagent\/artifacts\/run\/produce-step\/history\/.+\/manifest\.json$/);
  const archivedArtifact = s.ledger.list('mailbox')[0]?.artifacts?.[0];
  expect(archivedArtifact).toMatchObject({ role: report.role, path: expect.stringMatching(/\/history\/.+\/report\.txt$/) });
  expect(s.ledger.list('artifacts')).toMatchObject([{ subjectType: 'pipeline_step', subjectId: first.stepRunId,
    attempt: first.attempt, source: report.path, role: report.role, historyPath: archivedArtifact?.path }]);
  const archivedManifest: unknown = JSON.parse(await readFile(join(s.workspace, step.outputRef), 'utf8'));
  expect(archivedManifest).toMatchObject({ stepRunId: first.stepRunId, data: { passed: true }, artifacts: [archivedArtifact] });
  expect(s.ledger.list('checkpoints')).toMatchObject([{
    subjectType: 'pipeline_step', subjectId: first.stepRunId, attempt: first.attempt, status: 'completed',
    artifactRef: step.outputRef, outputDigest: step.outputDigest,
  }]);
  expect(s.ledger.get('pipeline_runs', scope.runId)).toMatchObject({ currentStepId: next.nodeId });
  expect(s.ledger.get('pipeline_runs', scope.runId)?.status).toBe(s.ledger.get('runs', scope.runId)?.status);
  expect(s.ledger.get('pipeline_steps', next.stepRunId)?.status).not.toBe('running');
  expect(s.appendAssignment).not.toHaveBeenCalled();
  expect(s.ledger.list('mailbox')).toMatchObject([{
    kind: 'node_result', to: 'orchestrator', taskId: first.stepRunId, taskVersion: 1, attempt: first.attempt,
  }]);
  expect(stage).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.objectContaining({
    scope, subjectType: 'pipeline_step', subjectId: first.stepRunId, attempt: first.attempt, agentId: 'writer',
    outputDigest: step.outputDigest, downstreamIds: [next.stepRunId], now,
  }));
  expect(writer.lookupNodeResult(scope, model(), { ...input, taskVersion: 1 })).toEqual({ accepted: true, replay: true, originalResult });
});

it('开启用户 gate 的末端任务完成时无需审批，运行还在等待正常收轮', async () => {
  const s = await setupTask({ gate: 'user' });
  const stage = vi.fn(stageApproval);
  const writer = s.makeWriter(s.ledger, stage);
  await expect(writer.writeNodeResult(scope, model(), result())).resolves.toEqual({ accepted: true, taskId, status: 'completed' });
  expect(s.ledger.get('runs', scope.runId)?.status).toBe('running');
  expect(stage).not.toHaveBeenCalled();
  expect(s.ledger.list('approvals')).toEqual([]);
});

it('工作树流水线仅从执行成员读取文件，主库归档，向下一工序按原引用投放且不覆盖异常副本', async () => {
  const { workspace, ledger, makeWriter, first, next, putFile, room } = await setupPipeline(true);
  await expect(ledger.put('rooms', { ...room, configSnapshot: { ...room.configSnapshot, gitWorktrees: false } })).rejects.toThrow();
  const tree = (agentId: string) => provisionTree({ workspace, roomId: scope.roomId, agentId });
  const source = tree('writer');
  const destination = tree('reviewer');
  const manifest = '.multiagent/artifacts/run/produce-step/manifest.json';
  await putFile(report.path, '主目录同名文件');
  await mkdir(dirname(join(source, manifest)), { recursive: true });
  await mkdir(dirname(join(source, report.path)), { recursive: true });
  await writeFile(join(source, report.path), '隔离的工序文件');
  await writeFile(join(source, manifest), JSON.stringify({ runId: scope.runId, stepRunId: first.stepRunId, nodeId: first.nodeId,
    attempt: first.attempt, status: 'completed', summary: '工序完成', artifacts: [report], data: { passed: true }, createdAt: now }));
  await makeWriter().writeNodeResult(scope, model(), { taskId: first.stepRunId, attempt: first.attempt, status: 'completed',
    summary: '工序完成', artifacts: [report], payload: { passed: true } });
  const graph = new ExecutionGraph(ledger, scope);
  const row = ledger.list('artifacts')[0]!;
  expect(await verifyArtifact(workspace, row)).toBe('verified');
  expect(await readFile(join(workspace, report.path), 'utf8')).toBe('主目录同名文件');
  const deliver = () => deliverTreeInputs(graph, graph.get(next.stepRunId)!, ledger.get('agents', 'reviewer')!);
  deliver(); deliver();
  const delivered = join(destination, row.historyPath);
  expect(await readFile(delivered, 'utf8')).toBe('隔离的工序文件');
  const ref = ledger.get('pipeline_steps', first.stepRunId)!.outputRef!;
  expect(JSON.parse(await readFile(join(destination, ref), 'utf8')).artifacts[0].path).toBe(row.historyPath);
  await writeFile(delivered, '异常内容');
  expect(deliver).toThrow();
  expect(await readFile(delivered, 'utf8')).toBe('异常内容');
  expect(await verifyArtifact(workspace, row)).toBe('verified');
}, 90000);
