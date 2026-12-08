import type { TokenUsage } from '../types';

interface ProjectionSnapshot {
  values: Readonly<Record<string, unknown>>;
}

/** DSH Session、持久日志和原生投影的最小只读接口。 */
export interface SessionReaderContext<Event, Header, Session extends { header: Header; snapshotEvents(): readonly Event[] }> {
  sessions: { get(id: string): Session | undefined };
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
