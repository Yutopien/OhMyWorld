import type { AgentRecord, PipelineStepRecord, RoomRecord, RunRecord, TaskRecord } from '../types';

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

/** 成员活动由读模型依运行事实派生。 */
export type AgentActivity = 'idle' | 'running' | 'waiting_input';

/** 供常驻成员树或临时执行历史展示的成员摘要。 */
export type RoomMemberView = Readonly<Pick<AgentRecord,
  'agentId' | 'sessionId' | 'parentAgentId' | 'name' | 'role' | 'lifecycle' | 'inRoster' |
  'status' | 'currentTaskId' | 'provider' | 'model' | 'exitGate' | 'tokenUsage'
>> & {
  readonly activity?: AgentActivity;
  readonly lastActivityAt?: number;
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
