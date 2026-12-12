import { deliveryMessages, TopologyError } from '../TopologyEngine';
import type {
  ArtifactReference, DeliveryPlan, DeliveryTask, MessageOutcome, SpeakerDecision, TopologyAgent, TopologyConfig,
  TopologyContext, TopologyFacts, TopologyIncomingMessage, TopologyInitResult, TopologyPipeline, TopologyResult,
  TopologyResultSummary, TopologyStats, TopologyStep, TopologyStrategy,
} from '../TopologyEngine';

function invalid(message: string): TopologyError {
  return new TopologyError('topology/invalid-pipeline', message);
}

/**
 * 校验 v1 只允许的单链：一条起点、每个工序至多一入一出、无分叉/汇合/环；
 * `reworkTo` 只能是更早的工序，作为可配置返工回边。
 */
export function validatePipeline(pipeline: TopologyPipeline): readonly string[] {
  if (pipeline.nodes.length === 0) throw invalid('流水线至少需要一个工序');
  const ids = new Set<string>();
  for (const node of pipeline.nodes) {
    if (ids.has(node.nodeId)) throw invalid(`工序编号重复：${node.nodeId}`);
    ids.add(node.nodeId);
    if (!pipeline.agentBindings[node.nodeId]) throw invalid(`工序 ${node.nodeId} 未绑定执行成员`);
  }

  const outgoing = new Map<string, string[]>(pipeline.nodes.map(node => [node.nodeId, []]));
  const incoming = new Map<string, string[]>(pipeline.nodes.map(node => [node.nodeId, []]));
  for (const edge of pipeline.edges) {
    if (!ids.has(edge.from) || !ids.has(edge.to)) throw invalid(`连线引用了不存在的工序：${edge.from}→${edge.to}`);
    if (edge.from === edge.to) throw invalid(`工序不能连向自己：${edge.from}`);
    const out = outgoing.get(edge.from);
    const into = incoming.get(edge.to);
    if (!out || !into) throw invalid(`连线端点不存在：${edge.from}→${edge.to}`);
    if (out.includes(edge.to)) throw invalid(`重复连线：${edge.from}→${edge.to}`);
    out.push(edge.to);
    into.push(edge.from);
  }

  for (const node of pipeline.nodes) {
    const out = outgoing.get(node.nodeId) ?? [];
    const into = incoming.get(node.nodeId) ?? [];
    if (out.length > 1) throw invalid(`v1 不支持分叉：工序 ${node.nodeId} 有多个后继`);
    if (into.length > 1) throw invalid(`v1 不支持汇合：工序 ${node.nodeId} 有多个前驱`);
  }

  const starts = pipeline.nodes.filter(node => (incoming.get(node.nodeId) ?? []).length === 0);
  if (starts.length !== 1) throw invalid('流水线必须且只能有一个起点');
  const order: string[] = [];
  let current: string | undefined = starts[0]?.nodeId;
  while (current !== undefined) {
    if (order.includes(current)) throw invalid(`流水线存在环：${current}`);
    order.push(current);
    current = (outgoing.get(current) ?? [])[0];
  }
  if (order.length !== pipeline.nodes.length) throw invalid('流水线必须是一条完整单链');

  const position = new Map(order.map((nodeId, index) => [nodeId, index]));
  for (const node of pipeline.nodes) {
    if (node.reworkTo === undefined) continue;
    const target = position.get(node.reworkTo);
    if (target === undefined) throw invalid(`返工目标 ${node.reworkTo} 不在流水线中`);
    if (target >= (position.get(node.nodeId) ?? 0)) {
      throw invalid(`返工回边只能指向更早工序：${node.nodeId}→${node.reworkTo}`);
    }
  }
  return order;
}

function latestStep(steps: readonly TopologyStep[], nodeId: string): TopologyStep | undefined {
  let found: TopologyStep | undefined;
  for (const step of steps) {
    if (step.nodeId !== nodeId) continue;
    if (!found || step.attempt > found.attempt) found = step;
  }
  return found;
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

/**
 * 顺序流水线：沿房间定义的单链 A→B→C 推进，上一工序的 manifest 和文件引用
 * 只交给当前工序的执行成员；支持 `reworkTo` 回边，但 v1 禁止分叉、汇合和非法回边。
 */
export class PipelineStrategy implements TopologyStrategy {
  readonly mode = 'pipeline' as const;
  private pipeline: TopologyPipeline | undefined;
  private order: readonly string[] = [];

  init(_agents: readonly TopologyAgent[], config: TopologyConfig): TopologyInitResult {
    if (config.pipeline) {
      this.pipeline = config.pipeline;
      this.order = validatePipeline(config.pipeline);
    }
    return { mode: this.mode, order: this.order };
  }

  selectNextSpeaker(context: TopologyContext): SpeakerDecision {
    const pipeline = context.pipeline ?? this.pipeline;
    if (!pipeline) return { agentId: null, reason: 'not_started' };
    const order = context.pipeline ? validatePipeline(pipeline) : this.order;
    if (context.pipeline) {
      this.pipeline = context.pipeline;
      this.order = order;
    }
    const steps = context.steps ?? [];
    const index = this.currentIndex(order, steps);
    if (index >= order.length) return { agentId: null, reason: 'finished' };
    const nodeId = order[index];
    if (nodeId === undefined) return { agentId: null, reason: 'finished' };

    if (index > 0) {
      const previousId = order[index - 1];
      const previous = previousId === undefined ? undefined : latestStep(steps, previousId);
      if (!previous || (previous.status !== 'completed' && previous.status !== 'skipped')) {
        return { agentId: null, reason: 'upstream_incomplete' };
      }
      if (previous.status === 'completed' && !previous.outputRef) {
        return { agentId: null, reason: 'upstream_incomplete' };
      }
    }

    const agentId = pipeline.agentBindings[nodeId];
    const active = agentId !== undefined && (context.agents ?? []).some(agent =>
      agent.agentId === agentId && agent.lifecycle === 'resident' && agent.inRoster && agent.status === 'active');
    if (!agentId || !active) return { agentId: null, reason: 'no_runnable_task' };
    const step = latestStep(steps, nodeId);
    return { agentId, reason: 'task', ...(step === undefined ? {} : { stepRunId: step.stepRunId }) };
  }

  filterContext(agentId: string, facts: TopologyFacts): DeliveryPlan {
    const messages = deliveryMessages(agentId, facts.events ?? []);
    const pipeline = facts.pipeline ?? this.pipeline;
    if (!pipeline) return { messages, artifacts: [] };
    const order = facts.pipeline ? validatePipeline(pipeline) : this.order;
    if (facts.pipeline) {
      this.pipeline = facts.pipeline;
      this.order = order;
    }
    const steps = facts.steps ?? [];
    const index = this.currentIndex(order, steps, facts.currentStepId);
    const nodeId = order[index];
    if (nodeId === undefined || pipeline.agentBindings[nodeId] !== agentId) {
      return { messages, artifacts: [] };
    }

    const node = pipeline.nodes.find(item => item.nodeId === nodeId);
    const step = latestStep(steps, nodeId);
    const previousId = index > 0 ? order[index - 1] : undefined;
    const upstream = previousId === undefined ? undefined : latestStep(steps, previousId);
    const previous = upstream?.status === 'completed' ? upstream : undefined;
    const artifacts = previous?.outputFiles ?? [];
    const task: DeliveryTask = {
      subjectId: step?.stepRunId ?? nodeId,
      title: nodeId,
      objective: node?.objective ?? `完成工序 ${nodeId}`,
      taskVersion: 1,
      status: step?.status ?? 'pending',
      attempt: step?.attempt ?? 1,
      writeScope: [],
      acceptance: node?.completionCriteria === undefined ? [] : [node.completionCriteria],
    };
    return {
      messages,
      artifacts,
      task,
      ...(previous?.outputRef === undefined ? {} : { manifest: previous.outputRef }),
    };
  }

  onMessage(message: TopologyIncomingMessage): MessageOutcome {
    if (message.status === 'completed' && message.nodeId !== undefined) {
      const index = this.order.indexOf(message.nodeId);
      const nextId = index < 0 ? undefined : this.order[index + 1];
      return {
        subjectId: message.stepRunId ?? message.nodeId,
        state: 'completed',
        next: nextId === undefined ? 'finish' : 'dispatch',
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
    const order = validatePipeline(pipeline);
    const lastId = order[order.length - 1];
    if (lastId === undefined) return false;
    const last = latestStep(stats.steps ?? [], lastId);
    return last?.status === 'completed' || last?.status === 'skipped';
  }

  onFinish(results: readonly TopologyResult[]): TopologyResultSummary {
    return summarize(results);
  }

  /** 返回首个尚未完成工序的位置；后面的工序不会越过前序提前执行。 */
  private currentIndex(order: readonly string[], steps: readonly TopologyStep[], currentStepId?: string): number {
    if (currentStepId !== undefined) {
      const current = steps.find(step => step.stepRunId === currentStepId);
      const index = current === undefined ? -1 : order.indexOf(current.nodeId);
      if (index >= 0) return index;
    }
    for (let index = 0; index < order.length; index += 1) {
      const nodeId = order[index];
      if (nodeId === undefined) continue;
      const step = latestStep(steps, nodeId);
      if (step === undefined) return index;
      if (step.status === 'completed' || step.status === 'skipped') continue;
      return index;
    }
    return order.length;
  }
}
