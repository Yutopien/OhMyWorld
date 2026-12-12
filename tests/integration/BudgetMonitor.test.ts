import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain';
import { JsonStorageBackend } from '@deepseek-ai/dsh-storage-json';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseDocument } from 'yaml';
import { apply } from '../../src';
import { RoomOperations, RunCoordinator } from '../../src/application';
import type { RoomPublishRequest } from '../../src/bus';
import { RoomMessageBus } from '../../src/bus';
import { ApprovalManager, BudgetMonitor, TaskManager } from '../../src/domain';
import type { BudgetNotice } from '../../src/domain';
import type { RoomEventSource } from '../../src/events';
import { MailboxReconciliation, RecoveryCoordinator } from '../../src/recovery';
import type { RecoveryCoordinatorOptions } from '../../src/recovery';
import { SessionReaders } from '../../src/runtime';
import { RunLedger } from '../../src/storage';
import type { AgentRecord, BudgetConfig, RoomRecord, RunRecord, TaskRecord, TokenUsage } from '../../src/types';
import { RoomReadModels } from '../../src/views';

const now = 1_800_000_000_000;
const scope = { roomId: 'root', runId: 'run' };
const user = { source: 'user', userId: 'alice' } as const;
const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function buckets(uncachedInputTokens: number, cacheReadTokens = 0, cacheWriteTokens = 0, outputTokens = 0): TokenUsage {
  return { uncachedInputTokens, cacheReadTokens, cacheWriteTokens, outputTokens };
}

function member(agentId: string, parentAgentId?: string): AgentRecord {
  return { roomId: scope.roomId, agentId, sessionId: agentId, name: agentId, role: '执行', lifecycle: 'resident',
    status: 'active', inRoster: true, promptProfile: {}, provider: 'p', model: 'm', tools: {}, skills: [], exitGate: 'none',
    ...(parentAgentId === undefined ? {} : { parentAgentId }) };
}

function run(runId = scope.runId): RunRecord {
  return { ...scope, runId, mode: 'supervisor', status: 'running', configVersion: 1, planVersion: 0,
    activeGateCount: 0, updatedAt: now };
}

async function openLedger(directory: string) {
  const backend = new JsonStorageBackend(join(directory, 'ledger'));
  cleanups.push(() => backend.close());
  const context = { emit: vi.fn(), logger: { warn: vi.fn() }, storage: { backend: { get: () => backend } } };
  const storage = new DomainFacility(context as unknown as ConstructorParameters<typeof DomainFacility>[0], { backend: 'json' });
  const ledger = await RunLedger.open(storage);
  cleanups.push(() => ledger.close());
  return { ledger, storage };
}

async function fixture(budget: BudgetConfig = { limit: 10_000, policy: 'alert' }) {
  const directory = await mkdtemp(join(tmpdir(), 'room-budget-'));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  const { ledger, storage } = await openLedger(directory);
  const room: RoomRecord = { roomId: scope.roomId, title: '房间', mode: 'supervisor', status: 'active', lastEventSeq: 19,
    configSnapshot: { configVersion: 1, executionMode: 'autonomous', workingDirectory: directory },
    budget, createdAt: now, updatedAt: now };
  await ledger.transaction(tx => {
    tx.put('rooms', room);
    tx.put('runs', run());
    tx.put('agents', member('root'));
    tx.put('agents', member('parent', 'root'));
    tx.put('agents', member('child', 'parent'));
  });
  const projections = new Map<string, TokenUsage>();
  const readUsage = vi.fn(async (id: string) => projections.get(id));
  return { directory, ledger, storage, projections, readUsage };
}

interface ProviderUsage {
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
}

interface NativeEvent {
  type: string;
  seq: number;
  time: number;
  data: { turn?: number; step?: number; usage?: ProviderUsage;
    stream?: readonly { type: 'chunk'; time: number; chunk: { type: 'usage'; usage: ProviderUsage } }[] };
}

function usageEvent(type: 'assistant/message' | 'assistant/attempt', seq: number, inputTokens: number,
  cacheReadTokens: number, cacheWriteTokens: number, outputTokens: number): NativeEvent {
  const time = now + seq;
  const usage = { inputTokens, cacheReadTokens, cacheWriteTokens, outputTokens };
  return { type, seq, time, data: { turn: 1, step: 1, stream: [{ type: 'chunk', time, chunk: { type: 'usage', usage } }] } };
}

// Model the native fold's contract for a provider whose input total already includes both caches.
function nativeFold(events: readonly NativeEvent[]): TokenUsage {
  const samples = new Map<string, ProviderUsage>();
  let retry = 0;
  for (const { type, data } of events) {
    if (type === 'llm/retry-started') retry += 1;
    if (type !== 'assistant/message' && type !== 'assistant/attempt') continue;
    const sample = data.stream?.at(-1)?.chunk.usage;
    if (sample) samples.set(`${data.turn}:${data.step}:${retry}`, sample);
  }
  const total = buckets(0);
  for (const sample of samples.values()) {
    total.uncachedInputTokens += sample.inputTokens - sample.cacheReadTokens - sample.cacheWriteTokens;
    total.cacheReadTokens += sample.cacheReadTokens;
    total.cacheWriteTokens += sample.cacheWriteTokens;
    total.outputTokens += sample.outputTokens;
  }
  return total;
}

function durableSessions(directory: string) {
  const makeLiveSession = (id: string) => ({ id, header: { id }, snapshotEvents: vi.fn(() => []) });
  const live = new Map<string, ReturnType<typeof makeLiveSession>>();
  const unpublished = new Map<string, readonly NativeEvent[]>();
  const path = (id: string) => join(directory, `${id}.jsonl`);
  const save = (id: string, events: readonly NativeEvent[]) =>
    writeFile(path(id), events.map(event => JSON.stringify(event)).join('\n'), 'utf8');
  const removeLog = (id: string) => rm(path(id));
  const read = vi.fn(async (id: string, _offset: 0) => {
    const text = await readFile(path(id), 'utf8');
    return { events: text ? text.split('\n').map(line => JSON.parse(line) as NativeEvent) : [] };
  });
  const close = vi.fn(async () => {});
  const context = {
    sessions: {
      get: vi.fn((id: string) => live.get(id)),
      flush: vi.fn(async (session: ReturnType<typeof makeLiveSession>) => {
        const events = unpublished.get(session.id);
        if (events) {
          await save(session.id, events);
          unpublished.delete(session.id);
        }
        return true;
      }),
    },
    sessionPersistence: {
      stat: vi.fn((id: string) => stat(path(id)).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
        return undefined;
      })),
      open: vi.fn(async (id: string, _access: 'read') => ({ header: { id }, inheritedEventCount: 0,
        read: (offset: 0) => read(id, offset), close })),
    },
    sessionProjections: {
      snapshot: vi.fn(() => ({ values: { tokenUsage: buckets(9999) } })),
      restore: vi.fn((_checkpoint: Record<string, never>, events: readonly NativeEvent[], _baseSeq: 0,
        _header: { id: string }, _inheritedEventCount: number) => ({ snapshot: { values: { tokenUsage: nativeFold(events) } } })),
    },
    tokenMeter: { measure: vi.fn(() => 9999) },
  };
  return { context, readers: new SessionReaders(context), makeLiveSession, live, unpublished, save, removeLog, read, close };
}

async function runningTask(ledger: RunLedger, assigneeId: string) {
  const taskId = `${assigneeId}-task`;
  const task: TaskRecord = { ...scope, taskId, title: taskId, objective: taskId, taskVersion: 1, status: 'running',
    claimedTurn: '7', assigneeId, attempt: 1, retryCount: 0, reworkCount: 0, dependsOn: [], acceptance: [], writeScope: [],
    priority: 'normal', createdBy: 'root', createdAt: now, updatedAt: now };
  await ledger.transaction(tx => {
    tx.put('tasks', task);
    tx.put('checkpoints', { runId: scope.runId, checkpointId: `${taskId}-checkpoint`, subjectType: 'task', subjectId: taskId,
      status: 'running', attempt: 1, inputRef: `${taskId}-input`, summary: 'partial work', lastEventSeq: 17, createdAt: now - 1 });
  });
  return taskId;
}

function budgetOperations(f: Awaited<ReturnType<typeof fixture>>, coordinator?: RunCoordinator) {
  const stop = vi.fn(async (_member: AgentRecord) => {});
  const publish = vi.fn(async (request: RoomPublishRequest) => {
    const id = request.idempotencyKey ?? 'notice';
    return { accepted: true, messageId: id, delivery: 'queued', messageIds: [id] } as const;
  });
  const notify = vi.fn((notice: BudgetNotice) => operations.notifyBudget(notice));
  const monitor: BudgetMonitor = new BudgetMonitor({ ledger: f.ledger, readUsage: f.readUsage,
    stop: notice => operations.stopForBudget(notice), notify, now: () => now });
  const operations: RoomOperations = new RoomOperations({ ledger: f.ledger, ...(coordinator ? { coordinator } : {}), publish,
    budgetStop: { ledger: f.ledger, runtime: { stop } }, budget: { monitor, authorize: input => input.userId === user.userId },
    now: () => now });
  return { monitor, operations, notify, stop, publish };
}

function recoveryFixture(f: Awaited<ReturnType<typeof fixture>>) {
  const { ledger } = f;
  const forDelivery = vi.fn(async () => ({ kind: 'creating' } as const));
  const bus = new RoomMessageBus({ ledger, runtime: { forDelivery }, authorize: () => true, canReadReport: () => true,
    systemBinding: request => request.to, dispatchCommitted: () => true, buildContext: row => row.content,
    readSenderTurn: () => undefined, startupReconciliation: true });
  cleanups.push(() => bus.close());
  const tasks = new TaskManager({ ledger, appendAssignment: () => { throw new Error('Unexpected direct task assignment'); } });
  const approvals = new ApprovalManager({ ledger, tasks });
  const coordinator = new RunCoordinator({ ledger, tasks, bus, readTurnOutcome: async () => undefined });
  const ops = budgetOperations(f, coordinator);
  const continueExecution = vi.fn<NonNullable<RecoveryCoordinatorOptions['runtime']['continueExecution']>>(async () => ({ turn: '8' }));
  const recovery = new RecoveryCoordinator({ ledger, tasks, approvals, coordinator, operations: ops.operations,
    mailbox: new MailboxReconciliation({ ledger }), runtime: { forDelivery, continueExecution },
    sessions: { read: async id => id === 'child' ? { header: {}, events: [
      { type: 'turn/end', data: { turn: 7, reason: { kind: 'aborted' } } },
    ] } : undefined }, authorize: (_room, actor) => actor.source === 'user' && actor.userId === user.userId,
    now: () => now + 1 });
  return { ...ops, recovery, continueExecution };
}

function budgetAudits(ledger: RunLedger) {
  return ledger.list('audit').filter(row => row.action === 'budget/exceeded');
}

function expectStoppedCheckpoint(ledger: RunLedger, subjectId: string) {
  const original = ledger.get('checkpoints', `${subjectId}-checkpoint`);
  expect(original).toMatchObject({ status: 'running', lastEventSeq: 17, inputRef: `${subjectId}-input` });
  const checkpoint = ledger.list('checkpoints').find(row => row.subjectId === subjectId && row.status === 'stopped');
  expect(checkpoint).toMatchObject({ status: 'stopped', stopReason: 'budget_exhausted', lastEventSeq: 19, attempt: 1,
    inputRef: `${subjectId}-input`, summary: 'partial work' });
  return checkpoint!;
}

describe('Task 7.2 持久用量与预算熔断', () => {
  it('带外摘要从独立结算样本重算四桶，只计入房间总额，重读不重复累计', async () => {
    const f = await fixture({ limit: 0, policy: 'terminate' });
    const durable = durableSessions(f.directory);
    await durable.save('root', [usageEvent('assistant/message', 1, 16, 3, 2, 4)]);
    await f.ledger.update('agents', 'root', row => ({ ...row, budget: { limit: 20, policy: 'terminate' } }));
    const samples = [{ time: now + 2, usage: { inputTokens: 10, outputTokens: 3, cacheReadTokens: 3, cacheWriteTokens: 2 } },
      { time: now + 3, usage: { inputTokens: 13, outputTokens: 4, cacheReadTokens: 4, cacheWriteTokens: 1 } }];
    const start = () => new BudgetMonitor({ ledger: f.ledger, readUsage: id => durable.readers.readTokenUsage(id),
      readRoomUsage: id => durable.readers.projectAuxiliaryUsage(id, samples), stop: async () => {},
    });
    const monitor = start();
    await monitor.refreshRoom('root');
    await expect(monitor.admitRequest('root')).rejects.toMatchObject({ code: 'budget_exhausted' });
    await expect(monitor.admitRoomRequest('root')).resolves.toBeUndefined();
    await start().startup();
    expect(f.ledger.get('agents', 'root')?.tokenUsage).toEqual(buckets(11, 3, 2, 4));
    expect(f.ledger.get('rooms', 'root')?.tokenUsage).toEqual(buckets(24, 10, 5, 11));
    expect(durable.context.tokenMeter.measure).not.toHaveBeenCalled();
  });

  it.each(['alert', 'terminate'] as const)('房间零限额继续累计、放行模型请求并保留成员熔断（%s）', async policy => {
    const f = await fixture({ limit: 0, policy });
    const { monitor, notify, stop } = budgetOperations(f);
    await f.ledger.update('agents', 'child', row => ({ ...row, budget: { limit: 20, policy: 'terminate' } }));
    f.projections.set('root', buckets(900, 80, 15, 5));
    f.projections.set('child', buckets(10, 4, 3, 3));

    await expect(monitor.admitRequest('root')).resolves.toBeUndefined();
    await monitor.startup();
    await monitor.checkReminders();
    expect(f.ledger.get('rooms', scope.roomId)?.tokenUsage).toEqual(buckets(910, 84, 18, 8));
    expect(f.ledger.get('rooms', scope.roomId)?.budgetAlertState).toBeUndefined();
    expect(f.ledger.get('agents', 'child')?.tokenUsage).toEqual(buckets(10, 4, 3, 3));
    expect(stop.mock.calls.map(([agent]) => agent.agentId)).toEqual(['child']);
    expect(notify).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ agentId: 'child' }));
    expect(budgetAudits(f.ledger).map(audit => audit.targetType)).toEqual(['agent']);
    await expect(monitor.admitRequest('root')).resolves.toBeUndefined();
    await expect(monitor.admitRequest('child')).rejects.toMatchObject({ code: 'budget_exhausted' });
  });

  it('模型样本替换可向下修正，重试及独立压缩仍计入完整四桶，冷热读取均使用持久日志', async () => {
    const f = await fixture();
    const native = durableSessions(f.directory);
    const stop = vi.fn(async () => {});
    const notify = vi.fn();
    const monitor = new BudgetMonitor({ ledger: f.ledger, readUsage: id => native.readers.readTokenUsage(id), stop, notify });
    const initial = usageEvent('assistant/attempt', 0, 100, 20, 10, 12);
    const settled = usageEvent('assistant/message', 1, 32, 7, 3, 4);
    const live = native.makeLiveSession('child');
    await native.save('child', [initial]);
    await monitor.onSessionUsage('child');
    expect(f.ledger.get('agents', 'child')?.tokenUsage).toEqual(buckets(70, 20, 10, 12));
    expect(native.context.sessions.flush).not.toHaveBeenCalled();

    native.live.set('child', live);
    native.unpublished.set('child', [initial, settled]);
    await monitor.onSessionUsage('child');
    expect(native.context.sessions.flush).toHaveBeenCalledExactlyOnceWith(live);
    expect(native.context.sessionProjections.restore).toHaveBeenLastCalledWith({}, [initial, settled], 0, { id: 'child' }, 0);
    expect(f.ledger.get('agents', 'child')?.tokenUsage).toEqual(buckets(22, 7, 3, 4));
    expect(f.ledger.get('rooms', scope.roomId)?.tokenUsage).toEqual(buckets(22, 7, 3, 4));

    const events: NativeEvent[] = [initial, settled,
      { type: 'llm/retry-started', seq: 2, time: now + 2, data: { turn: 1, step: 1 } },
      usageEvent('assistant/attempt', 3, 18, 3, 2, 5),
      { type: 'compaction/summary', seq: 4, time: now + 4,
        data: { usage: { inputTokens: 16, cacheReadTokens: 4, cacheWriteTokens: 3, outputTokens: 6 } } },
      { type: 'compaction/summary', seq: 5, time: now + 5,
        data: { usage: { inputTokens: 10, cacheReadTokens: 1, cacheWriteTokens: 2, outputTokens: 3 } } },
    ];
    native.live.delete('child');
    await native.save('child', events);
    await monitor.onSessionUsage('child');
    expect(f.ledger.get('agents', 'child')?.tokenUsage).toEqual(buckets(51, 15, 10, 18));
    expect(f.ledger.get('rooms', scope.roomId)?.tokenUsage).toEqual(buckets(51, 15, 10, 18));
    expect((await native.read('child', 0)).events).toEqual(events);
    expect(native.context.sessionPersistence.open.mock.calls).toEqual(Array.from({ length: 3 }, () => ['child', 'read']));
    expect(native.close).toHaveBeenCalledTimes(3);
    expect(native.context.sessionProjections.snapshot).not.toHaveBeenCalled();
    expect(live.snapshotEvents).not.toHaveBeenCalled();
    expect(native.context.tokenMeter.measure).not.toHaveBeenCalled();
    expect(stop).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
    expect(budgetAudits(f.ledger)).toEqual([]);
  });

  it('跨 run、成员归档和运行时重建累计，缺失日志保留上次用量，重启从现存日志重算', async () => {
    const f = await fixture();
    const native = durableSessions(f.directory);
    const monitorFor = (ledger: RunLedger) => new BudgetMonitor({ ledger, readUsage: id => native.readers.readTokenUsage(id), stop: vi.fn() });
    const monitor = monitorFor(f.ledger);
    const original = native.makeLiveSession('child');
    native.live.set('child', original);
    const baseSample = usageEvent('assistant/message', 0, 30, 5, 4, 2);
    await native.save('child', [baseSample]);
    await native.save('parent', [usageEvent('assistant/message', 0, 40, 8, 2, 6)]);
    await native.save('root', [usageEvent('assistant/message', 0, 15, 2, 1, 3)]);
    await monitor.startup();
    expect(f.ledger.get('rooms', scope.roomId)?.tokenUsage).toEqual(buckets(63, 15, 7, 11));

    await f.ledger.transaction(tx => {
      tx.put('runs', { ...run(), status: 'completed' });
      tx.put('runs', run('next-run'));
      tx.put('agents', { ...tx.get('agents', 'parent')!, status: 'archived', inRoster: false });
      tx.put('agents', { ...tx.get('agents', 'child')!, model: 'replacement' });
    });
    const rebuilt = native.makeLiveSession('child');
    native.live.set('child', rebuilt);
    const nextRunSample = usageEvent('assistant/message', 1, 20, 3, 2, 4);
    nextRunSample.data.turn = 2;
    native.unpublished.set('child', [baseSample, nextRunSample]);
    await monitor.onSessionUsage('child');
    expect(native.context.sessions.flush).toHaveBeenLastCalledWith(rebuilt);
    expect(f.ledger.get('agents', 'child')).toMatchObject({ model: 'replacement', tokenUsage: buckets(36, 8, 6, 6) });
    expect(f.ledger.get('rooms', scope.roomId)?.tokenUsage).toEqual(buckets(78, 18, 9, 15));

    await f.ledger.close();
    const { ledger } = await openLedger(f.directory);
    await native.removeLog('parent');
    const cold = durableSessions(f.directory);
    await cold.save('root', [usageEvent('assistant/message', 0, 10, 1, 0, 2)]);
    const restarted = new BudgetMonitor({ ledger, readUsage: id => cold.readers.readTokenUsage(id), stop: vi.fn() });
    await restarted.startup();
    expect(ledger.get('agents', 'parent')).toMatchObject({ status: 'archived', tokenUsage: buckets(30, 8, 2, 6) });
    expect(ledger.get('agents', 'child')?.tokenUsage).toEqual(buckets(36, 8, 6, 6));
    expect(ledger.get('rooms', scope.roomId)?.tokenUsage).toEqual(buckets(75, 17, 8, 14));
    expect(cold.context.sessionPersistence.open.mock.calls).toEqual(expect.arrayContaining([['child', 'read'], ['root', 'read']]));
    expect(cold.context.sessionPersistence.open).not.toHaveBeenCalledWith('parent', 'read');
  });

  it('分别登记房间与成员的带外摘要，重启后按原归属替换完整用量并保留缺失日志的上次总量', async () => {
    const f = await fixture();
    const monitor = new BudgetMonitor({ ledger: f.ledger, readUsage: f.readUsage, stop: vi.fn() });
    const room = { roomId: scope.roomId };
    const child = { ...room, agentId: 'child' };
    await monitor.trackSession(room, 'room-summary');
    await monitor.trackSession(child, 'child-summary');
    await monitor.trackSession(child, 'child-summary');
    await expect(monitor.trackSession(room, 'child-summary')).rejects.toThrow();
    f.projections.set('root', buckets(10, 1, 1, 1));
    f.projections.set('child', buckets(10, 2, 3, 4));
    f.projections.set('room-summary', buckets(8, 3, 1, 2));
    f.projections.set('child-summary', buckets(4, 2, 1, 2));
    await monitor.onSessionUsage('child-summary');
    expect(f.ledger.get('agents', 'root')?.tokenUsage).toEqual(buckets(10, 1, 1, 1));
    expect(f.ledger.get('agents', 'child')?.tokenUsage).toEqual(buckets(14, 4, 4, 6));
    expect(f.ledger.get('rooms', scope.roomId)?.tokenUsage).toEqual(buckets(32, 8, 6, 9));

    await f.ledger.close();
    const { ledger } = await openLedger(f.directory);
    f.projections.delete('child');
    f.projections.delete('room-summary');
    f.projections.set('child-summary', buckets(2, 1, 0, 1));
    const restarted = new BudgetMonitor({ ledger, readUsage: f.readUsage, stop: vi.fn() });
    await restarted.startup();
    expect(ledger.get('agents', 'child')?.tokenUsage).toEqual(buckets(12, 3, 3, 5));
    expect(ledger.get('rooms', scope.roomId)?.tokenUsage).toEqual(buckets(30, 7, 5, 8));
    f.projections.set('room-summary', buckets(5, 1, 1, 1));
    await restarted.onSessionUsage('room-summary');
    expect(ledger.get('agents', 'root')?.tokenUsage).toEqual(buckets(10, 1, 1, 1));
    expect(ledger.get('rooms', scope.roomId)?.tokenUsage).toEqual(buckets(27, 5, 5, 7));
  });

  it('子预算达线只停止该成员，写检查点与审计，分别通知直接父级、主控与用户', async () => {
    const f = await fixture();
    const { monitor, notify, stop, publish } = budgetOperations(f);
    const child = await runningTask(f.ledger, 'child');
    const parent = await runningTask(f.ledger, 'parent');
    await f.ledger.update('agents', 'child', row => ({ ...row, budget: { limit: 100, policy: 'terminate' } }));
    f.projections.set('child', buckets(60, 19, 10, 10));
    await monitor.onSessionUsage('child');
    expect(stop).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
    expect(f.ledger.get('tasks', child)?.status).toBe('running');
    expect(budgetAudits(f.ledger)).toEqual([]);

    f.projections.set('child', buckets(60, 20, 10, 10));
    await monitor.onSessionUsage('child');
    expect(stop.mock.calls.map(([agent]) => agent.agentId)).toEqual(['child']);
    expect(f.ledger.get('tasks', child)).toMatchObject({ status: 'needs_review', reviewReason: 'budget_exhausted', attempt: 1, retryCount: 0 });
    expect(f.ledger.get('tasks', parent)?.status).toBe('running');
    expect(f.ledger.get('runs', scope.runId)?.status).toBe('running');
    expectStoppedCheckpoint(f.ledger, child);
    expect(f.ledger.get('agents', 'child')).toMatchObject({ budgetAlertState: 'terminate', budgetExhaustedAt: now });
    expect(notify).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ roomId: scope.roomId, agentId: 'child', used: 100, limit: 100,
      recipients: { user: true, agentIds: expect.arrayContaining(['root', 'parent']) } }));
    expect(publish.mock.calls.map(([request]) => request.to).sort()).toEqual(['parent', 'root']);
    for (const [request] of publish.mock.calls) {
      expect(request).toMatchObject({ kind: 'system_notice', senderSessionId: 'root', deliveryIntent: 'progress',
        actor: { source: 'system', actorId: 'orchestrator' } });
    }
    expect(budgetAudits(f.ledger)).toMatchObject([{ targetType: 'agent', targetId: 'child',
      detail: { used: 100, limit: 100, policy: 'terminate', delivered: true } }]);
    expect(f.ledger.list('audit').filter(row => row.action === 'budget/stop')).toMatchObject([
      { targetType: 'agent', targetId: 'child', detail: { reason: 'budget_exhausted' } },
    ]);
    await expect(monitor.admitRequest('child')).rejects.toMatchObject({ code: 'budget_exhausted' });
    await expect(monitor.admitRequest('parent')).resolves.toBeUndefined();

    await monitor.onSessionUsage('child');
    await monitor.startup();
    expect(stop).toHaveBeenCalledOnce();
    expect(publish).toHaveBeenCalledTimes(2);
    expect(budgetAudits(f.ledger)).toHaveLength(1);
  });

  it('同次触线先处理子预算，再停止全房，向主控通知并保留各运行节点检查点', async () => {
    const f = await fixture({ limit: 100, policy: 'terminate' });
    const { monitor, notify, stop, publish } = budgetOperations(f);
    const subjects = await Promise.all(['root', 'parent', 'child'].map(id => runningTask(f.ledger, id)));
    await f.ledger.put('agents', { ...member('archived', 'root'), status: 'archived', inRoster: false });
    await f.ledger.update('agents', 'child', row => ({ ...row, budget: { limit: 50, policy: 'terminate' } }));
    f.projections.set('child', buckets(40, 5, 2, 3));
    f.projections.set('parent', buckets(20));
    f.projections.set('root', buckets(30));
    await monitor.onSessionUsage('root');
    expect(notify.mock.calls.map(([notice]) => notice.agentId)).toEqual(['child', undefined]);
    const stopped = stop.mock.calls.map(([agent]) => agent.agentId);
    expect(stopped[0]).toBe('child');
    expect([...new Set(stopped)].sort()).toEqual(['child', 'parent', 'root']);
    expect(publish.mock.calls.map(([request]) => request.to)).toEqual(['root', 'parent', 'root']);
    expect(f.ledger.get('rooms', scope.roomId)).toMatchObject({ budgetAlertState: 'terminate', budgetExhaustedAt: now });
    expect(f.ledger.get('runs', scope.runId)).toMatchObject({ status: 'needs_review', stopReason: 'budget_exhausted', reviewReason: 'budget_exhausted' });
    for (const taskId of subjects) {
      expect(f.ledger.get('tasks', taskId)).toMatchObject({ status: 'needs_review', reviewReason: 'budget_exhausted' });
      expectStoppedCheckpoint(f.ledger, taskId);
    }
    for (const sessionId of ['root', 'parent', 'child']) {
      await expect(monitor.admitRequest(sessionId)).rejects.toMatchObject({ code: 'budget_exhausted' });
    }
    await monitor.refreshRoom(scope.roomId);
    expect(budgetAudits(f.ledger)).toHaveLength(2);
    expect(stop).toHaveBeenCalledTimes(stopped.length);
  });

  it('主控自身超限只向用户告警并审计，alert 保持放行', async () => {
    const f = await fixture();
    const { monitor, notify, stop, publish } = budgetOperations(f);
    const taskId = await runningTask(f.ledger, 'root');
    await f.ledger.update('agents', 'root', row => ({ ...row, budget: { limit: 20, policy: 'alert' } }));
    f.projections.set('root', buckets(14, 3, 2, 1));
    await monitor.onSessionUsage('root');
    expect(notify).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ agentId: 'root', policy: 'alert',
      recipients: { user: true, agentIds: [] } }));
    expect(publish).not.toHaveBeenCalled();
    expect(stop).not.toHaveBeenCalled();
    expect(f.ledger.get('tasks', taskId)?.status).toBe('running');
    await expect(monitor.admitRequest('root')).resolves.toBeUndefined();
    expect(f.ledger.get('agents', 'root')).toMatchObject({ budgetAlertState: 'pending_ack', budgetExhaustedAt: now });
    expect(budgetAudits(f.ledger)).toMatchObject([{ targetType: 'agent', targetId: 'root', detail: { recipients: [], delivered: true } }]);
  });

  it.each([200, 0])('用户将房间预算改为 %i 后仍须手动从保留检查点继续原 attempt', async limit => {
    const f = await fixture({ limit: 100, policy: 'terminate' });
    const { monitor, operations, recovery, continueExecution } = recoveryFixture(f);
    const taskId = await runningTask(f.ledger, 'child');
    const target = { roomId: scope.roomId };
    f.projections.set('child', buckets(100));
    await monitor.onSessionUsage('child');
    const checkpoint = expectStoppedCheckpoint(f.ledger, taskId);
    await expect(monitor.admitRequest('child')).rejects.toMatchObject({ code: 'budget_exhausted' });
    await expect(recovery.act(scope, user, { type: 'retry', subjectId: taskId, attempt: 1 })).rejects.toThrow();
    expect(f.ledger.get('tasks', taskId)).toMatchObject({ status: 'needs_review', attempt: 1 });
    await expect(operations.raiseBudget(target, 'untrusted', 200)).rejects.toMatchObject({ code: 'room/forbidden' });
    await expect(operations.raiseBudget(target, user.userId, limit)).resolves.toBe(true);
    expect(f.ledger.get('rooms', scope.roomId)).toMatchObject({ budget: { limit, policy: 'terminate' }, tokenUsage: buckets(100) });
    expect(f.ledger.get('rooms', scope.roomId)?.budgetAlertState).toBeUndefined();
    expect(f.ledger.get('tasks', taskId)).toMatchObject({ status: 'needs_review', attempt: 1 });
    expect(continueExecution).not.toHaveBeenCalled();
    await expect(monitor.admitRequest('child')).resolves.toBeUndefined();
    const views = new RoomReadModels({ ledger: f.ledger, readSession: async id => id === 'child' ? [
      { type: 'turn/end', seq: 18, timestamp: now - 1, data: { turn: 7, reason: { kind: 'aborted' } } },
    ] : [] });
    const view = await views.getRoom(scope.roomId);
    expect(view?.recovery.find(group => group.runId === scope.runId)?.canContinue.map(item => item.execution.subjectId)).toEqual([taskId]);

    await expect(recovery.act(scope, user, { type: 'continue', subjectId: taskId })).resolves.toMatchObject({ continued: [taskId] });
    expect(continueExecution).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ ...scope, subjectId: taskId, attempt: 1, checkpoint }));
    expect(f.ledger.get('tasks', taskId)).toMatchObject({ status: 'running', claimedTurn: '8', attempt: 1, retryCount: 0 });
    expect(f.ledger.get('runs', scope.runId)?.status).toBe('running');
    expect(f.ledger.get('checkpoints', checkpoint.checkpointId)).toEqual(checkpoint);
    expect(f.ledger.list('checkpoints')).toEqual(expect.arrayContaining([
      expect.objectContaining({ subjectId: taskId, status: 'running', attempt: 1, lastEventSeq: 19,
        inputRef: `${taskId}-input`, summary: 'partial work' }),
    ]));
    expect(f.ledger.list('audit')).toEqual(expect.arrayContaining([
      expect.objectContaining({ action: 'budget/raise_limit', actorId: user.userId, targetId: scope.roomId,
        detail: { previousLimit: 100, limit } }),
      expect.objectContaining({ action: 'recovery/continue', actorId: user.userId, targetId: taskId }),
    ]));
  });

  it('Host 启动重算并监听原生模型、重试及压缩事件，用原生 Stop 保留 Inbox', async () => {
    const f = await fixture({ limit: 25, policy: 'terminate' });
    const native = durableSessions(f.directory);
    const initial = usageEvent('assistant/attempt', 0, 5, 1, 0, 1);
    await native.save('child', [initial]);
    const live = native.makeLiveSession('child');
    native.live.set('child', live);
    await f.ledger.close();
    const listeners = new Map<string, unknown>();
    const disposers: (() => Promise<void>)[] = [];
    const on = (event: string, listener: unknown) => {
      listeners.set(event, listener);
      return () => { listeners.delete(event); };
    };
    const cancel = vi.fn();
    const whenIdle = vi.fn(async () => {});
    const provide = vi.fn<(key: 'multiagentRoomLedger', ledger: RunLedger) => void>();
    const logger = { warn: vi.fn() };
    const disposeHost = async () => { for (const dispose of disposers.splice(0).reverse()) await dispose(); };
    cleanups.push(disposeHost);
    await apply({ ...native.context, storageDomain: f.storage, logger, on, provide,
      effect: setup => { disposers.push(setup()); }, agents: { get: id => id === 'child' ? { cancel, whenIdle } : undefined } });
    const ledger = provide.mock.calls[0]![1];
    expect(ledger.get('rooms', scope.roomId)?.tokenUsage).toEqual(buckets(4, 1, 0, 1));
    const emit = listeners.get('session/event') as Parameters<RoomEventSource['on']>[1];
    type StreamGate = (request: { sessionId: string }, next: () => AsyncIterable<string>) => AsyncIterable<unknown>;
    const gate = listeners.get('llm/stream') as StreamGate;
    const stream = vi.fn(async function* () { yield 'model chunk'; });
    expect(emit).toBeTypeOf('function');
    await expect(gate({ sessionId: 'child' }, stream)[Symbol.asyncIterator]().next()).resolves.toMatchObject({ value: 'model chunk' });
    const events = [initial];
    const recordEvent = async (event: NativeEvent, expected: TokenUsage) => {
      events.push(event);
      native.unpublished.set('child', [...events]);
      emit(live, event);
      await vi.waitFor(() => expect(ledger.get('rooms', scope.roomId)?.tokenUsage).toEqual(expected));
    };
    emit(live, { type: 'tool/result' });
    expect(native.context.sessionPersistence.open).toHaveBeenCalledOnce();
    await recordEvent(usageEvent('assistant/message', 1, 8, 1, 0, 1), buckets(7, 1, 0, 1));
    events.push({ type: 'llm/retry-started', seq: 2, time: now + 2, data: { turn: 1, step: 1 } });
    native.unpublished.set('child', [...events]);
    emit(live, events.at(-1));
    await vi.waitFor(() => expect(native.close).toHaveBeenCalledTimes(3));
    expect(ledger.get('rooms', scope.roomId)?.tokenUsage).toEqual(buckets(7, 1, 0, 1));
    await recordEvent(usageEvent('assistant/attempt', 3, 8, 2, 1, 2), buckets(12, 3, 1, 3));
    await recordEvent({ type: 'compaction/summary', seq: 4, time: now + 4,
      data: { usage: { inputTokens: 5, cacheReadTokens: 1, cacheWriteTokens: 1, outputTokens: 1 } } }, buckets(15, 4, 2, 4));
    await vi.waitFor(() => expect(budgetAudits(ledger)).toMatchObject([{ detail: { used: 25, delivered: true } }]));
    expect(cancel).toHaveBeenCalledExactlyOnceWith({ kind: 'hook', reason: 'budget_exhausted' }, { keepInbox: true });
    expect(whenIdle).toHaveBeenCalledOnce();
    await expect(gate({ sessionId: 'child' }, stream)[Symbol.asyncIterator]().next()).rejects.toMatchObject({ code: 'budget_exhausted' });
    expect(stream).toHaveBeenCalledOnce();
    expect(native.context.tokenMeter.measure).not.toHaveBeenCalled();
    expect(native.context.sessionProjections.snapshot).not.toHaveBeenCalled();
    expect(logger.warn).not.toHaveBeenCalled();
    await disposeHost();
    expect(listeners.size).toBe(0);
  });

  it('bundle 声明预算依赖并在房间预设同时挂载持久化和检查点策略', async () => {
    const patch = parseDocument(await readFile(new URL('../../cordis.patch.yml', import.meta.url), 'utf8'), {
      customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: (value: string) => value }],
    });
    expect(patch.errors).toEqual([]);
    expect(patch.toJS()).toMatchObject([{ insert: expect.arrayContaining([
      expect.objectContaining({ id: 'multiagent-room-storage', config: expect.arrayContaining([
        expect.objectContaining({ id: 'multiagent-room', inject: expect.arrayContaining([
          'tokenMeter', 'sessionProjections', 'sessions', 'sessionPersistence', 'agents',
        ]) }),
      ]) }),
      expect.objectContaining({ id: 'preset-multiagent-room', config: expect.objectContaining({ plugins: expect.arrayContaining([
        expect.objectContaining({ id: 'room-session-durability', config: expect.arrayContaining([
          expect.objectContaining({ name: '@deepseek-ai/dsh-session-persistence-jsonl' }),
          expect.objectContaining({ name: '@deepseek-ai/dsh-session-checkpoint-policy' }),
        ]) }),
      ]) }) }),
    ]) }]);
  });
});
