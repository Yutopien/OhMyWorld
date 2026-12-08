import { expect, it } from 'vitest';
import { MAILBOX_STATUSES, transitionMailbox } from '../../src/state-machines';
import type { MailboxEvent } from '../../src/state-machines';

it('固定投递状态为九种', () => {
  expect(MAILBOX_STATUSES).toEqual([
    'queued', 'delivering', 'delivered', 'claimed', 'completed', 'failed', 'dead_letter', 'discarded', 'suspended',
  ]);
});

it('从排队到领取按投递证据推进，完成回执须匹配', () => {
  expect(transitionMailbox('queued', { type: 'begin_delivery', now: 0 })).toEqual({ status: 'delivering' });
  expect(transitionMailbox('delivering', { type: 'inbox_inserted' })).toEqual({ status: 'delivered' });
  expect(transitionMailbox('delivered', { type: 'inbox_claimed' })).toEqual({ status: 'claimed' });
  expect(transitionMailbox('delivered', { type: 'business_completed', matches: true })).toBeUndefined();
  expect(transitionMailbox('claimed', { type: 'business_completed', matches: false })).toBeUndefined();
  expect(transitionMailbox('claimed', { type: 'business_completed', matches: true })).toEqual({ status: 'completed' });
});

it('原生回执乱序时领取优先，迟到送达、丢弃和重复领取不会回退', () => {
  expect(transitionMailbox('delivering', { type: 'inbox_claimed' })).toEqual({ status: 'claimed' });
  for (const type of ['inbox_inserted', 'inbox_claimed', 'inbox_discarded'] as const) {
    expect(transitionMailbox('claimed', { type })).toBeUndefined();
  }
  expect(transitionMailbox('delivered', { type: 'inbox_discarded' })).toEqual({ status: 'discarded' });
});

it.each([[1, 2_000], [2, 8_000], [3, 30_000]] as const)('第 %i 次投递失败后按 %i 毫秒退避', (attempt, delay) => {
  const now = 100_000;
  const nextAttemptAt = now + delay;
  expect(transitionMailbox('delivering', { type: 'delivery_failed', attempt, now }))
    .toEqual({ status: 'queued', attempt: attempt + 1, nextAttemptAt });
  expect(transitionMailbox('queued', { type: 'begin_delivery', now: nextAttemptAt - 1, nextAttemptAt })).toBeUndefined();
  expect(transitionMailbox('queued', { type: 'begin_delivery', now: nextAttemptAt, nextAttemptAt })).toEqual({ status: 'delivering' });
});

it('重试耗尽进入死信，已送达和已领取的消息不会重投', () => {
  expect(transitionMailbox('delivering', { type: 'delivery_failed', attempt: 4, now: 0 })).toEqual({ status: 'dead_letter' });
  expect(transitionMailbox('delivering', { type: 'delivery_failed', attempt: 0, now: 0 })).toBeUndefined();
  expect(transitionMailbox('queued', { type: 'fail' })).toEqual({ status: 'failed' });
  for (const status of ['delivered', 'claimed'] as const) {
    expect(transitionMailbox(status, { type: 'delivery_failed', attempt: 1, now: 0 })).toBeUndefined();
    expect(transitionMailbox(status, { type: 'begin_delivery', now: 0 })).toBeUndefined();
  }
});

it('挂起只作用于尚未进收件箱的消息，原生迟到回执等待人工复核', () => {
  expect(transitionMailbox('queued', { type: 'suspend', inboxInserted: false })).toEqual({ status: 'suspended' });
  expect(transitionMailbox('delivering', { type: 'suspend', inboxInserted: false })).toEqual({ status: 'suspended' });
  expect(transitionMailbox('delivering', { type: 'suspend', inboxInserted: true })).toBeUndefined();
  expect(transitionMailbox('delivered', { type: 'suspend', inboxInserted: false })).toBeUndefined();
  expect(transitionMailbox('suspended', { type: 'begin_delivery', now: 0 })).toBeUndefined();
  expect(transitionMailbox('suspended', { type: 'inbox_inserted' })).toBeUndefined();
  for (const decision of ['queued', 'delivered', 'dead_letter', 'discarded'] as const) {
    expect(transitionMailbox('suspended', { type: 'review_suspended', decision })).toEqual({ status: decision });
  }
});

it.each(['completed', 'failed', 'dead_letter', 'discarded'] as const)('结案消息 %s 拒绝迟到回执和重新投递', status => {
  const events = [
    { type: 'inbox_inserted' }, { type: 'inbox_claimed' }, { type: 'inbox_discarded' },
    { type: 'business_completed', matches: true }, { type: 'begin_delivery', now: 0 },
    { type: 'review_suspended', decision: 'queued' },
  ] satisfies MailboxEvent[];
  for (const event of events) expect(transitionMailbox(status, event)).toBeUndefined();
});
