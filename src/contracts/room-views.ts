import type {
  AgentRecord, ApprovalRecord, CheckpointRecord, InterruptRecord, JsonValue, MailboxRecord, PipelineNode,
  PipelineRecord, PipelineRunRecord, PipelineStepRecord, PlanRecord, ReportRecord, RoomRecord, RunRecord, TaskRecord,
} from '../types';

/** 房间时间线条目以来源引用关联权威数据。 */
export interface RoomEventView {
  readonly eventSeq: number;
  readonly eventType: string;
  readonly actor: string;
  readonly target?: string;
  readonly contentRef?: string;
  readonly sourceTable: 'session' | 'mailbox' | 'runs' | 'tasks' | 'pipeline_steps' | 'checkpoints';
  readonly sourceId: string;
  readonly timestamp: number;
  readonly originalMessageId?: string;
}

/** 以原生 Session 和事件/回合编号打开轨迹。 */
export interface RoomTrajectoryRef {
  readonly sessionId: string;
  readonly agentId: string;
  readonly eventSeq?: number;
  readonly turn?: string;
}

export interface RoomTimelineEventView extends RoomEventView {
  /** 由 Host 读取原会话或消息后的展示文本，权威来源由 sourceId 标识。 */
  readonly text?: string;
  readonly mentions?: readonly string[];
  readonly replyTo?: string;
  readonly handRaise?: boolean;
  readonly agentId?: string;
  readonly role?: string;
  readonly broadcast?: true;
  readonly trajectory?: RoomTrajectoryRef;
}

/** 成员活动由读模型依运行事实派生。 */
export type AgentActivity = 'idle' | 'running' | 'waiting_input';

/** 供常驻成员树或临时执行历史展示的成员摘要。 */
export type RoomMemberView = Readonly<Pick<AgentRecord,
  'agentId' | 'sessionId' | 'parentAgentId' | 'name' | 'role' | 'lifecycle' | 'inRoster' |
  'status' | 'currentTaskId' | 'provider' | 'model' | 'exitGate' | 'tokenUsage' | 'budget' | 'budgetAlertState'
>> & {
  readonly activity?: AgentActivity;
  readonly lastActivityAt?: number;
  readonly trajectory?: RoomTrajectoryRef;
};

/** 任务板的任务摘要，审批阻塞与等待回复保留各自字段。 */
export type RoomTaskView = Readonly<Pick<TaskRecord,
  'taskId' | 'parentTaskId' | 'title' | 'assigneeId' | 'status' | 'attempt' | 'taskVersion' |
  'artifactRef' | 'pendingQuestionIds' | 'blockedByApprovalIds' | 'reviewReason'
>>;

/** 流水线工序摘要，以 outputRef 关联本次产物清单。 */
export type RoomPipelineStepView = Readonly<Pick<PipelineStepRecord,
  'stepRunId' | 'nodeId' | 'status' | 'attempt' | 'outputRef' |
  'pendingQuestionIds' | 'blockedByApprovalIds' | 'reviewReason'
>>;

/** 运行视图按统一 runId 汇集任务或工序，currentTaskId 仅用于界面焦点。 */
export type RoomRunView = Readonly<Pick<RunRecord,
  'runId' | 'mode' | 'status' | 'currentTaskId' | 'activeGateCount' | 'reviewReason'
>> & {
  readonly tasks: readonly RoomTaskView[];
  readonly pipelineSteps?: readonly RoomPipelineStepView[];
};

/** 房间界面可直接经 JSON 传输的最小房间、成员及运行视图。 */
export type RoomView = Readonly<Pick<RoomRecord, 'roomId' | 'mode' | 'title' | 'status' | 'lastEventSeq'>> & {
  readonly members: readonly RoomMemberView[];
  readonly runs: readonly RoomRunView[];
};

export interface RoomExecutionRef {
  readonly runId: string;
  readonly subjectType: CheckpointRecord['subjectType'];
  readonly subjectId: string;
  readonly attempt: number;
}

export interface RoomArtifactView {
  readonly execution: RoomExecutionRef;
  readonly kind: 'artifact' | 'manifest';
  readonly ref: string;
  readonly role?: string;
  readonly outputDigest?: string;
}

export interface RoomExecutionView {
  readonly executionRef: RoomExecutionRef;
  readonly assignee?: RoomMemberView;
  readonly approvalIds: readonly string[];
  readonly pendingApprovalIds: readonly string[];
  readonly waitingForApproval: boolean;
  readonly artifacts: readonly RoomArtifactView[];
  readonly trajectory?: RoomTrajectoryRef;
}

export type RoomTaskDetailView = Readonly<TaskRecord> & RoomExecutionView;

export interface RoomTaskTreeView extends RoomTaskDetailView {
  readonly children: readonly RoomTaskTreeView[];
}

export type RoomPipelineStepDetailView = Readonly<PipelineStepRecord> & RoomExecutionView & {
  readonly assigneeId?: string;
  readonly definition?: Readonly<PipelineNode>;
  readonly predecessorStepIds: readonly string[];
  /** All direct inputs, including steps not yet materialized. */
  readonly inputs?: readonly { readonly nodeId: string; readonly released: boolean }[];
};

export interface RoomRunDetailView extends RoomRunView, Readonly<RunRecord> {
  readonly tasks: readonly RoomTaskDetailView[];
  readonly taskTree: readonly RoomTaskTreeView[];
  readonly pipelineSteps?: readonly RoomPipelineStepDetailView[];
  readonly pipelineRun?: Readonly<PipelineRunRecord>;
}

export interface RoomNodeView extends RoomMemberView {
  readonly executions: readonly RoomExecutionRef[];
  readonly currentExecution?: RoomExecutionRef;
  readonly pendingApprovalIds: readonly string[];
  readonly waitingForApproval: boolean;
  readonly failed: boolean;
  readonly needsReview: boolean;
  readonly canSetExitGate: boolean;
}

export type RoomNodeEdgeView = {
  readonly from: string;
  readonly to: string;
} & (
  { readonly kind: 'parent' } |
  { readonly kind: 'dependency' | 'pipeline'; readonly source: RoomExecutionRef; readonly target: RoomExecutionRef; readonly label: string }
);

export type RoomPlanView = Readonly<PlanRecord> & {
  readonly publishedTaskIds: readonly string[];
  readonly canRetryMaterialization?: boolean;
};

export type RoomApprovalView = Readonly<ApprovalRecord> & {
  readonly plan?: RoomPlanView;
  readonly execution?: RoomExecutionRef;
  readonly agent?: RoomMemberView;
  readonly executionTitle?: string;
  readonly outputSummary?: string;
  readonly artifacts?: readonly RoomArtifactView[];
  readonly trajectory?: RoomTrajectoryRef;
};

export interface RoomApprovalFilter {
  readonly runId?: string;
  readonly subjectType?: RoomExecutionRef['subjectType'];
  readonly subjectId?: string;
  readonly agentId?: string;
  readonly attempt?: number;
}

export type RoomReportView = Readonly<ReportRecord> & {
  readonly messageId: string;
  readonly trajectory?: RoomTrajectoryRef;
};

export interface RoomReportDetailView {
  readonly report: RoomReportView;
  readonly content: string;
  readonly reworkRequest?: JsonValue;
}

export type RoomRecoveryMessageView = Readonly<Pick<MailboxRecord,
  'messageId' | 'runId' | 'taskId' | 'taskVersion' | 'from' | 'to' | 'targetId' | 'kind' | 'status' |
  'createdAt' | 'suspendReason' | 'suspendedAt' | 'suspendedBy' | 'resumeCheckedAt' | 'resumeCheckResult' |
  'correlationId' | 'sequenceNo' | 'attempt' | 'deliveredAt' | 'claimedTurn' | 'completedAt'
>> & {
  readonly contentRef: string;
  readonly executions: readonly RoomExecutionRef[];
  readonly canResume: boolean;
  readonly canDiscard: boolean;
  readonly trajectory?: RoomTrajectoryRef;
};

export interface RoomRecoveryExecutionView {
  readonly execution: RoomExecutionRef;
  readonly title: string;
  readonly status: TaskRecord['status'];
  readonly reviewReason?: string;
  readonly lastEventSeq?: number;
  readonly lastCheckpoint?: Readonly<CheckpointRecord>;
  readonly checkpoints: readonly Readonly<CheckpointRecord>[];
  readonly interrupts: readonly Readonly<InterruptRecord>[];
  readonly artifacts: readonly RoomArtifactView[];
  readonly messageIds: readonly string[];
  readonly pendingApprovalIds: readonly string[];
  readonly trajectory?: RoomTrajectoryRef;
}

/** 无 runId 的挂起消息单列为房间级分组。 */
export interface RoomRecoveryRunView {
  readonly runId?: string;
  readonly mode: RunRecord['mode'];
  readonly status?: RunRecord['status'];
  readonly reviewReason?: string;
  readonly stopReason?: string;
  readonly lastEventSeq?: number;
  readonly canContinue: readonly RoomRecoveryExecutionView[];
  readonly needsReview: readonly RoomRecoveryExecutionView[];
  readonly messages: readonly RoomRecoveryMessageView[];
}

/** Host 返回由已提交账本与原生只读引用构成的整房视图。 */
export interface RoomReadView extends RoomView, Readonly<RoomRecord> {
  readonly runs: readonly RoomRunDetailView[];
  readonly rootAgentId?: string;
  /** 供成员管理查看的归档或名单外常驻成员，不计入活动名单。 */
  readonly inactiveMembers?: readonly RoomMemberView[];
  /** 达到自由圆桌轮次上限后等待用户决定。 */
  readonly roundtableWaiting?: boolean;
  readonly debate?: NonNullable<RoomRecord['configSnapshot']['debate']> & {
    version: number;
    phase: 'ready' | 'speaking' | 'waiting' | 'blocked' | 'ended';
    reason?: string;
    verdict?: 'pro' | 'con' | 'draw' | 'stop';
    basis?: import('../types/debate').VerdictBasis;
    arguments: { id: string; side: 'pro' | 'con'; parentId?: string; text: string; respondsTo: string[] }[];
    inputs: { id: string; text: string }[];
    /** 当前发言派发时冻结的用户消息，不包含领取回合或内部投递 ID。 */
    activeInputIds?: string[];
  };
  readonly timeline: readonly RoomTimelineEventView[];
  readonly nodes: readonly RoomNodeView[];
  readonly edges: readonly RoomNodeEdgeView[];
  readonly approvals: readonly RoomApprovalView[];
  readonly reports: readonly RoomReportView[];
  readonly recovery: readonly RoomRecoveryRunView[];
  readonly pipelines: readonly Readonly<PipelineRecord>[];
  readonly pendingApprovalCount: number;
  readonly suspendedMessageCount: number;
  readonly pendingRecoveryCount: number;
}
