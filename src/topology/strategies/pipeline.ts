import { deliveryMessages, TopologyError } from '../TopologyEngine';
import type {
  ArtifactReference, DeliveryPlan, DeliveryTask, MessageOutcome, SpeakerDecision, TopologyAgent, TopologyConfig,
  TopologyContext, TopologyFacts, TopologyIncomingMessage, TopologyInitResult, TopologyPipeline, TopologyResult,
  TopologyResultSummary, TopologyStats, TopologyStep, TopologyStrategy,
} from '../TopologyEngine';

function invalid(message: string): TopologyError {
  return new TopologyError('topology/invalid-pipeline', message);
}

/** 仅正向边参与拓扑排序。同一层按声明顺序排列，连线数组的顺序不影响调度。 */
function graphOf(pipeline: TopologyPipeline) {
  if (!pipeline.nodes.length) throw invalid('流水线至少需要一个工序');
  const rank = new Map<string, number>();
  const incoming = new Map<string, string[]>();
  const outgoing = new Map<string, Set<string>>();
  for (const { nodeId } of pipeline.nodes) {
    if (!nodeId.trim() || rank.has(nodeId)) throw invalid(`工序编号为空或重复：${nodeId}`);
    if (!Object.hasOwn(pipeline.agentBindings, nodeId) || !pipeline.agentBindings[nodeId]?.trim()) {
      throw invalid(`工序 ${nodeId} 未绑定执行成员`);
    }
    rank.set(nodeId, rank.size);
    incoming.set(nodeId, []);
    outgoing.set(nodeId, new Set());
  }
  if (Object.keys(pipeline.agentBindings).some(id => !rank.has(id))) throw invalid('绑定引用了不存在的工序');
  for (const { from, to } of pipeline.edges) {
    const children = outgoing.get(from);
    const parents = incoming.get(to);
    if (!children || !parents) throw invalid(`连线引用了不存在的工序：${from}→${to}`);
    if (from === to) throw invalid(`工序不能连向自己：${from}`);
    if (children.has(to)) throw invalid(`重复连线：${from}→${to}`);
    children.add(to);
    parents.push(from);
  }

  const connected = new Set([pipeline.nodes[0]!.nodeId]);
  for (const id of connected) {
    for (const parent of incoming.get(id)!) connected.add(parent);
    for (const child of outgoing.get(id)!) connected.add(child);
  }
  if (connected.size !== rank.size) throw invalid('流水线所有工序必须弱连通');

  const degree = new Map([...incoming].map(([id, parents]) => [id, parents.length]));
  let layer = [...rank.keys()].filter(id => degree.get(id) === 0);
  const order: string[] = [];
  while (layer.length) {
    const next: string[] = [];
    for (const id of layer) {
      order.push(id);
      for (const child of outgoing.get(id)!) {
        const remaining = degree.get(child)! - 1;
        degree.set(child, remaining);
        if (!remaining) next.push(child);
      }
    }
    layer = next.sort((a, b) => rank.get(a)! - rank.get(b)!);
  }
  if (order.length !== rank.size) throw invalid('流水线存在环');
  const position = new Map(order.map((id, index) => [id, index]));
  for (const { nodeId, reworkTo } of pipeline.nodes) {
    const parents = incoming.get(nodeId)!;
    parents.sort((a, b) => position.get(a)! - position.get(b)!);
    if (reworkTo === undefined) continue;
    const ancestors = new Set(parents);
    for (const id of ancestors) {
      if (id === reworkTo) break;
      for (const parent of incoming.get(id)!) ancestors.add(parent);
    }
    if (!ancestors.has(reworkTo)) throw invalid(`返工目标必须是祖先工序：${nodeId}→${reworkTo}`);
  }
  const linear = order.every(id => incoming.get(id)!.length <= 1 && outgoing.get(id)!.size <= 1);
  return { order, incoming, outgoing, linear };
}

export function validatePipeline(pipeline: TopologyPipeline): readonly string[] {
  return graphOf(pipeline).order;
}

function progress(pipeline: TopologyPipeline, steps: readonly TopologyStep[]) {
  const { order, incoming, linear } = graphOf(pipeline);
  const latest = new Map<string, TopologyStep>();
  for (const step of steps) {
    const known = latest.get(step.nodeId);
    if (!known || step.attempt > known.attempt) latest.set(step.nodeId, step);
  }
  const terminal = (id: string) => {
    const status = latest.get(id)?.status;
    return status === 'completed' || status === 'skipped';
  };
  const released = (id: string) => incoming.get(id)!.every(parent => {
    const step = latest.get(parent);
    return step?.status === 'skipped' || (step?.status === 'completed' && !!step.outputRef?.trim());
  });
  const candidate = (id: string, allowMissing = false) => {
    const status = latest.get(id)?.status;
    return (status === undefined ? allowMissing && linear : status === 'pending' || status === 'ready' || status === 'assigned') && released(id);
  };
  return { order, incoming, latest, terminal, released, candidate };
}

/** 只检查工序和直接依赖。成员占用、审批和在途投递由协调器处理。 */
export function pipelineCandidates(pipeline: TopologyPipeline, steps: readonly TopologyStep[]): readonly string[] {
  const state = progress(pipeline, steps);
  return state.order.filter(id => state.candidate(id));
}

function summarize(results: readonly TopologyResult[]): TopologyResultSummary {
  const artifacts: ArtifactReference[] = [];
  const outputRefs: string[] = [];
  let completed = 0;
  let failed = 0;
  for (const result of results) {
    if (result.status === 'completed') completed += 1;
    if (result.status === 'failed' || result.status === 'blocked') failed += 1;
    for (const artifact of result.artifacts ?? []) artifacts.push(artifact);
    if (result.outputRef) outputRefs.push(result.outputRef);
  }
  return { completed, failed, artifacts, outputRefs, summary: `共 ${results.length} 项结果，完成 ${completed} 项，失败 ${failed} 项。` };
}

/** 依赖已放行的分支可独立推进，交接上下文只来自直接前驱。 */
export class PipelineStrategy implements TopologyStrategy {
  readonly mode = 'pipeline' as const;
  private pipeline: TopologyPipeline | undefined;

  init(_agents: readonly TopologyAgent[], config: TopologyConfig): TopologyInitResult {
    const order = config.pipeline ? validatePipeline(config.pipeline) : [];
    this.pipeline = config.pipeline;
    return { mode: this.mode, order };
  }

  selectNextSpeaker(context: TopologyContext): SpeakerDecision {
    const pipeline = context.pipeline ?? this.pipeline;
    if (!pipeline) return { agentId: null, reason: 'not_started' };
    const state = progress(pipeline, context.steps ?? []);
    this.pipeline = pipeline;
    if (state.order.every(state.terminal)) return { agentId: null, reason: 'finished' };
    const busy = new Set<string>();
    for (const [id, step] of state.latest) {
      if (step.status === 'running' && state.incoming.has(id)) busy.add(pipeline.agentBindings[id]!);
    }
    // 旧单链调用方可只传已执行的前缀，此时下一工序尚未创建执行记录。
    const candidates = state.order.filter(id => state.candidate(id, true));
    for (const id of candidates) {
      const agentId = pipeline.agentBindings[id]!;
      if (busy.has(agentId) || (context.availableSpeakerIds && !context.availableSpeakerIds.includes(agentId))) continue;
      if (!context.agents?.some(agent => agent.agentId === agentId && agent.lifecycle === 'resident' &&
          agent.inRoster && agent.status === 'active')) continue;
      const step = state.latest.get(id);
      return { agentId, reason: 'task', ...(step ? { stepRunId: step.stepRunId } : {}) };
    }
    return { agentId: null, reason: candidates.length ? 'no_runnable_task' : 'upstream_incomplete' };
  }

  filterContext(agentId: string, facts: TopologyFacts): DeliveryPlan {
    const messages = deliveryMessages(agentId, facts.events ?? []);
    const empty = { messages, artifacts: [] };
    const pipeline = facts.pipeline ?? this.pipeline;
    if (!pipeline) return empty;
    const state = progress(pipeline, facts.steps ?? []);
    this.pipeline = pipeline;
    const { currentStepId } = facts;
    const own = (id: string) => pipeline.agentBindings[id] === agentId;
    const nodeId = currentStepId === undefined
      ? state.order.find(id => own(id) && state.latest.get(id)?.status === 'running') ??
        state.order.find(id => own(id) && state.candidate(id, true))
      : state.order.find(id => state.latest.get(id)?.stepRunId === currentStepId) ?? currentStepId;
    if (!nodeId || !state.incoming.has(nodeId) || !own(nodeId)) return empty;
    const node = pipeline.nodes.find(item => item.nodeId === nodeId)!;
    const step = state.latest.get(nodeId);
    const parents = state.incoming.get(nodeId)!;
    const released = state.released(nodeId);
    if (!released && step?.status !== 'running') return empty;
    const upstream = released ? parents.flatMap(parent => {
      const source = state.latest.get(parent)!;
      return source.status === 'completed' ? [source] : [];
    }) : [];
    const artifacts = upstream.flatMap(source => source.outputFiles ?? []);
    const manifests = upstream.map(source => source.outputRef!);
    const task: DeliveryTask = {
      subjectId: step?.stepRunId ?? nodeId,
      title: nodeId,
      objective: node.objective ?? `完成工序 ${nodeId}`,
      taskVersion: 1,
      status: step?.status ?? 'pending',
      attempt: step?.attempt ?? 1,
      writeScope: [],
      acceptance: node.completionCriteria === undefined ? [] : [node.completionCriteria],
    };
    return {
      messages,
      artifacts,
      task,
      ...(parents.length > 1 && released ? { manifests } : manifests[0] ? { manifest: manifests[0] } : {}),
    };
  }

  onMessage(message: TopologyIncomingMessage): MessageOutcome {
    if (message.status === 'completed' && message.nodeId !== undefined) {
      // 单条消息无法证明并行分支均已结束。DAG 交由协调器按最新执行记录重算。
      const graph = this.pipeline && graphOf(this.pipeline);
      const linear = graph?.linear;
      const children = graph?.outgoing.get(message.nodeId);
      const nextId = linear ? children?.values().next().value : undefined;
      return {
        subjectId: message.stepRunId ?? message.nodeId,
        state: 'completed',
        next: !children ? 'wait' : linear && children.size === 0 ? 'finish' : 'dispatch',
        ...(nextId === undefined ? {} : { nextSubjectId: nextId }),
      };
    }
    if (message.status === 'failed' || message.status === 'blocked') {
      const subjectId = message.stepRunId ?? message.taskId;
      return { ...(subjectId === undefined ? {} : { subjectId }), state: message.status, next: 'wait' };
    }
    return { next: 'none' };
  }

  shouldTerminate(stats: TopologyStats): boolean {
    if (stats.runStatus === 'cancelled') return true;
    const pipeline = stats.pipeline ?? this.pipeline;
    if (!pipeline) return false;
    const state = progress(pipeline, stats.steps ?? []);
    return state.order.every(state.terminal);
  }

  onFinish(results: readonly TopologyResult[]): TopologyResultSummary {
    return summarize(results);
  }
}
