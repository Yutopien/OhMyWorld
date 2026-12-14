import { RUN_STATUSES } from '../state-machines';
import { roomMode } from './configuration';
import { debateState } from './debate';
import { defineTable, nonblank, nonnegativeInteger, oneOf, positiveInteger, shape, timestamp } from './schema';
import type { Infer } from './schema';

/** 各种模式共用的运行主账，planVersion 为 0 表示尚未提交计划。 */
export const runSchema = defineTable('runId', shape({
  runId: nonblank,
  roomId: nonblank,
  mode: roomMode,
  status: oneOf(RUN_STATUSES),
  configVersion: positiveInteger,
  planVersion: nonnegativeInteger,
  activeGateCount: nonnegativeInteger,
  updatedAt: timestamp,
}, {
  debate: debateState,
  rootTaskId: nonblank,
  currentTaskId: nonblank,
  currentPlanId: nonblank,
  pendingPlanId: nonblank,
  startedAt: timestamp,
  reviewReason: nonblank,
  stopReason: nonblank,
}));

export type RunRecord = Infer<typeof runSchema.is>;
