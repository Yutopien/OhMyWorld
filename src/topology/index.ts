/** 纯调度入口：按房间模式选择策略，输出下一步选人与成员上下文。 */
export { TopologyEngine, TopologyError, TOPOLOGY_MODES, createTopologyStrategy } from './TopologyEngine';
export type {
  ArtifactReference, ConsensusSnapshot, DeliveryMessage, DeliveryPlan, DeliveryTask, MessageOutcome, SpeakerDecision,
  SpeakerReason, TopologyAgent, TopologyApproval, TopologyConfig, TopologyContext, TopologyErrorCode, TopologyEvent,
  TopologyFacts, TopologyIncomingMessage, TopologyInitResult, TopologyMode, TopologyPipeline, TopologyPipelineEdge,
  TopologyPipelineNode, TopologyReport, TopologyResult, TopologyResultSummary, TopologyStats, TopologyStep,
  TopologyStrategy, TopologyTask,
} from './TopologyEngine';

/** 自由圆桌的点名、轮转、举手与轮次上限规则。 */
export { RoundtableStrategy, DEFAULT_ROUND_LIMIT } from './strategies/roundtable';
/** 主管-专员按负责人、依赖、审批与写范围选择可并行任务。 */
export { SupervisorStrategy } from './strategies/supervisor';
/** 顺序流水线单链校验、工序交接与返工回边。 */
export { PipelineStrategy, validatePipeline } from './strategies/pipeline';
