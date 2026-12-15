import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { RunLedger } from '../storage/RunLedger';
import type { LedgerTransaction } from '../storage/ledger-transactions';
import { agentSchema } from '../types/agents';
import type { AgentRecord } from '../types/agents';
import { modelReference } from '../types/configuration';
import type { BudgetConfig, ModelReference } from '../types/configuration';
import { pipelineDefinition } from '../types/pipelines';
import type { PipelineDefinition, PipelineNode, PipelineRecord } from '../types/pipelines';
import { ROOM_ADVANCED_DEFAULTS } from '../types';
import { roomSchema, validDebateNames } from '../types/rooms';
import type { RoomConfigSnapshot, RoomRecord } from '../types/rooms';
import { dictionary, jsonObject, nonblank, oneOf, shape } from '../types/schema';
import { validateRepository } from './GitWorktrees';
import { promptAuditDetail, promptVersion, revisePrompt } from './prompt-history';
import type { MemberActor, ResolvedMemberRole } from './MemberManager';
import { orderOrganization, requireTemplateUser, validatePipelineConfiguration, validateTemplateTools } from './TemplateCatalog';
import type {
  OrganizationTemplateMember, ReportingStyle, RoleTemplateConfig, TemplateCatalog, TemplateCatalogEntry,
  TemplateExpectedVersion, ValidateOutputSchema, ValidatePipeline,
} from './TemplateCatalog';

type LiveRoomMode = RoomRecord['mode'];
type SnapshotMember = NonNullable<RoomConfigSnapshot['members']>[number];
type RoomConfigInput = Omit<RoomConfigSnapshot, 'configVersion' | 'workingDirectory' | 'model' | 'members' | 'pipeline' | 'debate'>;
type SetupLedger = Pick<RunLedger, 'get' | 'list' | 'transaction'>;

export interface TemplateSelection {
  organizationTemplateId?: string;
  pipelineTemplateId?: string;
  /** 工序 → 建房时的组织本地 ID，或重选时本房间的常驻 Agent ID。 */
  agentBindings?: Record<string, string>;
  reportingStyle?: ReportingStyle;
}

export interface CreateRoomInput {
  rootSessionId: string;
  rootAgentId?: string;
  /** Host 核验并规范化后的工作区根路径，也是模板存储的作用域。 */
  workspace: string;
  title: string;
  mode: LiveRoomMode;
  debate?: NonNullable<RoomConfigSnapshot['debate']>;
  budget?: BudgetConfig;
  rootBudget?: BudgetConfig;
  model: ModelReference;
  selection?: TemplateSelection;
  config?: RoomConfigInput;
  deliveryPolicy?: NonNullable<RoomRecord['deliveryPolicy']>;
}

export interface RoomSetupResult {
  room: RoomRecord;
  pipeline?: PipelineRecord;
}

export interface CreateRoomResult extends RoomSetupResult {
  root: AgentRecord;
  initialRunId?: string;
  /** 模板预留成员，父级在子级之前。注入原生创建时返回其最终档案。 */
  members: AgentRecord[];
}

export interface RoomSetupOptions {
  ledger: SetupLedger;
  catalog: TemplateCatalog;
  validatePipeline: ValidatePipeline;
  validateOutputSchema?: ValidateOutputSchema;
  validateModel(model: ModelReference): void | Promise<void>;
  validateTools?(tools: AgentRecord['tools']): void | Promise<void>;
  configureRoot?(root: AgentRecord, room: RoomRecord): Promise<void>;
  createRuntime?(member: AgentRecord, room: RoomRecord, parent: AgentRecord): Promise<unknown>;
  discardCreation?(member: AgentRecord): Promise<void>;
  onMemberCreated?(member: AgentRecord): void | Promise<void>;
  reportMemberError?(member: AgentRecord, error: unknown): void;
  newId?(kind: 'member' | 'pipeline'): string;
  now?(): number;
}

export class RoomSetupError extends Error {
  constructor(readonly code: 'room/invalid-config' | 'room/unknown-room' | 'room/unknown-template' |
    'room/config-conflict' | 'room/model-unavailable', message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'RoomSetupError';
  }
}

const rootRole: Record<LiveRoomMode, { name: string; role: string; rolePrompt: string }> = {
  debate: {
    name: '主持人', role: 'moderator',
    rolePrompt: '你是中立的辩论主持人。程序安排双方交替发言，裁决权属于用户。不要代替辩手发言或宣布胜负。',
  },
  roundtable: {
    name: '主持人', role: 'moderator',
    rolePrompt: '你是圆桌主持人。点名、发言顺序和轮转由程序按规则调度，你不需要也不应该替程序安排谁先发言。你的职责是开题说明讨论目标、在需要时补充背景、并在收轮时归纳各方立场。默认不参与轮流发言；若房间开启主持人参与讨论，你按普通参会者发言，同样不指挥他人。',
  },
  supervisor: {
    name: '主管', role: 'supervisor',
    rolePrompt: '组织专员协作，汇总工作进展与最终结果。所有任务都已结算且没有待派发工作时，调用 room_finish_turn 结束本轮，避免会话长期停留在运行中。',
  },
  pipeline: {
    name: '流程经理', role: 'pipeline-manager',
    rolePrompt: '按依赖协调工序，跟踪并行分支、产物交接、汇合和返工。所有工序都已结算且没有待派发工作时，调用 room_finish_turn 结束本轮，避免会话长期停留在运行中。',
  },
};
const capabilityKeys = ['model', 'tools', 'skills', 'budget'] as const;
const reportingStyles = ['milestone', 'fully-automatic', 'live-stream'] as const;
const isSelection = shape({}, {
  organizationTemplateId: nonblank, pipelineTemplateId: nonblank,
  agentBindings: dictionary(nonblank), reportingStyle: oneOf(reportingStyles),
});

function invalid(message: string): never {
  throw new RoomSetupError('room/invalid-config', message);
}

function requireWritableRoom(ledger: Pick<SetupLedger, 'get'>, roomId: string, workspace: string): RoomRecord {
  const room = ledger.get('rooms', roomId);
  if (room?.status !== 'active' || !nonblank(workspace) || room.configSnapshot.workingDirectory !== workspace) {
    throw new RoomSetupError('room/unknown-room', '当前工作区内没有可编辑的房间');
  }
  return room;
}

function isResident(member: AgentRecord, roomId: string): boolean {
  return member.roomId === roomId && member.lifecycle === 'resident' && member.inRoster && member.status !== 'archived';
}

function modelOf(member: AgentRecord): ModelReference {
  return {
    provider: member.provider, model: member.model,
    ...(member.reasoningEffort === undefined ? {} : { reasoningEffort: member.reasoningEffort }),
    ...(member.maxTokens === undefined ? {} : { maxTokens: member.maxTokens }),
  };
}

function toolsFor(config: AgentRecord['tools'] | undefined): AgentRecord['tools'] {
  return {
    ...config,
    deny: [...new Set([...config?.deny ?? [], ...['bash', 'write'].filter(tool => !config?.allow?.includes(tool))])],
    allowTemporaryOverride: config?.allowTemporaryOverride ?? false,
  };
}

function roomRecord(room: RoomRecord): RoomRecord {
  if (!roomSchema.is(room)) invalid('房间模式、预算、工作区或配置字段无效');
  return room;
}

function withPipeline(pipeline: PipelineRecord): PipelineDefinition {
  const { pipelineId: _id, roomId: _room, ...definition } = pipeline;
  return definition;
}

function toSnapshotMember(member: OrganizationTemplateMember, template?: RoleTemplateConfig): SnapshotMember {
  const role = member.role ?? template?.role;
  if (!role) invalid('组织成员缺少角色');
  const rolePrompt = member.rolePrompt ?? template?.rolePrompt;
  const result: SnapshotMember = {
    localId: member.localId, name: member.name.trim(), role,
    ...(member.parentLocalId === undefined ? {} : { parentLocalId: member.parentLocalId }),
    ...(rolePrompt === undefined && member.roleTemplateId === undefined ? {} : {
      promptProfile: {
        ...(rolePrompt === undefined ? {} : { rolePrompt }),
        ...(member.roleTemplateId === undefined ? {} : { templateId: member.roleTemplateId }),
      },
    }),
  };
  for (const key of capabilityKeys) {
    const value = member[key] ?? template?.[key];
    if (value !== undefined) Object.assign(result, { [key]: value });
  }
  return result;
}

function proposedMembers(room: RoomRecord, config: readonly SnapshotMember[], rootId: string, newId: () => string): Map<string, AgentRecord> {
  const records = new Map<string, AgentRecord>();
  const depths = new Map<string, number>();
  if (room.configSnapshot.maxMembers !== undefined && config.length > room.configSnapshot.maxMembers) {
    invalid('模板成员数量超过房间上限');
  }
  for (const member of orderOrganization(config)) {
    const parent = member.parentLocalId === undefined ? undefined : records.get(member.parentLocalId);
    const depth = parent === undefined ? 0 : (depths.get(member.parentLocalId!) ?? 0) + 1;
    if (depth > (room.configSnapshot.maxDepth ?? ROOM_ADVANCED_DEFAULTS.maxDepth)) invalid('模板成员层级超过房间上限');
    depths.set(member.localId, depth);
    if (room.budget.limit > 0 && member.budget && member.budget.limit > room.budget.limit) invalid('成员子预算超过房间总预算');
    validateTemplateTools(member.tools, parent === undefined);
    const agentId = parent === undefined ? rootId : newId();
    const model = member.model ?? room.configSnapshot.model;
    if (!model) invalid('成员须绑定 DSH 模型');
    const record: AgentRecord = {
      ...model, roomId: room.roomId, agentId, sessionId: agentId, name: member.name, role: member.role,
      ...(parent === undefined ? {} : { parentAgentId: parent.agentId }),
      lifecycle: 'resident', inRoster: true, status: parent === undefined ? 'active' : 'creating', exitGate: 'none',
      promptProfile: member.promptProfile ?? {}, tools: toolsFor(member.tools), skills: member.skills ?? [],
      ...(member.budget === undefined ? {} : { budget: member.budget }),
    };
    if (!agentSchema.is(record)) invalid('模板成员配置无效');
    records.set(member.localId, record);
  }
  return records;
}

function fitsNode(role: string, model: ModelReference, tools: AgentRecord['tools'] | undefined, node: PipelineNode): boolean {
  if (role !== node.role || (node.model !== undefined && !isDeepStrictEqual(node.model, model))) return false;
  if (node.tools === undefined) return true;
  const expected = toolsFor(node.tools);
  const actual = toolsFor(tools);
  return expected.allowTemporaryOverride === actual.allowTemporaryOverride &&
    isDeepStrictEqual(expected.allow === undefined ? undefined : new Set(expected.allow),
      actual.allow === undefined ? undefined : new Set(actual.allow)) &&
    isDeepStrictEqual(new Set(expected.deny), new Set(actual.deny));
}

function fitsAgent(member: AgentRecord, node: PipelineNode): boolean {
  return fitsNode(member.role, modelOf(member), member.tools, node);
}

/** 只在显式配置入口读取模板，运行与恢复继续使用账本中的房间副本。 */
export class RoomSetup {
  private readonly now: () => number;
  private readonly newId: NonNullable<RoomSetupOptions['newId']>;
  private readonly creating = new Set<string>();

  constructor(private readonly options: RoomSetupOptions) {
    this.now = options.now ?? Date.now;
    this.newId = options.newId ?? (() => randomUUID());
  }

  async create(input: CreateRoomInput): Promise<CreateRoomResult> {
    if (!jsonObject(input) || !modelReference(input.model) || !nonblank(input.workspace) || !nonblank(input.rootSessionId) ||
      !Object.hasOwn(rootRole, input.mode) || (input.rootAgentId ?? input.rootSessionId) !== input.rootSessionId) {
      invalid('房间须绑定原生根 Session、可用模式及模型引用');
    }
    if ((input.config && Object.hasOwn(input.config, 'debate')) || (input.mode === 'debate'
      ? !validDebateNames(input.debate) || input.selection !== undefined || input.deliveryPolicy !== undefined ||
        Object.keys(input.config ?? {}).some(key => key !== 'sandbox')
      : input.debate !== undefined)) invalid('辩论须指定辩题、不同的正反方名称和 1 至 20 轮，不能混用其他模式配置');
    if (input.config?.roundtableStrategy !== undefined && input.mode !== 'roundtable') {
      invalid('圆桌策略仅适用于自由圆桌');
    }
    const request: CreateRoomInput = structuredClone(input);
    const id = request.rootSessionId;
    if (this.creating.has(id) || this.options.ledger.get('rooms', id)) {
      throw new RoomSetupError('room/config-conflict', '该根 Session 已绑定房间或正在建立房间');
    }
    this.creating.add(id);
    try {
      return await this.createRoom(request);
    } finally {
      this.creating.delete(id);
    }
  }

  private async createRoom(request: CreateRoomInput): Promise<CreateRoomResult> {
    const { rootSessionId, workspace, mode, title, budget = { limit: 0, policy: 'alert' }, selection = {} } = request;
    const at = this.now();
    const room = roomRecord({
      roomId: rootSessionId, mode, title, status: 'active', budget, lastEventSeq: 0, createdAt: at, updatedAt: at,
      ...(request.deliveryPolicy === undefined ? {} : { deliveryPolicy: request.deliveryPolicy }),
      configSnapshot: { ...request.config, configVersion: 1, workingDirectory: workspace, model: request.model },
    });
    if (room.configSnapshot.gitWorktrees) {
      if (room.configSnapshot.sandbox !== 'workspace-write' && room.configSnapshot.sandbox !== 'danger-full-access') {
        invalid('启用 Git 工作树需要可写的房间工作区');
      }
      validateRepository(workspace);
    }
    if (!isSelection(selection)) invalid('选用的房间模板配置无效');
    if (selection.pipelineTemplateId !== undefined && mode !== 'pipeline') invalid('只有流水线房间可选用流水线模板');
    if (selection.reportingStyle !== undefined && mode !== 'supervisor') invalid('只有主管-专员模式可切换主管汇报样板');
    const members = selection.organizationTemplateId === undefined ? []
      : await this.organization(workspace, selection.organizationTemplateId);
    const configuredRoot = members[0] ?? { localId: 'root', name: rootRole[mode].name, role: rootRole[mode].role };
    const defaultPrompt = rootRole[mode].rolePrompt;
    const prompt = configuredRoot.promptProfile?.rolePrompt ?? defaultPrompt;
    const rolePrompt = mode === 'supervisor' ? await this.reportingPrompt(prompt, selection.reportingStyle) : prompt;
    const root: SnapshotMember = {
      ...configuredRoot, model: request.model,
      ...(request.rootBudget === undefined ? {} : { budget: request.rootBudget }),
      promptProfile: { ...configuredRoot.promptProfile, rolePrompt },
    };
    const roster = [root, ...members.slice(1)];
    if (request.debate) {
      for (const side of ['pro', 'con'] as const) {
        roster.push({ localId: side, parentLocalId: root.localId, name: request.debate[side].trim(), role: side,
          model: request.model, tools: { allow: ['room_message'] }, promptProfile: { rolePrompt: side === 'pro'
            ? '你是正方辩手，请支持辩题，回应反方论据和用户补充。' : '你是反方辩手，请反对辩题，回应正方论据和用户补充。' } });
      }
    }
    const localBindings = this.bindingInput(selection);
    const template = selection.pipelineTemplateId === undefined ? undefined
      : await this.pipelineTemplate(workspace, selection.pipelineTemplateId);
    const definition = template === undefined ? undefined : await this.populatePipeline(workspace, template);
    if (definition) {
      for (const node of definition.nodes) {
        if (Object.hasOwn(localBindings, node.nodeId) || roster.some(member =>
          fitsNode(member.role, member.model ?? request.model, member.tools, node))) continue;
        const role = definition.roles.get(node.nodeId)!;
        let localId = `step:${node.nodeId}`;
        while (roster.some(member => member.localId === localId)) localId = `_${localId}`;
        let name = role.name;
        while (roster.some(member => member.name === name)) name = `${name} · ${node.nodeId}`;
        roster.push(toSnapshotMember({
          localId, name, parentLocalId: root.localId, roleTemplateId: role.templateId,
          ...(node.model === undefined ? {} : { model: node.model }), ...(node.tools === undefined ? {} : { tools: node.tools }),
        }, role.role));
        localBindings[node.nodeId] = localId;
      }
    }
    const records = proposedMembers(room, roster, rootSessionId, () => this.newId('member'));
    const rootRecord = records.get(root.localId)!;
    if (request.debate) {
      const pro = records.get('pro')!.agentId;
      const con = records.get('con')!.agentId;
      if (new Set([rootSessionId, pro, con]).size !== 3) invalid('辩论成员必须绑定独立会话');
      room.configSnapshot.debate = { topic: request.debate.topic.trim(), pro, con, maxRounds: request.debate.maxRounds };
    }
    const pipeline = definition === undefined ? undefined
      : this.bindPipeline(room.roomId, this.newId('pipeline'), definition, records, localBindings);
    room.configSnapshot = { ...room.configSnapshot, members: roster, ...(pipeline ? { pipeline: withPipeline(pipeline) } : {}) };
    roomRecord(room);
    for (const member of records.values()) await this.validateMemberSettings(modelOf(member), member.tools);
    if (room.configSnapshot.summarizationModel) await this.validateModel(room.configSnapshot.summarizationModel);
    await this.options.configureRoot?.(structuredClone(rootRecord), structuredClone(room));
    const initialRunId = mode === 'pipeline' ? undefined : `${room.roomId}:initial`;
    await this.options.ledger.transaction(tx => {
      tx.put('rooms', room, 'missing');
      for (const member of records.values()) tx.put('agents', member, 'missing');
      if (pipeline) tx.put('pipelines', pipeline, 'missing');
      if (initialRunId) tx.put('runs', {
        runId: initialRunId, roomId: room.roomId, mode, status: 'running', configVersion: room.configSnapshot.configVersion,
        ...(mode === 'debate' && { debate: { version: 0, phase: 'ready' as const, arguments: [], inputs: [] } }),
        planVersion: 0, activeGateCount: 0, startedAt: at, updatedAt: at,
      }, 'missing');
    });
    const children = [...records.values()].filter(member => member.parentAgentId !== undefined);
    return {
      room, root: rootRecord, members: await this.provision(room, rootRecord, children), ...(pipeline ? { pipeline } : {}),
      ...(initialRunId === undefined ? {} : { initialRunId }),
    };
  }

  async reselect(roomId: string, workspace: string, selection: TemplateSelection, actorId = 'user'): Promise<RoomSetupResult> {
    const current = requireWritableRoom(this.options.ledger, roomId, workspace);
    if (current.mode === 'debate') invalid('辩论房间不能重选模板');
    if (!isSelection(selection) || (!selection.organizationTemplateId && !selection.pipelineTemplateId && !selection.reportingStyle)) {
      invalid('须明确选择要重选的模板或汇报样板');
    }
    selection = structuredClone(selection);
    if (selection.pipelineTemplateId && current.mode !== 'pipeline') invalid('只有流水线房间可选用流水线模板');
    if (selection.reportingStyle && current.mode !== 'supervisor') invalid('只有主管-专员模式可切换主管汇报样板');
    const liveRoot = selection.reportingStyle === undefined ? undefined : this.options.ledger.list('agents').find(member =>
      isResident(member, roomId) && member.parentAgentId === undefined && member.sessionId === roomId && member.status === 'active');
    if (selection.reportingStyle !== undefined && !liveRoot) invalid('房间中缺少可用的主管');
    const members = selection.organizationTemplateId === undefined ? undefined
      : await this.organization(workspace, selection.organizationTemplateId);
    const definition = selection.pipelineTemplateId === undefined ? undefined
      : await this.populatePipeline(workspace, await this.pipelineTemplate(workspace, selection.pipelineTemplateId));
    const bindings = this.bindingInput(selection);
    const selectedMembers: SnapshotMember[] | undefined = members ?? current.configSnapshot.members ?? (liveRoot ? [{
      localId: 'root', name: liveRoot.name, role: liveRoot.role, promptProfile: liveRoot.promptProfile,
    }] : undefined);
    let reportingPrompt: string | undefined;
    if (current.mode === 'supervisor' && (selection.reportingStyle !== undefined || members !== undefined)) {
      const root = selectedMembers?.find(member => member.parentLocalId === undefined);
      if (!root) invalid('房间配置中缺少主管角色');
      const prompt = (members === undefined ? liveRoot?.promptProfile.rolePrompt : undefined) ?? root.promptProfile?.rolePrompt;
      reportingPrompt = await this.reportingPrompt(prompt ?? rootRole.supervisor.rolePrompt, selection.reportingStyle);
      root.promptProfile = { ...root.promptProfile, rolePrompt: reportingPrompt };
    }
    for (const member of members ?? []) {
      validateTemplateTools(member.tools, member.parentLocalId === undefined);
      if (member.model) await this.validateModel(member.model);
      if (member.tools) await this.options.validateTools?.(member.tools);
      if (current.budget.limit > 0 && member.budget && member.budget.limit > current.budget.limit) invalid('成员子预算超过房间总预算');
    }
    for (const node of definition?.nodes ?? []) {
      if (node.model) await this.validateModel(node.model);
      if (node.tools) await this.options.validateTools?.(node.tools);
    }
    return this.options.ledger.transaction(tx => {
      const room = requireWritableRoom(tx, roomId, workspace);
      if (current.configSnapshot.configVersion !== room.configSnapshot.configVersion || current.budget.limit !== room.budget.limit) {
        throw new RoomSetupError('room/config-conflict', '房间配置已改变，请重新选择模板');
      }
      const live = tx.list('agents').filter(member => isResident(member, roomId) && member.status === 'active');
      const records = new Map(live.map(member => [member.agentId, member]));
      const pipeline = definition === undefined ? undefined : this.bindPipeline(roomId, this.newId('pipeline'), definition, records, bindings);
      if (liveRoot && reportingPrompt !== undefined) {
        const root = records.get(liveRoot.agentId);
        if (!root || root.parentAgentId !== undefined || promptVersion(root) !== promptVersion(liveRoot) ||
          !isDeepStrictEqual(root.promptProfile, liveRoot.promptProfile)) {
          throw new RoomSetupError('room/config-conflict', '主管提示词已改变，请重新选择汇报样板');
        }
        const createdAt = this.now();
        const updated = revisePrompt(root, { ...root.promptProfile, rolePrompt: reportingPrompt }, createdAt);
        if (promptVersion(updated) !== promptVersion(root)) {
          tx.put('agents', updated);
          tx.put('audit', {
            auditId: randomUUID(), roomId, actorId, action: 'update', targetType: 'agent', targetId: root.agentId,
            detail: { policy: 'next-turn', source: 'reportingStyle', ...promptAuditDetail(root, updated) }, createdAt,
          }, 'missing');
        }
      }
      const copiedMembers = definition && pipeline && members === undefined ? selectedMembers?.map(member => {
        const node = definition.nodes.find(candidate => records.get(pipeline.agentBindings[candidate.nodeId] ?? '')?.name === member.name);
        const role = node === undefined ? undefined : definition.roles.get(node.nodeId);
        if (!role || role.role.role !== member.role) return member;
        return {
          ...member, promptProfile: { templateId: role.templateId, rolePrompt: role.role.rolePrompt },
          ...(node?.model === undefined ? {} : { model: node.model }),
          ...(node?.tools === undefined ? {} : { tools: node.tools }),
        };
      }) : selectedMembers;
      return this.writeConfiguration(tx, room, copiedMembers, pipeline);
    });
  }

  /** MemberManager 与临时成员创建在收到明确模板选择时调用此方法。 */
  async resolveRole(room: RoomRecord, templateId: string): Promise<ResolvedMemberRole | undefined> {
    const copied = room.configSnapshot.members?.find(member =>
      member.promptProfile?.templateId === templateId && nonblank(member.promptProfile.rolePrompt));
    if (copied?.promptProfile?.rolePrompt) {
      return { role: copied.role, rolePrompt: copied.promptProfile.rolePrompt,
        ...(copied.tools === undefined ? {} : { tools: structuredClone(copied.tools) }),
        ...(copied.skills === undefined ? {} : { skills: [...copied.skills] }),
      };
    }
    const workspace = room.configSnapshot.workingDirectory;
    if (workspace === undefined) return undefined;
    const template = await this.options.catalog.get(workspace, 'role', templateId);
    if (!template) return undefined;
    const { role, rolePrompt, skills, tools } = template.role;
    return { role, rolePrompt, ...(tools === undefined ? {} : { tools }), ...(skills === undefined ? {} : { skills: [...skills] }) };
  }

  async saveOrganization(
    roomId: string, workspace: string, actor: MemberActor, metadata: { templateId: string; name: string },
    expectedVersion: TemplateExpectedVersion = 'missing',
  ): Promise<TemplateCatalogEntry> {
    requireTemplateUser(actor);
    requireWritableRoom(this.options.ledger, roomId, workspace);
    const roster = this.options.ledger.list('agents').filter(member => isResident(member, roomId));
    if (roster.some(member => member.pluginTemplateId !== undefined || member.presetId !== undefined)) {
      invalid('当前组织模板无法保留成员的插件模板和预设绑定，不能导出该组织');
    }
    const localIds = new Map(roster.map((member, index) => [member.agentId, `member-${index + 1}`]));
    const members: OrganizationTemplateMember[] = roster.map(member => {
      const parentLocalId = member.parentAgentId === undefined ? undefined : localIds.get(member.parentAgentId);
      if (member.parentAgentId !== undefined && parentLocalId === undefined) invalid('当前组织中有成员的父级已不在名单中');
      return {
        localId: localIds.get(member.agentId)!, name: member.name, role: member.role,
        ...(member.promptProfile.rolePrompt ? { rolePrompt: member.promptProfile.rolePrompt } : {}),
        ...(parentLocalId === undefined ? {} : { parentLocalId }),
        model: modelOf(member), tools: member.tools, skills: member.skills,
        ...(member.budget === undefined ? {} : { budget: member.budget }),
      };
    });
    return this.options.catalog.save(workspace, actor, { ...metadata, kind: 'organization', members }, expectedVersion);
  }

  /** 保存新版本定义，旧运行继续引用原先的 pipelineId。 */
  async savePipeline(roomId: string, workspace: string, definition: PipelineDefinition, pipelineId = this.newId('pipeline')): Promise<RoomSetupResult> {
    const room = requireWritableRoom(this.options.ledger, roomId, workspace);
    if (room.mode !== 'pipeline' || !pipelineDefinition(definition)) invalid('流水线房间的工序配置无效');
    const copy = structuredClone(definition);
    this.validatePipeline({ ...copy, pipelineId });
    for (const node of copy.nodes) {
      if (node.model) await this.validateModel(node.model);
      if (node.tools) await this.options.validateTools?.(node.tools);
    }
    return this.options.ledger.transaction(tx => {
      const current = requireWritableRoom(tx, roomId, workspace);
      if (current.configSnapshot.configVersion !== room.configSnapshot.configVersion) {
        throw new RoomSetupError('room/config-conflict', '房间配置已改变，请重新保存流水线');
      }
      for (const node of copy.nodes) {
        const id = copy.agentBindings[node.nodeId];
        const agent = id === undefined ? undefined : tx.get('agents', id);
        if (!agent || !isResident(agent, roomId) || agent.status !== 'active' || !fitsAgent(agent, node)) {
          invalid(`工序 ${node.nodeId} 须绑定角色、工具及模型匹配的可用常驻成员`);
        }
      }
      return this.writeConfiguration(tx, current, current.configSnapshot.members, { ...copy, pipelineId, roomId });
    });
  }

  private bindingInput(selection: TemplateSelection): Record<string, string> {
    if (selection.agentBindings !== undefined && (selection.pipelineTemplateId === undefined ||
      !jsonObject(selection.agentBindings) || !Object.values(selection.agentBindings).every(nonblank))) {
      invalid('工序绑定须跟随所选流水线模板提供');
    }
    return Object.assign(Object.create(null) as Record<string, string>, selection.agentBindings);
  }

  private async organization(workspace: string, templateId: string): Promise<SnapshotMember[]> {
    const template = await this.options.catalog.get(workspace, 'organization', templateId);
    if (!template) throw new RoomSetupError('room/unknown-template', '组织模板不在当前工作区');
    return Promise.all(orderOrganization(template.members).map(async member => toSnapshotMember(member,
      member.roleTemplateId === undefined ? undefined : (await this.roleTemplate(workspace, member.roleTemplateId)).role)));
  }

  private async roleTemplate(workspace: string, templateId: string): Promise<TemplateCatalogEntry<'role'>> {
    const template = await this.options.catalog.get(workspace, 'role', templateId);
    if (!template) throw new RoomSetupError('room/unknown-template', `角色模板 ${templateId} 不在当前工作区`);
    return template;
  }

  private async pipelineTemplate(workspace: string, templateId: string): Promise<TemplateCatalogEntry<'pipeline'>> {
    const template = await this.options.catalog.get(workspace, 'pipeline', templateId);
    if (!template) throw new RoomSetupError('room/unknown-template', '流水线模板不在当前工作区');
    return template;
  }

  private async populatePipeline(workspace: string, template: TemplateCatalogEntry<'pipeline'>) {
    const roles = new Map(await Promise.all(template.definition.nodes.map(async node =>
      [node.nodeId, await this.roleTemplate(workspace, node.role)] as const)));
    return {
      roles, templateVersion: template.version, edges: template.definition.edges,
      nodes: template.definition.nodes.map(node => {
        const role = roles.get(node.nodeId)!.role;
        return {
          ...node, role: role.role,
          ...(node.model === undefined && role.model !== undefined ? { model: role.model } : {}),
          ...(node.tools === undefined && role.tools !== undefined ? { tools: role.tools } : {}),
        };
      }),
    };
  }

  private bindPipeline(
    roomId: string, pipelineId: string, definition: Pick<PipelineDefinition, 'nodes' | 'edges' | 'templateVersion'>,
    members: ReadonlyMap<string, AgentRecord>, requested: Readonly<Record<string, string>>,
  ): PipelineRecord {
    const nodeIds = new Set(definition.nodes.map(node => node.nodeId));
    if (Object.keys(requested).some(nodeId => !nodeIds.has(nodeId))) invalid('工序绑定引用了未知工序');
    const agentBindings = Object.fromEntries(definition.nodes.map(node => {
      const binding = requested[node.nodeId];
      const matches = binding === undefined ? [...members.values()].filter(member => fitsAgent(member, node)) : [];
      const agent = binding === undefined ? (matches.length === 1 ? matches[0] : undefined) : members.get(binding);
      if (!agent || !fitsAgent(agent, node)) invalid(`工序 ${node.nodeId} 须明确绑定角色、工具及模型匹配的常驻成员`);
      return [node.nodeId, agent.agentId];
    }));
    const { nodes, edges, templateVersion } = definition;
    const body = { nodes, edges, agentBindings, ...(templateVersion === undefined ? {} : { templateVersion }) };
    this.validatePipeline({ ...body, pipelineId });
    return { ...body, pipelineId, roomId };
  }

  private validatePipeline(pipeline: PipelineDefinition & { pipelineId: string }): void {
    validatePipelineConfiguration(pipeline, this.options);
  }

  private async reportingPrompt(prompt: string, style?: ReportingStyle): Promise<string> {
    const prompts = await Promise.all(reportingStyles.map(item => this.options.catalog.reportingPrompt(item)));
    const previous = prompts.find(item => prompt.endsWith(`\n\n${item}`));
    if (previous !== undefined && style === undefined) return prompt;
    const base = previous === undefined ? prompt : prompt.slice(0, -(previous.length + 2));
    const reporting = style === undefined ? prompts[0] : prompts[reportingStyles.indexOf(style)];
    return `${base}\n\n${reporting}`;
  }

  private writeConfiguration(
    tx: LedgerTransaction, current: RoomRecord,
    members: SnapshotMember[] | undefined, pipeline: PipelineRecord | undefined,
  ): RoomSetupResult {
    const room = roomRecord({
      ...current, updatedAt: this.now(),
      configSnapshot: {
        ...current.configSnapshot, configVersion: current.configSnapshot.configVersion + 1,
        ...(members === undefined ? {} : { members }), ...(pipeline === undefined ? {} : { pipeline: withPipeline(pipeline) }),
      },
    });
    tx.put('rooms', room);
    if (pipeline) tx.put('pipelines', pipeline, 'missing');
    return { room, ...(pipeline ? { pipeline } : {}) };
  }

  /** 核验房间配置引用的 DSH 模型，给出统一的渠道设置提示。 */
  async validateModel(model: ModelReference): Promise<void> {
    try {
      await this.options.validateModel(model);
    } catch (cause) {
      throw new RoomSetupError('room/model-unavailable', `模型 ${model.provider}/${model.model} 不可用，请在 DSH 设置中检查渠道与模型`, { cause });
    }
  }

  private async validateMemberSettings(model: ModelReference, tools: AgentRecord['tools']): Promise<void> {
    await this.validateModel(model);
    await this.options.validateTools?.(tools);
  }

  private async provision(room: RoomRecord, root: AgentRecord, children: AgentRecord[]): Promise<AgentRecord[]> {
    const create = this.options.createRuntime;
    if (!create) return children;
    const ready = new Map([[root.agentId, root]]);
    const result: AgentRecord[] = [];
    for (const member of children) {
      const parent = ready.get(member.parentAgentId!);
      let active: AgentRecord;
      try {
        if (!parent) invalid('成员父级未创建成功');
        await create(member, room, parent);
        active = await this.options.ledger.transaction(tx => {
          requireWritableRoom(tx, room.roomId, room.configSnapshot.workingDirectory!);
          const current = tx.get('agents', member.agentId);
          const owner = tx.get('agents', parent.agentId);
          if (current?.status !== 'creating' || owner?.status !== 'active') invalid('成员预留档案已失效');
          return tx.put('agents', { ...current, status: 'active' });
        });
      } catch (error) {
        let failure = error;
        if (parent) {
          try {
            await this.options.discardCreation?.(member);
          } catch (cleanup) {
            failure = new AggregateError([error, cleanup], '原生成员创建及清理失败');
          }
        }
        result.push(await this.options.ledger.transaction(tx => {
          const current = tx.get('agents', member.agentId);
          return current?.status !== 'creating' ? current ?? member : tx.put('agents', { ...current, status: 'orphaned', inRoster: false });
        }));
        this.options.reportMemberError?.(member, failure);
        continue;
      }
      ready.set(member.agentId, active);
      result.push(active);
      try {
        await this.options.onMemberCreated?.(active);
      } catch (error) {
        this.options.reportMemberError?.(active, error);
      }
    }
    return result;
  }
}
