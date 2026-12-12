import { defineTable, jsonObject, nonblank, oneOf, positiveInteger, shape, timestamp } from './schema';
import type { Infer } from './schema';

const planStatus = oneOf(['submitted', 'approved', 'rejected', 'superseded', 'cancelled']);
const materializeStatus = oneOf(['pending', 'running', 'completed', 'failed']);

/** 计划审批和物化进度各自保存，任务树内容以原始 JSON 草案为准。 */
export const planSchema = defineTable('planId', shape({
  planId: nonblank,
  runId: nonblank,
  planVersion: positiveInteger,
  status: planStatus,
  materializeStatus,
  summary: nonblank,
  content: jsonObject,
  digest: nonblank,
  submittedBy: nonblank,
  createdAt: timestamp,
  submittedAt: timestamp,
}, {
  decidedAt: timestamp,
  // 首次提交时的房间历史估算，单位为 token，不参与计划摘要或预算扣减。
  estimatedBudget: positiveInteger,
  materializeError: nonblank,
}));

export type PlanRecord = Infer<typeof planSchema.is>;
