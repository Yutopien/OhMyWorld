import type { InboxReceipt, RoomMessageBus, SenderTurnOutcome } from '../bus';
import type { AgentRecord } from '../types';
import type { InboxClaimedInput, SessionTurnOutcome, TurnEndInput } from '../application/RunCoordinator';
import type { RootUserInput } from '../application/UserInputFanout';

/** EventHandlers 接收的归一化原生事件。 */
export type RoomNativeEvent =
  | { readonly type: 'turn/end'; readonly sessionId: string; readonly turn: string | number; readonly outcome: SessionTurnOutcome;
      readonly failure?: NonNullable<TurnEndInput['failure']> }
  | { readonly type: 'agent/inbox/inserted' | 'agent/inbox/claimed' | 'agent/inbox/discarded';
      readonly sessionId: string; readonly message: unknown }
  | { readonly type: 'agent/created'; readonly member: AgentRecord }
  | { readonly type: 'agent/status'; readonly sessionId: string }
  | { readonly type: 'llm/retry-started'; readonly sessionId?: string }
  | { readonly type: 'user_input'; readonly sessionId: string; readonly input: RootUserInput };

/** DSH 原生事件源，只声明本任务需要的订阅能力。 */
export interface RoomEventSource {
  on(event: string, listener: (payload: unknown, nativeEvent?: unknown) => void): (() => void) | void;
}

export interface EventHandlersOptions {
  bus: Pick<RoomMessageBus, 'onInboxReceipt' | 'onSenderTurnEnd' | 'onAgentCreated'> & Partial<Pick<RoomMessageBus, 'publish'>>;
  coordinator: {
    onInboxClaimed(input: InboxClaimedInput): Promise<unknown>;
    onTurnEnd(input: TurnEndInput): Promise<unknown>;
  };
  /** 房间定位：原生事件只给 Session，需要由上层提供 Session 所属房间与运行。 */
  locate(sessionId: string): { roomId: string; runId?: string; agentId?: string } | undefined;
  fanout?: {
    fanoutOne(roomId: string, input: RootUserInput): Promise<unknown>;
  };
  /** 原生清队列时向圆桌转发被丢弃的用户广播证据。 */
  onInboxDiscarded?(roomId: string, sessionId: string, evidence: unknown): void;
  /** 原生驱动状态变化后刷新房间活动。 */
  onActivityChanged?: (roomId: string) => void;
  onError?: (error: unknown) => void;
  /** 预算重算等后续订阅者。 */
  onRetryStarted?: (event: { sessionId?: string }) => void | Promise<void>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function asTurnOutcome(value: unknown): SenderTurnOutcome | undefined {
  return value === 'completed' || value === 'aborted' || value === 'error' || value === 'max-tokens' || value === 'interrupted'
    ? value : undefined;
}

/**
 * 把 DSH 原生事件翻译为投递回执、回合结算和预算重算信号。
 * 入口只负责翻译，不在这里做任何业务状态决策。
 */
export class EventHandlers {
  constructor(private readonly options: EventHandlersOptions) {}

  /** 给 Host 装配复用同一房间总线的发布入口。 */
  get publishRoomMessage(): RoomMessageBus['publish'] | undefined {
    return this.options.bus.publish?.bind(this.options.bus);
  }

  /** 处理一条已经归一化的原生事件。 */
  async handle(event: RoomNativeEvent): Promise<void> {
    switch (event.type) {
      case 'turn/end': {
        const location = this.options.locate(event.sessionId);
        if (!location) return;
        await this.options.bus.onSenderTurnEnd(event.sessionId, event.turn, event.outcome);
        await this.options.coordinator.onTurnEnd({
          roomId: location.roomId, ...(location.runId === undefined ? {} : { runId: location.runId }),
          sessionId: event.sessionId, turn: event.turn, outcome: event.outcome,
          ...(event.failure === undefined ? {} : { failure: event.failure }),
        });
        return;
      }
      case 'agent/inbox/inserted':
      case 'agent/inbox/claimed':
      case 'agent/inbox/discarded': {
        const location = this.options.locate(event.sessionId);
        if (!location) return;
        const receipt: InboxReceipt = event.type === 'agent/inbox/claimed'
          ? { kind: 'claimed', sessionId: event.sessionId, turn: turnOf(event.message), evidence: event.message }
          : { kind: event.type === 'agent/inbox/inserted' ? 'inserted' : 'discarded', sessionId: event.sessionId, evidence: event.message };
        await this.options.bus.onInboxReceipt(receipt);
        if (event.type === 'agent/inbox/discarded') this.options.onInboxDiscarded?.(location.roomId, event.sessionId, event.message);
        if (event.type === 'agent/inbox/claimed') {
          const messageId = messageIdOf(event.message);
          await this.options.coordinator.onInboxClaimed({
            roomId: location.roomId, ...(location.runId === undefined ? {} : { runId: location.runId }),
            sessionId: event.sessionId, turn: turnOf(event.message), ...(messageId === undefined ? {} : { messageId }),
          });
        }
        return;
      }
      case 'agent/created':
        this.options.bus.onAgentCreated();
        return;
      case 'agent/status': {
        const location = this.options.locate(event.sessionId);
        if (location) this.options.onActivityChanged?.(location.roomId);
        return;
      }
      case 'llm/retry-started':
        await this.options.onRetryStarted?.(event);
        return;
      case 'user_input': {
        const location = this.options.locate(event.sessionId);
        if (location) await this.options.fanout?.fanoutOne(location.roomId, event.input);
      }
    }
  }

  /** 订阅 DSH 原生事件源，返回卸载函数。 */
  attach(source: RoomEventSource): () => void {
    const disposers: (() => void)[] = [];
    const subscribe = (event: string, translate: (payload: unknown, nativeEvent?: unknown) => RoomNativeEvent | undefined) => {
      const dispose = source.on(event, (payload, nativeEvent) => {
        const normalized = translate(payload, nativeEvent);
        if (normalized) void this.handle(normalized).catch(error => this.options.onError?.(error));
      });
      if (typeof dispose === 'function') disposers.push(dispose);
    };
    subscribe('session/event', (payload, nativeEvent) => {
      if (!isRecord(payload)) return undefined;
      const session = isRecord(payload.session) ? payload.session : payload;
      const event = isRecord(nativeEvent) ? nativeEvent : isRecord(payload.event) ? payload.event : undefined;
      const sessionId = typeof session.id === 'string' ? session.id : undefined;
      if (!sessionId || event?.type !== 'turn/end') return undefined;
      const data = isRecord(event.data) ? event.data : {};
      const turn = data.turn ?? data.turnSeq;
      if (typeof turn !== 'string' && typeof turn !== 'number') return undefined;
      const detail = isRecord(data.reason) ? data.reason : undefined;
      const reason = detail?.kind ?? data.outcome ?? data.reason;
      const error = isRecord(detail?.error) ? detail.error : isRecord(data.error) ? data.error : undefined;
      const cause = isRecord(detail?.cause) ? detail.cause : detail;
      const failure = cause?.kind === 'hook' && cause.reason === 'budget_exhausted' ? 'budget_exhausted' : turnFailure(reason, error);
      const outcome = failure === 'user_stop' || failure === 'budget_exhausted' ? 'aborted'
        : asTurnOutcome(reason) ?? (failure === undefined ? undefined : 'error');
      return outcome === undefined ? undefined
        : { type: 'turn/end', sessionId, turn, outcome, ...(failure === undefined ? {} : { failure }) };
    });
    for (const [event, kind] of [
      ['agent/inbox/inserted', 'agent/inbox/inserted'],
      ['agent/inbox/claimed', 'agent/inbox/claimed'],
      ['agent/inbox/discarded', 'agent/inbox/discarded'],
    ] as const) {
      subscribe(event, payload => {
        if (!isRecord(payload) || !isRecord(payload.agent)) return undefined;
        const agent = payload.agent;
        const sessionId = isRecord(agent.session) && typeof agent.session.id === 'string' ? agent.session.id : undefined;
        if (!sessionId) return undefined;
        return { type: kind, sessionId, message: payload.message };
      });
    }
    subscribe('agent/status', payload => {
      if (!isRecord(payload) || !isRecord(payload.agent) || !isRecord(payload.agent.session)) return undefined;
      const { id } = payload.agent.session;
      if (typeof id === 'string') return { type: 'agent/status', sessionId: id };
      return undefined;
    });
    subscribe('agent/created', payload => {
      if (!isRecord(payload) || !isRecord(payload.member)) return undefined;
      return { type: 'agent/created', member: payload.member as unknown as AgentRecord };
    });
    subscribe('llm/retry-started', payload => {
      if (!isRecord(payload)) return { type: 'llm/retry-started' };
      const sessionId = typeof payload.sessionId === 'string' ? payload.sessionId : undefined;
      return { type: 'llm/retry-started', ...(sessionId === undefined ? {} : { sessionId }) };
    });
    subscribe('user_input', payload => {
      if (!isRecord(payload) || typeof payload.sessionId !== 'string' || !isRecord(payload.input)) return undefined;
      return { type: 'user_input', sessionId: payload.sessionId, input: payload.input as unknown as RootUserInput };
    });
    return () => { for (const dispose of disposers.splice(0)) dispose(); };
  }
}

const usageEvents = new Set(['assistant/message', 'assistant/attempt', 'llm/retry-started', 'compaction/summary']);

/** 将已记入原生会话的用量信号交给预算服务，和调度事件订阅共用事件源。 */
export function bindBudgetEvents(source: RoomEventSource, refresh: (sessionId: string) => Promise<void>, onError: (error: unknown) => void): () => void {
  const dispose = source.on('session/event', (payload, nativeEvent) => {
    if (!isRecord(payload)) return;
    const session = isRecord(payload.session) ? payload.session : payload;
    const event = isRecord(nativeEvent) ? nativeEvent : isRecord(payload.event) ? payload.event : undefined;
    if (typeof session.id !== 'string' || typeof event?.type !== 'string' || !usageEvents.has(event.type)) return;
    // 预算服务串行入队，实际刷盘在原生同步事件分派完成后执行。
    void refresh(session.id).catch(onError);
  });
  return () => { dispose?.(); };
}

function turnFailure(reason: unknown, error: Record<string, unknown> | undefined): TurnEndInput['failure'] {
  const code = error?.code;
  if (code === 'TOOL_OUTCOME_UNKNOWN' || reason === 'tool_outcome_unknown') return 'tool_outcome_unknown';
  if (reason === 'user' || reason === 'user_stop') return 'user_stop';
  if (reason === 'budget_exhausted' || code === 'budget_exhausted') return 'budget_exhausted';
  if (reason === 'provider_auth' || error?.status === 401 || error?.status === 403 ||
      code === 'authentication_error' || code === 'invalid_api_key' || code === 'unauthorized') return 'provider_auth';
  return undefined;
}

function turnOf(message: unknown): string {
  if (isRecord(message) && (typeof message.turn === 'string' || typeof message.turn === 'number')) return String(message.turn);
  if (isRecord(message) && isRecord(message.data) && (typeof message.data.turn === 'string' || typeof message.data.turn === 'number')) {
    return String(message.data.turn);
  }
  return '';
}

function messageIdOf(message: unknown): string | undefined {
  if (!isRecord(message)) return undefined;
  if (typeof message.messageId === 'string') return message.messageId;
  if (isRecord(message.data) && typeof message.data.messageId === 'string') return message.data.messageId;
  return undefined;
}
