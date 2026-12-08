// 流转函数返回下一状态或写入建议，返回 undefined 表示本次无需应用状态变化。

/** 任务与工序共用的状态和流转规则。 */
export { TASK_STATUSES, initialTaskState, canUpdateTask, transitionTask } from './task';
/** 任务与工序共用的状态、事件和检查点写入建议。 */
export type { TaskStatus, TaskState, TaskEvent, TaskTransition } from './task';

/** 任务和工序共用的检查点状态及写入守卫。 */
export { CHECKPOINT_STATUSES, transitionCheckpoint } from './checkpoint';
export type { CheckpointStatus } from './checkpoint';

/** 主运行与流水线扩展共用的运行状态及推进规则。 */
export { RUN_STATUSES, transitionRun } from './run';
export type { RunStatus, RunEvent } from './run';

/** 消息投递状态、回执守卫和重试时间计算。 */
export { MAILBOX_STATUSES, transitionMailbox } from './mailbox';
export type { MailboxStatus, MailboxEvent, MailboxTransition } from './mailbox';

/** 计划和节点审批共用的决策与终态守卫。 */
export { APPROVAL_STATUSES, transitionApproval } from './approval';
export type { ApprovalStatus, ApprovalEvent } from './approval';

/** 预算触线、提醒、确认和提额后的纯状态判断。 */
export { BUDGET_ALERT_STATES, transitionBudget } from './budget';
export type { BudgetAlertState, BudgetState, BudgetEvent, BudgetTransition } from './budget';
