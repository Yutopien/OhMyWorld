export const MAILBOX_STATUSES = [
  'queued', 'delivering', 'delivered', 'claimed', 'completed', 'failed', 'dead_letter', 'discarded', 'suspended',
] as const;

export type MailboxStatus = typeof MAILBOX_STATUSES[number];

export type MailboxEvent =
  | { type: 'begin_delivery'; now: number; nextAttemptAt?: number }
  | { type: 'inbox_inserted' }
  | { type: 'inbox_claimed' }
  | { type: 'inbox_discarded' }
  | { type: 'business_completed'; matches: boolean }
  | { type: 'delivery_failed'; attempt: number; now: number }
  | { type: 'fail' }
  | { type: 'suspend'; inboxInserted: boolean }
  | { type: 'review_suspended'; decision: 'queued' | 'delivered' | 'dead_letter' | 'discarded' };

export type MailboxTransition = {
  readonly status: MailboxStatus;
  readonly attempt?: number;
  readonly nextAttemptAt?: number;
};

const retryDelaysMs: readonly number[] = [2_000, 8_000, 30_000];

export function transitionMailbox(current: MailboxStatus, event: MailboxEvent): MailboxTransition | undefined {
  const beforeInsertion = current === 'queued' || current === 'delivering';
  switch (event.type) {
    case 'begin_delivery':
      return current === 'queued' && event.now >= (event.nextAttemptAt ?? event.now) ? { status: 'delivering' } : undefined;
    case 'inbox_inserted':
      return beforeInsertion ? { status: 'delivered' } : undefined;
    case 'inbox_claimed':
      return beforeInsertion || current === 'delivered' ? { status: 'claimed' } : undefined;
    case 'inbox_discarded':
      return beforeInsertion || current === 'delivered' ? { status: 'discarded' } : undefined;
    case 'business_completed':
      return current === 'claimed' && event.matches ? { status: 'completed' } : undefined;
    case 'delivery_failed': {
      // 首次投递 attempt 为 1，每次重试沿同一消息递增。
      if (current !== 'delivering' || !Number.isSafeInteger(event.attempt) || event.attempt < 1) return undefined;
      const delay = retryDelaysMs[event.attempt - 1];
      return delay === undefined ? { status: 'dead_letter' } : {
        status: 'queued', attempt: event.attempt + 1, nextAttemptAt: event.now + delay,
      };
    }
    case 'fail':
      return beforeInsertion ? { status: 'failed' } : undefined;
    case 'suspend':
      return beforeInsertion && !event.inboxInserted ? { status: 'suspended' } : undefined;
    case 'review_suspended':
      return current === 'suspended' ? { status: event.decision } : undefined;
  }
}
