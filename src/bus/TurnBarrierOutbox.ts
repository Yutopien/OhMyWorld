import type { LedgerTransaction } from '../storage';
import { transitionMailbox } from '../state-machines';
import type { MailboxRecord } from '../types';

export type SenderTurnOutcome = 'completed' | 'aborted' | 'error' | 'max-tokens' | 'interrupted';
export type SenderTurnReader = (sessionId: string, turn: string) => SenderTurnOutcome | undefined;

// 复用挂起复核字段，重启后仍可区分待发送轮证据和用户已批准的放行。
export const startupSenderTurnOpen = 'startup_sender_turn_open';
export const startupSenderTurnCompleted = 'startup_sender_turn_completed';
export const approvedSenderTurnRelease = 'approved_sender_turn_release';

export function hasApprovedSenderTurnRelease(message: MailboxRecord): boolean {
  return message.resumeCheckedAt !== undefined && message.resumeCheckResult === approvedSenderTurnRelease;
}

export function isPureNotice(message: MailboxRecord): boolean {
  return message.kind === 'notice' || message.kind === 'system_notice';
}

export function waitsForInbox(message: MailboxRecord): boolean {
  return message.status === 'queued' || message.status === 'delivering' || message.status === 'suspended';
}

/** 回合结束仅按发送会话和回合号放行屏障；异常收轮也覆盖即时投递。 */
export class TurnBarrierOutbox {
  private readonly observed = new Map<string, SenderTurnOutcome>();

  constructor(private readonly readTurn: SenderTurnReader) {}

  record(sessionId: string, turn: string, outcome: SenderTurnOutcome): void {
    const key = JSON.stringify([sessionId, turn]);
    if (!this.observed.has(key)) this.observed.set(key, outcome);
  }

  outcome(message: MailboxRecord): SenderTurnOutcome | undefined {
    const { senderSessionId, senderTurn } = message;
    if (senderSessionId === undefined || senderTurn === undefined) return undefined;
    return this.readTurn(senderSessionId, senderTurn) ?? this.observed.get(JSON.stringify([senderSessionId, senderTurn]));
  }

  canRelease(message: MailboxRecord, committedDispatch: boolean): boolean {
    if (hasApprovedSenderTurnRelease(message)) return true;
    const outcome = this.outcome(message);
    if (outcome !== undefined && outcome !== 'completed') return false;
    if (message.kind === 'task_assign' && message.senderTurn === undefined) return committedDispatch;
    if (outcome === 'completed' || message.resumeCheckResult === startupSenderTurnCompleted) return true;
    return message.resumeCheckResult !== startupSenderTurnOpen && message.deliveryMode === 'immediate';
  }

  /** 丢掉已无需用于现场投递的缓存，重启时通过原生会话读取结束证据。 */
  prune(messages: readonly MailboxRecord[]): void {
    const pending = new Set(messages.filter(waitsForInbox).map(row => JSON.stringify([row.senderSessionId, row.senderTurn])));
    for (const key of this.observed.keys()) if (!pending.has(key)) this.observed.delete(key);
  }
}

export function suspendSenderMessage(
  tx: LedgerTransaction, message: MailboxRecord, outcome: Exclude<SenderTurnOutcome, 'completed'>,
  now: number, auditId: string,
): MailboxRecord | undefined {
  if (hasApprovedSenderTurnRelease(message)) return undefined;
  const transition = transitionMailbox(message.status, { type: 'suspend', inboxInserted: false });
  if (!transition) return undefined;
  const reason = `sender_turn_${outcome}` as const;
  const next = tx.put('mailbox', { ...message, status: transition.status, suspendReason: reason, suspendedAt: now, suspendedBy: 'system' });
  tx.put('audit', {
    auditId, roomId: message.roomId, actorId: 'system', action: 'suspend', targetType: 'mailbox',
    targetId: message.messageId, detail: { reason }, createdAt: now,
  }, 'missing');
  return next;
}
