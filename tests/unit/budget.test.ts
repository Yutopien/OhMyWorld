import { expect, it } from 'vitest';
import { BUDGET_ALERT_STATES, transitionBudget } from '../../src/state-machines';
import type { BudgetEvent, BudgetState } from '../../src/state-machines';

const minute = 60_000;
const checkUsage = { type: 'usage_checked', used: 100, limit: 100, policy: 'alert', now: minute } satisfies BudgetEvent;
const pending = { budgetAlertState: 'pending_ack', budgetExhaustedAt: minute, lastReminderAt: minute } satisfies BudgetState;
const acknowledged = { budgetAlertState: 'acknowledged', budgetExhaustedAt: minute } satisfies BudgetState;
const raiseLimit = { type: 'raise_limit', actor: 'user', previousLimit: 100, limit: 200 } satisfies BudgetEvent;

it('预算未到上限时无动作，达到百分之百时进入待确认并提醒', () => {
  expect(BUDGET_ALERT_STATES).toEqual(['pending_ack', 'acknowledged', 'terminate']);
  expect(transitionBudget({}, { ...checkUsage, used: 99 })).toBeUndefined();
  expect(transitionBudget({}, checkUsage)).toEqual({ state: pending, notify: true });
});

it.each([[undefined, 10], [1, 1], [25, 25], [60, 60]] as const)('按提醒配置 %s 使用 %i 分钟间隔', (reminderMinutes, interval) => {
  const event = reminderMinutes === undefined ? checkUsage : { ...checkUsage, reminderMinutes };
  const reminderAt = minute + interval * minute;
  const reminded = { ...pending, lastReminderAt: reminderAt };
  expect(transitionBudget(pending, { ...event, now: reminderAt - 1 })).toBeUndefined();
  expect(transitionBudget(pending, { ...event, now: reminderAt })).toEqual({ state: reminded, notify: true });
  expect(transitionBudget(reminded, { ...event, now: reminderAt })).toBeUndefined();
  expect(transitionBudget(reminded, { ...event, now: reminderAt + interval * minute }))
    .toEqual({ state: { ...pending, lastReminderAt: reminderAt + interval * minute }, notify: true });
});

it('待确认期间用量校正不会关闭本轮提醒，用户确认后停止', () => {
  expect(transitionBudget(pending, { ...checkUsage, used: 90, now: 11 * minute }))
    .toEqual({ state: { ...pending, lastReminderAt: 11 * minute }, notify: true });
  expect(transitionBudget(pending, { type: 'acknowledge', actor: 'model' })).toBeUndefined();
  expect(transitionBudget(pending, { type: 'acknowledge', actor: 'user' })).toEqual({ state: acknowledged });
  expect(transitionBudget(acknowledged, { type: 'acknowledge', actor: 'user' })).toBeUndefined();
  expect(transitionBudget(acknowledged, { ...checkUsage, now: 60 * minute })).toBeUndefined();
});

it('只有用户真实提额才重置，按新上限再次触线会开启新一轮提醒', () => {
  expect(transitionBudget(acknowledged, { ...raiseLimit, actor: 'model' })).toBeUndefined();
  expect(transitionBudget(acknowledged, { ...raiseLimit, limit: 100 })).toBeUndefined();
  expect(transitionBudget(acknowledged, { ...raiseLimit, limit: 90 })).toBeUndefined();
  expect(transitionBudget(acknowledged, { ...raiseLimit, previousLimit: -1 })).toBeUndefined();
  expect(transitionBudget(acknowledged, raiseLimit)).toEqual({ state: {} });
  expect(transitionBudget({}, { ...checkUsage, used: 199, limit: 200 })).toBeUndefined();
  expect(transitionBudget({}, { ...checkUsage, used: 200, limit: 200, now: 2 * minute })).toEqual({
    state: { budgetAlertState: 'pending_ack', budgetExhaustedAt: 2 * minute, lastReminderAt: 2 * minute }, notify: true,
  });
});

it('终止策略一次越线只报一次，低于门槛后再次触线可重新停止', () => {
  const event = { ...checkUsage, policy: 'terminate' } satisfies BudgetEvent;
  const stopped = { budgetAlertState: 'terminate', budgetExhaustedAt: minute } satisfies BudgetState;
  expect(transitionBudget({}, event)).toEqual({ state: stopped, notify: true, terminate: true });
  expect(transitionBudget(stopped, { ...event, now: 20 * minute })).toBeUndefined();
  expect(transitionBudget(stopped, { ...event, now: 20 * minute, used: 99 })).toEqual({ state: {} });
  expect(transitionBudget({}, { ...event, now: 21 * minute })).toEqual({
    state: { budgetAlertState: 'terminate', budgetExhaustedAt: 21 * minute }, notify: true, terminate: true,
  });
});

it('无效的用量、预算和提醒间隔不会触发动作', () => {
  for (const invalid of [
    { used: -1 }, { used: Number.POSITIVE_INFINITY }, { limit: 0 }, { limit: Number.NaN },
    { reminderMinutes: 0 }, { reminderMinutes: 61 }, { reminderMinutes: Number.NaN },
  ]) {
    expect(transitionBudget({}, { ...checkUsage, ...invalid })).toBeUndefined();
  }
});
