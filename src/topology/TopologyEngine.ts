import type { TaskStatus } from '../state-machines';
import type { DebateState } from '../types/debate';
import type { DebateConfig } from '../types/rooms';
import { selectRoundtableOrder, type RoundtableOrderInput } from './roundtable-order';
import { DebateStrategy } from './strategies/debate';
import { PipelineStrategy } from './strategies/pipeline';
import { RoundtableStrategy } from './strategies/roundtable';
import { SupervisorStrategy } from './strategies/supervisor';

/** 支持调度的房间模式。 */
export const TOPOLOGY_MODES = ['roundtable', 'supervisor', 'pipeline', 'debate'] as const;
export type TopologyMode = (typeof TOPOLOGY_MODES)[number];

/** 调度层可识别的业务错误码。 */
export type TopologyErrorCode =
  | 'topology/invalid-pipeline'
  | 'topology/invalid-config';

/** 供入口识别的调度业务错误。 */
export class TopologyError extends Error {
  constructor(readonly code: TopologyErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'TopologyError';
  }
}

/** 调度只读取成员档案，不持有任何会话句柄。 */
export interface TopologyAgent {
  readonly agentId: string;
  readonly name: string;
  readonly role: string;
  readonly parentAgentId?: string;
  readonly lifecycle: 'resident' | 'temporary';
  readonly inRoster: boolean;
  readonly status: 'creating' | 'active' | 'archived' | 'orphaned';
}

/** 任务与工序共用的可调度事实，状态沿用十二态枚举。 */
export interface TopologyTask {
  readonly taskId: string;
  readonly title?: string;
  readonly objective?: string;
  readonly parentTaskId?: string;
  readonly assigneeId?: string;
  readonly status: TaskStatus;
  readonly dependsOn: readonly string[];
  readonly writeScope: readonly string[];
  readonly attempt: number;
  readonly taskVersion?: number;
  readonly priority?: 'normal' | 'high' | 'low';
  readonly blockedByApprovalIds?: readonly string[];
  readonly artifactRef?: string;
  readonly acceptance?: readonly string[];
}

/** 节点审批按 Agent 实例绑定，待审批的常驻执行者暂停接新任务。 */
export interface TopologyApproval {
  readonly approvalId: string;
  readonly gateType: 'plan_approval' | 'node_exit';
  readonly subjectId: string;
  readonly status: 'pending' | 'approved' | 'rejected' | 'cancelled' | 'superseded';
  readonly taskId?: string;
  readonly pipelineStepId?: string;
}

/** 交给下游的文件引用，路径以房间工作区为边界。 */
export interface ArtifactReference {
  readonly path: string;
  readonly role?: string;
}

/** 直属下级提交给上级的汇报索引。 */
export interface TopologyReport {
  readonly reportId: string;
  readonly fromAgentId: string;
  readonly toAgentId: string;
  readonly taskId?: string;
  readonly summary: string;
}

/** 只读事件视图：圆桌用它识别点名、回应与举手，其他模式只取定向消息。 */
export interface TopologyEvent {
  readonly eventSeq: number;
  readonly eventType: 'user_input' | 'message' | 'notice' | 'report' | 'node_result' | 'system';
  readonly actor: string;
  readonly target?: string;
  readonly kind?: string;
  readonly contentRef?: string;
  readonly mentions?: readonly string[];
  readonly replyTo?: string;
  readonly handRaise?: boolean;
}

/** 圆桌三栏共识快照：已定案事项、争议焦点、各角色最新立场。 */
export interface ConsensusSnapshot {
  readonly revision: number;
  readonly settled: readonly string[];
  readonly disputes: readonly string[];
  readonly stances: Readonly<Record<string, string>>;
}

/** 房间内的流水线工序定义，只传调度需要的只读字段。 */
export interface TopologyPipelineNode {
  readonly nodeId: string;
  readonly role: string;
  readonly objective?: string;
  readonly inputContract?: Readonly<Record<string, unknown>>;
  readonly outputContract?: Readonly<Record<string, unknown>>;
  readonly completionCriteria?: string;
  readonly reworkTo?: string;
}

/** 工序间的有向依赖。返工目标单独声明，不参与正向调度。 */
export interface TopologyPipelineEdge {
  readonly from: string;
  readonly to: string;
}

/** 房间自己的流水线定义与工序绑定。 */
export interface TopologyPipeline {
  readonly pipelineId: string;
  readonly nodes: readonly TopologyPipelineNode[];
  readonly edges: readonly TopologyPipelineEdge[];
  readonly agentBindings: Readonly<Record<string, string>>;
}

/** 工序执行进度；outputRef 指向本工序 manifest。 */
export interface TopologyStep {
  readonly stepRunId: string;
  readonly nodeId: string;
  readonly status: TaskStatus;
  readonly attempt: number;
  readonly inputRef?: string;
  readonly outputRef?: string;
  readonly outputFiles?: readonly ArtifactReference[];
}

/** 策略初始化配置，从房间快照读取。 */
export interface TopologyConfig {
  readonly debate?: DebateConfig;
  readonly maxRounds?: number;
  readonly pipeline?: TopologyPipeline;
}

/** 一次调度调用可消费的全部只读事实。 */
export interface TopologyContext {
  readonly agents?: readonly TopologyAgent[];
  readonly tasks?: readonly TopologyTask[];
  readonly approvals?: readonly TopologyApproval[];
  readonly events?: readonly TopologyEvent[];
  readonly reports?: readonly TopologyReport[];
  readonly pipeline?: TopologyPipeline;
  readonly steps?: readonly TopologyStep[];
  readonly currentStepId?: string;
  readonly round?: number;
  readonly maxRounds?: number;
  readonly lastSpeakerId?: string;
  readonly spokenThisRound?: readonly string[];
  /** 保留完整轮转名册，只从本次有待投递输入的成员中选择。 */
  readonly availableSpeakerIds?: readonly string[];
  readonly debate?: DebateState;
  readonly userDecision?: 'continue' | 'finish';
}

/** 上下文过滤可额外读取的共识快照。 */
export interface TopologyFacts extends TopologyContext {
  readonly snapshot?: ConsensusSnapshot;
}

/** 下一接收者的选择理由；agentId 为空表示本步等待。 */
export type SpeakerReason =
  | 'mentioned'
  | 'reply'
  | 'hand_raise'
  | 'rotation'
  | 'blocked'
  | 'task'
  | 'step_pending'
  | 'round_limit'
  | 'finished'
  | 'awaiting_approval'
  | 'no_runnable_task'
  | 'no_participants'
  | 'not_started'
  | 'upstream_incomplete';

/** 选人结果。等待时 agentId 为 null，由上层决定提醒或暂停。 */
export interface SpeakerDecision {
  readonly agentId: string | null;
  readonly reason: SpeakerReason;
  readonly side?: 'pro' | 'con';
  readonly inputIds?: readonly string[];
  readonly parentId?: string;
  readonly taskId?: string;
  readonly stepRunId?: string;
  readonly round?: number;
}

/** 投递给单个成员的上下文消息引用，不复制正文。 */
export interface DeliveryMessage {
  readonly eventSeq?: number;
  readonly kind: 'user_input' | 'message' | 'task' | 'report' | 'system_notice';
  readonly contentRef?: string;
  readonly summary?: string;
}

const deliveryKinds = {
  user_input: 'user_input', message: 'message', notice: 'message', report: 'report', system: 'system_notice',
} as const;

/** 将收件人可见的事件转换为正文引用。只有圆桌允许共享讨论事件。 */
export function deliveryMessages(agentId: string, events: readonly TopologyEvent[], shared = false): DeliveryMessage[] {
  return events.flatMap(event => {
    const { eventType, target, eventSeq, contentRef } = event;
    if (eventType === 'node_result' || (!shared && eventType === 'user_input')) return [];
    const publicDiscussion = shared && target === 'broadcast' && (eventType === 'message' || eventType === 'user_input');
    if (!publicDiscussion && target !== agentId) return [];
    return [{ eventSeq, kind: deliveryKinds[eventType], ...(contentRef === undefined ? {} : { contentRef }) }];
  });
}

/** 投递给单个成员的任务或工序目标。 */
export interface DeliveryTask {
  readonly taskVersion?: number;
  readonly subjectId: string;
  readonly title: string;
  readonly objective: string;
  readonly status: TaskStatus;
  readonly attempt: number;
  readonly writeScope: readonly string[];
  readonly acceptance: readonly string[];
}

/** filterContext 的返回值：只给该成员应有的消息、产物和快照。 */
export interface DeliveryPlan {
  readonly messages: readonly DeliveryMessage[];
  readonly artifacts: readonly ArtifactReference[];
  readonly snapshot?: ConsensusSnapshot;
  readonly task?: DeliveryTask;
  /** 单前驱保留原格式，多前驱按拓扑顺序列出所有已完成前驱清单。 */
  readonly manifest?: string;
  readonly manifests?: readonly string[];
  readonly reports?: readonly TopologyReport[];
}

/** 交给策略判断的原生结果消息摘要。 */
export interface TopologyIncomingMessage {
  readonly messageId: string;
  readonly kind: 'node_result' | 'task_report' | 'roundtable_message' | 'notice';
  readonly from: string;
  readonly to?: string;
  readonly taskId?: string;
  readonly stepRunId?: string;
  readonly nodeId?: string;
  readonly status?: 'completed' | 'failed' | 'blocked';
  readonly contentRef?: string;
  readonly artifacts?: readonly ArtifactReference[];
}

/** onMessage 给出的节点状态与下一步建议。 */
export interface MessageOutcome {
  readonly subjectId?: string;
  readonly state?: 'recorded' | 'completed' | 'failed' | 'blocked';
  readonly next: 'dispatch' | 'finish' | 'wait' | 'rotate' | 'none';
  readonly nextSubjectId?: string;
}

/** 结束判断使用的统计事实。 */
export interface TopologyStats {
  readonly round?: number;
  readonly maxRounds?: number;
  readonly debate?: DebateState;
  readonly userDecision?: 'continue' | 'finish';
  readonly tasks?: readonly TopologyTask[];
  readonly steps?: readonly TopologyStep[];
  readonly pipeline?: TopologyPipeline;
  readonly runStatus?: string;
}

/** 一次执行结果，用于 onFinish 汇总。 */
export interface TopologyResult {
  readonly subjectId: string;
  readonly status: 'completed' | 'failed' | 'blocked' | 'skipped';
  readonly summary?: string;
  readonly artifacts?: readonly ArtifactReference[];
  readonly outputRef?: string;
}

/** onFinish 汇总的完成数量、失败数量与产物引用。 */
export interface TopologyResultSummary {
  readonly completed: number;
  readonly failed: number;
  readonly artifacts: readonly ArtifactReference[];
  readonly outputRefs: readonly string[];
  readonly summary: string;
}

/** init 返回的初始调度视图。 */
export interface TopologyInitResult {
  readonly mode: TopologyMode;
  readonly participants?: readonly string[];
  readonly order?: readonly string[];
  readonly maxRounds?: number;
}

/** 各模式共用的纯调度接口，全部方法只读取传入事实。 */
export interface TopologyStrategy {
  readonly mode: TopologyMode;
  init(agents: readonly TopologyAgent[], config: TopologyConfig): TopologyInitResult;
  selectNextSpeaker(context: TopologyContext): SpeakerDecision;
  /** 主管-专员专用：一次返回所有可并行启动的任务编号。 */
  selectRunnableTasks?(context: TopologyContext): readonly string[];
  filterContext(agentId: string, facts: TopologyFacts): DeliveryPlan;
  onMessage(message: TopologyIncomingMessage): MessageOutcome;
  shouldTerminate(stats: TopologyStats): boolean;
  onFinish(results: readonly TopologyResult[]): TopologyResultSummary;
}

/** 按模式创建策略。 */
export function createTopologyStrategy(mode: TopologyMode): TopologyStrategy {
  switch (mode) {
    case 'roundtable':
      return new RoundtableStrategy();
    case 'supervisor':
      return new SupervisorStrategy();
    case 'pipeline':
      return new PipelineStrategy();
    case 'debate':
      return new DebateStrategy();
    default: {
      const unknown: never = mode;
      throw new TopologyError('topology/invalid-config', `未知房间模式：${String(unknown)}`);
    }
  }
}

/** 房间或 run 的调度入口，按模式把同一组生命周期方法交给对应纯策略。 */
export class TopologyEngine {
  private readonly strategy: TopologyStrategy;
  private agents: readonly TopologyAgent[] = [];

  constructor(readonly mode: TopologyMode) {
    this.strategy = createTopologyStrategy(mode);
  }

  /** 初始化成员与房间配置，返回该模式的初始视图。 */
  init(agents: readonly TopologyAgent[], config: TopologyConfig = {}): TopologyInitResult {
    const seen = new Set<string>();
    for (const agent of agents) {
      if (seen.has(agent.agentId)) {
        throw new TopologyError('topology/invalid-config', `成员编号重复：${agent.agentId}`);
      }
      seen.add(agent.agentId);
    }
    this.agents = [...agents];
    return this.strategy.init(agents, config);
  }

  /** 选择下一步该接收工作的成员；等待时返回 agentId=null。 */
  selectNextSpeaker(context: TopologyContext): SpeakerDecision {
    return this.strategy.selectNextSpeaker(this.withAgents(context));
  }

  /** 只对本轮可发言成员排序，不改变经典策略的成员筛选和轮次限制。 */
  selectRoundtableOrder(id: string, input: RoundtableOrderInput): string[] {
    if (this.mode !== 'roundtable') {
      throw new TopologyError('topology/invalid-config', '仅圆桌模式支持发言排序扩展');
    }
    return selectRoundtableOrder(id, input);
  }

  /** 主管-专员可一次取得多个互不冲突的并行任务，其他模式返回空数组。 */
  selectRunnableTasks(context: TopologyContext): readonly string[] {
    return this.strategy.selectRunnableTasks?.(this.withAgents(context)) ?? [];
  }

  /** 按成员过滤上下文，生成只含该成员可见内容的投递计划。 */
  filterContext(agentId: string, facts: TopologyFacts): DeliveryPlan {
    return this.strategy.filterContext(agentId, { ...facts, agents: facts.agents ?? this.agents });
  }

  /** 翻译一条结果消息，计算节点状态与下一步动作。 */
  onMessage(message: TopologyIncomingMessage): MessageOutcome {
    return this.strategy.onMessage(message);
  }

  /** 判断本轮是否应当结束。 */
  shouldTerminate(stats: TopologyStats): boolean {
    return this.strategy.shouldTerminate(stats);
  }

  /** 汇总本轮结果与产物引用。 */
  onFinish(results: readonly TopologyResult[]): TopologyResultSummary {
    return this.strategy.onFinish(results);
  }

  private withAgents(context: TopologyContext): TopologyContext {
    return { ...context, agents: context.agents ?? this.agents };
  }
}
