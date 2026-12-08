export const BUDGET_ALERT_STATES = ['pending_ack', 'acknowledged', 'terminate'] as const;

export type BudgetAlertState = typeof BUDGET_ALERT_STATES[number];

export type BudgetState =
  | { readonly budgetAlertState?: undefined }
  | { readonly budgetAlertState: 'pending_ack'; readonly budgetExhaustedAt: number; readonly lastReminderAt: number }
  | { readonly budgetAlertState: 'acknowledged' | 'terminate'; readonly budgetExhaustedAt: number };

export type BudgetEvent =
  | { type: 'usage_checked'; used: number; limit: number; policy: 'alert' | 'terminate'; now: number; reminderMinutes?: number }
  | { type: 'acknowledge'; actor: string }
  | { type: 'raise_limit'; actor: string; previousLimit: number; limit: number };

export type BudgetTransition = {
  readonly state: BudgetState;
  readonly notify?: true;
  readonly terminate?: true;
};

export function transitionBudget(current: BudgetState, event: BudgetEvent): BudgetTransition | undefined {
  switch (event.type) {
    case 'acknowledge':
      return current.budgetAlertState === 'pending_ack' && event.actor === 'user'
        ? { state: { budgetAlertState: 'acknowledged', budgetExhaustedAt: current.budgetExhaustedAt } } : undefined;
    case 'raise_limit':
      return event.actor === 'user' && Number.isFinite(event.previousLimit) && event.previousLimit > 0 &&
        Number.isFinite(event.limit) && event.limit > event.previousLimit ? { state: {} } : undefined;
    case 'usage_checked': {
      const reminderMinutes = event.reminderMinutes ?? 10;
      if (!Number.isFinite(event.limit) || event.limit <= 0 || !Number.isFinite(event.used) || event.used < 0 ||
        !Number.isFinite(event.now) || !Number.isFinite(reminderMinutes) || reminderMinutes < 1 || reminderMinutes > 60) {
        return undefined;
      }
      if (current.budgetAlertState === 'pending_ack' && event.policy === 'alert') {
        return event.now - current.lastReminderAt >= reminderMinutes * 60_000
          ? { state: { ...current, lastReminderAt: event.now }, notify: true } : undefined;
      }
      if (event.used < event.limit) {
        return current.budgetAlertState === 'terminate' ? { state: {} } : undefined;
      }
      if (event.policy === 'terminate') {
        return current.budgetAlertState === 'terminate' ? undefined : {
          state: { budgetAlertState: 'terminate', budgetExhaustedAt: event.now }, notify: true, terminate: true,
        };
      }
      if (current.budgetAlertState !== undefined) return undefined;
      return {
        state: { budgetAlertState: 'pending_ack', budgetExhaustedAt: event.now, lastReminderAt: event.now }, notify: true,
      };
    }
  }
}
