import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain';
import { JsonStorageBackend } from '@deepseek-ai/dsh-storage-json';
import { afterEach, expect, it, vi } from 'vitest';
import { ApprovalManager, CompletionWriter, TaskManager, artifactDirectory } from '../../src/domain';
import type { NodeResultInput } from '../../src/domain';
import { RunLedger } from '../../src/storage';

const scope = { roomId: 'room', runId: 'run' };
const user = { source: 'user', userId: 'user' } as const;
const now = 1_800_000_000_000;
const bindings = { a: 'root', b: 'preparer', c: 'reviewer', d: 'deliverer' };
type NodeId = keyof typeof bindings;
const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function setupPipeline() {
  const workspace = await mkdtemp(join(tmpdir(), 'room-r07-'));
  cleanups.push(() => rm(workspace, { recursive: true, force: true }));
  const backend = new JsonStorageBackend(join(workspace, 'ledger'));
  cleanups.push(() => backend.close());
  const context = { emit: vi.fn(), logger: { warn: vi.fn() }, storage: { backend: { get: () => backend } } };
  const facility = new DomainFacility(context as unknown as ConstructorParameters<typeof DomainFacility>[0], { backend: 'json' });
  const ledger = await RunLedger.open(facility);
  cleanups.push(() => ledger.close());
  let id = 0;
  const newId = () => `r07-${++id}`;
  const tasks = new TaskManager({ ledger, appendAssignment: () => { throw new Error('派发须等待调度器确认'); }, now: () => now, newId });
  const approvals = new ApprovalManager({ ledger, tasks, now: () => now, newId });
  const completion = new CompletionWriter({
    ledger, tasks, now: () => now, newId, stageNodeApproval: (tx, facts) => approvals.stageNodeApproval(tx, facts),
  });
  await ledger.transaction(tx => {
    tx.put('rooms', {
      roomId: scope.roomId, mode: 'pipeline', title: '报告流水线', status: 'active', lastEventSeq: 1,
      configSnapshot: { configVersion: 1, workingDirectory: workspace, executionMode: 'autonomous' },
      budget: { limit: 1000, policy: 'alert' }, createdAt: now, updatedAt: now,
    });
    tx.put('runs', { ...scope, mode: 'pipeline', status: 'running', configVersion: 1, planVersion: 0, activeGateCount: 0, updatedAt: now });
    for (const agentId of Object.values(bindings)) {
      tx.put('agents', {
        agentId, roomId: scope.roomId, sessionId: `${agentId}-session`, name: agentId, role: '工序成员', lifecycle: 'resident',
        inRoster: true, status: 'active', promptProfile: {}, provider: 'provider', model: 'model', tools: {}, skills: [],
        exitGate: agentId === bindings.c ? 'user' : 'none', ...(agentId === bindings.a ? {} : { parentAgentId: bindings.a }),
      });
    }
    tx.put('pipelines', {
      roomId: scope.roomId, pipelineId: 'pipeline', agentBindings: bindings,
      nodes: Object.keys(bindings).map(nodeId => ({
        nodeId, role: '工序', inputContract: {}, outputContract: {}, completionCriteria: '提交清单和可核验的文件',
        ...(nodeId === 'c' ? { reworkTo: 'b' } : {}),
      })),
      edges: [{ from: 'a', to: 'b' }, { from: 'b', to: 'c' }, { from: 'c', to: 'd' }],
    });
    tx.put('pipeline_runs', { ...scope, pipelineId: 'pipeline', status: 'running', params: {}, currentStepId: 'a', updatedAt: now });
    for (const nodeId of Object.keys(bindings)) {
      tx.put('pipeline_steps', {
        runId: scope.runId, stepRunId: `step-${nodeId}`, nodeId, status: 'pending', attempt: 1,
        retryCount: 0, reworkCount: 0, lastEventSeq: 0,
      });
    }
  });
  const step = (nodeId: NodeId) => ledger.get('pipeline_steps', `step-${nodeId}`);
  const finish = async (nodeId: NodeId, contents: string) => {
    const stepRunId = `step-${nodeId}`;
    const attempt = step(nodeId)?.attempt;
    if (attempt === undefined) throw new Error('缺少待开工的工序');
    expect(ledger.get('pipeline_runs', scope.runId)?.currentStepId).toBe(nodeId);
    const senderTurn = `${stepRunId}-turn-${attempt}`;
    await ledger.update('pipeline_steps', stepRunId, row => ({ ...row, status: 'running', claimedTurn: senderTurn }));
    const directory = artifactDirectory(scope.runId, stepRunId);
    const path = `${directory}/output.txt`;
    const artifacts = [{ path, role: 'output' }];
    await mkdir(join(workspace, directory), { recursive: true });
    await writeFile(join(workspace, path), contents);
    await writeFile(join(workspace, directory, 'manifest.json'), JSON.stringify({
      runId: scope.runId, stepRunId, nodeId, attempt, status: 'completed', summary: '工序交付', artifacts, createdAt: now,
    }));
    const actor = { source: 'model', agentId: bindings[nodeId], senderTurn } as const;
    const request: NodeResultInput = { taskId: stepRunId, attempt, status: 'completed', summary: '工序交付', artifacts, payload: {} };
    const report = () => completion.writeNodeResult(scope, actor, request);
    await report();
    const output = step(nodeId);
    if (!output?.outputRef || !output.outputDigest) throw new Error('工序缺少已归档的交付证据');
    return { outputRef: output.outputRef, outputDigest: output.outputDigest, report };
  };
  const pending = () => {
    const gates = approvals.listApprovals(scope).filter(approval => approval.status === 'pending');
    expect(gates).toHaveLength(1);
    const [gate] = gates;
    if (!gate) throw new Error('缺少未决节点审批');
    return gate;
  };
  return { ledger, approvals, completion, workspace, step, finish, pending };
}

it('R-07 驳回提交的工序按配置退回前序，意见和历史产物永久保留，重做后必须单独审批', async () => {
  const { ledger, approvals, completion, workspace, step, finish, pending } = await setupPipeline();
  const first = await finish('a', '原始资料');
  const prepared = await finish('b', '准备完成');
  const reviewed = await finish('c', '复核结果');
  const oldGate = pending();
  expect(oldGate).toMatchObject({ gateType: 'node_exit', subjectType: 'agent', subjectId: bindings.c, pipelineStepId: 'step-c',
    attempt: 1, outputDigest: reviewed.outputDigest, downstreamRefs: ['step-d'] });
  expect(step('d')).toMatchObject({ status: 'blocked', attempt: 1, blockedByApprovalIds: [oldGate.approvalId] });
  expect(ledger.get('runs', scope.runId)).toMatchObject({ activeGateCount: 1, status: 'waiting_approval' });

  const approvalId = oldGate.approvalId;
  const comment = '请退回准备工序复核来源';
  await expect(approvals.decide(scope, { source: 'model', agentId: bindings.a }, { approvalId, decision: 'approve' }))
    .rejects.toMatchObject({ code: 'approval/forbidden' });
  await expect(approvals.decide(scope, user, { approvalId, decision: 'reject', comment: '   ' }))
    .rejects.toMatchObject({ code: 'approval/comment-required' });
  expect(pending()).toEqual(oldGate);
  expect(step('b')).toMatchObject({ status: 'completed', attempt: 1, reworkCount: 0 });

  const rejection = { approvalId, decision: 'reject', comment } as const;
  const decision = await approvals.decide(scope, user, rejection);
  expect(decision).toMatchObject({ status: 'rejected', comment, decidedBy: user.userId });
  expect(approvals.listApprovals(scope)).toEqual([decision]);
  expect(step('a')).toMatchObject({ status: 'completed', attempt: 1, reworkCount: 0, outputRef: first.outputRef });
  expect(step('b')).toMatchObject({ status: 'ready', attempt: 2, reworkCount: 1, lastCompletedArtifactRef: prepared.outputRef });
  expect(step('c')).toMatchObject({ status: 'invalidated', attempt: 1, reworkCount: 0, lastCompletedArtifactRef: reviewed.outputRef });
  expect(ledger.get('pipeline_runs', scope.runId)?.currentStepId).toBe('b');
  expect(ledger.get('runs', scope.runId)).toMatchObject({ activeGateCount: 0, status: 'running', planVersion: 0 });
  expect(ledger.list('audit').filter(row => row.action === 'rework/start')).toMatchObject([{
    targetId: 'step-b', detail: { sourceId: 'step-c', sourceAttempt: 1, approvalId, attempt: 2, reason: comment },
  }]);

  expect((await finish('b', '准备完成')).outputDigest).toBe(prepared.outputDigest);
  expect(step('c')).toMatchObject({ status: 'ready', attempt: 2, reworkCount: 1 });
  const redone = await finish('c', '复核结果');
  expect(redone.outputDigest).toBe(reviewed.outputDigest);
  expect(redone.outputRef).not.toBe(reviewed.outputRef);
  const newGate = pending();
  expect(newGate.approvalId).not.toBe(approvalId);
  expect(newGate).toMatchObject({ pipelineStepId: 'step-c', attempt: 2, outputDigest: reviewed.outputDigest, downstreamRefs: ['step-d'] });
  await expect(reviewed.report()).resolves.toMatchObject({ accepted: true, replay: true });
  await expect(redone.report()).resolves.toMatchObject({ accepted: true, replay: true });
  await expect(approvals.decide(scope, user, rejection)).resolves.toEqual(decision);
  await expect(approvals.decide(scope, user, { approvalId, decision: 'approve' })).rejects.toMatchObject({ code: 'approval/conflict' });
  await completion.reconcileRework(scope, 'step-c');
  expect(step('d')).toMatchObject({ status: 'blocked', attempt: 1, blockedByApprovalIds: [newGate.approvalId] });
  expect(approvals.listApprovals(scope)).toHaveLength(2);
  expect(pending()).toEqual(newGate);

  const approved = await approvals.decide(scope, user, { approvalId: newGate.approvalId, decision: 'approve' });
  expect(approved).toMatchObject({ status: 'approved', attempt: 2 });
  expect(step('d')).toMatchObject({ status: 'ready', attempt: 1 });
  expect(ledger.get('runs', scope.runId)).toMatchObject({ activeGateCount: 0, status: 'running' });
  expect(ledger.list('mailbox').map(message => message.kind)).toEqual(Array(5).fill('node_result'));
  expect(ledger.list('audit').filter(row => row.action === 'approval/rejected')).toMatchObject([{
    targetId: approvalId, actorId: user.userId, detail: { comment },
  }]);
  expect(approvals.listApprovals(scope)).toEqual(expect.arrayContaining([decision, approved]));
  const oldManifest: unknown = JSON.parse(await readFile(join(workspace, reviewed.outputRef), 'utf8'));
  expect(oldManifest).toMatchObject({ attempt: 1, stepRunId: 'step-c' });
});

it('R-07 终止时取消返工后新开的未决审批，保留已经驳回的审批和意见', async () => {
  const { approvals, finish, pending } = await setupPipeline();
  await finish('a', '原始资料');
  await finish('b', '准备完成');
  await finish('c', '初次复核');
  const rejected = await approvals.decide(scope, user, { approvalId: pending().approvalId, decision: 'reject', comment: '补交证据' });
  await finish('b', '补交证据');
  await finish('c', '再次复核');
  const current = pending();

  await approvals.cancelForTermination(scope, user);
  const history = approvals.listApprovals(scope);
  expect(history).toHaveLength(2);
  expect(history.find(approval => approval.approvalId === rejected.approvalId)).toEqual(rejected);
  expect(history.find(approval => approval.approvalId === current.approvalId)).toMatchObject({ status: 'cancelled' });
});
