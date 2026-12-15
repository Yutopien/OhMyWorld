/** 纯调度入口：按房间模式选择策略，输出下一步选人与成员上下文。 */
export { TopologyEngine, TopologyError, TOPOLOGY_MODES, createTopologyStrategy } from './TopologyEngine';
export type {
  ArtifactReference, ConsensusSnapshot, DeliveryMessage, DeliveryPlan, DeliveryTask, MessageOutcome, SpeakerDecision,
  SpeakerReason, TopologyAgent, TopologyApproval, TopologyConfig, TopologyContext, TopologyErrorCode, TopologyEvent,
  TopologyFacts, TopologyIncomingMessage, TopologyInitResult, TopologyMode, TopologyPipeline, TopologyPipelineEdge,
  TopologyPipelineNode, TopologyReport, TopologyResult, TopologyResultSummary, TopologyStats, TopologyStep,
  TopologyStrategy, TopologyTask,
} from './TopologyEngine';

export { hasTopology, registerTopology } from './roundtable-order';
export type { RoundtableOrderInput, TopologyProvider } from './roundtable-order';

/** 正反双方轮流回应用户，轮次耗尽后等待裁决。 */
export { DebateStrategy } from './strategies/debate';
/** 自由圆桌的点名、轮转、举手与轮次上限规则。 */
export { RoundtableStrategy, DEFAULT_ROUND_LIMIT } from './strategies/roundtable';
/** 主管-专员按负责人、依赖、审批与写范围选择可并行任务。 */
export { SupervisorStrategy } from './strategies/supervisor';
/** 流水线 DAG 校验、工序交接与返工回边。 */
export { PipelineStrategy, pipelineCandidates, validatePipeline } from './strategies/pipeline';

import type { PipelineRecord } from '../types';
import type { TopologyPipeline } from './TopologyEngine';

/** 将房间账本中的流水线定义转换为调度与投递共用的只读事实。 */
export function toTopologyPipeline(pipeline: PipelineRecord): TopologyPipeline {
  return {
    pipelineId: pipeline.pipelineId,
    nodes: pipeline.nodes.map(node => ({
      nodeId: node.nodeId, role: node.role,
      ...(typeof node.outputContract.objective === 'string' ? { objective: node.outputContract.objective } : {}),
      inputContract: node.inputContract,
      outputContract: node.outputContract,
      completionCriteria: node.completionCriteria,
      ...(node.reworkTo === undefined ? {} : { reworkTo: node.reworkTo }),
    })),
    edges: pipeline.edges.map(edge => ({ from: edge.from, to: edge.to })),
    agentBindings: { ...pipeline.agentBindings },
  };
}
