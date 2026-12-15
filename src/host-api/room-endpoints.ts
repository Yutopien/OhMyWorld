import { commitTree, inspectTree, mergeTree } from '../domain/GitWorktrees';
import { verifyArtifact } from '../domain/ArtifactRegistry';
import { randomUUID } from 'node:crypto';
import { promptHistory } from '../domain/prompt-history';
import type { PromptExperiment } from '../application/prompt-experiment';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import { ROOM_HOST_PATH } from '../contracts';
import type { RoomAction, RoomChangePoll, RoomHostRequest, RoomHostResult, RoomSkillOption } from '../contracts';
import type { RoomOperations } from '../application';
import type { RoomSetup, TemplateCatalog } from '../domain';
import type { RecoveryCoordinator } from '../recovery';
import type { LedgerChange, RunLedger } from '../storage';
import { validVerdictBasis } from '../types/debate';
import type { VerdictBasis } from '../types/debate';
import { hasTopology } from '../application';
import { validDebateNames } from '../types/rooms';
import { tableSchemas } from '../types';
import type { AgentRecord, PipelineDefinition, RoomRecord } from '../types';
import type { RoomReadModels } from '../views';

const id = z.string().min(1).max(512).refine(value => value.trim().length > 0);
const count = z.int().positive();
const text = z.string().min(1).max(64 * 1024).refine(value => value.trim().length > 0);
const stringList = z.array(id);
const jsonObject = z.record(z.string(), z.json());
const templateKind = z.enum(['role', 'organization', 'pipeline', 'plugin']);
const templateKey = z.strictObject({ kind: templateKind, templateId: id });
const executionMode = z.enum(['approval-required', 'autonomous']);
const deliveryPolicy = z.enum(['conservative', 'responsive']);
const exitGate = z.enum(['none', 'user']);
const role = { roleTemplateId: id.optional(), rolePrompt: text.optional() };
const modelParams = { reasoningEffort: id.optional(), maxTokens: count.optional() };
const model = z.strictObject({ provider: id, model: id, ...modelParams });
const budget = z.strictObject({ limit: count, policy: z.enum(['alert', 'terminate']), reminderMinutes: count.max(60).optional() });
const roomBudgetLimit = z.int().nonnegative();
const roomBudget = budget.extend({ limit: roomBudgetLimit });
const tools = z.strictObject({ allow: stringList.optional(), deny: stringList.optional(), allowTemporaryOverride: z.boolean().optional() });
const selection = z.strictObject({ organizationTemplateId: id.optional(), pipelineTemplateId: id.optional(),
  agentBindings: z.record(id, id).optional(), reportingStyle: z.enum(['milestone', 'fully-automatic', 'live-stream']).optional() });
const taskDraft = z.strictObject({
  parentTaskId: id.optional(), title: text, objective: text, acceptance: z.array(text), assigneeId: id.optional(),
  execution: z.enum(['existing-member', 'temporary-agent']), temporaryRoleTemplateId: id.optional(), temporaryRolePrompt: text.optional(),
  writeScope: stringList, dependsOn: stringList, priority: z.enum(['normal', 'high', 'low']),
});
const taskUpdate = z.strictObject({ taskId: id, taskVersion: count, assigneeId: id.optional(), acceptance: z.array(text).optional(),
  writeScope: stringList.optional(), status: z.literal('cancelled').optional() });
const pipeline = z.custom<PipelineDefinition>(value => tableSchemas.pipelines.is({ ...Object(value), pipelineId: 'validate', roomId: 'validate' }) &&
  typeof value === 'object' && value !== null && !Object.hasOwn(value, 'pipelineId') && !Object.hasOwn(value, 'roomId'));
const verify = { subjectId: id, verified: z.boolean().optional() };
const recovery = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('continue'), subjectId: id.optional() }),
  z.strictObject({ type: z.literal('retry'), ...verify, attempt: count }),
  z.strictObject({ type: z.literal('skip'), ...verify }),
  z.strictObject({ type: z.literal('complete'), verified: z.boolean().optional(), input: z.strictObject({
    taskId: id, completionNote: text, artifactsConfirmed: z.boolean(), attempt: count.optional(), lastEventSeq: z.int().nonnegative().optional(),
    artifacts: z.array(z.strictObject({ path: id, role: id.optional() })).optional(),
  }) }),
  z.strictObject({ type: z.enum(['resume_message', 'discard_message']), messageId: id }),
]);

const advancedSettings = {
  maxDepth: count.max(5).optional(), maxMembers: count.optional(), retryLimit: count.max(5).optional(),
  reworkLimit: count.max(5).optional(), timeoutMinutes: count.optional(),
};

const actionSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('create'), settings: z.strictObject({
    debate: z.custom<NonNullable<RoomRecord['configSnapshot']['debate']>>(validDebateNames).optional(),
    mode: z.enum(['roundtable', 'supervisor', 'pipeline', 'debate']), title: text.optional(), model, budget: roomBudget.optional(),
    rootBudget: budget.optional(), selection: selection.optional(),
    config: z.strictObject({ ...advancedSettings, gitWorktrees: z.boolean().optional(), executionMode: executionMode.optional(), maxRounds: count.optional(),
      roundtableStrategy: z.string().refine(hasTopology).optional(),
      summarizationModel: model.optional() }).optional(), deliveryPolicy: deliveryPolicy.optional(),
  }).refine(settings => settings.mode === 'roundtable' || settings.config?.roundtableStrategy === undefined)
    .refine(settings => settings.mode === 'debate'
    ? !!settings.debate && !settings.selection && !settings.deliveryPolicy && !Object.keys(settings.config ?? {}).length
    : !settings.debate) }),
  z.strictObject({ type: z.literal('debateDecision'), decision: z.enum(['pro', 'con', 'draw', 'stop', 'retry']), version: z.int().nonnegative(),
    basis: z.custom<VerdictBasis>(validVerdictBasis).optional(),
  }).refine(action => action.decision !== 'retry' || action.basis === undefined),
  z.strictObject({ type: z.literal('rename'), title: text }),
  z.strictObject({ type: z.literal('display'), memberId: id.optional(), visible: z.boolean().optional(), onlyRoot: z.boolean().optional() }),
  z.strictObject({ type: z.literal('settings'), ...advancedSettings, maxMembers: advancedSettings.maxMembers.nullable(),
    executionMode: executionMode.optional(), deliveryPolicy: deliveryPolicy.optional(), maxRounds: count.optional(),
    hostParticipates: z.boolean().optional(),
    summarizationModel: model.nullish(),
  }),
  z.strictObject({ type: z.literal('roundtableDecision'), decision: z.enum(['continue', 'finish']) }),
  z.strictObject({ type: z.literal('createTask'), runId: id, input: taskDraft }),
  z.strictObject({ type: z.literal('updateTask'), runId: id, input: taskUpdate }),
  z.strictObject({ type: z.literal('rework'), runId: id, taskId: id, attempt: count, reason: text }),
  z.strictObject({ type: z.literal('createMember'), input: z.strictObject({ name: text, parentAgentId: id.optional(), pluginTemplateId: id.optional(), ...role,
    provider: id.optional(), model: id.optional(), ...modelParams, tools: z.union([stringList, tools]).optional(),
    skills: stringList.optional(), budgetTokens: count.optional(),
  }) }),
  z.strictObject({ type: z.literal('removeMember'), agentId: id, mode: z.enum(['terminate', 'reassign']),
    reassignToAgentId: id.optional(),
  }).refine(value => (value.mode === 'reassign') === (value.reassignToAgentId !== undefined)),
  z.strictObject({ type: z.literal('experiment'), agentId: id, stepId: id, expectedPromptVersion: count,
    prompts: z.array(text).min(1).max(2).refine(values => values[0]?.trim() !== values[1]?.trim()),
  }),
  z.strictObject({ type: z.literal('configureMember'), agentId: id, input: z.strictObject({
    expectedPromptVersion: count.optional(), restorePromptVersion: count.optional(),
    ...role, model: model.optional(), budget: budget.nullable().optional(), tools: tools.optional(), skills: stringList.optional(),
  }) }),
  z.strictObject({ type: z.literal('exitGate'), agentId: id, exitGate }),
  z.strictObject({ type: z.enum(['approve', 'reject']), runId: id, approvalId: id, comment: z.string().max(65536).optional() }),
  z.strictObject({ type: z.literal('retryPlanMaterialization'), runId: id, planId: id }),
  z.strictObject({ type: z.enum(['openReport', 'markReportRead']), reportId: id }),
  z.strictObject({ type: z.literal('recover'), runId: id, action: recovery }),
  z.strictObject({ type: z.literal('terminateRun'), runId: id }),
  z.strictObject({ type: z.literal('commitTree'), agentId: id, fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
    message: z.string().trim().min(1).max(500), confirm: z.literal(true) }),
  z.strictObject({ type: z.literal('mergeTree'), agentId: id, fingerprint: z.string().regex(/^[a-f0-9]{64}$/), confirm: z.literal(true) }),
  z.strictObject({ type: z.enum(['stopMember', 'clearQueue', 'archiveMember', 'restoreMember']), agentId: id }),
  z.strictObject({ type: z.enum(['terminateAll', 'archiveRoom', 'restoreRoom']) }),
  z.strictObject({ type: z.enum(['acknowledgeBudget', 'stopForBudget']), agentId: id.optional() }),
  z.strictObject({ type: z.literal('raiseBudget'), agentId: id.optional(), limit: roomBudgetLimit })
    .refine(value => value.agentId === undefined || value.limit > 0),
  z.strictObject({ type: z.enum(['chat', 'steer']), agentId: id, text }),
  z.strictObject({ type: z.literal('reselectTemplates'), selection }),
  z.strictObject({ type: z.literal('importTemplates'), bundle: jsonObject, fingerprint: id, confirmed: z.literal(true), replace: z.array(templateKey) }),
  z.strictObject({ type: z.literal('saveTemplate'), input: jsonObject, expectedVersion: count.optional() }),
  z.strictObject({ type: z.literal('confirmTemplate'), input: jsonObject, confirmed: z.boolean(), expectedVersion: count.optional() }),
  z.strictObject({ type: z.literal('deleteTemplate'), kind: templateKind, templateId: id, expectedVersion: count }),
  z.strictObject({ type: z.literal('saveOrganization'), templateId: id, name: text, expectedVersion: count.optional() }),
  z.strictObject({ type: z.literal('savePipeline'), pipelineId: id.optional(), definition: pipeline }),
  z.strictObject({ type: z.literal('startPipeline'), pipelineId: id, params: jsonObject.optional() }),
]);
const querySchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.enum(['room', 'artifacts', 'dashboard', 'timeline', 'models', 'skills', 'presets']) }),
  z.strictObject({ type: z.literal('verifyArtifact'), artifactId: id }),
  z.strictObject({ type: z.literal('approvals'), filter: z.strictObject({ runId: id.optional(),
    subjectType: z.enum(['task', 'pipeline_step']).optional(), subjectId: id.optional(), agentId: id.optional(), attempt: count.optional(),
  }).optional() }),
  z.strictObject({ type: z.literal('report'), reportId: id }),
  z.strictObject({ type: z.literal('exportTemplates'), selection: templateKey.optional() }),
  z.strictObject({ type: z.literal('previewTemplateImport'), bundle: jsonObject }),
  z.strictObject({ type: z.literal('templates'), kind: templateKind.optional() }),
  z.strictObject({ type: z.literal('treeMembers') }),
  z.strictObject({ type: z.literal('inspectTree'), agentId: id }),
  z.strictObject({ type: z.literal('memberSettings'), agentId: id }),
  z.strictObject({ type: z.literal('memory') }),
  z.strictObject({ type: z.literal('recall'), ref: z.string().regex(/^\[Ref: m[a-f0-9]{24}\]$/) }),
  z.strictObject({ type: z.literal('experimentSteps'), agentId: id }),
]);
const requestSchema = z.discriminatedUnion('operation', [
  z.strictObject({ roomId: id, operation: z.literal('query'), query: querySchema }),
  z.strictObject({ roomId: id, operation: z.literal('action'), action: actionSchema }),
  z.strictObject({ roomId: id, operation: z.literal('changes'), cursor: z.strictObject({ generation: id, version: z.int().nonnegative() }).optional() }),
]);

/** 由 DSH Host 提供的已认证用户和该用户获准访问的根 Session。 */
export interface RoomHostUser { userId: string }
export interface RoomHostSession {
  sessionId: string;
  agentId?: string;
  workspace: string;
  sandbox: 'read-only' | 'workspace-write' | 'danger-full-access';
  title?: string;
}
export interface RoomHostPorts {
  experiment?: Pick<PromptExperiment, 'steps' | 'run'>;
  isAgentBusy?(agentId: string): boolean;
  resolveSession(user: RoomHostUser, roomId: string, access: 'read' | 'write' | 'create'): Promise<RoomHostSession | undefined>;
  listModels?(): readonly { provider: string; model: string; label?: string }[] | Promise<readonly { provider: string; model: string; label?: string }[]>;
  /** 仅返回可选预设的标识与名称，不向客户端发送插件声明。 */
  listPresets?(): Promise<readonly { id: string; name: string }[]>;
  /** 读取此根 Session 工作区内的 DSH 技能元数据。 */
  listSkills?(session: RoomHostSession): Promise<readonly Omit<RoomSkillOption, 'installed'>[]>;
  previewPrompt?(member: AgentRecord): Promise<readonly { layer: 'L0' | 'L1' | 'L2' | 'L3' | 'L4'; order: number; text: string; estimatedTokens: number }[]>;
}

export interface RoomEndpointsOptions extends RoomHostPorts {
  memory?: Pick<import('../application').RoomRecall, 'list' | 'recall'>;
  ledger: Pick<RunLedger, 'get' | 'list' | 'subscribe' | 'put'>;
  views: RoomReadModels;
  operations: RoomOperations;
  setup: RoomSetup;
  templates: TemplateCatalog;
  recovery: Pick<RecoveryCoordinator, 'act'>;
  afterCreate?(roomId: string, requestedTitle?: string): Promise<void>;
  afterRestore?(roomId: string): Promise<void>;
  afterReselect?(roomId: string): void | Promise<void>;
  onError?(error: unknown): void;
}

function fail(code: string, message: string): never { throw Object.assign(new Error(message), { code }); }
function forbidden(): never { return fail('room/forbidden', '当前用户无权访问此房间或工作区'); }

/** 房间查询、用户动作和按房间隔离的提交轮询。 */
export class RoomEndpoints {
  private readonly generation = randomUUID();
  private readonly roomVersions = new Map<string, number>();
  private readonly creating = new Set<string>();
  private readonly detach: () => void;

  constructor(private readonly options: RoomEndpointsOptions) {
    this.detach = options.ledger.subscribe(changes => this.recordChanges(changes));
  }

  close(): void { this.detach(); }

  /** 原生 Session 活动或时间线变化也使同一房间的轮询游标前进。 */
  noteSessionChange(roomId: string): void {
    if (!this.options.ledger.get('rooms', roomId)) return;
    this.roomVersions.set(roomId, (this.roomVersions.get(roomId) ?? 0) + 1);
  }

  async handle(user: RoomHostUser | undefined, input: unknown): Promise<RoomHostResult<unknown>> {
    try {
      if (!user?.userId.trim()) forbidden();
      const parsed = requestSchema.safeParse(input);
      if (!parsed.success) fail('room/invalid-request', '请求字段或操作类型无效');
      // 可选字段由 JSON 传输省略，结构已在上面的严格 Schema 中逐项验证。
      const request = parsed.data as RoomHostRequest;
      const room = this.options.ledger.get('rooms', request.roomId);
      const creating = request.operation === 'action' && request.action.type === 'create';
      const opening = !room && (request.operation === 'changes' || (request.operation === 'query' && request.query.type === 'room'));
      const preview = !room && request.operation === 'query' && ['templates', 'models', 'skills'].includes(request.query.type);
      if (!room && !creating && !preview && !opening) forbidden();
      const access = creating || preview || opening ? 'create' : request.operation === 'action' ? 'write' : 'read';
      const session = await this.options.resolveSession(user, request.roomId, access);
      if (session?.sessionId !== request.roomId || (room?.configSnapshot.workingDirectory !== undefined &&
          session.workspace !== room.configSnapshot.workingDirectory)) forbidden();
      const committed = this.options.ledger.get('rooms', request.roomId);
      if (opening && !committed) fail('room/setup-required', '当前会话尚未配置房间');
      const value = await this.execute(user, session, committed, request);
      return { ok: true, value: value ?? null };
    } catch (error) {
      if (error instanceof Error && 'code' in error && typeof error.code === 'string' && /^[a-z][a-z0-9_/-]*$/.test(error.code)) {
        return { ok: false, error: { code: error.code, message: error.message } };
      }
      this.options.onError?.(error);
      return { ok: false, error: { code: 'room/internal', message: '房间操作执行失败，请查看 Host 日志' } };
    }
  }

  private async dashboard(user: RoomHostUser, current: RoomHostSession) {
    const rooms = this.options.ledger.list('rooms');
    const pending = rooms.values();
    const workspaces = new Map([[current.sessionId, current.workspace]]);
    // 共用迭代器限制并发，当前根会话已由 handle 以 read 权限核验。
    await Promise.all(Array.from({ length: Math.min(4, rooms.length) }, async () => {
      for (const { roomId } of pending) {
        if (roomId === current.sessionId) continue;
        try {
          const session = await this.options.resolveSession(user, roomId, 'read');
          if (session?.sessionId === roomId) workspaces.set(roomId, session.workspace);
        } catch {
          // 单个根会话不可读时不暴露其存在，也不影响其他房间。
        }
      }
    }));
    const authorized = rooms.flatMap(({ roomId }) => {
      const workspace = workspaces.get(roomId);
      if (workspace === undefined) return [];
      const room = this.options.ledger.get('rooms', roomId);
      const expected = room?.configSnapshot.workingDirectory;
      return room && (expected === undefined || expected === workspace) ? [room] : [];
    });
    return this.options.views.dashboard(authorized);
  }

  private async execute(user: RoomHostUser, session: RoomHostSession, room: RoomRecord | undefined, request: RoomHostRequest) {
    const { roomId } = request;
    const { views, operations, setup, templates, recovery } = this.options;
    if (request.operation === 'changes') {
      const cursor = { generation: this.generation, version: this.roomVersions.get(roomId) ?? 0 };
      return { cursor, changed: request.cursor?.generation !== cursor.generation || request.cursor.version !== cursor.version } satisfies RoomChangePoll;
    }
    if (request.operation === 'query') {
      const query = request.query;
      switch (query.type) {
        case 'room': return views.getRoom(roomId);
        case 'memory':
        case 'recall': {
          const memory = this.options.memory;
          if (!room || !memory) return fail('room/recall-unavailable', '房间摘要不可用');
          return query.type === 'memory' ? memory.list(roomId) : memory.recall(roomId, query.ref);
        }
        case 'dashboard': return this.dashboard(user, session);
        case 'treeMembers':
          if (!room?.configSnapshot.gitWorktrees) forbidden();
          return this.options.ledger.list('agents').filter(row => row.roomId === roomId && row.parentAgentId && row.status !== 'creating')
            .map(({ agentId, name }) => ({ agentId, name }));
        case 'inspectTree': {
          if (!room?.configSnapshot.gitWorktrees || !this.member(roomId, query.agentId).parentAgentId) forbidden();
          return inspectTree({ roomId, agentId: query.agentId, workspace: session.workspace });
        }
        case 'artifacts':
          return this.options.ledger.list('artifacts').filter(row => row.roomId === roomId &&
            this.options.ledger.get('runs', row.runId)?.roomId === roomId)
            .sort((a, b) => b.createdAt - a.createdAt || b.attempt - a.attempt || a.artifactId.localeCompare(b.artifactId));
        case 'verifyArtifact': {
          const row = this.options.ledger.get('artifacts', query.artifactId);
          if (!row || row.roomId !== roomId || this.options.ledger.get('runs', row.runId)?.roomId !== roomId ||
              room?.configSnapshot.workingDirectory !== session.workspace) forbidden();
          return verifyArtifact(session.workspace, row);
        }
        case 'timeline': return views.listTimeline(roomId);
        case 'approvals':
          if (query.filter?.runId !== undefined) this.checkRun(roomId, query.filter.runId);
          if (query.filter?.agentId !== undefined) this.member(roomId, query.filter.agentId);
          if (query.filter?.subjectId !== undefined) {
            const { subjectId, subjectType } = query.filter;
            const task = subjectType !== 'pipeline_step' && this.options.ledger.get('tasks', subjectId);
            const step = subjectType !== 'task' && this.options.ledger.get('pipeline_steps', subjectId);
            if ((task && task.roomId !== roomId) || (step && this.options.ledger.get('runs', step.runId)?.roomId !== roomId)) forbidden();
          }
          return views.listApprovals(roomId, query.filter);
        case 'report': return views.getReport(roomId, query.reportId) ?? fail('room/unknown-target', '此汇报不存在');
        case 'exportTemplates': return templates.exportTemplates(session.workspace, query.selection);
        case 'previewTemplateImport': return templates.previewTemplateImport(session.workspace, query.bundle);
        case 'templates': return templates.list(session.workspace, query.kind);
        case 'presets': return await this.options.listPresets?.() ?? [];
        case 'models': return await this.options.listModels?.() ?? [];
        case 'skills': return this.skills(session, room);
        case 'experimentSteps': {
          const member = this.member(roomId, query.agentId);
          if (room?.status !== 'active' || room.mode === 'debate' || !this.options.experiment) forbidden();
          return { steps: await this.options.experiment.steps(member) };
        }
        case 'memberSettings': {
          const member = this.member(roomId, query.agentId);
          const { provider, model, reasoningEffort, maxTokens, tools, skills, promptProfile, budget, exitGate } = member;
          return { provider, model, reasoningEffort, maxTokens, tools, skills, promptProfile, budget, exitGate,
            ...(member.presetId && { presetId: member.presetId, pluginTemplateId: member.pluginTemplateId }),
            promptHistory: promptHistory(member), prompt: await this.options.previewPrompt?.(member) ?? [],
          };
        }
      }
    }
    const { userId } = user;
    const actor = { kind: 'user', id: userId } as const;
    const action = request.action;
    if (action.type === 'create') {
      if (room || this.creating.has(roomId)) fail('room/conflict', '根 Session 已绑定房间或正在建房');
      if (!session.agentId) fail('room/unknown-target', '找不到已初始化的根 Agent');
      const input = action.settings;
      this.creating.add(roomId);
      try {
        const created = await setup.create({ ...input, rootSessionId: roomId, rootAgentId: session.agentId, workspace: session.workspace,
          title: input.title ?? session.title ?? '', config: { ...input.config, sandbox: session.sandbox },
        });
        await this.options.afterCreate?.(roomId, input.title);
        return created;
      } finally {
        this.creating.delete(roomId);
      }
    }
    if (!room) forbidden();
    if (room.mode === 'debate') {
      const allowed = ['archiveRoom', 'restoreRoom', 'acknowledgeBudget', 'raiseBudget', 'stopForBudget'];
      if (room.configSnapshot.debate) allowed.push('chat', 'debateDecision');
      if (!allowed.includes(action.type) || (action.type === 'chat' && action.agentId !== roomId)) forbidden();
    } else if (action.type === 'debateDecision') forbidden();
    if (action.type !== 'restoreRoom' && room.status !== 'active') {
      fail('room/read-only', '当前房间仅可查看');
    }
    if ('runId' in action) this.checkRun(roomId, action.runId);
    if ('agentId' in action && action.agentId !== undefined) this.member(roomId, action.agentId);
    if (action.type === 'removeMember' && action.mode === 'reassign') this.member(roomId, action.reassignToAgentId);
    if (action.type === 'startPipeline' && this.options.ledger.get('pipelines', action.pipelineId)?.roomId !== roomId) forbidden();
    switch (action.type) {
      case 'restoreRoom': {
        await operations.restoreRoom(roomId, userId);
        if (room.status === 'archived') await this.options.afterRestore?.(roomId);
        return;
      }
      case 'commitTree':
      case 'mergeTree': {
        const { agentId, fingerprint } = action;
        const member = this.member(roomId, agentId);
        if (!room.configSnapshot.gitWorktrees || !member.parentAgentId || member.status === 'creating' ||
            session.sandbox === 'read-only' || room.configSnapshot.sandbox === 'read-only') forbidden();
        if (this.options.isAgentBusy?.(agentId) || (action.type === 'mergeTree' && this.options.isAgentBusy?.(session.agentId ?? roomId))) {
          fail('worktree/busy', '成员或主控正在执行，请等待空闲后再操作');
        }
        const key = { roomId, agentId, workspace: session.workspace };
        const result = action.type === 'commitTree' ? commitTree(key, fingerprint, action.message) : mergeTree(key, fingerprint);
        try {
          await this.options.ledger.put('audit', { auditId: randomUUID(), roomId, actorId: userId, targetType: 'agent',
            targetId: agentId, createdAt: Date.now(), action: action.type === 'commitTree' ? 'worktree/commit' : 'worktree/merge',
            detail: { branch: result.branch, target: result.target, head: result.head, base: result.base, fingerprint } });
        } catch (error) {
          this.options.onError?.(error);
          fail('worktree/audit', 'Git 操作已执行，审计写入失败，请刷新检查分支');
        }
        return;
      }
      case 'archiveRoom': return operations.archiveRoom(roomId, userId);
      case 'terminateAll': return operations.terminateAll(roomId, userId);
      case 'terminateRun': return operations.terminateRun({ roomId, runId: action.runId }, userId);
      case 'stopMember': return operations.stopMember(roomId, userId, action.agentId);
      case 'clearQueue': return operations.clearQueue(roomId, userId, action.agentId);
      case 'archiveMember': return operations.archiveMember(roomId, userId, action.agentId);
      case 'restoreMember': return operations.restoreMember(roomId, userId, action.agentId);
      case 'acknowledgeBudget': return operations.acknowledgeBudget(this.budgetTarget(roomId, action), userId);
      case 'stopForBudget': return operations.stopFromBudget(this.budgetTarget(roomId, action), userId);
      case 'raiseBudget': return operations.raiseBudget(this.budgetTarget(roomId, action), userId, action.limit);
      case 'recover': return recovery.act({ roomId, runId: action.runId }, { source: 'user', userId }, action.action);
      case 'experiment':
        if (!this.options.experiment) forbidden();
        return this.options.experiment.run(this.member(roomId, action.agentId), userId, action);
      case 'reselectTemplates': {
        const result = await setup.reselect(roomId, session.workspace, action.selection, userId);
        await this.options.afterReselect?.(roomId);
        return result;
      }
      case 'saveOrganization': return setup.saveOrganization(roomId, session.workspace, actor,
        { templateId: action.templateId, name: action.name }, action.expectedVersion);
      case 'importTemplates': return templates.importTemplates(session.workspace, actor, action.bundle,
        action.fingerprint, action.confirmed, action.replace);
      case 'saveTemplate':
      case 'confirmTemplate':
        if (action.input.kind === 'plugin' && !(await this.options.listPresets?.())?.some(item => item.id === action.input.presetId)) {
          fail('template/invalid', '所选 DSH 预设不存在或不可用');
        }
        return action.type === 'saveTemplate'
          ? templates.save(session.workspace, actor, action.input, action.expectedVersion)
          : templates.confirmDraft(session.workspace, actor, action.input, action.confirmed, action.expectedVersion);
      case 'deleteTemplate': return templates.remove(session.workspace, actor, action.kind, action.templateId, action.expectedVersion);
      case 'savePipeline': return setup.savePipeline(roomId, session.workspace, action.definition, action.pipelineId);
      default: return operations.performUserAction(roomId, userId, action);
    }
  }

  private async skills(session: RoomHostSession, room: RoomRecord | undefined): Promise<RoomSkillOption[]> {
    const read = this.options.listSkills;
    if (!read) return fail('room/skill-catalog-unavailable', '当前 Host 无法读取 DSH 技能目录');
    const installed = await read(session);
    const options = new Map<string, RoomSkillOption>(installed.map(skill => [skill.name, { ...skill, installed: true }]));
    if (room) {
      for (const member of this.options.ledger.list('agents')) {
        if (member.roomId !== room.roomId || member.status === 'archived') continue;
        for (const name of member.skills) {
          if (!options.has(name)) options.set(name, { name, description: '', modelInvocable: false, installed: false });
        }
      }
    }
    return [...options.values()];
  }

  private checkRun(roomId: string, runId: string): void {
    if (this.options.ledger.get('runs', runId)?.roomId !== roomId) forbidden();
  }

  private member(roomId: string, agentId: string): AgentRecord {
    const member = this.options.ledger.get('agents', agentId);
    if (member?.roomId !== roomId) forbidden();
    return member;
  }

  private budgetTarget(roomId: string, action: Extract<RoomAction, { type: 'acknowledgeBudget' | 'stopForBudget' | 'raiseBudget' }>) {
    return { roomId, ...(action.agentId === undefined ? {} : { agentId: action.agentId }) };
  }

  private recordChanges(changes: readonly LedgerChange[]): void {
    const ledger = this.options.ledger;
    const affected = new Set<string>();
    for (const { table, key } of changes) {
      const row = ledger.get(table, key);
      if (!row) continue;
      if (table === 'tasks') {
        const task = ledger.get('tasks', key);
        if (task?.planId && ledger.get('plans', task.planId)?.materializeStatus !== 'completed') continue;
      }
      const roomId = 'roomId' in row ? row.roomId : 'runId' in row ? ledger.get('runs', row.runId)?.roomId : undefined;
      if (roomId) affected.add(roomId);
    }
    for (const roomId of affected) this.roomVersions.set(roomId, (this.roomVersions.get(roomId) ?? 0) + 1);
  }
}

/** DSH Web 路由注册和 Connection 认证的最窄接口。 */
export interface RoomWebContext {
  webServer: { register(route: { kind: 'exact'; path: string; handler(req: IncomingMessage, res: ServerResponse): Promise<void> }): () => void };
  connection: { admit(req: IncomingMessage): { peer: { principal: { kind: string } } } | { rejection: 401 | 403 } };
}

/** 在已认证的 DSH Web 路由上提供 JSON 查询、动作及增量轮询。 */
export function registerRoomEndpoints(context: RoomWebContext, endpoints: RoomEndpoints): () => void {
  return context.webServer.register({ kind: 'exact', path: ROOM_HOST_PATH, async handler(req, res) {
    const send = (status: number, result: RoomHostResult<unknown>) => {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify(result));
    };
    const admission = context.connection.admit(req);
    if (!('peer' in admission) || admission.peer.principal.kind !== 'owner') {
      send('rejection' in admission ? admission.rejection : 403, { ok: false, error: { code: 'room/forbidden', message: '需要 DSH Host 所有者身份' } });
      return;
    }
    if (req.method !== 'POST' || req.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
      send(400, { ok: false, error: { code: 'room/invalid-request', message: '请使用 JSON POST 请求' } });
      return;
    }
    const chunks: Buffer[] = [];
    let bytes = 0;
    let payload: unknown;
    try {
      for await (const chunk of req.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
        bytes += chunk.length;
        // 模板文件至多 1 MiB，另为冲突选择列表和请求信封保留空间。
        if (bytes > 2 * 1024 * 1024 + 8192) {
          send(413, { ok: false, error: { code: 'room/invalid-request', message: '请求体超过大小限制' } });
          req.resume();
          return;
        }
        chunks.push(chunk);
      }
      payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (bytes > 512 * 1024 && !(payload && typeof payload === 'object' && (
        ('action' in payload && (payload.action as RoomAction | null)?.type === 'importTemplates') ||
        ('query' in payload && (payload.query as { type?: string } | null)?.type === 'previewTemplateImport')))) {
        send(413, { ok: false, error: { code: 'room/invalid-request', message: '请求体超过大小限制' } });
        return;
      }
    } catch {
      send(400, { ok: false, error: { code: 'room/invalid-request', message: '请求体不是有效 JSON' } });
      return;
    }
    const result = await endpoints.handle({ userId: 'owner' }, payload);
    send(result.ok ? 200 : result.error.code === 'room/forbidden' ? 403 : result.error.code === 'room/internal' ? 500 : 400, result);
  } });
}
