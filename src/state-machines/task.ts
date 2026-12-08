import type { CheckpointStatus } from './checkpoint';
import type { MailboxStatus } from './mailbox';

export const TASK_STATUSES = [
  'pending', 'assigned', 'running', 'awaiting_reply', 'blocked', 'needs_review',
  'completed', 'failed', 'cancelled', 'invalidated', 'ready', 'skipped',
] as const;

export type TaskStatus = typeof TASK_STATUSES[number];

export type TaskState =
  | { readonly status: Exclude<TaskStatus, 'running' | 'awaiting_reply'> }
  | { readonly status: 'running'; readonly claimedTurn: string }
  | { readonly status: 'awaiting_reply'; readonly pendingQuestionIds: readonly string[]; readonly waitingSince: number };

type NodeResult = 'completed' | 'failed' | 'blocked';

export type TaskEvent =
  | { type: 'assign' }
  | { type: 'assignment_receipt'; status: 'queued' | 'delivered' }
  | { type: 'claim'; turnId: string }
  | { type: 'node_result'; turnId: string; result: NodeResult }
  | {
    type: 'turn_ended';
    turnId: string;
    outcome: 'completed' | 'aborted' | 'error' | 'max-tokens' | 'interrupted';
    hasNodeResult: boolean;
    questions: readonly { id: string; status: MailboxStatus }[];
    now: number;
  }
  | { type: 'reply_claimed'; questionId: string; turnId: string }
  | { type: 'check_reply_wait'; now: number }
  | { type: 'review_required' }
  | { type: 'readiness_checked'; dependenciesSatisfied: boolean; approvalsSatisfied: boolean }
  | { type: 'approval_required' }
  | { type: 'invalidate' }
  | { type: 'restore_result'; inputsMatch: boolean }
  | { type: 'start_new_attempt'; previousAttempt: number; attempt: number }
  | { type: 'continue_after_review' }
  | { type: 'manual_complete'; actor: string; note: string; artifactsConfirmed: boolean }
  | { type: 'skip'; actor: string }
  | { type: 'cancel' }
  | { type: 'terminate'; actor: 'user' | 'system' };

export type TaskTransition = {
  readonly state: TaskState;
  readonly checkpoint?: CheckpointStatus;
  readonly remind?: true;
};

const replyReminderMs = 24 * 60 * 60 * 1000;
const settledStatuses: readonly TaskStatus[] = ['completed', 'failed', 'cancelled', 'skipped'];

export function initialTaskState(hasAssignee: boolean): TaskState {
  return { status: hasAssignee ? 'assigned' : 'pending' };
}

export function canUpdateTask(status: TaskStatus, changesAssignee: boolean): boolean {
  return status === 'pending' || (status === 'assigned' && !changesAssignee);
}

export function transitionTask(current: TaskState, event: TaskEvent): TaskTransition | undefined {
  switch (event.type) {
    case 'assign':
      return (current.status === 'pending' || current.status === 'ready')
        ? { state: { status: 'assigned' } } : undefined;
    case 'assignment_receipt':
      return undefined;
    case 'claim':
      return current.status === 'assigned'
        ? { state: { status: 'running', claimedTurn: event.turnId }, checkpoint: 'running' } : undefined;
    case 'node_result':
      if (current.status !== 'running' || current.claimedTurn !== event.turnId) return undefined;
      return { state: { status: event.result }, checkpoint: event.result === 'blocked' ? 'stopped' : event.result };
    case 'turn_ended': {
      if (current.status !== 'running' || current.claimedTurn !== event.turnId ||
        event.outcome !== 'completed' || event.hasNodeResult) return undefined;
      const pendingQuestionIds = [...new Set(event.questions
        .filter(question => question.status === 'delivered' || question.status === 'claimed')
        .map(question => question.id))];
      if (pendingQuestionIds.length === 0) return undefined;
      return { state: { status: 'awaiting_reply', pendingQuestionIds, waitingSince: event.now }, checkpoint: 'awaiting_reply' };
    }
    case 'reply_claimed': {
      if (current.status !== 'awaiting_reply' || !current.pendingQuestionIds.includes(event.questionId)) return undefined;
      const pendingQuestionIds = current.pendingQuestionIds.filter(id => id !== event.questionId);
      if (pendingQuestionIds.length > 0) return { state: { ...current, pendingQuestionIds } };
      return { state: { status: 'running', claimedTurn: event.turnId }, checkpoint: 'running' };
    }
    case 'check_reply_wait':
      return current.status === 'awaiting_reply' && event.now - current.waitingSince >= replyReminderMs
        ? { state: current, remind: true } : undefined;
    case 'review_required':
      return current.status === 'completed' || current.status === 'cancelled' || current.status === 'skipped' ||
        current.status === 'invalidated' || current.status === 'needs_review'
        ? undefined : { state: { status: 'needs_review' }, checkpoint: 'needs_review' };
    case 'readiness_checked':
      if (current.status === 'invalidated') {
        if (!event.dependenciesSatisfied || !event.approvalsSatisfied) return undefined;
        return { state: { status: 'ready' } };
      }
      if (current.status !== 'blocked' && current.status !== 'ready') return undefined;
      return { state: { status: event.dependenciesSatisfied && event.approvalsSatisfied ? 'ready' : 'blocked' } };
    case 'approval_required':
      return current.status === 'pending' || current.status === 'ready' || current.status === 'assigned'
        ? { state: { status: 'blocked' } } : undefined;
    case 'invalidate':
      return current.status === 'completed' ? { state: { status: 'invalidated' } } : undefined;
    case 'restore_result':
      return current.status === 'invalidated' && event.inputsMatch ? { state: { status: 'completed' } } : undefined;
    case 'start_new_attempt':
      if (current.status !== 'failed' && current.status !== 'needs_review' &&
        current.status !== 'completed' && current.status !== 'ready') return undefined;
      return Number.isSafeInteger(event.attempt) && event.previousAttempt >= 1 &&
        event.attempt === event.previousAttempt + 1 ? { state: { status: 'ready' } } : undefined;
    case 'continue_after_review':
      return current.status === 'needs_review' ? { state: { status: 'ready' } } : undefined;
    case 'manual_complete':
      return current.status === 'needs_review' && event.actor === 'user' && Boolean(event.note.trim()) && event.artifactsConfirmed
        ? { state: { status: 'completed' }, checkpoint: 'completed' } : undefined;
    case 'skip':
      return (current.status === 'needs_review' || current.status === 'awaiting_reply') && event.actor === 'user'
        ? { state: { status: 'skipped' }, checkpoint: 'skipped' } : undefined;
    case 'cancel':
      if (current.status === 'running') return { state: { status: 'cancelled' }, checkpoint: 'stopped' };
      return current.status === 'pending' || current.status === 'assigned'
        ? { state: { status: 'cancelled' } } : undefined;
    case 'terminate':
      if (settledStatuses.includes(current.status) || current.status === 'invalidated') return undefined;
      if (current.status === 'running' || current.status === 'awaiting_reply' || current.status === 'needs_review') {
        return { state: { status: 'cancelled' }, checkpoint: 'stopped' };
      }
      return { state: { status: 'cancelled' } };
  }
}
