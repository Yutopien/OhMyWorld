import { roomSchema } from './rooms';
import { agentSchema } from './agents';
import { planSchema } from './plans';
import { taskSchema } from './tasks';
import { pipelineSchema } from './pipelines';
import { pipelineRunSchema } from './pipeline-runs';
import { pipelineStepSchema } from './pipeline-steps';
import { checkpointSchema } from './checkpoints';
import { runSchema } from './runs';
import { approvalSchema } from './approvals';
import { auditSchema } from './audit';
import { mailboxSchema } from './mailbox';
import { reportSchema } from './reports';
import { interruptSchema } from './interrupts';
import { artifactSchema } from './artifacts';
import type { Infer } from './schema';

/** 十五张核心表的主键和写入校验入口，表名与持久账本一致。 */
export const tableSchemas = {
  rooms: roomSchema,
  agents: agentSchema,
  plans: planSchema,
  tasks: taskSchema,
  pipelines: pipelineSchema,
  pipeline_runs: pipelineRunSchema,
  pipeline_steps: pipelineStepSchema,
  checkpoints: checkpointSchema,
  runs: runSchema,
  approvals: approvalSchema,
  audit: auditSchema,
  mailbox: mailboxSchema,
  reports: reportSchema,
  interrupts: interruptSchema,
  artifacts: artifactSchema,
} as const;

/** 根据表名取对应记录类型，供账本读写接口使用。 */
export type TableRecords = { [Name in keyof typeof tableSchemas]: Infer<typeof tableSchemas[Name]['is']> };

/** 房间模式、成员档案状态和跨落点消息分类。 */
export { ROOM_MODES } from './configuration';
export { AGENT_STATUSES } from './agents';
export { MESSAGE_KINDS } from './mailbox';

/** 基础 JSON 类型与通用表校验接口。 */
export type { JsonObject, JsonValue, TableSchema } from './schema';
/** 房间配置、模型目录引用及四桶用量。 */
export type { RoomMode, ModelReference, BudgetConfig, TokenUsage } from './configuration';
export type { RoomRecord, RoomConfigSnapshot } from './rooms';
/** 读取新旧房间生效的高级设置默认值。 */
export { ROOM_ADVANCED_DEFAULTS } from './rooms';
export type { AgentRecord } from './agents';
/** 核对常驻名单或临时执行者的单任务投递资格。 */
export { isDeliveryEligible } from './agents';
/** 计划、任务、流水线及统一运行账本记录。 */
export type { PlanRecord } from './plans';
export type { TaskRecord } from './tasks';
export type { PipelineRecord, PipelineDefinition, PipelineNode } from './pipelines';
export type { PipelineRunRecord } from './pipeline-runs';
export type { PipelineStepRecord } from './pipeline-steps';
export type { CheckpointRecord } from './checkpoints';
export type { RunRecord } from './runs';
/** 审批、审计、消息、汇报和中断记录。 */
export type { ApprovalRecord } from './approvals';
export type { AuditRecord } from './audit';
export type { MailboxRecord, MessageKind } from './mailbox';
export type { ReportRecord } from './reports';
export type { InterruptRecord } from './interrupts';
export type { ArtifactRecord } from './artifacts';
