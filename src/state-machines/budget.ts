export const BUDGET_ALERT_STATES = ['pending_ack', 'acknowledged', 'terminate'] as const;

export type BudgetAlertState = typeof BUDGET_ALERT_STATES[number];

export type BudgetState =
  | { readonly budgetAlertState?: undefined }
  | { readonly budgetAlertState: 'pending_ack'; readonly budgetExhaustedAt: number; readonly lastReminderAt: number }
  | { readonly budgetAlertState: 'acknowledged' | 'terminate'; readonly budgetExhaustedAt: number };

export type BudgetEvent =
  | { type: 'usage_checked'; used: number; limit: number; policy: 'alert' | 'terminate'; now: number; reminderMinutes?: number }
  | { type: 'acknowledge'; actor: string }
  | { type: 'raise_limit'; actor: string; previousLimit: number; limit: number; allowUnlimited?: boolean };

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
    case 'raise_limit': {
      const { actor, allowUnlimited, previousLimit, limit } = event;
      const increased = previousLimit > 0 && limit > previousLimit;
      const changedToOrFromUnlimited = allowUnlimited && ((previousLimit === 0 && limit > 0) || (previousLimit > 0 && limit === 0));
      return actor === 'user' && Number.isFinite(previousLimit) && Number.isFinite(limit) &&
        (increased || changedToOrFromUnlimited) ? { state: {} } : undefined;
    }
    case 'usage_checked': {
      const reminderMinutes = event.reminderMinutes ?? 10;
      if (!Number.isFinite(event.limit) || event.limit < 0 || !Number.isFinite(event.used) || event.used < 0 ||
        !Number.isFinite(event.now) || !Number.isFinite(reminderMinutes) || reminderMinutes < 1 || reminderMinutes > 60) {
        return undefined;
      }
      if (event.limit === 0) return current.budgetAlertState === undefined ? undefined : { state: {} };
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
