import type { LedgerReader } from '../storage';
import type { AgentRecord } from '../types';
import { formatConsensusPrompt } from './roundtable-consensus';
import type { RoundtableConsensus } from './roundtable-consensus';

/** 一次正常结束的成员发言及其原生输入来源。 */
export interface RoundtableUtterance {
  readonly turn: string;
  readonly endedAt: number;
  readonly text: string;
  readonly sources: readonly Record<string, unknown>[];
}

type Speech = RoundtableUtterance & { speaker: AgentRecord };

/** 从原生会话读取发言，使用已提交的房间名册与消息核验讨论归属。 */
export interface RoundtableDiscussionOptions {
  ledger: LedgerReader;
  consensus: Pick<RoundtableConsensus, 'record' | 'refresh' | 'snapshot' | 'stop'>;
  readUtterances(sessionId: string): Promise<readonly RoundtableUtterance[]>;
  onError?: (error: unknown) => void;
}

interface Discussion {
  initialized: boolean;
  seen: Map<string, Set<string>>;
  spoken: Set<string>;
  round: Speech[];
  completedRounds: string[][];
  reading: Promise<void>;
}

/** 按活跃成员收轮、回读原生发言，并向每个圆桌成员提供同一份 L3 上下文。 */
export class RoundtableDiscussion {
  private readonly rooms = new Map<string, Discussion>();
  private readonly refreshing = new Set<string>();
  private closed = false;

  constructor(private readonly options: RoundtableDiscussionOptions) {}

  private roster(roomId: string): AgentRecord[] {
    const room = this.options.ledger.get('rooms', roomId);
    if (this.closed || room?.mode !== 'roundtable' || room.status !== 'active') return [];
    return this.options.ledger.list('agents').filter(member => member.roomId === roomId &&
      member.status === 'active' && member.lifecycle === 'resident' && member.inRoster);
  }

  /** 每次投递或请求时读取同一份快照，只向活跃圆桌常驻成员提供。 */
  snapshotFor(member: AgentRecord) {
    if (!this.roster(member.roomId).some(current => current.agentId === member.agentId)) return undefined;
    return this.options.consensus.snapshot(member.roomId);
  }

  /** 每次请求时读取共享快照，房间日志仍由每个成员各自的 Session 保存。 */
  prompt(member: AgentRecord): string {
    return formatConsensusPrompt(this.snapshotFor(member));
  }

  /** 首次收轮补读原生历史，后续只读取该次收轮的成员会话。 */
  async onTurnEnd(roomId: string, sessionId: string, turn: string): Promise<void> {
    if (!this.roster(roomId).some(member => member.sessionId === sessionId && member.parentAgentId !== undefined)) return;
    const state = this.rooms.get(roomId) ?? this.create(roomId);
    const read = state.reading.then(async () => {
      if (this.rooms.get(roomId) !== state) return;
      const roster = this.roster(roomId);
      const speakers = roster.filter(member => member.parentAgentId !== undefined);
      const selected = state.initialized ? speakers.filter(member => member.sessionId === sessionId) : speakers;
      const cutoff = this.options.ledger.list('audit').reduce((latest, row) =>
        row.roomId === roomId && row.action === 'lifecycle/intent' &&
        ['terminateAll', 'archiveRoom'].some(operation => operation === row.detail.operation)
          ? Math.max(latest, row.createdAt) : latest, -1);
      const batches = await Promise.all(selected.map(async speaker => {
        const entries = await this.options.readUtterances(speaker.sessionId);
        return entries.filter(entry => entry.endedAt > cutoff && (!state.initialized || entry.turn === turn))
          .map(entry => ({ ...entry, speaker }));
      }));
      if (this.rooms.get(roomId) !== state) return;
      const current = this.roster(roomId);
      for (const speech of batches.flat().sort((a, b) => a.endedAt - b.endedAt || a.speaker.sessionId.localeCompare(b.speaker.sessionId))) {
        if (current.some(member => member.agentId === speech.speaker.agentId)) this.record(roomId, state, current, speech);
      }
      this.finishRound(state, current);
      // 重启时合并历史完整轮，以一次摘要重建公共上下文。
      if (!state.initialized && state.completedRounds.length > 1) state.completedRounds = [state.completedRounds.flat()];
      state.initialized = true;
      this.refresh(roomId, state);
    });
    state.reading = read.catch(error => this.options.onError?.(error));
    await state.reading;
  }

  /** 名册变动时，已发言名单按当前活跃成员重新核对。 */
  onRosterChanged(roomId: string): void {
    const state = this.rooms.get(roomId);
    if (!state?.initialized) return;
    this.finishRound(state, this.roster(roomId));
    this.refresh(roomId, state);
  }

  /** 归档或终止时停止当前生成及排队刷新。 */
  stop(roomId: string): void {
    const state = this.rooms.get(roomId);
    if (state) {
      state.spoken.clear();
      state.round.length = 0;
      state.completedRounds.length = 0;
      // 让已开始读日志的回合失效。保留刷新等待，以免新一轮与被取消的请求重叠。
      this.rooms.delete(roomId);
    }
    this.options.consensus.stop(roomId);
  }

  /** 卸载时取消所有房间的生成。 */
  close(): void {
    this.closed = true;
    for (const roomId of new Set([...this.rooms.keys(), ...this.refreshing])) this.stop(roomId);
  }

  private create(roomId: string): Discussion {
    const state: Discussion = { initialized: false, seen: new Map(), spoken: new Set(), round: [], completedRounds: [], reading: Promise.resolve() };
    this.rooms.set(roomId, state);
    return state;
  }

  private record(roomId: string, state: Discussion, roster: readonly AgentRecord[], speech: Speech): void {
    const seen = state.seen.get(speech.speaker.sessionId) ?? new Set<string>();
    if (seen.has(speech.turn)) return;
    seen.add(speech.turn);
    state.seen.set(speech.speaker.sessionId, seen);
    // 同一原生回合可能同时领到房间消息和私聊。只摘要来源全部可核实为圆桌讨论的回合。
    const isDiscussion = speech.sources.length > 0 && speech.sources.every(source => {
      if (source.kind !== 'multiagent-room') return false;
      if (source.broadcast === true && source.roomId === roomId && typeof source.originalMessageId === 'string') return true;
      if (typeof source.messageId !== 'string') return false;
      const message = this.options.ledger.get('mailbox', source.messageId);
      return message?.roomId === roomId && message.targetId === speech.speaker.agentId &&
        (message.kind === 'question' || message.kind === 'notice') &&
        roster.some(member => member.sessionId === message.senderSessionId && member.agentId === source.from);
    });
    if (!isDiscussion) return;
    state.spoken.add(speech.speaker.agentId);
    state.round.push(speech);
    this.finishRound(state, roster);
  }

  private finishRound(state: Discussion, roster: readonly AgentRecord[]): void {
    const speakers = roster.filter(member => member.parentAgentId !== undefined);
    if (speakers.length === 0 || !speakers.every(member => state.spoken.has(member.agentId))) return;
    state.completedRounds.push(state.round.sort((a, b) => a.endedAt - b.endedAt).map(({ speaker, text }) => `${speaker.name}：${text}`));
    state.round = [];
    state.spoken.clear();
  }

  private refresh(roomId: string, state: Discussion): void {
    if (this.refreshing.has(roomId) || this.roster(roomId).length === 0) return;
    const utterances = state.completedRounds.shift();
    if (!utterances) return;
    this.refreshing.add(roomId);
    this.options.consensus.record(roomId, utterances);
    void this.options.consensus.refresh(roomId).catch(error => this.options.onError?.(error)).finally(() => {
      this.refreshing.delete(roomId);
      const current = this.rooms.get(roomId);
      if (current) this.refresh(roomId, current);
    });
  }
}
