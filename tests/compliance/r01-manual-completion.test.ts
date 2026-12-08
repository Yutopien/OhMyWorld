import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain';
import { JsonStorageBackend } from '@deepseek-ai/dsh-storage-json';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CompletionWriter, TaskManager } from '../../src/domain';
import type { TaskActor, TaskManagerDependencies } from '../../src/domain';
import { RunLedger } from '../../src/storage';
import type { LedgerChange, LedgerTableName } from '../../src/storage';
import { tableSchemas } from '../../src/types';
import type { AgentRecord, ApprovalRecord, CheckpointRecord, TaskRecord } from '../../src/types';

const scope = { roomId: 'room', runId: 'run' };
const taskId = 'delivery';
const nextId = 'verification';
const attempt = 2;
const createdAt = 1_800_000_000_000;
const now = createdAt + 1_000;
const user = { source: 'user', userId: 'reviewer' } satisfies TaskActor;
const completionNote = '已逐项复核交付说明与验收记录';
const lastEventSeq = 47;
const artifact = { path: 'deliverables/check.md', role: 'report' };
const artifactContent = '人工复核的交付记录';
const priorArtifactRef = 'deliverables/previous.md';
const manifestRef = `.multiagent/artifacts/${scope.runId}/${taskId}/manifest.json`;
const cases = [
  { label: '主管专员任务', mode: 'supervisor', subjectType: 'task' },
  { label: '流水线工序', mode: 'pipeline', subjectType: 'pipeline_step' },
] as const;

type Mode = typeof cases[number]['mode'];
type InitialStatus = Extract<TaskRecord['status'], 'needs_review' | 'running'>;
type ManualInput = Parameters<CompletionWriter['completeManually']>[2];

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
});

const root: AgentRecord = {
  roomId: scope.roomId, agentId: 'root', sessionId: 'root-session', name: '主控', role: '管理',
  lifecycle: 'resident', inRoster: true, status: 'active', promptProfile: {},
  provider: 'channel', model: 'model', exitGate: 'none', tools: {}, skills: [],
};
const worker: AgentRecord = {
  ...root, agentId: 'worker', sessionId: 'worker-session', parentAgentId: root.agentId,
  name: '执行成员', role: '交付', exitGate: 'user',
};

function nodeApproval(mode: Mode, approvalId: string, overrides: Partial<ApprovalRecord> = {}): ApprovalRecord {
  return {
    ...scope, approvalId, gateType: 'node_exit', subjectType: 'agent', subjectId: worker.agentId,
    ...(mode === 'supervisor' ? { taskId } : { pipelineStepId: taskId }),
    attempt, outputDigest: 'previous-output', downstreamRefs: [nextId], requestedBy: worker.agentId,
    status: 'pending', createdAt, ...overrides,
  };
}

async function fixture(mode: Mode, status: InitialStatus = 'needs_review') {
  const workspace = await mkdtemp(join(tmpdir(), 'multiagent-r01-'));
  cleanup.push(() => rm(workspace, { recursive: true, force: true }));
  const backend = new JsonStorageBackend(join(workspace, 'ledger'));
  cleanup.push(() => backend.close());
  const context = { emit: vi.fn(), logger: { warn: vi.fn() }, storage: { backend: { get: () => backend } } };
  const storage = new DomainFacility(context as unknown as ConstructorParameters<typeof DomainFacility>[0], { backend: 'json' });
  const ledger = await RunLedger.open(storage);
  cleanup.push(() => ledger.close());

  const writeArtifact = async (path: string, content: string) => {
    const file = join(workspace, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, content);
  };
  await writeArtifact(artifact.path, artifactContent);
  await writeArtifact(priorArtifactRef, '上一次执行的交付记录');
  if (mode === 'pipeline') {
    await writeArtifact(manifestRef, JSON.stringify({
      runId: scope.runId, stepRunId: taskId, nodeId: 'produce', attempt, status: 'completed',
      summary: '生成待复核交付记录', artifacts: [artifact], createdAt,
    }));
  }

  const pending = nodeApproval(mode, 'current-pending');
  const preserved = [
    nodeApproval(mode, 'earlier-attempt', { attempt: attempt - 1 }),
    nodeApproval(mode, 'other-subject', {
      ...(mode === 'supervisor' ? { taskId: nextId } : { pipelineStepId: nextId }), downstreamRefs: [],
    }),
    ...(['approved', 'rejected', 'cancelled', 'superseded'] as const).map(status =>
      nodeApproval(mode, `decided-${status}`, { status, decidedAt: createdAt, decidedBy: user.userId, comment: '保留原审批决定' })),
  ];
  if (mode === 'supervisor') {
    preserved.push({
      ...scope, approvalId: 'pending-plan', gateType: 'plan_approval', subjectType: 'plan', subjectId: 'plan',
      outputDigest: 'plan-digest', downstreamRefs: [], requestedBy: root.agentId, status: 'pending', createdAt,
    });
  }

  const execution = { runId: scope.runId, status, attempt, retryCount: 0, reworkCount: 1 };
  const checkpoint: CheckpointRecord = {
    checkpointId: 'prior-attempt-checkpoint', runId: scope.runId, subjectId: taskId,
    subjectType: mode === 'supervisor' ? 'task' : 'pipeline_step', status: 'completed',
    attempt: attempt - 1, lastEventSeq: 7, artifactRef: priorArtifactRef, createdAt,
  };
  await ledger.transaction(tx => {
    tx.put('rooms', {
      roomId: scope.roomId, mode, title: '交付验收', status: 'active', lastEventSeq: 31,
      configSnapshot: { configVersion: 1, workingDirectory: workspace }, budget: { limit: 1_000, policy: 'alert' },
      createdAt, updatedAt: createdAt,
    });
    tx.put('runs', {
      ...scope, mode, status: 'needs_review', planVersion: 0, configVersion: 1, updatedAt: createdAt,
      activeGateCount: 1 + preserved.filter(row => row.status === 'pending').length,
    });
    tx.put('agents', root);
    tx.put('agents', worker);
    if (mode === 'pipeline') {
      const node = { role: worker.role, inputContract: {}, outputContract: {}, completionCriteria: '交付记录可核对' };
      tx.put('pipelines', {
        pipelineId: 'pipeline', roomId: scope.roomId, nodes: [{ ...node, nodeId: 'produce' }, { ...node, nodeId: 'verify' }],
        edges: [{ from: 'produce', to: 'verify' }], agentBindings: { produce: worker.agentId, verify: root.agentId },
      });
      tx.put('pipeline_runs', {
        ...scope, pipelineId: 'pipeline', status: 'needs_review', currentStepId: taskId, params: {}, updatedAt: createdAt,
      });
      tx.put('pipeline_steps', { ...execution, stepRunId: taskId, nodeId: 'produce', lastEventSeq: 12 });
      tx.put('pipeline_steps', {
        ...execution, stepRunId: nextId, nodeId: 'verify', status: 'blocked', attempt: 1, reworkCount: 0,
        lastEventSeq: 0, blockedByApprovalIds: [pending.approvalId],
      });
    } else {
      const task: TaskRecord = {
        ...scope, ...execution, taskId, taskVersion: 3, assigneeId: worker.agentId, title: '生成交付记录',
        objective: '记录验收过程', acceptance: [], writeScope: [artifact.path], dependsOn: [], priority: 'normal',
        createdBy: root.agentId, createdAt, updatedAt: createdAt,
      };
      tx.put('tasks', task);
      tx.put('tasks', {
        ...task, taskId: nextId, title: '核对交付记录', status: 'blocked', taskVersion: 1, attempt: 1,
        reworkCount: 0, dependsOn: [taskId], blockedByApprovalIds: [pending.approvalId],
      });
      tx.put('checkpoints', {
        ...checkpoint, checkpointId: 'current-checkpoint', status, attempt, lastEventSeq: 12,
      });
    }
    tx.put('checkpoints', checkpoint);
    for (const approval of [pending, ...preserved]) tx.put('approvals', approval);
  });

  const appendAssignment = vi.fn<TaskManagerDependencies['appendAssignment']>(() => {
    throw new Error('人工完成写入服务不直接派发模型回合');
  });
  const tasks = new TaskManager({ ledger, appendAssignment, now: () => now });
  const stageNodeApproval = vi.fn(() => { throw new Error('人工完成不能创建节点审批'); });
  let nextKey = 0;
  const writer = new CompletionWriter({ ledger, tasks, now: () => now, newId: () => `manual-${++nextKey}`, stageNodeApproval });
  const writeNodeResult = vi.spyOn(writer, 'writeNodeResult');
  const commits = vi.fn<(changes: readonly LedgerChange[]) => void>();
  ledger.subscribe(commits);

  const input: ManualInput = { taskId, attempt, completionNote, artifactsConfirmed: true, artifacts: [artifact], lastEventSeq };
  return { workspace, ledger, writer, input, pending, preserved, checkpoint, commits, stageNodeApproval, writeNodeResult, appendAssignment };
}

function snapshot(ledger: RunLedger) {
  const tables = Object.keys(tableSchemas) as LedgerTableName[];
  return { tables: tables.map(table => ledger.list(table)), pendingIntents: ledger.listPendingIntents() };
}

const rejected: { label: string; actor?: TaskActor; changes?: Partial<ManualInput>; status?: InitialStatus }[] = [
  { label: '模型调用者即使是当前执行成员', actor: { source: 'model', agentId: worker.agentId, senderTurn: 'turn' } },
  { label: '系统调用者', actor: { source: 'system', actorId: 'orchestrator' } },
  { label: '空备注', changes: { completionNote: '' } },
  { label: '纯空白备注', changes: { completionNote: '  \t\n' } },
  { label: '执行对象仍在运行', status: 'running' },
  { label: '未确认产物', changes: { artifactsConfirmed: false } },
  { label: '旧执行次数', changes: { attempt: attempt - 1 } },
];

describe.each(cases)('R-01 $label人工完成', ({ mode, subjectType }) => {
  it('同次提交完成证据并审计，只取消本次未决节点审批', async () => {
    const f = await fixture(mode);

    await expect(f.writer.completeManually(scope, user, f.input)).resolves.toMatchObject({
      accepted: true, taskId, status: 'completed', ...(mode === 'pipeline' ? { nextTaskId: nextId } : {}),
    });

    const execution = mode === 'supervisor' ? f.ledger.get('tasks', taskId) : f.ledger.get('pipeline_steps', taskId);
    expect(execution).toMatchObject({ status: 'completed', completionSource: 'manual', completionNote, attempt });
    const completed = f.ledger.list('checkpoints').filter(row => row.subjectId === taskId && row.attempt === attempt);
    expect(completed).toEqual([
      expect.objectContaining({ runId: scope.runId, subjectType, status: 'completed', lastEventSeq }),
    ]);
    const artifactRef = completed[0]?.artifactRef ?? '';
    expect(artifactRef).toContain('/history/');
    if (mode === 'pipeline') {
      expect(execution).toMatchObject({ outputRef: artifactRef, lastEventSeq });
      expect(basename(artifactRef)).toBe('manifest.json');
      const manifest = JSON.parse(await readFile(join(f.workspace, artifactRef), 'utf8')) as { artifacts: typeof artifact[] };
      expect(manifest).toMatchObject({ runId: scope.runId, stepRunId: taskId, attempt, status: 'completed',
        artifacts: [{ path: expect.stringContaining('/history/'), role: artifact.role }],
      });
      await expect(readFile(join(f.workspace, manifest.artifacts[0]!.path), 'utf8')).resolves.toBe(artifactContent);
    } else {
      expect(execution).toMatchObject({ artifactRef });
      expect(basename(artifactRef)).toBe(basename(artifact.path));
      await expect(readFile(join(f.workspace, artifactRef), 'utf8')).resolves.toBe(artifactContent);
    }
    expect(f.ledger.get('checkpoints', f.checkpoint.checkpointId)).toEqual(f.checkpoint);
    expect(f.ledger.get('approvals', f.pending.approvalId)).toMatchObject({
      ...f.pending, status: 'cancelled', decidedBy: user.userId,
    });
    for (const approval of f.preserved) expect(f.ledger.get('approvals', approval.approvalId)).toEqual(approval);
    expect(f.ledger.list('approvals')).toHaveLength(f.preserved.length + 1);
    expect(f.ledger.get('runs', scope.runId)?.activeGateCount).toBe(f.preserved.filter(row => row.status === 'pending').length);
    const downstream = mode === 'supervisor' ? f.ledger.get('tasks', nextId) : f.ledger.get('pipeline_steps', nextId);
    expect(downstream?.blockedByApprovalIds ?? []).not.toContain(f.pending.approvalId);

    const audit = f.ledger.list('audit');
    const auditTarget = { roomId: scope.roomId, actorId: user.userId, targetId: taskId, targetType: subjectType };
    expect(audit.filter(row => row.action === 'manual_complete')).toEqual([
      expect.objectContaining({ ...auditTarget, detail: expect.objectContaining({ completionNote, attempt }) }),
    ]);
    expect(audit.filter(row => row.action === 'manual_complete/cancel-approval')).toEqual([
      expect.objectContaining({ ...auditTarget, detail: expect.objectContaining({
        approvalId: f.pending.approvalId, attempt, reason: 'manual_complete',
      }) }),
    ]);
    expect(f.commits).toHaveBeenCalledTimes(1);
    expect(f.ledger.list('mailbox').filter(row => row.kind === 'node_result')).toEqual([]);
    expect(f.stageNodeApproval).not.toHaveBeenCalled();
    expect(f.writeNodeResult).not.toHaveBeenCalled();
    expect(f.appendAssignment).not.toHaveBeenCalled();
  });

  it.each(rejected)('$label时拒绝人工完成且账本零写入', async ({ actor = user, changes, status }) => {
    const f = await fixture(mode, status);
    const before = snapshot(f.ledger);

    await expect(f.writer.completeManually(scope, actor, { ...f.input, ...changes })).rejects.toMatchObject({
      code: actor.source === 'user' ? 'task/manual-completion-conflict' : 'task/manual-completion-forbidden',
    });

    expect(snapshot(f.ledger)).toEqual(before);
    await expect(stat(join(f.workspace, dirname(manifestRef), 'history'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(f.commits).not.toHaveBeenCalled();
    expect(f.stageNodeApproval).not.toHaveBeenCalled();
    expect(f.writeNodeResult).not.toHaveBeenCalled();
    expect(f.appendAssignment).not.toHaveBeenCalled();
  });
});
