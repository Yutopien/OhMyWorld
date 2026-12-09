import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain';
import { JsonStorageBackend } from '@deepseek-ai/dsh-storage-json';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RoomOperations, RunCoordinator } from '../../src/application';
import { RoomMessageBus } from '../../src/bus';
import { ApprovalManager, CompletionWriter, TaskManager } from '../../src/domain';
import { MailboxReconciliation } from '../../src/recovery/mailbox-reconciliation';
import { RecoveryCoordinator } from '../../src/recovery/RecoveryCoordinator';
import { RunLedger } from '../../src/storage';
import type { AgentRecord, CheckpointRecord, PipelineDefinition, PipelineStepRecord, RoomConfigSnapshot } from '../../src/types';

const startedAt = 1_800_000_000_000;
const roomId = 'root';
const runId = 'run';
const scope = { roomId, runId };
const pipelineId = 'room-pipeline';
const user = { source: 'user', userId: 'user' } as const;
const reviewer = 'reviewer';
const completedStep: PipelineStepRecord = {
  stepRunId: 'run:A', runId, nodeId: 'A', status: 'completed', attempt: 1, retryCount: 0, reworkCount: 0, lastEventSeq: 5,
  claimedTurn: 'turn-a', completionSource: 'node_result', outputRef: 'manifest-a.json', outputDigest: 'digest-a',
};
const completedCheckpoint: CheckpointRecord = {
  checkpointId: 'checkpoint-a', runId, subjectType: 'pipeline_step', subjectId: completedStep.stepRunId,
  status: 'completed', attempt: 1, lastEventSeq: 5, outputDigest: 'digest-a', createdAt: startedAt,
};
const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function member(agentId: string): AgentRecord {
  return {
    agentId, roomId, sessionId: `${agentId}-session`, name: agentId, role: '执行', lifecycle: 'resident', inRoster: true,
    status: 'active', promptProfile: {}, provider: 'provider', model: 'model', tools: {}, skills: [], exitGate: 'none',
    ...(agentId === roomId ? {} : { parentAgentId: roomId, currentTaskId: completedStep.stepRunId }),
  };
}

async function fixture(templateChange: '已修改' | '已删除' | '不可读') {
  const workspace = await mkdtemp(join(tmpdir(), 'multiagent-r05-'));
  cleanups.push(() => rm(workspace, { recursive: true, force: true }));
  const backend = new JsonStorageBackend(join(workspace, 'ledger'));
  cleanups.push(() => backend.close());
  const context = { emit: vi.fn(), logger: { warn: vi.fn() }, storage: { backend: { get: () => backend } } };
  async function openLedger() {
    const ledger = await RunLedger.open(new DomainFacility(
      context as unknown as ConstructorParameters<typeof DomainFacility>[0], { backend: 'json' },
    ));
    cleanups.push(() => ledger.close());
    return ledger;
  }

  const templatePipeline: PipelineDefinition = {
    templateVersion: 1,
    nodes: ['A', 'B', 'C'].map(nodeId => ({ nodeId, role: '执行', inputContract: {}, outputContract: {}, completionCriteria: `交出 ${nodeId}` })),
    edges: [{ from: 'A', to: 'B' }, { from: 'B', to: 'C' }],
    agentBindings: { A: 'worker', B: 'worker', C: 'worker' },
  };
  const templateService = {
    read: vi.fn<() => RoomConfigSnapshot | undefined>(() => ({ configVersion: 1, timeoutMinutes: 2, pipeline: templatePipeline })),
  };
  // 模板库尚未接入应用入口，通过读取替身建立房间的初始副本。
  const configSnapshot = structuredClone(templateService.read()!);
  expect(templateService.read).toHaveBeenCalledOnce();
  const pipeline = {
    ...structuredClone(templatePipeline), pipelineId, roomId,
    agentBindings: { ...templatePipeline.agentBindings, B: reviewer },
    nodes: templatePipeline.nodes.map(node => node.nodeId === 'B'
      ? { ...node, outputContract: { objective: '复核房间产物' }, completionCriteria: '按房间标准记录验收结果' }
      : node),
  };
  const beforeRestart = await openLedger();
  await beforeRestart.transaction(tx => {
    tx.put('rooms', {
      roomId, mode: 'pipeline', status: 'active', title: '交付房间', configSnapshot,
      budget: { limit: 1000, policy: 'alert' }, lastEventSeq: 5, createdAt: startedAt, updatedAt: startedAt,
    });
    tx.put('pipelines', pipeline);
    tx.put('runs', {
      ...scope, mode: 'pipeline', status: 'running', configVersion: 1, planVersion: 0, activeGateCount: 0,
      currentTaskId: completedStep.stepRunId, updatedAt: startedAt,
    });
    tx.put('pipeline_runs', { ...scope, pipelineId, status: 'running', params: {}, currentStepId: 'run:B', updatedAt: startedAt });
    for (const agentId of [roomId, 'worker', reviewer]) tx.put('agents', member(agentId));
    tx.put('pipeline_steps', completedStep);
    for (const nodeId of ['B', 'C']) {
      tx.put('pipeline_steps', { stepRunId: `${runId}:${nodeId}`, runId, nodeId, status: 'blocked', attempt: 1, retryCount: 0, reworkCount: 0, lastEventSeq: 5 });
    }
    tx.put('checkpoints', completedCheckpoint);
  });
  await beforeRestart.close();

  if (templateChange === '已修改') {
    templateService.read.mockReturnValue({
      configVersion: 2, timeoutMinutes: 1,
      pipeline: { ...templatePipeline, templateVersion: 2, edges: [{ from: 'A', to: 'C' }, { from: 'C', to: 'B' }] },
    });
  } else if (templateChange === '已删除') {
    templateService.read.mockReturnValue(undefined);
  } else {
    templateService.read.mockImplementation(() => { throw new Error('无法读取工作区模板库'); });
  }
  templateService.read.mockClear();

  const ledger = await openLedger();
  let time = startedAt;
  const now = () => time;
  const runtime = {
    forDelivery: async () => ({ kind: 'creating' as const }),
    continueExecution: vi.fn(async () => ({ turn: 'unexpected-turn' })),
  };
  const bus = new RoomMessageBus({
    ledger, runtime, now, startupReconciliation: true,
    authorize: () => true, systemBinding: request => request.to,
    dispatchCommitted: (message, reader) => {
      const step = message.taskId && reader.get('pipeline_steps', message.taskId);
      return !!step && reader.get('pipelines', pipelineId)?.agentBindings[step.nodeId] === message.targetId;
    },
    canReadReport: () => false, buildContext: message => message.content, readSenderTurn: () => undefined,
  });
  cleanups.push(() => bus.close());
  const tasks = new TaskManager({ ledger, now, appendAssignment: () => { throw new Error('恢复工序不创建任务'); } });
  const approvals = new ApprovalManager({ ledger, tasks, now });
  const services = { ledger, now, templateService };
  const coordinator = new RunCoordinator({
    ...services, tasks, bus,
    readTurnOutcome: async (sessionId, turn) => sessionId === 'worker-session' && turn === completedStep.claimedTurn ? 'completed' : undefined,
  });
  const operations = new RoomOperations({ ledger, coordinator, completions: new CompletionWriter({ ledger, tasks, now }), now });
  const mailbox = new MailboxReconciliation({ ledger, now, flush: id => bus.finishStartupReconciliation(id) });
  const recovery = new RecoveryCoordinator({
    ...services, coordinator, approvals, tasks, operations, mailbox, runtime,
    sessions: { read: async id => ({ header: { id }, events: [] }) },
    authorize: (id, actor) => id === roomId && actor.source === 'user' && actor.userId === user.userId,
  });
  return { ledger, bus, coordinator, recovery, runtime, templateService, configSnapshot, pipeline, advance: (ms: number) => { time += ms; } };
}

describe('R-05 恢复只读房间快照', () => {
  it.each(['已修改', '已删除', '不可读'] as const)('外部模板%s时按房间定义继续，已完成工序不重跑', async templateChange => {
    const f = await fixture(templateChange);
    const assignments = () => f.ledger.list('mailbox').filter(message => message.kind === 'task_assign');

    await f.recovery.startup();
    expect(f.ledger.get('runs', runId)?.status).toBe('needs_review');
    expect(assignments()).toEqual([]);

    await f.recovery.act(scope, user, { type: 'continue' });
    expect(f.ledger.get('runs', runId)).toMatchObject({ status: 'running', currentTaskId: completedStep.stepRunId });
    expect(f.ledger.get('rooms', roomId)?.configSnapshot).toEqual(f.configSnapshot);
    expect(f.ledger.get('pipelines', pipelineId)).toEqual(f.pipeline);
    expect(f.ledger.get('pipeline_steps', 'run:B')).toMatchObject({ status: 'assigned', attempt: 1 });
    expect(f.ledger.get('pipeline_steps', 'run:C')).toMatchObject({ status: 'blocked', attempt: 1 });
    expect(assignments()).toMatchObject([{
      taskId: 'run:B', targetId: reviewer, content: expect.stringMatching(/^复核房间产物\n/),
      payload: { acceptance: ['按房间标准记录验收结果'], executionAttempt: 1 },
    }]);

    const assignment = assignments()[0]!;
    expect(JSON.parse(assignment.content.slice(assignment.content.indexOf('\n') + 1))).toMatchObject({
      taskId: 'run:B', nodeId: 'B', upstreamManifest: completedStep.outputRef,
      manifest: expect.stringMatching(/^\.multiagent\/artifacts\/run\/legacy-[a-f0-9]{32}\/manifest\.json$/),
    });
    const sessionId = `${reviewer}-session`;
    const evidence = { kind: 'multiagent-room', messageId: assignment.messageId, runId, from: assignment.from };
    await f.bus.onInboxReceipt({ kind: 'inserted', sessionId, evidence });
    await f.bus.onInboxReceipt({ kind: 'claimed', sessionId, evidence, turn: 'turn-b' });
    await f.coordinator.onInboxClaimed({ ...scope, sessionId, turn: 'turn-b' });
    f.advance(119_999);
    await f.recovery.checkTimeouts();
    expect(f.ledger.get('pipeline_steps', 'run:B')?.status).toBe('running');
    f.advance(1);
    await f.recovery.checkTimeouts();
    expect(f.ledger.get('pipeline_steps', 'run:B')).toMatchObject({ status: 'needs_review', reviewReason: 'timeout', attempt: 1 });

    expect(assignments().map(message => message.taskId)).toEqual(['run:B']);
    expect(f.ledger.get('pipeline_steps', completedStep.stepRunId)).toEqual(completedStep);
    expect(f.ledger.list('checkpoints').filter(row => row.subjectId === completedStep.stepRunId)).toEqual([completedCheckpoint]);
    expect(f.runtime.continueExecution).not.toHaveBeenCalled();
    expect(f.templateService.read).not.toHaveBeenCalled();
  });
});
