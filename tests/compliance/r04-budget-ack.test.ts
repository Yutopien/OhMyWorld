import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain';
import { JsonStorageBackend } from '@deepseek-ai/dsh-storage-json';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BudgetMonitor } from '../../src/domain';
import { RunLedger } from '../../src/storage';
import type { AgentRecord, BudgetConfig, TokenUsage } from '../../src/types';
import { budget } from '../../src/types/configuration';

const startedAt = 1_800_000_000_000;
const minute = 60_000;
const roomId = 'room-root';
const agentId = 'worker';
const workerSessionId = 'worker-session';
const userId = 'room-owner';
const limit = 100;
const root: AgentRecord = {
  agentId: roomId, roomId, sessionId: roomId, name: '主控', role: '管理', lifecycle: 'resident', inRoster: true,
  status: 'active', promptProfile: {}, provider: 'provider', model: 'model', tools: {}, skills: [], exitGate: 'none',
};

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

type MonitorOptions = ConstructorParameters<typeof BudgetMonitor>[0];

async function fixture(scope: 'room' | 'agent' = 'room', reminderMinutes?: number) {
  const directory = await mkdtemp(join(tmpdir(), 'multiagent-r04-'));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  const backend = new JsonStorageBackend(directory);
  cleanups.push(() => backend.close());
  const context = { emit: vi.fn(), logger: { warn: vi.fn() }, storage: { backend: { get: () => backend } } };
  async function openLedger() {
    const ledger = await RunLedger.open(new DomainFacility(
      context as unknown as ConstructorParameters<typeof DomainFacility>[0], { backend: 'json' },
    ));
    cleanups.push(() => ledger.close());
    return ledger;
  }

  const target = scope === 'agent' ? { roomId, agentId } : { roomId };
  const trackedSession = scope === 'agent' ? workerSessionId : roomId;
  const alertBudget: BudgetConfig = {
    limit, policy: 'alert', ...(reminderMinutes === undefined ? {} : { reminderMinutes }),
  };
  let ledger = await openLedger();
  await ledger.transaction(tx => {
    tx.put('rooms', {
      roomId, mode: 'supervisor', status: 'active', title: '验收房间', configSnapshot: { configVersion: 1 },
      budget: scope === 'room' ? alertBudget : { limit: 1000, policy: 'alert' },
      lastEventSeq: 0, createdAt: startedAt, updatedAt: startedAt,
    });
    tx.put('agents', root);
    if (scope === 'agent') {
      tx.put('agents', {
        ...root, agentId, sessionId: workerSessionId, parentAgentId: roomId, name: '专员', role: '执行', budget: alertBudget,
      });
    }
  });

  let now = startedAt;
  let nextId = 0;
  let used = limit - 1;
  const readUsage = async (sessionId: string): Promise<TokenUsage | undefined> => {
    if (sessionId !== trackedSession) return undefined;
    return { uncachedInputTokens: 20, cacheReadTokens: 30, cacheWriteTokens: 10, outputTokens: used - 60 };
  };
  const notify = vi.fn<NonNullable<MonitorOptions['notify']>>(async () => {});
  const stop = vi.fn<MonitorOptions['stop']>(async () => {});
  const createMonitor = () => new BudgetMonitor({ ledger, readUsage, stop, notify, now: () => now, newId: () => `id-${++nextId}` });

  return {
    target, monitor: createMonitor(), notify, stop,
    setUsed: (tokens: number) => { used = tokens; },
    setTime: (time: number) => { now = time; },
    readTarget: () => scope === 'agent' ? ledger.get('agents', agentId) : ledger.get('rooms', roomId),
    async restart() {
      await ledger.close();
      ledger = await openLedger();
      return createMonitor();
    },
  };
}

describe('R-04 预算警报确认', () => {
  it.each([
    { reminderMinutes: undefined, interval: 10 },
    { reminderMinutes: 1, interval: 1 },
    { reminderMinutes: 60, interval: 60 },
  ])('按 $interval 分钟周期持续提醒', async ({ reminderMinutes, interval }) => {
    const { monitor, notify, stop, setTime, setUsed, readTarget } = await fixture('room', reminderMinutes);
    const notice = { roomId, policy: 'alert', used: limit, limit, recipients: { user: true, agentIds: [roomId] } };
    const period = interval * minute;

    await monitor.refreshRoom(roomId);
    await monitor.checkReminders();
    expect(notify).not.toHaveBeenCalled();
    expect(readTarget()?.budgetAlertState).toBeUndefined();

    setUsed(limit);
    await monitor.refreshRoom(roomId);
    expect(notify).toHaveBeenCalledOnce();
    expect(notify).toHaveBeenLastCalledWith({ ...notice, kind: 'exceeded', noticeId: expect.any(String) });
    expect(readTarget()).toMatchObject({ budgetAlertState: 'pending_ack', budgetExhaustedAt: startedAt });

    setTime(startedAt + period - 1);
    await monitor.refreshRoom(roomId);
    await monitor.checkReminders();
    expect(notify).toHaveBeenCalledOnce();

    setTime(startedAt + period);
    await monitor.checkReminders();
    await monitor.checkReminders();
    expect(notify).toHaveBeenCalledTimes(2);
    expect(notify).toHaveBeenLastCalledWith({ ...notice, kind: 'reminder', noticeId: expect.any(String) });

    setTime(startedAt + 2 * period - 1);
    await monitor.checkReminders();
    expect(notify).toHaveBeenCalledTimes(2);

    setTime(startedAt + 2 * period);
    await monitor.checkReminders();
    expect(notify).toHaveBeenCalledTimes(3);
    expect(notify).toHaveBeenLastCalledWith({ ...notice, kind: 'reminder', noticeId: expect.any(String) });
    expect(readTarget()).toMatchObject({ budgetAlertState: 'pending_ack', lastReminderAt: startedAt + 2 * period });
    expect(stop).not.toHaveBeenCalled();
  });

  it('取消房间上限会停止待确认提醒，重新设限后可以再次告警', async () => {
    const { monitor, target, notify, stop, readTarget, setUsed, setTime } = await fixture('room', 1);
    setUsed(limit);
    await monitor.refreshRoom(roomId);
    expect(readTarget()?.budgetAlertState).toBe('pending_ack');
    await expect(monitor.raiseLimit(target, userId, 0)).resolves.toBe(true);
    expect(readTarget()?.budgetAlertState).toBeUndefined();
    setTime(startedAt + minute);
    setUsed(limit + 50);
    await monitor.refreshRoom(roomId);
    await monitor.checkReminders();
    expect(notify).toHaveBeenCalledOnce();
    expect(readTarget()?.tokenUsage?.outputTokens).toBe(90);

    await expect(monitor.raiseLimit(target, userId, limit + 50)).resolves.toBe(true);
    expect(readTarget()?.budgetAlertState).toBe('pending_ack');
    await monitor.checkReminders();
    expect(notify).toHaveBeenCalledTimes(2);
    expect(notify).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'exceeded', used: 150, limit: 150 }));
    expect(stop).not.toHaveBeenCalled();
  });

  it('提醒间隔必须是 1 至 60 的整数，预算策略必须有效', () => {
    const config = { limit, policy: 'alert' };
    expect(budget(config)).toBe(true);
    for (const reminderMinutes of [0, 1.5, 61]) {
      expect(budget({ ...config, reminderMinutes })).toBe(false);
    }
    expect(budget({ ...config, policy: 'ignore' })).toBe(false);
  });

  it.each(['room', 'agent'] as const)('确认后重开账本仍停止 %s 提醒，提额后再次达线开始新周期', async scope => {
    const { target, monitor, notify, stop, setTime, setUsed, readTarget, restart } = await fixture(scope, 1);
    setUsed(limit);
    await monitor.refreshRoom(roomId);
    expect(notify).toHaveBeenCalledOnce();
    const firstNoticeId = notify.mock.calls[0]?.[0].noticeId;
    const pending = readTarget();
    expect(pending).toMatchObject({ budgetAlertState: 'pending_ack', budget: { limit } });

    for (const invalidUserId of ['', '   ']) {
      await expect(monitor.acknowledge(target, invalidUserId)).resolves.toBe(false);
      await expect(monitor.raiseLimit(target, invalidUserId, 200)).resolves.toBe(false);
    }
    const invalidLimits = [-1, limit - 1, limit, 200.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1];
    if (scope === 'agent') invalidLimits.push(0);
    for (const invalidLimit of invalidLimits) {
      await expect(monitor.raiseLimit(target, userId, invalidLimit)).resolves.toBe(false);
    }
    expect(readTarget()).toEqual(pending);

    await expect(monitor.acknowledge(target, userId)).resolves.toBe(true);
    expect(readTarget()?.budgetAlertState).toBe('acknowledged');
    setTime(startedAt + minute);
    await monitor.checkReminders();
    expect(notify).toHaveBeenCalledOnce();

    const restored = await restart();
    expect(readTarget()?.budgetAlertState).toBe('acknowledged');

    setTime(startedAt + 2 * minute);
    await restored.checkReminders();
    await restored.refreshRoom(roomId);
    expect(notify).toHaveBeenCalledOnce();

    const raisedLimit = 200;
    await expect(restored.raiseLimit(target, userId, raisedLimit)).resolves.toBe(true);
    expect(readTarget()?.budget).toEqual({ limit: raisedLimit, policy: 'alert', reminderMinutes: 1 });
    expect(readTarget()?.budgetAlertState).toBeUndefined();
    expect(readTarget()?.budgetExhaustedAt).toBeUndefined();

    setUsed(raisedLimit - 1);
    await restored.refreshRoom(roomId);
    await restored.checkReminders();
    expect(notify).toHaveBeenCalledOnce();

    setUsed(raisedLimit);
    await restored.refreshRoom(roomId);
    expect(notify).toHaveBeenCalledTimes(2);
    const notice = {
      ...target, policy: 'alert', used: raisedLimit, limit: raisedLimit,
      recipients: { user: true, agentIds: [roomId] }, noticeId: expect.any(String),
    };
    expect(notify).toHaveBeenLastCalledWith({ ...notice, kind: 'exceeded' });
    expect(notify.mock.calls[1]?.[0].noticeId).not.toBe(firstNoticeId);
    expect(readTarget()).toMatchObject({ budgetAlertState: 'pending_ack', budgetExhaustedAt: startedAt + 2 * minute });

    setTime(startedAt + 3 * minute - 1);
    await restored.checkReminders();
    expect(notify).toHaveBeenCalledTimes(2);

    setTime(startedAt + 3 * minute);
    await restored.checkReminders();
    expect(notify).toHaveBeenCalledTimes(3);
    expect(notify).toHaveBeenLastCalledWith({ ...notice, kind: 'reminder' });
    expect(stop).not.toHaveBeenCalled();
  });
});
