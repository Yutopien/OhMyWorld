import { pipelineInputs } from './pipeline-inputs';
import { createHash, randomUUID } from 'node:crypto';
import { eligibleTarget } from '../bus';
import type { RoomDeliverySignal, RoomPublishReceipt, RoomPublishRequest } from '../bus';
import { verifyArchivedOutput } from '../domain/CompletionWriter';
import { artifactDirectory, ExecutionGraph } from '../domain';
import type { TaskManager, TaskScope } from '../domain';
import { transitionApproval, transitionCheckpoint, transitionRun, transitionTask } from '../state-machines';
import type { TaskState, TaskStatus } from '../state-machines';
import type { LedgerReader, RunLedger } from '../storage';
import { TopologyEngine, pipelineCandidates, toTopologyPipeline, validatePipeline } from '../topology';
import type {
  TopologyAgent, TopologyApproval, TopologyContext, TopologyReport, TopologyStep, TopologyTask,
} from '../topology';
import type {
  AgentRecord, ApprovalRecord, CheckpointRecord, JsonObject, MailboxRecord, PipelineNode, PipelineRecord, PipelineStepRecord,
  RoomRecord, RunRecord, TaskRecord,
} from '../types';
import type { RoundtableDiscussion } from './roundtable-discussion';
import type { DebateScheduling } from './debate-scheduling';
import type { RoundtableScheduling } from './roundtable-scheduling';

/** 模型回合结束的四种异常原因与正常完成。 */
export type SessionTurnOutcome = 'completed' | 'aborted' | 'error' | 'max-tokens' | 'interrupted';

/** 调度不可用、失败与提醒的对外事实通知。 */
export type CoordinatorNoticeKind = 'artifact_integrity' | 'assignee_unavailable' | 'turn_failed' | 'reply_reminder' | 'temporary_agent_released';

export interface CoordinatorNotice {
  readonly kind: CoordinatorNoticeKind;
  readonly roomId: string;
  readonly runId: string;
  readonly subjectId?: string;
  readonly recipients: readonly ('root' | 'user' | 'parent')[];
  readonly content: string;
  readonly createdAt: number;
}

/** 临时执行者的运行原语，由入口用 AgentRuntime 装配。 */
export interface TemporaryAgentPort {
  create(member: AgentRecord, parent: AgentRecord): Promise<void>;
  archive(member: AgentRecord): Promise<void>;
}

export interface RunCoordinatorOptions {
  ledger: Pick<RunLedger, 'get' | 'list' | 'transaction'>;
  tasks: Pick<TaskManager, 'readExecutionInputDigest'>;
  bus: { publish(request: RoomPublishRequest): Promise<RoomPublishReceipt> };
  temporary?: TemporaryAgentPort;
  notify?: (notice: CoordinatorNotice) => void | Promise<void>;
  /** 从 DSH Session 日志取证；事件先到时可补查正常收轮。 */
  readTurnOutcome?: (sessionId: string, turn: string) => Promise<SessionTurnOutcome | undefined>;
  /** 观察圆桌正常收轮并刷新共享三栏快照。 */
  roundtable?: Pick<RoundtableDiscussion, 'onTurnEnd'>;
  /** 接入圆桌策略，正常与异常收轮都回到同一发言调度入口。 */
  debate?: Pick<DebateScheduling, 'onInboxClaimed' | 'onTurnEnd'>;
  roundtableScheduling?: Pick<RoundtableScheduling, 'onTurnEnd'>;
  /** 区分圆桌广播、主持人点名与成员私聊。 */
  readTurnInputSources?: (sessionId: string, turn: string) => readonly Record<string, unknown>[];
  now?(): number;
  newId?(): string;
  /** 等待回复的提醒间隔，默认 24 小时。 */
  replyReminderMs?: number;
}

export interface TurnEndInput {
  roomId: string;
  runId?: string;
  sessionId: string;
  turn: string | number;
  outcome: SessionTurnOutcome;
  failure?: 'provider_auth' | 'tool_outcome_unknown' | 'user_stop' | 'budget_exhausted' | 'ordinary_error';
}

/** 协调器交给恢复层处置的已匹配执行失败事实。 */
export interface NodeFailureSignal extends TaskScope {
  subjectId: string;
  attempt: number;
  kind: NonNullable<TurnEndInput['failure']> | 'blocked' | 'interrupted' | 'timeout' | 'rework_limit';
  turn?: string;
}

export interface InboxClaimedInput {
  roomId: string;
  runId?: string;
  sessionId: string;
  turn: string | number;
  messageId?: string;
}

/** 派发成功以消息总线写入的消息编号为凭据。 */
export interface DispatchReceipt {
  readonly subjectId: string;
  readonly agentId: string;
  readonly messageId: string;
}

export interface ReconcileSummary {
  readonly dispatched: readonly DispatchReceipt[];
  readonly reviewed: readonly string[];
}

export interface StartPipelineInput {
  roomId: string;
  runId: string;
  pipelineId: string;
  params?: JsonObject;
}

/** 主控收工复核不通过的原因，供工具回报给模型。 */
export type RootPendingReason = 'awaiting_approval' | 'runnable_work' | 'unsettled_execution' | 'open_question' |
  'run_finished' | 'room_inactive' | 'not_root';

export interface StartPipelineReceipt {
  readonly runId: string;
  readonly firstStepId: string;
  readonly stepRunIds: readonly string[];
}

type SubjectRef =
  | { readonly type: 'task'; readonly row: TaskRecord }
  | { readonly type: 'pipeline_step'; readonly row: PipelineStepRecord; readonly node: PipelineNode };

interface RunSnapshot {
  readonly room: RoomRecord;
  readonly run: RunRecord;
  readonly agents: readonly AgentRecord[];
  readonly tasks: readonly TaskRecord[];
  readonly steps: readonly PipelineStepRecord[];
  readonly pipelineRun?: import('../types').PipelineRunRecord;
  readonly pipeline?: PipelineRecord;
  readonly approvals: readonly ApprovalRecord[];
  readonly mailbox: readonly MailboxRecord[];
  readonly reports: readonly import('../types').ReportRecord[];
}

/** 等待回复超过 24 小时只提醒，不自动判失败或改派。 */
export const REPLY_REMINDER_MS = 24 * 60 * 60 * 1000;

function taskState(row: TaskRecord): TaskState {
  if (row.status === 'running') return { status: 'running', claimedTurn: row.claimedTurn ?? '' };
  if (row.status === 'awaiting_reply') {
    return { status: 'awaiting_reply', pendingQuestionIds: row.pendingQuestionIds ?? [], waitingSince: row.waitingSince ?? 0 };
  }
  return { status: row.status };
}

function stepState(row: PipelineStepRecord): TaskState {
  if (row.status === 'running') return { status: 'running', claimedTurn: row.claimedTurn ?? '' };
  if (row.status === 'awaiting_reply') {
    return { status: 'awaiting_reply', pendingQuestionIds: row.pendingQuestionIds ?? [], waitingSince: row.waitingSince ?? 0 };
  }
  return { status: row.status };
}

function subjectAssignee(subject: SubjectRef, snapshot: RunSnapshot): string | undefined {
  if (subject.type === 'task') return subject.row.assigneeId;
  const binding = snapshot.pipeline?.agentBindings[subject.node.nodeId];
  return typeof binding === 'string' ? binding : undefined;
}

function dependencyIds(subject: SubjectRef, snapshot: RunSnapshot): readonly string[] {
  if (subject.type === 'task') return subject.row.dependsOn;
  if (!snapshot.pipeline) return [];
  return snapshot.pipeline.edges.filter(edge => edge.to === subject.node.nodeId)
    .flatMap(edge => snapshot.steps.filter(step => step.nodeId === edge.from).map(step => step.stepRunId));
}

function dependencyReleased(subject: SubjectRef, snapshot: RunSnapshot, statuses: ReadonlyMap<string, TaskStatus>): boolean {
  return dependencyIds(subject, snapshot).every(id => {
    const status = statuses.get(id);
    return status === 'completed' || status === 'skipped';
  });
}

/**
 * 运行协调器：把原生领取、结果、收轮和审批事实串成唯一推进链。
 * 只有 node_result 已落库、claimedTurn 与正常 turn/end 匹配、审批 gate 通过后才派发下一步。
 */
export class RunCoordinator {
  private readonly now: () => number;
  private readonly newId: () => string;
  private readonly replyReminderMs: number;
  private readonly turnOutcomes = new Map<string, SessionTurnOutcome>();
  private readonly pendingTurnEnds = new Map<string, { scope: TaskScope; sessionId: string; turn: string }>();
  private readonly reminded = new Set<string>();
  private readonly locks = new Map<string, Promise<unknown>>();
  private handleFailure: ((signal: NodeFailureSignal) => Promise<void>) | undefined;

  /** 装配失败处置。恢复层经回调接入，应用层无需导入恢复模块。 */
  bindFailureHandler(handler: (signal: NodeFailureSignal) => Promise<void>): () => void {
    this.handleFailure = handler;
    return () => { if (this.handleFailure === handler) this.handleFailure = undefined; };
  }

  /** 房间停止操作与派发使用同一把锁，先落盘停止事实再执行原生动作。 */
  withSchedulingLock<Result>(roomId: string, work: () => Promise<Result>): Promise<Result> {
    return this.serialize(`schedule:${roomId}`, work);
  }

  constructor(private readonly options: RunCoordinatorOptions) {
    this.now = options.now ?? Date.now;
    this.newId = options.newId ?? randomUUID;
    this.replyReminderMs = options.replyReminderMs ?? REPLY_REMINDER_MS;
  }

  /** 按拓扑顺序一次写入所有工序，首工序字段仅供旧客户端定位。 */
  async startPipeline(input: StartPipelineInput): Promise<StartPipelineReceipt> {
    const room = this.options.ledger.get('rooms', input.roomId);
    if (!room || room.mode !== 'pipeline') throw new Error('房间不存在或不是流水线模式');
    const pipeline = this.options.ledger.get('pipelines', input.pipelineId);
    if (pipeline?.roomId !== room.roomId) throw new Error('流水线定义不属于当前房间');
    const order = validatePipeline(toTopologyPipeline(pipeline));
    // 工序 ID 也用于跨平台产物目录。只编码新运行，历史运行继续读取账本原 ID。
    const stepIds = new Map(order.map(nodeId => [nodeId, createHash('sha256')
      .update(JSON.stringify([input.runId, nodeId])).digest('hex').slice(0, 32)]));
    const at = this.now();
    await this.options.ledger.transaction(tx => {
      if (!tx.get('runs', input.runId)) {
        tx.put('runs', {
          runId: input.runId, roomId: room.roomId, mode: 'pipeline', status: 'running',
          configVersion: room.configSnapshot.configVersion, planVersion: 0, activeGateCount: 0,
          startedAt: at, updatedAt: at,
        }, 'missing');
      }
      const first = order[0] === undefined ? undefined : stepIds.get(order[0]);
      tx.put('pipeline_runs', {
        runId: input.runId, roomId: room.roomId, pipelineId: pipeline.pipelineId, status: 'running',
        params: input.params ?? {}, ...(first === undefined ? {} : { currentStepId: first }), startedAt: at, updatedAt: at,
      });
      for (const [nodeId, stepRunId] of stepIds) {
        tx.put('pipeline_steps', {
          stepRunId, runId: input.runId, nodeId,
          status: 'pending', attempt: 1, retryCount: 0, reworkCount: 0, lastEventSeq: room.lastEventSeq,
        }, 'missing');
      }
    });
    const firstStepId = stepIds.get(order[0] ?? '');
    if (firstStepId === undefined) throw new Error('流水线缺少首工序');
    await this.reconcile({ roomId: input.roomId, runId: input.runId });
    return { runId: input.runId, firstStepId, stepRunIds: [...stepIds.values()] };
  }

  /** 核对已提交事实并派发全部可执行任务或工序。 */
  reconcile(scope: TaskScope): Promise<ReconcileSummary> {
    return this.withSchedulingLock(scope.roomId, async () => {
      const snapshot = this.snapshot(scope);
      if (!snapshot || snapshot.room.status !== 'active' || !['pending', 'running', 'waiting_approval'].includes(snapshot.run.status)) {
        return { dispatched: [], reviewed: [] };
      }
      await this.ensureTurnOutcomes(snapshot);
      if (this.pipelineTurnEvidence(snapshot) && await this.finishPipeline(scope)) return { dispatched: [], reviewed: [] };
      await this.releaseFinishedTemporaryAgents(snapshot);
      const dispatched: DispatchReceipt[] = [];
      const reviewed: string[] = [];
      for (const subject of this.selectCandidates(snapshot)) {
        const outcome = await this.dispatchSubject(scope, subject);
        if (outcome.kind === 'dispatched') dispatched.push(outcome.receipt);
        if (outcome.kind === 'unavailable') reviewed.push(subject.type === 'task' ? subject.row.taskId : subject.row.stepRunId);
      }
      return { dispatched, reviewed };
    });
  }

  /** 用户继续后复查阻塞和失效执行，依赖或审批仍未通过时保持等待。 */
  async recoverReadiness(scope: TaskScope): Promise<void> {
    await this.withSchedulingLock(scope.roomId, async () => {
      const snapshot = this.snapshot(scope);
      if (!snapshot || snapshot.room.status !== 'active' || !['running', 'waiting_approval', 'pending'].includes(snapshot.run.status)) return;
      await this.ensureTurnOutcomes(snapshot);
      const statuses = snapshot.run.mode === 'pipeline' ? this.effectiveStepStatuses(snapshot) : this.effectiveTaskStatuses(snapshot);
      await this.options.ledger.transaction(tx => {
        const run = tx.get('runs', scope.runId);
        if (!run || !['running', 'waiting_approval', 'pending'].includes(run.status)) return;
        for (const subject of this.allSubjects(snapshot)) {
          const task = subject.type === 'task' ? tx.get('tasks', subject.row.taskId) : undefined;
          const step = subject.type === 'pipeline_step' ? tx.get('pipeline_steps', subject.row.stepRunId) : undefined;
          const row = task ?? step;
          if (!row || row.attempt !== subject.row.attempt || !['blocked', 'invalidated', 'ready'].includes(row.status)) continue;
          const approvalsSatisfied = !(row.blockedByApprovalIds?.length) && dependencyIds(subject, snapshot).every(id =>
            !snapshot.approvals.some(card => card.gateType === 'node_exit' && (card.taskId ?? card.pipelineStepId) === id &&
              (card.status === 'pending' || card.status === 'rejected') && this.findSubject(snapshot, id)?.row.attempt === card.attempt));
          const next = transitionTask(task ? taskState(task) : stepState(step!), {
            type: 'readiness_checked', dependenciesSatisfied: dependencyReleased(subject, snapshot, statuses), approvalsSatisfied,
          });
          if (!next || row.status === next.state.status) continue;
          const restart = row.status === 'invalidated' || (row.status === 'blocked' && row.claimedTurn !== undefined);
          const advance = restart && next.state.status === 'ready' ? transitionTask(next.state, {
            type: 'start_new_attempt', previousAttempt: row.attempt, attempt: row.attempt + 1,
          }) : undefined;
          if (task) {
            const changed = { ...task, status: next.state.status, updatedAt: this.now() };
            if (advance) { changed.attempt++; delete changed.claimedTurn; }
            tx.put('tasks', changed, task.taskVersion);
          } else if (step) {
            const changed = { ...step, status: next.state.status };
            if (advance) { changed.attempt++; delete changed.claimedTurn; }
            tx.put('pipeline_steps', changed);
          }
          if (advance) {
            tx.put('audit', {
              auditId: this.newId(), roomId: scope.roomId, actorId: 'orchestrator', action: 'recovery/dependencies-ready',
              targetType: subject.type, targetId: task?.taskId ?? step!.stepRunId, createdAt: this.now(),
              detail: { runId: scope.runId, previousAttempt: row.attempt, attempt: row.attempt + 1 },
            }, 'missing');
          }
        }
      });
    });
  }

  /** 领取回执是任务真正开工的唯一信号：写 running、claimedTurn 与开始检查点。 */
  async onInboxClaimed(input: InboxClaimedInput): Promise<{ claimed: readonly string[]; resumed: readonly string[] }> {
    if (this.options.ledger.get('rooms', input.roomId)?.mode === 'debate') {
      await this.options.debate?.onInboxClaimed(input);
      return { claimed: [], resumed: [] };
    }
    const scope = this.scopeFor(input);
    const snapshot = this.snapshot(scope);
    if (!snapshot || snapshot.room.status !== 'active' || !['pending', 'running', 'waiting_approval'].includes(snapshot.run.status)) {
      return { claimed: [], resumed: [] };
    }
    const agent = snapshot.agents.find(member => member.sessionId === input.sessionId);
    if (!agent) return { claimed: [], resumed: [] };
    const turn = String(input.turn);
    const rows = snapshot.mailbox.filter(row => row.targetId === agent.agentId && row.status === 'claimed' &&
      row.claimedTurn === turn && (input.messageId === undefined || row.messageId === input.messageId));
    const claimed: string[] = [];
    for (const message of rows.filter(row => row.kind === 'task_assign' && row.taskId !== undefined)) {
      const taskId = message.taskId;
      if (taskId === undefined) continue;
      const subject = this.findSubject(snapshot, taskId);
      if (!subject || subject.row.attempt !== (message.payload?.executionAttempt ?? 1)) continue;
      if (subject.type === 'task' && subject.row.execution === 'temporary-agent' &&
          (subject.row.assigneeId !== agent.agentId || subject.row.taskVersion !== message.taskVersion ||
            eligibleTarget(this.options.ledger, scope.roomId, agent.agentId)?.status !== 'active')) continue;
      if (subject.row.status !== 'assigned' && subject.row.status !== 'ready') continue;
      const at = this.now();
      const accepted = await this.options.ledger.transaction(tx => {
        if (subject.type === 'pipeline_step') {
          const graph = new ExecutionGraph(tx, scope);
          const current = graph.get(subject.row.stepRunId);
          if (!graph.isOpen || !current || current.row.attempt !== subject.row.attempt ||
              !['assigned', 'ready'].includes(current.row.status) || graph.assignee(current) !== agent.agentId ||
              graph.hasConcurrentStep(current) || !graph.dependenciesReleased(current)) return false;
        }
        this.claimSubject(tx, scope, agent, subject, turn, at);
        return true;
      });
      if (accepted) claimed.push(taskId);
    }
    const resumed = await this.resolveReplies(snapshot, agent, turn, rows);
    if (claimed.length > 0 || resumed.length > 0) await this.reconcile(scope);
    return { claimed, resumed };
  }

  /** 原生 turn/end 结算：缺结果时按已送达提问决定等待回复或待核验。 */
  async onTurnEnd(input: TurnEndInput): Promise<{ settled: readonly { subjectId: string; state: string }[] }> {
    const turn = String(input.turn);
    const room = this.options.ledger.get('rooms', input.roomId);
    if (room?.mode === 'debate') {
      await this.options.debate?.onTurnEnd(input);
      return { settled: [] };
    }
    if (room?.mode === 'roundtable') {
      if (room.status === 'active') {
        try {
          if (input.outcome === 'completed') await Promise.all([
            this.options.roundtable?.onTurnEnd(room.roomId, input.sessionId, turn),
            this.reportRoundtableTurn(room.roomId, input.sessionId, turn),
          ]);
        } finally {
          this.options.roundtableScheduling?.onTurnEnd(input);
        }
      }
      return { settled: [] };
    }
    const scope = this.scopeFor(input);
    this.turnOutcomes.set(`${input.sessionId}:${turn}`, input.outcome);
    const snapshot = this.snapshot(scope);
    if (!snapshot || snapshot.room.status !== 'active' || ['cancelled', 'archived'].includes(snapshot.run.status)) return { settled: [] };
    const agent = snapshot.agents.find(member => member.sessionId === input.sessionId);
    if (!agent) return { settled: [] };
    const settled: { subjectId: string; state: string }[] = [];
    for (const subject of this.subjectsForTurn(snapshot, agent.agentId, turn)) {
      const state = await this.settleSubject(scope, snapshot, subject, agent, turn, input.outcome, input.failure);
      if (state !== undefined) settled.push({ subjectId: subject.type === 'task' ? subject.row.taskId : subject.row.stepRunId, state });
    }
    await this.reconcile(scope);
    if (input.outcome === 'completed') await this.reportNodeCompletions(snapshot, agent, turn);
    return { settled };
  }

  private async reportRoundtableTurn(roomId: string, sessionId: string, turn: string): Promise<void> {
    const members = this.options.ledger.list('agents').filter(member =>
      member.roomId === roomId && member.inRoster && member.status === 'active');
    const root = members.find(member => member.parentAgentId === undefined);
    const speaker = members.find(member => member.sessionId === sessionId && member.lifecycle === 'resident');
    if (!root || !speaker || speaker.agentId === root.agentId) return;
    const input = this.options.readTurnInputSources?.(sessionId, turn).find(source => {
      if (source.kind !== 'multiagent-room') return false;
      if (source.broadcast === true && source.roomId === roomId && typeof source.originalMessageId === 'string') return true;
      if (source.from !== root.agentId || typeof source.messageId !== 'string') return false;
      const message = this.options.ledger.get('mailbox', source.messageId);
      return message?.roomId === roomId && message.senderSessionId === root.sessionId && message.targetId === speaker.agentId &&
        (message.kind === 'question' || message.kind === 'notice');
    });
    if (!input) return;
    await this.publishCompletion(root, speaker, turn, {
      content: `【圆桌回合完成】${speaker.name}已完成本轮发言。`,
      idempotencyKey: JSON.stringify(['roundtable/turn-completed', turn]),
    });
  }

  private async reportNodeCompletions(snapshot: RunSnapshot, agent: AgentRecord, turn: string): Promise<void> {
    if (snapshot.run.mode !== 'supervisor' && snapshot.run.mode !== 'pipeline') return;
    const root = snapshot.agents.find(member => member.parentAgentId === undefined && member.inRoster && member.status === 'active');
    if (!root || root.agentId === agent.agentId) return;
    for (const subject of this.allSubjects(snapshot)) {
      if (subject.row.status !== 'completed' || subject.row.completionSource === 'manual' ||
        subject.row.claimedTurn !== turn || subjectAssignee(subject, snapshot) !== agent.agentId) continue;
      const result = this.resultForTurn(snapshot, subject, agent.sessionId, turn);
      const version = subject.type === 'task' ? subject.row.taskVersion : 1;
      if (result?.payload?.status !== 'completed' || result.taskVersion !== version ||
        subject.row.outputDigest === undefined || result.payload.outputDigest !== subject.row.outputDigest) continue;
      const label = subject.type === 'task' ? `任务「${subject.row.title}」` : `工序「${subject.node.nodeId}」`;
      await this.publishCompletion(root, agent, turn, {
        runId: snapshot.run.runId,
        content: `【节点完成回执】${agent.name}已提交${label}的完成结果。\n${result.content.slice(0, 1000)}`,
        idempotencyKey: JSON.stringify(['node/result-completed', result.messageId]),
        correlationId: result.messageId,
      });
    }
  }

  private async publishCompletion(root: AgentRecord, member: AgentRecord, turn: string,
    notice: Pick<RoomPublishRequest, 'content' | 'idempotencyKey' | 'runId' | 'correlationId'>): Promise<void> {
    await this.options.bus.publish({
      ...notice, roomId: root.roomId, senderSessionId: member.sessionId, senderTurn: turn, to: root.agentId,
      actor: { source: 'system', actorId: 'orchestrator' }, kind: 'system_notice', deliveryIntent: 'progress',
      payload: { agentId: member.agentId, sessionId: member.sessionId, turn },
    });
  }

  /** 结果写入回调只触发核对；推进仍以已提交结果、收轮与审批三项为准。 */
  async onNodeResultCommitted(scope: TaskScope): Promise<ReconcileSummary> {
    return this.reconcile(scope);
  }

  /** 审批决定后重核下游阻塞与可派发任务。 */
  async onApprovalDecided(scope: TaskScope): Promise<ReconcileSummary> {
    const snapshot = this.snapshot(scope);
    if (this.handleFailure && snapshot?.room.status === 'active') {
      for (const subject of this.allSubjects(snapshot)) {
        if (subject.row.status !== 'needs_review' || subject.row.reviewReason !== 'rework_limit') continue;
        await this.handleFailure({ ...scope, kind: 'rework_limit', attempt: subject.row.attempt,
          subjectId: subject.type === 'task' ? subject.row.taskId : subject.row.stepRunId });
      }
    }
    return this.reconcile(scope);
  }

  /**
   * 主控主动收工前的复核：返回仍存在的待办原因，空数组表示可以结束本轮。
   * 只读判定，不改账本；调用方据此决定是否真的收轮。
   */
  pendingWorkForRoot(scope: TaskScope, agentId: string): readonly RootPendingReason[] {    const snapshot = this.snapshot(scope);
    if (!snapshot || snapshot.room.status !== 'active') return ['room_inactive'];
    if (!['pending', 'running', 'waiting_approval'].includes(snapshot.run.status)) return ['run_finished'];
    const root = snapshot.agents.find(member => member.agentId === agentId);
    if (!root || root.parentAgentId !== undefined) return ['not_root'];
    const reasons = new Set<RootPendingReason>();
    // 待决策审批：整场只能等用户，主控无事可做，但也算不上可以收工的业务待办。
    if (snapshot.approvals.some(card => card.status === 'pending')) reasons.add('awaiting_approval');
    // 已有可派发对象说明调度还有活要干，主控应先处理而不是收轮。
    if (this.selectCandidates(snapshot).length > 0) reasons.add('runnable_work');
    // 未结算的执行仍占用回合，主控不能提前收工。这里用原始状态判断，
    // 不套用 effective 状态：后者在缺收轮证据时把 completed 降级为 running，
    // 会让已经交完活的主控永远等不到可以收工的时刻。
    for (const subject of this.allSubjects(snapshot)) {
      if (subject.row.status === 'running' || subject.row.status === 'assigned' || subject.row.status === 'ready') {
        reasons.add('unsettled_execution');
        break;
      }
    }
    // 尚未答复的提问会让对方等下去，主控必须先处理。
    if (snapshot.mailbox.some(row => row.kind === 'question' && row.status !== 'completed' && row.status !== 'failed' &&
        (row.targetId ?? row.to) === agentId)) reasons.add('open_question');
    return [...reasons];
  }

  /** 主控收工：复核通过才写审计并返回成功，供工具决定是否结束本轮。 */
  async concludeRootTurn(scope: TaskScope, agentId: string, sessionId: string, turn: string):
    Promise<{ concluded: true } | { concluded: false; reasons: readonly RootPendingReason[] }> {
    return this.withSchedulingLock(scope.roomId, async () => {
      const reasons = this.pendingWorkForRoot(scope, agentId);
      if (reasons.length > 0) return { concluded: false as const, reasons };
      await this.options.ledger.transaction(tx => {
        // 审计编号按运行与回合固定，重复收工不会累积多条记录。
        const auditId = createHash('sha256').update(JSON.stringify(['run/root-concluded', scope.runId, turn])).digest('hex');
        if (tx.get('audit', auditId) !== undefined) return;
        tx.put('audit', {
          auditId, roomId: scope.roomId, actorId: agentId, action: 'run/root-concluded',
          targetType: 'run', targetId: scope.runId, createdAt: this.now(),
          detail: { sessionId, turn },
        }, 'missing');
      });
      return { concluded: true as const };
    });
  }

  /** 总线回执通知：提问送达后才可进入等待回复；派发目标失联时转待核验。 */
  async onDeliverySignal(signal: RoomDeliverySignal): Promise<void> {
    const message = signal.message;
    if (signal.kind === 'unknown-target' || signal.kind === 'needs_review' ||
        (signal.kind === 'alert' && signal.reason === 'dead_letter' && message.kind !== 'question')) {
      await this.reviewUnavailableMessage(message);
      return;
    }
    if ((signal.kind === 'inserted' || signal.kind === 'claimed' || signal.kind === 'discarded') && message.kind === 'question') {
      await this.resettlePendingQuestion(message);
      return;
    }
    if (signal.kind === 'alert' && signal.reason === 'dead_letter' && message.kind === 'question') {
      await this.resettlePendingQuestion(message);
      return;
    }
  }

  private async resettlePendingQuestion(message: MailboxRecord): Promise<void> {
    const pending = this.pendingTurnEnds.get(`${message.senderSessionId}:${message.senderTurn ?? ''}`);
    if (!pending) return;
    const snapshot = this.snapshot(pending.scope);
    if (!snapshot) return;
    const agent = snapshot.agents.find(member => member.sessionId === pending.sessionId);
    if (!agent) return;
    const subject = this.subjectsForTurn(snapshot, agent.agentId, pending.turn)[0];
    if (subject) await this.settleSubject(pending.scope, snapshot, subject, agent, pending.turn, 'completed');
    this.pendingTurnEnds.delete(`${pending.sessionId}:${pending.turn}`);
    await this.reconcile(pending.scope);
  }

  /** 扫描等待回复超时的任务和工序，只发提醒，不改变等待状态。 */
  async checkReplyWait(scope: TaskScope): Promise<number> {
    const snapshot = this.snapshot(scope);
    if (!snapshot) return 0;
    let reminded = 0;
    const at = this.now();
    for (const subject of this.allSubjects(snapshot)) {
      if (subject.row.status !== 'awaiting_reply' || subject.row.waitingSince === undefined) continue;
      const id = subject.type === 'task' ? subject.row.taskId : subject.row.stepRunId;
      const key = `${id}:${subject.row.waitingSince}`;
      if (at - subject.row.waitingSince < this.replyReminderMs || this.reminded.has(key)) continue;
      this.reminded.add(key);
      await this.options.ledger.transaction(tx => {
        tx.put('audit', {
          auditId: this.newId(), roomId: scope.roomId, actorId: 'system', action: 'task/reply-reminder',
          targetType: subject.type, targetId: id, createdAt: at,
          detail: { runId: scope.runId, waitingSince: subject.row.waitingSince ?? 0 },
        }, 'missing');
      });
      await this.notify({
        kind: 'reply_reminder', roomId: scope.roomId, runId: scope.runId, subjectId: id,
        recipients: ['root', 'user'], content: `「${id}」等待回复已超过 24 小时，请相关成员继续跟进`, createdAt: at,
      });
      reminded++;
    }
    return reminded;
  }

  /** 按 D30 判断临时执行者是否已到真正终局，保留待审、待返工与待核验实例。 */
  async releaseTemporary(scope: TaskScope, taskId: string): Promise<boolean> {
    return this.serialize(`release:${scope.roomId}:${scope.runId}:${taskId}`,
      () => this.releaseTemporaryInner(scope, taskId));
  }

  private async releaseTemporaryInner(scope: TaskScope, taskId: string): Promise<boolean> {
    const task = this.options.ledger.get('tasks', taskId);
    if (!task || task.roomId !== scope.roomId || task.runId !== scope.runId || task.execution !== 'temporary-agent') return false;
    if (!this.temporaryTerminal(task, scope)) return false;
    const member = task.assigneeId === undefined ? undefined : this.options.ledger.get('agents', task.assigneeId);
    if (!member || member.roomId !== scope.roomId || member.lifecycle !== 'temporary' || member.status === 'archived' ||
        (member.currentTaskId !== undefined && member.currentTaskId !== taskId)) return false;
    const at = this.now();
    const archived: AgentRecord = { ...member, status: 'archived', inRoster: false };
    delete archived.currentTaskId;
    await this.options.ledger.transaction(tx => {
      this.cancelPendingApprovals(tx, scope, taskId, 'temporary_agent_release', at);
      tx.put('agents', archived);
      tx.put('audit', {
        auditId: this.newId(), roomId: scope.roomId, actorId: 'orchestrator', action: 'temporary_agent/release',
        targetType: 'agent', targetId: member.agentId, createdAt: at, detail: { runId: scope.runId, taskId },
      }, 'missing');
    });
    await this.options.temporary?.archive(archived);
    await this.notify({
      kind: 'temporary_agent_released', roomId: scope.roomId, runId: scope.runId, subjectId: taskId,
      recipients: ['root', 'user'], content: `临时执行者「${member.name}」已释放并归档`, createdAt: at,
    });
    return true;
  }

  private temporaryTerminal(task: TaskRecord, scope: TaskScope): boolean {
    if (task.status === 'cancelled' || task.status === 'skipped') return true;
    if (task.status !== 'completed') return false;
    const approvals = this.options.ledger.list('approvals').filter(card => card.roomId === scope.roomId &&
      card.runId === scope.runId && card.gateType === 'node_exit' && card.taskId === task.taskId && card.attempt === task.attempt);
    return !approvals.some(card => card.status === 'pending' || card.status === 'rejected');
  }

  private async releaseFinishedTemporaryAgents(snapshot: RunSnapshot): Promise<void> {
    for (const task of snapshot.tasks.filter(row => row.execution === 'temporary-agent' && row.assigneeId !== undefined)) {
      if (task.status === 'completed' || task.status === 'cancelled' || task.status === 'skipped') {
        await this.releaseTemporaryInner({ roomId: snapshot.room.roomId, runId: snapshot.run.runId }, task.taskId);
      }
    }
  }

  private async dispatchSubject(scope: TaskScope, subject: SubjectRef): Promise<
    { kind: 'dispatched'; receipt: DispatchReceipt } | { kind: 'unavailable' } | { kind: 'skipped' }
  > {
    const current = this.options.ledger.get(subject.type === 'task' ? 'tasks' : 'pipeline_steps',
      subject.type === 'task' ? subject.row.taskId : subject.row.stepRunId);
    if (!current) return { kind: 'skipped' };
    let fresh: SubjectRef = subject.type === 'task'
      ? { type: 'task', row: current as TaskRecord }
      : { type: 'pipeline_step', row: current as PipelineStepRecord, node: subject.node };
    if (!['pending', 'ready', 'assigned'].includes(fresh.row.status)) return { kind: 'skipped' };
    if ((fresh.row.blockedByApprovalIds?.length ?? 0) > 0) return { kind: 'skipped' };
    const snapshot = this.snapshot(scope);
    if (!snapshot) return { kind: 'skipped' };
    const ledger = this.options.ledger;
    if (subject.type === 'pipeline_step') {
      // 同批中前一个 publish 可能经过异步投递，重新核对运行、当前轮次及所有分支。
      if (snapshot.room.status !== 'active' || !['pending', 'running', 'waiting_approval'].includes(snapshot.run.status) ||
          fresh.row.attempt !== subject.row.attempt || !this.selectCandidates(snapshot).some(item =>
            item.type === 'pipeline_step' && item.row.stepRunId === subject.row.stepRunId)) return { kind: 'skipped' };
    }
    // 旧账本没有产物索引，继续沿用原交接规则。只对当前依赖版本复核归档及内容对象。
    const dependencies = dependencyIds(fresh, snapshot);
    if (dependencies.length) {
      const registered = ledger.list('artifacts').filter(row => row.roomId === scope.roomId && row.runId === scope.runId &&
        dependencies.includes(row.subjectId) && row.subjectType === fresh.type);
      if (registered.length || fresh.type === 'pipeline_step') {
        const graph = new ExecutionGraph(ledger, scope);
        for (const id of dependencies) {
          const prior = graph.get(id);
          if (!prior || prior.row.status !== 'completed') continue;
          // 只有清单、没有文件的工序不会产生文件索引，也必须在合流前验证归档。
          const archived = prior.type === 'pipeline_step' && prior.row.outputRef?.includes('/history/pipeline_step/');
          if (!archived && !registered.some(row => row.subjectId === id && row.attempt === prior.row.attempt)) continue;
          if (!verifyArchivedOutput(graph, prior)) {
            await this.markDispatchReview(scope, fresh, 'artifact_integrity');
            return { kind: 'unavailable' };
          }
        }
      }
    }
    let agentId = subjectAssignee(fresh, snapshot);
    const root = snapshot.agents.find(member => member.parentAgentId === undefined && member.inRoster);
    let senderSessionId = root?.sessionId ?? scope.roomId;
    const temporary = fresh.type === 'task' && fresh.row.execution === 'temporary-agent';
    if (fresh.type === 'task' && temporary) {
      const ensured = await this.ensureTemporaryAgent(scope, fresh.row);
      const updated = ledger.get('tasks', fresh.row.taskId);
      if (!updated || !['pending', 'ready', 'assigned'].includes(updated.status) || updated.blockedByApprovalIds?.length) {
        return { kind: 'skipped' };
      }
      fresh = { type: 'task', row: updated };
      agentId = ensured?.agentId;
      const parentId = updated.temporaryParentAgentId ?? root?.agentId;
      const parent = parentId === undefined ? undefined : eligibleTarget(ledger, scope.roomId, parentId);
      if (!ensured || parent?.status !== 'active' || ensured.parentAgentId !== parent.agentId) {
        await this.markDispatchReview(scope, fresh, 'temporary_executor_unavailable');
        return { kind: 'unavailable' };
      }
      senderSessionId = parent.sessionId;
    }
    if (agentId === undefined) return { kind: 'skipped' };
    const agent = eligibleTarget(ledger, scope.roomId, agentId);
    if (agent?.status === 'creating') return { kind: 'skipped' };
    if (!agent || (agent.status !== 'active' && !(temporary && agent.status === 'orphaned'))) {
      await this.markDispatchReview(scope, fresh, agent ? 'assignee_unavailable' : 'assignee_missing');
      return { kind: 'unavailable' };
    }
    await this.transitionToAssigned(scope, fresh);
    try {
      const receipt = await this.options.bus.publish(this.assignmentRequest(scope, snapshot, fresh, agentId, senderSessionId));
      return { kind: 'dispatched', receipt: { subjectId: fresh.type === 'task' ? fresh.row.taskId : fresh.row.stepRunId,
        agentId, messageId: receipt.messageId } };
    } catch (error) {
      if (!temporary) throw error;
      await this.markDispatchReview(scope, fresh, 'temporary_dispatch_failed');
      return { kind: 'unavailable' };
    }
  }

  private assignmentRequest(scope: TaskScope, snapshot: RunSnapshot, subject: SubjectRef, agentId: string,
    senderSessionId: string): RoomPublishRequest {
    if (subject.type === 'task') {
      return {
        roomId: scope.roomId, runId: scope.runId, actor: { source: 'system', actorId: 'orchestrator' },
        senderSessionId, to: agentId, kind: 'task_assign',
        content: subject.row.objective,
        payload: {
          title: subject.row.title, acceptance: [...subject.row.acceptance], writeScope: [...subject.row.writeScope],
          executionAttempt: subject.row.attempt,
        },
        taskId: subject.row.taskId, taskVersion: subject.row.taskVersion, executionAttempt: subject.row.attempt,
        idempotencyKey: `dispatch:${scope.roomId}:${scope.runId}:${subject.row.taskId}:${subject.row.taskVersion}:${subject.row.attempt}`,
        deliveryIntent: 'dispatch',
      };
    }
    const stepId = subject.row.stepRunId;
    const objective = typeof subject.node.outputContract.objective === 'string'
      ? subject.node.outputContract.objective : `执行工序 ${subject.node.nodeId}`;
    const inputs = pipelineInputs(snapshot.pipeline!, snapshot.steps, subject.node.nodeId);
    const upstream = inputs.multiple ? { upstreamManifests: inputs.refs } : { upstreamManifest: inputs.refs[0] };
    const manifest = `${artifactDirectory(scope.runId, stepId, subject.node.nodeId)}/manifest.json`;
    return {
      roomId: scope.roomId, runId: scope.runId, actor: { source: 'system', actorId: 'orchestrator' },
      senderSessionId, to: agentId, kind: 'task_assign',
      content: `${objective}\n${JSON.stringify({ taskId: stepId, attempt: subject.row.attempt, nodeId: subject.node.nodeId,
        runId: scope.runId, params: snapshot.pipelineRun?.params ?? {}, manifest, ...upstream })}`,
      payload: {
        title: subject.node.nodeId, acceptance: [subject.node.completionCriteria], writeScope: [],
        executionAttempt: subject.row.attempt, stepRunId: stepId,
      },
      taskId: stepId, taskVersion: 1, executionAttempt: subject.row.attempt,
      idempotencyKey: `dispatch:${scope.roomId}:${scope.runId}:${stepId}:1:${subject.row.attempt}`,
      deliveryIntent: 'dispatch',
    };
  }

  private async transitionToAssigned(scope: TaskScope, subject: SubjectRef): Promise<void> {
    if (subject.row.status === 'assigned') return;
    await this.options.ledger.transaction(tx => {
      const current = subject.type === 'task' ? tx.get('tasks', subject.row.taskId) : tx.get('pipeline_steps', subject.row.stepRunId);
      if (!current || current.status === 'assigned' || current.status === 'running') return;
      const next = transitionTask(subject.type === 'task' ? taskState(current as TaskRecord) : stepState(current as PipelineStepRecord),
        { type: 'assign' });
      if (!next) return;
      if (subject.type === 'task') {
        tx.put('tasks', { ...(current as TaskRecord), status: next.state.status, updatedAt: this.now() }, (current as TaskRecord).taskVersion);
      } else {
        tx.put('pipeline_steps', { ...(current as PipelineStepRecord), status: next.state.status });
      }
    });
  }

  private async ensureTemporaryAgent(scope: TaskScope, task: TaskRecord): Promise<AgentRecord | undefined> {
    const lockKey = `temporary:${scope.roomId}:${scope.runId}:${task.taskId}`;
    return this.serialize(lockKey, async () => {
      if (task.assigneeId !== undefined) {
        const existing = eligibleTarget(this.options.ledger, scope.roomId, task.assigneeId);
        return existing?.lifecycle === 'temporary' && existing.currentTaskId === task.taskId ? existing : undefined;
      }
      const port = this.options.temporary;
      if (!port) return undefined;
      const room = this.options.ledger.get('rooms', scope.roomId);
      if (!room) return undefined;
      const agents = this.options.ledger.list('agents').filter(member => member.roomId === scope.roomId);
      const root = agents.find(member => member.parentAgentId === undefined && member.inRoster);
      if (!root) return undefined;
      const parent = task.temporaryParentAgentId === undefined ? root
        : agents.find(member => member.agentId === task.temporaryParentAgentId);
      if (parent?.lifecycle !== 'resident' || !parent.inRoster || parent.status !== 'active') return undefined;
      const existing = agents.find(member => member.lifecycle === 'temporary' && member.currentTaskId === task.taskId);
      if (existing) return existing.status === 'creating' ? existing : undefined;
      const agentId = this.newId();
      const role = task.temporaryRoleTemplateId === undefined ? undefined : room.configSnapshot.members?.find(item =>
        item.promptProfile?.templateId === task.temporaryRoleTemplateId);
      const prompt = task.temporaryRolePrompt ?? role?.promptProfile?.rolePrompt ?? `执行任务「${task.title}」`;
      const model = room.configSnapshot.model ?? root;
      const member: AgentRecord = {
        agentId, sessionId: agentId, roomId: scope.roomId, name: `${task.title}执行者`, role: role?.role ?? task.temporaryRoleTemplateId ?? 'temporary',
        lifecycle: 'temporary', inRoster: false, status: 'creating', promptProfile: { rolePrompt: prompt },
        provider: model.provider, model: model.model, tools: { deny: ['bash', 'write'], allowTemporaryOverride: false },
        skills: [...(task.temporaryRoleSkills ?? role?.skills ?? [])], exitGate: 'none',
        parentAgentId: parent.agentId, currentTaskId: task.taskId,
      };
      await this.options.ledger.transaction(tx => tx.put('agents', member, 'missing'));
      try {
        await port.create(member, parent);
      } catch {
        await this.archiveUnboundTemporary(member);
        return undefined;
      }
      const active = await this.activateTemporary(scope, task, member);
      if (!active) {
        await this.archiveUnboundTemporary(member);
        await port.archive(member);
      }
      return active;
    });
  }

  private archiveUnboundTemporary(member: AgentRecord): Promise<void> {
    return this.options.ledger.transaction(tx => {
      const stored = tx.get('agents', member.agentId);
      if (stored?.status !== 'creating') return;
      const archived: AgentRecord = { ...stored, status: 'archived' };
      delete archived.currentTaskId;
      tx.put('agents', archived);
    });
  }

  private async activateTemporary(scope: TaskScope, task: TaskRecord, member: AgentRecord): Promise<AgentRecord | undefined> {
    const at = this.now();
    return this.options.ledger.transaction(tx => {
      const storedTask = tx.get('tasks', task.taskId);
      const storedMember = tx.get('agents', member.agentId);
      if (!storedTask || storedMember?.status !== 'creating' || storedTask.assigneeId !== undefined ||
          storedTask.attempt !== task.attempt || storedTask.blockedByApprovalIds?.length ||
          tx.get('rooms', scope.roomId)?.status !== 'active') return undefined;
      const assigned = transitionTask(taskState(storedTask), { type: 'assign' });
      if (!assigned) return undefined;
      const active: AgentRecord = { ...storedMember, status: 'active' };
      tx.put('tasks', { ...storedTask, assigneeId: active.agentId, status: assigned.state.status, updatedAt: at }, storedTask.taskVersion);
      tx.put('agents', active);
      tx.put('audit', {
        auditId: this.newId(), roomId: scope.roomId, actorId: 'orchestrator', action: 'temporary_agent/create',
        targetType: 'task', targetId: task.taskId, createdAt: at,
        detail: { runId: scope.runId, agentId: member.agentId, parentAgentId: member.parentAgentId ?? '' },
      }, 'missing');
      return active;
    });
  }

  private async markDispatchReview(scope: TaskScope, subject: SubjectRef, reason: string): Promise<void> {
    const id = subject.type === 'task' ? subject.row.taskId : subject.row.stepRunId;
    const at = this.now();
    const snapshot = this.snapshot(scope);
    const reviewReason = reason === 'artifact_integrity' ? 'artifact_integrity' : 'assignee_unavailable';
    const assignee = snapshot === undefined ? undefined : subjectAssignee(subject, snapshot);
    await this.options.ledger.transaction(tx => {
      if (subject.type === 'task') {
        const current = tx.get('tasks', id);
        if (!current || ['completed', 'failed', 'cancelled', 'skipped', 'needs_review', 'invalidated'].includes(current.status)) return;
        const next = transitionTask(taskState(current), { type: 'review_required' });
        if (!next) return;
        tx.put('tasks', { ...current, status: next.state.status, reviewReason, updatedAt: at }, current.taskVersion);
        this.stageCheckpoint(tx, scope, subject, 'needs_review', at);
      } else {
        const current = tx.get('pipeline_steps', id);
        if (!current || ['completed', 'failed', 'cancelled', 'skipped', 'needs_review', 'invalidated'].includes(current.status)) return;
        const next = transitionTask(stepState(current), { type: 'review_required' });
        if (!next) return;
        tx.put('pipeline_steps', { ...current, status: next.state.status, reviewReason });
        this.stageCheckpoint(tx, scope, subject, 'needs_review', at);
        const run = tx.get('runs', scope.runId);
        if (run && !new ExecutionGraph(tx, scope).hasRunnableWork()) {
          const nextStatus = transitionRun(run.status, { type: 'require_review' }) ?? run.status;
          tx.put('runs', { ...run, status: nextStatus, updatedAt: at }, run.planVersion);
          const extension = tx.get('pipeline_runs', scope.runId);
          if (extension) tx.put('pipeline_runs', { ...extension, status: nextStatus, updatedAt: at });
        }
      }
      tx.put('audit', {
        auditId: this.newId(), roomId: scope.roomId, actorId: 'orchestrator', action: reviewReason === 'artifact_integrity' ? 'dispatch/artifact-integrity' : 'dispatch/assignee-unavailable',
        targetType: subject.type, targetId: id, createdAt: at,
        detail: { runId: scope.runId, reason, assigneeId: assignee ?? '' },
      }, 'missing');
    });
    await this.notify({
      kind: reviewReason, roomId: scope.roomId, runId: scope.runId, subjectId: id, recipients: ['root', 'user'],
      content: reviewReason === 'artifact_integrity' ? `「${id}」的上游产物完整性校验失败，已转待核验` : `「${id}」的执行者不可用，已转待核验，请处理`, createdAt: at,
    });
  }

  private async reviewUnavailableMessage(message: MailboxRecord): Promise<void> {
    if (message.taskId === undefined || message.roomId === undefined) return;
    const run = message.runId === undefined ? undefined : this.options.ledger.get('runs', message.runId);
    if (!run) return;
    const scope = { roomId: message.roomId, runId: run.runId };
    const snapshot = this.snapshot(scope);
    if (!snapshot) return;
    const subject = this.findSubject(snapshot, message.taskId);
    if (!subject) return;
    if (subject.type === 'task' && subject.row.execution === 'temporary-agent' && message.kind === 'task_assign' &&
        (message.targetId !== subject.row.assigneeId || message.taskVersion !== subject.row.taskVersion ||
          (message.payload?.executionAttempt ?? 1) !== subject.row.attempt)) return;
    await this.markDispatchReview(scope, subject, 'assignee_unavailable');
  }

  private claimSubject(tx: Parameters<Parameters<RunLedger['transaction']>[0]>[0], scope: TaskScope,
    agent: AgentRecord, subject: SubjectRef, turn: string, at: number): void {
    const current = subject.type === 'task' ? tx.get('tasks', subject.row.taskId) : tx.get('pipeline_steps', subject.row.stepRunId);
    if (!current) return;
    let state = subject.type === 'task' ? taskState(current as TaskRecord) : stepState(current as PipelineStepRecord);
    if (state.status === 'ready') {
      const assigned = transitionTask(state, { type: 'assign' });
      if (assigned) state = assigned.state;
    }
    const claimed = transitionTask(state, { type: 'claim', turnId: turn });
    if (!claimed) return;
    const at2 = this.now();
    if (subject.type === 'task') {
      tx.put('tasks', { ...(current as TaskRecord), status: claimed.state.status, claimedTurn: turn, updatedAt: at2 }, (current as TaskRecord).taskVersion);
    } else {
      tx.put('pipeline_steps', { ...(current as PipelineStepRecord), status: claimed.state.status, claimedTurn: turn });
    }
    tx.put('agents', { ...agent, currentTaskId: subject.type === 'task' ? subject.row.taskId : subject.row.stepRunId });
    let inputDigest: string | undefined;
    try { inputDigest = this.options.tasks.readExecutionInputDigest(scope, subject.type === 'task' ? subject.row.taskId : subject.row.stepRunId); }
    catch { inputDigest = undefined; }
    this.stageCheckpoint(tx, scope, { ...subject, row: { ...subject.row, status: claimed.state.status } } as SubjectRef, 'running', at2,
      { ...(inputDigest === undefined ? {} : { inputDigest }) });
    tx.put('audit', {
      auditId: this.newId(), roomId: scope.roomId, actorId: agent.agentId, action: subject.type === 'task' ? 'task/claim' : 'step/claim',
      targetType: subject.type, targetId: subject.type === 'task' ? subject.row.taskId : subject.row.stepRunId, createdAt: at2,
      detail: { runId: scope.runId, turn, attempt: subject.row.attempt },
    }, 'missing');
  }

  private stageCheckpoint(tx: Parameters<Parameters<RunLedger['transaction']>[0]>[0], scope: TaskScope, subject: SubjectRef,
    status: CheckpointRecord['status'], at: number, extra: Partial<CheckpointRecord> = {}): CheckpointRecord | undefined {
    const current = tx.list('checkpoints').filter(row => row.runId === scope.runId && row.subjectType === subject.type &&
      row.subjectId === (subject.type === 'task' ? subject.row.taskId : subject.row.stepRunId) && row.attempt === subject.row.attempt)
      .sort((left, right) => right.lastEventSeq - left.lastEventSeq || right.createdAt - left.createdAt)[0];
    const nextStatus = transitionCheckpoint(current?.status, status);
    if (!nextStatus) return undefined;
    const room = tx.get('rooms', scope.roomId);
    const checkpoint: CheckpointRecord = {
      ...(current ?? {
        checkpointId: this.newId(), runId: scope.runId, subjectType: subject.type,
        subjectId: subject.type === 'task' ? subject.row.taskId : subject.row.stepRunId,
        attempt: subject.row.attempt, lastEventSeq: room?.lastEventSeq ?? 0, createdAt: at,
      }),
      status: nextStatus,
      ...extra,
    };
    return tx.put('checkpoints', checkpoint, current ? undefined : 'missing');
  }

  private resultForTurn(snapshot: RunSnapshot, subject: SubjectRef, sessionId: string, turn: string): MailboxRecord | undefined {
    const id = subject.type === 'task' ? subject.row.taskId : subject.row.stepRunId;
    return snapshot.mailbox.find(row => row.kind === 'node_result' && row.taskId === id && row.attempt === subject.row.attempt &&
      row.senderSessionId === sessionId && row.senderTurn === turn && row.status === 'completed');
  }

  private async settleSubject(scope: TaskScope, snapshot: RunSnapshot, subject: SubjectRef, agent: AgentRecord,
    turn: string, outcome: SessionTurnOutcome, failure?: TurnEndInput['failure']): Promise<string | undefined> {
    const id = subject.type === 'task' ? subject.row.taskId : subject.row.stepRunId;
    const result = this.resultForTurn(snapshot, subject, agent.sessionId, turn);
    const kind = failure ?? (subject.row.status === 'blocked' ? 'blocked'
      : outcome === 'interrupted' ? 'interrupted'
        : outcome !== 'completed' || subject.row.status === 'failed' ? 'ordinary_error' : undefined);
    if (this.handleFailure && kind && (!result || subject.row.status === 'blocked' || subject.row.status === 'failed')) {
      await this.handleFailure({ ...scope, subjectId: id, attempt: subject.row.attempt, kind, turn });
      return this.options.ledger.get(subject.type === 'task' ? 'tasks' : 'pipeline_steps', id)?.status;
    }
    if (result) return undefined;
    const at = this.now();
    if (outcome !== 'completed') {
      await this.options.ledger.transaction(tx => {
        const current = subject.type === 'task' ? tx.get('tasks', id) : tx.get('pipeline_steps', id);
        if (!current || current.status !== 'running') return;
        const next = transitionTask(subject.type === 'task' ? taskState(current as TaskRecord) : stepState(current as PipelineStepRecord),
          { type: 'review_required' });
        if (!next) return;
        if (subject.type === 'task') {
          tx.put('tasks', { ...(current as TaskRecord), status: next.state.status, reviewReason: `turn_${outcome}`, updatedAt: at },
            (current as TaskRecord).taskVersion);
        } else {
          tx.put('pipeline_steps', { ...(current as PipelineStepRecord), status: next.state.status, reviewReason: `turn_${outcome}` });
        }
        this.stageCheckpoint(tx, scope, subject, 'needs_review', at);
      });
      await this.notify({
        kind: 'turn_failed', roomId: scope.roomId, runId: scope.runId, subjectId: id, recipients: ['root', 'user'],
        content: `「${id}」的模型回合异常结束（${outcome}），已转待核验`, createdAt: at,
      });
      return 'needs_review';
    }
    const questions = snapshot.mailbox.filter(row => row.kind === 'question' && row.roomId === scope.roomId &&
      row.senderSessionId === agent.sessionId && row.senderTurn === turn);
    const qualifying = questions.filter(row => row.status === 'delivered' || row.status === 'claimed');
    const pending = questions.filter(row => row.status === 'queued' || row.status === 'delivering' || row.status === 'suspended');
    if (qualifying.length === 0 && pending.length > 0) {
      this.pendingTurnEnds.set(`${agent.sessionId}:${turn}`, { scope, sessionId: agent.sessionId, turn });
      return 'pending_receipt';
    }
    await this.options.ledger.transaction(tx => {
      const current = subject.type === 'task' ? tx.get('tasks', id) : tx.get('pipeline_steps', id);
      if (!current || current.status !== 'running') return;
      if (qualifying.length > 0) {
        const next = transitionTask(subject.type === 'task' ? taskState(current as TaskRecord) : stepState(current as PipelineStepRecord), {
          type: 'turn_ended', turnId: turn, outcome: 'completed', hasNodeResult: false,
          questions: qualifying.map(row => ({ id: row.messageId, status: row.status })), now: at,
        });
        if (!next || next.state.status !== 'awaiting_reply') return;
        if (subject.type === 'task') {
          tx.put('tasks', { ...(current as TaskRecord), status: 'awaiting_reply',
            pendingQuestionIds: [...next.state.pendingQuestionIds], waitingSince: next.state.waitingSince, updatedAt: at },
          (current as TaskRecord).taskVersion);
        } else {
          tx.put('pipeline_steps', { ...(current as PipelineStepRecord), status: 'awaiting_reply',
            pendingQuestionIds: [...next.state.pendingQuestionIds], waitingSince: next.state.waitingSince });
        }
        this.stageCheckpoint(tx, scope, subject, 'awaiting_reply', at);
      } else {
        const next = transitionTask(subject.type === 'task' ? taskState(current as TaskRecord) : stepState(current as PipelineStepRecord),
          { type: 'review_required' });
        if (!next) return;
        if (subject.type === 'task') {
          tx.put('tasks', { ...(current as TaskRecord), status: next.state.status, reviewReason: 'missing_result', updatedAt: at },
            (current as TaskRecord).taskVersion);
        } else {
          tx.put('pipeline_steps', { ...(current as PipelineStepRecord), status: next.state.status, reviewReason: 'missing_result' });
        }
        this.stageCheckpoint(tx, scope, subject, 'needs_review', at);
      }
    });
    return qualifying.length > 0 ? 'awaiting_reply' : 'needs_review';
  }

  private async resolveReplies(snapshot: RunSnapshot, agent: AgentRecord, turn: string, rows: readonly MailboxRecord[]): Promise<readonly string[]> {
    const resumed: string[] = [];
    const scope = { roomId: snapshot.room.roomId, runId: snapshot.run.runId };
    for (const subject of this.allSubjects(snapshot)) {
      if (subject.row.status !== 'awaiting_reply') continue;
      const id = subject.type === 'task' ? subject.row.taskId : subject.row.stepRunId;
      const pending = subject.row.pendingQuestionIds ?? [];
      const answered = rows.filter(row => row.correlationId !== undefined && pending.includes(row.correlationId)).map(row => row.correlationId!);
      if (answered.length === 0) continue;
      await this.options.ledger.transaction(tx => {
        const current = subject.type === 'task' ? tx.get('tasks', id) : tx.get('pipeline_steps', id);
        if (!current || current.status !== 'awaiting_reply') return;
        let state: TaskState = subject.type === 'task' ? taskState(current as TaskRecord) : stepState(current as PipelineStepRecord);
        for (const questionId of new Set(answered)) {
          const next = transitionTask(state, { type: 'reply_claimed', questionId, turnId: turn });
          if (next) state = next.state;
        }
        if (subject.type === 'task') {
          const nextTask: TaskRecord = { ...(current as TaskRecord), status: state.status, updatedAt: this.now() };
          if (state.status === 'running') nextTask.claimedTurn = turn;
          if (state.status === 'awaiting_reply') nextTask.pendingQuestionIds = [...state.pendingQuestionIds];
          else delete nextTask.pendingQuestionIds;
          tx.put('tasks', nextTask, (current as TaskRecord).taskVersion);
        } else {
          const nextStep: PipelineStepRecord = { ...(current as PipelineStepRecord), status: state.status };
          if (state.status === 'running') nextStep.claimedTurn = turn;
          if (state.status === 'awaiting_reply') nextStep.pendingQuestionIds = [...state.pendingQuestionIds];
          else delete nextStep.pendingQuestionIds;
          tx.put('pipeline_steps', nextStep);
        }
        this.stageCheckpoint(tx, scope, subject, state.status === 'running' ? 'running' : 'awaiting_reply', this.now());
        void agent;
      });
      if (!resumed.includes(id)) resumed.push(id);
    }
    return resumed;
  }

  private selectCandidates(snapshot: RunSnapshot): readonly SubjectRef[] {
    if (snapshot.run.mode === 'supervisor') {
      const engine = new TopologyEngine('supervisor');
      engine.init(topologyAgents(snapshot.agents), {});
      const runnable = engine.selectRunnableTasks(this.topologyContext(snapshot));
      const byId = new Map(snapshot.tasks.map(task => [task.taskId, task]));
      const result: SubjectRef[] = runnable.flatMap(id => {
        const row = byId.get(id);
        return row ? [{ type: 'task' as const, row }] : [];
      });
      const effective = this.effectiveTaskStatuses(snapshot);
      for (const task of snapshot.tasks) {
        // 未指派的常驻任务等待用户或主管指派，不属于已绑定目标失联。
        if (task.assigneeId === undefined || task.execution === 'temporary-agent' || task.status === 'running' || task.status === 'completed' ||
            task.status === 'failed' || task.status === 'needs_review' || task.status === 'cancelled' || task.status === 'skipped') continue;
        if (!this.visibleTask(snapshot, task) || !dependencyReleased({ type: 'task', row: task }, snapshot, effective)) continue;
        if ((task.blockedByApprovalIds?.length ?? 0) > 0) continue;
        if (!result.some(item => item.type === 'task' && item.row.taskId === task.taskId)) {
          const assignee = snapshot.agents.find(agent => agent.agentId === task.assigneeId);
          if (assignee === undefined || assignee.status !== 'active' || !assignee.inRoster || assignee.lifecycle !== 'resident') {
            result.push({ type: 'task', row: task });
          }
        }
      }
      for (const task of snapshot.tasks) {
        if (task.execution !== 'temporary-agent' || task.status === 'running' || task.status === 'completed' ||
            task.status === 'failed' || task.status === 'needs_review' || task.status === 'cancelled' || task.status === 'skipped') continue;
        if (!this.visibleTask(snapshot, task) || !dependencyReleased({ type: 'task', row: task }, snapshot, effective)) continue;
        if ((task.blockedByApprovalIds?.length ?? 0) > 0) continue;
        if (!result.some(item => item.type === 'task' && item.row.taskId === task.taskId)) result.push({ type: 'task', row: task });
      }
      return result;
    }
    if (snapshot.run.mode === 'pipeline' && snapshot.pipeline) {
      const pipeline = snapshot.pipeline;
      const graph = new ExecutionGraph(this.options.ledger, { roomId: snapshot.room.roomId, runId: snapshot.run.runId });
      const effective = this.effectiveStepStatuses(snapshot);
      const steps = snapshot.steps.map(step => ({ ...step, status: effective.get(step.stepRunId) ?? step.status }));
      const occupied = new Set(snapshot.approvals.filter(row => row.gateType === 'node_exit' && row.status === 'pending')
        .map(row => row.subjectId));
      // 已指派而未发布是可恢复窗口。先为它保留成员，再按拓扑顺序选择其余工序。
      const reserved = new Map<string, string>();
      for (const step of steps) {
        const agent = pipeline.agentBindings[step.nodeId];
        if (!agent) continue;
        if (step.status === 'running' || step.status === 'awaiting_reply') occupied.add(agent);
        if (step.status === 'assigned') {
          reserved.set(agent, step.stepRunId);
          if (snapshot.mailbox.some(row => row.kind === 'task_assign' && row.taskId === step.stepRunId &&
              row.targetId === agent && (row.payload?.executionAttempt ?? 1) === step.attempt)) occupied.add(agent);
        }
      }
      const candidates: SubjectRef[] = [];
      for (const id of pipelineCandidates(toTopologyPipeline(pipeline), steps)) {
        const row = snapshot.steps.find(item => item.nodeId === id);
        const node = pipeline.nodes.find(item => item.nodeId === id);
        const agent = pipeline.agentBindings[id];
        if (!row || !node || !agent || occupied.has(agent) || (reserved.has(agent) && reserved.get(agent) !== row.stepRunId)) continue;
        const subject = graph.get(row.stepRunId);
        if (!subject || !graph.dependenciesReleased(subject)) continue;
        // 失联的成员仍进入派发检查，由统一路径转为待核验。
        candidates.push({ type: 'pipeline_step', row, node });
        occupied.add(agent);
      }
      return candidates;
    }
    return [];
  }

  private topologyContext(snapshot: RunSnapshot): TopologyContext {
    const tasks: TopologyTask[] = snapshot.tasks.filter(task => this.visibleTask(snapshot, task)).map(task => ({
      taskId: task.taskId, title: task.title, objective: task.objective, ...(task.parentTaskId === undefined ? {} : { parentTaskId: task.parentTaskId }),
      ...(task.assigneeId === undefined ? {} : { assigneeId: task.assigneeId }),
      status: this.effectiveTaskStatuses(snapshot).get(task.taskId) ?? task.status,
      dependsOn: [...task.dependsOn], writeScope: [...task.writeScope], attempt: task.attempt, taskVersion: task.taskVersion,
      priority: task.priority, ...(task.blockedByApprovalIds === undefined ? {} : { blockedByApprovalIds: task.blockedByApprovalIds }),
      ...(task.artifactRef === undefined ? {} : { artifactRef: task.artifactRef }), acceptance: [...task.acceptance],
    }));
    const steps: TopologyStep[] = snapshot.steps.map(step => ({
      stepRunId: step.stepRunId, nodeId: step.nodeId, status: this.effectiveStepStatuses(snapshot).get(step.stepRunId) ?? step.status,
      attempt: step.attempt, ...(step.inputRef === undefined ? {} : { inputRef: step.inputRef }),
      ...(step.outputRef === undefined ? {} : { outputRef: step.outputRef }),
    }));
    const approvals: TopologyApproval[] = snapshot.approvals.map(approval => ({
      approvalId: approval.approvalId, gateType: approval.gateType, subjectId: approval.subjectId, status: approval.status,
      ...(approval.taskId === undefined ? {} : { taskId: approval.taskId }),
      ...(approval.pipelineStepId === undefined ? {} : { pipelineStepId: approval.pipelineStepId }),
    }));
    const reports: TopologyReport[] = snapshot.reports.map(report => ({
      reportId: report.reportId, fromAgentId: report.fromAgentId, toAgentId: report.toAgentId,
      ...(report.taskId === undefined ? {} : { taskId: report.taskId }), summary: report.summary,
    }));
    return {
      agents: topologyAgents(snapshot.agents), tasks, approvals, reports, steps,
      ...(snapshot.pipeline === undefined ? {} : { pipeline: toTopologyPipeline(snapshot.pipeline) }),
      ...(snapshot.pipelineRun?.currentStepId === undefined ? {} : { currentStepId: snapshot.pipelineRun.currentStepId }),
    };
  }

  private effectiveTaskStatuses(snapshot: RunSnapshot): Map<string, TaskStatus> {
    const statuses = new Map<string, TaskStatus>();
    for (const task of snapshot.tasks) {
      let status = task.status;
      if (status === 'pending' && task.assigneeId !== undefined) status = 'assigned';
      if (status === 'completed' && task.completionSource !== 'manual') {
        const agent = snapshot.agents.find(member => member.agentId === task.assigneeId);
        if (!agent || !this.isTurnEnded(agent.sessionId, task.claimedTurn)) status = 'running';
      }
      statuses.set(task.taskId, status);
    }
    return statuses;
  }

  private effectiveStepStatuses(snapshot: RunSnapshot): Map<string, TaskStatus> {
    const statuses = new Map<string, TaskStatus>();
    for (const step of snapshot.steps) {
      let status = step.status;
      if (status === 'completed' && step.completionSource !== 'manual') {
        const agentId = snapshot.pipeline?.agentBindings[step.nodeId];
        const agent = snapshot.agents.find(member => member.agentId === agentId);
        if (!agent || !this.isTurnEnded(agent.sessionId, step.claimedTurn) || !this.hasStepResult(snapshot, step, agent.sessionId)) status = 'running';
      }
      statuses.set(step.stepRunId, status);
    }
    return statuses;
  }

  private isTurnEnded(sessionId: string, turn: string | undefined): boolean {
    if (turn === undefined) return false;
    return this.turnOutcomes.get(`${sessionId}:${turn}`) === 'completed';
  }

  private async ensureTurnOutcomes(snapshot: RunSnapshot): Promise<void> {
    if (!this.options.readTurnOutcome) return;
    const candidates = this.allSubjects(snapshot).filter(subject => subject.row.status === 'completed' && subject.row.completionSource !== 'manual');
    for (const subject of candidates) {
      const turn = subject.row.claimedTurn;
      const agentId = subjectAssignee(subject, snapshot);
      const agent = snapshot.agents.find(member => member.agentId === agentId);
      if (!turn || !agent || this.turnOutcomes.has(`${agent.sessionId}:${turn}`)) continue;
      const outcome = await this.options.readTurnOutcome(agent.sessionId, turn);
      if (outcome !== undefined) this.turnOutcomes.set(`${agent.sessionId}:${turn}`, outcome);
    }
  }

  private subjectsForTurn(snapshot: RunSnapshot, agentId: string, turn: string): readonly SubjectRef[] {
    return this.allSubjects(snapshot).filter(subject =>
      (subject.row.status === 'running' || (this.handleFailure && ['failed', 'blocked'].includes(subject.row.status))) &&
      subject.row.claimedTurn === turn && subjectAssignee(subject, snapshot) === agentId);
  }

  private allSubjects(snapshot: RunSnapshot): readonly SubjectRef[] {
    const tasks: SubjectRef[] = snapshot.tasks.filter(task => this.visibleTask(snapshot, task)).map(task => ({ type: 'task' as const, row: task }));
    const steps: SubjectRef[] = (snapshot.pipeline === undefined ? [] : snapshot.steps.map(step => {
      const node = snapshot.pipeline?.nodes.find(item => item.nodeId === step.nodeId);
      return node ? { type: 'pipeline_step' as const, row: step, node } : undefined;
    }).filter((item): item is { type: 'pipeline_step'; row: PipelineStepRecord; node: PipelineNode } => item !== undefined));
    return [...tasks, ...steps];
  }

  private findSubject(snapshot: RunSnapshot, id: string): SubjectRef | undefined {
    return this.allSubjects(snapshot).find(subject => (subject.type === 'task' ? subject.row.taskId : subject.row.stepRunId) === id);
  }

  private visibleTask(snapshot: RunSnapshot, task: TaskRecord): boolean {
    if (task.planId === undefined) return true;
    const plan = this.options.ledger.get('plans', task.planId);
    return plan?.runId === snapshot.run.runId && plan.status === 'approved' && plan.materializeStatus === 'completed';
  }

  private hasStepResult(snapshot: RunSnapshot, step: PipelineStepRecord, sessionId: string): boolean {
    const results = snapshot.mailbox.filter(row => row.kind === 'node_result' && row.taskId === step.stepRunId && row.attempt === step.attempt);
    if (results.length) return results.some(row => row.senderSessionId === sessionId && row.senderTurn === step.claimedTurn &&
      row.status === 'completed' && row.payload?.outputDigest === step.outputDigest);
    // 早期单链快照可能只保留已完成检查点。归档格式或出现过同次回执时不能走此兼容路径。
    if (!step.outputRef || step.outputRef.includes('/history/pipeline_step/') || !step.outputDigest || !snapshot.pipeline) return false;
    const { edges } = snapshot.pipeline;
    if (new Set(edges.map(edge => edge.from)).size !== edges.length || new Set(edges.map(edge => edge.to)).size !== edges.length) return false;
    return this.options.ledger.list('checkpoints').some(row => row.runId === step.runId && row.subjectType === 'pipeline_step' &&
      row.subjectId === step.stepRunId && row.attempt === step.attempt && row.status === 'completed' &&
      row.outputDigest === step.outputDigest && row.lastEventSeq === step.lastEventSeq);
  }

  private pipelineTurnEvidence(snapshot: RunSnapshot): boolean {
    const { pipeline, pipelineRun, steps, agents, approvals } = snapshot;
    return pipeline !== undefined && pipelineRun !== undefined && snapshot.room.status === 'active' &&
      steps.length === pipeline.nodes.length && !approvals.some(approval => approval.status === 'pending') && steps.every(step => {
        if (step.status === 'skipped') return true;
        if (step.status !== 'completed') return false;
        if (step.completionSource === 'manual') return true;
        const agent = agents.find(item => item.agentId === pipeline.agentBindings[step.nodeId]);
        return agent !== undefined && this.isTurnEnded(agent.sessionId, step.claimedTurn) &&
          this.hasStepResult(snapshot, step, agent.sessionId);
      });
  }

  private finishPipeline(scope: TaskScope): Promise<boolean> {
    return this.options.ledger.transaction(tx => {
      const snapshot = this.snapshot(scope, tx);
      if (!snapshot || !this.pipelineTurnEvidence(snapshot)) return false;
      const status = transitionRun(snapshot.run.status, { type: 'finish', result: 'completed' });
      if (!status) return false;
      const graph = new ExecutionGraph(tx, scope);
      if (!graph.isSettled()) return false;
      graph.recordProgress(tx, status, this.now(), undefined, true);
      return true;
    });
  }

  private snapshot(scope: TaskScope, reader: LedgerReader = this.options.ledger): RunSnapshot | undefined {
    const room = reader.get('rooms', scope.roomId);
    const run = reader.get('runs', scope.runId);
    if (!room || run?.roomId !== room.roomId) return undefined;
    const pipelineRun = run.mode === 'pipeline' ? reader.get('pipeline_runs', run.runId) : undefined;
    const pipeline = pipelineRun === undefined ? undefined : reader.get('pipelines', pipelineRun.pipelineId);
    return {
      room, run,
      agents: reader.list('agents').filter(agent => agent.roomId === room.roomId),
      tasks: reader.list('tasks').filter(task => task.roomId === room.roomId && task.runId === run.runId),
      steps: reader.list('pipeline_steps').filter(step => step.runId === run.runId),
      ...(pipelineRun === undefined ? {} : { pipelineRun }),
      ...(pipeline === undefined ? {} : { pipeline }),
      approvals: reader.list('approvals').filter(card => card.roomId === room.roomId && card.runId === run.runId),
      mailbox: reader.list('mailbox').filter(row => row.roomId === room.roomId && row.runId === run.runId),
      reports: reader.list('reports').filter(row => row.roomId === room.roomId && row.runId === run.runId),
    };
  }

  private scopeFor(input: { roomId: string; runId?: string; sessionId: string }): TaskScope {
    if (input.runId !== undefined) return { roomId: input.roomId, runId: input.runId };
    const agent = this.options.ledger.list('agents').find(member => member.roomId === input.roomId && member.sessionId === input.sessionId);
    const temporaryTask = agent?.lifecycle === 'temporary' && agent.currentTaskId !== undefined
      ? this.options.ledger.get('tasks', agent.currentTaskId) : undefined;
    if (temporaryTask?.roomId === input.roomId && temporaryTask.assigneeId === agent?.agentId) {
      return { roomId: input.roomId, runId: temporaryTask.runId };
    }
    const run = this.options.ledger.list('runs').filter(row => row.roomId === input.roomId &&
      (agent === undefined || row.status === 'running' || row.status === 'waiting_approval'))
      .sort((left, right) => right.updatedAt - left.updatedAt)[0];
    return { roomId: input.roomId, runId: run?.runId ?? '' };
  }

  private cancelPendingApprovals(
    tx: Parameters<Parameters<RunLedger['transaction']>[0]>[0], scope: TaskScope, taskId: string, reason: string, at: number,
  ): void {
    for (const card of tx.list('approvals')) {
      if (card.roomId !== scope.roomId || card.runId !== scope.runId || card.taskId !== taskId ||
          card.gateType !== 'node_exit' || card.status !== 'pending') continue;
      const status = transitionApproval(card.status, { type: 'cancel' });
      if (!status) continue;
      tx.put('approvals', { ...card, status, decidedBy: 'orchestrator', decidedAt: at, comment: '临时执行者释放前取消未决审批' });
      tx.put('audit', {
        auditId: this.newId(), roomId: scope.roomId, actorId: 'orchestrator', action: 'approval/cancel',
        targetType: 'approval', targetId: card.approvalId, createdAt: at, detail: { runId: scope.runId, reason },
      }, 'missing');
    }
  }

  private async notify(notice: CoordinatorNotice): Promise<void> {
    await this.options.notify?.(notice);
  }

  private serialize<Result>(key: string, work: () => Promise<Result>): Promise<Result> {
    const previous = this.locks.get(key) ?? Promise.resolve();
    const next = previous.then(work, work);
    this.locks.set(key, next.then(() => {}, () => {}));
    return next;
  }
}

function topologyAgents(agents: readonly AgentRecord[]): TopologyAgent[] {
  return agents.map(agent => ({
    agentId: agent.agentId, name: agent.name, role: agent.role,
    ...(agent.parentAgentId === undefined ? {} : { parentAgentId: agent.parentAgentId }),
    lifecycle: agent.lifecycle, inRoster: agent.inRoster, status: agent.status,
  }));
}
