/** 房间界面的只读 JSON 数据契约。 */
export type {
  AgentActivity, RoomEventView, RoomMemberView, RoomTaskView, RoomPipelineStepView, RoomRunView, RoomView,
} from './room-views';

/** 房间详情、执行对象、审批、汇报和恢复证据的只读契约。 */
export type { RoomTrajectoryRef, RoomTimelineEventView, RoomExecutionRef, RoomArtifactView, RoomExecutionView,
  RoomTaskDetailView, RoomTaskTreeView, RoomPipelineStepDetailView, RoomRunDetailView, RoomNodeView, RoomNodeEdgeView,
  RoomPlanView, RoomApprovalView, RoomApprovalFilter, RoomReportView, RoomReportDetailView, RoomRecoveryMessageView,
  RoomRecoveryExecutionView, RoomRecoveryRunView } from './room-views';
/** 整房只读快照，包含活动名单及供成员管理查看的名单外常驻成员。 */
export type { RoomReadView } from './room-views';
export type { RoomDashboardEntry } from './room-dashboard';
export { roomPhase } from './room-dashboard';

/** Host 路径及可序列化的查询、动作、错误与变更轮询。 */
export { ROOM_HOST_PATH } from './room-actions';
/** 用户动作契约，含房间摘要模型设置与清除。 */
export type { RoomAction } from './room-actions';
export type { MemberCreateSettings, MemberConfigSettings, RoomChangeCursor, RoomChangePoll, RoomCreateSettings,
  RoomHostRequest, RoomHostResult, RoomMemory, RecalledMessage, RoomQuery, RoomQueryValue, RoomRecoveryCommand, RoomTemplateKind, RoomTemplateSelection,
  ReportingStyle } from './room-actions';
/** 技能目录的名称、描述、模型调用资格与安装状态。 */
export type { RoomSkillOption } from './room-actions';
/** 建房和更新房间时的高级配置契约。 */
export type { RoomAdvancedSettings, RoomAdvancedSettingsPatch } from './room-actions';
