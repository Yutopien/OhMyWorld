import { defineTable, listOf, nonblank, oneOf, positiveInteger, shape, timestamp } from './schema';
import type { Infer } from './schema';
import { executionFields, executionEvidenceFields, hasManualCompletionEvidence } from './task-execution';

/** 任务归属运行主账，与工序共用执行状态，但单独保存任务合同版本。 */
export const taskSchema = defineTable('taskId', shape({
  taskId: nonblank,
  runId: nonblank,
  roomId: nonblank,
  ...executionFields,
  taskVersion: positiveInteger,
  title: nonblank,
  objective: nonblank,
  acceptance: listOf(nonblank),
  writeScope: listOf(nonblank),
  dependsOn: listOf(nonblank),
  priority: oneOf(['normal', 'high', 'low']),
  createdBy: nonblank,
  createdAt: timestamp,
  updatedAt: timestamp,
}, {
  ...executionEvidenceFields,
  parentTaskId: nonblank,
  assigneeId: nonblank,
  artifactRef: nonblank,
  planId: nonblank,
  planVersion: positiveInteger,
  planLocalId: nonblank,
  // 临时角色配置在实际绑定 assigneeId 前就可以保存。
  execution: oneOf(['existing-member', 'temporary-agent']),
  temporaryRoleTemplateId: nonblank,
  temporaryRolePrompt: nonblank,
  temporaryParentAgentId: nonblank,
}), record => hasManualCompletionEvidence(record));

export type TaskRecord = Infer<typeof taskSchema.is>;
