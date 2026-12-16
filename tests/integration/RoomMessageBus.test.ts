import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain';
import { JsonStorageBackend } from '@deepseek-ai/dsh-storage-json';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DeliveryContext } from '../../src/application';
import type { DeliveryContextOptions } from '../../src/application';
import { messageLanding, PeerTransport, RoomMessageBus } from '../../src/bus';
import type { RoomDeliverySignal, RoomMessageBusOptions, RoomPublishRequest, SenderTurnOutcome } from '../../src/bus';
import type { NativeAgent } from '../../src/runtime';
import { RunLedger } from '../../src/storage';
import type { AgentRecord, MailboxRecord, PipelineStepRecord, RoomMode, RoomRecord, TaskRecord } from '../../src/types';
import { RoomEventLogView } from '../../src/views';

const start = 10_000;
const model = { provider: 'provider', model: 'model' };
const roomId = 'room';
const runId = 'run';
const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.useRealTimers();
});

function member(agentId: string, parentAgentId?: string): AgentRecord {
  return {
    agentId, roomId, sessionId: `${agentId}-session`, name: `${agentId}成员`, role: 'role', lifecycle: 'resident',
    inRoster: true, status: 'active', ...model, promptProfile: { rolePrompt: '角色' }, tools: {}, skills: [], exitGate: 'none',
    ...(parentAgentId ? { parentAgentId } : {}),
  };
}

const root = member('root');
const worker = member('worker', root.agentId);
const peer = member('peer', root.agentId);
const task: TaskRecord = {
  taskId: 'task', roomId, runId, assigneeId: worker.agentId, status: 'assigned', attempt: 1, retryCount: 0, reworkCount: 0,
  taskVersion: 1, title: '交付任务', objective: '写产物', acceptance: [], writeScope: [], dependsOn: [],
  priority: 'normal', createdBy: root.agentId, createdAt: start, updatedAt: start,
};

async function setup(mode: RoomMode = 'supervisor', overrides: Partial<RoomMessageBusOptions> = {},
  routing?: Pick<DeliveryContextOptions, 'snapshotFor' | 'onError'>) {
  const dir = await mkdtemp(join(tmpdir(), 'room-bus-'));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const open = async () => {
    const backend = new JsonStorageBackend(dir);
    cleanups.push(() => backend.close());
    const context = { emit: vi.fn(), logger: { warn: vi.fn() }, storage: { backend: { get: () => backend } } };
    const ledger = await RunLedger.open(new DomainFacility(context as unknown as ConstructorParameters<typeof DomainFacility>[0], { backend: 'json' }));
    cleanups.push(() => ledger.close());
    return ledger;
  };
  const ledger = await open();
  const room: RoomRecord = {
    roomId, mode, title: '协作房间', status: 'active', lastEventSeq: 0,
    configSnapshot: { configVersion: 1, model }, budget: { limit: 1000, policy: 'alert' }, createdAt: start, updatedAt: start,
  };
  await ledger.transaction(tx => {
    tx.put('rooms', room);
    for (const record of [root, worker, peer]) tx.put('agents', record);
    tx.put('runs', { runId, roomId, mode, status: 'running', configVersion: 1, planVersion: 0, activeGateCount: 0, updatedAt: start });
  });
  const attempts: { agentId: string; message: unknown }[] = [];
  const followup = vi.fn((agentId: string, message: unknown) => { attempts.push({ agentId, message }); });
  const runtime = {
    forDelivery: vi.fn(async (record: AgentRecord) => {
      const agent: NativeAgent & { followup(message: unknown): void } = {
        id: record.agentId, session: { id: record.sessionId }, status: 'running',
        inbox: { nextTurn: [], nextStep: [], clear() {} }, model: { select() {} }, cancel() {}, async whenIdle() {},
        followup: message => followup(record.agentId, message),
      };
      return { kind: 'ready' as const, agent };
    }),
  };
  let now = start;
  const errors: unknown[] = [];
  const signals: RoomDeliverySignal[] = [];
  const turns = new Map<string, SenderTurnOutcome>();
  const bindings = vi.fn((_request: RoomPublishRequest) => worker.agentId as string | undefined);
  const routerFor = (storage: RunLedger) => new DeliveryContext({ ledger: storage, events: new RoomEventLogView({ ledger: storage }), ...routing });
  const configure = (storage: RunLedger) => {
    const router = routing && routerFor(storage);
    const bus = new RoomMessageBus({
      ledger: storage, runtime, authorize: () => true, systemBinding: bindings,
      dispatchCommitted: (message, reader) => !!message.taskId && reader.get('tasks', message.taskId)?.assigneeId === message.targetId,
      canReadReport: () => true, buildContext: message => router ? router.buildContext(message) : message.content,
      readSenderTurn: (sessionId, turn) => turns.get(`${sessionId}:${turn}`), now: () => now,
      timeoutMs: { insertion: 100, claim: 200, creation: 400 },
      onSignal: signal => signals.push(signal), onError: error => errors.push(error), ...overrides,
    });
    cleanups.push(async () => {
      await bus.close();
      expect(errors).toEqual([]);
    });
    return bus;
  };
  const bus = configure(ledger);
  let requests = 0;
  const request = (overrides: Partial<RoomPublishRequest> = {}): RoomPublishRequest => ({
    roomId, runId, actor: { source: 'model', agent: root }, senderSessionId: root.sessionId, senderTurn: 'sender-1',
    kind: 'notice', content: '房间里的消息', to: worker.name, idempotencyKey: `request-${++requests}`, ...overrides,
  });
  const row = (messageId: string) => ledger.get('mailbox', messageId);
  return { dir, ledger, room, bus, configure, router: routerFor(ledger), row, request, attempts, followup, signals, turns, bindings, open,
    advance: (ms: number) => { now += ms; } };
}

type Setup = Awaited<ReturnType<typeof setup>>;

function source(row: MailboxRecord | undefined) {
  if (!row) throw new Error('缺少测试消息');
  return { kind: 'multiagent-room', messageId: row.messageId, runId: row.runId, from: row.from };
}

async function insert(setup: Setup, messageId: string, sessionId = worker.sessionId) {
  await setup.bus.onInboxReceipt({ kind: 'inserted', sessionId, evidence: source(setup.row(messageId)) });
}

describe('Task 4.1 消息总线和原生回执', () => {
  it('八类消息映射到各自权威落点，业务模型入口拒绝另外四种及非法收轮和超限', async () => {
    const s = await setup();
    expect(['user_input', 'control', 'system_notice', 'question', 'notice', 'task_assign', 'task_report', 'node_result'].map(
      kind => messageLanding(kind as RoomPublishRequest['kind']),
    )).toEqual(['native-session', 'control-ledger', 'peer-inbox', 'peer-inbox', 'peer-inbox', 'peer-inbox', 'peer-inbox', 'internal-result']);
    for (const kind of ['user_input', 'control', 'system_notice', 'node_result'] as const) {
      await expect(s.bus.publish(s.request({ kind }))).rejects.toMatchObject({ code: 'room/invalid-kind' });
    }
    await expect(s.bus.publish(s.request({ kind: 'question', turnAction: 'continue' }))).rejects.toMatchObject({ code: 'room/invalid-turn-action' });
    await expect(s.bus.publish(s.request({ content: '长'.repeat(23_000) }))).rejects.toMatchObject({ code: 'room/message-too-large' });
    await expect(s.bus.publish(s.request({ artifacts: Array.from({ length: 33 }, () => ({ path: '产物' })) })))
      .rejects.toMatchObject({ code: 'room/message-too-large' });
    expect(s.ledger.list('mailbox')).toEqual([]);
    const system = await s.bus.publish(s.request({ kind: 'system_notice', actor: { source: 'system', actorId: 'orchestrator' } }));
    expect(s.row(system.messageId)).toMatchObject({ kind: 'system_notice', deliveryMode: 'immediate' });
  });

  it('同名房间的成员不能互相点名或冒充发送者，广播重放只投递给本房成员', async () => {
    const s = await setup('roundtable');
    const outside = { ...member('outside'), roomId: 'another-room' };
    await s.ledger.transaction(tx => {
      tx.put('rooms', { ...s.room, roomId: outside.roomId });
      tx.put('agents', outside);
      tx.put('agents', { ...member('namesake', outside.agentId), roomId: outside.roomId, name: worker.name });
    });
    for (const to of [outside.agentId, outside.name]) {
      await expect(s.bus.publish(s.request({ to }))).rejects.toMatchObject({ code: 'room/unknown-target' });
    }
    await expect(s.bus.publish(s.request({ actor: { source: 'model', agent: outside }, senderSessionId: outside.sessionId })))
      .rejects.toMatchObject({ code: 'room/forbidden-target' });
    expect(s.ledger.list('mailbox')).toEqual([]);
    const request = s.request({ to: 'broadcast' });
    const [first, replay] = await Promise.all([s.bus.publish(request), s.bus.publish(request)]);
    expect(replay).toEqual(first);
    expect(s.ledger.list('mailbox').map(row => row.targetId).sort()).toEqual([peer.agentId, worker.agentId]);
    await s.bus.onSenderTurnEnd(root.sessionId, request.senderTurn!, 'completed');
    await s.bus.flush();
    expect(s.attempts.map(item => item.agentId).sort()).toEqual([peer.agentId, worker.agentId]);
    const named = await s.bus.publish(s.request({ to: worker.name, senderTurn: 'sender-2' }));
    expect(s.row(named.messageId)?.targetId).toBe(worker.agentId);
  });

  it('提问与显式收轮汇报走屏障，进度通知立即处理，只有匹配的正常发送轮才放行', async () => {
    const s = await setup();
    const question = await s.bus.publish(s.request({ kind: 'question' }));
    const progress = await s.bus.publish(s.request({ to: peer.agentId }));
    const report = await s.bus.publish(s.request({ actor: { source: 'model', agent: worker }, senderSessionId: worker.sessionId,
      senderTurn: 'report-1', to: 'supervisor', kind: 'task_report', turnAction: 'end' }));
    await s.bus.flush();
    expect(s.row(question.messageId)).toMatchObject({ status: 'queued', deliveryMode: 'barrier', deliveryIntent: 'final' });
    expect(s.row(progress.messageId)).toMatchObject({ status: 'delivering', deliveryMode: 'immediate', deliveryIntent: 'progress' });
    expect(s.row(report.messageId)).toMatchObject({ status: 'queued', deliveryMode: 'barrier' });
    await s.bus.onSenderTurnEnd(peer.sessionId, 'sender-1', 'completed');
    await s.bus.onSenderTurnEnd(root.sessionId, 'wrong-turn', 'completed');
    await s.bus.flush();
    expect(s.attempts.map(item => item.agentId)).toEqual([peer.agentId]);
    await s.bus.onSenderTurnEnd(root.sessionId, 'sender-1', 'completed');
    await s.bus.onSenderTurnEnd(worker.sessionId, 'report-1', 'completed');
    await s.bus.flush();
    expect(s.attempts.map(item => item.agentId).sort()).toEqual([peer.agentId, root.agentId, worker.agentId].sort());
  });

  it('新策略只影响新消息，后发即时消息等屏障消息的真实插入回执', async () => {
    const s = await setup();
    const first = await s.bus.publish(s.request({ kind: 'task_assign', taskId: task.taskId, taskVersion: 1 }));
    await s.ledger.put('rooms', { ...s.room, deliveryPolicy: 'responsive' });
    const second = await s.bus.publish(s.request({ kind: 'task_assign', taskId: 'task-2', taskVersion: 1 }));
    await s.bus.flush();
    expect(s.row(first.messageId)).toMatchObject({ deliveryMode: 'barrier', sequenceNo: 1 });
    expect(s.row(second.messageId)).toMatchObject({ deliveryMode: 'immediate', sequenceNo: 2, status: 'queued' });
    expect(s.attempts).toHaveLength(0);
    await s.bus.onSenderTurnEnd(root.sessionId, 'sender-1', 'completed');
    await s.bus.flush();
    expect(s.attempts).toHaveLength(1);
    await insert(s, first.messageId);
    await s.bus.flush();
    expect(s.attempts).toHaveLength(2);
    expect(s.row(second.messageId)?.status).toBe('delivering');
  });

  it('跨发送会话的同任务更新必须等首派和更早版本的回执', async () => {
    const s = await setup();
    const first = await s.bus.publish(s.request({ kind: 'task_assign', taskId: task.taskId, taskVersion: 1 }));
    await s.ledger.put('rooms', { ...s.room, deliveryPolicy: 'responsive' });
    await s.ledger.put('tasks', task);
    const update = (version: number, senderSessionId: string) => s.bus.publish(s.request({
      kind: 'task_assign', actor: { source: 'user', userId: 'user' }, senderSessionId, senderTurn: 'update',
      taskId: task.taskId, taskVersion: version, payload: { isUpdate: true },
    }));
    const second = await update(2, 'ui-2');
    const third = await update(3, 'ui-3');
    await s.bus.flush();
    expect(s.attempts).toHaveLength(0);
    await s.bus.onSenderTurnEnd(root.sessionId, 'sender-1', 'completed');
    await s.bus.flush();
    await insert(s, first.messageId);
    await s.bus.flush();
    expect(s.row(second.messageId)?.status).toBe('delivering');
    expect(s.row(third.messageId)?.status).toBe('queued');
    await insert(s, second.messageId);
    await s.bus.flush();
    expect(s.row(third.messageId)?.status).toBe('delivering');
  });

  it('广播逐目标编号，并发重放只写一次，重开后的序号接续旧记录', async () => {
    const s = await setup('roundtable');
    const first = await s.bus.publish(s.request({ kind: 'question' }));
    const request = s.request({ to: 'broadcast', idempotencyKey: 'broadcast-once' });
    const [broadcast, replay] = await Promise.all([s.bus.publish(request), s.bus.publish(request)]);
    expect(replay).toEqual(broadcast);
    expect(broadcast.messageIds.map(id => s.row(id))).toEqual(expect.arrayContaining([
      expect.objectContaining({ targetId: worker.agentId, sequenceNo: 2, to: 'broadcast', deliveryMode: 'barrier' }),
      expect.objectContaining({ targetId: peer.agentId, sequenceNo: 1, to: 'broadcast', deliveryMode: 'barrier' }),
    ]));
    await expect(s.bus.publish({ ...request, content: '改过了' })).rejects.toMatchObject({ code: 'room/message-conflict' });
    expect(s.row(first.messageId)?.sequenceNo).toBe(1);
    await s.bus.flush();
    await s.bus.close();
    await s.ledger.close();
    const reopened = await s.open();
    const newBus = s.configure(reopened);
    const next = await newBus.publish(s.request({ kind: 'question' }));
    expect(reopened.get('mailbox', next.messageId)?.sequenceNo).toBe(3);
  });

  it('无模型发送轮的系统派发同时需要授权、绑定和已提交事实，附加任务事务提交后才可见', async () => {
    let authorized = true;
    const s = await setup('supervisor', { authorize: () => authorized });
    const request = s.request({ kind: 'task_assign', actor: { source: 'system', actorId: 'orchestrator' },
      senderSessionId: 'controller', taskId: task.taskId, taskVersion: 1 });
    delete request.senderTurn;
    authorized = false;
    await expect(s.bus.publish(request)).rejects.toMatchObject({ code: 'room/forbidden-target' });
    authorized = true;
    s.bindings.mockReturnValueOnce(undefined);
    await expect(s.bus.publish(request)).rejects.toMatchObject({ code: 'room/forbidden-target' });
    const queued = await s.bus.publish(request);
    await s.bus.flush();
    expect(s.row(queued.messageId)?.status).toBe('queued');
    expect(s.attempts).toHaveLength(0);
    await s.ledger.transaction(tx => {
      tx.put('tasks', task);
      const added = s.bus.append(tx, { ...request, idempotencyKey: 'joined' });
      expect(tx.get('mailbox', added.messageId)).toBeDefined();
      expect(s.row(added.messageId)).toBeUndefined();
      expect(s.ledger.get('tasks', task.taskId)).toBeUndefined();
    });
    await s.bus.flush();
    expect(s.attempts).toHaveLength(1);
    await insert(s, queued.messageId);
    await s.bus.flush();
    expect(s.attempts).toHaveLength(2);
  });

  it('确认送达与领取需匹配 Session 和来源，业务完成还需匹配领取轮和关联号', async () => {
    const s = await setup();
    const { messageId, delivery } = await s.bus.publish(s.request({ correlationId: 'question-7' }));
    expect(delivery).toBe('queued');
    await s.bus.flush();
    const evidence = source(s.row(messageId));
    await s.bus.onInboxReceipt({ kind: 'inserted', sessionId: peer.sessionId, evidence });
    await s.bus.onInboxReceipt({ kind: 'inserted', sessionId: worker.sessionId, evidence: { ...evidence, from: 'wrong' } });
    expect(s.row(messageId)?.status).toBe('delivering');
    const business = { roomId, sessionId: worker.sessionId, turn: 'receiver-3', correlationId: 'question-7' };
    await s.bus.onBusinessCompleted(business);
    await insert(s, messageId);
    await insert(s, messageId);
    expect(s.row(messageId)).toMatchObject({ status: 'delivered', deliveredAt: start });
    await s.bus.onInboxReceipt({ kind: 'claimed', sessionId: worker.sessionId, turn: 'receiver-3', evidence });
    await s.bus.onInboxReceipt({ kind: 'claimed', sessionId: worker.sessionId, turn: 'wrong', evidence });
    await s.bus.onInboxReceipt({ kind: 'discarded', sessionId: worker.sessionId, evidence });
    await insert(s, messageId);
    await s.bus.onBusinessCompleted({ ...business, turn: 'wrong' });
    await s.bus.onBusinessCompleted({ ...business, correlationId: 'different' });
    expect(s.row(messageId)).toMatchObject({ status: 'claimed', claimedTurn: 'receiver-3' });
    await s.bus.onBusinessCompleted(business);
    await s.bus.onBusinessCompleted(business);
    expect(s.row(messageId)).toMatchObject({ status: 'completed', completedAt: start });
    expect(s.signals.map(signal => signal.kind)).toEqual(['inserted', 'claimed', 'completed']);
  });

  it('followup 同步发出原生插入通知时，两条消息仍依序送达', async () => {
    const s = await setup();
    const receipts: Promise<void>[] = [];
    s.followup.mockImplementation((_agentId, message) => {
      receipts.push(s.bus.onInboxReceipt({ kind: 'inserted', sessionId: worker.sessionId, evidence: { message } }));
    });
    const [first, second] = await Promise.all([s.bus.publish(s.request()), s.bus.publish(s.request())]);
    await s.bus.flush();
    await Promise.all(receipts);
    await s.bus.flush();
    await Promise.all(receipts);
    expect(s.row(first.messageId)).toMatchObject({ status: 'delivered', sequenceNo: 1 });
    expect(s.row(second.messageId)).toMatchObject({ status: 'delivered', sequenceNo: 2 });
    expect(s.followup.mock.calls.map(([, message]) => new PeerTransport().matches(s.row(first.messageId)!, message)))
      .toEqual([true, false]);
  });

  it('领取可先于插入通知，任务完成还要匹配执行次数，未领取消息可由原生丢弃', async () => {
    const s = await setup();
    const first = await s.bus.publish(s.request({ taskId: task.taskId, executionAttempt: 4 }));
    const second = await s.bus.publish(s.request());
    await s.bus.onInboxReceipt({ kind: 'claimed', sessionId: worker.sessionId, turn: '4', evidence: source(s.row(first.messageId)) });
    await insert(s, first.messageId);
    await s.bus.onBusinessCompleted({ roomId, runId, sessionId: worker.sessionId, turn: '4', taskId: task.taskId, executionAttempt: 1 });
    expect(s.row(first.messageId)?.status).toBe('claimed');
    await s.bus.onBusinessCompleted({ roomId, runId, sessionId: worker.sessionId, turn: '4', taskId: task.taskId, executionAttempt: 4 });
    await s.bus.flush();
    await s.bus.onInboxReceipt({ kind: 'discarded', sessionId: worker.sessionId, evidence: source(s.row(second.messageId)) });
    expect(s.row(first.messageId)?.status).toBe('completed');
    expect(s.row(second.messageId)?.status).toBe('discarded');
  });

  it('异常收轮挂起未插入的两种路径，保留真实的迟到回执和已领取记录', async () => {
    const s = await setup('roundtable');
    const immediate = await s.bus.publish(s.request());
    const question = await s.bus.publish(s.request({ to: peer.agentId, kind: 'question' }));
    const already = await s.bus.publish(s.request({ to: root.agentId, actor: { source: 'model', agent: worker },
      senderSessionId: worker.sessionId, senderTurn: 'sender-2' }));
    await s.bus.flush();
    await s.bus.onInboxReceipt({ kind: 'claimed', sessionId: root.sessionId, turn: '7', evidence: source(s.row(already.messageId)) });
    await s.bus.onSenderTurnEnd(worker.sessionId, 'sender-2', 'error');
    await s.bus.onSenderTurnEnd(root.sessionId, 'sender-1', 'aborted');
    await s.bus.onSenderTurnEnd(root.sessionId, 'sender-1', 'aborted');
    await s.bus.flush();
    expect(s.row(question.messageId)).toMatchObject({ status: 'suspended', suspendedBy: 'system', suspendReason: 'sender_turn_aborted' });
    expect(s.row(immediate.messageId)).toMatchObject({ status: 'suspended', suspendedAt: start });
    expect(s.row(already.messageId)?.status).toBe('claimed');
    expect(s.ledger.list('audit').map(entry => entry.action)).toEqual(['suspend', 'suspend']);
    await insert(s, immediate.messageId);
    expect(s.row(immediate.messageId)?.status).toBe('delivered');
    expect(s.row(question.messageId)?.status).toBe('suspended');
  });

  it('假时钟触发 2、8、30 秒退避，第四次失败进死信，已插入未领取只告警', async () => {
    const s = await setup();
    const first = await s.bus.publish(s.request());
    await s.bus.flush();
    for (const [index, delay] of [2000, 8000, 30_000].entries()) {
      s.advance(100);
      await s.bus.flush();
      expect(s.row(first.messageId)).toMatchObject({ status: 'queued', attempt: index + 2 });
      s.advance(delay - 1);
      await s.bus.flush();
      expect(s.attempts).toHaveLength(index + 1);
      s.advance(1);
      await s.bus.flush();
      expect(s.attempts).toHaveLength(index + 2);
    }
    s.advance(100);
    await s.bus.flush();
    expect(s.row(first.messageId)).toMatchObject({ status: 'dead_letter', attempt: 4 });
    const alertOnly = await s.bus.publish(s.request());
    await s.bus.flush();
    await insert(s, alertOnly.messageId);
    s.advance(1000);
    await s.bus.flush();
    await s.bus.flush();
    expect(s.row(alertOnly.messageId)).toMatchObject({ status: 'delivered', attempt: 1 });
    expect(s.attempts).toHaveLength(5);
    expect(s.signals.filter(signal => signal.kind === 'alert').map(signal => signal.reason)).toEqual(['dead_letter', 'unclaimed']);
  });

  it('可能触发工作且送达不明的指派转核验，持久插入证据可补回丢失的回执', async () => {
    const reread: unknown[] = [];
    const s = await setup('supervisor', { readInboxEvidence: async message => message.kind === 'task_assign' ? undefined : reread });
    await s.ledger.transaction(tx => {
      tx.put('rooms', { ...s.room, deliveryPolicy: 'responsive' });
      tx.put('tasks', task);
    });
    const assignment = await s.bus.publish(s.request({ kind: 'task_assign', taskId: task.taskId, taskVersion: 1 }));
    await s.bus.flush();
    s.advance(100);
    await s.bus.flush();
    expect(s.row(assignment.messageId)).toMatchObject({ status: 'suspended', attempt: 1 });
    expect(s.ledger.get('tasks', task.taskId)).toMatchObject({ status: 'needs_review', reviewReason: 'delivery_unconfirmed' });
    const blocked = await s.bus.publish(s.request());
    const notice = await s.bus.publish(s.request({ to: peer.agentId }));
    await s.bus.flush();
    expect(s.row(blocked.messageId)?.status).toBe('queued');
    reread.push(s.attempts.find(item => item.agentId === peer.agentId)?.message);
    s.advance(100);
    await s.bus.flush();
    expect(s.row(notice.messageId)).toMatchObject({ status: 'delivered', attempt: 1 });
  });

  it.each(['multiagent-room', 'agent-message'] as const)('原生 %s 来源随 JSONL 重新读取，仍可从账本定位原消息', async mode => {
    const transport = new PeerTransport(mode);
    const s = await setup('supervisor', { transport });
    const { messageId } = await s.bus.publish(s.request());
    await s.bus.flush();
    const outgoing = s.attempts[0]?.message;
    expect(outgoing).toMatchObject({ role: 'user', source: { kind: mode } });
    const path = join(s.dir, 'session.jsonl');
    await writeFile(path, `${JSON.stringify({ type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, inserted: [outgoing] } })}\n`);
    const evidence: unknown = JSON.parse((await readFile(path, 'utf8')).trim());
    await s.bus.close();
    await s.ledger.close();
    const reopened = await s.open();
    const newBus = s.configure(reopened);
    await newBus.onInboxReceipt({ kind: 'inserted', sessionId: worker.sessionId, evidence });
    expect(reopened.get('mailbox', messageId)?.status).toBe('delivered');
    expect(s.attempts).toHaveLength(1);
  });
});

describe('v0.2.1 任务 1.2 生产投递上下文', () => {
  it('主管派发指定任务时，原生 Inbox 收到任务合同和已放行的上游引用', async () => {
    const s = await setup('supervisor', {}, {});
    const upstream = { ...task, taskId: 'upstream', status: 'completed' as const, assigneeId: peer.agentId, artifactRef: 'out/upstream.md' };
    const assignment = { ...task, dependsOn: [upstream.taskId], acceptance: ['验收内容'], writeScope: ['out/main.md'] };
    await s.ledger.transaction(tx => {
      tx.put('rooms', { ...s.room, deliveryPolicy: 'responsive' });
      tx.put('tasks', upstream);
      tx.put('tasks', { ...task, taskId: 'unrelated', title: '不相干的任务', status: 'running', artifactRef: 'out/unrelated.md' });
      tx.put('tasks', assignment);
    });
    const receipt = await s.bus.publish(s.request({ kind: 'task_assign', taskId: task.taskId, taskVersion: 1, content: '完成本次交付' }));
    await s.bus.flush();
    expect(s.attempts).toHaveLength(1);
    expect(s.attempts[0]).toMatchObject({ agentId: worker.agentId, message: { source: { messageId: receipt.messageId }, content: [{
      type: 'text', text: expect.stringContaining('完成本次交付\n\n'),
    }] } });
    const outgoing = JSON.stringify(s.attempts[0]?.message);
    expect(outgoing).toContain('验收内容');
    expect(outgoing).toContain('out/main.md');
    expect(outgoing).toContain('out/upstream.md');
    expect(outgoing).not.toContain('unrelated');
    expect(s.row(receipt.messageId)?.content).toBe('完成本次交付');
    await insert(s, receipt.messageId);
    expect(s.row(receipt.messageId)?.status).toBe('delivered');
  });

  it('过期任务版本或 attempt 及另一个运行的产物都不会被追加', async () => {
    const s = await setup('supervisor', {}, {});
    await s.ledger.transaction(tx => tx.put('tasks', task));
    const receipt = await s.bus.publish(s.request({ kind: 'task_assign', taskId: task.taskId, taskVersion: 1 }));
    const message = s.row(receipt.messageId)!;
    expect(s.router.planFor(message)?.task?.taskVersion).toBe(1);
    await s.ledger.transaction(tx => tx.put('tasks', { ...task, taskVersion: 2 }));
    expect(s.router.planFor(message)?.task).toBeUndefined();
    await s.ledger.transaction(tx => tx.put('tasks', { ...task, attempt: 2 }));
    expect(s.router.planFor(message)?.task).toBeUndefined();
    await s.ledger.transaction(tx => {
      tx.put('tasks', { ...task, taskId: 'foreign-output', runId: 'another-run', status: 'completed', artifactRef: 'out/foreign.md' });
      tx.put('tasks', { ...task, dependsOn: ['foreign-output'] });
    });
    expect(s.router.planFor(message)).toMatchObject({ artifacts: [] });
    expect(s.router.buildContext(message)).toBe(message.content);
  });

  it('汇报只进入原定收件人的 Inbox，后续通知不重放汇报或正文', async () => {
    const s = await setup('supervisor', {}, {});
    const report = await s.bus.publish(s.request({ actor: { source: 'model', agent: worker }, senderSessionId: worker.sessionId,
      to: 'supervisor', kind: 'task_report', content: '仅主管可读的汇报', artifacts: [{ path: 'out/report.md' }],
    }));
    await s.bus.flush();
    const message = s.row(report.messageId)!;
    expect(s.ledger.get('reports', report.messageId)).toMatchObject({ toAgentId: root.agentId });
    expect(s.router.planFor(message)).toMatchObject({
      messages: [{ kind: 'report', contentRef: report.messageId }], reports: [{ reportId: report.messageId }],
    });
    expect(s.router.planFor({ ...message, targetId: peer.agentId })).toBeUndefined();
    expect(s.attempts[0]?.agentId).toBe(root.agentId);
    expect(JSON.stringify(s.attempts[0]?.message)).toContain('out/report.md');
    await insert(s, report.messageId, root.sessionId);
    await s.bus.publish(s.request({ to: peer.agentId, content: '这是另一条通知' }));
    await s.bus.flush();
    expect(s.attempts[1]).toMatchObject({ agentId: peer.agentId, message: { content: [{ text: '这是另一条通知' }] } });
  });

  it('圆桌屏障放行后逐成员投递共享新消息，定向此前的私信不会被重放', async () => {
    const snapshot = { revision: 4, settled: ['一致方案'], disputes: ['未决问题'], stances: { worker: '支持' } };
    const s = await setup('roundtable', {}, { snapshotFor: () => snapshot });
    const direct = await s.bus.publish(s.request({ to: peer.agentId, content: '定向指令' }));
    await s.bus.flush();
    await insert(s, direct.messageId, peer.sessionId);
    const broadcast = await s.bus.publish(s.request({ to: 'broadcast', content: '全员新增发言' }));
    await s.bus.flush();
    expect(s.attempts).toHaveLength(1);
    await s.bus.onSenderTurnEnd(root.sessionId, 'sender-1', 'completed');
    await s.bus.flush();
    expect(s.attempts.slice(1)).toEqual(expect.arrayContaining([worker.agentId, peer.agentId].map(agentId =>
      expect.objectContaining({ agentId, message: expect.objectContaining({ content: [{ type: 'text', text: '全员新增发言' }] }) }),
    )));
    expect(s.attempts).toHaveLength(3);
    for (const id of broadcast.messageIds) {
      expect(s.router.planFor(s.row(id)!)).toMatchObject({ messages: [{ contentRef: id }], snapshot });
    }
    for (const member of [root, worker, peer]) {
      expect(s.router.roundtablePrompt(member)).toBe(JSON.stringify({ roundtable: { consensus: snapshot } }));
    }
  });

  it('沿用临时执行者提问的明确回复方式，保持原消息 ID', async () => {
    const s = await setup('supervisor', {}, {});
    const temporary: AgentRecord = { ...worker, lifecycle: 'temporary', inRoster: false, currentTaskId: task.taskId };
    const tempTask = { ...task, status: 'running' as const, execution: 'temporary-agent' as const,
      temporaryParentAgentId: root.agentId, temporaryRolePrompt: '临时任务' };
    await s.ledger.transaction(tx => {
      tx.put('agents', temporary);
      tx.put('tasks', tempTask);
    });
    const { messageId } = await s.bus.publish(s.request({ actor: { source: 'model', agent: temporary }, senderSessionId: temporary.sessionId,
      to: 'supervisor', kind: 'question', taskId: task.taskId, content: '需要确认输入',
    }));
    await s.bus.onSenderTurnEnd(temporary.sessionId, 'sender-1', 'completed');
    await s.bus.flush();
    expect(s.attempts).toMatchObject([{ agentId: root.agentId, message: { source: { messageId }, content: [{
      type: 'text', text: `需要确认输入\n\n请用 room_message 向 ${temporary.agentId} 发送 notice 回复，correlationId 填写 ${messageId}。`,
    }] } }]);
  });

  it.each([true, false])('流水线只交接前序清单和同一次执行的文件引用，清单身份匹配=%s', async valid => {
    const errors = vi.fn();
    const s = await setup('pipeline', { dispatchCommitted: () => true }, { onError: errors });
    const manifest = 'upstream-manifest.json';
    const outputFile = 'upstream.md';
    await writeFile(join(s.dir, outputFile), '上游产物');
    await writeFile(join(s.dir, manifest), JSON.stringify({ runId, stepRunId: 'step-a', nodeId: 'A', attempt: valid ? 2 : 1,
      status: 'completed', summary: '上游已完成', artifacts: [{ path: outputFile, role: 'draft' }], createdAt: start,
    }));
    const step = { runId, lastEventSeq: 0, attempt: 2, retryCount: 1, reworkCount: 0 };
    const upstream: PipelineStepRecord = { ...step, stepRunId: 'step-a', nodeId: 'A', status: 'completed', outputRef: manifest };
    await s.ledger.transaction(tx => {
      tx.put('rooms', { ...s.room, configSnapshot: { ...s.room.configSnapshot, workingDirectory: s.dir } });
      tx.put('pipelines', { roomId, pipelineId: 'pipeline', agentBindings: { A: peer.agentId, B: worker.agentId, C: peer.agentId },
        nodes: ['A', 'B', 'C'].map(nodeId => ({ nodeId, role: nodeId, inputContract: {}, outputContract: { objective: `执行 ${nodeId}` },
          completionCriteria: `完成 ${nodeId}` })), edges: [{ from: 'A', to: 'B' }, { from: 'B', to: 'C' }],
      });
      tx.put('pipeline_runs', { roomId, runId, pipelineId: 'pipeline', status: 'running', params: {}, currentStepId: 'step-b', updatedAt: start });
      tx.put('pipeline_steps', upstream);
      tx.put('pipeline_steps', { ...step, stepRunId: 'step-b', nodeId: 'B', status: 'assigned' });
      tx.put('pipeline_steps', { ...step, stepRunId: 'step-c', nodeId: 'C', status: 'pending', outputRef: 'downstream-private.json' });
    });
    const { messageId } = await s.bus.publish({ roomId, runId, actor: { source: 'system', actorId: 'orchestrator' },
      senderSessionId: root.sessionId, to: worker.agentId, kind: 'task_assign', taskId: 'step-b', taskVersion: 1,
      executionAttempt: 2, idempotencyKey: 'assign-step-b', content: '开始本工序',
    });
    await s.bus.flush();
    expect(s.attempts[0]).toMatchObject({ agentId: worker.agentId, message: { source: { messageId } } });
    const outgoing = JSON.stringify(s.attempts[0]?.message);
    expect(outgoing).toContain('开始本工序');
    expect(outgoing).toContain('完成 B');
    expect(outgoing).toContain(manifest);
    expect(outgoing.includes(outputFile)).toBe(valid);
    expect(outgoing).not.toContain('downstream-private');
    expect(outgoing).not.toContain('完成 C');
    expect(errors).toHaveBeenCalledTimes(valid ? 0 : 1);
  });
});
