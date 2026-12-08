export const CHECKPOINT_STATUSES = [
  'running', 'awaiting_reply', 'completed', 'stopped', 'failed', 'needs_review', 'skipped',
] as const;

export type CheckpointStatus = typeof CHECKPOINT_STATUSES[number];

const allowedChanges: Record<CheckpointStatus, readonly CheckpointStatus[]> = {
  running: ['awaiting_reply', 'completed', 'stopped', 'failed', 'needs_review'],
  awaiting_reply: ['running', 'stopped', 'needs_review', 'skipped'],
  needs_review: ['running', 'completed', 'stopped', 'skipped'],
  stopped: ['running', 'needs_review', 'skipped'],
  failed: ['needs_review'],
  completed: [],
  skipped: [],
};

export function transitionCheckpoint(
  current: CheckpointStatus | undefined,
  next: CheckpointStatus,
): CheckpointStatus | undefined {
  // 开工、人工补写与跳过都可能发生在当前执行尚无检查点时。
  if (current === undefined) {
    return (next === 'running' || next === 'needs_review' || next === 'completed' || next === 'skipped')
      ? next : undefined;
  }
  return allowedChanges[current].includes(next) ? next : undefined;
}
