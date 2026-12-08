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
}, { decidedAt: timestamp }));

export type PlanRecord = Infer<typeof planSchema.is>;
