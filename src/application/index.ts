/** 运行协调、用户广播、圆桌共识与房间应用操作。 */
export { RunCoordinator, REPLY_REMINDER_MS } from './RunCoordinator';
export type {
  CoordinatorNotice, CoordinatorNoticeKind, DispatchReceipt, InboxClaimedInput, NodeFailureSignal, ReconcileSummary, RootPendingReason,
  RunCoordinatorOptions,
  SessionTurnOutcome, StartPipelineInput, StartPipelineReceipt, TemporaryAgentPort, TurnEndInput,
} from './RunCoordinator';

/** 四种模式的只读摘要与授权单条召回。 */
export { RoomRecall } from './room-recall';

/** 圆桌用户广播只进原生 Session，不写业务 mailbox。 */
export { UserInputFanout, UserInputFanoutError, supportsUserBroadcast } from './UserInputFanout';
export type { RootUserInput, UserBroadcastMessage, UserInputFanoutOptions } from './UserInputFanout';

/** 圆桌三栏共识快照的生成、失败沿用与下一轮重试。 */
export { RoundtableConsensus, parseConsensusText } from './roundtable-consensus';
export type { ConsensusGenerator, ConsensusNotice, RoundtableConsensusOptions } from './roundtable-consensus';
/** 根据原生收轮和活跃名册刷新圆桌共识，为成员提供公共 L3 上下文。 */
export { RoundtableDiscussion } from './roundtable-discussion';
export type { RoundtableDiscussionOptions, RoundtableUtterance } from './roundtable-discussion';
/** 供建房入口核验本机已注册的圆桌策略。 */
export { hasTopology } from '../topology';
/** 按原生回合和已提交消息协调圆桌发言，达到轮次上限时等待用户决定。 */
export { RoundtableScheduling } from './roundtable-scheduling';
export type { RoundtableSchedulingOptions } from './roundtable-scheduling';

/** 网页和模型工具共用的房间操作入口。 */
export { RoomOperationError, RoomOperations } from './room-operations';
/** 生命周期及预算操作的应用层授权与装配接口。 */
export type { RoomBudgetAuthorization, RoomLifecycleAuthorization, RoomLifecycleOptions, RoomLifecycleRuntime, RoomOperationsOptions } from './room-operations';
/** 原生模型回合身份、业务消息和共享工具服务装配。 */
export type { RoomModelCall, RoomModelMessage, RoomModelServices } from './room-operations';
/** Host 用户动作及复用已有业务服务的装配约定。 */
export type { RoomBusinessAction, RoomUserServices } from './room-operations';

/** 按房间模式生成收件人的投递计划，并构建原生 Inbox 上下文。 */
export { DeliveryContext } from './delivery-context';
export type { DeliveryContextOptions } from './delivery-context';
