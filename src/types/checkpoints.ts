import { CHECKPOINT_STATUSES } from '../state-machines';
import { defineTable, nonblank, nonnegativeInteger, oneOf, positiveInteger, shape, text, timestamp } from './schema';
import type { Infer } from './schema';

/** subjectType 与 subjectId 共同定位任务或工序，attempt 定位该对象的执行次数。 */
export const checkpointSchema = defineTable('checkpointId', shape({
  checkpointId: nonblank,
  runId: nonblank,
  subjectType: oneOf(['task', 'pipeline_step']),
  subjectId: nonblank,
  status: oneOf(CHECKPOINT_STATUSES),
  attempt: positiveInteger,
  lastEventSeq: nonnegativeInteger,
  createdAt: timestamp,
}, {
  inputRef: nonblank,
  inputDigest: nonblank,
  artifactRef: nonblank,
  outputDigest: nonblank,
  summary: text,
  // 错误与停止原因仅在有相应证据时记录。
  error: nonblank,
  stopReason: nonblank,
}));

export type CheckpointRecord = Infer<typeof checkpointSchema.is>;
