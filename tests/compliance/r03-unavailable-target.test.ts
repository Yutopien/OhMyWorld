import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain';
import { JsonStorageBackend } from '@deepseek-ai/dsh-storage-json';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RunCoordinator } from '../../src/application';
import { RoomMessageBus } from '../../src/bus';
import type { RoomDeliverySignal, RoomPublishRequest } from '../../src/bus';
import { TaskManager } from '../../src/domain';
import { AgentRuntime } from '../../src/runtime';
import type { AgentRuntimeContext, NativeAgentContext, RuntimePrompt } from '../../src/runtime';
import { RunLedger } from '../../src/storage';
import type { AgentRecord, RoomRecord } from '../../src/types';

const now = 1_800_000_000_000;
const creationTimeout = 30_000;
const roomId = 'room-root';
const targetId = 'target';
const runId = 'run';
const subjectId = 'execution';
const model = { provider: 'test-provider', model: 'test-model' };
const executionModes = ['supervisor', 'pipeline'] as const;
type ExecutionMode = typeof executionModes[number];

const root: AgentRecord = {
  agentId: roomId, sessionId: roomId, roomId, name: '主控', role: '管理', status: 'active',
  lifecycle: 'resident', inRoster: true, promptProfile: {}, tools: {}, skills: [], exitGate: 'none', ...model,
};
const target: AgentRecord = {
  ...root, agentId: targetId, sessionId: targetId, parentAgentId: roomId, name: '成员', role: '执行',
};

function nativeAgent(id: string) {
  return {
    id, session: { id }, status: 'idle' as const,
    inbox: { nextTurn: [], nextStep: [], clear: vi.fn() },
    model: { select: vi.fn() }, cancel: vi.fn(), whenIdle: async () => {},
    followup: vi.fn<(message: unknown) => void>(),
  };
}

type TestAgent = ReturnType<typeof nativeAgent>;
type NativePorts = AgentRuntimeContext<TestAgent, string>;

function setupContext(): NativeAgentContext<TestAgent, string> {
  const sections: Parameters<RuntimePrompt<string>['section']>[0][] = [];
  const unregister = () => {};
  return {
    systemPrompt: {
      section(section) { sections.push(section); return unregister; },
      context: () => unregister,
      async assemble() {
        return { sections: sections.toSorted((left, right) => left.order - right.order).map(({ name, text }) => ({
          name, text: typeof text === 'function' ? text() : text,
        })) };
      },
    },
    tools: { restrict: () => unregister },
    skills: { list: async () => [], register: () => unregister },
    on: () => unregister,
  };
}

const cleanup: (() => Promise<void>)[] = [];

afterEach(async () => {
  try {
    for (const dispose of cleanup.splice(0).reverse()) await dispose();
  } finally {
    vi.useRealTimers();
  }
});

async function fixture(mode: ExecutionMode = 'supervisor') {
  const directory = await mkdtemp(join(tmpdir(), 'multiagent-r03-'));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  const backend = new JsonStorageBackend(directory);
  cleanup.push(() => backend.close());
  const domainContext = { emit: vi.fn(), logger: { warn: vi.fn() }, storage: { backend: { get: () => backend } } };
  const ledger = await RunLedger.open(new DomainFacility(
    domainContext as unknown as ConstructorParameters<typeof DomainFacility>[0], { backend: 'json' },
  ));
  cleanup.push(() => ledger.close());

  const room: RoomRecord = {
    roomId, mode, status: 'active', title: '交付房间', deliveryPolicy: 'responsive',
    configSnapshot: { configVersion: 1 }, budget: { limit: 1000, policy: 'alert' }, lastEventSeq: 0,
    createdAt: now, updatedAt: now,
  };
  await ledger.transaction(tx => {
    tx.put('rooms', room);
    tx.put('agents', root);
  });

  const live = new Map<string, TestAgent>();
  const sessions = new Set<string>();
  const get = vi.fn((id: string) => live.get(id));
  const stat = vi.fn(async (id: string) => sessions.has(id) ? { id } : undefined);
  const resume = vi.fn<NativePorts['agents']['resume']>(async ({ resumeSessionId, setup }) => {
    const agent = nativeAgent(resumeSessionId);
    await setup(setupContext(), agent);
    live.set(resumeSessionId, agent);
    return { agent, dispose: async () => { live.delete(resumeSessionId); } };
  });
  const native: NativePorts = {
    agents: { get, resume, create: async () => { throw new Error('总线投递不应创建 Session'); } },
    sessionPersistence: { stat },
    workspaceRegistry: { archivedSessionIds: [], archiveSession: async () => {} },
    llm: { listModels: async () => [{ id: model.model }] },
  };
  const runtime = new AgentRuntime(native, {
    readMember: id => ledger.get('agents', id), readTask: id => ledger.get('tasks', id), scopeOf: agent => agent.id,
    environment: () => ({ workingDirectory: directory, modePrompt: '房间协作规则', sandbox: 'read-only' }),
    composePreset: async () => {}, setSandbox: () => {}, restrictableTools: () => new Set(),
    installGuard: () => {}, taskPrompt: () => '', onConfigurationError: vi.fn(),
  });
  const forDelivery = vi.spyOn(runtime, 'forDelivery');
  const onSignal = vi.fn<(signal: RoomDeliverySignal) => void>();
  const onError = vi.fn();
  const bus = new RoomMessageBus({
    ledger, runtime, onSignal, onError, timeoutMs: { creation: creationTimeout },
    authorize: input => input.roomId === roomId && input.actor.source === 'model' && input.actor.agent.agentId === root.agentId,
    systemBinding: () => undefined, dispatchCommitted: () => false, canReadReport: () => false,
    buildContext: message => message.content, readSenderTurn: () => undefined,
  });
  cleanup.push(async () => { bus.close(); });

  const publish = (overrides: Partial<RoomPublishRequest> = {}) => bus.publish({
    roomId, actor: { source: 'model', agent: root }, senderSessionId: root.sessionId, senderTurn: 'send-turn',
    to: targetId, kind: 'notice', content: '请核对交付', idempotencyKey: 'send-message', ...overrides,
  });
  function bringOnline() {
    const agent = nativeAgent(targetId);
    live.set(targetId, agent);
    sessions.add(targetId);
    return agent;
  }
  return { ledger, room, bus, publish, bringOnline, live, sessions, get, stat, resume, forDelivery, onSignal, onError };
}

async function seedExecution(ledger: RunLedger, mode: ExecutionMode) {
  const execution = { status: 'assigned', attempt: 1, retryCount: 0, reworkCount: 0 } as const;
  await ledger.transaction(tx => {
    tx.put('runs', { runId, roomId, mode, status: 'running', configVersion: 1, planVersion: 0, activeGateCount: 0, updatedAt: now });
    if (mode === 'pipeline') {
      tx.put('pipelines', {
        pipelineId: 'pipeline', roomId, edges: [], agentBindings: { node: targetId },
        nodes: [{ nodeId: 'node', role: target.role, inputContract: {}, outputContract: {}, completionCriteria: '核对交付' }],
      });
      tx.put('pipeline_runs', {
        runId, roomId, pipelineId: 'pipeline', status: 'running', params: {}, currentStepId: subjectId, updatedAt: now,
      });
      tx.put('pipeline_steps', { ...execution, stepRunId: subjectId, runId, nodeId: 'node', lastEventSeq: 0 });
    } else {
      tx.put('tasks', {
        ...execution, runId, roomId, taskId: subjectId, taskVersion: 1, assigneeId: targetId,
        title: '验收', objective: '核对交付', acceptance: [], writeScope: [], dependsOn: [], priority: 'normal',
        createdBy: root.agentId, createdAt: now, updatedAt: now,
      });
    }
    tx.put('checkpoints', {
      checkpointId: 'checkpoint', runId, subjectId, subjectType: mode === 'pipeline' ? 'pipeline_step' : 'task',
      status: 'running', attempt: 1, lastEventSeq: 0, createdAt: now,
    });
  });
}

const dispatch = { kind: 'task_assign', runId, taskId: subjectId, taskVersion: 1, executionAttempt: 1 } as const;

function expectReview(ledger: RunLedger, mode: ExecutionMode, reason: 'session_missing' | 'resume_failed') {
  const review = { status: 'needs_review', reviewReason: reason };
  expect(ledger.get('runs', runId)).toMatchObject(review);
  if (mode === 'pipeline') {
    expect(ledger.get('pipeline_runs', runId)).toMatchObject({ status: 'needs_review', currentStepId: subjectId });
    expect(ledger.get('pipeline_steps', subjectId)).toMatchObject({ ...review, attempt: 1 });
  } else {
    expect(ledger.get('tasks', subjectId)).toMatchObject({ ...review, assigneeId: targetId, attempt: 1 });
  }
  expect(ledger.get('checkpoints', 'checkpoint')?.status).toBe('needs_review');
}

describe('R-03 临时执行者投递资格', () => {
  const temporary = { ...target, lifecycle: 'temporary', inRoster: false, currentTaskId: subjectId } as const;

  async function temporaryFixture(status: AgentRecord['status'] = 'active') {
    const f = await fixture();
    await seedExecution(f.ledger, 'supervisor');
    await f.ledger.update('tasks', subjectId, task => ({ ...task, execution: 'temporary-agent' }));
    await f.ledger.put('agents', { ...temporary, status });
    return f;
  }

  it('活跃临时执行者按持久会话单飞恢复，收到创建者的任务', async () => {
    const f = await temporaryFixture();
    f.sessions.add(temporary.sessionId);
    const [first] = await Promise.all([f.publish(dispatch), f.publish({ idempotencyKey: 'next' })]);
    await f.bus.flush();
    const agent = f.live.get(targetId);
    expect(f.resume).toHaveBeenCalledOnce();
    expect(agent?.followup).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      source: expect.objectContaining({ messageId: first.messageId, from: root.agentId }),
    }));
    const evidence = agent?.followup.mock.calls[0]?.[0];
    await f.bus.onInboxReceipt({ kind: 'inserted', sessionId: temporary.sessionId, evidence });
    await f.bus.flush();
    expect(agent?.followup).toHaveBeenCalledTimes(2);
    expect(f.resume).toHaveBeenCalledOnce();
  });

  it('创建中的临时目标保留队列，激活后投递', async () => {
    const f = await temporaryFixture('creating');
    const { messageId } = await f.publish(dispatch);
    await f.bus.flush();
    expect(f.ledger.get('mailbox', messageId)?.status).toBe('queued');
    expect(f.forDelivery).not.toHaveBeenCalled();
    const agent = f.bringOnline();
    await f.ledger.put('agents', temporary);
    f.bus.onAgentCreated();
    await f.bus.flush();
    expect(agent.followup).toHaveBeenCalledOnce();
    expect(f.resume).not.toHaveBeenCalled();
  });

  it('新 attempt 的派活不会被上一次未送达的派活压住', async () => {
    const f = await temporaryFixture();
    await f.ledger.put('rooms', { ...f.room, deliveryPolicy: 'conservative' });
    const agent = f.bringOnline();
    const first = await f.publish(dispatch);
    await f.bus.flush();
    expect(f.ledger.get('mailbox', first.messageId)?.status).toBe('queued');
    await f.ledger.update('tasks', subjectId, task => ({ ...task, attempt: 2 }));
    const retry = await f.publish({ ...dispatch, executionAttempt: 2, idempotencyKey: 'retry', senderTurn: 'retry-turn' });
    await f.bus.onSenderTurnEnd(root.sessionId, 'retry-turn', 'completed');
    await f.bus.flush();
    expect(f.ledger.get('mailbox', first.messageId)?.status).toBe('failed');
    expect(agent.followup).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      source: expect.objectContaining({ messageId: retry.messageId }),
    }));
  });

  it('释放后，原有排队消息转死信，新的消息直接拒投', async () => {
    const f = await temporaryFixture();
    f.sessions.add(temporary.sessionId);
    const { messageId } = await f.publish({ kind: 'question' });
    await f.bus.flush();
    expect(f.ledger.get('mailbox', messageId)?.status).toBe('queued');
    await f.ledger.update('agents', targetId, member => ({ ...member, status: 'archived' }));
    await f.bus.flush();
    await expect(f.publish({ idempotencyKey: 'after-release' })).rejects.toMatchObject({ code: 'room/unknown-target' });
    expect(f.ledger.get('mailbox', messageId)?.status).toBe('dead_letter');
    expect(f.forDelivery).not.toHaveBeenCalled();
    expect(f.resume).not.toHaveBeenCalled();
  });

  it('任务已终局时，即使临时档案仍为活跃也不允许恢复或投递', async () => {
    const f = await temporaryFixture();
    f.sessions.add(temporary.sessionId);
    await f.ledger.update('tasks', subjectId, row => ({ ...row, status: 'cancelled' }));
    await expect(f.publish()).rejects.toMatchObject({ code: 'room/unknown-target' });
    expect(f.forDelivery).not.toHaveBeenCalled();
    expect(f.resume).not.toHaveBeenCalled();
  });

  it('临时执行者会话缺失时，点对点通知也能使绑定任务和运行转待核验', async () => {
    const f = await temporaryFixture();
    const { messageId } = await f.publish();
    await f.bus.flush();
    expect(f.ledger.get('agents', targetId)?.status).toBe('orphaned');
    expect(f.ledger.get('mailbox', messageId)?.status).toBe('dead_letter');
    expectReview(f.ledger, 'supervisor', 'session_missing');
    expect(f.resume).not.toHaveBeenCalled();
  });
});

describe('R-03 总线目标可用性', () => {
  it.each([
    { label: '缺档', member: undefined },
    { label: '跨房间', member: { ...target, roomId: 'other-room', parentAgentId: 'other-room' } },
    { label: '已归档', member: { ...target, status: 'archived' } },
    { label: '已移出名单的常驻成员', member: { ...target, inRoster: false } },
    { label: '已释放的临时执行者', member: { ...target, lifecycle: 'temporary', inRoster: false } },
  ] as const)('$label的目标即使有在线实例也直接拒投', async ({ member }) => {
    const f = await fixture();
    await f.ledger.put('rooms', { ...f.room, roomId: 'other-room' });
    if (member) await f.ledger.put('agents', member);
    const agent = f.bringOnline();

    await expect(f.publish()).rejects.toMatchObject({ code: 'room/unknown-target' });
    await f.bus.flush();

    expect(f.ledger.list('mailbox')).toEqual([]);
    expect(f.forDelivery).not.toHaveBeenCalled();
    expect(f.resume).not.toHaveBeenCalled();
    expect(agent.followup).not.toHaveBeenCalled();
  });

  it('排队后归档的目标进入死信并报告不合格', async () => {
    const f = await fixture();
    await f.ledger.put('agents', target);
    const agent = f.bringOnline();
    const { messageId } = await f.publish({ kind: 'question' });
    await f.bus.flush();
    expect(f.ledger.get('mailbox', messageId)?.status).toBe('queued');

    await f.ledger.update('agents', targetId, member => ({ ...member, status: 'archived' }));
    await f.bus.onSenderTurnEnd(root.sessionId, 'send-turn', 'completed');
    await f.bus.flush();

    expect(f.ledger.get('mailbox', messageId)).toMatchObject({ status: 'dead_letter', attempt: 1 });
    expect(f.ledger.get('agents', targetId)?.status).toBe('archived');
    expect(f.onSignal).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      kind: 'unknown-target', code: 'room/unknown-target', reason: 'ineligible', message: expect.objectContaining({ messageId }),
    }));
    expect(f.forDelivery).not.toHaveBeenCalled();
    expect(f.resume).not.toHaveBeenCalled();
    expect(agent.followup).not.toHaveBeenCalled();
  });

  it('创建中的目标等待 onAgentCreated 唤醒，并复用上线后的实例', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const f = await fixture();
    await f.ledger.put('agents', { ...target, status: 'creating' });
    const { messageId } = await f.publish();
    await f.bus.flush();
    expect(f.ledger.get('mailbox', messageId)?.status).toBe('queued');
    expect(f.forDelivery).not.toHaveBeenCalled();

    const agent = f.bringOnline();
    await f.ledger.put('agents', target);
    expect(agent.followup).not.toHaveBeenCalled();
    f.bus.onAgentCreated();
    await vi.waitFor(() => expect(agent.followup).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      source: { kind: 'multiagent-room', messageId, from: root.agentId },
    })));
    await f.bus.onInboxReceipt({ kind: 'inserted', sessionId: targetId, evidence: agent.followup.mock.calls[0]?.[0] });
    await f.bus.flush();

    expect(f.ledger.get('mailbox', messageId)?.status).toBe('delivered');
    expect(f.get).toHaveBeenCalledExactlyOnceWith(targetId);
    expect(f.stat).not.toHaveBeenCalled();
    expect(f.resume).not.toHaveBeenCalled();
    expect(f.onError).not.toHaveBeenCalled();
  });

  it('创建超时只报警一次，保留排队和关联执行状态', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const f = await fixture();
    const creating = { ...target, status: 'creating' } as const;
    await f.ledger.put('agents', creating);
    await seedExecution(f.ledger, 'supervisor');
    const { messageId } = await f.publish(dispatch);
    await f.bus.flush();

    await vi.advanceTimersByTimeAsync(creationTimeout - 1);
    expect(f.onSignal).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(f.onSignal).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      kind: 'alert', reason: 'creation_timeout', message: expect.objectContaining({ messageId, status: 'queued' }),
    }));
    await vi.advanceTimersByTimeAsync(creationTimeout);
    await f.bus.flush();

    expect(f.onSignal).toHaveBeenCalledOnce();
    expect(f.ledger.get('mailbox', messageId)).toMatchObject({ status: 'queued', attempt: 1 });
    expect(f.ledger.get('mailbox', messageId)?.nextAttemptAt).toBeUndefined();
    expect(f.ledger.get('agents', targetId)).toEqual(creating);
    expect(f.ledger.get('runs', runId)?.status).toBe('running');
    expect(f.ledger.get('tasks', subjectId)?.status).toBe('assigned');
    expect(f.forDelivery).not.toHaveBeenCalled();
    expect(f.resume).not.toHaveBeenCalled();
    expect(f.onError).not.toHaveBeenCalled();
  });

  it('合格的冷目标恢复原 Session 后才发送', async () => {
    const f = await fixture();
    await f.ledger.put('agents', target);
    f.sessions.add(targetId);
    const { messageId } = await f.publish();
    await f.bus.flush();

    expect(f.stat).toHaveBeenCalledExactlyOnceWith(targetId);
    expect(f.resume).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      resumeSessionId: targetId, agentOptions: model, setup: expect.any(Function),
    }));
    const agent = f.live.get(targetId);
    expect(agent?.model.select).toHaveBeenCalledExactlyOnceWith(model);
    expect(agent?.followup).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      source: { kind: 'multiagent-room', messageId, from: root.agentId },
    }));
    expect(f.onError).not.toHaveBeenCalled();
  });

  describe.each(executionModes)('%s 关联账本', mode => {
    it.each(['active', 'orphaned'] as const)('%s 档案失联进死信并写入 session_missing', async status => {
      const f = await fixture(mode);
      await seedExecution(f.ledger, mode);
      const member = { ...target, status };
      await f.ledger.put('agents', member);
      const { messageId } = await f.publish(dispatch);
      await f.bus.flush();

      if (status === 'active') {
        expect(f.forDelivery).toHaveBeenCalledExactlyOnceWith(member);
        expect(f.get).toHaveBeenCalledWith(targetId);
        expect(f.stat).toHaveBeenCalledExactlyOnceWith(targetId);
        expect(await f.stat.mock.results[0]?.value).toBeUndefined();
      } else {
        expect(f.forDelivery).not.toHaveBeenCalled();
        expect(f.stat).not.toHaveBeenCalled();
      }
      expect(f.resume).not.toHaveBeenCalled();
      expect(f.ledger.get('agents', targetId)).toEqual({ ...target, status: 'orphaned' });
      expect(f.ledger.get('mailbox', messageId)).toMatchObject({ status: 'dead_letter', attempt: 1 });
      expectReview(f.ledger, mode, 'session_missing');
      expect(f.onSignal).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        kind: 'unknown-target', code: 'room/unknown-target', reason: 'session_missing', message: expect.objectContaining({ messageId }),
      }));
      expect(f.onError).not.toHaveBeenCalled();
    });

    it('冷恢复失败写入 resume_failed，保留活跃档案且不自动重试', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(now);
      const f = await fixture(mode);
      await seedExecution(f.ledger, mode);
      await f.ledger.put('agents', target);
      f.sessions.add(targetId);
      f.resume.mockRejectedValueOnce(new Error('原生 Session 恢复失败'));
      const { messageId } = await f.publish(dispatch);
      await f.bus.flush();
      await vi.advanceTimersByTimeAsync(60_000);
      f.bus.onAgentCreated();
      await f.bus.flush();

      expect(f.stat).toHaveBeenCalledExactlyOnceWith(targetId);
      expect(f.resume).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ resumeSessionId: targetId }));
      expect(f.live.has(targetId)).toBe(false);
      expect(f.ledger.get('agents', targetId)).toEqual(target);
      expect(f.ledger.get('mailbox', messageId)).toMatchObject({ status: 'failed', attempt: 1 });
      expect(f.ledger.get('mailbox', messageId)?.nextAttemptAt).toBeUndefined();
      expectReview(f.ledger, mode, 'resume_failed');
      expect(f.onSignal).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        kind: 'needs_review', reason: 'resume_failed', message: expect.objectContaining({ messageId }),
      }));
      expect(f.onError).not.toHaveBeenCalled();
    });
  });
});

describe('R-03 调度前的执行者可用性', () => {
  async function coordinatorFixture(mode: ExecutionMode) {
    const f = await fixture(mode);
    const tasks = new TaskManager({
      ledger: f.ledger,
      appendAssignment: () => { throw new Error('本用例不创建任务'); },
    });
    const notices: string[] = [];
    const coordinator = new RunCoordinator({
      ledger: f.ledger, tasks, bus: f.bus,
      notify: notice => { notices.push(`${notice.kind}:${notice.recipients.join(',')}`); },
    });
    return { ...f, coordinator, notices };
  }

  it('主管任务派发前执行者已归档：任务待核验、通知主控和用户、原绑定不变且不自动改派', async () => {
    const f = await coordinatorFixture('supervisor');
    await f.ledger.put('agents', { ...target, status: 'archived' });
    await seedExecution(f.ledger, 'supervisor');
    await f.coordinator.reconcile({ roomId, runId });

    expect(f.ledger.get('tasks', subjectId)).toMatchObject({
      status: 'needs_review', reviewReason: 'assignee_unavailable', assigneeId: targetId,
    });
    expect(f.notices).toContain('assignee_unavailable:root,user');
    expect(f.resume).not.toHaveBeenCalled();
    expect(f.ledger.list('mailbox').filter(row => row.kind === 'task_assign')).toHaveLength(0);
  });

  it('流水线工序绑定成员被归档：工序待核验、保留绑定并通知相关人员', async () => {
    const f = await coordinatorFixture('pipeline');
    await f.ledger.put('agents', { ...target, status: 'archived' });
    await seedExecution(f.ledger, 'pipeline');
    await f.coordinator.reconcile({ roomId, runId });

    expect(f.ledger.get('pipeline_steps', subjectId)).toMatchObject({ status: 'needs_review', reviewReason: 'assignee_unavailable' });
    expect(f.ledger.get('pipeline_runs', runId)?.status).toBe('needs_review');
    expect(f.notices).toContain('assignee_unavailable:root,user');
    expect(f.resume).not.toHaveBeenCalled();
  });
});
