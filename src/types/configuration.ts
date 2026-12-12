import { boolean, integerBetween, listOf, nonblank, nonnegativeInteger, oneOf, positiveInteger, shape, text } from './schema';
import type { Infer } from './schema';
import { BUDGET_ALERT_STATES } from '../state-machines';

export const ROOM_MODES = ['roundtable', 'supervisor', 'pipeline', 'debate'] as const;
export type RoomMode = typeof ROOM_MODES[number];
export const roomMode = oneOf(ROOM_MODES);

// 渠道和模型是 DSH 目录引用，额外参数只保存推理强度和输出上限。
export const modelReferenceFields = { provider: nonblank, model: nonblank };
export const modelParameterFields = { reasoningEffort: nonblank, maxTokens: positiveInteger };
export const modelReference = shape(modelReferenceFields, modelParameterFields);
export type ModelReference = Infer<typeof modelReference>;

export const exitGate = oneOf(['none', 'user']);
export const exitGateConfig = shape({}, { downstreamRefs: listOf(nonblank) });
export const promptProfile = shape({}, { rolePrompt: text, templateId: nonblank });
export const tools = shape({}, {
  allow: listOf(nonblank), deny: listOf(nonblank), allowTemporaryOverride: boolean,
});
const budgetPolicy = oneOf(['alert', 'terminate']);
const budgetOptions = { reminderMinutes: integerBetween(1, 60) };
export const budget = shape({ limit: positiveInteger, policy: budgetPolicy }, budgetOptions);
export const roomBudget = shape({ limit: nonnegativeInteger, policy: budgetPolicy }, budgetOptions);
export type BudgetConfig = Infer<typeof budget>;

export const tokenUsage = shape({
  uncachedInputTokens: nonnegativeInteger,
  cacheReadTokens: nonnegativeInteger,
  cacheWriteTokens: nonnegativeInteger,
  outputTokens: nonnegativeInteger,
});
export type TokenUsage = Infer<typeof tokenUsage>;

export const budgetTrackingFields = {
  tokenUsage,
  budgetAlertState: oneOf(BUDGET_ALERT_STATES),
  budgetExhaustedAt: nonnegativeInteger,
  // 未确认时保存上次提醒时间，重启后可以沿用原周期。
  lastReminderAt: nonnegativeInteger,
};
