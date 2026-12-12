import { randomUUID } from 'node:crypto';
import { transitionBudget } from '../state-machines';
import type { BudgetEvent, BudgetState } from '../state-machines';
import type { LedgerReader, LedgerTransaction, RunLedger } from '../storage';
import type { AgentRecord, AuditRecord, BudgetConfig, RoomRecord, TokenUsage } from '../types';

/** 房间预算或房间内指定成员的子预算。 */
export interface BudgetTarget {
  roomId: string;
  agentId?: string;
}

/** 告警对应一条持久审计，可按 noticeId 去重。 */
export interface BudgetNotice extends BudgetTarget {
  noticeId: string;
  kind: 'exceeded' | 'reminder';
  policy: BudgetConfig['policy'];
  used: number;
  limit: number;
  recipients: { user: true; agentIds: readonly string[] };
}

/** 注入 DSH 持久投影及应用层的停止、通知操作。 */
export interface BudgetMonitorOptions {
  ledger: Pick<RunLedger, 'get' | 'list' | 'transaction'>;
  readUsage(sessionId: string): Promise<TokenUsage | undefined>;
  /** 重算不归属于任何成员的带外模型用量。 */
  readRoomUsage?(roomId: string): Promise<TokenUsage | undefined>;
  stop(notice: BudgetNotice): Promise<void>;
  notify?(notice: BudgetNotice): void | Promise<void>;
  now?(): number;
  newId?(): string;
}

type BudgetRecord = RoomRecord | AgentRecord;
const buckets = ['uncachedInputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'outputTokens'] as const;
const emptyUsage: TokenUsage = { uncachedInputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 };
const actorId = 'orchestrator';
const trackedSession = 'budget/session';

function combine(items: readonly TokenUsage[]): TokenUsage {
  const total = { ...emptyUsage };
  for (const item of items) for (const bucket of buckets) total[bucket] += item[bucket];
  return total;
}

function subtract(total: TokenUsage, component: TokenUsage): TokenUsage {
  const remainder = { ...emptyUsage };
  for (const bucket of buckets) remainder[bucket] = Math.max(0, total[bucket] - component[bucket]);
  return remainder;
}

export function totalTokens(usage: TokenUsage | undefined): number {
  return buckets.reduce((sum, bucket) => sum + (usage?.[bucket] ?? 0), 0);
}

/** 熔断后须提额到当前用量之上，才能发起新的模型请求或继续执行。 */
export function budgetBlocksExecution(row: BudgetRecord | undefined): boolean {
  return row?.budget?.policy === 'terminate' && row.budget.limit > 0 &&
    (row.budgetAlertState === 'terminate' || totalTokens(row.tokenUsage) >= row.budget.limit);
}

function sameUsage(a: TokenUsage | undefined, b: TokenUsage | undefined): boolean {
  return a === b || (a !== undefined && b !== undefined && buckets.every(bucket => a[bucket] === b[bucket]));
}

function status(row: BudgetRecord): BudgetState {
  const { budgetAlertState, budgetExhaustedAt, lastReminderAt } = row;
  if (!budgetAlertState || budgetExhaustedAt === undefined) return {};
  return budgetAlertState === 'pending_ack'
    ? { budgetAlertState, budgetExhaustedAt, lastReminderAt: lastReminderAt ?? budgetExhaustedAt }
    : { budgetAlertState, budgetExhaustedAt };
}

function withState<Row extends BudgetRecord>(row: Row, state: BudgetState): Row {
  const next = { ...row };
  delete next.budgetAlertState;
  delete next.budgetExhaustedAt;
  delete next.lastReminderAt;
  return { ...next, ...state };
}

function isAgent(row: BudgetRecord): row is AgentRecord {
  return 'agentId' in row;
}

function memberRows(ledger: LedgerReader, roomId: string): AgentRecord[] {
  return ledger.list('agents').filter(member => member.roomId === roomId);
}

function auditUsage(row: AuditRecord): TokenUsage {
  const usage = { ...emptyUsage };
  for (const bucket of buckets) {
    const value = row.detail[bucket];
    if (typeof value === 'number') usage[bucket] = value;
  }
  return usage;
}

/** 用每个会话的最新完整投影重算账本，再按子预算、总预算的顺序处理触线。 */
export class BudgetMonitor {
  private readonly queued = new Map<string, Promise<void>>();
  private readonly notifying = new Map<string, Promise<void>>();
  private readonly now: () => number;
  private readonly newId: () => string;

  constructor(private readonly options: BudgetMonitorOptions) {
    this.now = options.now ?? Date.now;
    this.newId = options.newId ?? randomUUID;
  }

  /** 带外摘要等独立会话须在请求前登记归属，重启后仍从原日志复算。 */
  async trackSession(target: BudgetTarget, sessionId: string): Promise<void> {
    await this.serial(target.roomId, () => this.options.ledger.transaction(tx => {
      const room = tx.get('rooms', target.roomId);
      const member = target.agentId === undefined ? undefined : tx.get('agents', target.agentId);
      if (!sessionId.trim() || !room || (target.agentId !== undefined && member?.roomId !== room.roomId)) {
        throw new Error('用量会话缺少有效的房间或成员归属');
      }
      const sessionOwner = tx.list('agents').find(agent => agent.sessionId === sessionId);
      if (sessionOwner?.agentId === target.agentId && sessionOwner?.roomId === target.roomId) return;
      if (sessionOwner || tx.get('rooms', sessionId)) throw new Error('会话的用量已计入原房间或成员');
      const auditId = `${trackedSession}:${sessionId}`;
      const existing = tx.get('audit', auditId);
      const targetId = target.agentId ?? target.roomId;
      const targetType = target.agentId === undefined ? 'room' : 'agent';
      if (existing) {
        if (existing.roomId !== target.roomId || existing.targetType !== targetType || existing.targetId !== targetId) {
          throw new Error('会话的用量已计入其他目标');
        }
        return;
      }
      tx.put('audit', { auditId, action: trackedSession, actorId, roomId: target.roomId, targetType, targetId,
        createdAt: this.now(), detail: { sessionId } }, 'missing');
    }));
  }

  /** 模型请求、重试、压缩或摘要产生持久用量后，定位房间并重算。 */
  async onSessionUsage(sessionId: string): Promise<void> {
    const roomId = this.sessionTarget(sessionId)?.roomId;
    if (roomId !== undefined) await this.refreshRoom(roomId);
  }

  /** 只拦房间内已熔断的请求。等待账本写入，但不等待当前 Agent 自己变为空闲。 */
  async admitRequest(sessionId: string): Promise<void> {
    const target = this.sessionTarget(sessionId);
    if (!target) return;
    await this.admitTarget(target);
  }

  /** 带外模型请求只消耗房间总预算。 */
  async admitRoomRequest(roomId: string): Promise<void> {
    await this.admitTarget({ roomId });
  }

  private async admitTarget(target: BudgetTarget): Promise<void> {
    await this.queued.get(target.roomId);
    const { ledger } = this.options;
    if (budgetBlocksExecution(ledger.get('rooms', target.roomId)) ||
      (target.agentId !== undefined && budgetBlocksExecution(ledger.get('agents', target.agentId)))) {
      throw Object.assign(new Error('Token 预算已耗尽，请提高预算后手动继续'), { code: 'budget_exhausted' });
    }
  }

  private sessionTarget(sessionId: string): BudgetTarget | undefined {
    const { ledger } = this.options;
    const member = ledger.list('agents').find(agent => agent.sessionId === sessionId);
    if (member) return { roomId: member.roomId, agentId: member.agentId };
    const session = ledger.get('audit', `${trackedSession}:${sessionId}`);
    if (session) return { roomId: session.roomId, ...(session.targetType === 'agent' ? { agentId: session.targetId } : {}) };
    const room = ledger.get('rooms', sessionId);
    return room && { roomId: room.roomId };
  }

  /** 启动后重算所有房间，已归档的账也保留用量。 */
  async startup(): Promise<void> {
    for (const room of this.options.ledger.list('rooms')) await this.refreshRoom(room.roomId);
  }

  async refreshRoom(roomId: string): Promise<void> {
    await this.serial(roomId, async () => {
      const { ledger, readUsage } = this.options;
      if (!ledger.get('rooms', roomId)) return;
      const members = memberRows(ledger, roomId);
      const sessions = this.sessions(ledger, roomId);
      const ids = new Set([...members.map(member => member.sessionId), ...sessions.keys()]);
      const [sessionUsage, roomUsage] = await Promise.all([
        Promise.all([...ids].map(async id => [id, await readUsage(id)] as const)),
        this.options.readRoomUsage?.(roomId),
      ]);
      const projected = new Map(sessionUsage);
      await ledger.transaction(tx => {
        const room = tx.get('rooms', roomId);
        if (!room) return;
        const currentMembers = memberRows(tx, roomId);
        const currentIds = new Set(currentMembers.map(member => member.sessionId));
        const auxiliary = [...this.sessions(tx, roomId)].flatMap(([id, row]) => {
          // 主会话后来建立正式档案时只计一次。
          if (currentIds.has(id)) return [];
          const previous = auditUsage(row);
          const current = projected.get(id) ?? previous;
          if (!sameUsage(previous, current)) tx.put('audit', { ...row, detail: { ...row.detail, ...current } });
          return [{ row, previous, current }];
        });
        const at = this.now();
        const memberUsage = currentMembers.map(member => {
          const extra = auxiliary.filter(item => item.row.targetType === 'agent' && item.row.targetId === member.agentId);
          const previous = combine(extra.map(item => item.previous));
          const main = projected.get(member.sessionId) ?? subtract(member.tokenUsage ?? emptyUsage, previous);
          const usage = combine([main, ...extra.map(item => item.current)]);
          const next = this.evaluate(tx, { ...member, tokenUsage: usage }, room, currentMembers, at);
          if (next !== undefined || !sameUsage(member.tokenUsage, usage)) tx.put('agents', next ?? { ...member, tokenUsage: usage });
          return usage;
        });
        const roomOnly = auxiliary.filter(item => item.row.targetType === 'room' ||
          !currentMembers.some(member => member.agentId === item.row.targetId));
        const usage = combine([...memberUsage, ...roomOnly.map(item => item.current), roomUsage ?? emptyUsage]);
        const next = this.evaluate(tx, { ...room, tokenUsage: usage }, room, currentMembers, at);
        if (next !== undefined || !sameUsage(room.tokenUsage, usage)) tx.put('rooms', { ...(next ?? { ...room, tokenUsage: usage }), updatedAt: at });
      });
    });
    await this.serial(roomId, () => this.deliverNotices(roomId), this.notifying);
  }

  /** 用已提交的用量处理到期提醒，无需反复扫描原生会话日志。 */
  async checkReminders(): Promise<void> {
    for (const room of this.options.ledger.list('rooms').filter(row => row.status === 'active')) {
      await this.serial(room.roomId, async () => {
        await this.options.ledger.transaction(tx => {
          const current = tx.get('rooms', room.roomId);
          if (current?.status !== 'active') return;
          const at = this.now();
          const members = memberRows(tx, room.roomId);
          for (const member of members) {
            if (member.budgetAlertState !== 'pending_ack') continue;
            const next = this.evaluate(tx, member, current, members, at);
            if (next) tx.put('agents', next);
          }
          if (current.budgetAlertState === 'pending_ack') {
            const next = this.evaluate(tx, current, current, members, at);
            if (next) tx.put('rooms', { ...next, updatedAt: at });
          }
        });
      });
      await this.serial(room.roomId, () => this.deliverNotices(room.roomId), this.notifying);
    }
  }

  /** 确认告警后停止周期提醒。调用方须先校验用户权限。 */
  acknowledge(target: BudgetTarget, userId: string): Promise<boolean> {
    return this.applyUserAction(target, userId, { type: 'acknowledge', actor: 'user' });
  }

  /** 提额或切换房间限额后，已停止的任务仍按恢复入口由用户继续。 */
  raiseLimit(target: BudgetTarget, userId: string, limit: number): Promise<boolean> {
    return this.applyUserAction(target, userId, { type: 'raise_limit', actor: 'user', previousLimit: 0, limit });
  }

  private sessions(ledger: LedgerReader, roomId: string): Map<string, AuditRecord> {
    return new Map(ledger.list('audit').flatMap(row => row.action === trackedSession && row.roomId === roomId &&
      typeof row.detail.sessionId === 'string' ? [[row.detail.sessionId, row] as const] : []));
  }

  private evaluate<Row extends BudgetRecord>(tx: LedgerTransaction, row: Row, room: RoomRecord,
    members: readonly AgentRecord[], at: number): Row | undefined {
    if (!row.budget || room.status !== 'active' || row.status === 'archived') return undefined;
    const used = totalTokens(row.tokenUsage);
    const state = status(row);
    // 即使投影回调时下修了用量，已执行的停止仍须用户提额并继续。
    if (row.budget.limit > 0 && state.budgetAlertState === 'terminate') return undefined;
    const next = transitionBudget(state, { type: 'usage_checked', used, ...row.budget, now: at });
    if (!next) return undefined;
    if (next.notify) {
      const member = isAgent(row) ? row : undefined;
      const root = members.find(agent => agent.parentAgentId === undefined && agent.inRoster && agent.status === 'active');
      const parent = members.find(agent => agent.agentId === member?.parentAgentId && agent.inRoster && agent.status === 'active');
      const recipients = member?.parentAgentId === undefined && member !== undefined ? [] :
        [...new Set([root?.agentId, parent?.agentId].filter((id): id is string => id !== undefined))];
      const kind = state.budgetAlertState === 'pending_ack' ? 'reminder' : 'exceeded';
      tx.put('audit', {
        auditId: this.newId(), roomId: room.roomId, actorId, action: `budget/${kind}`, createdAt: at,
        targetType: member ? 'agent' : 'room', targetId: member?.agentId ?? room.roomId,
        detail: { used, limit: row.budget.limit, policy: row.budget.policy, recipients, delivered: false },
      }, 'missing');
    }
    return withState(row, next.state);
  }

  private async deliverNotices(roomId: string): Promise<void> {
    const ledger = this.options.ledger;
    const rows = ledger.list('audit').filter(row => row.roomId === roomId && row.detail.delivered === false &&
      (row.action === 'budget/exceeded' || row.action === 'budget/reminder'))
      .sort((a, b) => a.createdAt - b.createdAt || a.targetType.localeCompare(b.targetType));
    const ready: BudgetNotice[] = [];
    const errors: unknown[] = [];
    for (const row of rows) {
      const { used, limit, policy, recipients } = row.detail;
      if (typeof used !== 'number' || typeof limit !== 'number' || (policy !== 'alert' && policy !== 'terminate') ||
        !Array.isArray(recipients)) continue;
      const notice: BudgetNotice = {
        roomId, ...(row.targetType === 'agent' ? { agentId: row.targetId } : {}), noticeId: row.auditId,
        kind: row.action === 'budget/exceeded' ? 'exceeded' : 'reminder', policy, used, limit,
        recipients: { user: true, agentIds: recipients.filter((id): id is string => typeof id === 'string') },
      };
      try {
        if (policy === 'terminate' && row.detail.stopped !== true) {
          await this.options.stop(notice);
          await ledger.transaction(tx => tx.update('audit', row.auditId, current => ({ ...current, detail: { ...current.detail, stopped: true } })));
        }
        ready.push(notice);
      } catch (error) { errors.push(error); }
    }
    for (const notice of ready) {
      try {
        if (ledger.get('audit', notice.noticeId)?.detail.delivered !== false) continue;
        await this.options.notify?.(notice);
        await ledger.transaction(tx => tx.update('audit', notice.noticeId, current => ({ ...current, detail: { ...current.detail, delivered: true } })));
      } catch (error) { errors.push(error); }
    }
    if (errors.length > 0) throw new AggregateError(errors, '预算停止或通知尚未处理完成');
  }

  private async applyUserAction(target: BudgetTarget, userId: string, event: Extract<BudgetEvent, { actor: string }>): Promise<boolean> {
    if (!userId.trim() || (event.type === 'raise_limit' && !Number.isSafeInteger(event.limit))) return false;
    return this.serial(target.roomId, () => this.options.ledger.transaction(tx => {
      const room = tx.get('rooms', target.roomId);
      const row = target.agentId !== undefined ? tx.get('agents', target.agentId) : room;
      if (room?.status !== 'active' || !row?.budget || row.roomId !== target.roomId || row.status === 'archived') return false;
      const targetRows = tx.list('audit').filter(item => item.roomId === target.roomId && item.targetId === (target.agentId ?? room.roomId) &&
        item.targetType === (target.agentId === undefined ? 'room' : 'agent'));
      if (event.type === 'raise_limit' && targetRows.some(item => item.action === 'budget/exceeded' &&
        item.detail.policy === 'terminate' && item.detail.delivered === false && item.detail.stopped !== true)) return false;
      const limit = row.budget.limit;
      if (event.type === 'acknowledge' && limit === 0) return false;
      const next = transitionBudget(status(row), event.type === 'raise_limit'
        ? { ...event, previousLimit: limit, allowUnlimited: target.agentId === undefined } : event);
      if (!next) return false;
      const at = this.now();
      const changed = withState(row, next.state);
      if (event.type === 'raise_limit') changed.budget = { ...row.budget, limit: event.limit };
      if ('agentId' in changed) tx.put('agents', changed);
      else {
        const updated = { ...changed, updatedAt: at };
        const enabledLimit = limit === 0 && updated.budget.limit > 0;
        const evaluated = enabledLimit ? this.evaluate(tx, updated, updated, memberRows(tx, room.roomId), at) : undefined;
        tx.put('rooms', evaluated ?? updated);
      }
      // 已确认或提额的旧告警从此停止补发，待执行的熔断仍由停止操作补齐。
      for (const audit of targetRows.filter(item => (item.action === 'budget/exceeded' || item.action === 'budget/reminder') &&
        item.detail.policy === 'alert' && item.detail.delivered === false)) {
        tx.put('audit', { ...audit, detail: { ...audit.detail, delivered: true, dismissed: true } });
      }
      tx.put('audit', {
        auditId: this.newId(), roomId: room.roomId, actorId: userId, action: `budget/${event.type}`, createdAt: at,
        targetType: target.agentId === undefined ? 'room' : 'agent', targetId: target.agentId ?? room.roomId,
        detail: event.type === 'raise_limit' ? { previousLimit: limit, limit: event.limit } : {},
      }, 'missing');
      return true;
    }));
  }

  private async serial<Result>(roomId: string, work: () => Promise<Result>, queue = this.queued): Promise<Result> {
    const previous = queue.get(roomId) ?? Promise.resolve();
    const next = previous.then(work);
    const settled = next.then(() => {}, () => {});
    queue.set(roomId, settled);
    try { return await next; } finally { if (queue.get(roomId) === settled) queue.delete(roomId); }
  }
}
