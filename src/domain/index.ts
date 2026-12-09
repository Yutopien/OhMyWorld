/** 常驻成员创建、名单、移除和配置，以及可供入口识别的业务错误。 */
export { MemberError, MemberManager } from './MemberManager';
/** 成员操作的请求、回执、依赖接口及任务处置约定。 */
export type {
  CreateMemberInput, CreateMemberReceipt, MemberActor, MemberConfigPolicy, MemberManagerDependencies,
  MemberRecordReader, MemberRecords, MemberRecordTransaction, MemberTaskDisposition, RemoveMemberInput,
  ResolvedMemberRole, UpdateMemberConfigInput,
} from './MemberManager';

/** 房间消息的来源和目标权限。 */
export { checkRoomPermission } from './room-permissions';
export type { RoomMessageActor, RoomPermissionInput, RoomPermissionResult } from './room-permissions';

/** 任务合同的创建、指派、修订、取消及已批准计划的任务写入。 */
export { TaskError, TaskManager } from './TaskManager';
/** 任务请求、任务树、操作身份与事务内派发的接口。 */
export type {
  CreateTaskInput, TaskActor, TaskAssignment, TaskErrorCode, TaskListQuery, TaskManagerDependencies, TaskScope, TaskTreeNode,
  TaskWriteReceipt, UpdateTaskInput,
} from './TaskManager';

/** 校验房间写入范围、普通任务文件及流水线交接清单。 */
export { ArtifactValidationError, ArtifactValidator, artifactDirectory, validateWriteScope } from './ArtifactValidator';
/** 产物校验的输入、错误码及供下游读取的文件引用。 */
export type {
  ArtifactReference, ArtifactValidationErrorCode, NodeResultStatus, PipelineArtifactValidation, TaskArtifactValidation,
  ValidatePipelineArtifactsInput, ValidateTaskArtifactsInput,
} from './ArtifactValidator';

/** 统一写入模型结果和人工完成记录，并查证未知结果及复核返工下游。 */
export { CompletionWriter, CompletionError } from './CompletionWriter';
/** 完成请求、首次与重放回执、写入依赖及事务内审批事实。 */
export type {
  CompletionErrorCode, CompletionReceipt, CompletionWriterDependencies, ManualCompletionInput, NodeApprovalFacts,
  NodeResultInput, NodeResultLookup, NodeResultReplay,
} from './CompletionWriter';
/** 前向返工和失败重试的请求、执行对象及回执。 */
export type { ExecutionAttemptInput, ExecutionAttemptReceipt, ExecutionSubject, ReworkInput } from './TaskManager';
/** 核对同一运行中的执行记录、审批证据，并更新主账及流水线镜像。 */
export { ExecutionGraph } from './TaskManager';

/** 提交和审批计划，发布完整任务树，并处理节点交接审批。 */
export { ApprovalError, ApprovalManager } from './ApprovalManager';
/** 审批请求、业务错误码、服务依赖和计划提交回执。 */
export type { ApprovalDecision, ApprovalErrorCode, ApprovalManagerDependencies, PlanSubmissionReceipt } from './ApprovalManager';

/** 从原生持久投影重算四桶用量，处理预算达线、提醒、确认和提额。 */
export { BudgetMonitor, budgetBlocksExecution } from './BudgetMonitor';
export type { BudgetMonitorOptions, BudgetNotice, BudgetTarget } from './BudgetMonitor';

/** 工作区模板、内置只读样板和房间本地配置副本。 */
export { TemplateCatalog, TemplateCatalogError, isWorkspaceTemplate, validateTemplateTools } from './TemplateCatalog';
export type { OrganizationTemplateMember, RoleTemplateConfig, TemplateCatalogEntry, TemplateCatalogOptions,
  TemplateDraft, TemplateExpectedVersion, TemplateKind, TemplateOfKind, WorkspaceTemplate, WorkspaceTemplateStore,
  ReportingStyle, ValidatePipeline, ValidateOutputSchema } from './TemplateCatalog';
export { RoomSetup, RoomSetupError } from './RoomSetup';
export type { CreateRoomInput, CreateRoomResult, RoomSetupOptions, RoomSetupResult, TemplateSelection } from './RoomSetup';
