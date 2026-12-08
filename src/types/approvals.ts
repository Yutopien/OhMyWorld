import { APPROVAL_STATUSES } from '../state-machines';
import { defineTable, listOf, nonblank, oneOf, positiveInteger, shape, timestamp } from './schema';
import type { Infer } from './schema';

/** 节点审批绑定一个执行对象和 attempt，计划审批则引用计划及其摘要。 */
export const approvalSchema = defineTable('approvalId', shape({
  approvalId: nonblank,
  roomId: nonblank,
  runId: nonblank,
  gateType: oneOf(['plan_approval', 'node_exit']),
  subjectType: oneOf(['run', 'plan', 'agent']),
  subjectId: nonblank,
  outputDigest: nonblank,
  downstreamRefs: listOf(nonblank),
  status: oneOf(APPROVAL_STATUSES),
  requestedBy: nonblank,
  createdAt: timestamp,
}, {
  taskId: nonblank,
  pipelineStepId: nonblank,
  attempt: positiveInteger,
  decidedBy: nonblank,
  comment: nonblank,
  decidedAt: timestamp,
}), record => {
  if (record.status === 'rejected' && record.comment === undefined) return false;
  const hasTask = record.taskId !== undefined;
  const hasStep = record.pipelineStepId !== undefined;
  if (record.gateType === 'plan_approval') {
    return record.subjectType === 'plan' && !hasTask && !hasStep && record.attempt === undefined;
  }
  // 草案保留 run 主体，当前两种 gate 都未定义 run 主体的用途。
  return record.subjectType === 'agent' && hasTask !== hasStep && record.attempt !== undefined;
});

export type ApprovalRecord = Infer<typeof approvalSchema.is>;
