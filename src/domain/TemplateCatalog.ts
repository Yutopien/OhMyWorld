import { nativeMessagingTools } from '../contracts/native-tools';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { parse } from 'yaml';
import { z } from 'zod';
import { budget, modelReference, tools } from '../types/configuration';
import { pipelineDefinition } from '../types/pipelines';
import type { PipelineDefinition } from '../types/pipelines';
import { jsonObject, listOf, nonblank, oneOf, positiveInteger, shape } from '../types/schema';
import type { Infer, JsonObject, JsonValue } from '../types/schema';
import type { MemberActor } from './MemberManager';

const capabilities = { model: modelReference, tools, skills: listOf(nonblank), budget };
const roleFields = shape({ role: nonblank, rolePrompt: nonblank }, capabilities);
const organizationMember = shape({ localId: nonblank, name: nonblank }, {
  parentLocalId: nonblank, roleTemplateId: nonblank, role: nonblank, rolePrompt: nonblank, ...capabilities,
});
const unboundPipeline = (value: unknown): value is Pick<PipelineDefinition, 'nodes' | 'edges'> =>
  shape({ nodes: Array.isArray, edges: Array.isArray })(value) &&
  pipelineDefinition({ ...value, agentBindings: {} });
const roleTemplate = shape({ kind: (value): value is 'role' => value === 'role', role: roleFields });
const pluginTemplate = shape({
  kind: (value): value is 'plugin' => value === 'plugin', presetId: nonblank,
}, { tools, skills: listOf(nonblank) });
const organizationTemplate = shape({
  kind: (value): value is 'organization' => value === 'organization', members: listOf(organizationMember),
});
const pipelineTemplate = shape({
  kind: (value): value is 'pipeline' => value === 'pipeline', definition: unboundPipeline,
});
const templateMetadata = { templateId: nonblank, name: nonblank };
const templateHeader = shape({ ...templateMetadata, version: positiveInteger });

export type RoleTemplateConfig = Infer<typeof roleFields>;
export type OrganizationTemplateMember = Infer<typeof organizationMember>;
export type TemplateKind = 'role' | 'organization' | 'pipeline' | 'plugin';
export type TemplateDraft = { templateId: string; name: string } & (
  Infer<typeof roleTemplate> | Infer<typeof organizationTemplate> | Infer<typeof pipelineTemplate> | Infer<typeof pluginTemplate>
);
export type WorkspaceTemplate = TemplateDraft & { version: number };
export type TemplateOfKind<Kind extends TemplateKind> = Extract<WorkspaceTemplate, { kind: Kind }>;
export type TemplateCatalogEntry<Kind extends TemplateKind = TemplateKind> = TemplateOfKind<Kind> & {
  source: 'builtin' | 'workspace';
};
export type TemplateExpectedVersion = number | 'missing';

/** Scope every operation by workspace. Check the expected version atomically with the write or removal. */
export interface WorkspaceTemplateStore {
  list(workspace: string): readonly unknown[] | Promise<readonly unknown[]>;
  /** Compare the complete workspace snapshot and apply every write atomically. */
  putBatch?(workspace: string, expected: readonly WorkspaceTemplate[], writes: readonly WorkspaceTemplate[]): void | Promise<void>;
  put(workspace: string, template: WorkspaceTemplate, expectedVersion: TemplateExpectedVersion): void | Promise<void>;
  remove(workspace: string, kind: TemplateKind, templateId: string, expectedVersion: number): void | Promise<void>;
}

/** The application supplies the topology validator without a domain → topology dependency. */
export type ValidatePipeline = (definition: PipelineDefinition & { pipelineId: string }) => readonly string[];
export type ValidateOutputSchema = (schema: JsonObject) => void;

export interface TemplateCatalogOptions {
  store: WorkspaceTemplateStore;
  validatePipeline: ValidatePipeline;
  validateOutputSchema?: ValidateOutputSchema;
  resourceDirectory?: URL;
  listPresetIds?: () => Promise<readonly string[]>;
}

export class TemplateCatalogError extends Error {
  constructor(readonly code: 'template/forbidden' | 'template/invalid' | 'template/read-only' | 'template/unknown' |
    'template/version-conflict' | 'template/confirmation-required', message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'TemplateCatalogError';
  }
}

const builtinResources: Readonly<Record<TemplateKind, ReadonlyMap<string, string>>> = {
  role: new Map(['architect', 'developer', 'tester', 'reviewer', 'researcher', 'product-manager']
    .map(id => [id, `roles/${id}.yaml`])),
  organization: new Map([['supervisor-specialists', 'organizations/supervisor-specialists.yaml']]),
  pipeline: new Map([['delivery', 'pipelines/delivery.yaml']]),
  plugin: new Map(),
};
const reportingResources = new Map([
  ['milestone', 'reporting-prompts/milestone.md'],
  ['fully-automatic', 'reporting-prompts/fully-automatic.md'],
  ['live-stream', 'reporting-prompts/live-stream.md'],
] as const);
export type ReportingStyle = typeof reportingResources extends ReadonlyMap<infer Style, string> ? Style : never;

function invalid(message: string, cause?: unknown): never {
  throw new TemplateCatalogError('template/invalid', message, { cause });
}

function checkScope(workspace: string): void {
  if (!nonblank(workspace)) invalid('须提供工作区标识');
}

export function requireTemplateUser(actor: MemberActor): void {
  if (actor?.kind !== 'user' || !nonblank(actor.id)) {
    throw new TemplateCatalogError('template/forbidden', '模板和房间配置须由用户操作');
  }
}

/** DSH storage adapters can reuse this guard for their record schema. */
export function isWorkspaceTemplate(value: unknown): value is WorkspaceTemplate {
  if (!jsonObject(value)) return false;
  const { templateId, name, version, ...body } = value;
  return templateHeader({ templateId, name, version }) &&
    (roleTemplate(body) || organizationTemplate(body) || pipelineTemplate(body) || pluginTemplate(body));
}

export function orderOrganization<T extends { localId: string; name: string; parentLocalId?: string }>(members: readonly T[]): T[] {
  const byId = new Map(members.map(member => [member.localId, member]));
  if (byId.size !== members.length || new Set(members.map(member => member.name.trim())).size !== members.length) {
    invalid('组织成员标识或名称重复');
  }
  const roots = members.filter(member => member.parentLocalId === undefined);
  const [root] = roots;
  if (!root || roots.length !== 1) invalid('组织模板必须有唯一主控');
  const children = new Map<string, T[]>();
  for (const member of members) {
    if (member.parentLocalId === undefined) continue;
    if (!byId.has(member.parentLocalId)) invalid('组织成员引用了不存在的父级');
    const siblings = children.get(member.parentLocalId) ?? [];
    siblings.push(member);
    children.set(member.parentLocalId, siblings);
  }
  const ordered = [root];
  for (const member of ordered) ordered.push(...children.get(member.localId) ?? []);
  if (ordered.length !== members.length) invalid('组织成员的父级关系存在循环');
  return ordered;
}

export function validateTemplateTools(config: RoleTemplateConfig['tools'], root: boolean): void {
  if (config?.allow?.some(tool => nativeMessagingTools.has(tool) || (!root && tool === 'ask_user_question'))) {
    invalid('模板工具白名单包含房间禁止的原生工具');
  }
}

const credentialKeys = new Set([
  'apikey', 'baseurl', 'accesstoken', 'authorization', 'authtoken', 'bearertoken', 'clientsecret', 'credentials',
  'password', 'privatekey', 'refreshtoken', 'secretkey',
]);
function hasCredentialFields(value: JsonValue): boolean {
  if (value === null || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some(hasCredentialFields);
  return Object.entries(value).some(([key, item]) => key === '__proto__' ||
    credentialKeys.has(key.toLowerCase().replace(/[^a-z]/g, '')) || hasCredentialFields(item));
}

export function validatePipelineConfiguration(
  definition: PipelineDefinition & { pipelineId: string }, options: Pick<TemplateCatalogOptions, 'validatePipeline' | 'validateOutputSchema'>,
): readonly string[] {
  const { pipelineId, ...body } = definition;
  if (!nonblank(pipelineId) || !pipelineDefinition(body)) invalid('工序必须包含角色、输入输出契约和完成判定');
  for (const node of body.nodes) {
    validateTemplateTools(node.tools, false);
    if ([node.inputContract, node.outputContract, node.outputSchema ?? {}].some(hasCredentialFields)) {
      invalid('流水线契约不可包含凭据字段');
    }
    if (node.outputSchema !== undefined) {
      try {
        if (options.validateOutputSchema) options.validateOutputSchema(node.outputSchema);
        else z.fromJSONSchema(node.outputSchema, { registry: z.registry() });
      } catch (cause) {
        invalid(`工序 ${node.nodeId} 的 outputSchema 无效`, cause);
      }
    }
    if (!Object.hasOwn(body.agentBindings, node.nodeId)) invalid(`工序 ${node.nodeId} 缺少绑定`);
  }
  const nodeIds = new Set(body.nodes.map(node => node.nodeId));
  if (Object.keys(body.agentBindings).some(nodeId => !nodeIds.has(nodeId))) invalid('工序绑定含有未知工序');
  // 模板保存、跨工作区导入和实际建房共用拓扑校验，角色占位绑定允许重复。
  return options.validatePipeline(definition);
}

async function readResource(path: string, directory?: URL): Promise<string> {
  if (directory) return readFile(new URL(path, directory), 'utf8');
  // The source module is under src/domain and the distributed Host entry is under dist.
  const distributed = new URL(`../templates/${path}`, import.meta.url);
  try {
    return await readFile(distributed, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return readFile(new URL(`../../templates/${path}`, import.meta.url), 'utf8');
  }
}

const selectionGuard = shape({ kind: oneOf(['role', 'organization', 'pipeline', 'plugin']), templateId: nonblank });
type Selection = Infer<typeof selectionGuard>;
const bundleGuard = shape({
  format: oneOf(['multiagent-room.templates']), version: (value): value is 1 => value === 1,
  templates: listOf(isWorkspaceTemplate),
});
type TemplateBundle = Infer<typeof bundleGuard>;
type ImportItem = Selection & { name: string; currentVersion: number | null; status: 'new' | 'identical' | 'conflict' };

function checkBundleSize(bundle: TemplateBundle): void {
  if (Buffer.byteLength(JSON.stringify(bundle)) > 1024 * 1024) invalid('模板文件不能超过 1 MiB');
}

function templateKey({ kind, templateId }: Selection): string {
  return JSON.stringify([kind, templateId]);
}

function indexTemplates(records: WorkspaceTemplate[]): Map<string, WorkspaceTemplate> {
  const indexed = new Map(records.map(record => [templateKey(record), record]));
  if (indexed.size !== records.length) invalid('同类模板标识重复');
  return indexed;
}

function roleReferences(record: WorkspaceTemplate): string[] {
  return record.kind === 'organization' ? record.members.flatMap(member => member.roleTemplateId ?? [])
    : record.kind === 'pipeline' ? record.definition.nodes.map(node => node.role) : [];
}

// Ignore object key order while preserving ordered arrays such as pipeline nodes.
function stableJson(value: unknown): string {
  return JSON.stringify(value, (_, item: unknown) => item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : item);
}

export class TemplateCatalog {
  private readonly builtinReads = new Map<string, Promise<WorkspaceTemplate>>();

  constructor(private readonly options: TemplateCatalogOptions) {}

  async list(workspace: string, kind?: TemplateKind): Promise<TemplateCatalogEntry[]> {
    checkScope(workspace);
    const kinds = kind === undefined ? Object.keys(builtinResources) as TemplateKind[] : [kind];
    const builtin = await Promise.all(kinds.flatMap(type => [...builtinResources[type]]
      .map(([id, path]) => this.builtin(type, id, path))));
    return [
      ...builtin.map(record => this.entry(record, 'builtin')),
      ...(await this.workspaceRecords(workspace)).filter(record => kind === undefined || kind === record.kind)
        .map(record => this.entry(record, 'workspace')),
    ];
  }

  async get<Kind extends TemplateKind>(workspace: string, kind: Kind, templateId: string): Promise<TemplateCatalogEntry<Kind> | undefined> {
    checkScope(workspace);
    const path = builtinResources[kind].get(templateId);
    const record = path === undefined
      ? (await this.workspaceRecords(workspace)).find(item => item.kind === kind && item.templateId === templateId)
      : await this.builtin(kind, templateId, path);
    return record ? this.entry(record as TemplateOfKind<Kind>, path === undefined ? 'workspace' : 'builtin') : undefined;
  }

  async exportTemplates(workspace: string, selection?: Selection): Promise<TemplateBundle> {
    checkScope(workspace);
    if (selection !== undefined) {
      if (!selectionGuard(selection)) invalid('导出模板标识无效');
      this.checkWritable(selection.kind, selection.templateId);
      selection = { ...selection };
    }
    const records = await this.workspaceRecords(workspace);
    const indexed = indexTemplates(records);
    const selected = selection ? [indexed.get(templateKey(selection))] : records;
    const templates = new Set<WorkspaceTemplate>();
    for (const record of selected) {
      if (!record) throw new TemplateCatalogError('template/unknown', '工作区模板不存在');
      for (const templateId of roleReferences(record)) {
        if (builtinResources.role.has(templateId)) continue;
        const role = indexed.get(templateKey({ kind: 'role', templateId }));
        if (!role) invalid(`角色模板 ${templateId} 不可用`);
        templates.add(role);
      }
      templates.add(record);
    }
    const bundle: TemplateBundle = { format: 'multiagent-room.templates', version: 1, templates: [...templates] };
    checkBundleSize(bundle);
    return structuredClone(bundle);
  }

  async previewTemplateImport(workspace: string, bundle: unknown): Promise<{ fingerprint: string; items: ImportItem[] }> {
    const { fingerprint, items } = await this.importPlan(workspace, bundle);
    return { fingerprint, items };
  }

  async importTemplates(
    workspace: string, actor: MemberActor, bundle: unknown, fingerprint: string, confirmed: boolean, replace: readonly Selection[],
  ): Promise<{ written: number; skipped: number }> {
    requireTemplateUser(actor);
    if (confirmed !== true) throw new TemplateCatalogError('template/confirmation-required', '请先确认导入模板');
    if (!listOf(selectionGuard)(replace)) invalid('待覆盖模板标识无效');
    const replacements = new Set(replace.map(templateKey));
    if (replacements.size !== replace.length) invalid('待覆盖模板重复');
    const plan = await this.importPlan(workspace, bundle);
    if (fingerprint !== plan.fingerprint) throw new TemplateCatalogError('template/version-conflict', '导入内容已改变，请重新预览');
    const writes: WorkspaceTemplate[] = [];
    for (const item of plan.items) {
      if (item.status === 'identical' || (item.status === 'conflict' && !replacements.delete(templateKey(item)))) continue;
      const version = (item.currentVersion ?? 0) + 1;
      if (!positiveInteger(version)) invalid('模板版本超出范围');
      writes.push({ ...plan.incoming.get(templateKey(item))!, version });
    }
    if (replacements.size) invalid('只能选择覆盖冲突模板');
    if (writes.length) {
      // 冲突选择可能保留目标角色，按最终角色定义检查继承给非根成员的权限。
      const roles = new Map<string, RoleTemplateConfig>();
      for (const row of [...plan.expected, ...writes]) if (row.kind === 'role') roles.set(row.templateId, row.role);
      for (const row of writes) {
        if (row.kind === 'organization') {
          for (const member of row.members) {
            if (member.parentLocalId && member.roleTemplateId && !member.tools) {
              validateTemplateTools(roles.get(member.roleTemplateId)?.tools, false);
            }
          }
        } else if (row.kind === 'pipeline') {
          for (const node of row.definition.nodes) if (!node.tools) validateTemplateTools(roles.get(node.role)?.tools, false);
        }
      }
      if (!this.options.store.putBatch) invalid('当前模板存储不支持原子导入');
      await this.options.store.putBatch(workspace, plan.expected, writes);
    }
    return { written: writes.length, skipped: plan.items.length - writes.length };
  }

  private async importPlan(workspace: string, input: unknown) {
    checkScope(workspace);
    let bundle: TemplateBundle;
    try {
      if (!bundleGuard(input) || !input.templates.length) invalid('模板包格式或版本无效，或未包含模板');
      checkBundleSize(input);
      bundle = structuredClone(input);
      for (const record of bundle.templates) {
        if (record.templateId.length > 512) invalid('模板标识超过 512 个字符');
        this.checkWritable(record.kind, record.templateId);
        this.validate(record);
      }
    } catch (cause) {
      if (cause instanceof TemplateCatalogError) throw cause;
      invalid('模板包配置无效', cause);
    }
    const incoming = indexTemplates(bundle.templates);
    const expected = structuredClone(await this.workspaceRecords(workspace));
    const current = indexTemplates(expected);
    const presets = bundle.templates.some(record => record.kind === 'plugin')
      ? new Set(await this.options.listPresetIds?.()) : undefined;
    const items = bundle.templates.map((record): ImportItem => {
      if (record.kind === 'plugin' && !presets?.has(record.presetId)) invalid(`目标预设 ${record.presetId} 不可用`);
      for (const templateId of roleReferences(record)) {
        const key = templateKey({ kind: 'role', templateId });
        if (!builtinResources.role.has(templateId) && !incoming.has(key) && !current.has(key)) invalid(`角色模板 ${templateId} 不可用`);
      }
      const { kind, templateId, name } = record;
      const prior = current.get(templateKey(record));
      return { kind, templateId, name, currentVersion: prior?.version ?? null, status: !prior ? 'new'
        : stableJson({ ...record, version: prior.version }) === stableJson(prior) ? 'identical' : 'conflict' };
    });
    const snapshot = Object.fromEntries(current);
    const fingerprint = createHash('sha256').update(stableJson({ workspace, bundle, snapshot })).digest('hex');
    return { fingerprint, items, incoming, expected };
  }

  async save(
    workspace: string, actor: MemberActor, input: unknown, expectedVersion: TemplateExpectedVersion = 'missing',
  ): Promise<TemplateCatalogEntry> {
    requireTemplateUser(actor);
    checkScope(workspace);
    if (expectedVersion !== 'missing' && !positiveInteger(expectedVersion)) invalid('模板版本无效');
    if (!jsonObject(input) || Object.hasOwn(input, 'version')) invalid('模板配置须是由目录生成版本的 JSON 对象');
    const written = { ...input, version: expectedVersion === 'missing' ? 1 : expectedVersion + 1 };
    if (!isWorkspaceTemplate(written)) invalid('模板字段不符合允许的配置');
    const template = structuredClone(written);
    this.checkWritable(template.kind, template.templateId);
    this.validate(template);
    await this.checkReferences(workspace, template);
    const previous = await this.get(workspace, template.kind, template.templateId);
    if ((previous?.version ?? 'missing') !== expectedVersion) {
      throw new TemplateCatalogError('template/version-conflict', '工作区模板版本已改变');
    }
    await this.options.store.put(workspace, structuredClone(template), expectedVersion);
    return this.entry(template, 'workspace');
  }

  async confirmDraft(
    workspace: string, actor: MemberActor, input: unknown, confirmed: boolean,
    expectedVersion: TemplateExpectedVersion = 'missing',
  ): Promise<TemplateCatalogEntry> {
    requireTemplateUser(actor);
    if (confirmed !== true) throw new TemplateCatalogError('template/confirmation-required', '请先确认保存模板草案');
    return this.save(workspace, actor, input, expectedVersion);
  }

  async remove(workspace: string, actor: MemberActor, kind: TemplateKind, templateId: string, expectedVersion: number): Promise<void> {
    requireTemplateUser(actor);
    checkScope(workspace);
    this.checkWritable(kind, templateId);
    const previous = await this.get(workspace, kind, templateId);
    if (previous === undefined) throw new TemplateCatalogError('template/unknown', '工作区模板不存在');
    if (previous.version !== expectedVersion) throw new TemplateCatalogError('template/version-conflict', '工作区模板版本已改变');
    await this.options.store.remove(workspace, kind, templateId, expectedVersion);
  }

  async reportingPrompt(style: ReportingStyle = 'milestone'): Promise<string> {
    const path = reportingResources.get(style);
    if (path === undefined) invalid('未知的主管汇报样板');
    return (await readResource(path, this.options.resourceDirectory)).trim();
  }

  private entry<T extends WorkspaceTemplate>(template: T, source: TemplateCatalogEntry['source']): T & { source: typeof source } {
    return { ...structuredClone(template), source };
  }

  private checkWritable(kind: TemplateKind, templateId: string): void {
    if (builtinResources[kind].has(templateId)) throw new TemplateCatalogError('template/read-only', '内置模板为只读资源');
  }

  private async workspaceRecords(workspace: string): Promise<WorkspaceTemplate[]> {
    return (await this.options.store.list(workspace)).map(record => {
      if (!isWorkspaceTemplate(record)) invalid('工作区模板存储记录无效');
      if (builtinResources[record.kind].has(record.templateId)) invalid('工作区模板使用了内置标识');
      this.validate(record);
      return record;
    });
  }

  private builtin(kind: TemplateKind, templateId: string, path: string): Promise<WorkspaceTemplate> {
    const cached = this.builtinReads.get(path);
    if (cached) return cached;
    const reading = readResource(path, this.options.resourceDirectory).then(text => {
      const record: unknown = parse(text, { maxAliasCount: 0 });
      if (!isWorkspaceTemplate(record) || record.kind !== kind || record.templateId !== templateId) invalid('内置模板资源无效');
      this.validate(record);
      return record;
    });
    this.builtinReads.set(path, reading);
    return reading;
  }

  private validate(record: WorkspaceTemplate): void {
    switch (record.kind) {
      case 'plugin':
        validateTemplateTools(record.tools, false);
        break;
      case 'role':
        validateTemplateTools(record.role.tools, true);
        break;
      case 'organization':
        for (const member of orderOrganization(record.members)) {
          if (!member.roleTemplateId && !member.role) invalid('成员须引用角色模板或提供角色');
          validateTemplateTools(member.tools, member.parentLocalId === undefined);
        }
        break;
      case 'pipeline':
        validatePipelineConfiguration({
          ...record.definition, pipelineId: record.templateId,
          agentBindings: Object.fromEntries(record.definition.nodes.map(node => [node.nodeId, node.role])),
        }, this.options);
        break;
    }
  }

  private async checkReferences(workspace: string, record: WorkspaceTemplate): Promise<void> {
    for (const id of new Set(roleReferences(record))) {
      if (!(await this.get(workspace, 'role', id))) invalid(`角色模板 ${id} 不可用`);
    }
  }
}
