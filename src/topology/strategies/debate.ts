import type { DebateState } from '../../types/debate';
import { debate as validDebate, type DebateConfig } from '../../types/rooms';
import { TopologyError } from '../TopologyEngine';
import type {
  DeliveryPlan, MessageOutcome, SpeakerDecision, TopologyAgent, TopologyConfig, TopologyContext,
  TopologyFacts, TopologyIncomingMessage, TopologyInitResult, TopologyResult, TopologyResultSummary,
  TopologyStats, TopologyStrategy,
} from '../TopologyEngine';
import { summarize } from './roundtable';

function available(agents: readonly TopologyAgent[], id: string): boolean {
  return agents.some(agent => agent.agentId === id && agent.lifecycle === 'resident' &&
    agent.inRoster && agent.status === 'active');
}

function nextSide(state: DebateState) {
  return state.arguments.length % 2 === 0 ? 'pro' : 'con';
}

function pendingInputs(state: DebateState, side: 'pro' | 'con'): string[] {
  // 发言中途新增的插话留给该方下一次回应，重建上下文时也沿用派发时的清单。
  if (state.active && side === nextSide(state)) return [...state.active.inputIds];
  const pending = new Set(state.inputs.map(input => input.id));
  for (const argument of state.arguments) {
    if (argument.side === side) for (const id of argument.respondsTo) pending.delete(id);
  }
  return [...pending];
}

/** 只依据本次运行已发表的论点轮转，主持人不参与发言或裁决。 */
export class DebateStrategy implements TopologyStrategy {
  readonly mode = 'debate' as const;
  private config?: DebateConfig;

  init(agents: readonly TopologyAgent[], { debate }: TopologyConfig): TopologyInitResult {
    if (!validDebate(debate) || !available(agents, debate.pro) || !available(agents, debate.con)) {
      throw new TopologyError('topology/invalid-config', '辩论需要辩题、有效轮次上限和两名不同的在册活跃常驻成员');
    }
    this.config = { ...debate };
    return { mode: this.mode, participants: [debate.pro, debate.con], maxRounds: debate.maxRounds };
  }

  selectNextSpeaker(context: TopologyContext): SpeakerDecision {
    const { debate, agents } = context;
    const config = this.config;
    if (this.shouldTerminate(context)) return { agentId: null, reason: 'finished' };
    if (debate?.phase === 'blocked') return { agentId: null, reason: 'blocked' };
    if (!config || !debate?.inputs.length) return { agentId: null, reason: 'not_started' };
    const completed = Math.floor(debate.arguments.length / 2);
    if (debate.phase === 'waiting' || completed >= config.maxRounds) {
      return { agentId: null, reason: 'round_limit', round: completed };
    }
    const side = nextSide(debate);
    const agentId = config[side];
    if (agents && !available(agents, agentId)) return { agentId: null, reason: 'no_participants' };
    const parentId = debate.arguments.at(-1)?.id;
    return {
      agentId, side, reason: 'rotation', round: completed + 1, inputIds: pendingInputs(debate, side),
      ...(parentId === undefined ? {} : { parentId }),
    };
  }

  filterContext(agentId: string, { debate }: TopologyFacts): DeliveryPlan {
    const config = this.config;
    if (!debate || !config || (agentId !== config.pro && agentId !== config.con)) return { messages: [], artifacts: [] };
    const side = agentId === config.pro ? 'pro' : 'con';
    return {
      messages: [
        ...debate.arguments.filter(argument => argument.side !== side)
          .map(argument => ({ kind: 'message' as const, contentRef: argument.id })),
        ...pendingInputs(debate, side).map(contentRef => ({ kind: 'user_input' as const, contentRef })),
      ],
      artifacts: [],
    };
  }

  onMessage(message: TopologyIncomingMessage): MessageOutcome {
    if (message.kind !== 'notice' || message.to !== 'broadcast' ||
      (message.from !== this.config?.pro && message.from !== this.config?.con)) return { next: 'none' };
    return { state: 'recorded', next: 'rotate' };
  }

  shouldTerminate(stats: TopologyStats): boolean {
    return stats.userDecision === 'finish' || stats.debate?.phase === 'ended' || stats.debate?.verdict !== undefined;
  }

  onFinish(results: readonly TopologyResult[]): TopologyResultSummary {
    return summarize(results);
  }
}
