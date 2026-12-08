/** 房间界面的只读 JSON 数据契约。 */
export type {
  AgentActivity, RoomEventView, RoomMemberView, RoomTaskView, RoomPipelineStepView, RoomRunView, RoomView,
} from './room-views';

/** 房间详情、执行对象、审批、汇报和恢复证据的只读契约。 */
export type { RoomTrajectoryRef, RoomTimelineEventView, RoomExecutionRef, RoomArtifactView, RoomExecutionView,
  RoomTaskDetailView, RoomTaskTreeView, RoomPipelineStepDetailView, RoomRunDetailView, RoomNodeView, RoomNodeEdgeView,
  RoomPlanView, RoomApprovalView, RoomApprovalFilter, RoomReportView, RoomReportDetailView, RoomRecoveryMessageView,
  RoomRecoveryExecutionView, RoomRecoveryRunView, RoomReadView } from './room-views';

/** Host 路径及可序列化的查询、动作、错误与变更轮询。 */
export { ROOM_HOST_PATH } from './room-actions';
export type { MemberCreateSettings, MemberConfigSettings, RoomAction, RoomChangeCursor, RoomChangePoll, RoomCreateSettings,
  RoomHostRequest, RoomHostResult, RoomQuery, RoomQueryValue, RoomRecoveryCommand, RoomTemplateKind, RoomTemplateSelection,
  ReportingStyle } from './room-actions';
