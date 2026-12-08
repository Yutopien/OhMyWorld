import { TopologyError } from '../TopologyEngine';
import type {
  ArtifactReference, DeliveryPlan, MessageOutcome, SpeakerDecision, TopologyAgent, TopologyConfig, TopologyContext,
  TopologyFacts, TopologyIncomingMessage, TopologyInitResult, TopologyResult, TopologyResultSummary, TopologyStats,
  TopologyStrategy,
} from '../TopologyEngine';

/** 圆桌轮次上限默认 10，可在房间快照中配置。 */
export const DEFAULT_ROUND_LIMIT = 10;

function participants(agents: readonly TopologyAgent[]): readonly TopologyAgent[] {
  return agents.filter(agent => agent.lifecycle === 'resident' && agent.inRoster && agent.status === 'active');
}

/** 汇总完成、失败和产物引用，供三种策略共用同一输出形状。 */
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
 * 自由圆桌：点名或被回应者优先，无人点名时按加入顺序轮转；
 * 主持人可酌情让举手者先发言，临时成员不参会，达到轮次上限等待用户决定。
 */
export class RoundtableStrategy implements TopologyStrategy {
  readonly mode = 'roundtable' as const;
  private maxRounds = DEFAULT_ROUND_LIMIT;

  init(agents: readonly TopologyAgent[], config: TopologyConfig): TopologyInitResult {
    const maxRounds = config.maxRounds ?? DEFAULT_ROUND_LIMIT;
    if (!Number.isSafeInteger(maxRounds) || maxRounds < 1) {
      throw new TopologyError('topology/invalid-config', '圆桌轮次上限必须是正整数');
    }
    this.maxRounds = maxRounds;
    return { mode: this.mode, participants: participants(agents).map(agent => agent.agentId), maxRounds };
  }

  selectNextSpeaker(context: TopologyContext): SpeakerDecision {
    const members = participants(context.agents ?? []);
    if (members.length === 0) return { agentId: null, reason: 'no_participants' };
    const round = context.round ?? 1;
    const maxRounds = context.maxRounds ?? this.maxRounds;
    if (round > maxRounds && context.userDecision !== 'continue') {
      return { agentId: null, reason: context.userDecision === 'finish' ? 'finished' : 'round_limit', round };
    }

    const byId = new Map(members.map(agent => [agent.agentId, agent]));
    const events = context.events ?? [];
    // 只有最近一条带点名或回应的事实决定本轮首位，避免旧点名反复抢占。
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index];
      if (!event || (event.eventType !== 'user_input' && event.eventType !== 'message')) continue;
      for (const mention of event.mentions ?? []) {
        const target = byId.get(mention);
        if (target) return { agentId: target.agentId, reason: 'mentioned', round };
      }
      if (event.replyTo) {
        const target = byId.get(event.replyTo);
        if (target) return { agentId: target.agentId, reason: 'reply', round };
      }
      break;
    }

    // 举手只是主持人的酌情优先信号：没发过言的举手者按加入顺序排在普通轮转之前。
    const spoken = new Set(context.spokenThisRound ?? []);
    const raised = new Set(events
      .filter(event => event.eventType === 'notice' && event.target === 'host' && event.handRaise === true && byId.has(event.actor))
      .map(event => event.actor));
    const raisedMember = members.find(agent => raised.has(agent.agentId) && !spoken.has(agent.agentId));
    if (raisedMember) return { agentId: raisedMember.agentId, reason: 'hand_raise', round };

    // 从上一发言者的下一位开始，跳过本轮已发言者和临时成员。
    const lastIndex = context.lastSpeakerId === undefined
      ? -1
      : members.findIndex(agent => agent.agentId === context.lastSpeakerId);
    for (let offset = 1; offset <= members.length; offset += 1) {
      const candidate = members[(lastIndex + offset) % members.length];
      if (candidate && !spoken.has(candidate.agentId)) {
        return { agentId: candidate.agentId, reason: 'rotation', round };
      }
    }
    const first = members[0];
    return first ? { agentId: first.agentId, reason: 'rotation', round } : { agentId: null, reason: 'no_participants' };
  }

  filterContext(agentId: string, facts: TopologyFacts): DeliveryPlan {
    // 圆桌的讨论历史是逻辑共享的：每人拿到同一份三栏快照和本轮新增发言，但各自独立投递。
    const messages = (facts.events ?? [])
      .filter(event => event.eventType === 'message' || event.eventType === 'user_input')
      .map(event => ({
        eventSeq: event.eventSeq,
        kind: event.eventType === 'user_input' ? 'user_input' as const : 'message' as const,
        ...(event.contentRef === undefined ? {} : { contentRef: event.contentRef }),
      }));
    return {
      messages,
      artifacts: [],
      ...(facts.snapshot === undefined ? {} : { snapshot: facts.snapshot }),
    };
  }

  onMessage(_message: TopologyIncomingMessage): MessageOutcome {
    return { state: 'recorded', next: 'rotate' };
  }

  shouldTerminate(stats: TopologyStats): boolean {
    // 到达轮次上限本身不结束，只有用户明确选择结束才终止。
    return stats.userDecision === 'finish';
  }

  onFinish(results: readonly TopologyResult[]): TopologyResultSummary {
    return summarize(results);
  }
}
