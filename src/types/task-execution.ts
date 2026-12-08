import { TASK_STATUSES } from '../state-machines';
import { listOf, nonblank, nonnegativeInteger, oneOf, positiveInteger, timestamp } from './schema';
import type { Infer } from './schema';

export const executionFields = {
  status: oneOf(TASK_STATUSES),
  attempt: positiveInteger,
  retryCount: nonnegativeInteger,
  reworkCount: nonnegativeInteger,
};

// 任务与工序共享回合、完成和返工证据。尚未发生的事实可省略。
export const executionEvidenceFields = {
  claimedTurn: nonblank,
  pendingQuestionIds: listOf(nonblank),
  waitingSince: timestamp,
  inputDigest: nonblank,
  outputDigest: nonblank,
  blockedByApprovalIds: listOf(nonblank),
  completionSource: oneOf(['node_result', 'manual']),
  completionNote: nonblank,
  lastCompletedAttempt: positiveInteger,
  lastCompletedArtifactRef: nonblank,
  lastCompletedInputDigest: nonblank,
  lastCompletedOutputDigest: nonblank,
  reviewReason: nonblank,
};

type CompletionEvidence = {
  completionSource?: Infer<typeof executionEvidenceFields.completionSource>;
  completionNote?: string;
};

export function hasManualCompletionEvidence(record: CompletionEvidence): boolean {
  return record.completionSource !== 'manual' || record.completionNote !== undefined;
}
