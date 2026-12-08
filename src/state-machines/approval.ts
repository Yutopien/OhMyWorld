export const APPROVAL_STATUSES = ['pending', 'approved', 'rejected', 'cancelled', 'superseded'] as const;

export type ApprovalStatus = typeof APPROVAL_STATUSES[number];

export type ApprovalEvent =
  | { type: 'approve'; actor: string }
  | { type: 'reject'; actor: string; comment: string }
  | { type: 'cancel' }
  | { type: 'supersede' };

export function transitionApproval(current: ApprovalStatus, event: ApprovalEvent): ApprovalStatus | undefined {
  if (current !== 'pending') return undefined;
  switch (event.type) {
    case 'approve':
      return event.actor === 'user' ? 'approved' : undefined;
    case 'reject':
      return event.actor === 'user' && event.comment.trim() ? 'rejected' : undefined;
    case 'cancel':
      return 'cancelled';
    case 'supersede':
      return 'superseded';
  }
}
