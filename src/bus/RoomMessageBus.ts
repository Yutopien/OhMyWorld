import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { checkRoomPermission } from '../domain';
import { debateParent } from '../domain/debate-argument';
import type { RoomMessageActor, RoomPermissionInput } from '../domain';
import type { DeliveryAgent, NativeAgent } from '../runtime';
import { transitionMailbox } from '../state-machines';
import type { MailboxStatus } from '../state-machines';
import type { LedgerMessageDraft, LedgerReader, LedgerTransaction, RunLedger } from '../storage';
import type { AgentRecord, JsonObject, JsonValue, MailboxRecord, MessageKind, ReportRecord } from '../types';
import { PeerTransport, type PeerContext } from './PeerTransport';
import { TurnBarrierOutbox, hasApprovedSenderTurnRelease, isPureNotice, suspendSenderMessage, waitsForInbox } from './TurnBarrierOutbox';
import type { SenderTurnOutcome, SenderTurnReader } from './TurnBarrierOutbox';
import { eligibleTarget, recordDeliveryReview, resolveDeliveryTarget } from './target-resolution';

const modelKinds = ['question', 'notice', 'task_assign', 'task_report'] as const;
type ModelMessageKind = typeof modelKinds[number];

/** 八类消息的权威落点，业务总线只发布经过原生 Inbox 的五类。 */
export function messageLanding(kind: MessageKind): 'native-session' | 'control-ledger' | 'peer-inbox' | 'internal-result' {
  switch (kind) {
    case 'user_input': return 'native-session';
    case 'control': return 'control-ledger';
    case 'node_result': return 'internal-result';
    default: return 'peer-inbox';
  }
}

export class RoomMessageError extends Error {
  constructor(readonly code: 'room/unknown-target' | 'room/forbidden-target' | 'room/invalid-kind' |
    'room/invalid-turn-action' | 'room/message-too-large' | 'room/invalid-message' | 'room/message-conflict' |
    'room/unknown-report', message: string) {
    super(message);
    this.name = 'RoomMessageError';
  }
}

/** 业务消息入队请求，发送身份和回合由可信入口提供。 */
export interface RoomPublishRequest {
  roomId: string;
  runId?: string;
  actor: RoomMessageActor;
  senderSessionId: string;
  senderTurn?: string;
  to: string;
  kind: MessageKind;
  content: string;
  payload?: JsonObject;
  artifacts?: MailboxRecord['artifacts'];
  taskId?: string;
  taskVersion?: number;
  executionAttempt?: number;
  correlationId?: string;
  idempotencyKey: string;
  turnAction?: MailboxRecord['turnAction'];
  deliveryIntent?: MailboxRecord['deliveryIntent'];
}

export interface RoomPublishReceipt {
  accepted: true;
  messageId: string;
  delivery: 'queued';
  /** 点名只有一项。广播返回各目标消息的独立编号。 */
  messageIds: readonly string[];
}

/** 来自 DSH Inbox 的证据及绑定的目标 Session，领取必须提供原生回合号。 */
export type InboxReceipt = { sessionId: string; evidence: unknown } & (
  { kind: 'inserted' | 'discarded' } | { kind: 'claimed'; turn: string | number });

/** 业务事实匹配领取轮，并用关联号或执行对象与执行次数识别原消息。 */
export type BusinessReceipt = { roomId: string; sessionId: string; turn: string } & (
  { correlationId: string } | { taskId: string; executionAttempt: number; runId: string });

export type RoomDeliverySignal =
  | { kind: 'inserted' | 'claimed' | 'discarded' | 'completed' | 'suspended'; message: MailboxRecord }
  | { kind: 'alert'; reason: 'creation_timeout' | 'unclaimed' | 'dead_letter'; message: MailboxRecord }
  | { kind: 'unknown-target'; code: 'room/unknown-target'; reason: 'ineligible' | 'session_missing'; message: MailboxRecord }
  | { kind: 'needs_review'; reason: 'resume_failed' | 'delivery_unconfirmed'; message: MailboxRecord };

/** 对权限、派发证据、上下文与原生 Session 的装配约定。 */
export interface RoomMessageBusOptions {
  ledger: RunLedger;
  runtime: { forDelivery(member: AgentRecord): Promise<DeliveryAgent<NativeAgent>> };
  transport?: PeerTransport;
  authorize(input: RoomPermissionInput, reader: LedgerReader): boolean;
  systemBinding(request: RoomPublishRequest, reader: LedgerReader): string | undefined;
  dispatchCommitted(message: MailboxRecord, reader: LedgerReader): boolean;
  canReadReport(roomId: string, userId: string, reader: LedgerReader): boolean;
  buildContext(message: MailboxRecord): PeerContext | Promise<PeerContext | undefined>;
  readSenderTurn: SenderTurnReader;
  /** 启动对账期间等各房间显式开放投递。 */
  startupReconciliation?: boolean;
  /** 完整原生证据可确认已插入或缺失。证据不完整时返回 undefined。 */
  readInboxEvidence?(message: MailboxRecord, sessionId: string): Promise<readonly unknown[] | undefined>;
  /** 圆桌可为已放行的讨论消息保留当前发言席位。 */
  allowDelivery?(message: MailboxRecord): boolean;
  onSignal?(signal: RoomDeliverySignal): void;
  onError?(error: unknown): void;
  now?(): number;
  newId?(): string;
  timeoutMs?: { insertion?: number; claim?: number; creation?: number };
}

export interface ReportDetail {
  report: ReportRecord;
  content: string;
  reworkRequest?: JsonValue;
}

interface PendingInsertion {
  attempt: number;
  sessionId: string;
  deadline: number;
}

const enteredInbox: readonly MailboxStatus[] = ['delivered', 'claimed', 'completed'];

function resolveIntent(request: RoomPublishRequest): Required<Pick<LedgerMessageDraft, 'turnAction' | 'deliveryIntent'>> {
  const forcedEnd = request.kind === 'question' || request.to === 'broadcast';
  const turnAction = request.turnAction === undefined || request.turnAction === 'auto'
    ? (forcedEnd ? 'end' : 'continue') : request.turnAction;
  if (forcedEnd && turnAction !== 'end') throw new RoomMessageError('room/invalid-turn-action', '提问和广播必须结束发送轮');
  if (request.kind === 'task_assign') return { turnAction, deliveryIntent: 'dispatch' };
  if (forcedEnd || turnAction === 'end') return { turnAction, deliveryIntent: 'final' };
  const deliveryIntent = request.deliveryIntent ?? 'progress';
  if (deliveryIntent === 'dispatch') throw new RoomMessageError('room/invalid-message', '派发意图只适用于任务指派');
  return { turnAction, deliveryIntent };
}

function isPeerKind(kind: MessageKind): kind is ModelMessageKind | 'system_notice' {
  return kind === 'system_notice' || modelKinds.some(value => value === kind);
}

function actorId(actor: RoomMessageActor): string {
  if (actor.source === 'model') return actor.agent.agentId;
  return actor.source === 'user' ? actor.userId : actor.actorId;
}

function staleTemporaryAssignment(reader: LedgerReader, message: MailboxRecord, target: AgentRecord): boolean {
  if (message.kind !== 'task_assign' || target.lifecycle !== 'temporary') return false;
  const task = message.taskId === undefined ? undefined : reader.get('tasks', message.taskId);
  return !task || task.taskId !== target.currentTaskId || task.runId !== message.runId ||
    task.taskVersion !== message.taskVersion || task.attempt !== (message.payload?.executionAttempt ?? 1);
}

function orderAllows(message: MailboxRecord, mailbox: readonly MailboxRecord[]): boolean {
  const sameQueue = mailbox.some(row => row.senderSessionId === message.senderSessionId && row.targetId === message.targetId &&
    waitsForInbox(row) && (row.sequenceNo ?? 0) < (message.sequenceNo ?? 0));
  if (sameQueue) return false;
  if (message.kind !== 'task_assign' || message.payload?.isUpdate !== true) return true;
  const preceding = mailbox.filter(row => row.kind === 'task_assign' && row.roomId === message.roomId &&
    row.runId === message.runId && row.taskId === message.taskId &&
    (row.payload?.executionAttempt ?? 1) === (message.payload?.executionAttempt ?? 1) &&
    (row.taskVersion ?? 0) < (message.taskVersion ?? 0));
  return preceding.some(row => row.payload?.isUpdate !== true) && preceding.every(row => enteredInbox.includes(row.status));
}

/** 按持久顺序推进消息，原生回执决定是否真正送达。 */
export class RoomMessageBus {
  private readonly outbox: TurnBarrierOutbox;
  private readonly transport: PeerTransport;
  private readonly now: () => number;
  private readonly newId: () => string;
  private readonly insertionTimeout: number;
  private readonly claimTimeout: number;
  private readonly creationTimeout: number;
  private readonly pending = new Map<string, PendingInsertion>();
  private readonly alerted = new Set<string>();
  private readonly reconciledRooms = new Set<string>();
  private readonly unsubscribe: () => void;
  private busy: Promise<void> | undefined;
  private requested = false;
  private closed = false;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly options: RoomMessageBusOptions) {
    this.outbox = new TurnBarrierOutbox(options.readSenderTurn);
    this.transport = options.transport ?? new PeerTransport();
    this.now = options.now ?? Date.now;
    this.newId = options.newId ?? randomUUID;
    this.insertionTimeout = options.timeoutMs?.insertion ?? 30_000;
    this.claimTimeout = options.timeoutMs?.claim ?? 60_000;
    this.creationTimeout = options.timeoutMs?.creation ?? 30_000;
    this.unsubscribe = options.ledger.subscribe(changes => {
      if (changes.some(({ table }) => table === 'mailbox' || table === 'tasks' ||
          table === 'runs' || table === 'pipeline_steps' || table === 'pipeline_runs' || table === 'agents')) this.wake();
    });
  }

  /** 仅写账并返回排队回执，原生投递由提交通知唤起。 */
  publish(request: RoomPublishRequest): Promise<RoomPublishReceipt> {
    const snapshot = structuredClone(request);
    return this.options.ledger.transaction(tx => this.append(tx, snapshot));
  }

  /** 把消息追加到调用方的事务，和本次事务中的任务修订一起生效。 */
  append(tx: LedgerTransaction, request: RoomPublishRequest): RoomPublishReceipt {
    const { kind } = request;
    if (!isPeerKind(kind) || (request.actor.source === 'model' && kind === 'system_notice')) {
      throw new RoomMessageError('room/invalid-kind', '消息种类不经过业务投递入口');
    }
    if (Buffer.byteLength(request.content, 'utf8') > 64 * 1024 || (request.artifacts?.length ?? 0) > 32 ||
        (request.artifacts ?? []).some(item => Buffer.byteLength(item.path, 'utf8') > 4096)) {
      throw new RoomMessageError('room/message-too-large', '正文或产物引用超限');
    }
    const room = tx.get('rooms', request.roomId);
    if (!room || room.status !== 'active') throw new RoomMessageError('room/unknown-target', '房间不可用');
    const root = tx.list('agents').find(agent => agent.roomId === room.roomId && !agent.parentAgentId && agent.inRoster);
    let actor = request.actor;
    if (actor.source === 'model') {
      const agent = tx.get('agents', actor.agent.agentId);
      if (agent?.roomId !== room.roomId || agent.sessionId !== request.senderSessionId || agent.status !== 'active' || !request.senderTurn ||
          (agent.lifecycle === 'temporary' && !eligibleTarget(tx, room.roomId, agent.agentId))) {
        throw new RoomMessageError('room/forbidden-target', '发送成员或回合与房间不匹配');
      }
      actor = { source: 'model', agent };
    }
    const intent = resolveIntent(request);
    if (kind === 'task_assign' && (!request.runId || !request.taskId || !request.taskVersion)) {
      throw new RoomMessageError('room/invalid-message', '指派需要运行、任务和版本');
    }
    // 辩论的广播是公开声明。只有本席位的对手进入 Inbox，主持人从只读视图查看。
    let targets = this.targets(tx, request, actor, root?.agentId);
    if (room.mode === 'debate' && actor.source === 'model') {
      const config = room.configSnapshot.debate;
      const run = request.runId ? tx.get('runs', request.runId) : undefined;
      const state = run?.debate;
      const pro = (state?.arguments.length ?? 0) % 2 === 0;
      if (!config || run?.mode !== 'debate' || run.status !== 'running' || run.roomId !== room.roomId || state?.phase !== 'speaking' ||
          state.active?.turn !== request.senderTurn || actor.agent.agentId !== (pro ? config.pro : config.con) || !actor.agent.inRoster ||
          kind !== 'notice' || request.to !== 'broadcast' || !request.content.trim() || request.artifacts || request.executionAttempt !== undefined ||
          request.taskId || request.taskVersion || request.correlationId || (request.deliveryIntent && request.deliveryIntent !== 'final') ||
          tx.list('mailbox').some(row => row.roomId === room.roomId && row.senderSessionId === request.senderSessionId &&
            row.senderTurn === request.senderTurn && row.idempotencyKey !== request.idempotencyKey)) {
        throw new RoomMessageError('room/forbidden-target', '仅当前辩手可在已领取的发言轮提交一次公开论点');
      }
      if (debateParent(run, config, pro ? 'pro' : 'con', request.payload, id => tx.get('mailbox', id)) === null) {
        throw new RoomMessageError('room/invalid-message', '辩论载荷只能用 rebuttalTo 指定已发表的对方论点编号');
      }
      targets = targets.filter(member => member.agentId === (pro ? config.con : config.pro) && member.status === 'active');
      if (targets.length !== 1) throw new RoomMessageError('room/unknown-target', '对方辩手不可用');
    }
    const bindingAgentId = actor.source === 'system' && kind === 'task_assign' ? this.options.systemBinding(request, tx) : undefined;
    for (const target of request.to === 'broadcast' ? ['broadcast' as const, ...targets] : targets) {
      const input: RoomPermissionInput = {
        mode: room.mode, roomId: room.roomId, rootAgentId: root?.agentId ?? '', kind, actor, target,
        ...(bindingAgentId === undefined ? {} : { bindingAgentId }),
      };
      const permission = checkRoomPermission(input);
      if (!permission.allowed) throw new RoomMessageError(permission.code, '消息与当前模式或目标关系不匹配');
      if (!this.options.authorize(input, tx)) throw new RoomMessageError('room/forbidden-target', '发送请求未获授权');
    }
    const deliveryMode = intent.deliveryIntent === 'final' ||
      (intent.deliveryIntent === 'dispatch' && room.deliveryPolicy !== 'responsive') ? 'barrier' : 'immediate';
    const payload = request.executionAttempt === undefined ? request.payload : { ...request.payload, executionAttempt: request.executionAttempt };
    let from = actorId(actor);
    const firstTarget = targets[0];
    if (actor.source === 'system' && kind === 'task_assign' && firstTarget?.lifecycle === 'temporary') {
      // 系统身份负责授权，信封来源仍是临时执行者的直属创建者。
      const parent = firstTarget.parentAgentId && eligibleTarget(tx, room.roomId, firstTarget.parentAgentId);
      if (!parent || parent.status !== 'active' || parent.sessionId !== request.senderSessionId) {
        throw new RoomMessageError('room/forbidden-target', '临时任务派发必须使用创建者的会话');
      }
      from = parent.agentId;
    }
    const drafts: LedgerMessageDraft[] = targets.map(target => ({
      ...intent, deliveryMode, kind, messageId: this.newId(), roomId: room.roomId,
      ...(request.runId === undefined ? {} : { runId: request.runId }),
      ...(request.taskId === undefined ? {} : { taskId: request.taskId }),
      ...(request.taskVersion === undefined ? {} : { taskVersion: request.taskVersion }),
      ...(request.correlationId === undefined ? {} : { correlationId: request.correlationId }),
      ...(request.senderTurn === undefined ? {} : { senderTurn: request.senderTurn }),
      ...(request.artifacts === undefined ? {} : { artifacts: request.artifacts }),
      ...(payload === undefined ? {} : { payload }),
      idempotencyKey: request.idempotencyKey, from, to: request.to === 'broadcast' ? 'broadcast' : target.agentId,
      targetId: target.agentId, senderSessionId: request.senderSessionId,
      content: request.content, status: 'queued', attempt: 1, createdAt: this.now(),
    }));
    const previous = tx.list('mailbox').filter(row => row.roomId === room.roomId && row.senderSessionId === request.senderSessionId &&
      row.idempotencyKey === request.idempotencyKey);
    if (previous.length) return this.replay(previous, drafts);
    const messageIds = drafts.map(draft => {
      if (draft.kind !== 'task_report') return tx.enqueueMessage(draft).messageId;
      if (!draft.runId) throw new RoomMessageError('room/invalid-message', '汇报需要所属运行编号');
      const summary = typeof draft.payload?.summary === 'string' ? draft.payload.summary : draft.content.slice(0, 160);
      return tx.writeReport(draft, {
        reportId: draft.messageId, roomId: draft.roomId, fromAgentId: draft.from, toAgentId: draft.targetId, runId: draft.runId,
        ...(draft.taskId === undefined ? {} : { taskId: draft.taskId }),
        summary, hasReworkRequest: Object.hasOwn(draft.payload ?? {}, 'reworkRequest'), createdAt: draft.createdAt,
      }).messageId;
    });
    return { accepted: true, messageId: messageIds[0]!, messageIds, delivery: 'queued' };
  }

  private targets(tx: LedgerReader, request: RoomPublishRequest, actor: RoomMessageActor, rootId?: string): AgentRecord[] {
    if (request.to === 'broadcast') {
      const targets = tx.list('agents').filter(agent => agent.roomId === request.roomId && agent.inRoster &&
        agent.status !== 'archived' && agent.status !== 'orphaned' && (actor.source !== 'model' || actor.agent.agentId !== agent.agentId));
      if (targets.length) return targets;
    } else {
      const to = request.to === 'supervisor' ? (actor.source === 'model' ? actor.agent.parentAgentId : rootId) : request.to;
      if (to !== undefined) {
        const exact = tx.get('agents', to);
        if (exact?.roomId === request.roomId) {
          const target = eligibleTarget(tx, request.roomId, to);
          if (target) return [target];
        } else {
          const matches = tx.list('agents').flatMap(agent => {
            if (agent.name !== to) return [];
            const target = eligibleTarget(tx, request.roomId, agent.agentId);
            return target ? [target] : [];
          });
          if (matches.length === 1) return matches;
        }
      }
    }
    throw new RoomMessageError('room/unknown-target', '找不到可用的房间目标');
  }

  private replay(previous: MailboxRecord[], drafts: LedgerMessageDraft[]): RoomPublishReceipt {
    const identity = (row: MailboxRecord) => [row.targetId, row.to, row.from, row.senderTurn, row.kind, row.runId, row.taskId,
      row.taskVersion, row.correlationId, row.content, row.payload, row.artifacts, row.turnAction, row.deliveryIntent];
    if (previous.length !== drafts.length || drafts.some(draft => !previous.some(row => isDeepStrictEqual(identity(row), identity(draft))))) {
      throw new RoomMessageError('room/message-conflict', '消息幂等键已对应其他请求');
    }
    const messageIds = previous.map(row => row.messageId);
    return { accepted: true, messageId: messageIds[0]!, messageIds, delivery: 'queued' };
  }

  /** 用户打开或标记已读，两种动作都核对房间授权并记审计。 */
  readReport(roomId: string, reportId: string, userId: string, action: 'open' | 'mark_read'): Promise<ReportDetail> {
    return this.options.ledger.transaction(tx => {
      if (!this.options.canReadReport(roomId, userId, tx)) throw new RoomMessageError('room/forbidden-target', '无权读取房间汇报');
      const report = tx.get('reports', reportId);
      const message = tx.get('mailbox', reportId);
      if (report?.roomId !== roomId || message?.roomId !== roomId || message.kind !== 'task_report') {
        throw new RoomMessageError('room/unknown-report', '找不到该房间的汇报');
      }
      const now = this.now();
      const updated = tx.put('reports', { ...report, readAt: now, readBy: userId });
      tx.put('audit', {
        auditId: this.newId(), roomId, actorId: userId, action: `report/${action}`, targetType: 'report', targetId: reportId,
        detail: {}, createdAt: now,
      }, 'missing');
      const reworkRequest = message.payload?.reworkRequest;
      return { report: updated, content: message.content, ...(reworkRequest === undefined ? {} : { reworkRequest }) };
    });
  }

  /** 接收原生收轮通知，异常时只挂起对应发送轮中尚未送达的消息。 */
  async onSenderTurnEnd(sessionId: string, nativeTurn: string | number, outcome: SenderTurnOutcome): Promise<void> {
    const turn = String(nativeTurn);
    this.outbox.record(sessionId, turn, outcome);
    if (outcome !== 'completed') {
      const affected = await this.options.ledger.transaction(tx => tx.list('mailbox').flatMap(message => {
        if (!this.canSweep(message.roomId) || message.senderSessionId !== sessionId || message.senderTurn !== turn ||
            this.outbox.outcome(message) !== outcome) return [];
        const updated = suspendSenderMessage(tx, message, outcome, this.now(), this.newId());
        return updated ? [updated] : [];
      }));
      for (const message of affected) this.signal({ kind: 'suspended', message });
    }
    this.wake();
  }

  /** 成员创建成功后唤醒等待该成员的队列。 */
  onAgentCreated(): void { this.wake(); }

  /** 用 DSH 的证据对账，重复、跨 Session 和无领取轮回执不会改变记录。 */
  async onInboxReceipt(receipt: InboxReceipt): Promise<void> {
    if (receipt.kind === 'claimed' && (typeof receipt.turn === 'number'
      ? !Number.isSafeInteger(receipt.turn) || receipt.turn < 0 : !receipt.turn.trim())) return;
    const changed = await this.options.ledger.transaction(tx => tx.list('mailbox').flatMap(row => {
      if (!row.targetId || tx.get('agents', row.targetId)?.sessionId !== receipt.sessionId || !this.transport.matches(row, receipt.evidence)) return [];
      const observedAt = this.now();
      // 挂起与原生插入可能交错。已有的 Inbox 事实优先，且不会触发重投。
      const base = row.status === 'suspended'
        ? transitionMailbox(row.status, { type: 'review_suspended', decision: 'delivered' })?.status : row.status;
      const event = receipt.kind === 'inserted' ? 'inbox_inserted' : receipt.kind === 'claimed' ? 'inbox_claimed' : 'inbox_discarded';
      const status = base && (transitionMailbox(base, { type: event })?.status ?? (base !== row.status ? base : undefined));
      if (!status) return [];
      const { nextAttemptAt: _retry, ...record } = row;
      return [tx.put('mailbox', {
        ...record, status,
        ...(receipt.kind === 'discarded' ? {} : { deliveredAt: row.deliveredAt ?? observedAt }),
        ...(receipt.kind === 'claimed' ? { claimedTurn: String(receipt.turn) } : {}),
      })];
    }));
    for (const message of changed) {
      this.pending.delete(message.messageId);
      this.signal({ kind: receipt.kind, message });
    }
  }

  /** 已领取消息才可用匹配的业务事实结案。 */
  async onBusinessCompleted(receipt: BusinessReceipt): Promise<void> {
    const changed = await this.options.ledger.transaction(tx => tx.list('mailbox').flatMap(row => {
      if (row.roomId !== receipt.roomId || !row.targetId || tx.get('agents', row.targetId)?.sessionId !== receipt.sessionId ||
          row.claimedTurn !== receipt.turn) return [];
      const matches = 'correlationId' in receipt ? row.correlationId === receipt.correlationId
        : row.runId === receipt.runId && row.taskId === receipt.taskId && (row.payload?.executionAttempt ?? 1) === receipt.executionAttempt;
      const next = transitionMailbox(row.status, { type: 'business_completed', matches });
      return next ? [tx.put('mailbox', { ...row, status: next.status, completedAt: this.now() })] : [];
    }));
    for (const message of changed) this.signal({ kind: 'completed', message });
  }

  /** 房间完成启动对账后开放投递，之后仍按已核对的屏障和顺序投递。 */
  finishStartupReconciliation(roomId: string): Promise<void> {
    this.reconciledRooms.add(roomId);
    return this.flush();
  }

  /** 返回已通过屏障和队列检查的圆桌讨论消息，供策略选择下一位。 */
  readyDiscussionMessages(roomId: string): readonly MailboxRecord[] {
    const { ledger } = this.options;
    if (!this.canSweep(roomId) || ledger.get('rooms', roomId)?.mode !== 'roundtable') return [];
    const rows = ledger.list('mailbox');
    const now = this.now();
    return rows.filter(row => row.roomId === roomId && (row.kind === 'question' || row.kind === 'notice') &&
      row.status === 'queued' && this.roomAllowsDelivery(row, ledger) && this.readyToStart(row, rows, now));
  }

  /** 执行当前已到点的投递和告警，多个唤醒可合并。 */
  flush(): Promise<void> {
    if (this.closed) return Promise.resolve();
    this.requested = true;
    this.busy ??= Promise.resolve().then(async () => {
      while (this.requested && !this.closed) {
        this.requested = false;
        await this.sweep();
      }
    }).finally(() => { this.busy = undefined; });
    return this.busy;
  }

  /** 解除账本订阅并等待本轮账本操作结束。 */
  async close(): Promise<void> {
    this.closed = true;
    this.unsubscribe();
    if (this.timer) clearTimeout(this.timer);
    await this.busy;
  }

  private wake(): void { void this.flush().catch(error => this.options.onError?.(error)); }
  private signal(signal: RoomDeliverySignal): void { this.options.onSignal?.(signal); }

  private async sweep(): Promise<void> {
    const { ledger } = this.options;
    const rows = ledger.list('mailbox').filter(row => row.kind !== 'node_result' && this.canSweep(row.roomId));
    const now = this.now();
    await Promise.all(rows.map(async message => {
      const pending = this.pending.get(message.messageId);
      if (pending && message.status !== 'delivering') this.pending.delete(message.messageId);
      if (message.status === 'delivering' && pending && pending.deadline <= now) {
        await this.checkInsertion(message.messageId, pending);
      }
      if (message.status === 'delivered' && (message.deliveredAt ?? now) + this.claimTimeout <= now) {
        this.alertOnce(message, 'unclaimed');
      }
      if (message.status !== 'queued' || !this.roomAllowsDelivery(message, ledger)) return;
      const target = eligibleTarget(ledger, message.roomId, message.targetId ?? message.to);
      if (!target || target.status === 'orphaned') {
        await this.unavailable(message, target ? 'session_missing' : 'ineligible');
        return;
      }
      if (staleTemporaryAssignment(ledger, message, target)) {
        await ledger.transaction(tx => {
          const row = tx.get('mailbox', message.messageId);
          const current = row && eligibleTarget(tx, row.roomId, row.targetId ?? row.to);
          if (row?.status !== 'queued' || !current || !staleTemporaryAssignment(tx, row, current)) return;
          const failed = transitionMailbox(row.status, { type: 'fail' });
          const { nextAttemptAt: _retry, ...record } = row;
          if (failed) tx.put('mailbox', { ...record, status: failed.status });
        });
        return;
      }
      const outcome = this.outbox.outcome(message);
      if (outcome && outcome !== 'completed' && !hasApprovedSenderTurnRelease(message)) {
        const suspended = await ledger.transaction(tx => {
          const current = tx.get('mailbox', message.messageId);
          return current && suspendSenderMessage(tx, current, outcome, now, this.newId());
        });
        if (suspended) this.signal({ kind: 'suspended', message: suspended });
        return;
      }
      if (target.status === 'creating') {
        if (message.createdAt + this.creationTimeout <= now) this.alertOnce(message, 'creation_timeout');
        return;
      }
      if (this.readyToStart(message, rows, now) && this.options.allowDelivery?.(message) !== false) {
        await this.startDelivery(message);
      }
    }));
    this.armTimer();
  }

  private canSweep(roomId: string): boolean {
    return !this.options.startupReconciliation || this.reconciledRooms.has(roomId);
  }

  private roomAllowsDelivery(message: MailboxRecord, reader: LedgerReader): boolean {
    const run = message.runId === undefined ? undefined : reader.get('runs', message.runId);
    return reader.get('rooms', message.roomId)?.status === 'active' && run?.status !== 'cancelled' && run?.status !== 'archived';
  }

  private canRelease(message: MailboxRecord, reader: LedgerReader): boolean {
    const dispatch = message.kind === 'task_assign' && message.senderTurn === undefined && this.options.dispatchCommitted(message, reader);
    return this.outbox.canRelease(message, dispatch);
  }

  private readyToStart(message: MailboxRecord, rows: readonly MailboxRecord[], now: number): boolean {
    const outcome = this.outbox.outcome(message);
    return (message.nextAttemptAt ?? now) <= now && orderAllows(message, rows) &&
      (!outcome || outcome === 'completed' || hasApprovedSenderTurnRelease(message)) && this.canRelease(message, this.options.ledger);
  }

  private async startDelivery(message: MailboxRecord): Promise<void> {
    const { ledger } = this.options;
    const resolution = await resolveDeliveryTarget(ledger, message, this.options.runtime);
    if (resolution.kind === 'creating') return;
    if (resolution.kind === 'unknown-target') return this.unavailable(message, resolution.reason);
    if (resolution.kind === 'resume-failed') return this.requireReview(message.messageId, 'resume_failed');
    const context = await this.options.buildContext(message);
    if (context === undefined) return;
    const { agent } = resolution;
    const current = await ledger.transaction(tx => {
      const row = tx.get('mailbox', message.messageId);
      if (!row || this.closed || !this.canSweep(row.roomId) || !this.roomAllowsDelivery(row, tx) ||
          !this.canRelease(row, tx) || !orderAllows(row, tx.list('mailbox')) || this.options.allowDelivery?.(row) === false) return undefined;
      const target = eligibleTarget(tx, row.roomId, row.targetId ?? row.to);
      if (target?.sessionId !== agent.session.id || staleTemporaryAssignment(tx, row, target)) return undefined;
      const next = transitionMailbox(row.status, {
        type: 'begin_delivery', now: this.now(), ...(row.nextAttemptAt === undefined ? {} : { nextAttemptAt: row.nextAttemptAt }),
      });
      const { nextAttemptAt: _retry, ...record } = row;
      return next && tx.put('mailbox', { ...record, status: next.status });
    });
    if (!current || !this.roomAllowsDelivery(current, ledger) || ledger.get('mailbox', current.messageId)?.status !== 'delivering') return;
    const target = eligibleTarget(ledger, current.roomId, current.targetId ?? current.to);
    if (target?.status !== 'active' || target.sessionId !== agent.session.id) {
      await this.unavailable(current, target?.status === 'orphaned' ? 'session_missing' : 'ineligible');
      return;
    }
    const pending = { deadline: this.now() + this.insertionTimeout, attempt: current.attempt, sessionId: agent.session.id };
    this.pending.set(current.messageId, pending);
    const sender = ledger.get('agents', current.from);
    const senderName = sender?.roomId === current.roomId ? sender.name : current.from;
    void this.transport.deliver(agent, current, context, senderName).catch(() => this.checkInsertion(current.messageId, pending))
      .catch(error => this.options.onError?.(error));
  }

  private async checkInsertion(messageId: string, pending: PendingInsertion): Promise<void> {
    if (this.pending.get(messageId) !== pending) return;
    this.pending.delete(messageId);
    const { ledger } = this.options;
    const message = ledger.get('mailbox', messageId);
    if (message?.status !== 'delivering' || message.attempt !== pending.attempt) return;
    let evidence: readonly unknown[] | undefined;
    try { evidence = await this.options.readInboxEvidence?.(message, pending.sessionId); }
    catch (error) { this.options.onError?.(error); }
    const inserted = evidence?.find(item => this.transport.matches(message, item));
    if (inserted !== undefined) return this.onInboxReceipt({ kind: 'inserted', sessionId: pending.sessionId, evidence: inserted });
    if (evidence === undefined && (!isPureNotice(message) || hasApprovedSenderTurnRelease(message))) {
      return this.requireReview(messageId, 'delivery_unconfirmed');
    }
    const next = await ledger.transaction(tx => {
      const row = tx.get('mailbox', messageId);
      if (!row || row.attempt !== pending.attempt) return undefined;
      const transition = transitionMailbox(row.status, { type: 'delivery_failed', attempt: row.attempt, now: this.now() });
      return transition && tx.put('mailbox', { ...row, ...transition });
    });
    if (next?.status === 'dead_letter') this.signal({ kind: 'alert', reason: 'dead_letter', message: next });
  }

  private async requireReview(messageId: string, reason: 'resume_failed' | 'delivery_unconfirmed'): Promise<void> {
    const message = await this.options.ledger.transaction(tx => {
      const row = tx.get('mailbox', messageId);
      if (!row) return undefined;
      const uncertain = reason === 'delivery_unconfirmed';
      const next = transitionMailbox(row.status, uncertain ? { type: 'suspend', inboxInserted: false } : { type: 'fail' });
      if (!next) return undefined;
      const now = this.now();
      recordDeliveryReview(tx, row, reason, now);
      const { nextAttemptAt: _retry, resumeCheckResult: _priorCheck, ...record } = row;
      if (uncertain) {
        tx.put('audit', {
          auditId: this.newId(), roomId: row.roomId, actorId: 'system', action: 'suspend', targetType: 'mailbox',
          targetId: row.messageId, detail: { reason }, createdAt: now,
        }, 'missing');
      }
      return tx.put('mailbox', {
        ...record, status: next.status, ...(uncertain ? { suspendedAt: now, suspendedBy: 'system' } : {}),
      });
    });
    if (message) this.signal({ kind: 'needs_review', reason, message });
  }

  private async unavailable(message: MailboxRecord, reason: 'ineligible' | 'session_missing'): Promise<void> {
    const next = await this.options.ledger.transaction(tx => {
      const row = tx.get('mailbox', message.messageId);
      if (!row || !waitsForInbox(row) || row.status === 'suspended') return undefined;
      const member = eligibleTarget(tx, row.roomId, row.targetId ?? row.to);
      if (reason === 'session_missing' && member && member.status !== 'creating') {
        if (member.status !== 'orphaned') tx.put('agents', { ...member, status: 'orphaned' });
        const boundTask = member.lifecycle === 'temporary' && member.currentTaskId !== undefined && row.kind !== 'task_assign'
          ? tx.get('tasks', member.currentTaskId) : undefined;
        recordDeliveryReview(tx, boundTask ? {
          ...row, runId: boundTask.runId, taskId: boundTask.taskId, taskVersion: boundTask.taskVersion,
          payload: { ...row.payload, executionAttempt: boundTask.attempt },
        } : row, reason, this.now());
      }
      const { nextAttemptAt: _retry, ...record } = row;
      return tx.put('mailbox', { ...record, status: 'dead_letter' });
    });
    if (next) this.signal({ kind: 'unknown-target', reason, code: 'room/unknown-target', message: next });
  }

  private alertOnce(message: MailboxRecord, reason: 'creation_timeout' | 'unclaimed'): void {
    const key = `${reason}:${message.messageId}`;
    if (this.alerted.has(key)) return;
    this.alerted.add(key);
    this.signal({ kind: 'alert', reason, message });
  }

  private armTimer(): void {
    if (this.timer) clearTimeout(this.timer);
    if (this.closed) return;
    const now = this.now();
    const { ledger } = this.options;
    const rows = ledger.list('mailbox');
    this.outbox.prune(rows);
    const retainedAlerts = new Set<string>();
    const deadlines = [...this.pending.values()].map(item => item.deadline);
    for (const row of rows) {
      if (!this.canSweep(row.roomId)) continue;
      if (row.status === 'delivered' && row.deliveredAt !== undefined) {
        const key = `unclaimed:${row.messageId}`;
        retainedAlerts.add(key);
        if (!this.alerted.has(key)) deadlines.push(row.deliveredAt + this.claimTimeout);
      }
      if (row.status !== 'queued' || !this.roomAllowsDelivery(row, ledger)) continue;
      if (row.nextAttemptAt !== undefined && row.nextAttemptAt > now) deadlines.push(row.nextAttemptAt);
      if (row.targetId && eligibleTarget(ledger, row.roomId, row.targetId)?.status === 'creating') {
        const key = `creation_timeout:${row.messageId}`;
        retainedAlerts.add(key);
        if (!this.alerted.has(key)) deadlines.push(row.createdAt + this.creationTimeout);
      }
    }
    for (const key of this.alerted) if (!retainedAlerts.has(key)) this.alerted.delete(key);
    if (deadlines.length) {
      this.timer = setTimeout(() => this.wake(), Math.max(0, Math.min(...deadlines) - now));
      this.timer.unref();
    }
  }
}
