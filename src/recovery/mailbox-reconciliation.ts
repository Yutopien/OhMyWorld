import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  approvedSenderTurnRelease, eligibleTarget, hasApprovedSenderTurnRelease, isPureNotice, PeerTransport, recordDeliveryReview,
  startupSenderTurnCompleted, startupSenderTurnOpen, suspendSenderMessage,
} from '../bus';
import type { SenderTurnOutcome } from '../bus';
import { transitionMailbox, transitionRun } from '../state-machines';
import type { LedgerReader, LedgerTransaction, RunLedger } from '../storage';
import type { AgentRecord, JsonObject, MailboxRecord } from '../types';

export type MailboxReviewReason = 'sender_turn_open' | 'delivery_unconfirmed' | 'claimed_turn_unconfirmed' | 'missing_result';

export type MailboxReconciliationNotice =
  | { kind: 'needs_review'; reason: MailboxReviewReason; message: MailboxRecord }
  | { kind: 'alert'; reason: 'unclaimed' | 'dead_letter'; message: MailboxRecord }
  | { kind: 'suspended'; message: MailboxRecord };

type TurnEvidenceReader = (sessionId: string, turn: string) => SenderTurnOutcome | undefined | Promise<SenderTurnOutcome | undefined>;

export interface MailboxReconciliationOptions {
  ledger: RunLedger;
  readSenderTurn?: TurnEvidenceReader;
  readClaimedTurn?: TurnEvidenceReader;
  /** 传入目标 Session 的持久日志与 Inbox，证据不可用时返回 undefined。 */
  readInboxEvidence?(message: MailboxRecord, sessionId: string): readonly unknown[] | undefined | Promise<readonly unknown[] | undefined>;
  transport?: Pick<PeerTransport, 'matches'>;
  now?(): number;
  newId?(): string;
  notify?(notice: MailboxReconciliationNotice): void | Promise<void>;
  flush?(roomId: string): void | Promise<void>;
}

export interface MailboxStartupResult {
  changed: readonly MailboxRecord[];
  needsReview: readonly Extract<MailboxReconciliationNotice, { kind: 'needs_review' }>[];
}

type InboxEvidence = 'matched' | 'absent' | 'unknown';
type UserDecision = 'queued' | 'delivered' | 'dead_letter' | 'discarded';
type StartupChange = { changed?: MailboxRecord; notices?: readonly MailboxReconciliationNotice[] };
const enteredInbox = new Set<MailboxRecord['status']>(['delivered', 'claimed', 'completed']);
const terminalSubject = new Set(['completed', 'failed', 'cancelled', 'skipped', 'invalidated']);

function sessionTarget(reader: LedgerReader, message: MailboxRecord): AgentRecord | undefined {
  const target = reader.get('agents', message.targetId ?? message.to);
  return target?.roomId === message.roomId ? target : undefined;
}

function executionAttempt(message: MailboxRecord): unknown {
  return message.payload?.executionAttempt ?? 1;
}

function hasMatchingResult(tx: LedgerReader, message: MailboxRecord, sessionId: string): boolean {
  return tx.list('mailbox').some(result => result.kind === 'node_result' && result.roomId === message.roomId &&
    result.runId === message.runId && result.status === 'completed' && result.senderSessionId === sessionId &&
    result.senderTurn === message.claimedTurn && (message.correlationId !== undefined && result.correlationId === message.correlationId ||
      message.taskId !== undefined && result.taskId === message.taskId && result.attempt === executionAttempt(message) &&
      result.taskVersion === (message.taskVersion ?? 1)));
}

/** 从原生证据恢复房间邮箱。用户动作逐条复核、提交、审计后才唤醒现场投递。 */
export class MailboxReconciliation {
  private readonly transport: Pick<PeerTransport, 'matches'>;
  private readonly now: () => number;
  private readonly newId: () => string;

  constructor(private readonly options: MailboxReconciliationOptions) {
    this.transport = options.transport ?? new PeerTransport();
    this.now = options.now ?? Date.now;
    this.newId = options.newId ?? randomUUID;
  }

  async startup(roomId: string): Promise<MailboxStartupResult> {
    const changed: MailboxRecord[] = [];
    const needsReview: Extract<MailboxReconciliationNotice, { kind: 'needs_review' }>[] = [];
    const messages = this.options.ledger.list('mailbox').filter(row => row.roomId === roomId && row.kind !== 'node_result');
    for (const message of messages) {
      const result = await this.reconcile(message);
      if (result?.changed) changed.push(result.changed);
      for (const notice of result?.notices ?? []) {
        if (notice.kind === 'needs_review') needsReview.push(notice);
        await this.options.notify?.(notice);
      }
    }
    await this.options.flush?.(roomId);
    return { changed, needsReview };
  }

  async resume(roomId: string, messageId: string, userId: string): Promise<MailboxRecord | undefined> {
    const { ledger } = this.options;
    if (!userId.trim()) return undefined;
    const message = ledger.get('mailbox', messageId);
    if (message?.roomId !== roomId || message.status !== 'suspended') return undefined;
    const target = sessionTarget(ledger, message);
    const invalidBeforeRead = this.resumeFailure(ledger, message);
    const inbox = invalidBeforeRead ? 'unknown' : await this.readInbox(message, target);
    const outcome = invalidBeforeRead || inbox === 'matched' ? undefined : await this.readSender(message);
    const changed = await ledger.transaction(tx => {
      const current = tx.get('mailbox', messageId);
      if (!isDeepStrictEqual(message, current) || !current) return undefined;
      const failure = this.resumeFailure(tx, current) ?? invalidBeforeRead ??
        (sessionTarget(tx, current)?.sessionId !== target?.sessionId ? 'target_changed' : undefined);
      if (failure) return this.applyDecision(tx, current, userId, 'dead_letter', failure);
      if (inbox === 'matched') return this.applyDecision(tx, current, userId, 'delivered', 'inbox_matched');
      const abnormal = current.suspendReason?.startsWith('sender_turn_') || outcome !== undefined && outcome !== 'completed';
      if (abnormal && tx.list('audit').some(row => row.roomId === roomId && row.targetType === 'mailbox' &&
          row.targetId === messageId && row.action === 'resume' && row.detail.result === approvedSenderTurnRelease)) {
        return this.applyDecision(tx, current, userId, 'dead_letter', 'approval_already_used');
      }
      const result = abnormal ? approvedSenderTurnRelease
        : outcome === 'completed' ? startupSenderTurnCompleted
        : current.senderTurn !== undefined ? startupSenderTurnOpen : 'requeued';
      return this.applyDecision(tx, current, userId, 'queued', result);
    });
    if (changed?.status === 'dead_letter') await this.options.notify?.({ kind: 'alert', reason: 'dead_letter', message: changed });
    if (changed?.status === 'queued') await this.options.flush?.(roomId);
    return changed;
  }

  async discard(roomId: string, messageId: string, userId: string): Promise<MailboxRecord | undefined> {
    if (!userId.trim()) return undefined;
    return this.options.ledger.transaction(tx => {
      const message = tx.get('mailbox', messageId);
      if (message?.roomId !== roomId || message.status !== 'suspended') return undefined;
      return this.applyDecision(tx, message, userId, 'discarded', 'user_discarded');
    });
  }

  private async reconcile(message: MailboxRecord): Promise<StartupChange | undefined> {
    if (message.status === 'failed' || message.status === 'dead_letter' || message.status === 'discarded' ||
        message.status === 'completed' || message.status === 'suspended') return undefined;
    const { ledger } = this.options;
    const target = sessionTarget(ledger, message);
    if (message.status === 'claimed') {
      const readTurn = this.options.readClaimedTurn ?? this.options.readSenderTurn;
      const outcome = target && message.claimedTurn !== undefined
        ? await readTurn?.(target.sessionId, message.claimedTurn) : undefined;
      return ledger.transaction(tx => {
        if (!this.snapshotMatches(tx, message, target)) return undefined;
        if (outcome !== 'completed') return { notices: [this.review(tx, message, 'claimed_turn_unconfirmed', this.now())] };
        const transition = transitionMailbox(message.status, { type: 'business_completed', matches: true });
        if (!transition) return undefined;
        const now = this.now();
        const changed = tx.put('mailbox', { ...message, status: transition.status, completedAt: now });
        const needsReview = !isPureNotice(message) && (!target || !hasMatchingResult(tx, message, target.sessionId));
        return needsReview ? { changed, notices: [this.review(tx, changed, 'missing_result', now)] } : { changed };
      });
    }
    const inbox = await this.readInbox(message, target);
    const outcome = message.status === 'delivered' || inbox === 'matched' ? undefined : await this.readSender(message);
    return ledger.transaction(tx => {
      if (!this.snapshotMatches(tx, message, target)) return undefined;
      const now = this.now();
      if (message.status === 'delivered') {
        return { notices: [inbox === 'matched' ? { kind: 'alert', reason: 'unclaimed', message }
          : this.review(tx, message, 'delivery_unconfirmed', now)] };
      }
      if (inbox === 'matched') {
        const next = transitionMailbox(message.status, { type: 'inbox_inserted' });
        const { nextAttemptAt: _retry, ...record } = message;
        return next && { changed: tx.put('mailbox', { ...record, status: next.status, deliveredAt: message.deliveredAt ?? now }) };
      }
      const approved = hasApprovedSenderTurnRelease(message);
      const mayHaveDelivered = message.status === 'delivering' || approved && message.nextAttemptAt !== undefined;
      if (inbox === 'unknown' && mayHaveDelivered && (!isPureNotice(message) || approved)) {
        return this.suspendUnconfirmed(tx, message, outcome, now);
      }
      if (outcome !== undefined && outcome !== 'completed' && !approved) {
        const suspended = suspendSenderMessage(tx, message, outcome, now, this.newId());
        return suspended && { changed: suspended, notices: [{ kind: 'suspended', message: suspended }] };
      }
      const senderCheck = approved || message.senderTurn === undefined ? undefined
        : outcome === 'completed' || message.resumeCheckResult === startupSenderTurnCompleted ? startupSenderTurnCompleted
        : startupSenderTurnOpen;
      return this.recoverPending(tx, message, senderCheck, now);
    });
  }

  private recoverPending(
    tx: LedgerTransaction, message: MailboxRecord, senderCheck: string | undefined, now: number,
  ): StartupChange {
    const notices: MailboxReconciliationNotice[] = [];
    const transition = transitionMailbox(message.status, { type: 'delivery_failed', attempt: message.attempt, now });
    const changedCheck = senderCheck !== undefined && senderCheck !== message.resumeCheckResult;
    if (!transition && !changedCheck) {
      return senderCheck === startupSenderTurnOpen ? { notices: [this.review(tx, message, 'sender_turn_open', now)] } : {};
    }
    const changed = tx.put('mailbox', {
      ...message, ...transition, ...(changedCheck ? { resumeCheckResult: senderCheck } : {}),
    });
    if (changed.status === 'dead_letter') {
      this.audit(tx, changed, 'system', 'dead_letter', { reason: 'delivery_retries_exhausted' }, now);
      notices.push({ kind: 'alert', reason: 'dead_letter', message: changed });
    } else if (senderCheck === startupSenderTurnOpen) {
      notices.push(this.review(tx, changed, 'sender_turn_open', now));
    }
    return { changed, notices };
  }

  private suspendUnconfirmed(
    tx: LedgerTransaction, message: MailboxRecord, outcome: SenderTurnOutcome | undefined, now: number,
  ): StartupChange | undefined {
    const { nextAttemptAt: _retry, resumeCheckResult: _priorCheck, resumeCheckedAt: _priorCheckAt,
      suspendReason: _priorReason, ...record } = message;
    const next = transitionMailbox(message.status, { type: 'suspend', inboxInserted: false });
    if (!next) return undefined;
    const reason = outcome !== undefined && outcome !== 'completed' ? `sender_turn_${outcome}` as const
      : message.suspendReason?.startsWith('sender_turn_') ? message.suspendReason : undefined;
    const suspended = tx.put('mailbox', {
      ...record, status: next.status, suspendedBy: 'system', suspendedAt: now, ...(reason === undefined ? {} : { suspendReason: reason }),
    });
    this.audit(tx, suspended, 'system', 'suspend', { reason: reason ?? 'delivery_unconfirmed', deliveryUnconfirmed: true }, now);
    return { changed: suspended, notices: [{ kind: 'suspended', message: suspended }, this.review(tx, suspended, 'delivery_unconfirmed', now)] };
  }

  private snapshotMatches(tx: LedgerReader, message: MailboxRecord, target: AgentRecord | undefined): boolean {
    return isDeepStrictEqual(tx.get('mailbox', message.messageId), message) && sessionTarget(tx, message)?.sessionId === target?.sessionId;
  }

  private async readInbox(message: MailboxRecord, target: AgentRecord | undefined): Promise<InboxEvidence> {
    if (!target) return 'unknown';
    const evidence = await this.options.readInboxEvidence?.(message, target.sessionId);
    return evidence?.some(item => this.transport.matches(message, item)) ? 'matched' : evidence === undefined ? 'unknown' : 'absent';
  }

  private async readSender(message: MailboxRecord): Promise<SenderTurnOutcome | undefined> {
    const { senderSessionId, senderTurn } = message;
    return senderSessionId !== undefined && senderTurn !== undefined ? this.options.readSenderTurn?.(senderSessionId, senderTurn) : undefined;
  }

  private resumeFailure(reader: LedgerReader, message: MailboxRecord): string | undefined {
    if (reader.get('rooms', message.roomId)?.status !== 'active') return 'room_unavailable';
    const run = message.runId === undefined ? undefined : reader.get('runs', message.runId);
    if (message.runId !== undefined && (run?.roomId !== message.roomId || !transitionRun(run.status, { type: 'terminate' }))) {
      return 'run_unrecoverable';
    }
    const target = eligibleTarget(reader, message.roomId, message.targetId ?? message.to);
    if (!target || target.status === 'orphaned') return 'room/unknown-target';
    if (message.taskId !== undefined) {
      const subject = run?.mode === 'pipeline' ? reader.get('pipeline_steps', message.taskId) : reader.get('tasks', message.taskId);
      if (!subject || subject.runId !== run?.runId || terminalSubject.has(subject.status)) return 'subject_unrecoverable';
      if (subject.attempt !== executionAttempt(message) || ('taskVersion' in subject ? subject.taskVersion : 1) !== (message.taskVersion ?? 1)) {
        return 'subject_version_or_attempt_changed';
      }
    }
    const duplicate = reader.list('mailbox').some(row => row.messageId !== message.messageId && row.roomId === message.roomId &&
      row.senderSessionId === message.senderSessionId && (row.targetId ?? row.to) === (message.targetId ?? message.to) &&
      row.idempotencyKey === message.idempotencyKey && enteredInbox.has(row.status));
    return duplicate ? 'idempotency_key_already_delivered' : undefined;
  }

  private applyDecision(tx: LedgerTransaction, message: MailboxRecord, userId: string, decision: UserDecision, result: string): MailboxRecord | undefined {
    const next = transitionMailbox(message.status, { type: 'review_suspended', decision });
    if (!next) return undefined;
    const now = this.now();
    const { nextAttemptAt: _retry, ...record } = message;
    const changed = tx.put('mailbox', {
      ...record, status: next.status, resumeCheckedAt: now, resumeCheckResult: result,
      ...(decision === 'delivered' ? { deliveredAt: message.deliveredAt ?? now } : {}),
    });
    this.audit(tx, changed, userId, decision === 'discarded' ? 'discard' : 'resume', {
      decision, result, ...(message.sequenceNo === undefined ? {} : { sequenceNo: message.sequenceNo }),
      ...(message.deliveryMode === undefined ? {} : { deliveryMode: message.deliveryMode }),
    }, now);
    return changed;
  }

  private review(tx: LedgerTransaction, message: MailboxRecord, reason: MailboxReviewReason, now: number): MailboxReconciliationNotice {
    recordDeliveryReview(tx, message, 'delivery_unconfirmed', now);
    return { kind: 'needs_review', reason, message };
  }

  private audit(tx: LedgerTransaction, message: MailboxRecord, actorId: string, action: string, detail: JsonObject, now: number): void {
    tx.put('audit', {
      auditId: this.newId(), roomId: message.roomId, actorId, action, targetType: 'mailbox', targetId: message.messageId, detail, createdAt: now,
    }, 'missing');
  }
}
