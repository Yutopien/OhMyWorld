import { budgetBlocksExecution } from '../domain/BudgetMonitor';
import { collectOrder, roundtableContext } from './roundtable-order';
import { randomUUID } from 'node:crypto';
import type { RoomMessageBus } from '../bus';
import { transitionMailbox } from '../state-machines';
import type { RunLedger } from '../storage';
import { DEFAULT_ROUND_LIMIT, TopologyEngine } from '../topology';
import type { TopologyEvent } from '../topology';
import type { AgentRecord, MailboxRecord, RoomRecord } from '../types';
import type { TurnEndInput } from './RunCoordinator';
import type { RootUserInput, UserInputFanout } from './UserInputFanout';

/** 圆桌调度复用原生用户广播和消息总线，账本仍保管业务消息。 */
export interface RoundtableSchedulingOptions {
  ledger: Pick<RunLedger, 'get' | 'list' | 'transaction'>;
  bus: Pick<RoomMessageBus, 'readyDiscussionMessages' | 'flush'>;
  fanout: Pick<UserInputFanout, 'deliverTo'>;
  readTurnInputSources(sessionId: string, turn: string): readonly Record<string, unknown>[];
  /** 以成员模型发起不带工具或私有会话的圆桌征询。 */
  consult?(member: AgentRecord, system: string, input: string, signal: AbortSignal): Promise<string>;
  onChange(roomId: string): void;
  onError(error: unknown): void;
}

interface Topic {
  input: RootUserInput;
  remaining: Set<string>;
  first: boolean;
  previous?: string;
  result?: Awaited<ReturnType<typeof collectOrder>>;
}

type Speech = { member: AgentRecord; id: string; source: 'broadcast' | 'mailbox' };

interface RoundtableState {
  topics: Topic[];
  seenTopics: Set<string>;
  spoken: Set<string>;
  usedHands: Map<string, string>;
  completed: number;
  continuedFrom: number;
  startedAt: number;
  lastSpeakerId?: string;
  active?: Speech;
  collecting?: AbortController;
  waiting: boolean;
  deciding: boolean;
  finished: boolean;
}

/** 把原生收轮及已放行消息转成拓扑事实，每次只安排一位常驻成员发言。 */
export class RoundtableScheduling {
  private readonly rooms = new Map<string, RoundtableState>();
  private readonly engine = new TopologyEngine('roundtable');
  private closed = false;

  constructor(private readonly options: RoundtableSchedulingOptions) {}

  /** 用户原话保留在根会话，每个活跃参与者按策略依次收到同一广播。 */
  onUserInput(roomId: string, input: RootUserInput): void {
    const room = this.room(roomId);
    if (!room || (room.configSnapshot.roundtableStrategy && budgetBlocksExecution(room))) return;
    const state = this.state(roomId);
    if (state.seenTopics.has(input.originalMessageId)) return;
    state.seenTopics.add(input.originalMessageId);
    state.finished = false;
    state.topics.push({ input, remaining: new Set(this.members(roomId).map(member => member.agentId)), first: true });
    this.advance(roomId);
  }

  /** 原生回合必须实际消费所选广播或总线消息，私聊和迟到的重复事件不能推进轮转。 */
  onTurnEnd(input: TurnEndInput): void {
    const state = this.rooms.get(input.roomId);
    const active = state?.active;
    if (state && active?.member.sessionId === input.sessionId) {
      const turn = String(input.turn);
      const sources = this.options.readTurnInputSources(input.sessionId, turn);
      const matched = active.source === 'mailbox'
        ? this.options.ledger.get('mailbox', active.id)?.claimedTurn === turn ||
          sources.some(source => source.kind === 'multiagent-room' && source.messageId === active.id)
        : sources.some(source => source.kind === 'multiagent-room' && source.roomId === input.roomId &&
          source.broadcast === true && source.originalMessageId === active.id);
      if (matched) {
        delete state.active;
        state.lastSpeakerId = active.member.agentId;
        if (input.outcome === 'completed') {
          const topic = state.topics[0];
          if (active.source === 'broadcast' && topic?.input.originalMessageId === active.id) topic.previous = active.member.agentId;
          state.spoken.add(active.member.agentId);
          const hand = this.hands(input.roomId, state).get(active.member.agentId);
          if (hand && hand.senderTurn !== turn) state.usedHands.set(active.member.agentId, hand.messageId);
        }
      }
    }
    // 主持人或其他成员收轮也可能让屏障后的点名、回复变为可投递。
    this.advance(input.roomId);
  }

  /** 原生清队列丢弃用户广播后，释放与该广播绑定的席位。 */
  onInboxDiscarded(roomId: string, sessionId: string, evidence: unknown): void {
    const state = this.rooms.get(roomId);
    const active = state?.active;
    if (!state || active?.source !== 'broadcast' || active.member.sessionId !== sessionId ||
        typeof evidence !== 'object' || evidence === null || !('source' in evidence)) return;
    const { source } = evidence;
    if (typeof source !== 'object' || source === null || !('kind' in source) || source.kind !== 'multiagent-room' ||
        !('originalMessageId' in source) || source.originalMessageId !== active.id) return;
    delete state.active;
    this.advance(roomId);
  }

  /** 用户结束后，新的原生用户发言才能重新开启讨论。 */
  acceptsDiscussionMessages(roomId: string): boolean {
    const state = this.rooms.get(roomId);
    return !state?.deciding && !state?.finished;
  }

  /** 总线继续负责顺序、去重和回执，圆桌只许可当前席位对应的消息进入 Inbox。 */
  allowDelivery(message: MailboxRecord): boolean {
    if (!this.room(message.roomId) || !this.isDiscussionMessage(message)) return true;
    const active = this.rooms.get(message.roomId)?.active;
    return active?.source === 'mailbox' && active.id === message.messageId;
  }

  /** 已提交的名册或邮箱变化可能解除等待，或让失联发言者让出席位。 */
  onRoomChanged(roomId: string): void {
    this.advance(roomId);
  }

  /** 只有到达轮次上限时才要求用户选择。 */
  waitingForDecision(roomId: string): boolean {
    return this.rooms.get(roomId)?.waiting === true;
  }

  /** 继续再开放一个配置周期，结束丢弃本次尚未投递的讨论输入。 */
  async decide(roomId: string, userId: string, decision: 'continue' | 'finish'): Promise<boolean> {
    const state = this.rooms.get(roomId);
    if (!this.room(roomId) || !state?.waiting || state.deciding) return false;
    if (!this.engine.shouldTerminate({ userDecision: decision })) {
      if (this.room(roomId)?.configSnapshot.roundtableStrategy) {
        state.deciding = true;
        try {
          await this.saveProgress(roomId, state, state.completed);
          if (this.rooms.get(roomId) !== state || !this.room(roomId)) return false;
        } finally { state.deciding = false; }
      }
      state.continuedFrom = state.completed;
      state.waiting = false;
      this.options.onChange(roomId);
      this.advance(roomId);
      return true;
    }
    state.deciding = true;
    try {
      const finished = await this.options.ledger.transaction(tx => {
        if (this.rooms.get(roomId) !== state || !this.room(roomId)) return false;
        for (const row of tx.list('mailbox')) {
          if (row.roomId !== roomId || row.status !== 'queued' || !this.isDiscussionMessage(row)) continue;
          const suspended = transitionMailbox(row.status, { type: 'suspend', inboxInserted: false });
          const discarded = suspended && transitionMailbox(suspended.status, { type: 'review_suspended', decision: 'discarded' });
          if (discarded) {
            const { nextAttemptAt: _retry, ...record } = row;
            tx.put('mailbox', { ...record, status: discarded.status });
          }
        }
        tx.put('audit', { auditId: randomUUID(), roomId, actorId: userId, action: 'roundtable/finish',
          targetType: 'room', targetId: roomId, detail: { completedRounds: state.completed }, createdAt: Date.now() });
        return true;
      });
      if (finished && this.rooms.get(roomId) === state) {
        // 保留用户原生消息去重信息，新的主题从头计轮。
        this.rooms.set(roomId, { ...this.newState(), seenTopics: state.seenTopics, finished: true });
        this.options.onChange(roomId);
      }
      return finished;
    } finally {
      state.deciding = false;
    }
  }

  /** 房间终止或归档时清掉待安排输入，已写入的会话与邮箱由既有生命周期处理。 */
  stop(roomId: string): void {
    this.rooms.get(roomId)?.collecting?.abort();
    if (this.rooms.delete(roomId)) this.options.onChange(roomId);
  }

  /** 卸载时让尚未完成恢复的原生投递失效。 */
  close(): void {
    this.closed = true;
    for (const state of this.rooms.values()) state.collecting?.abort();
    this.rooms.clear();
  }

  private room(roomId: string): RoomRecord | undefined {
    const room = this.options.ledger.get('rooms', roomId);
    return !this.closed && room?.mode === 'roundtable' && room.status === 'active' ? room : undefined;
  }

  private newState(): RoundtableState {
    return { topics: [], seenTopics: new Set(), spoken: new Set(), usedHands: new Map(),
      completed: 0, continuedFrom: 0, startedAt: Date.now(), waiting: false, deciding: false, finished: false };
  }

  private state(roomId: string): RoundtableState {
    const existing = this.rooms.get(roomId);
    if (existing) return existing;
    const lastStop = this.options.ledger.list('audit').filter(row => row.roomId === roomId &&
      (row.action === 'roundtable/finish' || (row.action === 'lifecycle/intent' &&
        (row.detail.operation === 'terminateAll' || row.detail.operation === 'archiveRoom' || row.detail.operation === 'budgetStopRoom'))))
      .reduce((latest, row) => Math.max(latest, row.createdAt), 0);
    const state = { ...this.newState(), startedAt: lastStop };
    const room = this.room(roomId);
    if (room?.configSnapshot.roundtableStrategy) {
      const records = this.options.ledger.list('audit').filter(row => row.roomId === roomId);
      for (const row of records) if (row.action === 'roundtable/order') state.seenTopics.add(row.targetId);
      const progress = records.filter(row => row.action === 'roundtable/progress' && row.createdAt > lastStop)
        .sort((a, b) => a.createdAt - b.createdAt).at(-1)?.detail;
      if (progress && typeof progress.completed === 'number' && typeof progress.continuedFrom === 'number') {
        state.completed = progress.completed;
        state.continuedFrom = progress.continuedFrom;
        state.waiting = state.completed >= this.limit(room, state);
      }
    }
    this.rooms.set(roomId, state);
    return state;
  }

  private members(roomId: string): AgentRecord[] {
    const joined = new Map(this.options.ledger.list('audit').filter(record => record.roomId === roomId &&
      record.action === 'create' && record.targetType === 'agent').map(record => [record.targetId, record.createdAt]));
    // 主持人默认不参与轮转；房间显式开启后才纳入，与常驻成员同一套调度规则。
    const room = this.room(roomId);
    const hostParticipates = room?.configSnapshot.hostParticipates === true;
    return this.options.ledger.list('agents').filter(member => member.roomId === roomId &&
      (member.parentAgentId !== undefined || (hostParticipates && member.sessionId === roomId)) &&
      member.inRoster && member.lifecycle === 'resident' && member.status === 'active')
      .sort((left, right) => (joined.get(left.agentId) ?? 0) - (joined.get(right.agentId) ?? 0));
  }

  private isDiscussionMessage(message: MailboxRecord): boolean {
    if (message.kind !== 'question' && message.kind !== 'notice') return false;
    const sender = this.options.ledger.get('agents', message.from);
    const target = message.targetId && this.options.ledger.get('agents', message.targetId);
    if (sender?.lifecycle !== 'resident' || !target || target.lifecycle !== 'resident') return false;
    // 常驻成员始终可投；主持人在开启参与讨论后同样接受定向消息。
    if (target.parentAgentId !== undefined) return true;
    return this.room(message.roomId)?.configSnapshot.hostParticipates === true && target.sessionId === message.roomId;
  }

  private hands(roomId: string, state: RoundtableState, ready = this.options.bus.readyDiscussionMessages(roomId)): Map<string, MailboxRecord> {
    const readyIds = new Set(ready.map(row => row.messageId));
    const rows = this.options.ledger.list('mailbox').filter(row => row.roomId === roomId && row.kind === 'notice' &&
      row.targetId === roomId && row.payload?.handRaise === true && row.createdAt > state.startedAt &&
      (readyIds.has(row.messageId) || ['delivering', 'delivered', 'claimed', 'completed'].includes(row.status)));
    const latest = new Map<string, MailboxRecord>();
    for (const row of rows) {
      const prior = latest.get(row.from);
      if (!prior || (row.sequenceNo ?? 0) >= (prior.sequenceNo ?? 0)) latest.set(row.from, row);
    }
    for (const [id, row] of latest) {
      if (state.usedHands.get(id) === row.messageId) latest.delete(id);
    }
    return latest;
  }

  private advance(roomId: string): void {
    const room = this.room(roomId);
    if (!room) return;
    if (room.configSnapshot.roundtableStrategy && budgetBlocksExecution(room)) return;
    const current = room.configSnapshot.roundtableStrategy ? this.state(roomId) : this.rooms.get(roomId);
    if (current?.waiting || current?.finished || current?.collecting) return;
    const mailbox = this.options.bus.readyDiscussionMessages(roomId);
    const discussion = mailbox.filter(row => this.isDiscussionMessage(row));
    const state = current ?? (discussion.length ? this.state(roomId) : undefined);
    if (!state) return;
    const members = this.members(roomId);
    const ids = new Set(members.map(member => member.agentId));
    if (state.active) {
      const { member, source, id } = state.active;
      const row = source === 'mailbox' ? this.options.ledger.get('mailbox', id) : undefined;
      if (ids.has(member.agentId) && (source === 'broadcast' || (row &&
        ['queued', 'delivering', 'delivered', 'claimed', 'completed'].includes(row.status)))) return;
      delete state.active;
    }
    if (members.length && members.every(member => state.spoken.has(member.agentId))) {
      state.completed++;
      state.spoken.clear();
      if (room.configSnapshot.roundtableStrategy) void this.saveProgress(roomId, state, state.continuedFrom).catch(this.options.onError);
    }
    for (const topic of state.topics) {
      for (const id of topic.remaining) if (!ids.has(id)) topic.remaining.delete(id);
    }
    state.topics = state.topics.filter(topic => topic.remaining.size > 0);
    const topic = state.topics[0];
    const ready = discussion.filter(row => row.targetId && ids.has(row.targetId))
      .sort((a, b) => a.createdAt - b.createdAt || (a.sequenceNo ?? 0) - (b.sequenceNo ?? 0) || a.messageId.localeCompare(b.messageId));
    const events: TopologyEvent[] = [...this.hands(roomId, state, mailbox)].map(([actor], eventSeq) =>
      ({ eventSeq, eventType: 'notice', actor, target: 'host', handRaise: true }));
    const point = ready.find(row => row.to !== 'broadcast');
    if (point?.targetId) {
      const prior = point.correlationId && this.options.ledger.get('mailbox', point.correlationId);
      const reply = prior && prior.roomId === roomId && prior.from === point.targetId && prior.targetId === point.from;
      events.push({ eventSeq: events.length, eventType: 'message', actor: point.from,
        ...(reply ? { replyTo: point.targetId } : { mentions: [point.targetId] }) });
    }
    const mentions = topic?.first ? roundtableMentions(topic.input, members).filter(id => topic.remaining.has(id)) : [];
    const replyTo = topic?.first && topic.input.replyTo && topic.remaining.has(topic.input.replyTo) ? topic.input.replyTo : undefined;
    if (mentions.length || replyTo) events.push({ eventSeq: events.length, eventType: 'user_input', actor: 'user', mentions,
      ...(replyTo ? { replyTo } : {}) });
    const availableSpeakerIds = [...(topic?.remaining ?? []), ...ready.flatMap(row => row.targetId ?? [])];
    const choice = this.engine.selectNextSpeaker({ agents: members, availableSpeakerIds, events, round: state.completed + 1,
      maxRounds: this.limit(room, state), spokenThisRound: [...state.spoken],
      ...(state.lastSpeakerId ? { lastSpeakerId: state.lastSpeakerId } : {}) });
    if (choice.reason === 'round_limit') {
      state.waiting = true;
      this.options.onChange(roomId);
      return;
    }
    const strategy = room.configSnapshot.roundtableStrategy;
    let selected = choice.agentId;
    if (strategy && strategy !== 'classic' && topic && (!point || mentions.length || replyTo)) {
      if (!topic.result) {
        // 逐次使用原策略推导并列顺序，包括点名、举手与上一位发言者。
        const fallback: AgentRecord[] = [];
        const remaining = new Set(topic.remaining);
        let lastSpeakerId = state.lastSpeakerId;
        while (remaining.size) {
          const next = this.engine.selectNextSpeaker({ agents: members, events, availableSpeakerIds: [...remaining],
            spokenThisRound: [...state.spoken], ...(lastSpeakerId && { lastSpeakerId }) });
          const candidate = members.find(item => item.agentId === next.agentId);
          if (!candidate || !remaining.delete(candidate.agentId)) break;
          fallback.push(candidate);
          lastSpeakerId = candidate.agentId;
        }
        const previous = members.find(item => item.agentId === topic.previous);
        const controller = state.collecting = new AbortController();
        void this.prepare(roomId, state, topic, strategy, fallback, previous, controller);
        return;
      }
      if (choice.reason !== 'mentioned' && choice.reason !== 'reply') {
        selected = topic.result.order.find(id => topic.remaining.has(id)) ?? selected;
      }
    }
    const member = members.find(candidate => candidate.agentId === selected);
    if (!member) return;
    const namedByUser = mentions.includes(member.agentId) || replyTo === member.agentId;
    const message = !namedByUser && ready.find(row => row.targetId === member.agentId);
    if (message) {
      state.active = { member, id: message.messageId, source: 'mailbox' };
      void this.options.bus.flush().catch(this.options.onError);
    } else if (topic?.remaining.delete(member.agentId)) {
      topic.first = false;
      const context = roundtableContext(this.options, strategy, member, topic.remaining, topic.result?.responses);
      if (strategy === 'swarm') {
        delete topic.previous;
        delete topic.result;
      }
      const active = { member, id: topic.input.originalMessageId, source: 'broadcast' } as const;
      state.active = active;
      const isCurrent = () => this.rooms.get(roomId) === state && state.active === active && this.room(roomId) !== undefined;
      void this.options.fanout.deliverTo(member, topic.input, isCurrent, context)
        .catch(error => { this.options.onError(error); return undefined; }).then(result => {
          if (!result && isCurrent()) {
            delete state.active;
            this.advance(roomId);
          }
        });
    }
  }

  private async saveProgress(roomId: string, state: RoundtableState, continuedFrom: number) {
    const { completed } = state;
    await this.options.ledger.transaction(tx => {
      if (this.rooms.get(roomId) !== state || !this.room(roomId)) return;
      tx.put('audit', { auditId: randomUUID(), roomId, actorId: 'orchestrator', action: 'roundtable/progress',
        targetType: 'room', targetId: roomId, createdAt: Date.now(), detail: { completed, continuedFrom } });
    });
  }

  private async prepare(roomId: string, state: RoundtableState, topic: Topic, strategy: string,
    fallback: AgentRecord[], previous: AgentRecord | undefined, controller: AbortController) {
    try {
      const result = await collectOrder(this.options, this.engine, strategy, fallback, topic.input.text, previous, controller.signal);
      if (controller.signal.aborted) return;
      // 不保存用户原话、模型原文或提案。重启后不重发已经安排过的广播。
      await this.options.ledger.transaction(tx => {
        if (controller.signal.aborted || tx.get('rooms', roomId)?.status !== 'active') return;
        tx.put('audit', { auditId: randomUUID(), roomId, actorId: 'orchestrator', action: 'roundtable/order',
          targetType: 'message', targetId: topic.input.originalMessageId, createdAt: Date.now(),
          detail: { strategy, order: result.order, replies: result.responses.size } });
      });
      topic.result = result;
    } catch (error) {
      if (controller.signal.aborted) return;
      this.options.onError(error);
      // 不能确认排序持久化时不投递，允许后续用户输入继续。
      state.topics = state.topics.filter(item => item !== topic);
    } finally {
      delete state.collecting;
      if (!controller.signal.aborted && this.rooms.get(roomId) === state) this.advance(roomId);
    }
  }

  private limit(room: RoomRecord, state: RoundtableState): number {
    return state.continuedFrom + (room.configSnapshot.maxRounds ?? DEFAULT_ROUND_LIMIT);
  }
}

function roundtableMentions(input: RootUserInput, members: readonly AgentRecord[]): readonly string[] {
  const names = [...(input.mentions ?? [])];
  for (const match of input.text.matchAll(/(^|[\s，、：:])@(?:\{([^{}]+)\}|([^\s，、：:。！？,.!?]+))/gu)) {
    const name = match[2] ?? match[3];
    if (name) names.push(name);
  }
  return names.flatMap(name => members.find(member => member.agentId === name || member.name === name)?.agentId ?? []);
}
