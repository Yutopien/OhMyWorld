import { randomUUID } from 'node:crypto';
import { RoomMessageError } from '../bus';
import type { RoomAction } from '../contracts';
import type { RoomMessageBus, RoomPublishReceipt, RoomPublishRequest } from '../bus';
import { TaskError } from '../domain';
import type {
  ApprovalManager, BudgetMonitor, BudgetNotice, BudgetTarget, CompletionReceipt, CompletionWriter, CreateMemberInput,
  CreateTaskInput, ManualCompletionInput, MemberActor, MemberManager, MemberTaskDisposition, NodeResultInput, RemoveMemberInput, TaskActor, TaskListQuery,
  RoomSetup, TaskManager, TaskScope, UpdateTaskInput,
} from '../domain';
import { transitionMailbox, transitionRun, transitionTask } from '../state-machines';
import type { TaskState } from '../state-machines';
import type { LedgerReader, LedgerTransaction, RunLedger } from '../storage';
import type { AgentRecord, AuditRecord, MailboxRecord, PipelineStepRecord, RoomRecord, RunRecord, TaskRecord } from '../types';
import type { RunCoordinator, RootPendingReason } from './RunCoordinator';

export interface RoomLifecycleRuntime {
  /** 停止当前活动并保留原生 Inbox。 */
  stop(member: AgentRecord): Promise<void>;
  clearQueue(member: AgentRecord): Promise<void>;
  archive(member: AgentRecord): Promise<void>;
  /** 恢复原生归档标记，不启动轮次；Session 缺失返回 false。 */
  restore(member: AgentRecord): Promise<boolean>;
  /** 释放临时实例与归档其 Session，保留原生 Inbox。 */
  release(member: AgentRecord): Promise<void>;
  hasInboxEntry?(message: MailboxRecord): boolean | Promise<boolean>;
}

type LifecycleTarget =
  | { action: 'stopMember' | 'clearQueue' | 'archiveMember' | 'restoreMember'; roomId: string; agentId: string }
  | { action: 'terminateRun'; roomId: string; runId: string }
  | { action: 'terminateAll' | 'archiveRoom' | 'restoreRoom'; roomId: string };

export type RoomLifecycleAuthorization = LifecycleTarget & { userId: string };

/** 预算确认、提额和用户主动停止均须经过房间授权。 */
export type RoomBudgetAuthorization = BudgetTarget & { userId: string; action: 'acknowledge' | 'raiseLimit' | 'stop' };

type BudgetStop = ({ action: 'budgetStopMember'; roomId: string; agentId: string }
  | { action: 'budgetStopRoom'; roomId: string }) & { userId: string; requestId: string };
type LifecycleRequest = RoomLifecycleAuthorization | BudgetStop;
type LifecycleAction = LifecycleRequest['action'];

export interface RoomLifecycleOptions {
  ledger: Pick<RunLedger, 'transaction'>;
  runtime: RoomLifecycleRuntime;
  approvals: Pick<ApprovalManager, 'cancelForTermination'>;
  authorize(input: RoomLifecycleAuthorization): boolean | Promise<boolean>;
}

/** 从 DSH 原生工具运行上下文取得的成员、Session、回合及调用编号。 */
export interface RoomModelCall {
  agentId: string;
  sessionId: string;
  turn: string;
  callId: string;
}

/** 模型消息只携带业务字段，身份、运行和幂等键由应用层补齐。 */
export type RoomModelMessage = Pick<RoomPublishRequest, 'to' | 'content' | 'payload' | 'artifacts' |
  'taskId' | 'taskVersion' | 'correlationId' | 'turnAction' | 'deliveryIntent'> & {
  kind: 'question' | 'notice' | 'task_report' | 'task_assign';
};

/** 工具与其他入口共享的业务服务，同一次任务指派核验和消息入队共用账本事务。 */
export interface RoomModelServices {
  memory?: Pick<import('./room-recall').RoomRecall, 'list' | 'recall'>;
  messages?: { ledger: Pick<RunLedger, 'transaction'>; bus: Pick<RoomMessageBus, 'append'> };
  tasks?: Pick<TaskManager, 'createTask' | 'listTasks' | 'updateTask'>;
  results?: Pick<CompletionWriter, 'writeNodeResult'>;
  plans?: Pick<ApprovalManager, 'submitPlan'>;
  members?: Pick<MemberManager, 'create' | 'list' | 'remove'>;
}

/** 用户 Host 操作复用任务、审批、成员管理与总线；会话改名和发言交给原生端。 */
export interface RoomUserServices {
  ledger: Pick<RunLedger, 'transaction'>;
  tasks: Pick<TaskManager, 'createTask' | 'updateTask' | 'rework'>;
  members: Pick<MemberManager, 'create' | 'remove' | 'updateConfig'>;
  approvals: Pick<ApprovalManager, 'decide' | 'retryPlanMaterialization'>;
  reports: Pick<RoomMessageBus, 'readReport'>;
  coordinator: Pick<RunCoordinator, 'startPipeline' | 'onApprovalDecided' | 'reconcile' | 'releaseTemporary'>;
  debate?: Pick<import('./debate-scheduling').DebateScheduling, 'decide'>;
  roundtableScheduling?: { decide(roomId: string, userId: string, decision: 'continue' | 'finish'): Promise<boolean> };
  rename(roomId: string, title: string): Promise<string>;
  validateModel: RoomSetup['validateModel'];
  resolveRole?(room: RoomRecord, templateId: string): Promise<{ rolePrompt: string; skills?: readonly string[] } | undefined>;
  directMessage(member: AgentRecord, text: string, mode: 'chat' | 'steer'): Promise<void>;
}

export type RoomBusinessAction = Extract<RoomAction, { type: 'rename' | 'display' | 'settings' | 'createTask' | 'updateTask' |
  'rework' | 'createMember' | 'removeMember' | 'configureMember' | 'exitGate' | 'approve' | 'reject' | 'retryPlanMaterialization' | 'openReport' |
  'markReportRead' | 'chat' | 'steer' | 'startPipeline' | 'roundtableDecision' | 'debateDecision' }>;

export interface RoomOperationsOptions {
  ledger: Pick<RunLedger, 'get' | 'list'>;
  users?: RoomUserServices;
  completions?: Pick<CompletionWriter, 'completeManually'>;
  coordinator?: Pick<RunCoordinator, 'reconcile' | 'releaseTemporary'> &
    Partial<Pick<RunCoordinator, 'withSchedulingLock' | 'pendingWorkForRoot' | 'concludeRootTurn'>>;
  lifecycle?: RoomLifecycleOptions;
  budget?: {
    monitor: Pick<BudgetMonitor, 'acknowledge' | 'raiseLimit'>;
    authorize(input: RoomBudgetAuthorization): boolean | Promise<boolean>;
  };
  /** Host 尚未装配完整房间操作时，预算停止仍可使用同一检查点和原生 Stop 路径。 */
  budgetStop?: {
    ledger: Pick<RunLedger, 'transaction'>;
    runtime: Pick<RoomLifecycleRuntime, 'stop' | 'hasInboxEntry'>;
  };
  model?: RoomModelServices;
  /** 事实通知通过统一总线投递；缺省时仅返回投递结果为空。 */
  publish?: (request: RoomPublishRequest) => Promise<RoomPublishReceipt>;
  newId?(): string;
  now?(): number;
}

export class RoomOperationError extends Error {
  constructor(readonly code: 'room/forbidden' | 'room/unknown-target' | 'room/lifecycle-unavailable' | 'room/lifecycle-conflict' | 'room/tool-unavailable' | 'room/recall-unavailable', message: string) {
    super(message);
    this.name = 'RoomOperationError';
  }
}

const auditActions = {
  stopMember: 'stop', clearQueue: 'clear_queue', terminateRun: 'terminate', terminateAll: 'terminate_all',
  archiveRoom: 'archive', archiveMember: 'archive', restoreRoom: 'restore', restoreMember: 'restore',
  budgetStopMember: 'budget/stop', budgetStopRoom: 'budget/stop',
} satisfies Record<LifecycleAction, string>;

type LifecycleEffect = {
  memberIds: string[];
  runIds: string[];
  rosterIds: string[];
  messageIds: string[];
  archiveId?: string;
};

type LifecycleIntent = { record: AuditRecord; action: LifecycleAction; effect: LifecycleEffect };
type BudgetStopPort = NonNullable<RoomOperationsOptions['budgetStop']>;

type ExecutionTarget =
  | { type: 'task'; row: TaskRecord; agentId: string | undefined }
  | { type: 'pipeline_step'; row: PipelineStepRecord; agentId: string | undefined };

/** 应用服务给网页和模型工具共用的房间操作入口。 */
export class RoomOperations {
  private readonly now: () => number;
  private readonly newId: () => string;
  private readonly activeLifecycle = new Map<string, Promise<void>>();

  constructor(private readonly options: RoomOperationsOptions) {
    this.now = options.now ?? Date.now;
    this.newId = options.newId ?? randomUUID;
  }

  /** 工具守卫同时使用原生 Agent 与 Session 识别持久成员，包含已归档成员。 */
  findToolMember(identity: Pick<RoomModelCall, 'agentId' | 'sessionId'>) {
    const member = this.options.ledger.get('agents', identity.agentId);
    if (member?.sessionId !== identity.sessionId) return undefined;
    const room = this.options.ledger.get('rooms', member.roomId);
    return { member, room };
  }

  /** 确定本 Host 已接通的业务服务，供工具列表按实际能力展示。 */
  hasModelService(name: keyof RoomModelServices): boolean {
    return this.options.model?.[name] !== undefined;
  }

  /** 在原生工具身份下读摘要或单条原文，绝不发送、推进辩论或收轮。 */
  async recallModelMessage(call: RoomModelCall, ref: string) {
    const { member, room } = this.requireModelMember(call, true);
    const memory = this.modelService('memory');
    if (member.lifecycle !== 'resident' || member.tools.deny?.includes('room_message') ||
        (member.tools.allow && !member.tools.allow.includes('room_message'))) {
      throw new RoomOperationError('room/forbidden', '当前成员没有查阅权限');
    }
    try {
      const result = ref ? await memory.recall(room.roomId, ref, member.agentId) : await memory.list(room.roomId, member.agentId);
      this.requireModelMember(call, true);
      return result;
    } catch {
      throw new RoomOperationError('room/recall-unavailable', '引用不可用，请重新查询摘要');
    }
  }

  /** 消息联合入队后，返回账本中固化的收轮动作。 */
  async sendModelMessage(call: RoomModelCall, input: RoomModelMessage) {
    const { member, room } = this.requireModelMember(call, true);
    const { ledger, bus } = this.modelService('messages');
    return ledger.transaction(tx => {
      const scope = this.modelScope(member, room, call, input.taskId, tx);
      const { kind, payload } = input;
      if (payload && Buffer.byteLength(JSON.stringify(payload), 'utf8') > 64 * 1024) {
        throw new RoomMessageError('room/message-too-large', '结构化载荷超限');
      }
      const dispatch = kind === 'task_assign' && input.taskId !== undefined && scope !== undefined
        ? this.modelExecution(tx, room, input.taskId) : undefined;
      const receipt = bus.append(tx, {
        ...input, roomId: room.roomId, ...(scope && { runId: scope.runId }),
        actor: { source: 'model', agent: member }, senderSessionId: call.sessionId, senderTurn: call.turn,
        idempotencyKey: JSON.stringify(['room_message', call.turn, call.callId]),
        ...(dispatch && { executionAttempt: dispatch.attempt }),
      });
      const message = tx.get('mailbox', receipt.messageId);
      if (kind === 'task_assign') {
        const boundAgent = dispatch && ('taskId' in dispatch ? dispatch.assigneeId : this.pipelineAssignee(tx, room, dispatch));
        const version = dispatch && ('taskVersion' in dispatch ? dispatch.taskVersion : 1);
        if (!dispatch || !boundAgent || message?.targetId !== boundAgent) {
          throw new RoomMessageError('room/forbidden-target', '派发目标须与任务或工序的已授权负责人一致');
        }
        if (input.taskVersion !== version) throw new TaskError('task/version-conflict', '任务合同版本已变化');
        if ((dispatch.status !== 'assigned' && dispatch.status !== 'ready') || dispatch.blockedByApprovalIds?.length) {
          throw new TaskError('task/update-conflict', '当前执行对象尚未获准派发');
        }
      }
      if (!message) throw new Error('消息入队回执缺少账本记录');
      return { receipt, conclude: message.turnAction === 'end' };
    });
  }

  /** 模型提交结果，写入与幂等回放由统一完成服务核验。 */
  writeModelResult(call: RoomModelCall, input: NodeResultInput) {
    const { member, room, actor } = this.requireModelMember(call);
    return this.modelService('results').writeNodeResult(this.requireModelScope(member, room, call, input.taskId), actor, input);
  }

  /**
   * 主控确认无待办后主动收工。复核不通过时返回原因，由工具转成模型可见的反馈；
   * 通过则写审计并允许调用方结束本轮。
   */
  async finishModelTurn(call: RoomModelCall): Promise<{ concluded: true } | { concluded: false; reasons: readonly RootPendingReason[] }> {
    const { member, room } = this.requireModelMember(call);
    if (member.parentAgentId !== undefined) throw new RoomOperationError('room/forbidden', '仅主控可以主动收工');
    if (room.mode === 'roundtable') throw new RoomOperationError('room/forbidden', '圆桌模式由调度器收轮，主控不需要主动收工');
    const scope = this.requireModelScope(member, room, call);
    const coordinator = this.options.coordinator;
    if (!coordinator?.concludeRootTurn) throw new RoomOperationError('room/tool-unavailable', '房间工具尚未接通调度复核');
    return coordinator.concludeRootTurn(scope, member.agentId, member.sessionId, call.turn);
  }

  async createModelTask(call: RoomModelCall, input: CreateTaskInput) {
    const { member, room, actor } = this.requireModelMember(call);
    const scope = this.requireModelScope(member, room, call, input.parentTaskId ?? input.dependsOn[0]);
    const receipt = await this.modelService('tasks').createTask(scope, actor, input);
    if (input.execution === 'temporary-agent') await this.options.coordinator?.reconcile(scope);
    return receipt;
  }

  listModelTasks(call: RoomModelCall, input: TaskListQuery) {
    const { member, room, actor } = this.requireModelMember(call);
    return this.modelService('tasks').listTasks(this.requireModelScope(member, room, call, input.rootTaskId), actor, input);
  }

  updateModelTask(call: RoomModelCall, input: UpdateTaskInput) {
    const { member, room, actor } = this.requireModelMember(call);
    return this.modelService('tasks').updateTask(this.requireModelScope(member, room, call, input.taskId), actor, input);
  }

  submitModelPlan(call: RoomModelCall, input: unknown) {
    const { member, room, actor } = this.requireModelMember(call);
    return this.modelService('plans').submitPlan(this.requireModelScope(member, room, call), actor, input);
  }

  createModelMember(call: RoomModelCall, input: CreateMemberInput) {
    const { member } = this.requireModelMember(call);
    return this.modelService('members').create(member.roomId, { kind: 'agent', id: member.agentId }, input);
  }

  listModelMembers(call: RoomModelCall) {
    const { member } = this.requireModelMember(call);
    return this.modelService('members').list(member.roomId, { kind: 'agent', id: member.agentId });
  }

  async removeModelMember(call: RoomModelCall, input: RemoveMemberInput) {
    const { member } = this.requireModelMember(call);
    const removed = await this.modelService('members').remove(member.roomId, { kind: 'agent', id: member.agentId }, input);
    return { accepted: true, agentId: removed.agentId, status: removed.status };
  }

  private requireModelMember(call: RoomModelCall, message = false) {
    const location = this.findToolMember(call);
    if (location?.room?.status !== 'active' || location.member.status !== 'active' ||
        (location.member.lifecycle === 'resident' && !location.member.inRoster) || !call.turn || !call.callId) {
      throw new RoomOperationError('room/forbidden', '模型只能用当前活跃房间成员的原生回合身份调用工具');
    }
    if (location.room.mode === 'debate') {
      const debate = location.room.configSnapshot.debate;
      if (!message || !debate || ![debate.pro, debate.con].includes(location.member.agentId)) {
        throw new RoomOperationError('room/forbidden', '辩论仅允许辩手提交发言');
      }
    }
    const actor = { source: 'model', agentId: location.member.agentId, senderTurn: call.turn } as const;
    return { member: location.member, room: location.room, actor };
  }

  private modelService<Key extends keyof RoomModelServices>(key: Key): NonNullable<RoomModelServices[Key]> {
    const service = this.options.model?.[key];
    if (!service) throw new RoomOperationError('room/tool-unavailable', '房间工具尚未接通对应服务');
    return service;
  }

  private modelExecution(reader: LedgerReader, room: RoomRecord, subjectId: string) {
    return room.mode === 'pipeline' ? reader.get('pipeline_steps', subjectId) : reader.get('tasks', subjectId);
  }

  private pipelineAssignee(reader: LedgerReader, room: RoomRecord, step: PipelineStepRecord): string | undefined {
    const extension = reader.get('pipeline_runs', step.runId);
    const definition = extension && reader.get('pipelines', extension.pipelineId);
    const bindings = definition?.roomId === room.roomId ? definition.agentBindings : undefined;
    return bindings && Object.hasOwn(bindings, step.nodeId) ? bindings[step.nodeId] : undefined;
  }

  private modelScope(member: AgentRecord, room: RoomRecord, call: RoomModelCall, subjectId?: string,
    reader: LedgerReader = this.options.ledger): TaskScope | undefined {
    const subject = subjectId ? this.modelExecution(reader, room, subjectId) : undefined;
    const current = member.currentTaskId ? this.modelExecution(reader, room, member.currentTaskId) : undefined;
    const runId = subject?.runId ?? (current?.claimedTurn === call.turn ? current.runId : undefined);
    if (runId !== undefined) {
      const run = reader.get('runs', runId);
      if (run?.roomId !== room.roomId || run.mode !== room.mode ||
          (subject && 'roomId' in subject && subject.roomId !== room.roomId)) {
        throw new RoomOperationError('room/forbidden', '引用不属于当前房间');
      }
      return { roomId: room.roomId, runId };
    }
    const runs = reader.list('runs').filter(run => run.roomId === room.roomId && run.mode === room.mode);
    const openRuns = runs.filter(run => transitionRun(run.status, { type: 'terminate' }) !== undefined);
    const run = openRuns.length === 1 ? openRuns[0] : runs.length === 1 ? runs[0] : undefined;
    return run && { roomId: room.roomId, runId: run.runId };
  }

  private requireModelScope(member: AgentRecord, room: RoomRecord, call: RoomModelCall, subjectId?: string): TaskScope {
    const scope = this.modelScope(member, room, call, subjectId);
    if (!scope) throw new RoomOperationError('room/tool-unavailable', '当前回合没有可唯一定位的房间运行');
    return scope;
  }

  /** Host 核验身份后，从这里以用户身份调用共用业务服务。 */
  async performUserAction(roomId: string, userId: string, action: RoomBusinessAction) {
    const users = this.options.users;
    if (!users) throw new RoomOperationError('room/lifecycle-unavailable', '房间用户操作未装配');
    const room = this.options.ledger.get('rooms', roomId);
    if (!userId.trim() || room?.status !== 'active') throw new RoomOperationError('room/forbidden', '此房间当前不接受用户写入');
    const actor = { source: 'user', userId } as const;
    const memberActor = { kind: 'user', id: userId } as const;
    if (room.mode === 'debate' && (!room.configSnapshot.debate ||
        (action.type !== 'rename' && action.type !== 'debateDecision' && !(action.type === 'chat' && action.agentId === roomId)))) {
      throw new RoomOperationError('room/forbidden', '辩论房间仅接受主持人会话消息和用户裁决');
    }
    switch (action.type) {
      case 'debateDecision': {
        if (room.mode !== 'debate' || !users.debate || !Number.isSafeInteger(action.version) || action.version < 0 ||
            !['pro', 'con', 'draw', 'stop', 'retry'].includes(action.decision)) {
          throw new RoomOperationError('room/forbidden', '无效的辩论裁决');
        }
        await users.debate.decide(roomId, userId, action.decision, action.version, action.basis);
        return { accepted: true };
      }
      case 'rename': {
        const title = await users.rename(roomId, action.title);
        return this.changeRoomSettings(users, roomId, userId, { type: 'rename', title });
      }
      case 'roundtableDecision': {
        if (room.mode !== 'roundtable' || !await users.roundtableScheduling?.decide(roomId, userId, action.decision)) {
          throw new RoomOperationError('room/lifecycle-conflict', '圆桌当前没有待处理的轮次决定');
        }
        return { accepted: true };
      }
      case 'settings':
        if (action.summarizationModel !== undefined) {
          if (room.mode !== 'roundtable') throw new RoomOperationError('room/forbidden', '仅圆桌房间可以设置摘要模型');
          if (action.summarizationModel !== null) await users.validateModel(action.summarizationModel);
        }
        return this.changeRoomSettings(users, roomId, userId, action);
      case 'display':
      case 'exitGate': return this.changeRoomSettings(users, roomId, userId, action);
      case 'createTask': {
        const scope = { roomId, runId: action.runId };
        const input = action.input;
        const templateId = input.temporaryRoleTemplateId;
        const usesTemplate = input.execution === 'temporary-agent' && templateId !== undefined;
        const selected = usesTemplate ? await users.resolveRole?.(room, templateId) : undefined;
        if (usesTemplate && input.temporaryRolePrompt === undefined && users.resolveRole && !selected) {
          throw new RoomOperationError('room/unknown-target', '找不到已选择的临时角色模板');
        }
        const draft = selected ? { ...input, temporaryRolePrompt: input.temporaryRolePrompt ?? selected.rolePrompt } : input;
        const result = await users.tasks.createTask(scope, actor, draft, selected && (selected.skills ?? []));
        if (input.execution === 'temporary-agent') await users.coordinator.reconcile(scope);
        return result;
      }
      case 'updateTask': {
        const scope = { roomId, runId: action.runId };
        const result = await users.tasks.updateTask(scope, actor, action.input);
        if (action.input.status === 'cancelled') {
          await users.coordinator.releaseTemporary(scope, action.input.taskId);
          await users.coordinator.reconcile(scope);
        }
        return result;
      }
      case 'rework': {
        const { runId, taskId, attempt, reason } = action;
        const scope = { roomId, runId };
        const result = await users.tasks.rework(scope, actor, { taskId, attempt, reason });
        await users.coordinator.reconcile(scope);
        return result;
      }
      case 'createMember': return users.members.create(roomId, memberActor, action.input);
      case 'removeMember': {
        const { type: _type, ...input } = action;
        const removed = await users.members.remove(roomId, memberActor, input);
        if (this.options.coordinator) {
          for (const run of this.options.ledger.list('runs').filter(run => run.roomId === roomId && isOpenRun(run))) {
            await users.coordinator.reconcile({ roomId, runId: run.runId });
          }
        }
        return { agentId: removed.agentId, status: removed.status };
      }
      case 'configureMember': {
        const configured = await users.members.updateConfig(roomId, memberActor, action.agentId, action.input);
        return { agentId: configured.agentId, status: configured.status };
      }
      case 'retryPlanMaterialization': {
        const scope = { roomId, runId: action.runId };
        const plan = await users.approvals.retryPlanMaterialization(scope, actor, action.planId);
        await users.coordinator.reconcile(scope);
        return { planId: plan.planId, materializeStatus: plan.materializeStatus };
      }
      case 'approve':
      case 'reject': {
        const scope = { roomId, runId: action.runId };
        const result = await users.approvals.decide(scope, actor, {
          approvalId: action.approvalId, decision: action.type, comment: action.comment,
        });
        await users.coordinator.onApprovalDecided(scope);
        return result;
      }
      case 'openReport':
      case 'markReportRead': return users.reports.readReport(roomId, action.reportId, userId,
        action.type === 'openReport' ? 'open' : 'mark_read');
      case 'startPipeline': return users.coordinator.startPipeline({ roomId, runId: this.newId(), pipelineId: action.pipelineId,
        ...(action.params === undefined ? {} : { params: action.params }),
      });
      case 'chat':
      case 'steer': {
        const member = this.options.ledger.get('agents', action.agentId);
        if (member?.roomId !== roomId || member.status !== 'active' || !member.inRoster) {
          throw new RoomOperationError('room/unknown-target', '此成员当前不可用');
        }
        if (room.mode === 'debate' && !this.options.ledger.list('runs').some(run =>
          run.roomId === roomId && isOpenRun(run) && run.debate && run.debate.phase !== 'ended')) {
          throw new RoomOperationError('room/lifecycle-conflict', '当前辩论不接受新消息');
        }
        await users.directMessage(member, action.text, action.type);
        if (member.parentAgentId && (room.mode === 'supervisor' || room.mode === 'pipeline')) {
          const run = this.options.ledger.list('runs').find(row => row.roomId === roomId && isOpenRun(row));
          await this.notifyDirectChat({ roomId, ...(run && { runId: run.runId }) }, { targetAgentId: member.agentId, actorId: userId });
        }
        return { accepted: true };
      }
    }
  }

  private changeRoomSettings(users: RoomUserServices, roomId: string, userId: string,
    action: Extract<RoomBusinessAction, { type: 'rename' | 'display' | 'settings' | 'exitGate' }>) {
    return users.ledger.transaction(tx => {
      const room = tx.get('rooms', roomId);
      if (room?.status !== 'active') throw new RoomOperationError('room/forbidden', '请先恢复房间');
      const at = this.now();
      if (action.type === 'exitGate') {
        const member = tx.get('agents', action.agentId);
        if (member?.roomId !== roomId || !member.inRoster || member.status !== 'active') {
          throw new RoomOperationError('room/unknown-target', '此审批节点当前不可用');
        }
        const definitions = tx.list('pipelines').filter(row => row.roomId === roomId);
        const boundNodes = definitions.flatMap(row => row.nodes.filter(node => row.agentBindings[node.nodeId] === member.agentId)
          .map(node => row.edges.some(edge => edge.from === node.nodeId)));
        if (action.exitGate === 'user' && (room.mode === 'roundtable' || room.mode === 'debate' ||
            (room.mode === 'pipeline' && boundNodes.length > 0 && !boundNodes.includes(true)))) {
          throw new RoomOperationError('room/forbidden', '终点或当前模式不设节点交接审批');
        }
        tx.put('agents', { ...member, exitGate: action.exitGate });
      } else {
        const configSnapshot = { ...room.configSnapshot };
        if (action.type === 'display') {
          if (action.memberId !== undefined) {
            if (tx.get('agents', action.memberId)?.roomId !== roomId || action.visible === undefined) {
              throw new RoomOperationError('room/unknown-target', '显示设置需要本房间成员');
            }
            configSnapshot.memberVisibility = { ...configSnapshot.memberVisibility, [action.memberId]: action.visible };
          }
          if (action.onlyRoot !== undefined) configSnapshot.onlyRoot = action.onlyRoot;
        }
        if (action.type === 'settings') {
          if (action.executionMode !== undefined && room.mode !== 'supervisor') {
            throw new RoomOperationError('room/forbidden', '仅主管房间可以切换计划审批模式');
          }
          if (action.executionMode !== undefined) configSnapshot.executionMode = action.executionMode;
          if (action.maxRounds !== undefined) configSnapshot.maxRounds = action.maxRounds;
          if (action.hostParticipates !== undefined) {
            if (room.mode !== 'roundtable') throw new RoomOperationError('room/forbidden', '仅圆桌房间可以设置主持人是否参与讨论');
            configSnapshot.hostParticipates = action.hostParticipates;
          }
          if (action.summarizationModel === null) delete configSnapshot.summarizationModel;
          else if (action.summarizationModel !== undefined) configSnapshot.summarizationModel = action.summarizationModel;
          if (action.maxDepth !== undefined) configSnapshot.maxDepth = action.maxDepth;
          if (action.maxMembers === null) delete configSnapshot.maxMembers;
          else if (action.maxMembers !== undefined) configSnapshot.maxMembers = action.maxMembers;
          if (action.retryLimit !== undefined) configSnapshot.retryLimit = action.retryLimit;
          if (action.reworkLimit !== undefined) configSnapshot.reworkLimit = action.reworkLimit;
          if (action.timeoutMinutes !== undefined) configSnapshot.timeoutMinutes = action.timeoutMinutes;
        }
        tx.put('rooms', { ...room, configSnapshot, updatedAt: at,
          ...(action.type === 'rename' ? { title: action.title } : {}),
          ...(action.type === 'settings' && action.deliveryPolicy !== undefined ? { deliveryPolicy: action.deliveryPolicy } : {}),
        });
      }
      const agentId = action.type === 'exitGate' ? action.agentId : undefined;
      tx.put('audit', { auditId: this.newId(), roomId, actorId: userId, action: `room/${action.type}`,
        targetType: agentId === undefined ? 'room' : 'agent', targetId: agentId ?? roomId, createdAt: at, detail: {},
      }, 'missing');
      return { accepted: true };
    });
  }

  /** 成员移除前停止其执行；明确授权的接手人从新的 attempt 开始。 */
  async disposeMemberTasks(member: AgentRecord, disposition: MemberTaskDisposition, actor: MemberActor): Promise<void> {
    const lifecycle = this.options.lifecycle;
    if (!lifecycle) throw new RoomOperationError('room/lifecycle-unavailable', '成员任务处置未装配');
    const roomId = member.roomId;
    const collect = (reader: LedgerReader) => executionTargets(reader, reader.list('runs').filter(run => run.roomId === roomId && isOpenRun(run)))
      .filter(target => target.agentId === member.agentId && !['completed', 'failed', 'cancelled', 'skipped', 'invalidated'].includes(target.row.status));
    const work = async () => {
      const selected = collect(this.options.ledger);
      if (!selected.length) return;
      const successor = disposition.mode === 'reassign' ? disposition.successor : undefined;
      const pipelineCopies = new Map<string, { id: string; bindings: Record<string, string> }>();
      if (successor) {
        for (const target of selected) {
          if (target.row.reviewReason === 'tool_outcome_unknown' || target.row.blockedByApprovalIds?.length) {
            throw new RoomOperationError('room/lifecycle-conflict', '请先处理未知副作用或未决审批，再移交执行');
          }
          if (target.type !== 'pipeline_step') continue;
          const run = this.options.ledger.get('pipeline_runs', target.row.runId);
          const pipeline = run && this.options.ledger.get('pipelines', run.pipelineId);
          const node = pipeline?.nodes.find(item => item.nodeId === target.row.nodeId);
          if (pipeline?.roomId !== roomId || !node || node.role !== successor.role || (node.model &&
            (node.model.provider !== successor.provider || node.model.model !== successor.model))) {
            throw new RoomOperationError('room/lifecycle-conflict', '接手人须匹配工序的角色和模型配置');
          }
          const copy = pipelineCopies.get(target.row.runId) ?? { id: this.newId(), bindings: { ...pipeline.agentBindings } };
          copy.bindings[target.row.nodeId] = successor.agentId;
          pipelineCopies.set(target.row.runId, copy);
        }
      }
      await lifecycle.runtime.stop(member);
      await lifecycle.runtime.clearQueue(member);
      await lifecycle.ledger.transaction(tx => {
        const liveSuccessor = successor && tx.get('agents', successor.agentId);
        if (successor && (liveSuccessor?.roomId !== roomId || liveSuccessor.status !== 'active' || !liveSuccessor.inRoster)) {
          throw new RoomOperationError('room/unknown-target', '接手人当前已不可用');
        }
        const at = this.now();
        for (const [runId, copy] of pipelineCopies) {
          const instance = tx.get('pipeline_runs', runId);
          const previous = instance && tx.get('pipelines', instance.pipelineId);
          if (!previous || !instance) throw new RoomOperationError('room/lifecycle-conflict', '流水线绑定已变化');
          tx.put('pipelines', { ...previous, pipelineId: copy.id, agentBindings: copy.bindings }, 'missing');
          tx.put('pipeline_runs', { ...instance, pipelineId: copy.id, updatedAt: at });
        }
        for (const target of selected) {
          // 只处置停止前观察到、且提交时仍是同一 attempt 的执行。
          const subjectId = target.type === 'task' ? target.row.taskId : target.row.stepRunId;
          const row = target.type === 'task' ? tx.get('tasks', subjectId) : tx.get('pipeline_steps', subjectId);
          if (!row || row.attempt !== target.row.attempt || ['completed', 'failed', 'cancelled', 'skipped', 'invalidated'].includes(row.status)) continue;
          const current: ExecutionTarget = 'taskId' in row ? { type: 'task', row, agentId: member.agentId }
            : { type: 'pipeline_step', row, agentId: member.agentId };
          this.stopExecution(tx, current, at, successor ? 'needs_review' : 'cancelled', 'member_removed');
          if (successor) {
            const attempt = row.attempt + 1;
            const transition = transitionTask({ status: 'needs_review' }, { type: 'start_new_attempt', previousAttempt: row.attempt, attempt });
            if (!transition || transition.state.status !== 'ready') throw new RoomOperationError('room/lifecycle-conflict', '无法建立接手执行次数');
            const { claimedTurn: _turn, pendingQuestionIds: _questions, waitingSince: _wait, reviewReason: _review,
              inputDigest: _input, outputDigest: _output, completionSource: _source, completionNote: _note, ...contract } = row;
            if ('taskId' in contract) tx.put('tasks', { ...contract, status: 'ready', attempt,
              assigneeId: successor.agentId, taskVersion: contract.taskVersion + 1, updatedAt: at }, contract.taskVersion);
            else tx.put('pipeline_steps', { ...contract, status: 'ready', attempt });
          }
          for (const message of tx.list('mailbox').filter(msg => msg.roomId === roomId && msg.taskId === subjectId &&
              msg.targetId === member.agentId && msg.kind === 'task_assign' && (msg.status === 'queued' || msg.status === 'delivering'))) {
            const next = transitionMailbox(message.status, { type: 'fail' });
            if (next) tx.put('mailbox', { ...message, status: next.status });
          }
          tx.put('audit', { auditId: this.newId(), roomId, actorId: actor.id, action: `member/${disposition.mode}`,
            targetType: target.type, targetId: subjectId, createdAt: at,
            detail: { runId: row.runId, agentId: member.agentId, attempt: row.attempt,
              ...(successor && { successorAgentId: successor.agentId, nextAttempt: row.attempt + 1 }) },
          }, 'missing');
        }
      });
    };
    const coordinator = this.options.coordinator;
    if (coordinator?.withSchedulingLock) await coordinator.withSchedulingLock(roomId, work);
    else await work();
  }

  /** 用户核验产物后人工完成，并立即按依赖调度可执行下游。 */
  async completeManually(scope: TaskScope, userId: string, input: ManualCompletionInput): Promise<CompletionReceipt> {
    const { completions, coordinator } = this.options;
    if (!completions || !coordinator) throw new RoomOperationError('room/lifecycle-unavailable', '人工完成未装配');
    const actor: TaskActor = { source: 'user', userId };
    const receipt = await completions.completeManually(scope, actor, input);
    await coordinator.reconcile(scope);
    await coordinator.releaseTemporary(scope, input.taskId);
    return receipt;
  }

  stopMember(roomId: string, userId: string, agentId: string): Promise<void> {
    return this.applyLifecycle({ action: 'stopMember', roomId, userId, agentId });
  }

  clearQueue(roomId: string, userId: string, agentId: string): Promise<void> {
    return this.applyLifecycle({ action: 'clearQueue', roomId, userId, agentId });
  }

  terminateRun(scope: TaskScope, userId: string): Promise<void> {
    return this.applyLifecycle({ ...scope, action: 'terminateRun', userId });
  }

  terminateAll(roomId: string, userId: string): Promise<void> {
    return this.applyLifecycle({ action: 'terminateAll', roomId, userId });
  }

  archiveRoom(roomId: string, userId: string): Promise<void> {
    return this.applyLifecycle({ action: 'archiveRoom', roomId, userId });
  }

  archiveMember(roomId: string, userId: string, agentId: string): Promise<void> {
    return this.applyLifecycle({ action: 'archiveMember', roomId, userId, agentId });
  }

  restoreRoom(roomId: string, userId: string): Promise<void> {
    return this.applyLifecycle({ action: 'restoreRoom', roomId, userId });
  }

  restoreMember(roomId: string, userId: string, agentId: string): Promise<void> {
    return this.applyLifecycle({ action: 'restoreMember', roomId, userId, agentId });
  }

  /** 用户确认预算告警。 */
  async acknowledgeBudget(target: BudgetTarget, userId: string): Promise<boolean> {
    const { monitor } = await this.authorizeBudget(target, userId, 'acknowledge');
    return monitor.acknowledge(target, userId);
  }

  /** 用户提高额度或切换房间限额，随后可使用既有恢复入口。 */
  async raiseBudget(target: BudgetTarget, userId: string, limit: number): Promise<boolean> {
    const { monitor } = await this.authorizeBudget(target, userId, 'raiseLimit');
    return monitor.raiseLimit(target, userId, limit);
  }

  /** 用户从预算横幅停止对应 Agent 或房间，并保留检查点。 */
  async stopFromBudget(target: BudgetTarget, userId: string): Promise<void> {
    await this.authorizeBudget(target, userId, 'stop');
    await this.applyBudgetStop(target, userId, this.newId());
  }

  /** 系统预算熔断，同一条持久告警补齐时沿用原停止意图。 */
  stopForBudget(notice: BudgetNotice): Promise<void> {
    return this.applyBudgetStop(notice, 'orchestrator', notice.noticeId);
  }

  private async authorizeBudget(target: BudgetTarget, userId: string, action: RoomBudgetAuthorization['action']) {
    const budget = this.options.budget;
    if (!budget) throw new RoomOperationError('room/lifecycle-unavailable', '预算操作未装配');
    if (!userId.trim() || !await budget.authorize({ ...target, userId, action })) {
      throw new RoomOperationError('room/forbidden', '当前用户未获预算操作授权');
    }
    return budget;
  }

  private async applyBudgetStop(target: BudgetTarget, userId: string, requestId: string): Promise<void> {
    const dependencies = this.options.budgetStop ?? this.options.lifecycle;
    if (!dependencies) throw new RoomOperationError('room/lifecycle-unavailable', '预算停止未装配');
    const { roomId, agentId } = target;
    const input: BudgetStop = agentId === undefined ? { action: 'budgetStopRoom', roomId, userId, requestId }
      : { action: 'budgetStopMember', roomId, agentId, userId, requestId };
    const auditId = `budget/stop:${requestId}`;
    await this.serializeLifecycle(roomId, async () => {
      if (this.options.ledger.get('audit', `${auditId}:completed`)) return;
      const old = this.options.ledger.get('audit', auditId);
      if (old) return this.completeBudgetIntent(dependencies, readIntent(old));
      const inserted = await this.readInserted(dependencies.runtime, this.options.ledger.list('mailbox').filter(row =>
        (row.status === 'queued' || row.status === 'delivering') && this.affectsMailbox(input, row)));
      const prepare = () => dependencies.ledger.transaction(tx => this.prepareIntent(tx, input, agentId ?? roomId, inserted));
      const coordinator = this.options.coordinator;
      const intent = await (coordinator?.withSchedulingLock ? coordinator.withSchedulingLock(roomId, prepare) : prepare());
      if (intent) await this.completeBudgetIntent(dependencies, intent);
    });
  }

  private async completeBudgetIntent(dependencies: BudgetStopPort, intent: LifecycleIntent): Promise<void> {
    await this.reconcileInserted(dependencies, intent);
    const members = membersInTreeOrder(this.options.ledger, intent.record.roomId);
    for (const member of members.filter(item => intent.effect.memberIds.includes(item.agentId) && item.status !== 'archived')) {
      await dependencies.runtime.stop(member);
    }
    await this.reconcileInserted(dependencies, intent);
    await dependencies.ledger.transaction(tx => tx.put('audit', {
      ...intent.record, auditId: completionId(intent.record), action: 'budget/stop', createdAt: this.now(),
      detail: { ...intent.record.detail, lifecycleIntentId: intent.record.auditId },
    }, 'missing'));
  }

  /** 联合写入修复之后，继续已授权但原生动作尚未完成的操作。 */
  async recoverLifecycleIntents(): Promise<void> {
    const dependencies = this.options.lifecycle;
    const budget = this.options.budgetStop;
    if (!dependencies && !budget) return;
    const roomIds = new Set(this.pendingIntents().map(intent => intent.record.roomId));
    for (const roomId of roomIds) {
      await this.serializeLifecycle(roomId, async () => {
        for (const intent of this.pendingIntents(roomId)) {
          if (dependencies) await this.completeIntent(dependencies, intent);
          else if (budget && (intent.action === 'budgetStopMember' || intent.action === 'budgetStopRoom')) {
            await this.completeBudgetIntent(budget, intent);
          }
        }
      });
    }
  }

  private async applyLifecycle(input: RoomLifecycleAuthorization): Promise<void> {
    const dependencies = this.options.lifecycle;
    if (!dependencies) throw new RoomOperationError('room/lifecycle-unavailable', '房间生命周期操作未装配');
    if (typeof input.userId !== 'string' || !input.userId.trim() || !(await dependencies.authorize(input))) {
      throw new RoomOperationError('room/forbidden', '当前用户未获房间操作授权');
    }
    await this.serializeLifecycle(input.roomId, async () => {
      const targetId = 'agentId' in input ? input.agentId : 'runId' in input ? input.runId : input.roomId;
      const pending = this.pendingIntents(input.roomId);
      for (const intent of pending) await this.completeIntent(dependencies, intent);
      if (pending.some(intent => intent.action === input.action && intent.record.targetId === targetId)) return;
      const inserted = dependencies.runtime.hasInboxEntry && ['archiveMember', 'archiveRoom', 'terminateRun', 'terminateAll'].includes(input.action)
        ? await this.readInserted(dependencies.runtime, this.options.ledger.list('mailbox').filter(row =>
          (row.status === 'queued' || row.status === 'delivering') && this.affectsMailbox(input, row)))
        : new Set<string>();
      const prepare = () => dependencies.ledger.transaction(tx => this.prepareIntent(tx, input, targetId, inserted));
      const coordinator = this.options.coordinator;
      const intent = await (coordinator?.withSchedulingLock ? coordinator.withSchedulingLock(input.roomId, prepare) : prepare());
      if (intent) await this.completeIntent(dependencies, intent);
    });
  }

  private async serializeLifecycle(roomId: string, work: () => Promise<void>): Promise<void> {
    const previous = this.activeLifecycle.get(roomId) ?? Promise.resolve();
    const next = previous.then(work, work);
    this.activeLifecycle.set(roomId, next);
    try {
      await next;
    } finally {
      if (this.activeLifecycle.get(roomId) === next) this.activeLifecycle.delete(roomId);
    }
  }

  private pendingIntents(roomId?: string): LifecycleIntent[] {
    const ledger = this.options.ledger;
    return ledger.list('audit').flatMap(record => {
      if (record.action !== 'lifecycle/intent' || (roomId !== undefined && record.roomId !== roomId) ||
          ledger.get('audit', completionId(record))) return [];
      return [readIntent(record)];
    });
  }

  private prepareIntent(tx: LedgerTransaction, input: LifecycleRequest, targetId: string,
    inserted: ReadonlySet<string>): LifecycleIntent | undefined {
    const { action, roomId, userId } = input;
    const room = tx.get('rooms', roomId);
    if (!room) throw new RoomOperationError('room/unknown-target', '房间不存在');
    if (action === 'archiveRoom' && room.status === 'archived' || action === 'restoreRoom' && room.status === 'active') return undefined;
    if (room.status === 'archived' && action !== 'restoreRoom') {
      throw new RoomOperationError('room/lifecycle-conflict', '请先恢复房间');
    }
    const at = this.now();
    const members = membersInTreeOrder(tx, roomId);
    const runs = tx.list('runs').filter(run => run.roomId === roomId);
    const effect: LifecycleEffect = { memberIds: [], runIds: [], rosterIds: [], messageIds: [] };
    const targetType = 'agentId' in input ? 'agent' : 'runId' in input ? 'run' : 'room';
    if (action === 'budgetStopMember' || action === 'budgetStopRoom') {
      const selected = action === 'budgetStopRoom' ? members : members.filter(member => member.agentId === input.agentId);
      if (action === 'budgetStopMember' && selected.length === 0) throw new RoomOperationError('room/unknown-target', '成员不在当前房间');
      effect.memberIds = selected.filter(member => member.status !== 'archived').map(member => member.agentId);
      const openRuns = runs.filter(isOpenRun);
      for (const run of openRuns) {
        if (run.mode === 'debate' && run.debate) {
          // 等待裁决没有在途发言，预算停止不能把已到上限的房间改成可重试。
          if (run.debate.phase === 'waiting' || run.debate.phase === 'ended') continue;
          tx.put('runs', { ...run, debate: blockDebate(run.debate, 'budget_exhausted'), updatedAt: at }, run.planVersion);
        } else if (action === 'budgetStopRoom') {
          const status = transitionRun(run.status, { type: 'require_review' }) ?? run.status;
          this.writeRun(tx, run, status, at, 'budget_exhausted', 'budget_exhausted');
        }
      }
      for (const target of executionTargets(tx, openRuns)) {
        if (effect.memberIds.some(id => id === target.agentId) && ['assigned', 'running'].includes(target.row.status)) {
          this.stopExecution(tx, target, at, 'needs_review', 'budget_exhausted');
        }
      }
      effect.messageIds = this.suspend(tx, input, at, 'room_terminated', inserted);
    } else if ('agentId' in input) {
      const member = members.find(candidate => candidate.agentId === input.agentId);
      if (!member) throw new RoomOperationError('room/unknown-target', '成员不在当前房间');
      if (action === 'restoreMember' ? member.status !== 'archived' : action === 'archiveMember' && member.status === 'archived') return undefined;
      if (action !== 'restoreMember' && member.status === 'archived') {
        throw new RoomOperationError('room/unknown-target', '成员已归档');
      }
      effect.memberIds.push(member.agentId);
      if (action === 'stopMember' || action === 'archiveMember') {
        for (const target of executionTargets(tx, runs.filter(isOpenRun))) {
          if (target.agentId === member.agentId && target.row.status === 'running') this.stopExecution(tx, target, at, 'needs_review',
            action === 'stopMember' ? 'user_stop' : 'assignee_unavailable');
        }
      }
      if (action === 'archiveMember') {
        if (member.parentAgentId === undefined) throw new RoomOperationError('room/forbidden', '主控只能随房间归档');
        tx.put('agents', { ...member, inRoster: false, status: 'archived' });
        effect.messageIds = this.suspend(tx, input, at, 'archive', inserted);
      }
    } else if (action === 'terminateAll' || action === 'terminateRun') {
      const selected = 'runId' in input ? runs.filter(run => run.runId === input.runId) : runs;
      if ('runId' in input && !selected.length) throw new RoomOperationError('room/unknown-target', '运行不在当前房间');
      const terminating = selected.filter(isOpenRun);
      if (action === 'terminateRun' && !terminating.length) return undefined;
      effect.runIds = terminating.map(run => run.runId);
      const targets = executionTargets(tx, terminating);
      const affected = new Set(targets.map(target => target.agentId));
      const runningElsewhere = new Set(executionTargets(tx, runs.filter(run => isOpenRun(run) && !effect.runIds.includes(run.runId)))
        .filter(target => target.row.status === 'running').map(target => target.agentId));
      effect.memberIds = members.filter(member => member.status !== 'archived' && (action === 'terminateAll' ||
        (!runningElsewhere.has(member.agentId) && (room.mode === 'roundtable' || room.mode === 'debate' ||
          affected.has(member.agentId) || member.parentAgentId === undefined)))).map(member => member.agentId);
      for (const run of terminating) {
        const status = transitionRun(run.status, { type: 'terminate' });
        if (status) this.writeRun(tx, run, status, at, 'room_terminated');
      }
      effect.messageIds = this.suspend(tx, input, at, 'room_terminated', inserted);
      for (const target of targets) this.stopExecution(tx, target, at, 'cancelled', 'room_terminated');
    } else if (action === 'archiveRoom') {
      const archived = members.filter(member => member.status !== 'archived');
      effect.memberIds = archived.map(member => member.agentId);
      effect.rosterIds = archived.filter(member => member.inRoster).map(member => member.agentId);
      const openRuns = runs.filter(isOpenRun);
      effect.runIds = openRuns.map(run => run.runId);
      tx.put('rooms', { ...room, status: 'archived', archivedAt: at, archivedBy: userId, updatedAt: at });
      for (const run of openRuns) {
        const status = transitionRun(run.status, { type: 'archive' });
        if (status) this.writeRun(tx, run, status, at, 'archive');
      }
      effect.messageIds = this.suspend(tx, input, at, 'archive', inserted);
      for (const member of archived) tx.put('agents', { ...member, inRoster: false, status: 'archived' });
      for (const target of executionTargets(tx, openRuns)) {
        if (target.row.status === 'running') this.stopExecution(tx, target, at, 'needs_review', 'archive');
      }
    } else if (action === 'restoreRoom') {
      const audit = tx.list('audit').filter(row => row.roomId === roomId);
      const restored = new Set(audit.filter(row => row.action === 'restore' && row.targetType === 'room').map(row => row.detail.archiveId));
      const archive = audit.find(row => row.action === 'lifecycle/intent' && row.detail.operation === 'archiveRoom' && !restored.has(row.auditId));
      if (archive) {
        const { memberIds, rosterIds, runIds } = readIntent(archive).effect;
        Object.assign(effect, { memberIds, rosterIds, runIds, archiveId: archive.auditId });
      } else {
        // 旧档案没有名单快照时，只恢复仍有名单或根 Session 归属证据的成员。
        effect.memberIds = members.filter(member => member.inRoster || member.sessionId === roomId).map(member => member.agentId);
        effect.rosterIds = [...effect.memberIds];
      }
    }
    const record: AuditRecord = {
      auditId: 'requestId' in input ? `budget/stop:${input.requestId}` : this.newId(),
      roomId, actorId: userId, action: 'lifecycle/intent', targetType, targetId, createdAt: at,
      detail: { operation: action, ...effect, ...('requestId' in input ? { reason: 'budget_exhausted' } : {}) },
    };
    tx.put('audit', record, 'missing');
    return { action, effect, record };
  }

  private async completeIntent(dependencies: RoomLifecycleOptions, intent: LifecycleIntent): Promise<void> {
    const { action, record, effect } = intent;
    if (action === 'budgetStopRoom' || action === 'budgetStopMember') {
      return this.completeBudgetIntent(this.options.budgetStop ?? dependencies, intent);
    }
    const { roomId, actorId } = record;
    const { ledger, runtime, approvals } = dependencies;
    const members = membersInTreeOrder(this.options.ledger, roomId).filter(member => effect.memberIds.includes(member.agentId));
    const restored = new Map<string, boolean>();
    const released: AgentRecord[] = [];
    await this.reconcileInserted(dependencies, intent);
    switch (action) {
      case 'stopMember':
        for (const member of members) await runtime.stop(member);
        break;
      case 'clearQueue':
        for (const member of members) await runtime.clearQueue(member);
        break;
      case 'archiveMember':
      case 'archiveRoom':
        for (const member of members) await runtime.archive(member);
        break;
      case 'restoreMember':
      case 'restoreRoom':
        for (const member of members) restored.set(member.agentId, await runtime.restore(member));
        break;
      case 'terminateRun':
      case 'terminateAll': {
        for (const member of members) await runtime.stop(member);
        await this.reconcileInserted(dependencies, intent);
        for (const runId of effect.runIds) {
          const run = this.options.ledger.get('runs', runId);
          if (run?.mode === 'supervisor' || run?.mode === 'pipeline') {
            await approvals.cancelForTermination({ roomId, runId }, { source: 'user', userId: actorId });
          }
        }
        const bound = new Set(this.options.ledger.list('tasks').filter(task => task.roomId === roomId &&
          task.execution === 'temporary-agent' && effect.runIds.includes(task.runId)).map(task => task.assigneeId));
        for (const member of members) {
          if (member.lifecycle !== 'temporary' || !(action === 'terminateAll' || bound.has(member.agentId))) continue;
          await runtime.release(member);
          released.push(member);
        }
        break;
      }
    }
    await ledger.transaction(tx => {
      const at = this.now();
      for (const [agentId, exists] of restored) {
        const member = tx.get('agents', agentId);
        if (!member) continue;
        tx.put('agents', { ...member, status: exists ? 'active' : 'orphaned',
          inRoster: action === 'restoreRoom' && effect.rosterIds.includes(agentId) });
      }
      for (const member of released) {
        const current = tx.get('agents', member.agentId);
        if (!current) continue;
        tx.put('agents', { ...current, status: 'archived', inRoster: false });
        tx.put('audit', {
          auditId: this.newId(), roomId, actorId, action: 'temporary_agent/release', targetType: 'agent', targetId: member.agentId,
          createdAt: at, detail: { lifecycleIntentId: record.auditId },
        }, 'missing');
      }
      if (action === 'restoreRoom') {
        const room = tx.get('rooms', roomId);
        if (!room) throw new RoomOperationError('room/unknown-target', '房间不存在');
        const { archivedAt: _at, archivedBy: _by, ...active } = room;
        tx.put('rooms', { ...active, status: 'active', updatedAt: at });
        for (const runId of effect.runIds) {
          const run = tx.get('runs', runId);
          if (!run) continue;
          const status = transitionRun(run.status, { type: 'restore_archive', previousStatus: 'needs_review' });
          if (status === 'needs_review' && run.mode === 'debate' && run.debate && run.debate.phase !== 'ended') {
            // 恢复运行只开放用户操作，已中断的发言须明确重试。
            const { stopReason: _stop, reviewReason: _review, ...restored } = run;
            const debate = run.debate.phase === 'speaking' ? blockDebate(run.debate, 'interrupted')
              : { ...run.debate, version: run.debate.version + 1 };
            const resumed = transitionRun(status, { type: 'continue', hasRunnableWork: true, waitingOnlyForApprovals: false });
            tx.put('runs', { ...restored, status: resumed ?? status, debate, updatedAt: at }, run.planVersion);
          } else if (status) this.writeRun(tx, run, status, at, 'archive', 'archive');
        }
      }
      tx.put('audit', { ...record, auditId: completionId(record), action: auditActions[action], createdAt: at,
        detail: { ...record.detail, lifecycleIntentId: record.auditId } }, 'missing');
    });
  }

  private async readInserted(runtime: Pick<RoomLifecycleRuntime, 'hasInboxEntry'>, rows: readonly MailboxRecord[]): Promise<ReadonlySet<string>> {
    const inserted = new Set<string>();
    if (runtime.hasInboxEntry) {
      for (const row of rows) {
        if (row.deliveredAt !== undefined || await runtime.hasInboxEntry(row)) inserted.add(row.messageId);
      }
    }
    return inserted;
  }

  private async reconcileInserted(dependencies: BudgetStopPort, intent: LifecycleIntent): Promise<void> {
    const { runtime, ledger } = dependencies;
    if (!runtime.hasInboxEntry || !intent.effect.messageIds.length) return;
    const suspended = intent.effect.messageIds.flatMap(messageId => {
      const row = this.options.ledger.get('mailbox', messageId);
      return row?.status === 'suspended' ? [row] : [];
    });
    const inserted = await this.readInserted(runtime, suspended);
    if (!inserted.size) return;
    await ledger.transaction(tx => {
      for (const messageId of inserted) {
        const row = tx.get('mailbox', messageId);
        if (row?.status !== 'suspended') continue;
        const update = transitionMailbox(row.status, { type: 'review_suspended', decision: 'delivered' });
        if (update) this.recordInserted(tx, row, this.now());
      }
    });
  }

  private recordInserted(tx: LedgerTransaction, row: MailboxRecord, at: number): void {
    const { suspendReason: _reason, suspendedAt: _at, suspendedBy: _actor, nextAttemptAt: _retry, ...message } = row;
    tx.put('mailbox', { ...message, status: 'delivered', deliveredAt: row.deliveredAt ?? at });
  }

  private affectsMailbox(input: LifecycleRequest, row: MailboxRecord, ledger = this.options.ledger): boolean {
    if (row.roomId !== input.roomId || row.kind === 'node_result') return false;
    switch (input.action) {
      case 'terminateAll':
      case 'budgetStopRoom':
      case 'archiveRoom': return true;
      case 'terminateRun': return row.runId === input.runId;
      case 'budgetStopMember': return row.kind === 'task_assign' && (row.targetId ?? row.to) === input.agentId;
      case 'archiveMember': {
        const member = ledger.get('agents', input.agentId);
        return member?.roomId === input.roomId && ((row.targetId ?? row.to) === member.agentId || row.senderSessionId === member.sessionId);
      }
      default: return false;
    }
  }

  private suspend(tx: LedgerTransaction, input: LifecycleRequest, at: number, reason: 'room_terminated' | 'archive',
    inserted: ReadonlySet<string>): string[] {
    const suspended: string[] = [];
    for (const row of tx.list('mailbox')) {
      if (!this.affectsMailbox(input, row, tx) || (row.status !== 'queued' && row.status !== 'delivering')) continue;
      if (row.deliveredAt !== undefined || inserted.has(row.messageId)) {
        this.recordInserted(tx, row, at);
        continue;
      }
      const update = transitionMailbox(row.status, { type: 'suspend', inboxInserted: false });
      if (!update) continue;
      tx.put('mailbox', { ...row, status: update.status, suspendReason: reason, suspendedAt: at, suspendedBy: input.userId });
      tx.put('audit', { auditId: this.newId(), roomId: row.roomId, actorId: input.userId, action: 'suspend',
        targetType: 'mailbox', targetId: row.messageId, createdAt: at, detail: { reason } }, 'missing');
      suspended.push(row.messageId);
    }
    return suspended;
  }

  private writeRun(tx: LedgerTransaction, run: RunRecord, status: RunRecord['status'], at: number, stopReason: string, reviewReason?: string): void {
    tx.put('runs', { ...run, status, updatedAt: at, stopReason, ...(reviewReason ? { reviewReason } : {}) }, run.planVersion);
    const pipeline = tx.get('pipeline_runs', run.runId);
    if (pipeline?.roomId === run.roomId) tx.put('pipeline_runs', { ...pipeline, status, updatedAt: at });
  }

  private stopExecution(tx: LedgerTransaction, target: ExecutionTarget, at: number, status: 'cancelled' | 'needs_review', stopReason: string): void {
    const { row, type } = target;
    const state: TaskState = row.status === 'running' ? { status: row.status, claimedTurn: row.claimedTurn ?? '' }
      : row.status === 'awaiting_reply' ? { status: row.status, pendingQuestionIds: row.pendingQuestionIds ?? [], waitingSince: row.waitingSince ?? at }
      : { status: row.status };
    const transition = transitionTask(state, status === 'cancelled' ? { type: 'terminate', actor: 'user' } : { type: 'review_required' });
    if (!transition) return;
    const patch = { status: transition.state.status, ...(status === 'needs_review' ? { reviewReason: stopReason } : {}) };
    const write = <Row extends TaskRecord | PipelineStepRecord>(current: Row): Row => {
      const next = { ...current, ...patch };
      if (status === 'cancelled') {
        delete next.pendingQuestionIds;
        delete next.waitingSince;
      }
      return next;
    };
    const subjectId = target.type === 'task' ? target.row.taskId : target.row.stepRunId;
    if (target.type === 'task') tx.put('tasks', { ...write(target.row), updatedAt: at }, target.row.taskVersion);
    else tx.put('pipeline_steps', write(target.row));
    if (!transition.checkpoint) return;
    const previous = tx.list('checkpoints').filter(checkpoint => checkpoint.runId === row.runId && checkpoint.subjectType === type &&
      checkpoint.subjectId === subjectId && checkpoint.attempt === row.attempt)
      .sort((a, b) => b.lastEventSeq - a.lastEventSeq || b.createdAt - a.createdAt)[0];
    const run = tx.get('runs', row.runId);
    const lastEventSeq = run ? tx.get('rooms', run.roomId)?.lastEventSeq ?? 0 : 0;
    tx.put('checkpoints', { ...previous, checkpointId: this.newId(), runId: row.runId, subjectType: type, subjectId,
      attempt: row.attempt, lastEventSeq: Math.max(lastEventSeq, previous?.lastEventSeq ?? 0,
        target.type === 'pipeline_step' ? target.row.lastEventSeq : 0),
      status: 'stopped', stopReason, createdAt: at }, 'missing');
  }

  /** 预算通知按持久告警编号发送，用户横幅读取同一笔预算状态。 */
  async notifyBudget(notice: BudgetNotice): Promise<void> {
    const publish = this.options.publish;
    if (!publish) return;
    const members = this.options.ledger.list('agents').filter(member => member.roomId === notice.roomId);
    const root = rootMember(members);
    const subject = notice.agentId === undefined ? '房间' : members.find(member => member.agentId === notice.agentId)?.name ?? '成员';
    for (const id of notice.recipients.agentIds) {
      if (!members.some(member => member.agentId === id && member.status === 'active' && member.inRoster)) continue;
      await publish({
        roomId: notice.roomId, senderSessionId: root?.sessionId ?? notice.roomId,
        actor: { source: 'system', actorId: 'orchestrator' }, to: id, kind: 'system_notice', deliveryIntent: 'progress',
        content: `${subject}的 Token 用量已达到预算上限（${notice.used}/${notice.limit}）`,
        idempotencyKey: `budget:${notice.noticeId}:${id}`,
      });
    }
  }

  /** 主管-专员与流水线的用户直聊只向主控通知事实，不复制用户正文。 */
  async notifyDirectChat(scope: Pick<TaskScope, 'roomId'> & Partial<Pick<TaskScope, 'runId'>>, input: { targetAgentId: string; actorId: string }): Promise<RoomPublishReceipt | undefined> {
    const room = this.options.ledger.get('rooms', scope.roomId);
    if (!room || !this.options.publish) return undefined;
    const agents = this.options.ledger.list('agents').filter(agent => agent.roomId === scope.roomId);
    const root = rootMember(agents);
    const target = agents.find(agent => agent.agentId === input.targetAgentId);
    if (!root || !target) return undefined;
    return this.options.publish({
      roomId: scope.roomId,
      ...(scope.runId === undefined ? {} : { runId: scope.runId }),
      actor: { source: 'system', actorId: 'orchestrator' },
      senderSessionId: root.sessionId,
      to: root.agentId,
      kind: 'system_notice',
      content: `用户与成员「${target.name}」进行了直接对话`,
      idempotencyKey: `direct-chat:${scope.roomId}:${target.agentId}:${input.actorId}:${this.now()}`,
      deliveryIntent: 'progress',
    });
  }
}

function rootMember(agents: readonly AgentRecord[]): AgentRecord | undefined {
  return agents.find(agent => agent.parentAgentId === undefined && agent.inRoster && agent.status === 'active');
}

function blockDebate(state: NonNullable<RunRecord['debate']>, reason: 'interrupted' | 'budget_exhausted'): NonNullable<RunRecord['debate']> {
  const { active: _active, ...rest } = state;
  return { ...rest, phase: 'blocked', reason, version: state.version + 1 };
}

function isOpenRun(run: RunRecord): boolean {
  return transitionRun(run.status, { type: 'terminate' }) !== undefined;
}

function membersInTreeOrder(ledger: LedgerReader, roomId: string): AgentRecord[] {
  const members = ledger.list('agents').filter(member => member.roomId === roomId);
  const parents = new Map(members.map(member => [member.agentId, member.parentAgentId]));
  const depth = (member: AgentRecord) => {
    const seen = new Set([member.agentId]);
    let parent = member.parentAgentId;
    while (parent && !seen.has(parent) && parents.has(parent)) {
      seen.add(parent);
      parent = parents.get(parent);
    }
    return seen.size;
  };
  return members.sort((a, b) => depth(a) - depth(b) || a.agentId.localeCompare(b.agentId));
}

function executionTargets(ledger: LedgerReader, runs: readonly RunRecord[]): ExecutionTarget[] {
  const runRooms = new Map(runs.map(run => [run.runId, run.roomId]));
  const bindings = new Map(runs.filter(run => run.mode === 'pipeline').map(run => {
    const extension = ledger.get('pipeline_runs', run.runId);
    const pipeline = extension && ledger.get('pipelines', extension.pipelineId);
    return [run.runId, pipeline?.roomId === run.roomId ? pipeline.agentBindings : undefined] as const;
  }));
  return [
    ...ledger.list('tasks').filter(row => runRooms.get(row.runId) === row.roomId)
      .map((row): ExecutionTarget => ({ type: 'task', row, agentId: row.assigneeId })),
    ...ledger.list('pipeline_steps').filter(row => bindings.has(row.runId)).map((row): ExecutionTarget => {
      const agents = bindings.get(row.runId);
      return { type: 'pipeline_step', row, agentId: agents && Object.hasOwn(agents, row.nodeId) ? agents[row.nodeId] : undefined };
    }),
  ];
}

function completionId(record: AuditRecord): string { return `${record.auditId}:completed`; }

function readIntent(record: AuditRecord): LifecycleIntent {
  const operation = record.detail.operation;
  if (typeof operation !== 'string' || !Object.hasOwn(auditActions, operation)) {
    throw new RoomOperationError('room/lifecycle-conflict', '房间生命周期操作记录无效');
  }
  const readIds = (field: keyof Omit<LifecycleEffect, 'archiveId'>): string[] => {
    const value = record.detail[field];
    if (!Array.isArray(value) || !value.every((item): item is string => typeof item === 'string')) {
      throw new RoomOperationError('room/lifecycle-conflict', '房间生命周期操作记录缺少目标');
    }
    return value;
  };
  const archiveId = record.detail.archiveId;
  return { record, action: operation as LifecycleAction, effect: {
    memberIds: readIds('memberIds'), rosterIds: readIds('rosterIds'), runIds: readIds('runIds'), messageIds: readIds('messageIds'),
    ...(typeof archiveId === 'string' ? { archiveId } : {}),
  } };
}
