import { RUN_STATUSES } from '../state-machines';
import { defineTable, jsonObject, nonblank, oneOf, shape, timestamp } from './schema';
import type { Infer } from './schema';

/** 流水线扩展和主账共用 runId 与状态枚举，镜像一致性由联合写入保证。 */
export const pipelineRunSchema = defineTable('runId', shape({
  runId: nonblank,
  roomId: nonblank,
  pipelineId: nonblank,
  status: oneOf(RUN_STATUSES),
  params: jsonObject,
  updatedAt: timestamp,
}, {
  currentStepId: nonblank,
  startedAt: timestamp,
}));

export type PipelineRunRecord = Infer<typeof pipelineRunSchema.is>;
