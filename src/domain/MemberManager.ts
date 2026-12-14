import { isDeepStrictEqual } from 'node:util';
import type { RoomMemberView } from '../contracts';
import { ROOM_ADVANCED_DEFAULTS, tableSchemas } from '../types';
import { nonblank, positiveInteger } from '../types/schema';
import { promptAuditDetail, promptHistory, promptVersion, revisePrompt } from './prompt-history';
import { validateTemplateTools } from './TemplateCatalog';
import type { TemplateOfKind } from './TemplateCatalog';
import type { AgentRecord, AuditRecord, BudgetConfig, JsonObject, ModelReference, RoomRecord } from '../types';

/** 身份由调用入口传入，不能由模型参数指定。 */
export type MemberActor = { readonly kind: 'user' | 'agent'; readonly id: string };

export interface CreateMemberInput extends Partial<ModelReference> {
  readonly name: string;
  readonly parentAgentId?: string;
  readonly pluginTemplateId?: string;
  readonly roleTemplateId?: string;
  readonly rolePrompt?: string;
  readonly tools?: readonly string[] | AgentRecord['tools'];
  readonly skills?: readonly string[];
  readonly budgetTokens?: number;
}

export interface CreateMemberReceipt {
  readonly accepted: true;
  readonly agentId: string;
  readonly sessionId: string;
  readonly status: 'creating';
}

export type RemoveMemberInput = { readonly agentId: string } & (
  { readonly mode: 'terminate' } |
  { readonly mode: 'reassign'; readonly reassignToAgentId: string }
);

export interface UpdateMemberConfigInput {
  readonly expectedPromptVersion?: number;
  readonly restorePromptVersion?: number;
  readonly roleTemplateId?: string;
  readonly rolePrompt?: string;
  readonly model?: ModelReference;
  readonly budget?: BudgetConfig | null;
  readonly tools?: AgentRecord['tools'];
  readonly skills?: readonly string[];
}

export interface ResolvedMemberRole {
  readonly role: string;
  readonly rolePrompt: string;
  readonly tools?: AgentRecord['tools'];
  readonly skills?: readonly string[];
}

export type MemberConfigPolicy = 'next-turn' | 'idle-rebuild';

export interface MemberRecordReader {
  getRoom(roomId: string): RoomRecord | undefined;
  listAgents(roomId: string): readonly AgentRecord[];
}

export interface MemberRecordTransaction extends MemberRecordReader {
  putAgent(member: AgentRecord, expected?: 'missing'): void;
  putAudit(audit: AuditRecord): void;
}

export interface MemberRecords extends MemberRecordReader {
  /** 回调读写同一事务视图，成功后一起提交成员状态及审计。 */
  transaction<Result>(write: (records: MemberRecordTransaction) => Result): Promise<Result>;
}

export type MemberTaskDisposition =
  { readonly mode: 'terminate' } |
  { readonly mode: 'reassign'; readonly successor: AgentRecord };

export interface MemberManagerDependencies {
  readonly records: MemberRecords;
  readonly resolveRole: (room: RoomRecord, templateId: string) => ResolvedMemberRole | undefined |
    Promise<ResolvedMemberRole | undefined>;
  readonly resolvePluginTemplate?: (workspace: string, id: string) => TemplateOfKind<'plugin'> | undefined |
    Promise<TemplateOfKind<'plugin'> | undefined>;
  /** 校验不通过时抛出错误，提示用户检查 DSH 设置。 */
  readonly validateModel: (model: ModelReference) => void | Promise<void>;
  readonly validateMemberTools?: (member: AgentRecord) => Promise<void>;
  /** 使用档案中预分配的 Agent / Session ID，继承房间和父级提供的运行环境。 */
  readonly createRuntime: (member: AgentRecord, room: RoomRecord, parent: AgentRecord) => Promise<unknown>;
  readonly discardCreation: (member: AgentRecord) => Promise<void>;
  /** 原生 Session 已缺失时仍可完成归档动作。 */
  readonly archiveRuntime: (member: AgentRecord) => Promise<void>;
  /** 调用 persist 保存目标配置，再按 policy 安排在轮次边界或空闲时应用。 */
  readonly updateRuntimeConfig: (
    previous: AgentRecord, next: AgentRecord, policy: MemberConfigPolicy, persist: () => Promise<void>,
  ) => Promise<void>;
  /** 完成仍在运行的任务处置后再返回，接手人只来自已校验的显式授权。 */
  readonly disposeTasks: (member: AgentRecord, disposition: MemberTaskDisposition, actor: MemberActor) => Promise<void>;
  readonly emit: (event: 'agent/created', member: AgentRecord) => void | Promise<void>;
  readonly reportBackgroundError: (member: AgentRecord, error: unknown) => void;
  readonly newId: (kind: 'member' | 'audit') => string;
  readonly now: () => number;
}

export class MemberError extends Error {
  constructor(readonly code: 'unknown-room' | 'unknown-member' | 'forbidden' | 'invalid-tree' |
    'invalid-config' | 'invalid-role' | 'prompt-version-conflict' | 'duplicate-name' | 'depth-limit' | 'member-limit' |
    'budget-limit' | 'model-required' | 'invalid-reassignment', message: string) {
    super(message);
    this.name = 'MemberError';
  }
}

function requireRoom(records: MemberRecordReader, roomId: string, writable: boolean): RoomRecord {
  const room = records.getRoom(roomId);
  if (!room || (writable && room.status !== 'active')) {
    throw new MemberError('unknown-room', '房间不存在或已归档');
  }
  return room;
}

function isRosterMember(member: AgentRecord): boolean {
  return member.lifecycle === 'resident' && member.inRoster && member.status !== 'archived';
}

function isActiveResident(member: AgentRecord): boolean {
  return member.status === 'active' && isRosterMember(member);
}

function requireMember(members: readonly AgentRecord[], agentId: string, allowOrphaned = false): AgentRecord {
  const member = members.find(record => record.agentId === agentId);
  if (!member || !isRosterMember(member) || (member.status !== 'active' && !(allowOrphaned && member.status === 'orphaned'))) {
    throw new MemberError('unknown-member', '常驻成员不可用');
  }
  return member;
}

function requireRoot(room: RoomRecord, members: readonly AgentRecord[]): AgentRecord {
  const roots = members.filter(member => member.parentAgentId === undefined && isRosterMember(member));
  const [root] = roots;
  if (roots.length !== 1 || !root || root.sessionId !== room.roomId) {
    throw new MemberError('invalid-tree', '房间必须有唯一主控');
  }
  return root;
}

function depthOf(parent: AgentRecord, root: AgentRecord, members: readonly AgentRecord[]): number {
  const byId = new Map(members.map(member => [member.agentId, member]));
  const seen = new Set<string>();
  let current = parent;
  while (current.agentId !== root.agentId) {
    if (seen.has(current.agentId)) throw new MemberError('invalid-tree', '房间成员的父级关系存在循环');
    seen.add(current.agentId);
    const next = current.parentAgentId === undefined ? undefined : byId.get(current.parentAgentId);
    if (!next) throw new MemberError('invalid-tree', '成员父级链未连接房间主控');
    current = next;
  }
  return seen.size;
}

function modelOf(record: ModelReference): ModelReference {
  const { provider, model, reasoningEffort, maxTokens } = record;
  return {
    provider, model,
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
    ...(maxTokens === undefined ? {} : { maxTokens }),
  };
}

function modelForCreation(input: CreateMemberInput, fallback: ModelReference): ModelReference {
  const provider = input.provider ?? fallback.provider;
  const model = input.model ?? fallback.model;
  if (!provider.trim() || !model.trim()) {
    throw new MemberError('model-required', '缺少成员模型，请在 DSH 设置中配置渠道与模型');
  }
  return modelOf({ ...fallback, ...input, provider, model });
}

function checkBudget(room: RoomRecord, budget?: BudgetConfig): void {
  if (room.budget.limit === 0) return;
  const usage = room.tokenUsage;
  const used = usage ? usage.uncachedInputTokens + usage.cacheReadTokens + usage.cacheWriteTokens + usage.outputTokens : 0;
  const remaining = room.budget.limit - used;
  if (remaining <= 0 || (budget && budget.limit > remaining)) {
    throw new MemberError('budget-limit', '房间剩余预算不足');
  }
}

function validateRecord(member: AgentRecord): AgentRecord {
  if (!tableSchemas.agents.is(member)) throw new MemberError('invalid-config', '成员配置无效');
  return member;
}

function toolConfig(input: CreateMemberInput['tools']): AgentRecord['tools'] {
  if (input === undefined) return { deny: ['bash', 'write'], allowTemporaryOverride: false };
  if ('length' in input) {
    return {
      allow: [...input], deny: ['bash', 'write'].filter(tool => !input.includes(tool)), allowTemporaryOverride: false,
    };
  }
  const tools = structuredClone(input);
  return {
    ...tools,
    deny: [...new Set([...tools.deny ?? [], ...['bash', 'write'].filter(tool => !tools.allow?.includes(tool))])],
    allowTemporaryOverride: tools.allowTemporaryOverride ?? false,
  };
}

function memberView(member: AgentRecord): RoomMemberView {
  const {
    agentId, sessionId, parentAgentId, name, role, lifecycle, inRoster, status, currentTaskId,
    provider, model, exitGate, tokenUsage,
  } = member;
  return {
    agentId, sessionId, name, role, lifecycle, inRoster, status, provider, model, exitGate,
    ...(parentAgentId === undefined ? {} : { parentAgentId }),
    ...(currentTaskId === undefined ? {} : { currentTaskId }),
    ...(tokenUsage === undefined ? {} : { tokenUsage: structuredClone(tokenUsage) }),
  };
}

function sameList(left: readonly string[] | undefined, right: readonly string[] | undefined): boolean {
  if (left === undefined || right === undefined) return left === right;
  return isDeepStrictEqual(new Set(left), new Set(right));
}

function configPolicy(previous: AgentRecord, next: AgentRecord): MemberConfigPolicy {
  if (!sameList(previous.tools.allow, next.tools.allow) || !sameList(previous.tools.deny, next.tools.deny) ||
    !sameList(previous.skills, next.skills) || Boolean(previous.tools.allowTemporaryOverride) !== Boolean(next.tools.allowTemporaryOverride)) {
    return 'idle-rebuild';
  }
  return 'next-turn';
}

/** 常驻成员业务入口。模型工具与用户界面共享档案校验和运行时原语。 */
export class MemberManager {
  private readonly roomWrites = new Map<string, Promise<void>>();

  constructor(private readonly deps: MemberManagerDependencies) {}

  async create(roomId: string, actor: MemberActor, input: CreateMemberInput): Promise<CreateMemberReceipt> {
    if ('presetId' in input || (actor.kind !== 'user' && 'pluginTemplateId' in input)) {
      throw new MemberError('forbidden', '仅用户可通过插件模板指定成员预设');
    }
    const request = structuredClone(input);
    return this.writeRoom(roomId, async () => {
      const room = requireRoom(this.deps.records, roomId, true);
      const members = this.deps.records.listAgents(roomId);
      const root = requireRoot(room, members);
      const actorAgent = actor.kind === 'agent' ? requireMember(members, actor.id) : undefined;
      const parent = requireMember(members, request.parentAgentId ?? actorAgent?.agentId ?? root.agentId);
      if (actorAgent && parent.agentId !== actorAgent.agentId) {
        throw new MemberError('forbidden', '模型只能创建自己的直属成员');
      }
      const name = request.name.trim();
      const budget = request.budgetTokens === undefined ? undefined : {
        ...room.budget, limit: request.budgetTokens,
      };
      this.checkCreation(room, members, parent, root, name, budget);
      const resolved = await this.resolveRole(room, request.roleTemplateId, request.rolePrompt);
      const model = modelForCreation(request, room.configSnapshot.model ?? root);
      const plugin = await this.resolvePlugin(room, request.pluginTemplateId);
      // 角色的工具默认值仅供用户创建时选用，模型创建保持原有权限。
      const tools = toolConfig(request.tools ?? plugin?.tools ?? (actor.kind === 'user' ? resolved.tools : undefined));
      validateTemplateTools(tools, false);
      if (actor.kind === 'agent' && tools.allowTemporaryOverride) {
        throw new MemberError('forbidden', '临时越权须由用户开启');
      }
      const agentId = this.deps.newId('member');
      const member = validateRecord({
        ...model, roomId, agentId, sessionId: agentId, name, role: resolved.role ?? name,
        parentAgentId: parent.agentId, lifecycle: 'resident', inRoster: true, status: 'creating',
        promptProfile: resolved.promptProfile, tools, skills: [...(request.skills ?? plugin?.skills ?? resolved.skills ?? [])], exitGate: 'none',
        ...(plugin ? { pluginTemplateId: plugin.templateId, presetId: plugin.presetId } : {}),
        ...(budget === undefined ? {} : { budget }),
      });
      await this.deps.validateModel(model);
      await this.deps.validateMemberTools?.(member);
      const reservation = await this.deps.records.transaction(records => {
        const currentRoom = requireRoom(records, roomId, true);
        if (Boolean(currentRoom.configSnapshot.gitWorktrees) !== Boolean(room.configSnapshot.gitWorktrees) ||
            (room.configSnapshot.gitWorktrees && currentRoom.configSnapshot.workingDirectory !== room.configSnapshot.workingDirectory)) {
          throw new MemberError('invalid-config', '房间工作树配置已变化，不能创建成员');
        }
        if (plugin && currentRoom.configSnapshot.workingDirectory !== room.configSnapshot.workingDirectory) {
          throw new MemberError('invalid-config', '房间工作区已变化，请重新选择插件模板');
        }
        const currentMembers = records.listAgents(roomId);
        const currentParent = requireMember(currentMembers, parent.agentId);
        this.checkCreation(currentRoom, currentMembers, currentParent, requireRoot(currentRoom, currentMembers), name, budget);
        records.putAgent(member, 'missing');
        return { room: currentRoom, parent: currentParent };
      });
      void this.finishCreation(member, reservation.room, reservation.parent, actor.id)
        .catch(error => this.deps.reportBackgroundError(member, error));
      return { accepted: true, agentId, sessionId: member.sessionId, status: 'creating' };
    });
  }

  list(roomId: string, actor: MemberActor): readonly RoomMemberView[] {
    requireRoom(this.deps.records, roomId, false);
    const members = this.deps.records.listAgents(roomId);
    if (actor.kind === 'agent' && !members.some(member => member.agentId === actor.id && member.status === 'active')) {
      throw new MemberError('forbidden', '只有房间成员可查看成员名单');
    }
    return members.filter(isRosterMember).map(memberView);
  }

  async remove(roomId: string, actor: MemberActor, input: RemoveMemberInput): Promise<AgentRecord> {
    const request = structuredClone(input);
    return this.writeRoom(roomId, async () => {
      const room = requireRoom(this.deps.records, roomId, true);
      const members = this.deps.records.listAgents(roomId);
      const member = requireMember(members, request.agentId, true);
      const root = requireRoot(room, members);
      const actorAgent = actor.kind === 'agent' ? requireMember(members, actor.id) : undefined;
      if (member.agentId === root.agentId || (actorAgent && member.parentAgentId !== actorAgent.agentId)) {
        throw new MemberError('forbidden', '不能移除主控，模型只能移除直属成员');
      }
      const disposition = this.removalDisposition(request, member, members, actorAgent);
      await this.deps.disposeTasks(member, disposition, actor);
      await this.deps.archiveRuntime(member);
      return this.deps.records.transaction(records => {
        const current = requireMember(records.listAgents(roomId), member.agentId, true);
        const archived: AgentRecord = { ...current, inRoster: false, status: 'archived' };
        delete archived.currentTaskId;
        records.putAgent(archived);
        records.putAudit(this.audit(actor.id, 'remove', archived, {
          mode: disposition.mode,
          ...(disposition.mode === 'reassign' ? { reassignToAgentId: disposition.successor.agentId } : {}),
        }));
        return archived;
      });
    });
  }

  async updateConfig(
    roomId: string, actor: MemberActor, agentId: string, input: UpdateMemberConfigInput,
  ): Promise<AgentRecord> {
    if (actor.kind !== 'user') throw new MemberError('forbidden', '成员配置只允许用户修改');
    if ('pluginTemplateId' in input || 'presetId' in input) throw new MemberError('forbidden', '已建成员不能修改插件绑定');
    const request = structuredClone(input);
    return this.writeRoom(roomId, async () => {
      const room = requireRoom(this.deps.records, roomId, true);
      const previous = requireMember(this.deps.records.listAgents(roomId), agentId);
      const { expectedPromptVersion, restorePromptVersion } = request;
      const setRole = request.roleTemplateId !== undefined || request.rolePrompt !== undefined;
      if (expectedPromptVersion !== undefined && !positiveInteger(expectedPromptVersion)) {
        throw new MemberError('invalid-config', '提示词版本必须为正整数');
      }
      if (restorePromptVersion !== undefined && (expectedPromptVersion === undefined || !positiveInteger(restorePromptVersion) ||
        Object.keys(request).some(key => key !== 'restorePromptVersion' && key !== 'expectedPromptVersion'))) {
        throw new MemberError('invalid-config', '恢复提示词须单独提交当前版本与历史版本');
      }
      const expected = expectedPromptVersion ?? (setRole ? promptVersion(previous) : undefined);
      const checkVersion = (member: AgentRecord) => {
        if (expected !== undefined && promptVersion(member) !== expected) {
          throw new MemberError('prompt-version-conflict', '角色提示词已更新，请刷新后重试');
        }
      };
      checkVersion(previous);
      if (restorePromptVersion !== undefined && restorePromptVersion >= promptVersion(previous)) {
        throw new MemberError('invalid-config', '只能恢复已有的历史提示词版本');
      }
      const restored = restorePromptVersion === undefined ? undefined : promptHistory(previous)[restorePromptVersion - 1];
      const changedAt = this.deps.now();
      const role = setRole ? await this.resolveRole(room, request.roleTemplateId, request.rolePrompt) : undefined;
      if (request.budget) checkBudget(room, request.budget);
      const apply = (member: AgentRecord): AgentRecord => {
        const profile = restored ? { ...member.promptProfile, rolePrompt: restored.rolePrompt } : role?.promptProfile;
        const next = profile ? revisePrompt(member, profile, changedAt, restorePromptVersion) : { ...member };
        if (role) next.role = role.role ?? member.role;
        if (request.model) {
          delete next.reasoningEffort;
          delete next.maxTokens;
          Object.assign(next, modelOf(request.model));
        }
        if (request.budget === null) delete next.budget;
        else if (request.budget) next.budget = request.budget;
        if (request.tools) next.tools = toolConfig(request.tools);
        if (request.skills) next.skills = [...request.skills];
        return next;
      };
      const next = validateRecord(apply(previous));
      if (request.model) await this.deps.validateModel(modelOf(next));
      const policy = configPolicy(previous, next);
      let committed: Promise<AgentRecord> | undefined;
      const persist = async () => {
        committed ??= this.deps.records.transaction(records => {
          const currentRoom = requireRoom(records, roomId, true);
          if (request.budget) checkBudget(currentRoom, request.budget);
          const current = requireMember(records.listAgents(roomId), agentId);
          checkVersion(current);
          if (isDeepStrictEqual(previous, next)) return current;
          const updated = validateRecord(apply(current));
          records.putAgent(updated);
          records.putAudit(this.audit(actor.id, 'update', updated, { policy, ...promptAuditDetail(current, updated) }));
          return updated;
        });
        await committed;
      };
      await this.deps.updateRuntimeConfig(previous, next, policy, persist);
      if (!committed) throw new Error('运行时未提交成员配置');
      return committed;
    });
  }

  private checkCreation(
    room: RoomRecord, members: readonly AgentRecord[], parent: AgentRecord, root: AgentRecord, name: string,
    budget: BudgetConfig | undefined,
  ): void {
    if (!name) throw new MemberError('invalid-config', '成员名称不能为空');
    if (members.some(member => member.name === name && member.status !== 'archived' &&
      (member.inRoster || (member.lifecycle === 'temporary' && member.status !== 'orphaned')))) {
      throw new MemberError('duplicate-name', '房间内已有同名成员');
    }
    if (depthOf(parent, root, members) + 1 > (room.configSnapshot.maxDepth ?? ROOM_ADVANCED_DEFAULTS.maxDepth)) {
      throw new MemberError('depth-limit', '成员超出房间允许的最大深度');
    }
    if (room.configSnapshot.maxMembers !== undefined &&
      members.filter(member => member.inRoster && member.status !== 'archived').length >= room.configSnapshot.maxMembers) {
      throw new MemberError('member-limit', '常驻成员数量已达房间上限');
    }
    checkBudget(room, budget);
  }

  private removalDisposition(
    request: RemoveMemberInput, member: AgentRecord, members: readonly AgentRecord[], actor: AgentRecord | undefined,
  ): MemberTaskDisposition {
    if (request.mode === 'terminate') return { mode: 'terminate' };
    const successor = members.find(record => record.agentId === request.reassignToAgentId);
    if (!successor || successor.agentId === member.agentId || !isActiveResident(successor) ||
      (actor && successor.parentAgentId !== actor.agentId)) {
      throw new MemberError('invalid-reassignment', '须明确授权可接手任务的常驻成员');
    }
    return { mode: 'reassign', successor };
  }

  private async resolvePlugin(room: RoomRecord, id: string | undefined): Promise<TemplateOfKind<'plugin'> | undefined> {
    if (id === undefined) return undefined;
    const workspace = room.configSnapshot.workingDirectory;
    if (!nonblank(id) || !nonblank(workspace)) throw new MemberError('invalid-config', '插件模板或工作区标识无效');
    const plugin = await this.deps.resolvePluginTemplate?.(workspace, id);
    if (plugin?.kind !== 'plugin' || plugin.templateId !== id || !nonblank(plugin.presetId)) {
      throw new MemberError('invalid-config', '工作区插件模板不可用');
    }
    return plugin;
  }

  private async resolveRole(room: RoomRecord, templateId: string | undefined, prompt: string | undefined): Promise<{
    role?: string;
    tools?: AgentRecord['tools'];
    promptProfile: AgentRecord['promptProfile'];
    skills?: readonly string[];
  }> {
    if (templateId !== undefined && !templateId.trim()) throw new MemberError('invalid-role', '角色模板标识不能为空');
    const template = templateId === undefined ? undefined : await this.deps.resolveRole(room, templateId);
    if (templateId !== undefined && !template) throw new MemberError('invalid-role', '角色模板不可用');
    const rolePrompt = prompt ?? template?.rolePrompt;
    if (!rolePrompt?.trim()) throw new MemberError('invalid-role', '须选择角色模板或填写角色提示词');
    return {
      ...(template ? { role: template.role } : {}),
      ...(template?.tools === undefined ? {} : { tools: template.tools }),
      ...(template?.skills === undefined ? {} : { skills: template.skills }),
      promptProfile: { rolePrompt, ...(templateId === undefined ? {} : { templateId }) },
    };
  }

  private async finishCreation(member: AgentRecord, room: RoomRecord, parent: AgentRecord, actorId: string): Promise<void> {
    let active: AgentRecord;
    try {
      await this.deps.createRuntime(member, room, parent);
      active = await this.deps.records.transaction(records => {
        requireRoom(records, room.roomId, true);
        const members = records.listAgents(room.roomId);
        requireMember(members, parent.agentId);
        const current = members.find(record => record.agentId === member.agentId);
        if (current?.status !== 'creating') throw new MemberError('unknown-member', '成员创建记录已失效');
        const created: AgentRecord = { ...current, status: 'active' };
        records.putAgent(created);
        records.putAudit(this.audit(actorId, 'create', created, { parentAgentId: parent.agentId, name: created.name }));
        return created;
      });
    } catch (error) {
      try {
        await this.deps.discardCreation(member);
        await this.deps.records.transaction(records => {
          const current = records.listAgents(room.roomId).find(record => record.agentId === member.agentId);
          if (current?.status === 'creating') records.putAgent({ ...current, status: 'orphaned', inRoster: false });
        });
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], '成员创建及清理失败');
      }
      throw error;
    }
    await this.deps.emit('agent/created', active);
  }

  private audit(actorId: string, action: string, member: AgentRecord, detail: JsonObject): AuditRecord {
    return {
      auditId: this.deps.newId('audit'), roomId: member.roomId, actorId, action, targetType: 'agent',
      targetId: member.agentId, detail, createdAt: this.deps.now(),
    };
  }

  private async writeRoom<Result>(roomId: string, operation: () => Promise<Result>): Promise<Result> {
    const result = (this.roomWrites.get(roomId) ?? Promise.resolve()).then(operation);
    const settled = result.then(() => {}, () => {});
    this.roomWrites.set(roomId, settled);
    try {
      return await result;
    } finally {
      if (this.roomWrites.get(roomId) === settled) this.roomWrites.delete(roomId);
    }
  }
}
