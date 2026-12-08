/** 房间消息入队、原生回执、有序投递和汇报已读操作。 */
export { RoomMessageBus, RoomMessageError, messageLanding } from './RoomMessageBus';
export type {
  BusinessReceipt, InboxReceipt, ReportDetail, RoomDeliverySignal, RoomMessageBusOptions, RoomPublishReceipt, RoomPublishRequest,
} from './RoomMessageBus';

/** 使用 DSH followup 投递，并匹配原生收件证据。 */
export { PeerTransport } from './PeerTransport';
export type { RoomMessageSource } from './message-source';

/** 收轮和挂起证据供恢复层使用，实际放行仍由消息总线处理。 */
export type { SenderTurnOutcome, SenderTurnReader } from './TurnBarrierOutbox';
export {
  approvedSenderTurnRelease, hasApprovedSenderTurnRelease, isPureNotice, startupSenderTurnCompleted,
  startupSenderTurnOpen, suspendSenderMessage,
} from './TurnBarrierOutbox';
export { eligibleTarget, recordDeliveryReview } from './target-resolution';
