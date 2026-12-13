import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  canUpdateTask, initialTaskState, transitionApproval, transitionCheckpoint, transitionMailbox, transitionRun, transitionTask,
} from '../state-machines';
import type { TaskState, TaskStatus } from '../state-machines';
import type { LedgerExpectedVersion, LedgerReader, LedgerTransaction, RunLedger } from '../storage';
import { ROOM_ADVANCED_DEFAULTS } from '../types';
import type {
  AgentRecord, ApprovalRecord, CheckpointRecord, JsonValue, PipelineNode, PipelineRecord, PipelineRunRecord,
  PipelineStepRecord, RoomRecord, RunRecord, TaskRecord,
} from '../types';
import { validateWriteScope } from './ArtifactValidator';
import { checkRoomPermission } from './room-permissions';
import type { RoomMessageActor } from './room-permissions';

const nonblank = z.string().refine(value => value.trim().length > 0);
const taskDraft = z.strictObject({
  title: nonblank,
  objective: nonblank,
  acceptance: z.array(nonblank),
  assigneeId: nonblank.optional(),
  execution: z.enum(['existing-member', 'temporary-agent']),
  temporaryRoleTemplateId: nonblank.optional(),
  temporaryRolePrompt: nonblank.optional(),
  writeScope: z.array(nonblank),
  dependsOn: z.array(nonblank),
  priority: z.enum(['normal', 'high', 'low']),
});
const createInput = taskDraft.extend({ parentTaskId: nonblank.optional() });
const approvedInput = taskDraft.extend({ localId: nonblank, parentLocalId: nonblank.nullish() });
const approvedTasks = z.array(approvedInput).min(1);
const updateInput = z.strictObject({
  taskId: nonblank,
  taskVersion: z.int().positive(),
  assigneeId: nonblank.optional(),
  acceptance: z.array(nonblank).optional(),
  writeScope: z.array(nonblank).optional(),
  status: z.literal('cancelled').optional(),
});

export type TaskErrorCode = 'task/invalid-input' | 'task/not-found' | 'task/invalid-tree' | 'task/invalid-write-scope' |
  'task/plan-required' | 'task/version-conflict' | 'task/update-conflict' | 'task/invalid-assignment' |
  'task/attempt-conflict' | 'task/rework-conflict' | 'task/retry-conflict' |
  'room/invalid-kind' | 'room/unknown-target' | 'room/forbidden-target';

/** 任务业务错误，供入口按 code 返回对应的反馈。 */
export class TaskError extends Error {
  constructor(readonly code: TaskErrorCode, message: string) {
    super(message);
    this.name = 'TaskError';
  }
}

/** 同一房间、同一次运行内的任务操作范围。 */
export interface TaskScope { roomId: string; runId: string }

/** 由可信入口提供的操作身份，模型回合服务于总线屏障。 */
export type TaskActor =
  | { source: 'model'; agentId: string; senderTurn?: string }
  | { source: 'user'; userId: string }
  | { source: 'system'; actorId: string };

/** 创建和修订的任务合同，取消通过修订入口的独立动作处理。 */
export type CreateTaskInput = z.input<typeof createInput>;
export type UpdateTaskInput = z.input<typeof updateInput>;
export type TaskWriteReceipt = { accepted: true; taskId: string; status: TaskStatus; taskVersion: number };

const attemptInput = z.strictObject({ taskId: nonblank, attempt: z.int().positive(), reason: nonblank });
const reworkInput = attemptInput.extend({ approvalId: nonblank.optional() });
/** 返工与重试指向明确的一次执行，返工可带已驳回的审批证据。 */
export type ExecutionAttemptInput = z.input<typeof attemptInput>;
export type ReworkInput = z.input<typeof reworkInput>;
export type ExecutionAttemptReceipt = { taskId: string; attempt: number; status: TaskStatus };

/** 已提交任务的树形查询条件和返回节点。 */
export interface TaskListQuery { rootTaskId?: string; status?: TaskStatus }
export type TaskTreeNode = Pick<TaskRecord, 'taskId' | 'parentTaskId' | 'title' | 'status' | 'taskVersion' |
  'assigneeId' | 'writeScope' | 'dependsOn' | 'artifactRef' | 'attempt' | 'createdAt'> & { children: TaskTreeNode[] };

/** 可追加到同一账本事务的任务指派请求，投递意图和顺序由总线处理。 */
export interface TaskAssignment extends TaskScope {
  actor: RoomMessageActor;
  senderSessionId: string;
  senderTurn?: string;
  to: string;
  kind: 'task_assign';
  content: string;
  payload: { title: string; acceptance: string[]; writeScope: string[]; isUpdate?: true };
  taskId: string;
  taskVersion: number;
  executionAttempt: number;
  idempotencyKey: string;
}

/** 任务依赖的账本、事务内入队及系统派发的可信绑定。 */
export interface TaskManagerDependencies {
  ledger: Pick<RunLedger, 'get' | 'list' | 'transaction'>;
  appendAssignment(tx: LedgerTransaction, assignment: TaskAssignment): { messageId: string };
  systemBinding?(reader: LedgerReader, task: TaskRecord): string | undefined;
  now?(): number;
  newId?(): string;
}

interface TaskContext { room: RoomRecord; run: RunRecord; root: AgentRecord }
interface Principal {
  actor: RoomMessageActor;
  id: string;
  sessionId: string;
  turn?: string;
}

function context(reader: LedgerReader, scope: TaskScope): TaskContext {
  const room = reader.get('rooms', scope.roomId);
  const run = reader.get('runs', scope.runId);
  if (!room || !run || run.roomId !== room.roomId) throw new TaskError('task/not-found', '房间或运行不存在');
  if (room.mode !== 'supervisor' || run.mode !== room.mode) {
    throw new TaskError('room/invalid-kind', '当前模式不使用主管专员任务');
  }
  const root = reader.list('agents').find(agent => agent.roomId === room.roomId && !agent.parentAgentId &&
    agent.lifecycle === 'resident' && agent.inRoster && agent.status !== 'archived');
  if (!root) throw new TaskError('room/unknown-target', '房间缺少主控档案');
  return { room, run, root };
}

function requireWritable({ room, run }: TaskContext): void {
  if (room.status !== 'active' || ['completed', 'failed', 'cancelled', 'archived'].includes(run.status)) {
    throw new TaskError('task/update-conflict', '房间或运行已结束，无法写入任务');
  }
}

function principal(reader: LedgerReader, { room, root }: TaskContext, actor: TaskActor): Principal {
  if (actor.source === 'model') {
    const agent = reader.get('agents', actor.agentId);
    if (agent?.roomId !== room.roomId || agent.status !== 'active') {
      throw new TaskError('room/forbidden-target', '调用成员不属于当前房间或未启用');
    }
    return {
      actor: { source: 'model', agent }, id: agent.agentId, sessionId: agent.sessionId,
      ...(actor.senderTurn === undefined ? {} : { turn: actor.senderTurn }),
    };
  }
  return { actor, id: actor.source === 'user' ? actor.userId : actor.actorId, sessionId: root.sessionId };
}

export function isPublishedTask(reader: LedgerReader, task: TaskRecord): boolean {
  if (!task.planId) return true;
  const plan = reader.get('plans', task.planId);
  return plan?.runId === task.runId && plan.status === 'approved' && plan.materializeStatus === 'completed';
}

function inScope(task: TaskRecord, scope: TaskScope): boolean {
  return task.roomId === scope.roomId && task.runId === scope.runId;
}

function findTask(reader: LedgerReader, scope: TaskScope, taskId: string): TaskRecord | undefined {
  const task = reader.get('tasks', taskId);
  return task && inScope(task, scope) && isPublishedTask(reader, task) ? task : undefined;
}

function assertAcyclic(start: string, readLinks: (id: string) => readonly string[] | undefined, visited = new Set<string>()): void {
  const visiting = new Set<string>();
  const stack = [{ id: start, leave: false }];
  while (stack.length) {
    const frame = stack.pop();
    if (!frame) break;
    const { id, leave } = frame;
    if (leave) {
      visiting.delete(id);
      visited.add(id);
      continue;
    }
    if (visited.has(id)) continue;
    const links = readLinks(id);
    if (!links || visiting.has(id)) throw new TaskError('task/invalid-tree', '父任务或依赖不存在、越过运行范围或形成环');
    visiting.add(id);
    stack.push({ id, leave: true });
    for (const link of links) stack.push({ id: link, leave: false });
  }
}

function parentLink(parent: string | null | undefined): string[] { return parent == null ? [] : [parent]; }

function readApprovedTasks(input: unknown) {
  const parsed = approvedTasks.safeParse(input);
  if (!parsed.success) throw new TaskError('task/invalid-tree', '计划任务字段无效或任务树为空');
  const items = new Map(parsed.data.map(item => [item.localId, item]));
  if (items.size !== parsed.data.length) throw new TaskError('task/invalid-tree', '计划条目编号重复');
  return items;
}

function validateExecution(input: CreateTaskInput): void {
  const { execution, assigneeId, temporaryRoleTemplateId, temporaryRolePrompt } = input;
  const temporary = execution === 'temporary-agent';
  if ((temporary && (assigneeId !== undefined || (!temporaryRoleTemplateId && !temporaryRolePrompt))) ||
      (!temporary && (temporaryRoleTemplateId || temporaryRolePrompt))) {
    throw new TaskError('task/invalid-input', '临时执行须提供角色模板或提示词，且与现有负责人互斥');
  }
}

function requireWriteScope(room: RoomRecord, paths: readonly string[]): void {
  if (paths.length === 0) return;
  const workspace = room.configSnapshot.workingDirectory;
  if (!workspace) throw new TaskError('task/invalid-write-scope', '房间没有工作区配置');
  validateWriteScope(workspace, paths);
}

function taskRecord(
  scope: TaskScope, input: CreateTaskInput, taskId: string, owner: string, temporaryParent: string, now: number, dispatch: boolean,
): TaskRecord {
  const { parentTaskId, assigneeId, temporaryRoleTemplateId, temporaryRolePrompt, execution } = input;
  const temporary = execution === 'temporary-agent';
  validateExecution(input);
  return {
    ...scope, taskId, status: initialTaskState(dispatch).status, taskVersion: 1, attempt: 1, retryCount: 0, reworkCount: 0,
    title: input.title, objective: input.objective, acceptance: input.acceptance, writeScope: input.writeScope,
    dependsOn: input.dependsOn, priority: input.priority, createdBy: owner, createdAt: now, updatedAt: now, execution,
    ...(parentTaskId === undefined ? {} : { parentTaskId }),
    ...(assigneeId === undefined ? {} : { assigneeId }),
    ...(temporaryRoleTemplateId === undefined ? {} : { temporaryRoleTemplateId }),
    ...(temporaryRolePrompt === undefined ? {} : { temporaryRolePrompt }),
    ...(temporary ? { temporaryParentAgentId: temporaryParent } : {}),
  };
}

function receipt({ taskId, status, taskVersion }: TaskRecord): TaskWriteReceipt {
  return { accepted: true, taskId, status, taskVersion };
}

/** 管理主管专员任务的合同、负责人和已批准计划的写入原语。 */
export class TaskManager {
  private readonly now: () => number;
  private readonly newId: () => string;

  constructor(private readonly deps: TaskManagerDependencies) {
    this.now = deps.now ?? Date.now;
    this.newId = deps.newId ?? randomUUID;
  }

  /** 查询已提交任务树，按状态筛选时保留匹配任务原有的父任务编号。 */
  listTasks(scope: TaskScope, actor: TaskActor, query: TaskListQuery = {}): TaskTreeNode[] {
    const reader = this.deps.ledger;
    const current = context(reader, scope);
    principal(reader, current, actor);
    const children = new Map<string | undefined, TaskRecord[]>();
    for (const row of reader.list('tasks').filter(row => inScope(row, scope) && isPublishedTask(reader, row))
      .sort((a, b) => a.createdAt - b.createdAt || a.taskId.localeCompare(b.taskId))) {
      const siblings = children.get(row.parentTaskId) ?? [];
      siblings.push(row);
      children.set(row.parentTaskId, siblings);
    }
    const collect = (tasks: readonly TaskRecord[]): TaskTreeNode[] => tasks.flatMap(row => {
      const descendants = collect(children.get(row.taskId) ?? []);
      if (query.status !== undefined && query.status !== row.status) return descendants;
      const { taskId, parentTaskId, title, status, taskVersion, assigneeId, writeScope, dependsOn, artifactRef, attempt, createdAt } = row;
      return [{ taskId, title, status, taskVersion, writeScope, dependsOn, attempt, createdAt, children: descendants,
        ...(parentTaskId === undefined ? {} : { parentTaskId }), ...(assigneeId === undefined ? {} : { assigneeId }),
        ...(artifactRef === undefined ? {} : { artifactRef }),
      }];
    });
    if (query.rootTaskId === undefined) return collect(children.get(undefined) ?? []);
    const rootTask = findTask(reader, scope, query.rootTaskId);
    return rootTask ? collect([rootTask]) : [];
  }

  /** 建立任务并追加首派消息，用户显式选择的临时角色技能可在同一事务中固化。 */
  async createTask(scope: TaskScope, actor: TaskActor, input: CreateTaskInput,
    temporaryRoleSkills?: readonly string[],
  ): Promise<TaskWriteReceipt> {
    const parsed = createInput.safeParse(input);
    if (!parsed.success) throw new TaskError('task/invalid-input', '任务字段无效');
    const request = parsed.data;
    const targetScope = { ...scope };
    const caller = { ...actor };
    const roleSkills = caller.source === 'user' && request.execution === 'temporary-agent' &&
      request.temporaryRoleTemplateId !== undefined && temporaryRoleSkills !== undefined ? [...temporaryRoleSkills] : undefined;
    return this.deps.ledger.transaction(tx => {
      const current = context(tx, targetScope);
      requireWritable(current);
      const author = principal(tx, current, caller);
      if (caller.source === 'system') throw new TaskError('room/forbidden-target', '系统创建任务须使用已批准的计划');
      if (current.room.configSnapshot.executionMode === 'approval-required') {
        const followsExistingWork = request.parentTaskId !== undefined || request.dependsOn.length > 0;
        const hasApprovedWork = current.run.currentPlanId !== undefined && tx.list('plans').some(plan =>
          plan.runId === current.run.runId && plan.status === 'approved' && plan.materializeStatus === 'completed',
        );
        if (!followsExistingWork || !hasApprovedWork) {
          throw new TaskError('task/plan-required', '主任务须由批准的计划创建，后续任务须关联同次运行中已有的任务');
        }
      }
      const parent = request.parentTaskId === undefined ? undefined : findTask(tx, targetScope, request.parentTaskId);
      if (request.parentTaskId !== undefined && !parent) throw new TaskError('task/invalid-tree', '父任务不在同一次运行中');
      if (caller.source === 'model' && author.id !== current.root.agentId && parent?.assigneeId !== author.id) {
        throw new TaskError('room/forbidden-target', '专员只能在分配给自己的任务下创建子任务');
      }
      const task = taskRecord(targetScope, request, this.newId(), author.id,
        caller.source === 'user' ? current.root.agentId : author.id, this.now(), request.assigneeId !== undefined);
      if (roleSkills !== undefined) task.temporaryRoleSkills = roleSkills;
      const row = (id: string) => id === task.taskId ? task : findTask(tx, targetScope, id);
      assertAcyclic(task.taskId, id => { const record = row(id); return record && parentLink(record.parentTaskId); });
      assertAcyclic(task.taskId, id => row(id)?.dependsOn);
      requireWriteScope(current.room, task.writeScope);
      this.write(tx, current, author, task, 'missing', 'task_create', task.assigneeId);
      return receipt(task);
    });
  }

  /** 按期望版本修订合同或取消，取消不会被解释为内容更新。 */
  async updateTask(scope: TaskScope, actor: TaskActor, input: UpdateTaskInput): Promise<TaskWriteReceipt> {
    const parsed = updateInput.safeParse(input);
    if (!parsed.success) throw new TaskError('task/update-conflict', '更新字段或版本无效');
    const request = parsed.data;
    const targetScope = { ...scope };
    const caller = { ...actor };
    return this.deps.ledger.transaction(tx => {
      const current = context(tx, targetScope);
      requireWritable(current);
      const author = principal(tx, current, caller);
      const task = findTask(tx, targetScope, request.taskId);
      if (!task) throw new TaskError('task/not-found', '任务不存在或尚未发布');
      if (caller.source === 'model' && author.id !== current.root.agentId &&
          (author.id !== task.createdBy || task.parentTaskId === undefined)) {
        throw new TaskError('room/forbidden-target', '专员只能修改自己创建的子任务');
      }
      if (task.taskVersion !== request.taskVersion) throw new TaskError('task/version-conflict', '任务合同版本已变化');
      const { assigneeId, acceptance, writeScope } = request;
      const changesContent = acceptance !== undefined || writeScope !== undefined;
      if (caller.source === 'system' && (request.status || changesContent || assigneeId === undefined)) {
        throw new TaskError('room/forbidden-target', '系统只能向已授权的负责人派发');
      }
      if (request.status === 'cancelled') {
        if (changesContent || assigneeId !== undefined) throw new TaskError('task/update-conflict', '取消须作为独立动作执行');
        return this.cancel(tx, current, author, task);
      }
      if ((!changesContent && assigneeId === undefined) || !canUpdateTask(task.status, assigneeId !== undefined) ||
          (assigneeId !== undefined && task.execution === 'temporary-agent')) {
        throw new TaskError('task/update-conflict', '当前合同不可修改或不可换负责人');
      }
      if (writeScope !== undefined) requireWriteScope(current.room, writeScope);
      const next: TaskRecord = { ...task, taskVersion: task.taskVersion + 1, updatedAt: this.now(),
        ...(acceptance === undefined ? {} : { acceptance }), ...(writeScope === undefined ? {} : { writeScope }),
        ...(assigneeId === undefined ? {} : { assigneeId }),
      };
      if (assigneeId !== undefined) {
        const assigned = transitionTask({ status: 'pending' }, { type: 'assign' });
        if (assigned) next.status = assigned.state.status;
      }
      this.write(tx, current, author, next, task.taskVersion, 'task_update',
        assigneeId ?? (task.status === 'assigned' ? task.assigneeId : undefined), task);
      return receipt(next);
    });
  }

  /** 检查计划提交者、任务合同与结构，得到可用于计算摘要的草案。 */
  preparePlanTasks(reader: LedgerReader, scope: TaskScope, submitterId: string, drafts: unknown) {
    const current = context(reader, scope);
    const author = principal(reader, current, { source: 'model', agentId: submitterId });
    if (author.id !== current.root.agentId) throw new TaskError('room/forbidden-target', '仅房间主控可提交计划');
    const items = readApprovedTasks(drafts);
    const parentsChecked = new Set<string>();
    const dependenciesChecked = new Set<string>();
    return [...items.values()].map(item => {
      const { localId, parentLocalId, assigneeId, temporaryRoleTemplateId, temporaryRolePrompt, ...contract } = item;
      validateExecution(item);
      if (item.execution === 'existing-member' && assigneeId === undefined) {
        throw new TaskError('task/invalid-tree', '已有成员执行的计划条目须指定负责人');
      }
      assertAcyclic(localId, id => { const draft = items.get(id); return draft && parentLink(draft.parentLocalId); }, parentsChecked);
      assertAcyclic(localId, id => items.get(id)?.dependsOn, dependenciesChecked);
      return { ...contract, localId, ...(parentLocalId == null ? {} : { parentLocalId }),
        ...(assigneeId === undefined ? {} : { assigneeId }),
        ...(temporaryRoleTemplateId === undefined ? {} : { temporaryRoleTemplateId }),
        ...(temporaryRolePrompt === undefined ? {} : { temporaryRolePrompt }),
      };
    });
  }

  /** 在首次提交和发布任务前复核工作区写入范围及已有执行者的授权。 */
  validatePlanAssignments(reader: LedgerReader, scope: TaskScope, submitterId: string,
    drafts: ReturnType<TaskManager['preparePlanTasks']>,
  ): void {
    const current = context(reader, scope);
    const author = principal(reader, current, { source: 'model', agentId: submitterId });
    for (const draft of drafts) {
      requireWriteScope(current.room, draft.writeScope);
      if (draft.assigneeId !== undefined) this.checkAssignment(reader, current, author.actor, draft.assigneeId);
    }
  }

  /** 从当前已批准的草案幂等暂存一个任务，编号表支持解析同一计划内的前向引用。 */
  writeApprovedTask(
    tx: LedgerTransaction, scope: TaskScope, planId: string, planLocalId: string, taskIds: ReadonlyMap<string, string>,
  ): TaskRecord {
    const current = context(tx, scope);
    requireWritable(current);
    const plan = tx.get('plans', planId);
    if (current.room.configSnapshot.executionMode !== 'approval-required' || current.run.currentPlanId !== planId ||
        plan?.runId !== scope.runId || plan.status !== 'approved') {
      throw new TaskError('task/plan-required', '只有当前已批准计划可写入草案任务');
    }
    const taskId = taskIds.get(planLocalId);
    if (!taskId?.trim()) throw new TaskError('task/invalid-tree', '计划条目缺少任务编号');
    const previous = tx.list('tasks').find(task => inScope(task, scope) && task.planId === planId && task.planLocalId === planLocalId);
    if (previous) {
      if (previous.taskId !== taskId) throw new TaskError('task/invalid-tree', '同一计划条目的任务编号已固定');
      return previous;
    }
    if (plan.materializeStatus !== 'running') throw new TaskError('task/plan-required', '计划未处于任务物化中');
    const items = readApprovedTasks(plan.content.tasks);
    const item = items.get(planLocalId);
    if (!item) throw new TaskError('task/invalid-tree', '计划条目不存在');
    assertAcyclic(planLocalId, id => { const draft = items.get(id); return draft && parentLink(draft.parentLocalId); });
    assertAcyclic(planLocalId, id => items.get(id)?.dependsOn);
    const mapped = new Set<string>();
    for (const localId of items.keys()) {
      const id = taskIds.get(localId);
      const written = id === undefined ? undefined : tx.get('tasks', id);
      if (!id?.trim() || mapped.has(id) || (written && (!inScope(written, scope) || written.planId !== planId || written.planLocalId !== localId))) {
        throw new TaskError('task/invalid-tree', '计划任务编号缺失、重复或已被占用');
      }
      mapped.add(id);
    }
    const { localId, parentLocalId, ...input } = item;
    const resolveId = (id: string) => {
      const mappedId = taskIds.get(id);
      if (!mappedId) throw new TaskError('task/invalid-tree', '计划引用缺少任务编号');
      return mappedId;
    };
    const record = taskRecord(scope, {
      ...input, dependsOn: input.dependsOn.map(resolveId),
      ...(parentLocalId == null ? {} : { parentTaskId: resolveId(parentLocalId) }),
    }, taskId, plan.submittedBy, plan.submittedBy, this.now(), false);
    requireWriteScope(current.room, record.writeScope);
    if (record.assigneeId !== undefined) {
      const author = principal(tx, current, { source: 'model', agentId: plan.submittedBy });
      this.checkAssignment(tx, current, author.actor, record.assigneeId);
    }
    return tx.put('tasks', { ...record, planId, planLocalId: localId, planVersion: plan.planVersion }, 'missing');
  }

  /** 计算本次要派发的完整输入指纹，供开工时写入检查点。 */
  readExecutionInputDigest(scope: TaskScope, taskId: string): string | undefined {
    const graph = new ExecutionGraph(this.deps.ledger, scope);
    return graph.inputDigest(graph.require(taskId));
  }

  /** 对已经交付的结果开启前向返工。工序以房间定义中的 reworkTo 为准。 */
  async rework(scope: TaskScope, actor: TaskActor, input: ReworkInput): Promise<ExecutionAttemptReceipt> {
    const request = reworkInput.parse(input);
    return this.deps.ledger.transaction(tx => this.stageRework(tx, scope, actor, request));
  }

  /** 把返工追加到既有账本事务，供节点审批驳回时使用。 */
  stageRework(tx: LedgerTransaction, scope: TaskScope, actor: TaskActor, input: ReworkInput): ExecutionAttemptReceipt {
    const request = reworkInput.parse(input);
    const graph = new ExecutionGraph(tx, scope);
    const source = graph.require(request.taskId);
    if (request.approvalId !== undefined && actor.source !== 'system') {
      throw new TaskError('room/forbidden-target', '节点审批驳回由系统发起返工');
    }
    const prior = request.approvalId === undefined ? undefined : tx.list('audit').find(row =>
      row.roomId === scope.roomId && row.action === 'rework/start' && row.detail?.approvalId === request.approvalId &&
      row.detail.runId === scope.runId && row.detail.sourceId === source.id && row.detail.sourceAttempt === request.attempt);
    if (prior) {
      const previousTarget = graph.require(prior.targetId);
      return { taskId: previousTarget.id, attempt: previousTarget.row.attempt, status: previousTarget.row.status };
    }
    const principalId = this.executionActor(graph, source, actor, request.approvalId);
    const target = graph.reworkStart(source);
    this.checkExecutionAttempt(source, request.attempt);
    const canRework = (execution: ExecutionSubject) => execution.row.status === 'completed' ||
      (execution.row.status === 'needs_review' && execution.row.reviewReason === 'rework_limit');
    if (!canRework(source) || !canRework(target) || graph.room.status !== 'active' ||
        ['failed', 'cancelled', 'archived'].includes(graph.run.status)) {
      throw new TaskError('task/rework-conflict', '当前运行或执行对象不允许返工');
    }
    const at = this.now();
    const next = this.advanceAttempt(tx, graph, target, 'rework', principalId, at);
    if (next.status === 'ready' || target.type === 'pipeline_step') this.invalidateDownstream(tx, graph, target, at);
    graph.audit(tx, this.newId(), target, principalId, 'rework/start', at, {
      sourceId: source.id, sourceAttempt: source.row.attempt, attempt: next.attempt, reason: request.reason,
      ...(request.approvalId === undefined ? {} : { approvalId: request.approvalId }),
    });
    graph.recordReworkProgress(tx, target, next.status, at);
    return next;
  }

  /** 对已失败的执行开新次数，单独累计失败重试次数。 */
  async retryFailed(scope: TaskScope, actor: TaskActor, input: ExecutionAttemptInput): Promise<ExecutionAttemptReceipt> {
    const request = attemptInput.parse(input);
    return this.deps.ledger.transaction(tx => {
      const graph = new ExecutionGraph(tx, scope);
      graph.requireOpen();
      const target = graph.require(request.taskId);
      this.checkExecutionAttempt(target, request.attempt);
      const id = actor.source === 'system' ? actor.actorId : this.executionActor(graph, target, actor);
      if (target.row.status !== 'failed' && !(target.row.status === 'needs_review' && target.row.reviewReason === 'retry_limit')) {
        throw new TaskError('task/retry-conflict', '仅已失败的执行可开启失败重试');
      }
      const at = this.now();
      const next = this.advanceAttempt(tx, graph, target, 'retry', id, at);
      graph.audit(tx, this.newId(), target, id, 'retry/start', at, { attempt: next.attempt, reason: request.reason });
      graph.recordReworkProgress(tx, target, next.status, at);
      return next;
    });
  }

  /** 上游完成或 gate 决定后，在同一事务中检查直接下游是否可复用或开启新一次执行。 */
  reconcileDownstream(
    tx: LedgerTransaction, scope: TaskScope, taskId: string,
    verifyOutput: (subject: ExecutionSubject) => boolean,
  ): void {
    const graph = new ExecutionGraph(tx, scope);
    if (!graph.isOpen) return;
    const previous = graph.require(taskId);
    if (!graph.isReleased(previous)) return;
    const at = this.now();
    const queue = graph.downstream(previous);
    const reconciled = new Set<string>();
    for (let index = 0; index < queue.length; index++) {
      const id = queue[index]?.id;
      if (id === undefined || reconciled.has(id)) continue;
      const target = graph.require(id);
      if (!graph.dependenciesReleased(target)) continue;
      // 只有所有输入就绪后才去重。不同长度的路径可能在稍后才到达同一个合流点。
      reconciled.add(id);
      if (target.type === 'pipeline_step' && target.row.status === 'skipped') {
        queue.push(...graph.downstream(target));
        continue;
      }
      if (target.row.status === 'blocked' && target.row.blockedByApprovalIds !== undefined) {
        const ready = transitionTask(executionState(target), {
          type: 'readiness_checked', dependenciesSatisfied: true, approvalsSatisfied: true,
        });
        if (ready) graph.write(tx, target, { status: ready.state.status }, at);
        continue;
      }
      if (target.row.status !== 'invalidated') continue;
      const nextDigest = graph.inputDigest(target);
      const inputsMatch = nextDigest !== undefined && nextDigest === target.row.lastCompletedInputDigest;
      const restored = transitionTask(executionState(target), { type: 'restore_result',
        inputsMatch: inputsMatch && graph.outputMayBeReused(target) && verifyOutput(target) });
      if (restored) {
        graph.write(tx, target, { status: restored.state.status }, at);
        graph.audit(tx, this.newId(), target, 'orchestrator', 'rework/restore-downstream', at, {
          attempt: target.row.attempt, ...(nextDigest === undefined ? {} : { inputDigest: nextDigest }),
        });
        const current = graph.require(id);
        if (graph.isReleased(current)) queue.push(...graph.downstream(current));
        continue;
      }
      const ready = transitionTask(executionState(target), {
        type: 'readiness_checked', dependenciesSatisfied: true, approvalsSatisfied: true,
      });
      if (!ready) continue;
      const next = this.advanceAttempt(tx, graph, target, 'rework', 'orchestrator', at, ready.state);
      if (next.status === 'ready' && target.type === 'task') this.invalidateDownstream(tx, graph, target, at);
      graph.audit(tx, this.newId(), target, 'orchestrator', 'rework/cascade', at, { attempt: next.attempt });
    }
  }

  private executionActor(graph: ExecutionGraph, subject: ExecutionSubject, actor: TaskActor, approvalId?: string): string {
    if (actor.source === 'user') return actor.userId;
    if (actor.source === 'system') {
      const approval = approvalId === undefined ? undefined : graph.reader.get('approvals', approvalId);
      if (approval?.status === 'rejected' && graph.ownsApproval(subject, approval) &&
          graph.assignee(subject) === approval.subjectId && subject.row.outputDigest === approval.outputDigest) return actor.actorId;
    } else {
      const agent = graph.reader.get('agents', actor.agentId);
      const assignee = graph.assignee(subject);
      const direct = assignee !== undefined && graph.reader.get('agents', assignee)?.parentAgentId === actor.agentId;
      if (agent?.roomId === graph.room.roomId && agent.status === 'active' && agent.inRoster &&
          (subject.type === 'task' ? direct : agent.lifecycle === 'resident' && !agent.parentAgentId)) return actor.agentId;
    }
    throw new TaskError('room/forbidden-target', '请通过汇报向上级请求返工，或由用户、流程经理或有效驳回发起');
  }

  private checkExecutionAttempt(subject: ExecutionSubject, attempt: number): void {
    if (subject.row.attempt !== attempt) throw new TaskError('task/attempt-conflict', '执行次数已变化');
  }

  private advanceAttempt(
    tx: LedgerTransaction, graph: ExecutionGraph, target: ExecutionSubject, kind: 'rework' | 'retry',
    actorId: string, now: number, state = executionState(target),
  ): ExecutionAttemptReceipt {
    const { row } = target;
    const retry = kind === 'retry';
    const count = retry ? row.retryCount : row.reworkCount;
    const limit = retry ? graph.room.configSnapshot.retryLimit ?? ROOM_ADVANCED_DEFAULTS.retryLimit
      : (target.type === 'pipeline_step' ? target.node.maxReworks : undefined) ??
        graph.room.configSnapshot.reworkLimit ?? ROOM_ADVANCED_DEFAULTS.reworkLimit;
    const proposed = transitionTask(state, { type: 'start_new_attempt', previousAttempt: row.attempt, attempt: row.attempt + 1 });
    if (!proposed) throw new TaskError(retry ? 'task/retry-conflict' : 'task/rework-conflict', '当前状态不能开始新的执行');
    if (count >= limit) {
      const review = transitionTask(proposed.state, { type: 'review_required' });
      if (!review) throw new TaskError('task/rework-conflict', '无法写入待核验状态');
      const saved = savedResult(target);
      graph.write(tx, target, { ...saved, status: review.state.status, reviewReason: retry ? 'retry_limit' : 'rework_limit' },
        now, oldEvidenceToReplace(saved));
      return { taskId: target.id, attempt: row.attempt, status: review.state.status };
    }
    for (const approval of graph.approvals()) {
      if (!graph.ownsApproval(target, approval)) continue;
      graph.removeApprovalBlock(tx, approval.approvalId, now);
      const status = transitionApproval(approval.status, { type: 'supersede' });
      if (!status) continue;
      tx.put('approvals', { ...approval, status, decidedBy: actorId, decidedAt: now, comment: '本次执行被新一次执行替换' });
      graph.audit(tx, this.newId(), target, actorId, 'rework/supersede-approval', now, { approvalId: approval.approvalId });
    }
    const saved = savedResult(target);
    graph.write(tx, target, { ...saved, status: proposed.state.status, attempt: row.attempt + 1,
      retryCount: row.retryCount + Number(retry), reworkCount: row.reworkCount + Number(!retry),
    }, now, ['claimedTurn', 'pendingQuestionIds', 'waitingSince', 'reviewReason', 'completionSource', 'completionNote',
      'inputDigest', 'outputDigest', 'artifactRef', 'outputRef', ...oldEvidenceToReplace(saved)]);
    return { taskId: target.id, attempt: row.attempt + 1, status: proposed.state.status };
  }

  private invalidateDownstream(tx: LedgerTransaction, graph: ExecutionGraph, source: ExecutionSubject, at: number): void {
    // 主管任务按层传播。流水线必须同时冻结整个可达子图，避免旁路先抵达合流点时复用旧结果。
    const pending = new Set(graph.downstream(source).map(step => step.id));
    for (const id of pending) {
      const target = graph.require(id);
      if (target.type === 'pipeline_step') {
        if (['assigned', 'running', 'awaiting_reply'].includes(target.row.status)) {
          throw new TaskError('task/rework-conflict', '请先结束依赖当前结果的在途工序');
        }
        for (const next of graph.downstream(target)) pending.add(next.id);
      }
      const invalidated = transitionTask(executionState(target), { type: 'invalidate' });
      if (!invalidated) continue;
      const saved = savedResult(target);
      graph.write(tx, target, { ...saved, status: invalidated.state.status }, at, oldEvidenceToReplace(saved));
      if (target.type !== 'pipeline_step') continue;
      for (const gate of graph.approvals()) {
        if (!graph.ownsApproval(target, gate) || gate.status !== 'pending') continue;
        const status = transitionApproval(gate.status, { type: 'supersede' });
        if (!status) continue;
        tx.put('approvals', { ...gate, status, decidedBy: 'orchestrator', decidedAt: at, comment: '上游返工，交接结果失效' });
        graph.removeApprovalBlock(tx, gate.approvalId, at);
        graph.audit(tx, this.newId(), target, 'orchestrator', 'rework/supersede-approval', at, { approvalId: gate.approvalId });
      }
    }
  }

  private checkAssignment(tx: LedgerReader, current: TaskContext, actor: RoomMessageActor, targetId: string, bindingAgentId?: string): void {
    const target = tx.get('agents', targetId);
    if (target?.roomId !== current.room.roomId || !target.inRoster || target.status === 'archived' || target.status === 'orphaned') {
      throw new TaskError('room/unknown-target', '负责人不是可用的房间常驻成员');
    }
    const permission = checkRoomPermission({ mode: current.room.mode, roomId: current.room.roomId, kind: 'task_assign',
      actor, target, rootAgentId: current.root.agentId, ...(bindingAgentId === undefined ? {} : { bindingAgentId }),
    });
    if (!permission.allowed) throw new TaskError(permission.code, '该来源未获授权指派此成员');
  }

  private write(
    tx: LedgerTransaction, current: TaskContext, author: Principal, task: TaskRecord, expected: LedgerExpectedVersion,
    action: 'task_create' | 'task_update', targetId?: string, previous?: TaskRecord,
  ): void {
    const isUpdate = previous?.status === 'assigned';
    let sender = author.actor;
    let binding = sender.source === 'system' && previous ? this.deps.systemBinding?.(tx, previous) : undefined;
    if (targetId !== undefined && isUpdate && sender.source === 'model' &&
        tx.get('agents', targetId)?.parentAgentId !== sender.agent.agentId) {
      // 主控可修订已有合同，沿用已授权的负责人及原模型回合。
      sender = { source: 'system', actorId: author.id };
      binding = previous?.assigneeId;
    }
    if (targetId !== undefined) {
      this.checkAssignment(tx, current, sender, targetId, binding);
      if (author.actor.source === 'model' && !author.turn?.trim()) {
        throw new TaskError('task/invalid-assignment', '模型发出的指派或修订必须绑定发送回合');
      }
    }
    tx.put('tasks', task, expected);
    if (targetId !== undefined) {
      const { messageId } = this.deps.appendAssignment(tx, {
        roomId: task.roomId, runId: task.runId, actor: sender, senderSessionId: author.sessionId,
        ...(author.turn === undefined ? {} : { senderTurn: author.turn }), to: targetId, kind: 'task_assign',
        content: task.objective, payload: { title: task.title, acceptance: task.acceptance, writeScope: task.writeScope,
          ...(isUpdate ? { isUpdate: true } : {}),
        }, taskId: task.taskId, taskVersion: task.taskVersion, executionAttempt: task.attempt,
        idempotencyKey: JSON.stringify(['task_assign', task.taskId, task.taskVersion, task.attempt]),
      });
      const message = tx.get('mailbox', messageId);
      if (message?.kind !== 'task_assign' || message.roomId !== task.roomId || message.runId !== task.runId ||
          message.taskId !== task.taskId || message.taskVersion !== task.taskVersion || message.targetId !== targetId ||
          (message.payload?.isUpdate === true) !== isUpdate) {
        throw new TaskError('task/invalid-assignment', '本次事务未写入对应的指派消息');
      }
    }
    this.audit(tx, task, author.id, action, previous);
  }

  private cancel(tx: LedgerTransaction, current: TaskContext, author: Principal, task: TaskRecord): TaskWriteReceipt {
    const state: TaskState = task.status === 'running' ? { status: task.status, claimedTurn: task.claimedTurn ?? '' }
      : task.status === 'awaiting_reply' ? { status: task.status, pendingQuestionIds: task.pendingQuestionIds ?? [], waitingSince: task.waitingSince ?? 0 }
      : { status: task.status };
    const cancelled = transitionTask(state, { type: 'cancel' });
    if (!cancelled) throw new TaskError('task/update-conflict', '任务当前状态不允许取消');
    const next = tx.put('tasks', { ...task, status: cancelled.state.status, taskVersion: task.taskVersion + 1, updatedAt: this.now() }, task.taskVersion);
    for (const message of tx.list('mailbox')) {
      if (message.kind !== 'task_assign' || message.roomId !== current.room.roomId || message.runId !== task.runId ||
          message.taskId !== task.taskId || (message.status !== 'queued' && message.status !== 'suspended')) continue;
      const transition = transitionMailbox(message.status, message.status === 'queued' ? { type: 'fail' }
        : { type: 'review_suspended', decision: 'discarded' });
      if (transition) tx.put('mailbox', { ...message, status: transition.status });
    }
    const checkpointStatus = cancelled.checkpoint;
    if (checkpointStatus) {
      for (const checkpoint of tx.list('checkpoints')) {
        if (checkpoint.runId !== task.runId || checkpoint.subjectType !== 'task' || checkpoint.subjectId !== task.taskId ||
            checkpoint.attempt !== task.attempt) continue;
        const status = transitionCheckpoint(checkpoint.status, checkpointStatus);
        if (status) tx.put('checkpoints', { ...checkpoint, status, stopReason: 'task_cancelled' });
      }
    }
    this.audit(tx, next, author.id, 'task_cancel', task);
    return receipt(next);
  }

  private audit(tx: LedgerTransaction, task: TaskRecord, actorId: string, action: string, previous?: TaskRecord): void {
    tx.put('audit', {
      auditId: this.newId(), roomId: task.roomId, actorId, action, targetType: 'task', targetId: task.taskId, createdAt: task.updatedAt,
      detail: { runId: task.runId, taskVersion: task.taskVersion, status: task.status,
        ...(previous ? { previousVersion: previous.taskVersion, previousStatus: previous.status } : {}),
        ...(task.assigneeId === undefined ? {} : { assigneeId: task.assigneeId }),
      },
    }, 'missing');
  }
}

// 完成写入和返工共用同一套执行对象、依赖和账本进度规则。
export type ExecutionSubject = { type: 'task'; id: string; row: TaskRecord } |
  { type: 'pipeline_step'; id: string; row: PipelineStepRecord; node: PipelineNode };

type ExecutionChanges = Partial<Omit<TaskRecord & PipelineStepRecord, 'taskId' | 'stepRunId' | 'runId' | 'roomId' | 'nodeId'>>;
type ClearedEvidence = 'claimedTurn' | 'pendingQuestionIds' | 'waitingSince' | 'reviewReason' | 'completionSource' |
  'completionNote' | 'inputDigest' | 'outputDigest' | 'artifactRef' | 'outputRef' |
  'lastCompletedArtifactRef' | 'lastCompletedInputDigest' | 'lastCompletedOutputDigest';

function oldEvidenceToReplace(saved: ExecutionChanges): readonly ClearedEvidence[] {
  return saved.lastCompletedAttempt === undefined ? []
    : ['lastCompletedArtifactRef', 'lastCompletedInputDigest', 'lastCompletedOutputDigest'];
}

export function executionState({ row }: ExecutionSubject): TaskState {
  if (row.status === 'running') return { status: row.status, claimedTurn: row.claimedTurn ?? '' };
  if (row.status === 'awaiting_reply') return {
    status: row.status, pendingQuestionIds: row.pendingQuestionIds ?? [], waitingSince: row.waitingSince ?? 0,
  };
  return { status: row.status };
}

export function executionOutputRef(subject: ExecutionSubject): string | undefined {
  return subject.type === 'task' ? subject.row.artifactRef : subject.row.outputRef;
}

function savedResult(subject: ExecutionSubject): ExecutionChanges {
  const { row } = subject;
  if (row.status !== 'completed' || row.lastCompletedAttempt === row.attempt) return {};
  const ref = executionOutputRef(subject);
  return { lastCompletedAttempt: row.attempt,
    ...(ref === undefined ? {} : { lastCompletedArtifactRef: ref }),
    ...(row.inputDigest === undefined ? {} : { lastCompletedInputDigest: row.inputDigest }),
    ...(row.outputDigest === undefined ? {} : { lastCompletedOutputDigest: row.outputDigest }),
  };
}

function stableJson(value: JsonValue): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value !== null && typeof value === 'object') return `{${Object.keys(value).sort()
    .map(key => `${JSON.stringify(key)}:${stableJson(value[key]!)}`).join(',')}}`;
  return JSON.stringify(value);
}

export function executionDigest(value: JsonValue): string {
  return createHash('sha256').update(stableJson(value)).digest('hex');
}

export class ExecutionGraph {
  readonly room: RoomRecord;
  readonly run: RunRecord;
  readonly pipeline: { run: PipelineRunRecord; definition: PipelineRecord } | undefined;

  constructor(readonly reader: LedgerReader, private readonly scope: TaskScope) {
    const room = reader.get('rooms', scope.roomId);
    const run = reader.get('runs', scope.runId);
    if (!room || run?.roomId !== room.roomId) throw new TaskError('task/not-found', '房间或运行不存在');
    if (room.mode !== run.mode || (run.mode !== 'supervisor' && run.mode !== 'pipeline')) {
      throw new TaskError('room/invalid-kind', '当前模式不处理任务或工序结果');
    }
    this.room = room;
    this.run = run;
    if (run.mode === 'pipeline') {
      const extension = reader.get('pipeline_runs', run.runId);
      const definition = extension ? reader.get('pipelines', extension.pipelineId) : undefined;
      if (!extension || extension.roomId !== room.roomId || definition?.roomId !== room.roomId) {
        throw new TaskError('task/not-found', '房间内的流水线定义或运行扩展不存在');
      }
      this.pipeline = { run: extension, definition };
    }
  }

  get isOpen(): boolean {
    return this.room.status === 'active' && !['completed', 'failed', 'cancelled', 'archived'].includes(this.run.status);
  }

  requireOpen(): void {
    if (!this.isOpen) throw new TaskError('task/update-conflict', '房间或运行已结束');
  }

  get(id: string): ExecutionSubject | undefined {
    if (!this.pipeline) {
      const task = findTask(this.reader, this.scope, id);
      return task && { type: 'task', id, row: task };
    }
    const step = this.reader.get('pipeline_steps', id);
    const node = this.pipeline.definition.nodes.find(item => item.nodeId === step?.nodeId);
    return step?.runId === this.run.runId && node ? { type: 'pipeline_step', id, row: step, node } : undefined;
  }

  require(id: string): ExecutionSubject {
    const subject = this.get(id);
    if (!subject) throw new TaskError('task/not-found', '执行对象不在当前运行或尚未发布');
    return subject;
  }

  private all(): ExecutionSubject[] {
    const ids = this.pipeline ? this.reader.list('pipeline_steps').map(row => row.stepRunId)
      : this.reader.list('tasks').map(row => row.taskId);
    return ids.flatMap(id => { const subject = this.get(id); return subject ? [subject] : []; });
  }

  assignee(subject: ExecutionSubject): string | undefined {
    if (subject.type === 'task') return subject.row.assigneeId;
    const bindings = this.pipeline?.definition.agentBindings;
    return bindings && Object.hasOwn(bindings, subject.node.nodeId) ? bindings[subject.node.nodeId] : undefined;
  }

  private stepForNode(nodeId: string): ExecutionSubject | undefined {
    const steps = this.reader.list('pipeline_steps').filter(row => row.nodeId === nodeId && row.runId === this.run.runId);
    if (steps.length > 1) throw new TaskError('task/invalid-tree', '同一次运行中工序节点重复');
    return steps[0] && this.get(steps[0].stepRunId);
  }

  reworkStart(subject: ExecutionSubject): ExecutionSubject {
    if (subject.type === 'task' || subject.node.reworkTo === undefined) return subject;
    const ancestors = new Set([subject.node.nodeId]);
    for (const id of ancestors) {
      for (const edge of this.pipeline?.definition.edges ?? []) if (edge.to === id) ancestors.add(edge.from);
    }
    if (!ancestors.has(subject.node.reworkTo)) throw new TaskError('task/rework-conflict', '工序返工点须是当前工序或其前序工序');
    const start = this.stepForNode(subject.node.reworkTo);
    if (!start) throw new TaskError('task/rework-conflict', '返工起点没有已记录工序');
    return start;
  }

  dependencyIds(subject: ExecutionSubject): (string | undefined)[] {
    if (subject.type === 'task') return [...new Set(subject.row.dependsOn)].sort();
    return this.pipeline?.definition.edges.filter(edge => edge.to === subject.node.nodeId)
      .map(edge => this.stepForNode(edge.from)?.id).sort() ?? [];
  }

  downstream(subject: ExecutionSubject): ExecutionSubject[] {
    if (subject.type === 'task') return this.all().filter(candidate =>
      candidate.type === 'task' && candidate.row.dependsOn.includes(subject.id));
    return this.pipeline?.definition.edges.filter(edge => edge.from === subject.node.nodeId).flatMap(edge => {
      const step = this.stepForNode(edge.to);
      return step ? [step] : [];
    }) ?? [];
  }

  /** 工序尚未实例化时，审批卡仍须列出其节点，已实例化的使用运行编号。 */
  downstreamRefs(subject: ExecutionSubject): string[] {
    if (subject.type === 'task') return this.downstream(subject).map(item => item.id);
    return this.pipeline?.definition.edges.filter(edge => edge.from === subject.node.nodeId)
      .map(edge => this.stepForNode(edge.to)?.id ?? edge.to) ?? [];
  }

  /** 单后继的旧回执兼容字段，分叉时不指定唯一后继。 */
  nextStepNode(subject: ExecutionSubject): string | undefined {
    if (subject.type !== 'pipeline_step') return undefined;
    const edges = this.pipeline?.definition.edges.filter(edge => edge.from === subject.node.nodeId);
    return edges?.length === 1 ? edges[0]?.to : undefined;
  }

  /** 仅供旧界面展示，任何一条分支结束都不能清空其他分支的展示位置。 */
  nextUnreleasedStep(subject: ExecutionSubject): string | undefined {
    if (subject.type !== 'pipeline_step' || !this.pipeline) return undefined;
    const nodes = this.pipeline.definition.nodes.map(node => node.nodeId);
    const unresolved = nodes.filter(id => {
      const step = this.stepForNode(id);
      return !step || (step.row.status !== 'completed' && step.row.status !== 'skipped');
    });
    return unresolved.find(id => this.stepForNode(id)?.row.status === 'running') ?? unresolved.find(id => {
      const step = this.stepForNode(id);
      return step && this.dependenciesReleased(step);
    }) ?? unresolved[0];
  }

  hasConcurrentStep(subject: ExecutionSubject): boolean {
    return subject.type === 'pipeline_step' && this.all().some(other => other.id !== subject.id &&
      (other.row.status === 'running' || other.row.status === 'awaiting_reply') && this.assignee(other) === this.assignee(subject));
  }

  checkpoint(subject: ExecutionSubject): CheckpointRecord | undefined {
    return this.reader.list('checkpoints').filter(row => row.runId === this.run.runId && row.subjectType === subject.type &&
      row.subjectId === subject.id && row.attempt === subject.row.attempt)
      .sort((a, b) => b.lastEventSeq - a.lastEventSeq || b.createdAt - a.createdAt || a.checkpointId.localeCompare(b.checkpointId))[0];
  }

  inputDigest(subject: ExecutionSubject): string | undefined {
    const inputs: JsonValue[] = [];
    const ids = this.dependencyIds(subject);
    const merge = subject.type === 'pipeline_step' && ids.length > 1;
    for (const id of ids) {
      const upstream = id === undefined ? undefined : this.get(id);
      if (!upstream) return undefined;
      const digest = upstream.row.status === 'skipped' ? 'skipped'
        : upstream.row.status === 'completed' ? upstream.row.outputDigest : undefined;
      if (digest === undefined) return undefined;
      inputs.push(merge ? [upstream.id, upstream.row.attempt, digest] : [upstream.id, digest]);
    }
    // 合流输入以所有前驱的证据为准，旧的单一 inputRef 不能代表整个输入集合。
    const inputRef = merge ? undefined : this.checkpoint(subject)?.inputRef ?? (subject.type === 'pipeline_step' ? subject.row.inputRef : undefined);
    const contract: JsonValue = subject.type === 'task' ? [subject.row.taskVersion, subject.row.objective,
      subject.row.acceptance, subject.row.writeScope] : [subject.node.inputContract, this.pipeline?.run.params ?? {}];
    return executionDigest(['execution-input', contract, inputRef ?? null, inputs]);
  }

  approvals(): ApprovalRecord[] {
    return this.reader.list('approvals').filter(row => row.roomId === this.room.roomId && row.runId === this.run.runId);
  }

  ownsApproval(subject: ExecutionSubject, approval: ApprovalRecord): boolean {
    return approval.roomId === this.room.roomId && approval.runId === this.run.runId && approval.gateType === 'node_exit' &&
      approval.attempt === subject.row.attempt && (subject.type === 'task' ? approval.taskId : approval.pipelineStepId) === subject.id;
  }

  matchesApproval(subject: ExecutionSubject, approval: ApprovalRecord): boolean {
    return this.ownsApproval(subject, approval) && approval.subjectId === this.assignee(subject) &&
      approval.outputDigest === subject.row.outputDigest;
  }

  private hasBlockingGate(subject: ExecutionSubject): boolean {
    if (subject.row.completionSource === 'manual') return false;
    const gates = this.approvals().filter(approval => this.ownsApproval(subject, approval));
    return gates.length > 0 && (!gates.some(approval => approval.status === 'approved' && this.matchesApproval(subject, approval)) ||
      gates.some(approval => approval.status === 'pending' || approval.status === 'rejected'));
  }

  isReleased(subject: ExecutionSubject): boolean {
    return subject.row.status === 'skipped' || (subject.row.status === 'completed' && !this.hasBlockingGate(subject));
  }

  outputMayBeReused(subject: ExecutionSubject): boolean {
    return subject.row.lastCompletedAttempt === subject.row.attempt && subject.row.lastCompletedOutputDigest !== undefined &&
      subject.row.lastCompletedOutputDigest === subject.row.outputDigest &&
      executionOutputRef(subject) === subject.row.lastCompletedArtifactRef &&
      !this.hasBlockingGate(subject);
  }

  dependenciesReleased(subject: ExecutionSubject): boolean {
    const dependencies = new Set(this.dependencyIds(subject));
    for (const id of dependencies) {
      const upstream = id === undefined ? undefined : this.get(id);
      if (!upstream || !this.isReleased(upstream)) return false;
      // 跳过的工序没有可失效的产物，上游返工期间仍须等待该路径恢复放行。
      if (upstream.type === 'pipeline_step' && upstream.row.status === 'skipped') {
        for (const prior of this.dependencyIds(upstream)) dependencies.add(prior);
      }
    }
    return (subject.row.blockedByApprovalIds ?? []).every(id => {
      const gate = this.reader.get('approvals', id);
      if (gate?.runId !== this.run.runId || gate.roomId !== this.room.roomId || gate.status !== 'approved') return false;
      const sourceId = gate.taskId ?? gate.pipelineStepId;
      const source = sourceId === undefined ? undefined : this.get(sourceId);
      return source !== undefined && this.matchesApproval(source, gate);
    });
  }

  removeApprovalBlock(tx: LedgerTransaction, approvalId: string, now: number): void {
    for (const subject of this.all()) {
      const ids = subject.row.blockedByApprovalIds;
      if (ids?.includes(approvalId)) this.write(tx, subject, { blockedByApprovalIds: ids.filter(id => id !== approvalId) }, now);
    }
  }

  write(tx: LedgerTransaction, subject: ExecutionSubject, changes: ExecutionChanges, now: number,
    clear: readonly ClearedEvidence[] = []): void {
    // 通过当前事务读回，保留同一事务较早暂存的其他字段。
    if (subject.type === 'task') {
      const row = tx.get('tasks', subject.id) ?? subject.row;
      const next = { ...row, ...changes, updatedAt: now };
      delete next.outputRef;
      delete next.inputRef;
      delete next.lastEventSeq;
      for (const key of clear) if (!Object.hasOwn(changes, key)) delete next[key];
      tx.put('tasks', next, row.taskVersion);
    } else {
      const row = tx.get('pipeline_steps', subject.id) ?? subject.row;
      const next = { ...row, ...changes };
      delete next.artifactRef;
      for (const key of clear) if (!Object.hasOwn(changes, key)) delete next[key];
      tx.put('pipeline_steps', next);
    }
  }

  audit(tx: LedgerTransaction, auditId: string, subject: ExecutionSubject, actorId: string, action: string, createdAt: number,
    detail: Record<string, JsonValue>): void {
    tx.put('audit', { auditId, roomId: this.room.roomId, actorId, action, targetType: subject.type, targetId: subject.id,
      createdAt, detail: { runId: this.run.runId, ...detail } }, 'missing');
  }

  recordReworkProgress(tx: LedgerTransaction, subject: ExecutionSubject, status: TaskStatus, now: number): void {
    const workRemains = this.hasRunnableWork();
    // 事后返工显式重开原 run，执行对象仍沿用原编号并向前增加 attempt。
    const next = this.run.status === 'completed' || this.run.status === 'needs_review' ? 'running' : this.run.status;
    const runStatus = status === 'needs_review' && !workRemains
      ? transitionRun(next, { type: 'require_review' }) ?? 'needs_review'
      : transitionRun(next, { type: 'branch_progress', hasRunnableWork: workRemains, waitingOnlyForApprovals: false }) ?? next;
    this.recordProgress(tx, runStatus, now, subject.type === 'pipeline_step' ? subject.node.nodeId : undefined);
  }

  hasRunnableWork(): boolean {
    const pendingAgents = new Set(this.approvals().filter(row => row.gateType === 'node_exit' && row.status === 'pending')
      .map(row => row.subjectId));
    return this.all().some(item => {
      if (item.row.status === 'running') return true;
      const assignee = this.assignee(item);
      if (assignee !== undefined && pendingAgents.has(assignee)) return false;
      const temporary = item.type === 'task' && item.row.execution === 'temporary-agent';
      return (item.row.status === 'assigned' || item.row.status === 'ready' ||
        (item.row.status === 'pending' && (assignee !== undefined || temporary))) && this.dependenciesReleased(item);
    });
  }

  hasUnresolvedExecution(): boolean {
    return this.all().some(item => ['awaiting_reply', 'needs_review', 'failed'].includes(item.row.status));
  }

  /** 仅在没有其他分支可以继续收件或执行时，才由局部待核验转到运行待核验。 */
  waitingForPipelineReview(): boolean {
    if (!this.pipeline) return false;
    const steps = this.all();
    return steps.some(step => step.row.status === 'needs_review') &&
      !steps.some(step => ['running', 'assigned', 'awaiting_reply'].includes(step.row.status));
  }

  hasModelLeaf(): boolean {
    if (!this.pipeline) return false;
    const parents = new Set(this.pipeline.definition.edges.map(edge => edge.from));
    return this.all().some(step => step.type === 'pipeline_step' && !parents.has(step.node.nodeId) &&
      step.row.status === 'completed' && step.row.completionSource !== 'manual');
  }

  isSettled(): boolean {
    if (!this.pipeline) return this.all().every(item => this.isReleased(item));
    return this.pipeline.definition.nodes.length > 0 && this.pipeline.definition.nodes.every(node => {
      const step = this.stepForNode(node.nodeId);
      return step !== undefined && this.isReleased(step) && this.dependenciesReleased(step);
    });
  }

  recordProgress(tx: LedgerTransaction, status: RunRecord['status'], now: number, nextNodeId?: string, clearStep = false): void {
    const run = tx.get('runs', this.run.runId) ?? this.run;
    const activeGateCount = this.approvals().filter(approval => approval.status === 'pending').length;
    tx.put('runs', { ...run, status, activeGateCount, updatedAt: now }, run.planVersion);
    if (this.pipeline) {
      const extension = tx.get('pipeline_runs', run.runId) ?? this.pipeline.run;
      const next = { ...extension, status, updatedAt: now };
      if (nextNodeId !== undefined) next.currentStepId = nextNodeId;
      if (clearStep) delete next.currentStepId;
      tx.put('pipeline_runs', next);
    }
  }
}
