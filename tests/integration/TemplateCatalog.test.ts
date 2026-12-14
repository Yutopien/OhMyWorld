import { execFileSync } from 'node:child_process';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain';
import { JsonStorageBackend } from '@deepseek-ai/dsh-storage-json';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RoomSetup } from '../../src/domain/RoomSetup';
import { promptHistory, revisePrompt } from '../../src/domain/prompt-history';
import type { CreateRoomInput, RoomSetupOptions } from '../../src/domain/RoomSetup';
import { TemplateCatalog, TemplateCatalogError } from '../../src/domain/TemplateCatalog';
import type { TemplateDraft, WorkspaceTemplate, WorkspaceTemplateStore } from '../../src/domain/TemplateCatalog';
import { RunLedger } from '../../src/storage';
import { validatePipeline } from '../../src/topology';

const workspace = '/workspace/one';
const otherWorkspace = '/workspace/two';
const user = { kind: 'user', id: 'operator' } as const;
const agent = { kind: 'agent', id: 'root' } as const;
const model = { provider: 'local-models', model: 'code-model', reasoningEffort: 'medium', maxTokens: 4096 };
const modelRole = {
  kind: 'role', templateId: 'builder', name: '构建', role: { role: 'builder', rolePrompt: '构建初版', model },
} satisfies TemplateDraft;
const demoPipeline = {
  kind: 'pipeline', templateId: 'build', name: '构建流水线', definition: {
    nodes: [{
      nodeId: 'step-a', role: modelRole.templateId, inputContract: { source: 'parameters' },
      outputContract: { objective: '交付文件' }, completionCriteria: '文件已列入 manifest',
      outputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    }],
    edges: [],
  },
} satisfies TemplateDraft;

function templates() {
  const records = new Map<string, WorkspaceTemplate>();
  const key = (scope: string, kind: string, id: string) => JSON.stringify([scope, kind, id]);
  const store = {
    list: vi.fn<WorkspaceTemplateStore['list']>(scope => [...records].filter(([id]) => JSON.parse(id)[0] === scope)
      .map(([, template]) => structuredClone(template))),
    put: vi.fn<WorkspaceTemplateStore['put']>((scope, template, expected) => {
      const id = key(scope, template.kind, template.templateId);
      if ((records.get(id)?.version ?? 'missing') !== expected) {
        throw new TemplateCatalogError('template/version-conflict', '模板版本已改变');
      }
      records.set(id, structuredClone(template));
    }),
    putBatch: vi.fn<NonNullable<WorkspaceTemplateStore['putBatch']>>((scope, expected, writes) => {
      const current = [...records].filter(([id]) => JSON.parse(id)[0] === scope).map(([, record]) => record);
      expect(expected).toEqual(current);
      for (const record of writes) records.set(key(scope, record.kind, record.templateId), structuredClone(record));
    }),
    remove: vi.fn<WorkspaceTemplateStore['remove']>((scope, kind, templateId, expected) => {
      const id = key(scope, kind, templateId);
      if (records.get(id)?.version !== expected) throw new TemplateCatalogError('template/version-conflict', '模板版本已改变');
      records.delete(id);
    }),
  } satisfies WorkspaceTemplateStore;
  return { store, catalog: new TemplateCatalog({ store, validatePipeline }) };
}

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0)) await close(); });

async function setup(overrides: Partial<RoomSetupOptions> = {}) {
  const path = await mkdtemp(join(tmpdir(), 'room-setup-'));
  const backend = new JsonStorageBackend(path);
  const context = { emit: vi.fn(), logger: { warn: vi.fn() }, storage: { backend: { get: () => backend } } };
  const domain = new DomainFacility(context as unknown as ConstructorParameters<typeof DomainFacility>[0], { backend: 'json' });
  const ledger = await RunLedger.open(domain);
  cleanup.push(async () => { await ledger.close(); await backend.close(); await rm(path, { recursive: true, force: true }); });
  const { catalog, store } = templates();
  let sequence = 0;
  const rooms = new RoomSetup({
    ledger, catalog, validatePipeline, validateModel: vi.fn(), createRuntime: vi.fn(async () => {}),
    newId: kind => `${kind}-${++sequence}`, now: () => 1000, ...overrides,
  });
  return { ledger, catalog, store, rooms };
}

function createInput(rootSessionId: string, overrides: Partial<CreateRoomInput> = {}): CreateRoomInput {
  return { rootSessionId, workspace, title: '同名房间', mode: 'supervisor', model, budget: { limit: 1000, policy: 'alert' }, ...overrides };
}

describe('TemplateCatalog', () => {
  const plugin = { kind: 'plugin', templateId: 'builder', name: '文档插件', presetId: 'writer',
    tools: { allow: ['read'], deny: ['bash'] }, skills: ['docx'] } satisfies TemplateDraft;

  it('单项导出包含去重的用户角色依赖，全量导出按工作区隔离且不携带内置资源', async () => {
    const { catalog } = templates();
    const team = { kind: 'organization', templateId: 'team', name: '团队', members: [
      { localId: 'a', name: '主管', roleTemplateId: 'builder' },
      { localId: 'b', name: '成员', parentLocalId: 'a', roleTemplateId: 'builder' },
      { localId: 'c', name: '测试', parentLocalId: 'a', roleTemplateId: 'tester' },
    ] } satisfies TemplateDraft;
    for (const draft of [modelRole, demoPipeline, team, plugin]) await catalog.save(workspace, user, draft);
    await catalog.save(otherWorkspace, user, { ...modelRole, name: '私有' });
    for (const draft of [team, demoPipeline]) {
      const { kind, templateId } = draft;
      expect(await catalog.exportTemplates(workspace, { kind, templateId })).toEqual({
        format: 'multiagent-room.templates', version: 1, templates: [{ ...modelRole, version: 1 }, { ...draft, version: 1 }],
      });
    }
    expect((await catalog.exportTemplates(workspace)).templates).toEqual([modelRole, demoPipeline, team, plugin].map(t => ({ ...t, version: 1 })));
    await expect(catalog.exportTemplates(workspace, { kind: 'role', templateId: 'tester' })).rejects.toMatchObject({ code: 'template/read-only' });
    await catalog.remove(workspace, user, 'role', 'builder', 1);
    await expect(catalog.exportTemplates(workspace)).rejects.toThrow(/角色模板/u);
  });

  it('预览与批量写入按类型和标识匹配，忽略来源版本并仅覆盖指定冲突', async () => {
    const { store } = templates();
    const catalog = new TemplateCatalog({ store, validatePipeline, listPresetIds: async () => ['writer'] });
    for (const draft of [modelRole, demoPipeline, plugin]) await catalog.save(workspace, user, draft);
    await catalog.save(workspace, user, modelRole, 1);
    await catalog.save(otherWorkspace, user, { ...modelRole, name: '保留' });
    await catalog.save(otherWorkspace, user, { ...plugin, name: '待覆盖' });
    await catalog.save(otherWorkspace, user, { ...modelRole, templateId: 'unrelated' });
    const bundle = await catalog.exportTemplates(workspace);
    const preview = await catalog.previewTemplateImport(otherWorkspace, bundle);
    expect(preview.items.map(item => [item.kind, item.status, item.currentVersion])).toEqual([
      ['role', 'conflict', 1], ['pipeline', 'new', null], ['plugin', 'conflict', 1],
    ]);
    expect(store.putBatch).not.toHaveBeenCalled();
    const result = await catalog.importTemplates(otherWorkspace, user, bundle, preview.fingerprint, true, [{ kind: 'plugin', templateId: 'builder' }]);
    expect(result).toEqual({ written: 2, skipped: 1 });
    expect(store.putBatch).toHaveBeenCalledTimes(1);
    expect(await catalog.get(otherWorkspace, 'role', 'builder')).toMatchObject({ name: '保留', version: 1 });
    expect(await catalog.get(otherWorkspace, 'plugin', 'builder')).toMatchObject({ ...plugin, version: 2 });
    const repeat = await catalog.previewTemplateImport(otherWorkspace, bundle);
    expect(repeat.items.map(item => item.status)).toEqual(['conflict', 'identical', 'identical']);
    expect(await catalog.importTemplates(otherWorkspace, user, bundle, repeat.fingerprint, true, [])).toEqual({ written: 0, skipped: 3 });
    expect(store.putBatch).toHaveBeenCalledTimes(1);
  });

  it('确认绑定完整目标、工作区和包内容，拒绝越权、错误裁决、失效预览和非原子写入', async () => {
    const { catalog, store } = templates();
    const bundle = { format: 'multiagent-room.templates', version: 1, templates: [{ ...modelRole, version: 99 }] };
    const { fingerprint } = await catalog.previewTemplateImport(workspace, bundle);
    await expect(catalog.importTemplates(workspace, agent, bundle, fingerprint, true, [])).rejects.toMatchObject({ code: 'template/forbidden' });
    await expect(catalog.importTemplates(workspace, user, bundle, fingerprint, false, [])).rejects.toMatchObject({ code: 'template/confirmation-required' });
    await expect(catalog.importTemplates(workspace, user, bundle, fingerprint, true, [{ kind: 'role', templateId: 'builder' }]))
      .rejects.toMatchObject({ code: 'template/invalid' });
    const stale = { code: 'template/version-conflict' };
    await expect(catalog.importTemplates(otherWorkspace, user, bundle, fingerprint, true, [])).rejects.toMatchObject(stale);
    const changed = { ...bundle, templates: [{ ...modelRole, version: 100 }] };
    await expect(catalog.importTemplates(workspace, user, changed, fingerprint, true, [])).rejects.toMatchObject(stale);
    await catalog.save(workspace, user, { ...modelRole, templateId: 'other' });
    await expect(catalog.importTemplates(workspace, user, bundle, fingerprint, true, [])).rejects.toMatchObject(stale);
    const fresh = await catalog.previewTemplateImport(workspace, bundle);
    const { list, put, remove } = store;
    const legacy = new TemplateCatalog({ store: { list, put, remove }, validatePipeline });
    await expect(legacy.importTemplates(workspace, user, bundle, fresh.fingerprint, true, [])).rejects.toThrow(/原子/u);
    expect(store.putBatch).not.toHaveBeenCalled();
    await catalog.importTemplates(workspace, user, bundle, fresh.fingerprint, true, []);
    expect(await catalog.get(workspace, 'role', 'builder')).toMatchObject({ version: 1 });
  });

  it('保留目标角色时按实际继承的工具权限校验流水线，禁止将根工具交给节点', async () => {
    const { catalog, store } = templates();
    await catalog.save(workspace, user, { ...modelRole, role: { ...modelRole.role, tools: { allow: ['ask_user_question'] } } });
    const bundle = { format: 'multiagent-room.templates', version: 1, templates: [{ ...modelRole, version: 1 }, { ...demoPipeline, version: 1 }] };
    const { fingerprint } = await catalog.previewTemplateImport(workspace, bundle);
    await expect(catalog.importTemplates(workspace, user, bundle, fingerprint, true, [])).rejects.toMatchObject({ code: 'template/invalid' });
    expect(store.putBatch).not.toHaveBeenCalled();
    expect(await catalog.importTemplates(workspace, user, bundle, fingerprint, true, [{ kind: 'role', templateId: 'builder' }]))
      .toEqual({ written: 2, skipped: 0 });
  });

  it('严格验证包、目标预设、依赖、凭据和 UTF-8 字节上限，失败不写入', async () => {
    const { store } = templates();
    const listPresetIds = vi.fn(async () => ['writer']);
    const catalog = new TemplateCatalog({ store, validatePipeline, listPresetIds });
    const role = { ...modelRole, version: 1 };
    const bundle = { format: 'multiagent-room.templates', version: 1, templates: [role] };
    const oversized = { ...role, name: '字'.repeat(350000) };
    for (const input of [null, { ...bundle, source: 'workspace' }, { ...bundle, format: 'other' }, { ...bundle, version: 2 },
      ...[[], [role, role], [modelRole], [oversized], [{ ...demoPipeline, version: 1 }], [{ ...role, templateId: 'tester' }],
        [{ ...role, role: { ...role.role, apiKey: 'secret' } }], [role, { ...plugin, version: 1, tools: { allow: ['send_message'] } }],
      ].map(templates => ({ ...bundle, templates })),
    ]) await expect(catalog.previewTemplateImport(workspace, input)).rejects.toBeInstanceOf(TemplateCatalogError);
    const plugins = { ...bundle, templates: [{ ...plugin, version: 1 }] };
    const preview = await catalog.previewTemplateImport(workspace, plugins);
    listPresetIds.mockResolvedValue([]);
    await expect(catalog.importTemplates(workspace, user, plugins, preview.fingerprint, true, [])).rejects.toThrow(/预设/u);
    await catalog.save(workspace, user, { ...modelRole, name: oversized.name });
    await expect(catalog.exportTemplates(workspace)).rejects.toThrow(/1 MiB/u);
    expect(store.putBatch).not.toHaveBeenCalled();
  });

  it('插件模板没有内置项，与同名角色和其他工作区独立，沿用版本控制', async () => {
    const { catalog } = templates();
    expect(await catalog.list(workspace, 'plugin')).toEqual([]);
    await catalog.save(workspace, user, modelRole);
    await catalog.save(workspace, user, plugin);
    expect(await catalog.list(workspace, 'plugin')).toEqual([{ ...plugin, source: 'workspace', version: 1 }]);
    expect(await catalog.get(otherWorkspace, 'plugin', plugin.templateId)).toBeUndefined();
    await catalog.save(workspace, user, { ...plugin, presetId: 'other' }, 1);
    await expect(catalog.remove(workspace, user, 'plugin', plugin.templateId, 1)).rejects.toMatchObject({ code: 'template/version-conflict' });
    await catalog.remove(workspace, user, 'plugin', plugin.templateId, 2);
    expect(await catalog.get(workspace, 'plugin', plugin.templateId)).toBeUndefined();
    expect(await catalog.get(workspace, 'role', plugin.templateId)).toMatchObject(modelRole);
  });

  it('拒绝模型写入、非法预设、额外字段、无效技能和子成员禁用工具', async () => {
    const { catalog, store } = templates();
    await expect(catalog.save(workspace, agent, plugin)).rejects.toMatchObject({ code: 'template/forbidden' });
    for (const invalid of [{ presetId: ' ' }, { presetId: 42 }, { skills: [''] }, { model }, { tools: { allow: ['ask_user_question'] } },
      { tools: { allow: ['send_message'] } }, { provider: 'other' }, { plugins: [] }]) {
      await expect(catalog.save(workspace, user, { ...plugin, ...invalid })).rejects.toMatchObject({ code: 'template/invalid' });
    }
    expect(store.put).not.toHaveBeenCalled();
  });

  it('组织导出无法保留预设时明确拒绝，避免静默丢失绑定', async () => {
    const { rooms, ledger, store } = await setup();
    const { root } = await rooms.create(createInput('bound-team'));
    await ledger.transaction(tx => tx.put('agents', { ...root, agentId: 'child', parentAgentId: root.agentId,
      sessionId: 'child', name: '绑定成员', pluginTemplateId: plugin.templateId, presetId: plugin.presetId }, 'missing'));
    await expect(rooms.saveOrganization('bound-team', workspace, user, { templateId: 'copy', name: '副本' }))
      .rejects.toThrow(/无法保留成员的插件模板/u);
    expect(store.put).not.toHaveBeenCalled();
  });

  it('从随包资源读取三类内置样板与汇报文本并拒绝改删', async () => {
    const { catalog, store } = templates();
    const builtin = await catalog.list(workspace);
    expect(builtin.map(entry => entry.kind)).toEqual([...Array(6).fill('role'), 'organization', 'pipeline']);
    expect(builtin.every(entry => entry.source === 'builtin')).toBe(true);
    const sample = (await catalog.get(workspace, 'role', 'developer'))!;
    sample.role.rolePrompt = '改动返回值';
    expect((await catalog.get(workspace, 'role', 'developer'))?.role.rolePrompt).not.toBe(sample.role.rolePrompt);
    await expect(catalog.save(workspace, user, { ...modelRole, templateId: 'developer' })).rejects.toMatchObject({ code: 'template/read-only' });
    await expect(catalog.remove(workspace, user, 'organization', 'supervisor-specialists', 1)).rejects.toMatchObject({ code: 'template/read-only' });
    expect(store.put).not.toHaveBeenCalled();
    expect(store.remove).not.toHaveBeenCalled();
    await expect(catalog.reportingPrompt()).resolves.toMatch(/里程碑.*软汇报/u);
    const styles = await Promise.all([catalog.reportingPrompt(), catalog.reportingPrompt('fully-automatic'), catalog.reportingPrompt('live-stream')]);
    expect(new Set(styles).size).toBe(3);
  });

  it('按工作区维护三个类型，检查变更版本，并在确认前拒绝主控草案', async () => {
    const { catalog, store } = templates();
    const org = {
      kind: 'organization', templateId: 'laboratory', name: '团队',
      members: [{ localId: 'lead', name: '主管', roleTemplateId: modelRole.templateId }],
    } satisfies TemplateDraft;
    await expect(catalog.save(workspace, agent, modelRole)).rejects.toMatchObject({ code: 'template/forbidden' });
    await expect(catalog.confirmDraft(workspace, user, demoPipeline, false)).rejects.toMatchObject({ code: 'template/confirmation-required' });
    expect(store.put).not.toHaveBeenCalled();
    await expect(catalog.save(workspace, user, modelRole)).resolves.toMatchObject({ version: 1 });
    await catalog.save(workspace, user, org);
    await catalog.confirmDraft(workspace, user, demoPipeline, true);
    expect((await catalog.list(workspace)).filter(entry => entry.source === 'workspace').map(entry => entry.kind))
      .toEqual(['role', 'organization', 'pipeline']);
    expect((await catalog.list(otherWorkspace)).every(entry => entry.source === 'builtin')).toBe(true);
    for (const [kind, id] of [['role', 'builder'], ['organization', 'laboratory'], ['pipeline', 'build']] as const) {
      await expect(catalog.get(otherWorkspace, kind, id)).resolves.toBeUndefined();
      await expect(catalog.remove(otherWorkspace, user, kind, id, 1)).rejects.toMatchObject({ code: 'template/unknown' });
    }
    await expect(catalog.save(workspace, user, { ...modelRole, name: '新版' }, 1)).resolves.toMatchObject({ version: 2 });
    await expect(catalog.remove(workspace, user, 'role', 'builder', 1)).rejects.toMatchObject({ code: 'template/version-conflict' });
    await catalog.remove(workspace, user, 'pipeline', 'build', 1);
    await expect(catalog.get(workspace, 'pipeline', 'build')).resolves.toBeUndefined();
  });

  it('拒绝嵌套凭据、额外字段、未知角色、断开分支、非法返工和错误契约', async () => {
    const { catalog, store } = templates();
    await catalog.save(workspace, user, modelRole);
    const node = demoPipeline.definition.nodes[0]!;
    const credential = 'sensitive-value';
    const invalidTemplates: unknown[] = [
      { ...modelRole, templateId: 'key', role: { ...modelRole.role, model: { ...model, apiKey: credential } } },
      { ...modelRole, templateId: 'unknown', source: 'builtin' },
      { ...modelRole, templateId: 'version', version: 9 },
      { kind: 'organization', templateId: 'bad-org', name: '组织', members: [
        { localId: 'root', name: '主管', role: 'supervisor', model: { ...model, baseURL: credential } },
      ] },
      { ...demoPipeline, definition: { ...demoPipeline.definition, nodes: [{ ...node, role: 'unknown' }] } },
      { ...demoPipeline, definition: { ...demoPipeline.definition, nodes: [{ ...node, reworkTo: 'step-a' }] } },
      { ...demoPipeline, definition: { ...demoPipeline.definition, nodes: [{ ...node, completionCriteria: '' }] } },
      { ...demoPipeline, definition: { ...demoPipeline.definition, nodes: [{ ...node, outputSchema: { type: 'oops' } }] } },
      { ...demoPipeline, definition: { ...demoPipeline.definition, nodes: [{ ...node, model: { ...model, baseURL: credential } }] } },
      { ...demoPipeline, definition: { ...demoPipeline.definition, nodes: [{ ...node, inputContract: { some: { api_key: credential } } }] } },
      { ...demoPipeline, definition: { nodes: [node, { ...node, nodeId: 'two' }, { ...node, nodeId: 'three' }],
        edges: [{ from: 'step-a', to: 'two' }] } },
    ];
    for (const invalid of invalidTemplates) await expect(catalog.save(workspace, user, invalid)).rejects.toThrow();
    expect(store.put).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(await catalog.list(workspace))).not.toContain(credential);
  });
});

describe('RoomSetup', () => {
  it('DAG 模板保存、跨工作区导入和建房保留多源汇合、分支和祖先返工，导入拒绝旁支返工', async () => {
    const { rooms, ledger, catalog } = await setup();
    const nodes = ['a', 'b', 'merge', 'c', 'd'].map(nodeId => ({ ...demoPipeline.definition.nodes[0]!, nodeId,
      ...(nodeId === 'd' ? { reworkTo: 'a' } : {}) }));
    const edges = [{ from: 'a', to: 'merge' }, { from: 'b', to: 'merge' }, { from: 'merge', to: 'c' }, { from: 'merge', to: 'd' }];
    const draft = { ...demoPipeline, definition: { nodes, edges } };
    await catalog.save(otherWorkspace, user, modelRole);
    await catalog.save(otherWorkspace, user, draft);
    const bundle = await catalog.exportTemplates(otherWorkspace);
    const bad = { ...bundle, templates: [{ ...modelRole, version: 1 }, { ...draft, version: 1, definition: { edges,
      nodes: nodes.map(node => node.nodeId === 'd' ? { ...node, reworkTo: 'c' } : node) } }] };
    await expect(catalog.previewTemplateImport(workspace, bad)).rejects.toThrow();
    const preview = await catalog.previewTemplateImport(workspace, bundle);
    await catalog.importTemplates(workspace, user, bundle, preview.fingerprint, true, []);
    const created = await rooms.create(createInput('dag-room', { mode: 'pipeline', selection: { pipelineTemplateId: 'build' } }));
    expect(created.room.configSnapshot.pipeline?.edges).toEqual(edges);
    expect(validatePipeline(ledger.get('pipelines', created.pipeline!.pipelineId)!)).toEqual(['a', 'b', 'merge', 'c', 'd']);
    expect(Object.keys(created.pipeline!.agentBindings)).toHaveLength(5);
  });

  it('建房前核验可写仓库，模板预建与重选始终使用同一工作树配置', async () => {
    const directory = await realpath(await mkdtemp(join(tmpdir(), 'room-workspace-')));
    cleanup.push(() => rm(directory, { recursive: true, force: true }));
    const configureRoot = vi.fn(async () => {});
    const createRuntime = vi.fn<NonNullable<RoomSetupOptions['createRuntime']>>(async () => {});
    const { rooms, ledger, catalog } = await setup({ configureRoot, createRuntime });
    const request = createInput('tree-room', { workspace: directory, config: { sandbox: 'workspace-write', gitWorktrees: true } });
    await expect(rooms.create(request)).rejects.toMatchObject({ code: 'worktree/not-repository' });
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: directory });
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-qm', 'init'], { cwd: directory });
    await expect(rooms.create({ ...request, config: { sandbox: 'read-only', gitWorktrees: true } }))
      .rejects.toMatchObject({ code: 'room/invalid-config' });
    expect(configureRoot).not.toHaveBeenCalled();
    expect(ledger.list('rooms')).toHaveLength(0);
    await catalog.save(directory, user, modelRole);
    await catalog.save(directory, user, demoPipeline);
    const result = await rooms.create({ ...request, mode: 'pipeline', selection: { pipelineTemplateId: 'build' } });
    expect(createRuntime).toHaveBeenCalledWith(expect.objectContaining({ status: 'creating' }),
      expect.objectContaining({ configSnapshot: expect.objectContaining({ workingDirectory: directory, gitWorktrees: true }) }), result.root);
    await expect(rooms.create({ ...request, config: { gitWorktrees: false } })).rejects.toMatchObject({ code: 'room/config-conflict' });
    await rooms.reselect('tree-room', directory, { pipelineTemplateId: 'build', agentBindings: { 'step-a': result.members[0]!.agentId } });
    expect(ledger.get('rooms', 'tree-room')?.configSnapshot.gitWorktrees).toBe(true);
  });

  it('辩论建房先校验配置，再创建两名独立的同模型常驻辩手并等待开场', async () => {
    const createRuntime = vi.fn(async () => {});
    const { rooms, ledger } = await setup({ createRuntime });
    const debate = { topic: ' 公共交通应免费 ', pro: ' 甲 ', con: '乙', maxRounds: 20 };
    const request = createInput('debate', { mode: 'debate', debate });
    for (const invalid of [createInput('debate', { mode: 'debate' }), { ...request, selection: {} },
      { ...request, debate: { ...debate, con: '甲' } }, { ...request, debate: { ...debate, maxRounds: 21 } },
      { ...request, config: { maxRounds: 3 } }, createInput('debate', { debate })]) {
      await expect(rooms.create(invalid)).rejects.toMatchObject({ code: 'room/invalid-config' });
    }
    expect(ledger.list('rooms')).toHaveLength(0);
    const result = await rooms.create(request);
    expect(createRuntime).toHaveBeenCalledTimes(2);
    expect(result.root).toMatchObject({ role: 'moderator', name: '主持人' });
    expect(result.members).toHaveLength(2);
    for (const [i, member] of result.members.entries()) {
      expect(member).toMatchObject({ ...model, sessionId: member.agentId, name: ['甲', '乙'][i], lifecycle: 'resident',
        tools: { allow: ['room_message'] },
        inRoster: true, status: 'active', parentAgentId: 'debate' });
    }
    expect(new Set([result.root, ...result.members].map(item => item.sessionId)).size).toBe(3);
    expect(result.room.configSnapshot.debate).toEqual({ topic: '公共交通应免费', maxRounds: 20,
      pro: result.members[0]!.agentId, con: result.members[1]!.agentId });
    expect(ledger.get('runs', result.initialRunId!)?.debate).toEqual({ phase: 'ready', version: 0, inputs: [], arguments: [] });
  });

  it('用不同根 Session 隔离同名房间和预算，拦截不可用模型与越权模板引用', async () => {
    const validateModel = vi.fn(candidate => { if (candidate.model === 'missing') throw new Error('模型不在目录中'); });
    const configureRoot = vi.fn<NonNullable<RoomSetupOptions['configureRoot']>>(async root => {
      if (root.agentId === 'invalid-prompt') throw new Error('根提示词无法装配');
    });
    const { rooms, ledger, catalog } = await setup({ validateModel, configureRoot });
    await catalog.save(otherWorkspace, user, {
      kind: 'organization', templateId: 'private', name: '另一个工作区的团队', members: [{ localId: 'root', name: '主管', role: 'supervisor' }],
    });
    const first = await rooms.create(createInput('session-1', { config: { executionMode: 'autonomous' }, deliveryPolicy: 'responsive' }));
    const second = await rooms.create(createInput('session-2', { budget: { limit: 700, policy: 'terminate' } }));
    expect(first).toMatchObject({ root: { agentId: 'session-1', sessionId: 'session-1', roomId: 'session-1', role: 'supervisor' },
      room: { roomId: 'session-1', title: '同名房间', mode: 'supervisor', deliveryPolicy: 'responsive', budget: { limit: 1000 },
        configSnapshot: { configVersion: 1, workingDirectory: workspace, model, executionMode: 'autonomous' } } });
    expect(second.room).toMatchObject({ roomId: 'session-2', title: first.room.title, budget: { limit: 700 } });
    expect(first.initialRunId).toBe('session-1:initial');
    expect(ledger.list('runs')).toEqual([
      expect.objectContaining({ runId: 'session-1:initial', roomId: 'session-1', mode: 'supervisor', status: 'running' }),
      expect.objectContaining({ runId: 'session-2:initial', roomId: 'session-2', mode: 'supervisor', status: 'running' }),
    ]);
    await expect(rooms.create(createInput('invalid-prompt'))).rejects.toThrow('根提示词无法装配');
    await expect(rooms.create(createInput('invalid-session', { model: { ...model, model: 'missing' } })))
      .rejects.toMatchObject({ code: 'room/model-unavailable', message: expect.stringContaining('DSH 设置') });
    await expect(rooms.create(createInput('wrong-workspace', { selection: { organizationTemplateId: 'private' } })))
      .rejects.toMatchObject({ code: 'room/unknown-template' });
    await expect(rooms.reselect('session-1', otherWorkspace, { organizationTemplateId: 'private' }))
      .rejects.toMatchObject({ code: 'room/unknown-room' });
    expect(ledger.list('rooms')).toHaveLength(2);
    expect(ledger.list('agents')).toHaveLength(2);
    expect(ledger.list('runs')).toHaveLength(2);
    expect(configureRoot.mock.calls.map(([root, room]) => [root.agentId, room.roomId])).toEqual([
      ['session-1', 'session-1'], ['session-2', 'session-2'], ['invalid-prompt', 'invalid-prompt'],
    ]);
  });

  it('建房继承内置角色技能，组织显式清单和空清单优先，并保留未安装名称', async () => {
    const { rooms, catalog, ledger } = await setup();
    await catalog.save(workspace, user, {
      kind: 'organization', templateId: 'skill-team', name: '技能团队', members: [
        { localId: 'root', name: '产品主管', roleTemplateId: 'product-manager' },
        { localId: 'architect', name: '架构师', parentLocalId: 'root', roleTemplateId: 'architect' },
        { localId: 'researcher', name: '研究员', parentLocalId: 'root', roleTemplateId: 'researcher', skills: ['future-skill'] },
        { localId: 'second', name: '架构顾问', parentLocalId: 'root', roleTemplateId: 'architect', skills: [] },
      ],
    });
    const created = await rooms.create(createInput('skills', { selection: { organizationTemplateId: 'skill-team' } }));
    expect(created.root.skills).toEqual(['office', 'office-docx', 'office-pptx']);
    expect(created.members.map(member => [member.name, member.skills])).toEqual([
      ['架构师', ['office', 'office-docx']], ['研究员', ['future-skill']], ['架构顾问', []],
    ]);
    expect(ledger.get('rooms', 'skills')?.configSnapshot.members?.find(member => member.localId === 'researcher')?.skills)
      .toEqual(['future-skill']);
    await expect(rooms.resolveRole(created.room, 'architect')).resolves.toMatchObject({ skills: ['office', 'office-docx'] });
    await expect(rooms.resolveRole(created.room, 'developer')).resolves.not.toHaveProperty('skills');
  });

  it('父级先创建，组织快照从实际名单独立导出且只保留配置字段', async () => {
    const createRuntime = vi.fn<NonNullable<RoomSetupOptions['createRuntime']>>(async () => {});
    const { rooms, ledger, catalog } = await setup({ createRuntime });
    await catalog.save(workspace, user, modelRole);
    await catalog.save(workspace, user, {
      kind: 'organization', templateId: 'my-team', name: '团队', members: [
        { localId: 'leaf', name: '测试', parentLocalId: 'child', roleTemplateId: 'tester' },
        { localId: 'child', name: '构建', parentLocalId: 'root', roleTemplateId: 'builder', skills: ['lint'], budget: { limit: 120, policy: 'alert' } },
        { localId: 'root', name: '主管', role: 'supervisor', rolePrompt: '甲公司的主管。' },
      ],
    });
    const organization = { organizationTemplateId: 'my-team' };
    const finite = await rooms.create(createInput('finite', { budget: { limit: 100, policy: 'alert' } }));
    await expect(rooms.create(createInput('insufficient', { budget: finite.room.budget, selection: organization })))
      .rejects.toMatchObject({ code: 'room/invalid-config' });
    await expect(rooms.reselect('finite', workspace, organization)).rejects.toMatchObject({ code: 'room/invalid-config' });
    const created = await rooms.create(createInput('team', { budget: { limit: 0, policy: 'alert' }, selection: organization }));
    await expect(rooms.reselect('team', workspace, organization)).resolves.toMatchObject({
      room: { budget: { limit: 0 }, configSnapshot: { members: expect.arrayContaining([
        expect.objectContaining({ localId: 'child', budget: { limit: 120, policy: 'alert' } }),
      ]) } },
    });
    const [child, leaf] = created.members;
    expect(createRuntime.mock.calls.map(([member, , parent]) => [member.name, parent.name, parent.status]))
      .toEqual([['构建', '主管', 'active'], ['测试', '构建', 'active']]);
    expect([child?.status, leaf?.status]).toEqual(['active', 'active']);
    expect(child).toMatchObject({ ...model, parentAgentId: 'team', skills: ['lint'], budget: { limit: 120 } });
    const saved = await rooms.saveOrganization('team', workspace, user, { templateId: 'saved-team', name: '房间组织' });
    expect(saved).toMatchObject({ kind: 'organization', source: 'workspace', members: [
      { name: '主管', role: 'supervisor', model }, { name: '构建', role: 'builder', model, skills: ['lint'] }, { name: '测试', role: 'tester', model },
    ] });
    expect(JSON.stringify(saved)).not.toMatch(/agentId|sessionId|apiKey|baseURL|tokenUsage/u);
    await catalog.remove(workspace, user, 'role', 'builder', 1);
    await catalog.remove(workspace, user, 'organization', 'my-team', 1);
    await expect(rooms.resolveRole(ledger.get('rooms', 'team')!, 'builder')).resolves.toEqual({
      role: 'builder', rolePrompt: '构建初版', skills: ['lint'],
    });
    const recreated = await rooms.create(createInput('export-copy', { selection: { organizationTemplateId: 'saved-team' } }));
    expect(recreated.root.promptProfile.rolePrompt?.match(/在关键里程碑/gu)).toHaveLength(1);
    const updated = await rooms.reselect('team', workspace, { reportingStyle: 'live-stream' }, user.id);
    await rooms.reselect('team', workspace, { reportingStyle: 'live-stream' }, user.id);
    expect(promptHistory(ledger.get('agents', 'team')!)).toEqual([
      { version: 1, rolePrompt: created.root.promptProfile.rolePrompt },
      { version: 2, rolePrompt: updated.room.configSnapshot.members?.[0]?.promptProfile?.rolePrompt, createdAt: 1000 },
    ]);
    expect(ledger.list('audit')).toMatchObject([{ actorId: user.id, targetId: 'team', detail: {
      source: 'reportingStyle', previousPromptVersion: 1, promptVersion: 2,
    } }]);
    const prompt = updated.room.configSnapshot.members?.[0]?.promptProfile?.rolePrompt;
    expect(prompt).toMatch(/甲公司的主管。\n\n通过可见/u);
    expect(ledger.get('agents', 'team')?.promptProfile.rolePrompt).toBe(prompt);
    expect(createRuntime).toHaveBeenCalledTimes(4);
  });

  it('重选汇报样板期间主管提示词发生编辑再恢复，拒绝覆盖新版本', async () => {
    const { rooms, ledger, catalog } = await setup();
    const { root, room } = await rooms.create(createInput('race'));
    const original = catalog.reportingPrompt.bind(catalog);
    vi.spyOn(catalog, 'reportingPrompt').mockImplementationOnce(async style => {
      const edited = revisePrompt(root, { rolePrompt: '临时修改' }, 1001);
      await ledger.transaction(tx => tx.put('agents', revisePrompt(edited, root.promptProfile, 1002, 1)));
      return original(style);
    });
    await expect(rooms.reselect('race', workspace, { reportingStyle: 'live-stream' }))
      .rejects.toMatchObject({ code: 'room/config-conflict' });
    expect(ledger.get('rooms', 'race')).toEqual(room);
    expect(promptHistory(ledger.get('agents', 'race')!)).toHaveLength(3);
    expect(ledger.list('audit')).toEqual([]);
  });

  it('模板更新和删除不改已存流水线，仅显式重选复制新版本且保留历史定义', async () => {
    const { rooms, ledger, catalog, store } = await setup();
    await catalog.save(workspace, user, modelRole);
    await catalog.save(workspace, user, demoPipeline);
    const created = await rooms.create(createInput('pipeline-room', { mode: 'pipeline', selection: { pipelineTemplateId: 'build' } }));
    expect(created.pipeline).toMatchObject({ roomId: 'pipeline-room', templateVersion: 1, agentBindings: { 'step-a': created.members[0]?.agentId } });
    expect(created.initialRunId).toBeUndefined();
    expect(ledger.list('runs')).toEqual([]);
    expect(ledger.get('pipelines', created.pipeline!.pipelineId)?.nodes).toEqual(created.room.configSnapshot.pipeline?.nodes);
    expect(ledger.get('agents', created.members[0]!.agentId)).toMatchObject({ status: 'active', ...model });
    const published = { ...demoPipeline, definition: { ...demoPipeline.definition, nodes: [
      { ...demoPipeline.definition.nodes[0]!, completionCriteria: '新版验收' },
    ] } };
    await catalog.save(workspace, user, published, 1);
    await catalog.save(workspace, user, { ...modelRole, role: { ...modelRole.role, rolePrompt: '构建新版' } }, 1);
    published.definition.nodes[0]!.completionCriteria = '修改调用方对象';
    expect(ledger.get('rooms', 'pipeline-room')?.configSnapshot.pipeline?.nodes[0]?.completionCriteria).toBe('文件已列入 manifest');
    await expect(rooms.resolveRole(ledger.get('rooms', 'pipeline-room')!, 'builder')).resolves.toMatchObject({ rolePrompt: '构建初版' });
    const selected = await rooms.reselect('pipeline-room', workspace, { pipelineTemplateId: 'build' });
    expect(selected).toMatchObject({ room: { configSnapshot: { configVersion: 2 } }, pipeline: { templateVersion: 2, nodes: [{ completionCriteria: '新版验收' }] } });
    expect(selected.pipeline?.pipelineId).not.toBe(created.pipeline?.pipelineId);
    await catalog.remove(workspace, user, 'pipeline', 'build', 2);
    await catalog.remove(workspace, user, 'role', 'builder', 2);
    store.list.mockClear();
    const persisted = ledger.get('rooms', 'pipeline-room')!;
    expect(persisted.configSnapshot.pipeline?.templateVersion).toBe(2);
    expect(ledger.get('pipelines', created.pipeline!.pipelineId)?.templateVersion).toBe(1);
    await expect(rooms.resolveRole(persisted, 'builder')).resolves.toMatchObject({ rolePrompt: '构建新版' });
    expect(store.list).not.toHaveBeenCalled();
    await expect(rooms.reselect('pipeline-room', workspace, { pipelineTemplateId: 'build' })).rejects.toMatchObject({ code: 'room/unknown-template' });
    expect(ledger.get('rooms', 'pipeline-room')?.configSnapshot.configVersion).toBe(2);
  });

  it('仅保存匹配本房间常驻成员的流水线定义', async () => {
    const { rooms, ledger } = await setup();
    await rooms.create(createInput('foreign', { mode: 'pipeline' }));
    await rooms.create(createInput('current', { mode: 'pipeline' }));
    const definition = {
      nodes: [{ nodeId: 's', role: 'pipeline-manager', inputContract: {}, outputContract: {}, completionCriteria: '符合验收' }],
      edges: [], agentBindings: { s: 'foreign' },
    };
    await expect(rooms.savePipeline('current', workspace, definition)).rejects.toMatchObject({ code: 'room/invalid-config' });
    await expect(rooms.savePipeline('current', workspace, { ...definition, agentBindings: { s: 'current', extra: 'current' } }))
      .rejects.toMatchObject({ code: 'template/invalid' });
    expect(ledger.list('pipelines')).toEqual([]);
    const saved = await rooms.savePipeline('current', workspace, { ...definition, agentBindings: { s: 'current' } });
    expect(saved.pipeline).toMatchObject({ roomId: 'current', agentBindings: { s: 'current' } });
  });
});
