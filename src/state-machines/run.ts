export const RUN_STATUSES = [
  'pending', 'running', 'waiting_approval', 'needs_review', 'completed', 'failed', 'cancelled', 'archived',
] as const;

export type RunStatus = typeof RUN_STATUSES[number];

export type RunEvent =
  | { type: 'branch_progress'; hasRunnableWork: boolean; waitingOnlyForApprovals: boolean }
  | { type: 'require_review' }
  | { type: 'continue'; hasRunnableWork: boolean; waitingOnlyForApprovals: boolean }
  | { type: 'finish'; result: 'completed' | 'failed' }
  | { type: 'terminate' }
  | { type: 'archive' }
  | { type: 'restore_archive'; previousStatus: Exclude<RunStatus, 'archived'> };

export function transitionRun(current: RunStatus, event: RunEvent): RunStatus | undefined {
  switch (event.type) {
    case 'branch_progress':
      if (current !== 'pending' && current !== 'running' && current !== 'waiting_approval') return undefined;
      if (event.hasRunnableWork) return 'running';
      if (event.waitingOnlyForApprovals) return 'waiting_approval';
      return current === 'pending' ? 'pending' : 'running';
    case 'require_review':
      return current === 'running' || current === 'waiting_approval' ? 'needs_review' : undefined;
    case 'continue':
      if (current !== 'needs_review') return undefined;
      return !event.hasRunnableWork && event.waitingOnlyForApprovals ? 'waiting_approval' : 'running';
    case 'finish':
      return current === 'running' ? event.result : undefined;
    case 'terminate':
      return current === 'pending' || current === 'running' || current === 'waiting_approval' || current === 'needs_review'
        ? 'cancelled' : undefined;
    case 'archive':
      return current === 'archived' ? undefined : 'archived';
    case 'restore_archive':
      if (current !== 'archived') return undefined;
      // 恢复归档时保留原终态；归档前仍活动的运行交用户确认后继续。
      switch (event.previousStatus) {
        case 'pending':
        case 'completed':
        case 'failed':
        case 'cancelled':
          return event.previousStatus;
        default:
          return 'needs_review';
      }
  }
}
