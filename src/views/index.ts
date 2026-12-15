/** 从已授权业务记录生成按模式区分的摘要来源。 */
export { memorySources, type MemorySource } from './memory-sources';

/** 只读聚合房间时间线，不复制 DSH 会话原文。 */
export { RoomEventLogView, nextRoomEventSeq } from './RoomEventLogView';
export type { NativeSessionEvent, RoomEventLogViewOptions, RoomTimelineEvent, SessionEventReader } from './RoomEventLogView';

/** 从已提交记录构建房间（含名单外成员）、审批、汇报和待恢复视图。 */
export { RoomReadModels } from './room-read-models';
export type { RoomReadModelsOptions, RoomActivityReader, RoomActivitySample } from './room-read-models';
