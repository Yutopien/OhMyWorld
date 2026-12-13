import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { transitionApproval, transitionRun, transitionTask } from '../state-machines';
import { LedgerError } from '../storage';
import type { LedgerReader, LedgerTransaction, RunLedger } from '../storage';
import type { ApprovalRecord, JsonObject, PlanRecord, RunRecord } from '../types';
import { ArtifactValidationError } from './ArtifactValidator';
import { CompletionWriter } from './CompletionWriter';
import type { NodeApprovalFacts } from './CompletionWriter';
import { totalTokens } from './BudgetMonitor';
import { ExecutionGraph, TaskError, executionDigest, executionState, isPublishedTask } from './TaskManager';
import type { ExecutionSubject, TaskActor, TaskManager, TaskScope } from './TaskManager';

const planInput = z.strictObject({ summary: z.string().trim().min(1), tasks: z.unknown() });
const decisionInput = z.strictObject({ approvalId: z.string().min(1), decision: z.enum(['approve', 'reject']), comment: z.string().optional() });

/** 用户的审批决定和主管的计划提交回执。 */
export type ApprovalDecision = z.input<typeof decisionInput>;
export type PlanSubmissionReceipt = { accepted: true; planId: string; planVersion: number } &
  ({ status: 'submitted' } | { replay: true });

export type ApprovalErrorCode = 'approval/not-found' | 'approval/forbidden' | 'approval/comment-required' | 'approval/conflict' |
  'plan/not-approval-mode' | 'plan/invalid-tree' | 'plan/version-conflict';

/** 供上层入口识别的计划或审批业务错误。 */
export class ApprovalError extends Error {
  constructor(readonly code: ApprovalErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ApprovalError';
  }
}

/** 审批复用同一个运行账本和任务业务服务。 */
export interface ApprovalManagerDependencies {
  ledger: Pick<RunLedger, 'get' | 'list' | 'transaction'>;
  tasks: Pick<TaskManager, 'preparePlanTasks' | 'validatePlanAssignments' | 'writeApprovedTask' | 'stageRework' | 'reconcileDownstream'>;
  now?(): number;
  newId?(): string;
}

function requireRoomRun(reader: LedgerReader, scope: TaskScope) {
  const room = reader.get('rooms', scope.roomId);
  const run = reader.get('runs', scope.runId);
  if (!room || run?.roomId !== room.roomId) throw new ApprovalError('approval/not-found', '房间或运行不存在');
  return { room, run };
}

function currentPlan(reader: LedgerReader, run: RunRecord, approval: ApprovalRecord): PlanRecord | undefined {
  const plan = reader.get('plans', approval.subjectId);
  return run.pendingPlanId === plan?.planId && plan?.runId === run.runId && plan.planVersion === run.planVersion &&
    plan.status === 'submitted' && plan.digest === approval.outputDigest ? plan : undefined;
}

function currentNode(graph: ExecutionGraph, approval: ApprovalRecord): ExecutionSubject | undefined {
  const id = approval.taskId ?? approval.pipelineStepId;
  const source = id === undefined ? undefined : graph.get(id);
  return source?.row.status === 'completed' && source.row.completionSource !== 'manual' && graph.matchesApproval(source, approval)
    ? source : undefined;
}

function progressStatus(graph: ExecutionGraph, pending: number): RunRecord['status'] {
  const hasRunnableWork = graph.hasRunnableWork();
  const event = { hasRunnableWork, waitingOnlyForApprovals: pending > 0 && !hasRunnableWork && !graph.hasUnresolvedExecution() };
  const status = transitionRun(graph.run.status, { type: 'branch_progress', ...event }) ??
    (graph.pipeline && hasRunnableWork ? transitionRun(graph.run.status, { type: 'continue', ...event }) : undefined) ?? graph.run.status;
  return !hasRunnableWork && graph.waitingForPipelineReview()
    ? transitionRun(status, { type: 'require_review' }) ?? status : status;
}

function withoutPendingPlan(run: RunRecord): RunRecord {
  const next = { ...run };
  delete next.pendingPlanId;
  return next;
}

function invalidTree(cause: unknown): ApprovalError {
  const message = cause instanceof Error ? cause.message : '计划树校验失败';
  return new ApprovalError('plan/invalid-tree', message, { cause });
}

/** 管理计划版本、任务树发布及节点交接审批。 */
export class ApprovalManager {
  private readonly now: () => number;
  private readonly newId: () => string;
  private readonly completion: CompletionWriter;

  constructor(private readonly deps: ApprovalManagerDependencies) {
    this.now = deps.now ?? Date.now;
    this.newId = deps.newId ?? randomUUID;
    this.completion = new CompletionWriter({ ledger: deps.ledger, tasks: deps.tasks });
  }

  /** 由房间主控提交草案。待批期间同摘要重放原计划，异摘要返回版本冲突。 */
  async submitPlan(scope: TaskScope, actor: TaskActor, input: unknown): Promise<PlanSubmissionReceipt> {
    if (actor.source !== 'model') throw new ApprovalError('approval/forbidden', '仅房间主控模型可提交计划');
    if (typeof input === 'object' && input !== null && Object.hasOwn(input, 'planVersion')) {
      throw new ApprovalError('plan/version-conflict', '计划版本由服务端生成');
    }
    const parsed = planInput.safeParse(input);
    if (!parsed.success) throw invalidTree(parsed.error);
    const { summary } = parsed.data;
    const drafts = structuredClone(parsed.data.tasks);
    const target = { ...scope };
    const submitterId = actor.agentId;
    try {
      return await this.deps.ledger.transaction(tx => {
        const { room, run } = requireRoomRun(tx, target);
        if (room.mode !== 'supervisor' || run.mode !== room.mode || room.configSnapshot.executionMode !== 'approval-required') {
          throw new ApprovalError('plan/not-approval-mode', '仅审批后执行的主管房间可提交计划');
        }
        const graph = new ExecutionGraph(tx, target);
        if (!graph.isOpen) throw new ApprovalError('approval/conflict', '房间或运行已结束');
        const tasks = this.checkTree(() => this.deps.tasks.preparePlanTasks(tx, target, submitterId, drafts));
        const content = { summary, tasks };
        const digest = executionDigest(content);
        if (run.pendingPlanId !== undefined) {
          const pending = tx.get('plans', run.pendingPlanId);
          if (pending?.runId === run.runId && pending.status === 'submitted' && pending.planVersion === run.planVersion &&
              pending.digest === digest) return { accepted: true, replay: true, planId: pending.planId, planVersion: pending.planVersion };
          throw new ApprovalError('plan/version-conflict', '已有另一份计划在等待审批');
        }
        this.checkTree(() => this.deps.tasks.validatePlanAssignments(tx, target, submitterId, tasks));
        const at = this.now();
        const planId = this.newId();
        const planVersion = run.planVersion + 1;
        if (!Number.isSafeInteger(planVersion)) throw new ApprovalError('plan/version-conflict', '计划版本超出有效范围');
        const used = totalTokens(room.tokenUsage);
        const completed = used > 0 ? tx.list('tasks').filter(task => task.roomId === room.roomId &&
          task.status === 'completed' && isPublishedTask(tx, task)).length : 0;
        const estimate = completed ? Math.ceil(used * tasks.length / completed) : 0;
        const plan: PlanRecord = { planId, runId: run.runId, planVersion, summary, content, digest, submittedBy: submitterId,
          ...(estimate > 0 && Number.isSafeInteger(estimate) ? { estimatedBudget: estimate } : {}),
          status: 'submitted', materializeStatus: 'pending', createdAt: at, submittedAt: at };
        const approval: ApprovalRecord = { approvalId: this.newId(), ...target, gateType: 'plan_approval', subjectType: 'plan',
          subjectId: planId, outputDigest: digest, downstreamRefs: [], status: 'pending', requestedBy: submitterId, createdAt: at };
        const activeGateCount = graph.approvals().filter(row => row.status === 'pending').length + 1;
        tx.writePlanSubmission(plan, approval, { ...run, pendingPlanId: planId, planVersion, activeGateCount,
          status: progressStatus(graph, activeGateCount), updatedAt: at }, run.planVersion);
        this.audit(tx, approval, submitterId, 'plan_submit', at, { planId, planVersion });
        return { accepted: true, planId, planVersion, status: 'submitted' };
      });
    } catch (error) {
      if (error instanceof LedgerError && error.code === 'ledger/version-conflict') {
        throw new ApprovalError('plan/version-conflict', '计划版本已变化', { cause: error });
      }
      throw error;
    }
  }

  /** 按创建时间查询当前运行的审批及历史决定。 */
  listApprovals(scope: TaskScope): ApprovalRecord[] {
    requireRoomRun(this.deps.ledger, scope);
    return this.deps.ledger.list('approvals').filter(row => row.roomId === scope.roomId && row.runId === scope.runId)
      .sort((a, b) => a.createdAt - b.createdAt || a.approvalId.localeCompare(b.approvalId));
  }

  /** 仅用户可决定审批。同一决定重放原回执，批准的计划可继续补齐任务。 */
  async decide(scope: TaskScope, actor: TaskActor, input: ApprovalDecision): Promise<ApprovalRecord> {
    if (actor.source !== 'user') throw new ApprovalError('approval/forbidden', '仅用户可决定审批');
    const parsed = decisionInput.safeParse(input);
    if (!parsed.success) throw new ApprovalError('approval/conflict', '审批请求字段无效');
    const { approvalId, decision } = parsed.data;
    const comment = parsed.data.comment?.trim() || undefined;
    if (decision === 'reject' && !comment) throw new ApprovalError('approval/comment-required', '驳回须填写意见');
    const userId = actor.userId;
    const target = { ...scope };
    const approval = await this.deps.ledger.transaction(tx => {
      const graph = new ExecutionGraph(tx, target);
      const pending = tx.get('approvals', approvalId);
      if (pending?.roomId !== target.roomId || pending.runId !== target.runId) {
        throw new ApprovalError('approval/not-found', '审批不属于当前运行');
      }
      const expected = decision === 'approve' ? 'approved' : 'rejected';
      if (pending.status === expected && pending.decidedBy === userId && pending.comment === comment) return pending;
      const status = transitionApproval(pending.status, decision === 'approve' ? { type: 'approve', actor: 'user' }
        : { type: 'reject', actor: 'user', comment: comment ?? '' });
      if (!status || !graph.isOpen) throw new ApprovalError('approval/conflict', '审批已处理或运行已结束');
      const at = this.now();
      const next = tx.put('approvals', { ...pending, status, decidedBy: userId, decidedAt: at,
        ...(comment === undefined ? {} : { comment }),
      });
      if (next.gateType === 'plan_approval') this.stagePlanDecision(tx, graph, next, at);
      else this.stageNodeDecision(tx, graph, next, userId, comment, at);
      this.audit(tx, next, userId, `approval/${status}`, at, { ...(comment === undefined ? {} : { comment }) });
      this.refreshProgress(tx, target, at);
      return next;
    });
    if (approval.gateType === 'plan_approval' && approval.status === 'approved') {
      await this.publishPlan(target, approval.subjectId, { source: 'decision' });
    }
    return approval;
  }

  /** 重启只续建中断的 running，已记录的业务失败等待用户处理。 */
  materializePlan(scope: TaskScope, planId: string): Promise<PlanRecord> {
    return this.publishPlan({ ...scope }, planId, { source: 'recovery' });
  }

  async retryPlanMaterialization(scope: TaskScope, actor: TaskActor, planId: string): Promise<PlanRecord> {
    if (actor.source !== 'user') throw new ApprovalError('approval/forbidden', '仅用户可重试计划任务创建');
    return this.publishPlan({ ...scope }, planId, actor);
  }

  private async publishPlan(target: TaskScope, planId: string,
    request: { source: 'decision' | 'recovery' } | { source: 'user'; userId: string }): Promise<PlanRecord> {
    const result = await this.deps.ledger.transaction(tx => {
      const graph = new ExecutionGraph(tx, target);
      const plan = tx.get('plans', planId);
      if (plan?.runId !== target.runId || plan.status !== 'approved') {
        throw new ApprovalError('approval/conflict', '计划未经批准或不属于当前运行');
      }
      if (request.source !== 'user' && plan.materializeStatus !== 'running') return { plan };
      if (!graph.isOpen || graph.run.currentPlanId !== planId) {
        if (request.source === 'decision') return { plan };
        throw new ApprovalError('approval/conflict', '计划已无法发布');
      }
      if (request.source === 'user' && plan.materializeStatus !== 'failed') {
        throw new ApprovalError('approval/conflict', '仅任务创建失败的计划可重试');
      }
      const at = this.now();
      if (request.source === 'user') {
        tx.put('audit', { auditId: this.newId(), roomId: target.roomId, actorId: request.userId, action: 'plan/materialize-retry',
          targetType: 'plan', targetId: planId, createdAt: at, detail: { runId: target.runId, planVersion: plan.planVersion } }, 'missing');
      }
      const drafts = this.reviewMaterialization(tx, target, plan);
      if (drafts instanceof ApprovalError) {
        const failed = tx.put('plans', { ...plan, materializeStatus: 'failed', materializeError: drafts.message }, plan.planVersion);
        tx.put('audit', { auditId: this.newId(), roomId: target.roomId, actorId: 'orchestrator', action: 'plan/materialize-failed',
          targetType: 'plan', targetId: planId, createdAt: at, detail: { runId: target.runId, reason: drafts.message } }, 'missing');
        // 已持久化的业务失败不应中断其它房间的启动对账。存储异常仍向上传递。
        return request.source === 'recovery' ? { plan: failed } : { error: drafts };
      }
      const { materializeError: _previousError, ...clean } = plan;
      if (plan.materializeStatus !== 'running') tx.put('plans', { ...clean, materializeStatus: 'running' }, plan.planVersion);
      const priorIds = new Map(tx.list('tasks').filter(row => row.runId === target.runId && row.roomId === target.roomId && row.planId === planId)
        .map(row => [row.planLocalId, row.taskId]));
      const ids = new Map(drafts.map(({ localId }) => [localId, priorIds.get(localId) ?? executionDigest(['plan-task', planId, localId])]));
      for (const { localId } of drafts) this.deps.tasks.writeApprovedTask(tx, target, plan.planId, localId, ids);
      // 全树与发布标记同提交，现有任务查询和后续调度可在一次刷新中看到完整结果。
      const published = tx.put('plans', { ...clean, materializeStatus: 'completed' }, plan.planVersion);
      this.refreshProgress(tx, target, at);
      return { plan: published };
    });
    if ('error' in result) throw result.error;
    return result.plan;
  }

  /** 接到完成写入服务确认的模型结果时，在原事务中暂存交接卡及下游阻塞。 */
  stageNodeApproval(tx: LedgerTransaction, facts: NodeApprovalFacts): void {
    const graph = new ExecutionGraph(tx, facts.scope);
    const source = graph.get(facts.subjectId);
    const agent = tx.get('agents', facts.agentId);
    if (!graph.isOpen || !source || source.type !== facts.subjectType || source.row.status !== 'completed' ||
        source.row.completionSource !== 'node_result' || source.row.attempt !== facts.attempt || source.row.outputDigest !== facts.outputDigest ||
        graph.assignee(source) !== facts.agentId || agent?.roomId !== graph.room.roomId || agent.status !== 'active' || agent.exitGate !== 'user') return;
    // 旧 exitGateConfig.downstreamRefs 不得增删实际的交接对象。
    const downstream = graph.downstream(source);
    const downstreamRefs = graph.downstreamRefs(source);
    if (downstreamRefs.length === 0) return;
    const result = tx.list('mailbox').find(row => row.roomId === facts.scope.roomId && row.runId === facts.scope.runId &&
      row.kind === 'node_result' && row.status === 'completed' && row.from === facts.agentId && row.taskId === source.id &&
      row.taskVersion === (source.type === 'task' ? source.row.taskVersion : 1) && row.attempt === facts.attempt &&
      row.senderTurn === source.row.claimedTurn && row.payload?.status === 'completed' && row.payload.outputDigest === facts.outputDigest);
    if (!result) return;
    const history = graph.approvals();
    if (history.some(row => graph.matchesApproval(source, row))) return;
    for (const previous of history) {
      if ((previous.taskId ?? previous.pipelineStepId) === source.id) this.supersede(tx, graph, previous, 'orchestrator', facts.now);
    }
    const approval: ApprovalRecord = { approvalId: this.newId(), ...facts.scope, gateType: 'node_exit', subjectType: 'agent',
      subjectId: facts.agentId, attempt: facts.attempt, outputDigest: facts.outputDigest, requestedBy: facts.agentId,
      downstreamRefs,
      status: 'pending', createdAt: facts.now,
      ...(source.type === 'task' ? { taskId: source.id } : { pipelineStepId: source.id }),
    };
    tx.put('approvals', approval, 'missing');
    for (const item of downstream) {
      const current = graph.require(item.id);
      const blocked = transitionTask(executionState(current), { type: 'approval_required' });
      const blockedByApprovalIds = [...(current.row.blockedByApprovalIds ?? []), approval.approvalId];
      graph.write(tx, current, { blockedByApprovalIds, ...(blocked ? { status: blocked.state.status } : {}) }, facts.now);
    }
    this.audit(tx, approval, facts.agentId, 'approval/request-node-exit', facts.now, { attempt: facts.attempt, subjectId: source.id });
    this.refreshProgress(tx, facts.scope, facts.now);
  }

  /** 使已失去绑定的未决审批退出队列，保留所有已作出的决定。 */
  async supersedeStale(scope: TaskScope, actor: TaskActor): Promise<void> {
    if (actor.source !== 'system') throw new ApprovalError('approval/forbidden', '失效审批由系统对账处理');
    const target = { ...scope };
    const actorId = actor.actorId;
    await this.deps.ledger.transaction(tx => {
      const graph = new ExecutionGraph(tx, target);
      const at = this.now();
      for (const card of graph.approvals()) {
        if (card.status !== 'pending') continue;
        if (card.gateType === 'plan_approval' ? currentPlan(tx, graph.run, card) : currentNode(graph, card)) continue;
        this.supersede(tx, graph, card, actorId, at);
      }
      this.refreshProgress(tx, target, at);
    });
  }

  /** 终止运行的审批写入，取消未决卡及其阻塞的下游，并同步运行主账。 */
  async cancelForTermination(scope: TaskScope, actor: TaskActor): Promise<void> {
    if (actor.source === 'model') throw new ApprovalError('approval/forbidden', '终止审批须由用户或系统执行');
    const target = { ...scope };
    const actorId = actor.source === 'user' ? actor.userId : actor.actorId;
    await this.deps.ledger.transaction(tx => {
      const graph = new ExecutionGraph(tx, target);
      const status = transitionRun(graph.run.status, { type: 'terminate' });
      if (!status && graph.run.status !== 'cancelled') throw new ApprovalError('approval/conflict', '当前运行无法终止');
      const at = this.now();
      for (const card of graph.approvals()) {
        const cancelled = transitionApproval(card.status, { type: 'cancel' });
        if (!cancelled) continue;
        tx.put('approvals', { ...card, status: cancelled, decidedBy: actorId, decidedAt: at });
        this.audit(tx, card, actorId, 'approval/cancel', at, { reason: 'run_terminated' });
        if (card.gateType === 'plan_approval') this.closeSubmittedPlan(tx, graph, card, 'cancelled', at);
        else this.cancelDownstream(tx, graph, card, actor.source, at);
      }
      const run = tx.get('runs', graph.run.runId) ?? graph.run;
      const plan = run.currentPlanId === undefined ? undefined : tx.get('plans', run.currentPlanId);
      if (plan?.materializeStatus === 'running') tx.put('plans', { ...plan, materializeStatus: 'failed' }, plan.planVersion);
      if (run.pendingPlanId !== undefined) tx.put('runs', withoutPendingPlan(run), run.planVersion);
      graph.recordProgress(tx, 'cancelled', at);
    });
  }

  private checkTree<Result>(work: () => Result): Result {
    try {
      return work();
    } catch (error) {
      if (error instanceof TaskError || error instanceof ArtifactValidationError) throw invalidTree(error);
      throw error;
    }
  }

  private reviewMaterialization(tx: LedgerTransaction, scope: TaskScope, plan: PlanRecord) {
    try {
      return this.checkTree(() => {
        const drafts = this.deps.tasks.preparePlanTasks(tx, scope, plan.submittedBy, plan.content.tasks);
        this.deps.tasks.validatePlanAssignments(tx, scope, plan.submittedBy, drafts);
        return drafts;
      });
    } catch (error) {
      if (error instanceof ApprovalError && error.code === 'plan/invalid-tree') return error;
      throw error;
    }
  }

  private stagePlanDecision(tx: LedgerTransaction, graph: ExecutionGraph, card: ApprovalRecord, at: number): void {
    const plan = currentPlan(tx, graph.run, card);
    if (!plan) throw new ApprovalError('approval/conflict', '当前待批计划或版本已变化');
    const run = withoutPendingPlan(graph.run);
    if (card.status === 'approved') {
      const previous = run.currentPlanId === undefined ? undefined : tx.get('plans', run.currentPlanId);
      if (previous?.status === 'approved' && previous.materializeStatus !== 'completed') {
        throw new ApprovalError('approval/conflict', '请先补齐上一份已批准计划的任务树');
      }
      tx.put('plans', { ...plan, status: 'approved', materializeStatus: 'running', decidedAt: at }, plan.planVersion);
      tx.put('runs', { ...run, currentPlanId: plan.planId }, run.planVersion);
    } else {
      tx.put('plans', { ...plan, status: 'rejected', decidedAt: at }, plan.planVersion);
      tx.put('runs', run, run.planVersion);
    }
  }

  private stageNodeDecision(tx: LedgerTransaction, graph: ExecutionGraph, card: ApprovalRecord, actorId: string,
    comment: string | undefined, at: number): void {
    const source = currentNode(graph, card);
    if (!source) throw new ApprovalError('approval/conflict', '节点审批的执行次数、负责人或产物已变化');
    const scope = { roomId: graph.room.roomId, runId: graph.run.runId };
    if (card.status === 'rejected') {
      this.deps.tasks.stageRework(tx, scope, { source: 'system', actorId },
        { taskId: source.id, attempt: source.row.attempt, approvalId: card.approvalId, reason: comment ?? '' });
      return;
    }
    graph.removeApprovalBlock(tx, card.approvalId, at);
    this.completion.stageReconciliation(tx, scope, source.id);
  }

  private cancelDownstream(tx: LedgerTransaction, graph: ExecutionGraph, card: ApprovalRecord, actor: 'user' | 'system', at: number): void {
    const sourceId = card.taskId ?? card.pipelineStepId;
    const source = sourceId === undefined ? undefined : graph.get(sourceId);
    if (!source) return;
    for (const item of graph.downstream(source)) {
      const ids = item.row.blockedByApprovalIds;
      if (!ids?.includes(card.approvalId)) continue;
      const stopped = item.row.status === 'blocked' ? transitionTask(executionState(item), { type: 'terminate', actor }) : undefined;
      graph.write(tx, item, { blockedByApprovalIds: ids.filter(id => id !== card.approvalId),
        ...(stopped ? { status: stopped.state.status } : {}),
      }, at);
    }
  }

  private supersede(tx: LedgerTransaction, graph: ExecutionGraph, card: ApprovalRecord, actorId: string, at: number): void {
    const status = transitionApproval(card.status, { type: 'supersede' });
    if (!status) return;
    tx.put('approvals', { ...card, status, decidedBy: actorId, decidedAt: at });
    if (card.gateType === 'plan_approval') this.closeSubmittedPlan(tx, graph, card, 'superseded', at);
    else graph.removeApprovalBlock(tx, card.approvalId, at);
    this.audit(tx, card, actorId, 'approval/supersede', at, {});
  }

  private closeSubmittedPlan(tx: LedgerTransaction, graph: ExecutionGraph, card: ApprovalRecord,
    status: 'cancelled' | 'superseded', at: number): void {
    const plan = tx.get('plans', card.subjectId);
    const run = tx.get('runs', graph.run.runId) ?? graph.run;
    if (plan?.runId === run.runId && plan.status === 'submitted') tx.put('plans', { ...plan, status, decidedAt: at }, plan.planVersion);
    if (run.pendingPlanId === card.subjectId) tx.put('runs', withoutPendingPlan(run), run.planVersion);
  }

  private refreshProgress(tx: LedgerTransaction, scope: TaskScope, at: number): void {
    const graph = new ExecutionGraph(tx, scope);
    const pending = graph.approvals().filter(row => row.status === 'pending').length;
    graph.recordProgress(tx, progressStatus(graph, pending), at);
  }

  private audit(tx: LedgerTransaction, card: ApprovalRecord, actorId: string, action: string, at: number, detail: JsonObject): void {
    tx.put('audit', { auditId: this.newId(), roomId: card.roomId, actorId, action, targetType: 'approval', targetId: card.approvalId,
      createdAt: at, detail: { runId: card.runId, gateType: card.gateType, ...detail },
    }, 'missing');
  }
}
