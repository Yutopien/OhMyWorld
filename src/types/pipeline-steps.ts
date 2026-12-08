import { defineTable, nonblank, nonnegativeInteger, shape } from './schema';
import type { Infer } from './schema';
import { executionFields, executionEvidenceFields, hasManualCompletionEvidence } from './task-execution';

/** 工序输出引用指向 manifest，运行状态与任务完全共用。 */
export const pipelineStepSchema = defineTable('stepRunId', shape({
  stepRunId: nonblank,
  runId: nonblank,
  nodeId: nonblank,
  ...executionFields,
  lastEventSeq: nonnegativeInteger,
}, {
  ...executionEvidenceFields,
  inputRef: nonblank,
  outputRef: nonblank,
}), record => hasManualCompletionEvidence(record));

export type PipelineStepRecord = Infer<typeof pipelineStepSchema.is>;
