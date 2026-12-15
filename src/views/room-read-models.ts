import type {
  AgentActivity, RoomApprovalFilter, RoomApprovalView, RoomArtifactView, RoomExecutionRef, RoomExecutionView,
  RoomMemberView, RoomNodeEdgeView, RoomNodeView, RoomReadView, RoomRecoveryExecutionView, RoomRecoveryMessageView,
  RoomRecoveryRunView, RoomReportDetailView, RoomReportView, RoomRunDetailView, RoomTaskDetailView, RoomTaskTreeView,
  RoomTimelineEventView, RoomTrajectoryRef,
} from '../contracts/room-views';
import { roomPhase } from '../contracts/room-dashboard';
import type { RoomDashboardEntry } from '../contracts/room-dashboard';
import { totalTokens } from '../domain/BudgetMonitor';
import { matchesDebateArgument } from '../domain/debate-argument';
import { ExecutionGraph } from '../domain/TaskManager';
import type { LedgerReader, LedgerTableName } from '../storage';
import { tableSchemas } from '../types';
import type {
  AgentRecord, ApprovalRecord, CheckpointRecord, InterruptRecord, MailboxRecord, PipelineNode, PipelineStepRecord,
  ReportRecord, RoomRecord, RunRecord, TableRecords, TaskRecord,
} from '../types';
import { RoomEventLogView } from './RoomEventLogView';
import type { NativeSessionEvent, RoomTimelineEvent, SessionEventReader } from './RoomEventLogView';

export type RoomActivityReader = (member: Readonly<AgentRecord>) =>
  AgentActivity | RoomActivitySample | undefined | Promise<AgentActivity | RoomActivitySample | undefined>;

export interface RoomActivitySample {
  readonly activity: AgentActivity;
  readonly lastActivityAt?: number;
}

export interface RoomReadModelsOptions {
  readonly ledger: LedgerReader;
  readonly eventLog?: Pick<RoomEventLogView, 'list'>;
  readonly readSession?: SessionEventReader;
  /** 注入只读状态探测，调用时无需启动或恢复原生 Agent。 */
  readonly readActivity?: RoomActivityReader;
  /** 读取圆桌是否达到轮次上限，供界面显示继续或结束动作。 */
  readonly roundtableWaiting?: (roomId: string) => boolean;
  /** Host 未装配原执行继续能力时禁用一键继续。 */
  readonly canContinueExecution?: boolean;
}

type Execution = {
  ref: RoomExecutionRef;
  assigneeId?: string;
  title: string;
  row: TaskRecord | PipelineStepRecord;
  definition?: PipelineNode;
  predecessorStepIds: string[];
  checkpoints: CheckpointRecord[];
  interrupts: InterruptRecord[];
  messages: MailboxRecord[];
};

type RoomSnapshot = NonNullable<ReturnType<typeof snapshotRoom>>;

const closedRuns: ReadonlySet<RunRecord['status']> = new Set(['completed', 'failed', 'cancelled', 'archived']);
const closedExecutions: ReadonlySet<TaskRecord['status']> = new Set(['completed', 'failed', 'cancelled', 'skipped', 'invalidated']);
const resumableReasons = new Set(['startup_check_pending', 'interrupted_turn_open', 'missing_result', 'checkpoint_lag', 'unknown']);

function byCreated(a: { createdAt: number }, b: { createdAt: number }): number { return a.createdAt - b.createdAt; }
function runOrder(a: RunRecord, b: RunRecord): number { return b.updatedAt - a.updatedAt || a.runId.localeCompare(b.runId); }
function approvalOrder(a: ApprovalRecord, b: ApprovalRecord): number { return byCreated(a, b) || a.approvalId.localeCompare(b.approvalId); }

/** 全部账本读取在同一同步时段完成，之后才等待原生读取。 */
function snapshotRoom(ledger: LedgerReader, roomId: string) {
  const room = ledger.get('rooms', roomId);
  if (!room) return undefined;
  const agents = ledger.list('agents').filter(row => row.roomId === roomId);
  const runs = ledger.list('runs').filter(row => row.roomId === roomId);
  const runIds = new Set(runs.map(run => run.runId));
  const plans = ledger.list('plans').filter(row => runIds.has(row.runId));
  const published = new Map(plans.filter(plan => plan.status === 'approved' && plan.materializeStatus === 'completed')
    .map(plan => [plan.planId, plan.runId]));
  const hiddenTasks = new Set<string>();
  const tasks = ledger.list('tasks').filter(row => row.roomId === roomId && runIds.has(row.runId)).filter(row => {
    if (row.planId === undefined || published.get(row.planId) === row.runId) return true;
    hiddenTasks.add(row.taskId);
    return false;
  });
  const approvals = ledger.list('approvals').filter(row => row.roomId === roomId && runIds.has(row.runId));
  const pipelines = ledger.list('pipelines').filter(row => row.roomId === roomId);
  const pipelineRuns = ledger.list('pipeline_runs').filter(row => row.roomId === roomId && runIds.has(row.runId));
  const pipelineIds = new Set(runs.filter(run => run.mode === 'pipeline').map(run => run.runId));
  const steps = ledger.list('pipeline_steps').filter(row => pipelineIds.has(row.runId));
  const checkpoints = ledger.list('checkpoints').filter(row => runIds.has(row.runId) &&
    (row.subjectType !== 'task' || !hiddenTasks.has(row.subjectId)));
  const debateRun = room.mode === 'debate' ? runs.find(run => run.mode === 'debate' && run.debate) : undefined;
  const config = room.configSnapshot.debate;
  const debateState = config && debateRun?.debate;
  const points = new Map(debateState?.arguments.map(point => [point.id, point]));
  const messages = ledger.list('mailbox').filter(row => {
    if (row.roomId !== roomId || (row.taskId !== undefined && hiddenTasks.has(row.taskId))) return false;
    if (room.mode !== 'debate') return true;
    return !!(debateRun && config && matchesDebateArgument(debateRun, config, points.get(row.messageId), row));
  });
  const reports = ledger.list('reports').filter(row => row.roomId === roomId && runIds.has(row.runId) &&
    (row.taskId === undefined || !hiddenTasks.has(row.taskId)));
  const interrupts = ledger.list('interrupts').filter(row => row.roomId === roomId);
  return { room, agents, runs, plans, tasks, approvals, pipelines, pipelineRuns, steps, checkpoints, messages, reports, interrupts, debateState };
}

function eventLedger(data: RoomSnapshot): LedgerReader {
  const tables: Partial<{ [N in LedgerTableName]: TableRecords[N][] }> = {
    rooms: [data.room], agents: data.agents, runs: data.runs, tasks: data.tasks, pipeline_steps: data.steps,
    checkpoints: data.checkpoints, mailbox: data.messages, approvals: data.approvals,
    pipeline_runs: data.pipelineRuns, pipelines: data.pipelines,
  };
  return {
    list<N extends LedgerTableName>(table: N): TableRecords[N][] { return tables[table] ?? []; },
    get<N extends LedgerTableName>(table: N, key: string): TableRecords[N] | undefined {
      const primaryKey = tableSchemas[table].primaryKey as keyof TableRecords[N];
      return tables[table]?.find(row => row[primaryKey] === key);
    },
  };
}

function refFor(execution: Execution, attempt: number): RoomExecutionRef { return { ...execution.ref, attempt }; }

function checkpointHistory(checkpoints: readonly CheckpointRecord[]): CheckpointRecord[] {
  return [...checkpoints].sort((a, b) => b.lastEventSeq - a.lastEventSeq || b.createdAt - a.createdAt ||
    b.checkpointId.localeCompare(a.checkpointId));
}

function messageMatches(execution: Execution, message: MailboxRecord): boolean {
  if (message.runId !== undefined && message.runId !== execution.ref.runId) return false;
  const stepRunId = message.payload?.stepRunId;
  if (typeof stepRunId === 'string') {
    return execution.ref.subjectType === 'pipeline_step' && stepRunId === execution.ref.subjectId;
  }
  if (message.taskId !== undefined) return message.taskId === execution.ref.subjectId;
  return (message.correlationId !== undefined && execution.row.pendingQuestionIds?.includes(message.correlationId) === true) ||
    execution.row.pendingQuestionIds?.includes(message.messageId) === true;
}

function executionAttempt(message: MailboxRecord): number | undefined {
  if (message.kind === 'node_result') return message.attempt;
  const attempt = message.payload?.executionAttempt;
  if (typeof attempt === 'number' && Number.isSafeInteger(attempt) && attempt > 0) return attempt;
  return message.kind === 'task_assign' ? 1 : undefined;
}

function executionList(data: RoomSnapshot): Execution[] {
  const pipelineRuns = new Map(data.pipelineRuns.map(run => [run.runId, run.pipelineId]));
  const pipelines = new Map(data.pipelines.map(pipeline => [pipeline.pipelineId, pipeline]));
  const executions: Execution[] = [];
  function add(
    row: TaskRecord | PipelineStepRecord, subjectType: RoomExecutionRef['subjectType'], subjectId: string,
    title: string, assigneeId: string | undefined, definition?: PipelineNode, predecessorStepIds: string[] = [],
  ) {
    const turn = Number(row.claimedTurn);
    const ref = { runId: row.runId, subjectType, subjectId, attempt: row.attempt };
    const checkpoints = checkpointHistory(data.checkpoints.filter(checkpoint => checkpoint.runId === row.runId &&
      checkpoint.subjectType === subjectType && checkpoint.subjectId === subjectId));
    const interrupts = data.interrupts.filter(interrupt => assigneeId !== undefined && interrupt.agentId === assigneeId &&
      row.claimedTurn !== undefined && Number.isSafeInteger(turn) && interrupt.turnSeq === turn);
    executions.push({ ref, row, title, checkpoints, interrupts, predecessorStepIds, messages: [],
      ...(assigneeId === undefined ? {} : { assigneeId }), ...(definition === undefined ? {} : { definition }) });
  }
  for (const task of data.tasks) add(task, 'task', task.taskId, task.title, task.assigneeId);
  for (const step of data.steps) {
    const pipelineId = pipelineRuns.get(step.runId);
    const pipeline = pipelineId === undefined ? undefined : pipelines.get(pipelineId);
    const definition = pipeline?.nodes.find(node => node.nodeId === step.nodeId);
    const predecessors = new Set(pipeline?.edges.filter(edge => edge.to === step.nodeId).map(edge => edge.from));
    const predecessorStepIds = data.steps.filter(other => other.runId === step.runId && predecessors.has(other.nodeId))
      .map(row => row.stepRunId);
    add(step, 'pipeline_step', step.stepRunId, definition?.role ?? step.nodeId, pipeline?.agentBindings[step.nodeId],
      definition, predecessorStepIds);
  }
  for (const message of data.messages) {
    const matches = executions.filter(execution => messageMatches(execution, message));
    // 无运行键的消息仅在能唯一定位时建立跨视图关联。
    if (message.runId === undefined && matches.length !== 1) continue;
    for (const execution of matches) execution.messages.push(message);
  }
  return executions;
}

function artifactViews(execution: Execution, attempt?: number, digest?: string): RoomArtifactView[] {
  const artifacts = new Map<string, RoomArtifactView>();
  const manifestKind = execution.ref.subjectType === 'pipeline_step' ? 'manifest' : 'artifact';
  function add(ref: string | undefined, version: number, kind: RoomArtifactView['kind'], outputDigest?: string, role?: string) {
    if (ref === undefined || (attempt !== undefined && version !== attempt) || (digest !== undefined && digest !== outputDigest)) return;
    const key = JSON.stringify([version, kind, ref]);
    if (artifacts.has(key)) return;
    artifacts.set(key, { execution: refFor(execution, version), kind, ref,
      ...(outputDigest === undefined ? {} : { outputDigest }), ...(role === undefined ? {} : { role }) });
  }
  const row = execution.row;
  add('stepRunId' in row ? row.outputRef : row.artifactRef, row.attempt, manifestKind, row.outputDigest);
  for (const checkpoint of execution.checkpoints) {
    add(checkpoint.artifactRef, checkpoint.attempt, manifestKind, checkpoint.outputDigest);
  }
  if (row.lastCompletedAttempt !== undefined) {
    add(row.lastCompletedArtifactRef, row.lastCompletedAttempt, manifestKind, row.lastCompletedOutputDigest);
  }
  for (const message of execution.messages) {
    if (message.kind !== 'node_result' || message.status !== 'completed') continue;
    const outputDigest = message.payload?.outputDigest;
    for (const artifact of message.artifacts ?? []) {
      add(artifact.path, message.attempt, 'artifact', typeof outputDigest === 'string' ? outputDigest : undefined, artifact.role);
    }
  }
  return [...artifacts.values()];
}

function associatedApprovals(execution: Execution, approvals: readonly ApprovalRecord[]): ApprovalRecord[] {
  return approvals.filter(row => row.runId === execution.ref.runId && (execution.ref.subjectType === 'task'
    ? row.taskId === execution.ref.subjectId : row.pipelineStepId === execution.ref.subjectId));
}

function pendingApprovals(execution: Execution, approvals: readonly ApprovalRecord[]): string[] {
  const blocking = new Set(execution.row.blockedByApprovalIds);
  const own = new Set(associatedApprovals(execution, approvals).filter(row => row.attempt === execution.ref.attempt)
    .map(row => row.approvalId));
  return approvals.filter(row => row.status === 'pending' && (own.has(row.approvalId) || blocking.has(row.approvalId)))
    .map(row => row.approvalId);
}

function trajectoryFor(agent: AgentRecord | RoomMemberView | undefined, turn?: string): RoomTrajectoryRef | undefined {
  if (!agent) return undefined;
  return { agentId: agent.agentId, sessionId: agent.sessionId, ...(turn === undefined ? {} : { turn }) };
}

function executionView(execution: Execution, approvals: readonly ApprovalRecord[], assignee?: RoomMemberView): RoomExecutionView {
  const trajectory = trajectoryFor(assignee, execution.row.claimedTurn);
  const pendingApprovalIds = pendingApprovals(execution, approvals);
  return {
    executionRef: execution.ref, approvalIds: associatedApprovals(execution, approvals).map(row => row.approvalId),
    pendingApprovalIds, waitingForApproval: pendingApprovalIds.length > 0, artifacts: artifactViews(execution),
    ...(assignee === undefined ? {} : { assignee }), ...(trajectory === undefined ? {} : { trajectory }),
  };
}

function memberView(member: AgentRecord): RoomMemberView {
  const { agentId, sessionId, parentAgentId, name, role, lifecycle, inRoster, status, currentTaskId,
    provider, model, exitGate, tokenUsage, budget, budgetAlertState } = member;
  return { agentId, sessionId, name, role, lifecycle, inRoster, status, provider, model, exitGate,
    trajectory: { agentId, sessionId }, ...(parentAgentId === undefined ? {} : { parentAgentId }),
    ...(currentTaskId === undefined ? {} : { currentTaskId }), ...(tokenUsage === undefined ? {} : { tokenUsage }),
    ...(budget === undefined ? {} : { budget }), ...(budgetAlertState === undefined ? {} : { budgetAlertState }) };
}

function isNativeUserInput(event: RoomTimelineEvent): boolean {
  return event.sourceTable === 'session' && (event.eventType === 'user/message' || event.eventType === 'user_input');
}

async function projectTimeline(events: readonly RoomTimelineEvent[], data: RoomSnapshot, rootAgentId: string | undefined,
  readSession: SessionEventReader | undefined): Promise<RoomTimelineEventView[]> {
  const ledger = eventLedger(data);
  const members = new Map(data.agents.map(row => [row.agentId, row]));
  const sessions = new Map(data.agents.map(row => [row.sessionId, row]));
  const { memberVisibility } = data.room.configSnapshot;
  const relatedNative = new Map<string, RoomTimelineEventView>();
  const originals = new Set(events.flatMap(event => isNativeUserInput(event) && event.originalMessageId !== undefined
    ? [event.originalMessageId] : []));
  const timeline: RoomTimelineEventView[] = [];
  const debateInputs = data.room.mode === 'debate' && new Set(data.debateState?.inputs.map(input => input.id));
  for (const event of events) {
    if (event.sourceTable !== 'session' && !ledger.get(event.sourceTable, event.sourceId)) continue;
    const separator = event.sourceId.lastIndexOf(':');
    const native = event.sourceTable === 'session' ? sessions.get(event.sourceId.slice(0, separator)) : undefined;
    if (event.sourceTable === 'session' && !native) continue;
    if (debateInputs && native && (native.sessionId !== data.room.roomId || !isNativeUserInput(event) ||
        !event.contentRef || !debateInputs.has(event.contentRef))) continue;
    const member = native ?? members.get(event.actor);
    const agentId = member?.agentId;
    const nativeSequence = Number(event.sourceId.slice(separator + 1));
    const message = event.sourceTable === 'mailbox' ? ledger.get('mailbox', event.sourceId) : undefined;
    const trajectory = native && Number.isSafeInteger(nativeSequence)
      ? { agentId: native.agentId, sessionId: native.sessionId, eventSeq: nativeSequence } : trajectoryFor(member, message?.senderTurn);
    const original = debateInputs && native ? event.contentRef : isNativeUserInput(event) && data.room.mode === 'roundtable'
      ? event.originalMessageId ?? (event.contentRef && originals.has(event.contentRef) ? event.contentRef : undefined)
      : undefined;
    const entry: RoomTimelineEventView = { ...event,
      ...(member === undefined ? {} : { agentId: member.agentId, role: member.role }),
      ...(trajectory === undefined ? {} : { trajectory }),
      ...(original !== undefined || event.target === 'broadcast' ? { broadcast: true } : {}),
    };
    if (original === undefined && !isNativeUserInput(event) && agentId !== undefined &&
        memberVisibility?.[agentId] === false) continue;
    if (original === undefined) timeline.push(entry);
    else if (!relatedNative.has(original) || (agentId === rootAgentId && event.originalMessageId === undefined)) {
      relatedNative.set(original, { ...entry, actor: 'user', originalMessageId: original });
    }
  }
  const sorted = [...timeline, ...relatedNative.values()].sort((a, b) => a.eventSeq - b.eventSeq);
  const sources = new Map<string, NonNullable<Awaited<ReturnType<SessionEventReader>>>[number]>();
  if (readSession) await Promise.all([...sessions.keys()].map(async sessionId => {
    for (const [index, source] of ((await readSession(sessionId)) ?? []).entries()) {
      if (source.type === 'user/message' || source.type === 'assistant/message') {
        sources.set(`${sessionId}:${source.seq ?? index + 1}`, source);
      }
    }
  }));
  return sorted.map(event => {
    const message = event.sourceTable === 'mailbox' ? ledger.get('mailbox', event.sourceId) : undefined;
    const source = sources.get(event.sourceId);
    const text = message && message.kind !== 'task_report' ? message.content
      : readNativeMessageText(source?.data, source?.type);
    return text ? { ...event, text } : event;
  });
}

function readNativeMessageText(input: unknown, type: string | undefined): string | undefined {
  if (typeof input !== 'object' || input === null) return undefined;
  const message = type === 'assistant/message' && 'message' in input ? input.message : input;
  if (typeof message !== 'object' || message === null || !('content' in message)) return undefined;
  const sourceKind = 'source' in message && typeof message.source === 'object' && message.source !== null &&
    'kind' in message.source ? message.source.kind : undefined;
  // 用户消息只展示真实用户输入；DSH 的 runtime-context 等内部消息不是房间发言。
  if (type === 'user/message' && sourceKind !== undefined && sourceKind !== 'user') return undefined;
  const blocks = Array.isArray(message.content) ? message.content : [];
  // 带工具调用的助手消息是工具执行前的中间播报，不是最终发言，留到原生轨迹查看。
  if (type === 'assistant/message' && blocks.some(block =>
    typeof block === 'object' && block !== null && 'type' in block &&
    (block.type === 'tool-call' || block.type === 'tool-result'))) return undefined;
  const text = typeof message.content === 'string' ? message.content : !Array.isArray(message.content) ? undefined
    : blocks.flatMap((block: unknown) =>
      typeof block === 'object' && block !== null && 'type' in block && block.type === 'text' &&
        'text' in block && typeof block.text === 'string' ? [block.text] : []).join('\n');
  if (text === undefined) return undefined;
  // 防御旧版本把 system-reminder 合并进正文的情况，房间时间线不应展示运行时上下文。
  const visible = text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim();
  return visible || undefined;
}

function taskTree(tasks: readonly RoomTaskDetailView[]): RoomTaskTreeView[] {
  const nodes = new Map(tasks.map(task => [task.taskId, { ...task, children: [] as RoomTaskTreeView[] }]));
  const roots: RoomTaskTreeView[] = [];
  for (const node of nodes.values()) {
    let parent = node.parentTaskId === undefined ? undefined : nodes.get(node.parentTaskId);
    const ancestors = new Set([node.taskId]);
    for (let next = parent; next; next = next.parentTaskId === undefined ? undefined : nodes.get(next.parentTaskId)) {
      if (ancestors.has(next.taskId)) { parent = undefined; break; }
      ancestors.add(next.taskId);
    }
    if (parent) parent.children.push(node);
    else roots.push(node);
  }
  return roots;
}

function stepOrder(steps: NonNullable<RoomRunDetailView['pipelineSteps']>): NonNullable<RoomRunDetailView['pipelineSteps']> {
  const remaining = new Map(steps.map(step => [step.stepRunId, step]));
  const order: typeof steps[number][] = [];
  while (remaining.size > 0) {
    const next = [...remaining.values()].find(step => step.predecessorStepIds.every(id => !remaining.has(id)));
    // Old snapshots can still display their stored order if the dependency references are inconsistent.
    if (!next) return [...order, ...remaining.values()];
    order.push(next);
    remaining.delete(next.stepRunId);
  }
  return order;
}

function projectRuns(data: RoomSnapshot, executions: readonly Execution[], members: ReadonlyMap<string, RoomMemberView>): RoomRunDetailView[] {
  return [...data.runs].sort(runOrder).map(run => {
    const tasks: RoomTaskDetailView[] = [];
    const pipelineSteps: NonNullable<RoomRunDetailView['pipelineSteps']>[number][] = [];
    const pipelineRun = data.pipelineRuns.find(row => row.runId === run.runId);
    const pipeline = data.pipelines.find(row => row.pipelineId === pipelineRun?.pipelineId);
    // Use the same release rules as dispatch, including approval gates and manual completion.
    const released = new Set<string>();
    if (pipeline && data.room.mode === 'pipeline' && run.mode === 'pipeline') {
      const graph = new ExecutionGraph(eventLedger(data), run);
      for (const step of data.steps) {
        if (step.runId !== run.runId) continue;
        const subject = graph.get(step.stepRunId);
        if (subject && graph.isReleased(subject)) released.add(step.nodeId);
      }
    }
    for (const execution of executions) {
      if (execution.ref.runId !== run.runId) continue;
      const { row, assigneeId, definition, predecessorStepIds } = execution;
      const details = executionView(execution, data.approvals, assigneeId === undefined ? undefined : members.get(assigneeId));
      if ('taskId' in row) tasks.push({ ...row, ...details });
      else pipelineSteps.push({ ...row, ...details, predecessorStepIds,
        inputs: pipeline?.edges.filter(edge => edge.to === row.nodeId)
          .map(edge => ({ nodeId: edge.from, released: released.has(edge.from) })) ?? [],
        ...(assigneeId === undefined ? {} : { assigneeId }), ...(definition === undefined ? {} : { definition }) });
    }
    tasks.sort((a, b) => byCreated(a, b) || a.taskId.localeCompare(b.taskId));
    const { rootTaskId, currentTaskId, ...runFields } = run;
    return { ...runFields, tasks, taskTree: taskTree(tasks),
      ...(rootTaskId === undefined || !tasks.some(task => task.taskId === rootTaskId) ? {} : { rootTaskId }),
      ...(currentTaskId === undefined || ![...tasks, ...pipelineSteps].some(row => row.executionRef.subjectId === currentTaskId)
        ? {} : { currentTaskId }),
      ...(run.mode === 'pipeline' ? { pipelineSteps: stepOrder(pipelineSteps) } : {}),
      ...(pipelineRun === undefined ? {} : { pipelineRun }) };
  });
}

function approvalMatches(card: ApprovalRecord, filter: RoomApprovalFilter): boolean {
  const id = filter.subjectType === 'task' ? card.taskId : filter.subjectType === 'pipeline_step' ? card.pipelineStepId
    : card.taskId ?? card.pipelineStepId;
  return (filter.runId === undefined || card.runId === filter.runId) && (filter.subjectType === undefined || id !== undefined) &&
    (filter.subjectId === undefined || id === filter.subjectId) && (filter.attempt === undefined || card.attempt === filter.attempt) &&
    (filter.agentId === undefined || (card.subjectType === 'agent' && card.subjectId === filter.agentId));
}

function projectApprovals(data: RoomSnapshot, executions: readonly Execution[], members: ReadonlyMap<string, RoomMemberView>,
  filter: RoomApprovalFilter,
): RoomApprovalView[] {
  const plans = new Map(data.plans.map(plan => [plan.planId, plan]));
  return data.approvals.filter(card => approvalMatches(card, filter))
    .sort(approvalOrder).map(card => {
      if (card.gateType === 'plan_approval') {
        const plan = plans.get(card.subjectId);
        if (plan?.runId !== card.runId) return card;
        const canRetryMaterialization = data.room.status === 'active' && card.status === 'approved' &&
          plan.status === 'approved' && plan.materializeStatus === 'failed' && data.runs.some(run =>
            run.runId === plan.runId && run.currentPlanId === plan.planId && !closedRuns.has(run.status));
        return { ...card, plan: { ...plan, canRetryMaterialization,
          publishedTaskIds: data.tasks.filter(task => task.planId === plan.planId).map(task => task.taskId) } };
      }
      const subject = executions.find(execution => execution.ref.runId === card.runId && (execution.ref.subjectType === 'task'
        ? execution.ref.subjectId === card.taskId : execution.ref.subjectId === card.pipelineStepId));
      const agent = members.get(card.subjectId);
      if (!subject || card.attempt === undefined) return { ...card, ...(agent === undefined ? {} : { agent }) };
      const result = subject.messages.find(message => message.kind === 'node_result' && message.attempt === card.attempt &&
        message.from === card.subjectId && message.payload?.outputDigest === card.outputDigest);
      const summary = result?.content ?? subject.checkpoints.find(checkpoint => checkpoint.attempt === card.attempt &&
        checkpoint.outputDigest === card.outputDigest)?.summary;
      const trajectory = result?.senderSessionId === undefined
        ? trajectoryFor(agent, subject.ref.attempt === card.attempt ? subject.row.claimedTurn : undefined)
        : { agentId: card.subjectId, sessionId: result.senderSessionId, ...(result.senderTurn === undefined ? {} : { turn: result.senderTurn }) };
      return { ...card, execution: refFor(subject, card.attempt), executionTitle: subject.title,
        artifacts: artifactViews(subject, card.attempt, card.outputDigest), ...(agent === undefined ? {} : { agent }),
        ...(summary === undefined ? {} : { outputSummary: summary }), ...(trajectory === undefined ? {} : { trajectory }) };
    });
}

function projectReport(report: ReportRecord, message: MailboxRecord, agent?: AgentRecord): RoomReportView {
  const trajectory = message.senderSessionId === undefined ? trajectoryFor(agent, message.senderTurn)
    : { sessionId: message.senderSessionId, agentId: report.fromAgentId,
      ...(message.senderTurn === undefined ? {} : { turn: message.senderTurn }) };
  return { ...report, messageId: message.messageId, ...(trajectory === undefined ? {} : { trajectory }) };
}

function graphEdges(executions: readonly Execution[], members: readonly RoomMemberView[]): RoomNodeEdgeView[] {
  const agents = new Set(members.map(member => member.agentId));
  const edges: RoomNodeEdgeView[] = members.flatMap(member => member.parentAgentId !== undefined && agents.has(member.parentAgentId)
    ? [{ kind: 'parent', from: member.parentAgentId, to: member.agentId }] : []);
  for (const target of executions) {
    if (target.assigneeId === undefined || !agents.has(target.assigneeId)) continue;
    const isTask = 'dependsOn' in target.row;
    const dependencies = 'dependsOn' in target.row ? target.row.dependsOn : target.predecessorStepIds;
    for (const source of executions) {
      if (source.ref.runId !== target.ref.runId || source.ref.subjectType !== target.ref.subjectType ||
        source.assigneeId === undefined || !agents.has(source.assigneeId) || !dependencies.includes(source.ref.subjectId)) continue;
      edges.push({ kind: isTask ? 'dependency' : 'pipeline', from: source.assigneeId, to: target.assigneeId,
        source: source.ref, target: target.ref, label: target.title });
    }
  }
  return edges;
}

function visibleRoster(member: RoomMemberView): boolean {
  return member.lifecycle === 'resident' && member.inRoster && member.status !== 'archived';
}

function projectNodes(data: RoomSnapshot, executions: readonly Execution[], members: readonly RoomMemberView[]): RoomNodeView[] {
  const runs = new Map(data.runs.map(run => [run.runId, run]));
  return members.map(member => {
    const assigned = executions.filter(execution => execution.assigneeId === member.agentId);
    const current = assigned.find(execution => execution.ref.subjectId === member.currentTaskId);
    const active = assigned.filter(execution => {
      const run = runs.get(execution.ref.runId);
      return run !== undefined && !closedRuns.has(run.status);
    });
    const hasDownstream = active.some(source => executions.some(target => target.ref.runId === source.ref.runId &&
      target.ref.subjectType === source.ref.subjectType && ('dependsOn' in target.row ? target.row.dependsOn
        : target.predecessorStepIds).includes(source.ref.subjectId))) || data.pipelines.some(pipeline =>
      pipeline.edges.some(edge => pipeline.agentBindings[edge.from] === member.agentId));
    const statusSubjects = current && !active.includes(current) ? [...active, current] : active;
    const ownPending = data.approvals.filter(row => row.subjectType === 'agent' && row.subjectId === member.agentId && row.status === 'pending');
    const pendingApprovalIds = [...new Set([...ownPending.map(row => row.approvalId),
      ...active.flatMap(execution => pendingApprovals(execution, data.approvals))])];
    return { ...member, executions: assigned.map(execution => execution.ref), pendingApprovalIds,
      ...(current === undefined ? {} : { currentExecution: current.ref }), waitingForApproval: pendingApprovalIds.length > 0,
      failed: statusSubjects.some(execution => execution.row.status === 'failed'),
      needsReview: statusSubjects.some(execution => execution.row.status === 'needs_review' ||
        (runs.get(execution.ref.runId)?.status === 'needs_review' && runs.get(execution.ref.runId)?.currentTaskId === execution.ref.subjectId)),
      canSetExitGate: member.status === 'active' && hasDownstream,
    };
  });
}

function budgetBlocked(row: RoomRecord | AgentRecord): boolean {
  const usage = row.tokenUsage;
  return row.budget?.policy === 'terminate' && row.budget.limit > 0 && (row.budgetAlertState === 'terminate' || (usage !== undefined &&
    usage.uncachedInputTokens + usage.cacheReadTokens + usage.cacheWriteTokens + usage.outputTokens >= row.budget.limit));
}

function closedTurn(events: readonly NativeSessionEvent[], turn: string): boolean {
  return events.some(event => {
    if (event.type !== 'turn/end' || typeof event.data !== 'object' || event.data === null) return false;
    const data = event.data as Record<string, unknown>;
    if (String(data.turn ?? data.turnSeq) !== turn) return false;
    const reason = typeof data.reason === 'object' && data.reason !== null ? (data.reason as { kind?: unknown }).kind : data.reason;
    return typeof (reason ?? data.outcome) === 'string' && ['completed', 'aborted', 'error', 'max-tokens', 'interrupted',
      'user', 'user_stop', 'budget_exhausted'].includes(String(reason ?? data.outcome));
  });
}

async function recoverable(data: RoomSnapshot, run: RunRecord, execution: Execution, checkpoint: CheckpointRecord | undefined,
  member: AgentRecord | undefined, readSession: SessionEventReader | undefined,
): Promise<boolean> {
  const { reviewReason, claimedTurn } = execution.row;
  if (data.room.status !== 'active' || closedRuns.has(run.status) || !checkpoint || !claimedTurn || member?.status !== 'active' ||
    budgetBlocked(data.room) || budgetBlocked(member) || execution.interrupts.some(row => row.outcome === 'unknown')) return false;
  if (reviewReason === 'budget_exhausted') {
    if (checkpoint.status !== 'stopped' || checkpoint.stopReason !== 'budget_exhausted') return false;
    const events = await readSession?.(member.sessionId);
    return events !== undefined && closedTurn(events, claimedTurn);
  }
  return reviewReason !== undefined && resumableReasons.has(reviewReason) &&
    execution.interrupts.some(row => row.outcome === 'known' && row.resolution === 'TOOL_NOT_STARTED');
}

async function projectRecovery(data: RoomSnapshot, executions: readonly Execution[], readSession: SessionEventReader | undefined,
  canContinueExecution: boolean,
): Promise<RoomRecoveryRunView[]> {
  const groups = new Map<string | undefined, RoomRecoveryRunView & {
    canContinue: RoomRecoveryExecutionView[]; needsReview: RoomRecoveryExecutionView[]; messages: RoomRecoveryMessageView[];
  }>();
  const agents = new Map(data.agents.map(agent => [agent.agentId, agent]));
  const runs = new Map(data.runs.map(run => [run.runId, run]));
  function group(runId: string | undefined) {
    const current = groups.get(runId);
    if (current) return current;
    const run = runId === undefined ? undefined : runs.get(runId);
    const lastEventSeq = data.checkpoints.filter(row => row.runId === runId)
      .reduce<number | undefined>((seq, row) => Math.max(seq ?? 0, row.lastEventSeq), undefined);
    const item: RoomRecoveryRunView & {
      canContinue: RoomRecoveryExecutionView[]; needsReview: RoomRecoveryExecutionView[]; messages: RoomRecoveryMessageView[];
    } = {
      mode: run?.mode ?? data.room.mode, canContinue: [], needsReview: [], messages: [],
      ...(lastEventSeq === undefined ? {} : { lastEventSeq }), ...(runId === undefined ? {} : { runId }),
      ...(run === undefined ? {} : { status: run.status }), ...(run?.reviewReason === undefined ? {} : { reviewReason: run.reviewReason }),
      ...(run?.stopReason === undefined ? {} : { stopReason: run.stopReason }),
    };
    groups.set(runId, item);
    return item;
  }
  for (const run of data.runs) if (run.status === 'needs_review') group(run.runId);
  const messageGroups = new Map<string, string>();
  for (const execution of executions) {
    const run = runs.get(execution.ref.runId);
    if (!run || closedRuns.has(run.status) || execution.row.status !== 'needs_review') continue;
    const member = execution.assigneeId === undefined ? undefined : agents.get(execution.assigneeId);
    const checkpoints = execution.checkpoints.filter(row => row.attempt === execution.ref.attempt);
    const lastCheckpoint = checkpoints[0];
    const lastEventSeq = lastCheckpoint?.lastEventSeq ?? ('lastEventSeq' in execution.row ? execution.row.lastEventSeq : undefined);
    const trajectory = trajectoryFor(member, execution.row.claimedTurn);
    const messageIds = execution.messages.filter(message => {
      const attempt = executionAttempt(message);
      return attempt === undefined || attempt === execution.ref.attempt;
    }).map(message => message.messageId);
    for (const id of messageIds) messageGroups.set(id, run.runId);
    const item: RoomRecoveryExecutionView = { execution: execution.ref, title: execution.title, status: execution.row.status,
      checkpoints, interrupts: execution.interrupts, artifacts: artifactViews(execution, execution.ref.attempt), messageIds,
      pendingApprovalIds: pendingApprovals(execution, data.approvals),
      ...(lastCheckpoint === undefined ? {} : { lastCheckpoint }), ...(lastEventSeq === undefined ? {} : { lastEventSeq }),
      ...(execution.row.reviewReason === undefined ? {} : { reviewReason: execution.row.reviewReason }),
      ...(trajectory === undefined ? {} : { trajectory }) };
    const current = group(run.runId);
    const safe = canContinueExecution && await recoverable(data, run, execution, lastCheckpoint, member, readSession);
    (safe ? current.canContinue : current.needsReview).push(item);
  }
  for (const message of [...data.messages].sort(byCreated)) {
    const runId = message.runId ?? messageGroups.get(message.messageId);
    if (message.status !== 'suspended' && !messageGroups.has(message.messageId) && message.resumeCheckResult !== 'startup_sender_turn_open') continue;
    const run = runId === undefined ? undefined : runs.get(runId);
    const canDiscard = data.room.status === 'active' && message.status === 'suspended' &&
      (runId === undefined ? data.runs.some(row => !closedRuns.has(row.status)) : run !== undefined && !closedRuns.has(run.status));
    const target = agents.get(message.targetId ?? message.to);
    const trajectory = trajectoryFor(target, message.claimedTurn) ?? trajectoryFor(agents.get(message.from), message.senderTurn);
    const related = executions.filter(execution => execution.messages.includes(message));
    const attempt = executionAttempt(message);
    const { content: _content, payload: _payload, artifacts: _artifacts, idempotencyKey: _key,
      senderSessionId: _senderSessionId, senderTurn: _senderTurn, roomId: _roomId, ...fields } = message;
    group(runId).messages.push({ ...fields, contentRef: message.messageId,
      canDiscard, canResume: canDiscard && !budgetBlocked(data.room),
      executions: related.map(execution => refFor(execution, attempt ?? execution.ref.attempt)),
      ...(trajectory === undefined ? {} : { trajectory }) });
  }
  return [...groups.values()];
}

/** 只读投影，调用方在进入这里之前核验用户和房间归属。 */
export class RoomReadModels {
  constructor(private readonly options: RoomReadModelsOptions) {}

  /** 仅扫描名单、运行与审批表各一次，按已授权的房间聚合。 */
  async dashboard(rooms: readonly RoomRecord[]): Promise<RoomDashboardEntry[]> {
    const { ledger, readActivity, roundtableWaiting } = this.options;
    const groups = new Map(rooms.map(room => [room.roomId, {
      room, roster: new Array<AgentRecord>(), runs: new Array<RunRecord>(), approvals: new Array<ApprovalRecord>(),
    }]));
    const runRooms = new Map<string, string>();
    for (const run of ledger.list('runs')) {
      const group = groups.get(run.roomId);
      if (!group) continue;
      group.runs.push(run);
      runRooms.set(run.runId, run.roomId);
    }
    for (const agent of ledger.list('agents')) {
      if (visibleRoster(agent)) groups.get(agent.roomId)?.roster.push(agent);
    }
    for (const card of ledger.list('approvals')) {
      if (card.status === 'pending' && runRooms.get(card.runId) === card.roomId) groups.get(card.roomId)?.approvals.push(card);
    }
    const entries: RoomDashboardEntry[] = [];
    for (const { room, roster, runs, approvals } of groups.values()) {
      const { roomId, title, mode, status, tokenUsage } = room;
      const waiting = mode === 'roundtable' && status === 'active' && !!roundtableWaiting?.(roomId);
      const members: { activity: AgentActivity }[] = [];
      if (mode === 'roundtable' && status === 'active' && !waiting) {
        for (const member of roster) {
          if (member.status !== 'active') continue;
          const sample = await readActivity?.(member);
          const activity = typeof sample === 'string' ? sample : sample?.activity;
          if (activity) members.push({ activity });
          if (activity === 'running') break;
        }
      }
      const phase = roomPhase({ mode, status, runs: runs.sort(runOrder), members, roundtableWaiting: waiting });
      entries.push({ roomId, title, mode, status, phase, memberCount: roster.length,
        tokens: tokenUsage === undefined ? null : totalTokens(tokenUsage),
        approvals: approvals.sort(approvalOrder).map(({ approvalId, gateType, createdAt }) => ({ approvalId, kind: gateType, createdAt })),
      });
    }
    return entries;
  }

  async getRoom(roomId: string): Promise<RoomReadView | undefined> {
    const data = snapshotRoom(this.options.ledger, roomId);
    if (!data) return undefined;
    const executions = executionList(data);
    const rootAgentId = data.agents.find(member => member.sessionId === roomId && !member.parentAgentId)?.agentId ??
      data.agents.find(member => visibleRoster(member) && !member.parentAgentId)?.agentId;
    const readSession = this.requestSessionReader(data.room);
    const [events, recovery, samples] = await Promise.all([
      this.readEvents(data, readSession),
      projectRecovery(data, executions, readSession, this.options.canContinueExecution !== false),
      Promise.all(data.agents.map(agent => agent.status === 'active' ? this.options.readActivity?.(agent) : undefined)),
    ]);
    const members = new Map(data.agents.map((agent, index) => {
      const member = memberView(agent);
      const sample = samples[index];
      const owned = executions.filter(execution => execution.assigneeId === agent.agentId);
      const fallback = owned.some(execution => execution.row.status === 'running') ? 'running'
        : owned.some(execution => execution.row.status === 'awaiting_reply') ? 'waiting_input' : 'idle';
      const activity = agent.status === 'active' ? (typeof sample === 'string' ? sample : sample?.activity) ?? fallback : undefined;
      const lastActivityAt = (typeof sample === 'object' ? sample.lastActivityAt : undefined) ?? events.reduce<number | undefined>(
        (latest, event) => (event.actor === agent.agentId || (event.sourceTable === 'session' &&
          event.sourceId.slice(0, event.sourceId.lastIndexOf(':')) === agent.sessionId))
          ? Math.max(latest ?? 0, event.timestamp) : latest, undefined);
      return [agent.agentId, { ...member, ...(activity === undefined ? {} : { activity }),
        ...(lastActivityAt === undefined ? {} : { lastActivityAt }) } satisfies RoomMemberView];
    }));
    const roomMembers = [...members.values()];
    const roster = roomMembers.filter(visibleRoster);
    const inactiveMembers = roomMembers.filter(member => member.lifecycle === 'resident' && !visibleRoster(member));
    const graphMembers = roomMembers.filter(member => visibleRoster(member) ||
      (member.lifecycle === 'temporary' && member.status !== 'archived'));
    const edges = graphEdges(executions, graphMembers);
    const approvals = projectApprovals(data, executions, members, {});
    const messages = new Map(data.messages.map(message => [message.messageId, message]));
    const reports = [...data.reports].sort((a, b) => byCreated(b, a) || a.reportId.localeCompare(b.reportId)).flatMap(report => {
      const message = messages.get(report.reportId);
      return message?.kind === 'task_report' ? [projectReport(report, message)] : [];
    });
    const suspendedMessageCount = data.messages.filter(message => message.status === 'suspended').length;
    const pendingRecoveryCount = suspendedMessageCount + recovery.reduce((total, run) => total + run.canContinue.length +
      run.needsReview.length + (run.status === 'needs_review' && run.canContinue.length === 0 && run.needsReview.length === 0 ? 1 : 0), 0);
    const config = data.room.configSnapshot.debate;
    const state = data.debateState;
    const inputIds = new Set(state?.inputs.map(input => input.id));
    const originals = new Map<string, string>();
    if (state && config && readSession) {
      for (const event of await readSession(roomId) ?? []) {
        if (event.type !== 'user/message' || !event.messageId) continue;
        const text = readNativeMessageText(event.data, event.type);
        if (text) originals.set(event.messageId, text);
      }
    }
    const debate = config && state && data.room.mode === 'debate' && {
      ...config, phase: state.phase, version: state.version,
      ...(state.phase === 'speaking' && state.active && { activeInputIds: [...state.active.inputIds] }),
      ...(state.reason && { reason: state.reason }), ...(state.verdict && { verdict: state.verdict }),
      ...(state.phase === 'ended' && state.verdict && state.basis && { basis: {
        note: state.basis.note, argumentIds: state.basis.argumentIds.filter(id => state.arguments.some(point => point.id === id)),
        ...(state.basis.inputIds && { inputIds: state.basis.inputIds.filter(id => inputIds.has(id)) }),
      } }),
      arguments: state.arguments.map(node => ({ ...node, text: messages.get(node.id)?.content ?? '' })),
      inputs: state.inputs.map(({ id }) => ({ id, text: originals.get(id) ?? '' })),
    };
    return { ...data.room, ...(debate && { debate }), ...(rootAgentId === undefined ? {} : { rootAgentId }),
      ...(data.room.mode === 'roundtable' && this.options.roundtableWaiting?.(roomId) ? { roundtableWaiting: true } : {}),
      members: roster, ...(inactiveMembers.length > 0 && { inactiveMembers }),
      runs: projectRuns(data, executions, members), timeline: await projectTimeline(events, data, rootAgentId, readSession),
      nodes: projectNodes(data, executions, graphMembers), edges, approvals, reports, recovery, pipelines: data.pipelines,
      pendingApprovalCount: approvals.filter(card => card.status === 'pending').length, suspendedMessageCount, pendingRecoveryCount };
  }

  async listTimeline(roomId: string): Promise<readonly RoomTimelineEventView[]> {
    const data = snapshotRoom(this.options.ledger, roomId);
    if (!data) return [];
    const rootAgentId = data.agents.find(member => member.sessionId === roomId && !member.parentAgentId)?.agentId ??
      data.agents.find(member => visibleRoster(member) && !member.parentAgentId)?.agentId;
    const readSession = this.requestSessionReader(data.room);
    return projectTimeline(await this.readEvents(data, readSession), data, rootAgentId, readSession);
  }

  listApprovals(roomId: string, filter: RoomApprovalFilter = {}): readonly RoomApprovalView[] {
    const data = snapshotRoom(this.options.ledger, roomId);
    return data === undefined ? [] : projectApprovals(data, executionList(data),
      new Map(data.agents.map(agent => [agent.agentId, memberView(agent)])), filter);
  }

  getReport(roomId: string, reportId: string): RoomReportDetailView | undefined {
    const data = snapshotRoom(this.options.ledger, roomId);
    const report = data?.reports.find(row => row.reportId === reportId);
    const message = data?.messages.find(row => row.messageId === reportId);
    if (!report || message?.kind !== 'task_report') return undefined;
    const reworkRequest = message.payload?.reworkRequest;
    return { report: projectReport(report, message, data?.agents.find(agent => agent.agentId === report.fromAgentId)), content: message.content,
      ...(reworkRequest === undefined ? {} : { reworkRequest }) };
  }

  private requestSessionReader(room: RoomRecord): SessionEventReader | undefined {
    const read = this.options.readSession;
    if (!read) return undefined;
    const cache = new Map<string, ReturnType<SessionEventReader>>();
    return sessionId => {
      // 辩论公开视图只需根会话原话，不能因辩手私有日志缺失而无法查看或裁决。
      if (room.mode === 'debate' && sessionId !== room.roomId) return Promise.resolve(undefined);
      const pending = cache.get(sessionId) ?? read(sessionId);
      cache.set(sessionId, pending);
      return pending;
    };
  }

  private readEvents(data: RoomSnapshot, readSession: SessionEventReader | undefined): Promise<RoomTimelineEvent[]> {
    const options = { ledger: eventLedger(data), ...(readSession === undefined ? {} : { readSession }) };
    return (this.options.eventLog ?? new RoomEventLogView(options)).list(data.room.roomId);
  }
}
