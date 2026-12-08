import type { TokenUsage } from '../types';

interface ProjectionSnapshot {
  values: Readonly<Record<string, unknown>>;
}

/** DSH Session、持久日志和原生投影的最小只读接口。 */
export interface SessionReaderContext<Event, Header, Session extends { header: Header; snapshotEvents(): readonly Event[] }> {
  sessions: {
    get(id: string): Session | undefined;
    flush?(session: Session): Promise<boolean>;
  };
  sessionPersistence: {
    stat(id: string): Promise<unknown | undefined>;
    open(id: string, access: 'read'): Promise<{
      header: Header;
      inheritedEventCount: number;
      read(offset: 0): Promise<{ events: readonly Event[] }>;
      close(): Promise<void>;
    }>;
  };
  sessionProjections: {
    snapshot(session: Session, keys: readonly string[]): ProjectionSnapshot;
    restore(
      checkpoint: Record<string, never>, events: readonly Event[], baseSeq: 0,
      header: Header, inheritedEventCount: number,
    ): { snapshot: ProjectionSnapshot };
  };
}

/** Session 的原生事件和 Inbox、完整四桶用量投影。缺少投影服务时字段留空。 */
export interface RuntimeSessionSnapshot<Event, Header> {
  header: Header;
  events: readonly Event[];
  inbox?: { 'next-turn': readonly unknown[]; 'next-step': readonly unknown[] };
  tokenUsage?: TokenUsage;
}

function isCounter(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function asUsage(value: unknown): TokenUsage | undefined {
  if (typeof value !== 'object' || value === null
    || !('uncachedInputTokens' in value) || !('cacheReadTokens' in value)
    || !('cacheWriteTokens' in value) || !('outputTokens' in value)) return undefined;
  const { uncachedInputTokens, cacheReadTokens, cacheWriteTokens, outputTokens } = value;
  if (!isCounter(uncachedInputTokens) || !isCounter(cacheReadTokens) || !isCounter(cacheWriteTokens)
    || !isCounter(outputTokens)) return undefined;
  return { uncachedInputTokens, cacheReadTokens, cacheWriteTokens, outputTokens };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null ? value as Record<string, unknown> : undefined;
}

function withCompactionUsage<Event>(events: readonly Event[]): readonly Event[] {
  const settlements = events.map(asRecord);
  const samples = settlements.flatMap(event => {
    if (event?.type !== 'compaction/summary' || typeof event.time !== 'number') return [];
    const usage = asRecord(event.data)?.usage;
    return asRecord(usage) ? [{ time: event.time, usage }] : [];
  });
  if (samples.length === 0) return events;
  const turn = settlements.reduce((max, event) => {
    const value = asRecord(event?.data)?.turn;
    return typeof value === 'number' ? Math.max(max, value) : max;
  }, 0) + 1;
  // 0.2.2-rc.5 将压缩用量保存在 compaction/summary，tokenUsage 只折叠 assistant 样本。
  // 临时补入彼此独立的计费样本，保留原投影的缓存归一化和换样逻辑，不写回会话。
  const supplemental = samples.map(({ time, usage }, index) => ({
    type: 'assistant/attempt', seq: events.length + index, time,
    data: { turn, step: index + 1, stream: [{ type: 'chunk', time, chunk: { type: 'usage', usage } }] },
  }));
  return [...events, ...(supplemental as unknown as readonly Event[])];
}

function asInbox(value: unknown): RuntimeSessionSnapshot<unknown, unknown>['inbox'] {
  if (typeof value !== 'object' || value === null || !('next-turn' in value) || !('next-step' in value)
    || !Array.isArray(value['next-turn']) || !Array.isArray(value['next-step'])) return undefined;
  return { 'next-turn': value['next-turn'], 'next-step': value['next-step'] };
}

/** 读原生轨迹和投影，离线时用完整持久日志交给 DSH 重算，无需唤醒成员。 */
export class SessionReaders<Event, Header, Session extends { header: Header; snapshotEvents(): readonly Event[] }> {
  constructor(private readonly ctx: SessionReaderContext<Event, Header, Session>) {}

  async read(sessionId: string): Promise<RuntimeSessionSnapshot<Event, Header> | undefined> {
    const live = this.ctx.sessions.get(sessionId);
    if (live !== undefined) {
      const { values } = this.ctx.sessionProjections.snapshot(live, ['inbox', 'tokenUsage']);
      return this.snapshot(live.header, live.snapshotEvents(), values);
    }
    if (await this.ctx.sessionPersistence.stat(sessionId) === undefined) return undefined;
    const handle = await this.ctx.sessionPersistence.open(sessionId, 'read');
    try {
      const { events } = await handle.read(0);
      const { snapshot: { values } } = this.ctx.sessionProjections.restore({}, events, 0, handle.header, handle.inheritedEventCount);
      return this.snapshot(handle.header, events, values);
    } finally {
      await handle.close();
    }
  }

  /** 在线也先刷盘，再将完整持久事件交给 DSH tokenUsage 投影。 */
  async readTokenUsage(sessionId: string): Promise<TokenUsage | undefined> {
    const { sessions, sessionPersistence, sessionProjections } = this.ctx;
    const live = sessions.get(sessionId);
    if (live !== undefined) await sessions.flush?.(live);
    if (await sessionPersistence.stat(sessionId) === undefined) return undefined;
    const handle = await sessionPersistence.open(sessionId, 'read');
    try {
      const { events } = await handle.read(0);
      const { snapshot: { values } } = sessionProjections.restore({}, withCompactionUsage(events), 0, handle.header, handle.inheritedEventCount);
      return asUsage(values.tokenUsage);
    } finally {
      await handle.close();
    }
  }

  private snapshot(header: Header, events: readonly Event[], values: ProjectionSnapshot['values']): RuntimeSessionSnapshot<Event, Header> {
    const inbox = asInbox(values.inbox);
    const tokenUsage = asUsage(values.tokenUsage);
    return {
      header, events,
      ...(inbox === undefined ? {} : { inbox }),
      ...(tokenUsage === undefined ? {} : { tokenUsage }),
    };
  }
}
