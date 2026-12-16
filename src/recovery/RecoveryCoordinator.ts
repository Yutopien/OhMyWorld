import { createHash, randomUUID } from 'node:crypto';
import type { NodeFailureSignal, RoomOperations, RunCoordinator, SessionTurnOutcome } from '../application';
import { budgetBlocksExecution } from '../domain';
import type { ApprovalManager, ManualCompletionInput, TaskActor, TaskManager, TaskScope } from '../domain';
import type { DeliveryAgent, NativeAgent, RuntimeSessionSnapshot } from '../runtime';
import { transitionCheckpoint, transitionRun, transitionTask } from '../state-machines';
import type { TaskState } from '../state-machines';
import type { LedgerReader, LedgerTransaction, RunLedger } from '../storage';
import { ROOM_ADVANCED_DEFAULTS } from '../types';
import type { AgentRecord, CheckpointRecord, InterruptRecord, JsonObject, PipelineStepRecord, RunRecord, TaskRecord } from '../types';
import type { MailboxReconciliation } from './mailbox-reconciliation';

const system = { source: 'system', actorId: 'recovery' } as const;
const restartPending = 'startup_check_pending';
const reviewAfterRestart = new Set([restartPending, 'interrupted_turn_open', 'tool_outcome_unknown', 'missing_result', 'checkpoint_lag', 'unknown']);
const closedRuns = new Set(['completed', 'failed', 'cancelled', 'archived']);

/** 原生 Session 事件中可用于恢复的工具结论和已关闭回合。 */
export interface RecoveryToolEvidence {
  turn: string;
  turnSeq: number;
  /** 旧日志未提供步骤时省略。 */
  step?: string;
  toolCallId: string;
  code: 'TOOL_OUTCOME_UNKNOWN' | 'TOOL_NOT_STARTED';
}

/** 恢复处置的提醒及其接收对象。 */
export interface RecoveryNotice extends Partial<TaskScope> {
  roomId: string;
  subjectId?: string;
  reason: string;
  recipients: readonly ('root' | 'user')[];
  content: string;
}

/** 一次原生失败能否安全重试，取决于三个独立证据。 */
export interface RetrySafetyEvidence {
  stopped: boolean;
  noExternalEffects: boolean;
  ordinaryError: boolean;
}

/** 恢复层仅使用已有应用操作、只读原生证据和房间自己的账本。 */
export interface RecoveryCoordinatorOptions {
  ledger: Pick<RunLedger, 'get' | 'list' | 'transaction' | 'recover' | 'listPendingIntents' | 'finishIntent'>;
  coordinator: Pick<RunCoordinator, 'reconcile' | 'releaseTemporary' | 'withSchedulingLock' | 'recoverReadiness' | 'bindFailureHandler'>;
  approvals: Pick<ApprovalManager, 'supersedeStale' | 'materializePlan'>;
  tasks: Pick<TaskManager, 'retryFailed'>;
  operations: Pick<RoomOperations, 'completeManually' | 'recoverLifecycleIntents'>;
  mailbox: Pick<MailboxReconciliation, 'startup' | 'resume' | 'discard'>;
  runtime: {
    forDelivery(member: AgentRecord): Promise<DeliveryAgent<NativeAgent>>;
    /** 恢复已证实安全的原执行，返回原生认领的回合号。使用 scope、subjectId、attempt 做幂等键。 */
    continueExecution?(input: TaskScope & { member: AgentRecord; subjectId: string; attempt: number; checkpoint: CheckpointRecord }): Promise<{ turn: string }>;
  };
  sessions: { read(sessionId: string): Promise<RuntimeSessionSnapshot<unknown, unknown> | undefined> };
  reconcileIntent?: (intent: ReturnType<RunLedger['listPendingIntents']>[number]) => Promise<boolean>;
  authorize(roomId: string, actor: TaskActor): boolean | Promise<boolean>;
  retrySafety?(failure: NodeFailureSignal): Promise<RetrySafetyEvidence | undefined>;
  notify?(notice: RecoveryNotice): void | Promise<void>;
  now?(): number;
  newId?(): string;
}

/** 恢复命令只能操作同房间的执行对象和消息。 */
export type RecoveryAction =
  | { type: 'continue'; subjectId?: string }
  | { type: 'retry'; subjectId: string; attempt: number; verified?: boolean }
  | { type: 'skip'; subjectId: string; verified?: boolean }
  | { type: 'complete'; input: ManualCompletionInput; verified?: boolean }
  | { type: 'resume_message' | 'discard_message'; messageId: string };

/** 返回已继续、还需人工核验及仍在等待的目标标识。 */
export interface RecoveryResult {
  continued: string[];
  needsReview: string[];
  waiting: string[];
}

interface Subject {
  type: CheckpointRecord['subjectType'];
  id: string;
  row: TaskRecord | PipelineStepRecord;
  assigneeId?: string;
}

type Session = RuntimeSessionSnapshot<unknown, unknown>;

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null ? value as Record<string, unknown> : undefined;
}

function turnId(value: unknown): string | undefined {
  return typeof value === 'string' || typeof value === 'number' ? String(value) : undefined;
}

/** 从原生事件读取补闭的工具结果，保留发生时的回合和调用编号。 */
export function recoveryToolEvidence(events: readonly unknown[]): RecoveryToolEvidence[] {
  return inspectTools(events).evidence;
}

// 一个快照只属于一个成员会话。无法可靠归属的补闭结果阻止继续，但不伪造调用编号。
function inspectTools(events: readonly unknown[]) {
  const results = new Map<string, RecoveryToolEvidence>();
  const uncertain = new Set<string | undefined>();
  const started = new Map<string, { turn: string; step: string | undefined }>();
  let activeTurn: string | undefined;
  let activeStep: string | undefined;
  for (const raw of events) {
    const event = record(raw);
    const data = record(event?.data);
    if (!data) continue;
    const explicit = turnId(data.turn ?? data.turnSeq);
    if (event?.type === 'turn/start') {
      activeTurn = explicit ?? turnId(event.seq);
      activeStep = undefined;
    }
    if (event?.type === 'turn/end') { activeTurn = activeStep = undefined; }
    if (event?.type === 'step/start') activeStep = turnId(data.step);
    if (event?.type === 'step/end') activeStep = undefined;
    if (event?.type === 'turn/start' || event?.type === 'turn/end' || event?.type === 'step/start' || event?.type === 'step/end') {
      started.clear();
    }
    if (event?.type !== 'tool/result' && event?.type !== 'tool/call') continue;
    const message = record(data.message);
    const ids = [data.toolCallId, data.callId, record(data.call)?.id, message?.toolCallId,
      record(message?.source)?.callId].filter(value => value !== undefined);
    const id = ids[0];
    // 旧结果可能只有调用编号。仅用当前步骤尚未结束的调用补足归属，绝不覆盖显式回合。
    const call = typeof id === 'string' ? started.get(id) : undefined;
    const turn = explicit ?? activeTurn ?? call?.turn;
    const step = turnId(data.step) ?? activeStep ?? (call?.turn === turn ? call?.step : undefined);
    if (event.type === 'tool/call') {
      if (typeof id === 'string' && turn) started.set(id, { turn, step });
      continue;
    }
    if (typeof id === 'string') started.delete(id);
    const result = record(data.result);
    const codes = [record(data.error)?.code, record(result?.error)?.code, result?.code, data.code];
    if (!codes.includes('TOOL_OUTCOME_UNKNOWN') && !codes.includes('TOOL_NOT_STARTED')) continue;
    if (!turn?.trim() || typeof id !== 'string' || !id.trim() || ids.some(value => value !== id) ||
        (activeTurn !== undefined && activeTurn !== turn) || (activeStep !== undefined && activeStep !== step)) {
      uncertain.add(turn?.trim() || undefined);
      if (activeTurn) uncertain.add(activeTurn);
      continue;
    }
    const seq = Number(turn);
    const key = JSON.stringify([turn, step, id]);
    const recorded = call?.turn === turn && (call.step === undefined || call.step === step);
    const unknown = codes.includes('TOOL_OUTCOME_UNKNOWN') || recorded || results.get(key)?.code === 'TOOL_OUTCOME_UNKNOWN';
    if (unknown) uncertain.add(turn);
    results.set(key, { turn, turnSeq: Number.isSafeInteger(seq) && seq >= 0 ? seq : 0,
      ...(step === undefined ? {} : { step }), toolCallId: id, code: unknown ? 'TOOL_OUTCOME_UNKNOWN' : 'TOOL_NOT_STARTED' });
  }
  return { evidence: [...results.values()], requiresReview: (turn: string) => uncertain.has(turn) || uncertain.has(undefined) };
}

/** 把只读 Session 投影接到消息对账，读取 Inbox 与持久事件，查不到时保留不确定性。 */
export function sessionRecoveryReaders(sessions: RecoveryCoordinatorOptions['sessions']) {
  return {
    async readSenderTurn(sessionId: string, turn: string): Promise<SessionTurnOutcome | undefined> {
      return readTurnEnd((await sessions.read(sessionId))?.events ?? [], turn);
    },
    async readInboxEvidence(_message: unknown, sessionId: string): Promise<readonly unknown[] | undefined> {
      const session = await sessions.read(sessionId);
      if (!session) return undefined;
      const events = session.events.filter(raw => {
        const type = record(raw)?.type;
        return type === 'agent/inbox/spliced' || type === 'user/message';
      });
      if (!session.inbox && events.length === 0) return undefined;
      return [...events, ...(session.inbox?.['next-turn'] ?? []), ...(session.inbox?.['next-step'] ?? [])];
    },
  };
}

function readTurnEnd(events: readonly unknown[], turn: string): SessionTurnOutcome | undefined {
  for (const raw of events) {
    const event = record(raw);
    const data = record(event?.data);
    if (event?.type !== 'turn/end' || turnId(data?.turn ?? data?.turnSeq) !== turn) continue;
    const outcome = record(data?.reason)?.kind ?? data?.outcome ?? data?.reason;
    if (outcome === 'completed' || outcome === 'aborted' || outcome === 'error' || outcome === 'max-tokens' || outcome === 'interrupted') return outcome;
    if (outcome === 'user' || outcome === 'user_stop' || outcome === 'budget_exhausted') return 'aborted';
  }
  return undefined;
}

function state(subject: Subject): TaskState {
  const row = subject.row;
  if (row.status === 'running') return { status: 'running', claimedTurn: row.claimedTurn ?? '' };
  if (row.status === 'awaiting_reply') return { status: row.status, pendingQuestionIds: row.pendingQuestionIds ?? [], waitingSince: row.waitingSince ?? 0 };
  return { status: row.status };
}

function executionSubjects(reader: LedgerReader, run: RunRecord): Subject[] {
  if (run.mode === 'pipeline') {
    const detail = reader.get('pipeline_runs', run.runId);
    const pipeline = detail && reader.get('pipelines', detail.pipelineId);
    return reader.list('pipeline_steps').filter(step => step.runId === run.runId).map(row => {
      const binding = pipeline?.roomId === run.roomId ? pipeline.agentBindings[row.nodeId] : undefined;
      return { type: 'pipeline_step', id: row.stepRunId, row, ...(typeof binding === 'string' ? { assigneeId: binding } : {}) };
    });
  }
  return reader.list('tasks').filter(row => row.roomId === run.roomId && row.runId === run.runId)
    .filter(row => {
      const plan = row.planId && reader.get('plans', row.planId);
      return !row.planId || (plan && plan.status === 'approved' && plan.materializeStatus === 'completed');
    }).map(row => ({ type: 'task', id: row.taskId, row, ...(row.assigneeId === undefined ? {} : { assigneeId: row.assigneeId }) }));
}

function orderedMembers(members: readonly AgentRecord[]): AgentRecord[] {
  const queue = members.filter(member => member.parentAgentId === undefined);
  const seen = new Set<string>();
  const result: AgentRecord[] = [];
  for (const member of queue) {
    if (seen.has(member.agentId)) continue;
    seen.add(member.agentId);
    result.push(member);
    queue.push(...members.filter(child => child.parentAgentId === member.agentId));
  }
  return [...result, ...members.filter(member => !seen.has(member.agentId))];
}

function lastCheckpoint(reader: LedgerReader, runId: string, subject: Subject): CheckpointRecord | undefined {
  return reader.list('checkpoints').filter(row => row.runId === runId && row.subjectType === subject.type &&
    row.subjectId === subject.id && row.attempt === subject.row.attempt)
    .sort((left, right) => right.lastEventSeq - left.lastEventSeq || right.createdAt - left.createdAt)[0];
}

function scopeOf(run: RunRecord): TaskScope { return { roomId: run.roomId, runId: run.runId }; }

/** 启动对账、运行失败分流和经用户确认的继续操作。 */
export class RecoveryCoordinator {
  private readonly now: () => number;
  private readonly newId: () => string;
  private startupWork: Promise<void> | undefined;
  private readonly activeFailures = new Set<string>();
  private readonly userActions = new Map<string, Promise<RecoveryResult>>();

  constructor(private readonly options: RecoveryCoordinatorOptions) {
    this.now = options.now ?? Date.now;
    this.newId = options.newId ?? randomUUID;
  }

  /** 将已匹配的原生节点失败交给恢复层处理。 */
  attach(): () => void { return this.options.coordinator.bindFailureHandler(failure => this.onFailure(failure)); }

  /** 补齐联合写入，在任何原生恢复之前先将崩溃中的运行与节点标为待核验。 */
  startup(): Promise<void> {
    this.startupWork ??= this.reconcileStartup().catch(error => { this.startupWork = undefined; throw error; });
    return this.startupWork;
  }

  private async reconcileStartup(): Promise<void> {
    const { ledger } = this.options;
    await ledger.recover();
    await ledger.transaction(tx => {
      for (const run of tx.list('runs').filter(row => !closedRuns.has(row.status))) {
        // 辩论没有任务检查点。由 DebateScheduling 在原生会话和邮箱完成对账后核验席位。
        if (run.mode === 'debate' && run.debate) continue;
        if (run.status === 'running') {
          const status = transitionRun(run.status, { type: 'require_review' });
          if (status) this.writeRun(tx, { ...run, status, reviewReason: restartPending });
        }
        for (const subject of executionSubjects(tx, run).filter(item => item.row.status === 'running')) {
          this.review(tx, run, subject, restartPending);
        }
      }
    });
    await this.options.operations.recoverLifecycleIntents();
    for (const intent of ledger.listPendingIntents()) {
      if (await this.options.reconcileIntent?.(intent)) await ledger.finishIntent(intent.key);
    }
    for (const room of ledger.list('rooms').filter(row => row.status === 'active')) {
      await this.reconcileRoom(room.roomId);
    }
  }

  private async reconcileRoom(roomId: string): Promise<void> {
    const { ledger } = this.options;
    const sessions = new Map<string, { session: Session; tools: ReturnType<typeof inspectTools> }>();
    const memberReasons = new Map<string, string>();
    const agents = orderedMembers(ledger.list('agents').filter(row => row.roomId === roomId));
    for (const member of agents) {
      if (member.status === 'archived' || (!member.inRoster && member.lifecycle === 'resident')) {
        memberReasons.set(member.agentId, 'assignee_unavailable');
        continue;
      }
      if (member.status === 'creating') continue;
      let session = await this.options.sessions.read(member.sessionId);
      if (member.inRoster && member.status === 'active') {
        const live = await this.options.runtime.forDelivery(member);
        if (live.kind === 'ready') session = await this.options.sessions.read(member.sessionId) ?? session;
        if (live.kind === 'resume-failed') memberReasons.set(member.agentId, 'resume_failed');
        if (live.kind === 'unknown-target' && live.reason === 'session_missing') session = undefined;
      }
      if (session) {
        const tools = inspectTools(session.events);
        sessions.set(member.agentId, { session, tools });
        await this.rememberToolEvidence(member, tools.evidence);
      } else {
        memberReasons.set(member.agentId, memberReasons.get(member.agentId) ?? 'session_missing');
        if (memberReasons.get(member.agentId) === 'session_missing' && member.status !== 'orphaned') {
          await ledger.transaction(tx => {
            const current = tx.get('agents', member.agentId);
            if (current?.status === 'active') tx.put('agents', { ...current, status: 'orphaned' });
          });
        }
      }
    }
    // 原生日志可能已不完整，不能用剩余的未开始结果覆盖账本中的未知证据。
    const unknownTurns = new Set(ledger.list('interrupts').filter(row => row.roomId === roomId && row.outcome === 'unknown')
      .map(row => JSON.stringify([row.agentId, String(row.turnSeq)])));
    const runs = ledger.list('runs').filter(run => run.roomId === roomId && !closedRuns.has(run.status));
    for (const run of runs) {
      const scope = scopeOf(run);
      if (run.mode === 'supervisor' || run.mode === 'pipeline') {
        await this.options.approvals.supersedeStale(scope, system);
        const plan = run.currentPlanId && ledger.get('plans', run.currentPlanId);
        if (plan && plan.status === 'approved' && plan.materializeStatus === 'running') {
          await this.options.approvals.materializePlan(scope, plan.planId);
        }
      }
      const notices = await ledger.transaction(tx => {
        const current = tx.get('runs', run.runId);
        if (!current || closedRuns.has(current.status)) return [];
        const reasons: { subjectId: string; reason: string }[] = [];
        for (const subject of executionSubjects(tx, current)) {
          const memberReason = subject.assigneeId && memberReasons.get(subject.assigneeId);
          const snapshot = subject.assigneeId ? sessions.get(subject.assigneeId) : undefined;
          const { claimedTurn, reviewReason, status } = subject.row;
          // 旧版可能只读到了同轮的未开始结果。只升级待核验项，不重开已处置节点。
          if (status === 'needs_review' && reviewReason === 'tool_outcome_unknown') continue;
          if (status === 'needs_review' && claimedTurn && (snapshot?.tools.requiresReview(claimedTurn) ||
              unknownTurns.has(JSON.stringify([subject.assigneeId, claimedTurn])))) {
            this.review(tx, current, subject, 'tool_outcome_unknown');
            reasons.push({ subjectId: subject.id, reason: 'tool_outcome_unknown' });
          } else if (memberReason && !['completed', 'cancelled', 'skipped', 'invalidated', 'awaiting_reply'].includes(subject.row.status)) {
            this.review(tx, current, subject, memberReason);
            reasons.push({ subjectId: subject.id, reason: memberReason });
          } else if (subject.row.status === 'needs_review' && subject.row.reviewReason === restartPending) {
            const reason = this.startedReason(tx, current, subject, snapshot?.session);
            this.review(tx, current, subject, reason);
            reasons.push({ subjectId: subject.id, reason });
          }
        }
        const ready = tx.get('runs', run.runId) ?? current;
        if (ready.status === 'needs_review' && reviewAfterRestart.has(ready.reviewReason ?? '')) {
          if (reasons.some(item => item.reason === 'tool_outcome_unknown') && ready.reviewReason !== 'tool_outcome_unknown') {
            this.writeRun(tx, { ...ready, reviewReason: 'tool_outcome_unknown' });
          } else if (ready.reviewReason === restartPending) {
            this.writeRun(tx, { ...ready, reviewReason: reasons[0]?.reason ?? 'unknown' });
          }
        }
        return reasons;
      });
      for (const { subjectId, reason } of notices) {
        await this.notify(scope, subjectId, reason, ['root', 'user']);
      }
    }
    await this.options.mailbox.startup(roomId);
  }

  private startedReason(reader: LedgerReader, run: RunRecord, subject: Subject, session: Session | undefined): string {
    if (!session) return 'unknown';
    const turn = subject.row.claimedTurn;
    if (!lastCheckpoint(reader, run.runId, subject)) return 'checkpoint_lag';
    if (!turn) return 'unknown';
    const outcome = readTurnEnd(session.events, turn);
    return !outcome || outcome === 'interrupted' ? 'interrupted_turn_open' : 'missing_result';
  }

  private async rememberToolEvidence(member: AgentRecord, results: readonly RecoveryToolEvidence[]): Promise<void> {
    if (!results.length) return;
    await this.options.ledger.transaction(tx => {
      const seen = new Set<string>();
      for (const { turn, turnSeq, toolCallId, code, step } of results) {
        // 首次出现沿用旧主键，只有同轮不同步骤复用编号时才扩展键。
        const identity = [member.agentId, turn, toolCallId];
        const key = JSON.stringify(identity);
        const interruptId = createHash('sha256').update(seen.has(key) ? JSON.stringify([...identity, step]) : key).digest('hex');
        seen.add(key);
        const previous = tx.get('interrupts', interruptId);
        if (previous) {
          if (previous.outcome === 'known' && code === 'TOOL_OUTCOME_UNKNOWN') {
            const { resolution: _stale, ...original } = previous;
            tx.put('interrupts', { ...original, outcome: 'unknown' });
          }
          continue;
        }
        const row: InterruptRecord = {
          interruptId, roomId: member.roomId, agentId: member.agentId, turnSeq, toolCallId,
          outcome: code === 'TOOL_OUTCOME_UNKNOWN' ? 'unknown' : 'known', createdAt: this.now(),
          ...(code === 'TOOL_NOT_STARTED' ? { resolution: code } : {}),
        };
        tx.put('interrupts', row, 'missing');
      }
    });
  }

  /** 只有用户能确认继续、跳过、人工完成或处置挂起消息。主管仅能处置授权执行者的重试。 */
  async act(scope: TaskScope, actor: TaskActor, action: RecoveryAction): Promise<RecoveryResult> {
    if (actor.source === 'system' || (actor.source !== 'user' && action.type !== 'retry') ||
        !await this.options.authorize(scope.roomId, actor)) throw new Error('无权执行该恢复操作');
    const previous = this.userActions.get(scope.roomId);
    const work = (previous ? previous.catch(() => undefined) : Promise.resolve()).then(() => this.applyAction(scope, actor, action));
    this.userActions.set(scope.roomId, work);
    try { return await work; } finally { if (this.userActions.get(scope.roomId) === work) this.userActions.delete(scope.roomId); }
  }

  private async applyAction(scope: TaskScope, actor: Exclude<TaskActor, { source: 'system' }>, action: RecoveryAction): Promise<RecoveryResult> {
    const run = this.options.ledger.get('runs', scope.runId);
    if (!run || run.roomId !== scope.roomId || closedRuns.has(run.status) || this.options.ledger.get('rooms', scope.roomId)?.status !== 'active') {
      throw new Error('运行不存在或当前无法恢复');
    }
    if ((action.type === 'continue' || action.type === 'retry' || action.type === 'resume_message') &&
      budgetBlocksExecution(this.options.ledger.get('rooms', scope.roomId))) {
      throw new Error('请提高房间预算后继续');
    }
    const actorId = actor.source === 'user' ? actor.userId : actor.agentId;
    const result: RecoveryResult = { continued: [], needsReview: [], waiting: [] };
    if (action.type === 'resume_message' || action.type === 'discard_message') {
      const message = this.options.ledger.get('mailbox', action.messageId);
      if (message?.roomId !== scope.roomId || (message.runId !== undefined && message.runId !== scope.runId)) throw new Error('消息不属于该运行');
      const row = await this.options.mailbox[action.type === 'resume_message' ? 'resume' : 'discard'](scope.roomId, action.messageId, actorId);
      if (row) result.continued.push(row.messageId);
      return result;
    }
    if (action.type === 'complete') {
      const current = executionSubjects(this.options.ledger, run).find(item => item.id === action.input.taskId);
      if (current?.row.reviewReason === 'tool_outcome_unknown' && !action.verified) throw new Error('请先核验工具副作用');
      await this.options.operations.completeManually(scope, actorId, action.input);
      await this.openRun(scope);
      await this.options.coordinator.recoverReadiness(scope);
      await this.options.coordinator.reconcile(scope);
      result.continued.push(action.input.taskId);
      return result;
    }
    if (action.type === 'continue') {
      const subjects = executionSubjects(this.options.ledger, run);
      const selected = action.subjectId === undefined ? subjects : subjects.filter(subject => subject.id === action.subjectId);
      if (action.subjectId !== undefined && selected.length === 0) throw new Error('找不到该运行的执行对象');
      for (const subject of selected) {
        if (subject.row.status === 'awaiting_reply') result.waiting.push(subject.id);
        if (subject.row.status !== 'needs_review') continue;
        if (await this.continueSameAttempt(run, subject, actorId)) result.continued.push(subject.id);
        else result.needsReview.push(subject.id);
      }
    } else if (action.type === 'retry' || action.type === 'skip') {
      const subject = executionSubjects(this.options.ledger, run).find(item => item.id === action.subjectId);
      if (!subject) throw new Error('找不到该运行的执行对象');
      if (actor.source === 'model') this.requireSupervisor(run, subject, actor.agentId);
      await this.options.coordinator.withSchedulingLock(scope.roomId, () => this.options.ledger.transaction(tx => {
        const currentRun = tx.get('runs', scope.runId);
        if (!currentRun || closedRuns.has(currentRun.status) || tx.get('rooms', scope.roomId)?.status !== 'active') throw new Error('运行已停止');
        const current = executionSubjects(tx, currentRun).find(item => item.id === subject.id);
        if (!current || current.row.attempt !== subject.row.attempt || current.row.status !== subject.row.status) throw new Error('执行已变化');
        if (action.type === 'retry' && (budgetBlocksExecution(tx.get('rooms', scope.roomId)) ||
          (current.assigneeId !== undefined && budgetBlocksExecution(tx.get('agents', current.assigneeId))))) {
          throw new Error('请提高对应预算后重试');
        }
        const reason = current.row.reviewReason;
        if (reason === 'tool_outcome_unknown' && (!action.verified || actor.source !== 'user')) throw new Error('请先核验工具副作用');
        if (action.type === 'skip') {
          const next = transitionTask(state(current), { type: 'skip', actor: 'user' });
          if (!next) throw new Error('只有待核验或待回复的执行可跳过');
          this.writeSubject(tx, current, { status: next.state.status }, ['pendingQuestionIds', 'waitingSince', 'reviewReason']);
          this.checkpoint(tx, currentRun, current, 'skipped');
        } else {
          if (action.attempt !== current.row.attempt) throw new Error('执行次数已变化');
          if ((reason === 'timeout' || reason === 'interrupted_turn_open') && !action.verified) throw new Error('请确认原执行已停止');
          this.restartSubject(tx, current, reason === 'retry_limit' || current.row.status === 'failed');
        }
        this.audit(tx, currentRun, current, actorId, `recovery/${action.type}`, {
          attempt: current.row.attempt, ...(action.verified ? { verified: true } : {}),
        });
      }));
      if (action.type === 'skip' && subject.type === 'task') await this.options.coordinator.releaseTemporary(scope, subject.id);
      if (action.type === 'retry') await this.options.approvals.supersedeStale(scope, system);
      result.continued.push(subject.id);
    }
    await this.openRun(scope);
    await this.options.coordinator.recoverReadiness(scope);
    await this.options.coordinator.reconcile(scope);
    return result;
  }

  private async continueSameAttempt(run: RunRecord, subject: Subject, actorId: string): Promise<boolean> {
    const { runtime, ledger } = this.options;
    const reason = subject.row.reviewReason ?? '';
    const budgetStop = reason === 'budget_exhausted';
    if ((!budgetStop && !reviewAfterRestart.has(reason)) || reason === 'tool_outcome_unknown' || !runtime.continueExecution) return false;
    const member = subject.assigneeId && ledger.get('agents', subject.assigneeId);
    const checkpoint = lastCheckpoint(ledger, run.runId, subject);
    if (!member || !checkpoint || member.status !== 'active' || member.roomId !== run.roomId) return false;
    const session = await this.options.sessions.read(member.sessionId);
    const turn = subject.row.claimedTurn;
    if (!session || !turn) return false;
    const tools = inspectTools(session.events);
    if (tools.requiresReview(turn)) return false;
    if (budgetStop) {
      if (checkpoint.stopReason !== 'budget_exhausted' || checkpoint.status !== 'stopped' || !readTurnEnd(session.events, turn)) return false;
    } else if (!tools.evidence.some(item => item.turn === turn && item.code === 'TOOL_NOT_STARTED')) {
      // 崩溃轮只有确认工具尚未开始才归入一键安全继续。
      return false;
    }
    const resume = runtime.continueExecution;
    return this.options.coordinator.withSchedulingLock(run.roomId, async () => {
      const liveRun = ledger.get('runs', run.runId);
      const room = ledger.get('rooms', run.roomId);
      if (!liveRun || closedRuns.has(liveRun.status) || room?.status !== 'active' || budgetBlocksExecution(room) ||
        budgetBlocksExecution(ledger.get('agents', member.agentId))) return false;
      const live = executionSubjects(ledger, liveRun).find(item => item.id === subject.id);
      if (live?.row.status !== 'needs_review' || live.row.attempt !== subject.row.attempt || live.row.claimedTurn !== turn ||
          live.row.reviewReason !== subject.row.reviewReason || live.assigneeId !== member.agentId) return false;
      const resumed = await resume({ ...scopeOf(run), member, subjectId: subject.id, attempt: subject.row.attempt, checkpoint });
      if (!resumed.turn.trim()) throw new Error('原生恢复未返回领取回合');
      return ledger.transaction(tx => {
        const row = executionSubjects(tx, liveRun).find(item => item.id === subject.id);
        if (row?.row.status !== 'needs_review' || row.row.attempt !== subject.row.attempt) return false;
        const ready = transitionTask(state(row), { type: 'continue_after_review' });
        const assigned = ready && transitionTask(ready.state, { type: 'assign' });
        const running = assigned && transitionTask(assigned.state, { type: 'claim', turnId: resumed.turn });
        if (!running) return false;
        this.writeSubject(tx, row, { status: running.state.status, claimedTurn: resumed.turn }, ['reviewReason']);
        this.checkpoint(tx, liveRun, row, 'running', undefined, budgetStop);
        this.audit(tx, liveRun, row, actorId, 'recovery/continue', { attempt: row.row.attempt, turn: resumed.turn });
        return true;
      });
    });
  }

  /** 从共享检查点的开工时间起测节点超时。等待回复及依赖阻塞不参与。 */
  async checkTimeouts(): Promise<void> {
    const { ledger } = this.options;
    const now = this.now();
    for (const run of ledger.list('runs').filter(row => row.status === 'running')) {
      const room = ledger.get('rooms', run.roomId);
      if (room?.status !== 'active') continue;
      const timeout = (room.configSnapshot.timeoutMinutes ?? ROOM_ADVANCED_DEFAULTS.timeoutMinutes) * 60_000;
      for (const subject of executionSubjects(ledger, run).filter(item => item.row.status === 'running')) {
        const checkpoint = lastCheckpoint(ledger, run.runId, subject);
        if (checkpoint?.status === 'running' && now - checkpoint.createdAt >= timeout) {
          await this.onFailure({ ...scopeOf(run), subjectId: subject.id, attempt: subject.row.attempt, kind: 'timeout' });
        }
      }
    }
  }

  /** L3 失败按原生结论与安全证据分流，重复事件只处置一次。 */
  async onFailure(failure: NodeFailureSignal): Promise<void> {
    if (failure.kind === 'blocked') return;
    if (failure.kind === 'rework_limit') {
      await this.escalate(failure, failure.subjectId, failure.kind);
      return;
    }
    const { ledger } = this.options;
    const key = JSON.stringify([failure.runId, failure.subjectId, failure.attempt]);
    if (this.activeFailures.has(key)) return;
    this.activeFailures.add(key);
    try {
      const retryable = failure.kind === 'ordinary_error' || failure.kind === 'timeout';
      const safety = retryable ? await this.options.retrySafety?.(failure) : undefined;
      const staged = await ledger.transaction(tx => {
        const run = tx.get('runs', failure.runId);
        const room = tx.get('rooms', failure.roomId);
        if (!run || run.roomId !== failure.roomId || closedRuns.has(run.status) || room?.status !== 'active') return undefined;
        const subject = executionSubjects(tx, run).find(item => item.id === failure.subjectId);
        if (!subject || subject.row.attempt !== failure.attempt || !['running', 'failed', 'needs_review'].includes(subject.row.status)) return undefined;
        if (failure.turn && subject.row.claimedTurn !== failure.turn) return undefined;
        const audits = tx.list('audit').filter(row => row.roomId === run.roomId && row.targetId === subject.id && row.detail.runId === run.runId);
        if (audits.some(row => row.action === 'recovery/failure' && row.detail.attempt === failure.attempt)) return undefined;
        const once = failure.kind !== 'timeout' || !audits.some(row => row.action === 'recovery/failure' && row.detail.timeoutRetry === true);
        const limit = room.configSnapshot.retryLimit ?? 3;
        const automatic = !!(once && safety?.stopped && safety.noExternalEffects && safety.ordinaryError && subject.row.retryCount < limit);
        const exhausted = retryable && subject.row.retryCount >= limit;
        const reason = exhausted ? 'retry_limit' : failure.kind;
        if (automatic) {
          this.writeSubject(tx, subject, { status: 'failed' });
          this.checkpoint(tx, run, subject, 'failed');
        } else this.review(tx, run, subject, reason);
        this.audit(tx, run, subject, system.actorId, 'recovery/failure', {
          attempt: failure.attempt, reason, timeoutRetry: automatic && failure.kind === 'timeout',
        });
        return { automatic, reason, exhausted, subject };
      });
      if (!staged) return;
      if (staged.automatic) {
        const next = await this.options.tasks.retryFailed(failure, system, { taskId: failure.subjectId, attempt: failure.attempt, reason: failure.kind });
        if (next.status === 'ready') await this.options.coordinator.reconcile(failure);
        return;
      }
      if (staged.exhausted) await this.escalate(failure, staged.subject.id, staged.reason);
      else await this.notify(failure, staged.subject.id, staged.reason, ['root', 'user']);
    } finally { this.activeFailures.delete(key); }
  }

  /** 主管显式处置失败累计两轮后交用户；返工耗尽也经此处升级。 */
  async reportEscalation(scope: TaskScope, actor: TaskActor, subjectId: string, disposition: 'retry' | 'rework' | 'reassign' | 'revise' | 'report', failed: boolean): Promise<void> {
    if (actor.source !== 'model' || !await this.options.authorize(scope.roomId, actor)) throw new Error('仅授权主管可以登记处置');
    const count = await this.options.ledger.transaction(tx => {
      const run = tx.get('runs', scope.runId);
      if (!run || run.roomId !== scope.roomId || closedRuns.has(run.status)) throw new Error('找不到运行');
      const subject = executionSubjects(tx, run).find(item => item.id === subjectId);
      if (!subject) throw new Error('找不到执行对象');
      this.requireSupervisor(run, subject, actor.agentId);
      const history = tx.list('audit').filter(row => row.roomId === run.roomId && row.targetId === subjectId &&
        row.action === 'recovery/disposition' && row.detail.runId === run.runId);
      const previous = history.at(-1)?.detail.consecutiveFailures;
      const failures = failed ? (typeof previous === 'number' ? previous : 0) + 1 : 0;
      this.audit(tx, run, subject, actor.agentId, 'recovery/disposition', { disposition, consecutiveFailures: failures });
      return failures;
    });
    if (count === 2 || disposition === 'report') await this.notify(scope, subjectId, 'supervisor_escalated', ['user']);
  }

  /** 驳回返工或手动返工到达上限时，由应用层显式提交升级事实。 */
  async checkReworkLimit(scope: TaskScope): Promise<void> {
    const run = this.options.ledger.get('runs', scope.runId);
    if (!run || run.roomId !== scope.roomId || closedRuns.has(run.status)) return;
    for (const subject of executionSubjects(this.options.ledger, run)) {
      if (subject.row.status === 'needs_review' && subject.row.reviewReason === 'rework_limit') {
        await this.escalate(scope, subject.id, 'rework_limit');
      }
    }
  }

  private async escalate(scope: TaskScope, subjectId: string, reason: string): Promise<void> {
    const created = await this.options.ledger.transaction(tx => {
      const run = tx.get('runs', scope.runId);
      if (!run || run.roomId !== scope.roomId || closedRuns.has(run.status) || !['supervisor', 'pipeline'].includes(run.mode)) return false;
      const subject = executionSubjects(tx, run).find(item => item.id === subjectId);
      if (!subject) return false;
      const already = tx.list('audit').some(row => row.action === 'recovery/escalate' && row.roomId === run.roomId &&
        row.targetId === subjectId && row.detail.runId === run.runId && row.detail.attempt === subject.row.attempt && row.detail.reason === reason);
      if (already) return false;
      this.audit(tx, run, subject, system.actorId, 'recovery/escalate', { reason, attempt: subject.row.attempt });
      return true;
    });
    if (created) await this.notify(scope, subjectId, reason, ['root']);
  }

  private requireSupervisor(run: RunRecord, subject: Subject, agentId: string): void {
    const supervisor = this.options.ledger.get('agents', agentId);
    const executor = subject.assigneeId && this.options.ledger.get('agents', subject.assigneeId);
    const authorized = run.mode === 'pipeline' ? supervisor?.parentAgentId === undefined
      : run.mode === 'supervisor' && executor && executor.parentAgentId === agentId;
    if (!supervisor || supervisor.roomId !== run.roomId || supervisor.status !== 'active' || !supervisor.inRoster || !authorized) {
      throw new Error('主管只能处置自己授权范围内的执行');
    }
  }

  private async openRun(scope: TaskScope): Promise<void> {
    await this.options.ledger.transaction(tx => {
      const run = tx.get('runs', scope.runId);
      const room = tx.get('rooms', scope.roomId);
      if (!run || run.roomId !== scope.roomId || room?.status !== 'active' || budgetBlocksExecution(room)) return;
      const pendingGates = tx.list('approvals').filter(row => row.roomId === scope.roomId && row.runId === scope.runId && row.status === 'pending');
      const subjects = executionSubjects(tx, run);
      const hasWork = subjects.some(item => ['ready', 'assigned', 'running', 'pending', 'invalidated', 'blocked', 'awaiting_reply'].includes(item.row.status) &&
        !(item.row.blockedByApprovalIds?.length));
      if (!hasWork && pendingGates.length === 0 && subjects.some(item => item.row.status === 'needs_review')) return;
      const status = transitionRun(run.status, { type: 'continue', hasRunnableWork: hasWork, waitingOnlyForApprovals: pendingGates.length > 0 });
      if (status) {
        const { reviewReason: _reason, ...rest } = run;
        if (rest.stopReason === 'budget_exhausted') delete rest.stopReason;
        this.writeRun(tx, { ...rest, status });
      }
    });
  }

  private restartSubject(tx: LedgerTransaction, subject: Subject, failure: boolean): void {
    const attempt = subject.row.attempt + 1;
    const next = transitionTask(state(subject), { type: 'start_new_attempt', previousAttempt: subject.row.attempt, attempt });
    if (!next || subject.row.status === 'completed' || subject.row.status === 'ready') throw new Error('当前执行无法重试');
    this.writeSubject(tx, subject, { status: next.state.status, attempt, retryCount: subject.row.retryCount + Number(failure) }, [
      'claimedTurn', 'pendingQuestionIds', 'waitingSince', 'reviewReason', 'outputDigest', 'artifactRef', 'outputRef', 'inputDigest', 'completionSource', 'completionNote',
    ]);
  }

  private review(tx: LedgerTransaction, run: RunRecord, subject: Subject, reason: string): void {
    const next = transitionTask(state(subject), { type: 'review_required' });
    if (!next && subject.row.status !== 'needs_review') return;
    this.writeSubject(tx, subject, { status: 'needs_review', reviewReason: reason });
    if (reason !== restartPending || lastCheckpoint(tx, run.runId, subject)) {
      this.checkpoint(tx, run, subject, 'needs_review', reason);
    }
  }

  private writeSubject(tx: LedgerTransaction, subject: Subject, patch: Partial<TaskRecord & PipelineStepRecord>, remove: (keyof (TaskRecord & PipelineStepRecord))[] = []): void {
    if ('taskId' in subject.row) {
      const row: TaskRecord = { ...subject.row, ...patch, updatedAt: this.now() };
      for (const key of remove) if (key in row) delete row[key as keyof TaskRecord];
      tx.put('tasks', row, subject.row.taskVersion);
    } else {
      const row: PipelineStepRecord = { ...subject.row, ...patch };
      for (const key of remove) if (key in row) delete row[key as keyof PipelineStepRecord];
      tx.put('pipeline_steps', row);
    }
  }

  private checkpoint(tx: LedgerTransaction, run: RunRecord, subject: Subject, status: CheckpointRecord['status'], reason?: string,
    preserveStopped = false): void {
    const current = lastCheckpoint(tx, run.runId, subject);
    if (current?.status !== status && !transitionCheckpoint(current?.status, status)) return;
    const previous: Omit<CheckpointRecord, 'status'> = current ?? {
      checkpointId: this.newId(), runId: run.runId, subjectType: subject.type, subjectId: subject.id,
      attempt: subject.row.attempt, lastEventSeq: tx.get('rooms', run.roomId)?.lastEventSeq ?? 0, createdAt: this.now(),
    };
    const { error: _oldError, ...base } = previous;
    if (preserveStopped) {
      const { stopReason: _stopped, ...input } = base;
      tx.put('checkpoints', { ...input, checkpointId: this.newId(), status, createdAt: this.now() }, 'missing');
      return;
    }
    tx.put('checkpoints', { ...base, status, ...(reason ? { error: reason } : {}), ...(status === 'running' ? { createdAt: this.now() } : {}) });
  }

  private writeRun(tx: LedgerTransaction, run: RunRecord): void {
    tx.put('runs', { ...run, updatedAt: this.now() }, run.planVersion);
    const detail = tx.get('pipeline_runs', run.runId);
    if (detail && detail.status !== run.status) tx.put('pipeline_runs', { ...detail, status: run.status });
  }

  private audit(tx: LedgerTransaction, run: RunRecord, subject: Subject, actorId: string, action: string, detail: JsonObject): void {
    tx.put('audit', { auditId: this.newId(), roomId: run.roomId, actorId, action, targetType: subject.type,
      targetId: subject.id, detail: { ...detail, runId: run.runId }, createdAt: this.now() }, 'missing');
  }

  private async notify(scope: TaskScope, subjectId: string, reason: string, recipients: RecoveryNotice['recipients']): Promise<void> {
    const detail = reason === 'provider_auth' ? '请在 DSH 设置中修复当前模型渠道的鉴权' : `当前处置原因为 ${reason}`;
    await this.options.notify?.({ roomId: scope.roomId, runId: scope.runId, subjectId, reason, recipients, content: `「${subjectId}」需要检查。${detail}。` });
  }
}
