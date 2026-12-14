import { describe, expect, it, vi } from 'vitest';
import { MemberManager } from '../../src/domain';
import { promptHistory } from '../../src/domain/prompt-history';
import type { MemberActor, MemberManagerDependencies, MemberRecords } from '../../src/domain';
import { tableSchemas } from '../../src/types';
import type { AgentRecord, AuditRecord, RoomRecord } from '../../src/types';

const now = 1_800_000_000_000;
const roomId = 'room';
const user: MemberActor = { kind: 'user', id: 'user' };
const rootActor: MemberActor = { kind: 'agent', id: 'root' };
const baseModel = { provider: 'dsh', model: 'main', reasoningEffort: 'high', maxTokens: 2048 };
const root: AgentRecord = {
  ...baseModel, roomId, agentId: 'root', sessionId: roomId, name: '主控', role: '主管',
  lifecycle: 'resident', inRoster: true, status: 'active', promptProfile: { rolePrompt: '负责协调' },
  tools: {}, skills: [], exitGate: 'none',
};
const usage = { uncachedInputTokens: 20, cacheReadTokens: 30, cacheWriteTokens: 40, outputTokens: 10 };

function resident(agentId: string, parentAgentId = root.agentId, overrides: Partial<AgentRecord> = {}): AgentRecord {
  return {
    ...root, agentId, sessionId: agentId, parentAgentId, name: agentId, role: '专员',
    tools: { deny: ['bash', 'write'], allowTemporaryOverride: false }, ...overrides,
  };
}

function gate() {
  let open!: () => void;
  const wait = new Promise<void>(resolve => { open = resolve; });
  return { wait, open };
}

function fixture(
  options: { snapshot?: Partial<RoomRecord['configSnapshot']>; members?: AgentRecord[] } = {},
) {
  const room: RoomRecord = {
    roomId, mode: 'supervisor', title: '示例', status: 'active',
    configSnapshot: { configVersion: 1, workingDirectory: '/room-work', sandbox: 'workspace-write', ...options.snapshot },
    budget: { limit: 1000, policy: 'alert' }, tokenUsage: usage, lastEventSeq: 0, createdAt: now, updatedAt: now,
  };
  let agents = new Map([root, ...options.members ?? []].map(record => [record.agentId, structuredClone(record)]));
  let audit: AuditRecord[] = [];
  let nextId = 0;
  const history = new Map<string, string[]>();
  const roomFor = (id: string) => id === roomId ? structuredClone(room) : undefined;
  const listFrom = (values: Map<string, AgentRecord>, id: string) =>
    [...values.values()].filter(member => member.roomId === id).map(member => structuredClone(member));
  const records: MemberRecords = {
    getRoom: roomFor,
    listAgents: id => listFrom(agents, id),
    async transaction(work) {
      const stagedAgents = new Map(agents);
      const stagedAudit = [...audit];
      const result = work({
        getRoom: roomFor,
        listAgents: id => listFrom(stagedAgents, id),
        putAgent(member, expected) {
          if (!tableSchemas.agents.is(member) || (expected === 'missing' && stagedAgents.has(member.agentId))) {
            throw new Error('无效的成员写入');
          }
          stagedAgents.set(member.agentId, structuredClone(member));
        },
        putAudit(entry) {
          if (!tableSchemas.audit.is(entry)) throw new Error('无效的审计写入');
          stagedAudit.push(structuredClone(entry));
        },
      });
      [agents, audit] = [stagedAgents, stagedAudit];
      return result;
    },
  };
  const deps = {
    records,
    resolvePluginTemplate: vi.fn<NonNullable<MemberManagerDependencies['resolvePluginTemplate']>>(),
    resolveRole: vi.fn<MemberManagerDependencies['resolveRole']>((_room, templateId) => templateId === 'reviewer'
      ? { role: '核验专员', rolePrompt: '核验交付结果', skills: ['office', 'office-docx'] } : undefined),
    validateModel: vi.fn<MemberManagerDependencies['validateModel']>(reference => {
      if (reference.provider !== 'dsh' || !['main', 'review'].includes(reference.model)) {
        throw new Error('模型不可用，请在 DSH 设置中检查渠道或模型');
      }
    }),
    createRuntime: vi.fn<MemberManagerDependencies['createRuntime']>(async member => {
      history.set(member.sessionId, []);
    }),
    discardCreation: vi.fn<MemberManagerDependencies['discardCreation']>(async member => {
      history.delete(member.sessionId);
    }),
    archiveRuntime: vi.fn<MemberManagerDependencies['archiveRuntime']>(async () => {}),
    disposeTasks: vi.fn<MemberManagerDependencies['disposeTasks']>(async () => {}),
    updateRuntimeConfig: vi.fn<MemberManagerDependencies['updateRuntimeConfig']>(async (_old, _next, _policy, persist) => {
      await persist();
    }),
    emit: vi.fn<MemberManagerDependencies['emit']>(),
    reportBackgroundError: vi.fn<MemberManagerDependencies['reportBackgroundError']>(),
    newId: (kind: 'member' | 'audit') => `${kind}-${++nextId}`,
    now: () => now,
  } satisfies MemberManagerDependencies;
  return {
    room, records, deps, history, manager: new MemberManager(deps),
    agent: (id: string) => records.listAgents(roomId).find(member => member.agentId === id),
    audits: () => audit,
  };
}

const reviewer = { name: '核验', roleTemplateId: 'reviewer' };

async function created(setup: ReturnType<typeof fixture>, agentId: string) {
  await vi.waitFor(() => expect(setup.deps.emit).toHaveBeenCalledWith('agent/created', expect.objectContaining({ agentId })));
  expect(setup.agent(agentId)?.status).toBe('active');
}

describe('常驻成员插件模板', () => {
  const plugin = { kind: 'plugin', templateId: 'office', version: 1, name: '文档', presetId: 'writer' } as const;
  const input = { ...reviewer, pluginTemplateId: plugin.templateId };
  const binding = { pluginTemplateId: plugin.templateId, presetId: plugin.presetId };

  it('成员显式配置优先于插件，其次为角色，空数组可清空默认值', async () => {
    const f = fixture();
    f.deps.resolveRole.mockReturnValue({ role: '审查', rolePrompt: '检查', tools: { allow: ['read'] }, skills: ['role'] });
    f.deps.resolvePluginTemplate.mockResolvedValueOnce({ ...plugin, skills: ['plugin'], tools: { allow: ['edit'] } })
      .mockResolvedValueOnce({ ...plugin, skills: [], tools: { allow: ['edit'] } }).mockResolvedValueOnce(plugin);
    const explicit = await f.manager.create(roomId, user, { ...input, tools: [], skills: [] });
    const defaults = await f.manager.create(roomId, user, { ...input, name: '插件默认' });
    const fallback = await f.manager.create(roomId, user, { ...input, name: '角色默认' });
    await created(f, fallback.agentId);
    expect(f.agent(explicit.agentId)).toMatchObject({ ...binding, skills: [], tools: { allow: [] } });
    expect(f.agent(defaults.agentId)).toMatchObject({ ...binding, skills: [], tools: { allow: ['edit'], deny: ['bash', 'write'] } });
    expect(f.agent(fallback.agentId)).toMatchObject({ ...binding, skills: ['role'], tools: { allow: ['read'] } });
    expect(f.deps.resolvePluginTemplate).toHaveBeenCalledWith('/room-work', 'office');
  });

  it('模型不能指定插件、直传预设或借角色默认工具提权', async () => {
    const f = fixture();
    await expect(f.manager.create(roomId, rootActor, input)).rejects.toMatchObject({ code: 'forbidden' });
    const direct = { ...reviewer, presetId: 'writer' };
    for (const actor of [rootActor, user]) {
      await expect(f.manager.create(roomId, actor, direct)).rejects.toMatchObject({ code: 'forbidden' });
    }
    f.deps.resolveRole.mockReturnValue({ role: '写入', rolePrompt: '写作', tools: { allow: ['write'], allowTemporaryOverride: true } });
    const { agentId } = await f.manager.create(roomId, rootActor, reviewer);
    await created(f, agentId);
    expect(f.agent(agentId)?.tools).toEqual({ deny: ['bash', 'write'], allowTemporaryOverride: false });
    expect(f.deps.resolvePluginTemplate).not.toHaveBeenCalled();
  });

  it('模板不可用、返回错误标识或缺少工作区时不预留成员', async () => {
    const f = fixture();
    f.deps.resolvePluginTemplate.mockResolvedValueOnce(undefined).mockResolvedValueOnce({ ...plugin, templateId: 'other' });
    for (const pluginTemplateId of ['office', 'office', ' ']) {
      await expect(f.manager.create(roomId, user, { ...input, pluginTemplateId })).rejects.toMatchObject({ code: 'invalid-config' });
    }
    delete f.room.configSnapshot.workingDirectory;
    await expect(f.manager.create(roomId, user, input)).rejects.toMatchObject({ code: 'invalid-config' });
    expect(f.deps.resolvePluginTemplate).toHaveBeenCalledTimes(2);
    expect(f.records.listAgents(roomId)).toEqual([root]);
    expect(f.deps.createRuntime).not.toHaveBeenCalled();
  });

  it('解析模板期间工作区变更时取消创建', async () => {
    const f = fixture();
    f.deps.resolvePluginTemplate.mockImplementationOnce(async () => {
      f.room.configSnapshot.workingDirectory = '/other';
      return plugin;
    });
    await expect(f.manager.create(roomId, user, input)).rejects.toThrow(/工作区已变化/u);
    expect(f.records.listAgents(roomId)).toEqual([root]);
    expect(f.deps.createRuntime).not.toHaveBeenCalled();
  });

  it('成员保存独立快照，后续编辑不回读模板且禁止更换绑定', async () => {
    const f = fixture();
    const template = { ...plugin, tools: { allow: ['read'] }, skills: ['plugin'] };
    f.deps.resolvePluginTemplate.mockResolvedValueOnce(template);
    const { agentId } = await f.manager.create(roomId, user, input);
    await created(f, agentId);
    template.skills.length = template.tools.allow.length = 0;
    for (const change of [{ presetId: 'other' }, { pluginTemplateId: 'other' }]) {
      await expect(f.manager.updateConfig(roomId, user, agentId, { rolePrompt: '修改', ...change }))
        .rejects.toMatchObject({ code: 'forbidden' });
    }
    await f.manager.updateConfig(roomId, user, agentId, { rolePrompt: '新的职责' });
    expect(f.agent(agentId)).toMatchObject({ ...binding, tools: { allow: ['read'] }, skills: ['plugin'] });
    expect(f.deps.resolvePluginTemplate).toHaveBeenCalledTimes(1);
  });

  it('绑定字段仅允许非根常驻成员成对持久化，旧档案仍可读', () => {
    const child = resident('child');
    expect(tableSchemas.agents.is(child)).toBe(true);
    expect(tableSchemas.agents.is({ ...child, ...binding })).toBe(true);
    for (const record of [{ ...root, ...binding }, { ...child, ...binding, lifecycle: 'temporary', inRoster: false },
      { ...child, presetId: 'only' }, { ...child, pluginTemplateId: 'only' }]) expect(tableSchemas.agents.is(record)).toBe(false);
  });
});

describe('常驻成员管理', () => {
  it('先返回创建回执，再原子写入 active 和创建审计并发送事件，创建不派活', async () => {
    const setup = fixture();
    const runtimeReady = gate();
    setup.deps.createRuntime.mockImplementationOnce(async () => runtimeReady.wait);
    setup.deps.emit.mockImplementationOnce((_event, member) => {
      expect(setup.agent(member.agentId)?.status).toBe('active');
      expect(setup.audits()).toEqual([expect.objectContaining({ action: 'create', targetId: member.agentId })]);
    });
    const receipt = await setup.manager.create(roomId, rootActor, {
      ...reviewer, provider: 'dsh', model: 'review', maxTokens: 1024, reasoningEffort: 'low',
      skills: ['verify'], budgetTokens: 450,
    });
    const { agentId } = receipt;
    expect(receipt).toEqual({ accepted: true, agentId, sessionId: agentId, status: 'creating' });
    expect(setup.agent(agentId)).toMatchObject({
      parentAgentId: root.agentId, status: 'creating', inRoster: true, lifecycle: 'resident', role: '核验专员',
      promptProfile: { templateId: 'reviewer', rolePrompt: '核验交付结果' },
      provider: 'dsh', model: 'review', maxTokens: 1024, reasoningEffort: 'low',
      tools: { deny: ['bash', 'write'], allowTemporaryOverride: false }, skills: ['verify'], budget: { limit: 450 },
    });
    expect(setup.deps.createRuntime).toHaveBeenCalledWith(setup.agent(agentId), setup.room, root);
    expect(setup.deps.resolveRole).toHaveBeenCalledWith(setup.room, 'reviewer');
    expect(setup.audits()).toEqual([]);
    expect(setup.deps.emit).not.toHaveBeenCalled();
    runtimeReady.open();
    await created(setup, agentId);
    expect(setup.audits()[0]).toMatchObject({ roomId, actorId: root.agentId, action: 'create', targetType: 'agent', createdAt: now });
    expect(setup.agent(agentId)).not.toHaveProperty('currentTaskId');
    expect(setup.deps.disposeTasks).not.toHaveBeenCalled();
    expect(setup.deps.reportBackgroundError).not.toHaveBeenCalled();
  });

  it.each([
    { roleTemplateId: 'reviewer', expected: ['office', 'office-docx'] },
    { roleTemplateId: 'reviewer', skills: [], expected: [] },
    { rolePrompt: '自定义角色', expected: [] },
  ])('创建成员采用显式技能、角色默认值或空清单，并保留工具限制 $expected', async ({ expected, ...role }) => {
    const setup = fixture();
    const { agentId } = await setup.manager.create(roomId, user, { name: '技能成员', ...role });
    await created(setup, agentId);
    expect(setup.deps.createRuntime).toHaveBeenCalledWith(expect.objectContaining({
      skills: expected, tools: { deny: ['bash', 'write'], allowTemporaryOverride: false },
    }), setup.room, root);
    expect(setup.agent(agentId)?.skills).toEqual(expected);
  });

  it('失败时清理半成品并释放创建预留，不发布成功事件或审计', async () => {
    const setup = fixture({ snapshot: { maxMembers: 2 } });
    const reason = new Error('提示词装配失败');
    setup.deps.createRuntime.mockImplementationOnce(async member => {
      setup.history.set(member.sessionId, ['半成品']);
      throw reason;
    });
    const receipt = await setup.manager.create(roomId, user, reviewer);
    await vi.waitFor(() => expect(setup.deps.reportBackgroundError).toHaveBeenCalledWith(expect.anything(), reason));
    expect(setup.deps.discardCreation).toHaveBeenCalledWith(expect.objectContaining({ agentId: receipt.agentId }));
    expect(setup.history.has(receipt.sessionId)).toBe(false);
    expect(setup.agent(receipt.agentId)).toMatchObject({ status: 'orphaned', inRoster: false });
    expect(setup.manager.list(roomId, user).map(member => member.agentId)).toEqual([root.agentId]);
    expect(setup.audits()).toEqual([]);
    expect(setup.deps.emit).not.toHaveBeenCalled();
    const next = await setup.manager.create(roomId, user, reviewer);
    await created(setup, next.agentId);
  });

  it('并发时在创建预留上检查重名和成员上限', async () => {
    const setup = fixture({ snapshot: { maxMembers: 2 } });
    const runtimeReady = gate();
    setup.deps.createRuntime.mockImplementationOnce(async () => runtimeReady.wait);
    const results = await Promise.allSettled([
      setup.manager.create(roomId, user, reviewer),
      setup.manager.create(roomId, user, { ...reviewer, name: ' 核验 ' }),
      setup.manager.create(roomId, user, { ...reviewer, name: '第二位' }),
    ]);
    runtimeReady.open();
    expect(results).toEqual([
      { status: 'fulfilled', value: expect.objectContaining({ status: 'creating' }) },
      { status: 'rejected', reason: expect.objectContaining({ code: 'duplicate-name' }) },
      { status: 'rejected', reason: expect.objectContaining({ code: 'member-limit' }) },
    ]);
    expect(setup.deps.createRuntime).toHaveBeenCalledTimes(1);
  });

  it('区分用户选择父级与模型的直属创建权限，并按房间树检查深度', async () => {
    const first = resident('first');
    const second = resident('second', first.agentId);
    const setup = fixture({ members: [first, second] });
    const firstActor: MemberActor = { kind: 'agent', id: first.agentId };
    await expect(setup.manager.create(roomId, firstActor, { ...reviewer, parentAgentId: root.agentId }))
      .rejects.toMatchObject({ code: 'forbidden' });
    await expect(setup.manager.create(roomId, user, { ...reviewer, parentAgentId: second.agentId }))
      .rejects.toMatchObject({ code: 'depth-limit' });
    const byAgent = await setup.manager.create(roomId, firstActor, reviewer);
    await created(setup, byAgent.agentId);
    const byUser = await setup.manager.create(roomId, user, { ...reviewer, name: '验证', parentAgentId: first.agentId });
    await created(setup, byUser.agentId);
    expect(setup.agent(byAgent.agentId)?.parentAgentId).toBe(first.agentId);
    expect(setup.agent(byUser.agentId)?.parentAgentId).toBe(first.agentId);

    const deeper = fixture({ snapshot: { maxDepth: 3 }, members: [first, second] });
    const leaf = await deeper.manager.create(roomId, user, { ...reviewer, parentAgentId: second.agentId });
    await created(deeper, leaf.agentId);
    expect(deeper.agent(leaf.agentId)?.parentAgentId).toBe(second.agentId);
  });

  it('角色、模型或预算不可用时拒绝预留并指引配置 DSH 模型', async () => {
    const setup = fixture();
    const create = (input: Parameters<MemberManager['create']>[2]) => setup.manager.create(roomId, user, input);
    await expect(create({ ...reviewer, budgetTokens: 901 })).rejects.toMatchObject({ code: 'budget-limit' });
    await expect(create({ ...reviewer, roleTemplateId: 'unknown' })).rejects.toMatchObject({ code: 'invalid-role' });
    await expect(create({ name: '未指定角色' })).rejects.toMatchObject({ code: 'invalid-role' });
    await expect(create({ ...reviewer, provider: '' })).rejects.toThrow('DSH 设置');
    await expect(create({ ...reviewer, provider: 'missing' })).rejects.toThrow('DSH 设置');
    await expect(create({ ...reviewer, model: 'missing' })).rejects.toThrow('DSH 设置');
    expect(setup.records.listAgents(roomId)).toEqual([root]);
    expect(setup.deps.createRuntime).not.toHaveBeenCalled();
    expect(setup.audits()).toEqual([]);
  });

  it('房间不限额时可创建并配置成员的正整数预算', async () => {
    const setup = fixture();
    setup.room.budget.limit = 0;
    const withBudget = await setup.manager.create(roomId, user, { ...reviewer, budgetTokens: 1500 });
    await created(setup, withBudget.agentId);
    expect(setup.agent(withBudget.agentId)?.budget?.limit).toBe(1500);
    const withoutBudget = await setup.manager.create(roomId, user, { ...reviewer, name: '无子预算' });
    await created(setup, withoutBudget.agentId);
    expect(setup.agent(withoutBudget.agentId)?.budget).toBeUndefined();
    await expect(setup.manager.updateConfig(roomId, user, withoutBudget.agentId, { budget: { limit: 2000, policy: 'alert' } }))
      .resolves.toMatchObject({ budget: { limit: 2000 } });
    await expect(setup.manager.updateConfig(roomId, user, withoutBudget.agentId, { budget: { limit: 0, policy: 'alert' } }))
      .rejects.toMatchObject({ code: 'invalid-config' });
    await expect(setup.manager.create(roomId, user, { ...reviewer, name: '无效子预算', budgetTokens: 0 }))
      .rejects.toMatchObject({ code: 'invalid-config' });
  });

  it('名单保留常驻创建关系和用量，排除临时及归档成员', () => {
    const parent = resident('first', root.agentId, { currentTaskId: 'task', tokenUsage: usage });
    const child = resident('second', parent.agentId);
    const temporary = resident('temporary', parent.agentId, { lifecycle: 'temporary', inRoster: false });
    const archived = resident('archived', parent.agentId, { status: 'archived', inRoster: false });
    const setup = fixture({ members: [parent, child, temporary, archived] });
    expect(setup.manager.list(roomId, { kind: 'agent', id: temporary.agentId })).toEqual([
      expect.objectContaining({ agentId: root.agentId }),
      expect.objectContaining({ agentId: parent.agentId, parentAgentId: root.agentId, currentTaskId: 'task', tokenUsage: usage }),
      expect.objectContaining({ agentId: child.agentId, parentAgentId: parent.agentId, lifecycle: 'resident', status: 'active' }),
    ]);
    expect(() => setup.manager.list(roomId, { kind: 'agent', id: 'other-room' })).toThrow();
  });

  it('终止任务后才软归档并写审计，保留 Session 历史及已有用量', async () => {
    const parent = resident('first');
    const child = resident('second', parent.agentId, { currentTaskId: 'running-task', tokenUsage: usage });
    const setup = fixture({ members: [parent, child] });
    setup.history.set(child.sessionId, ['原有对话']);
    setup.deps.archiveRuntime.mockImplementationOnce(async member => {
      expect(setup.deps.disposeTasks).toHaveBeenCalledWith(child, { mode: 'terminate' }, user);
      expect(setup.agent(member.agentId)?.status).toBe('active');
      expect(setup.audits()).toEqual([]);
    });
    await expect(setup.manager.remove(roomId, rootActor, { agentId: child.agentId, mode: 'terminate' }))
      .rejects.toMatchObject({ code: 'forbidden' });
    await expect(setup.manager.remove(roomId, user, { agentId: root.agentId, mode: 'terminate' }))
      .rejects.toMatchObject({ code: 'forbidden' });
    const archived = await setup.manager.remove(roomId, user, { agentId: child.agentId, mode: 'terminate' });
    expect(archived).toMatchObject({ status: 'archived', inRoster: false, sessionId: child.sessionId, tokenUsage: usage });
    expect(archived).not.toHaveProperty('currentTaskId');
    expect(setup.history.get(child.sessionId)).toEqual(['原有对话']);
    expect(setup.manager.list(roomId, user).map(member => member.agentId)).toEqual([root.agentId, parent.agentId]);
    expect(setup.audits()).toEqual([expect.objectContaining({
      action: 'remove', actorId: user.id, targetId: child.agentId, detail: { mode: 'terminate' },
    })]);
  });

  it('会话已缺失的常驻专员仍可移除', async () => {
    const member = resident('orphaned', root.agentId, { status: 'orphaned' });
    const setup = fixture({ members: [member] });
    expect(setup.manager.list(roomId, user)).toContainEqual(expect.objectContaining({
      agentId: member.agentId, status: 'orphaned',
    }));
    await expect(setup.manager.remove(roomId, rootActor, { agentId: member.agentId, mode: 'terminate' }))
      .resolves.toMatchObject({ status: 'archived', inRoster: false });
    expect(setup.deps.archiveRuntime).toHaveBeenCalledWith(member);
    expect(setup.audits()).toEqual([expect.objectContaining({ targetId: member.agentId, action: 'remove' })]);
  });

  it('仅移交给有明确授权且有资格的接手人，处置失败时不归档', async () => {
    const first = resident('first');
    const second = resident('second');
    const child = resident('child', second.agentId);
    const setup = fixture({ members: [first, second, child] });
    const remove = (reassignToAgentId: string) => setup.manager.remove(roomId, rootActor, {
      agentId: first.agentId, mode: 'reassign', reassignToAgentId,
    });
    for (const target of ['', first.agentId, child.agentId, 'other-room']) {
      await expect(remove(target)).rejects.toMatchObject({ code: 'invalid-reassignment' });
    }
    expect(setup.deps.disposeTasks).not.toHaveBeenCalled();
    setup.deps.disposeTasks.mockRejectedValueOnce(new Error('任务尚未移交'));
    await expect(remove(second.agentId)).rejects.toThrow('任务尚未移交');
    expect(setup.deps.archiveRuntime).not.toHaveBeenCalled();
    expect(setup.agent(first.agentId)?.status).toBe('active');
    await remove(second.agentId);
    expect(setup.deps.disposeTasks).toHaveBeenLastCalledWith(first, { mode: 'reassign', successor: second }, rootActor);
    expect(setup.audits()).toEqual([expect.objectContaining({ detail: { mode: 'reassign', reassignToAgentId: second.agentId } })]);
  });

  it('用户修改角色、模型和预算从下一轮生效，模型无权修改', async () => {
    const member = resident('first');
    const setup = fixture({ members: [member] });
    let activeTurn = member;
    let desired = member;
    const startTurn = () => { activeTurn = desired; };
    setup.deps.updateRuntimeConfig.mockImplementationOnce(async (previous, next, policy, persist) => {
      expect(previous).toEqual(member);
      expect(policy).toBe('next-turn');
      expect(setup.agent(member.agentId)).toEqual(previous);
      await persist();
      desired = next;
    });
    const request = { roleTemplateId: 'reviewer', model: { provider: 'dsh', model: 'review' }, budget: { limit: 500, policy: 'terminate' } } as const;
    await expect(setup.manager.updateConfig(roomId, rootActor, member.agentId, request)).rejects.toMatchObject({ code: 'forbidden' });
    await expect(setup.manager.updateConfig(roomId, user, member.agentId, { model: { provider: 'missing', model: 'review' } }))
      .rejects.toThrow('DSH 设置');
    const updated = await setup.manager.updateConfig(roomId, user, member.agentId, request);
    expect(activeTurn.promptProfile.rolePrompt).toBe('负责协调');
    expect(activeTurn.model).toBe(baseModel.model);
    startTurn();
    expect(activeTurn).toEqual(updated);
    expect(updated).toMatchObject({ role: '核验专员', model: 'review', budget: { limit: 500, policy: 'terminate' } });
    expect(updated).not.toHaveProperty('reasoningEffort');
    expect(updated).not.toHaveProperty('maxTokens');
    expect(setup.audits()).toEqual([expect.objectContaining({ action: 'update', detail: {
      policy: 'next-turn', previousPromptVersion: 1, promptVersion: 2,
    } })]);
  });

  it('旧档从 v1 起，重复保存不增版，恢复仅追加正文且不再查模板', async () => {
    const f = fixture({ members: [resident('legacy', root.agentId, { promptProfile: {} })] });
    const update = (input: Parameters<MemberManager['updateConfig']>[3]) => f.manager.updateConfig(roomId, user, 'legacy', input);
    expect(promptHistory(f.agent('legacy')!)).toEqual([{ version: 1, rolePrompt: '' }]);
    await update({ roleTemplateId: 'reviewer' });
    await update({ roleTemplateId: 'reviewer', expectedPromptVersion: 2 });
    f.deps.resolveRole.mockClear();
    const restored = await update({ expectedPromptVersion: 2, restorePromptVersion: 1 });
    expect(restored).toMatchObject({ role: '核验专员', promptProfile: { rolePrompt: '', templateId: 'reviewer' } });
    expect(f.deps.resolveRole).not.toHaveBeenCalled();
    expect(promptHistory(restored)).toEqual([
      { version: 1, rolePrompt: '' }, { version: 2, rolePrompt: '核验交付结果', createdAt: now },
      { version: 3, rolePrompt: '', restoredFrom: 1, createdAt: now },
    ]);
    expect(f.audits()).toHaveLength(2);
    expect(f.audits()[1]).toMatchObject({ actorId: user.id, targetId: 'legacy', detail: {
      previousPromptVersion: 2, promptVersion: 3, restoredFrom: 1, policy: 'next-turn',
    } });
    expect(JSON.stringify(f.audits())).not.toContain('核验交付结果');
    expect(tableSchemas.agents.is({ ...restored, promptProfile: { rolePrompt: '偏离历史' } })).toBe(false);
    expect(tableSchemas.agents.is({ ...restored, promptHistory: promptHistory(restored).slice(1) })).toBe(false);
    expect(tableSchemas.agents.is({ ...restored, promptHistory: promptHistory(restored).map(entry =>
      entry.version === 3 ? { ...entry, restoredFrom: 2 } : entry) })).toBe(false);
  });

  it('拒绝过期编辑、非独立恢复和不存在的版本，不调用运行时或写审计', async () => {
    const f = fixture();
    const update = (input: Parameters<MemberManager['updateConfig']>[3]) => f.manager.updateConfig(roomId, user, root.agentId, input);
    await update({ expectedPromptVersion: 1, rolePrompt: '新版' });
    for (const input of [{ restorePromptVersion: 1 }, { restorePromptVersion: 0, expectedPromptVersion: 2 },
      { restorePromptVersion: 2, expectedPromptVersion: 2 }, { restorePromptVersion: 3, expectedPromptVersion: 2 },
      { restorePromptVersion: 1, expectedPromptVersion: 2, skills: [] }, { expectedPromptVersion: 1.5 }]) {
      await expect(update(input)).rejects.toMatchObject({ code: 'invalid-config' });
    }
    for (const input of [{ rolePrompt: '新版' }, { restorePromptVersion: 1 }]) {
      await expect(update({ ...input, expectedPromptVersion: 1 })).rejects.toMatchObject({ code: 'prompt-version-conflict' });
    }
    expect(f.deps.updateRuntimeConfig).toHaveBeenCalledTimes(1);
    expect(f.audits()).toHaveLength(1);
  });

  it('不同管理器并发写同一版本，提交时复检可阻止正文已恢复原值的过期编辑', async () => {
    const f = fixture();
    const concurrent = new MemberManager(f.deps);
    f.deps.updateRuntimeConfig.mockImplementationOnce(async (_old, _next, _policy, persist) => {
      await concurrent.updateConfig(roomId, user, root.agentId, { rolePrompt: '临时调整' });
      await concurrent.updateConfig(roomId, user, root.agentId, { expectedPromptVersion: 2, restorePromptVersion: 1 });
      await persist();
    });
    await expect(f.manager.updateConfig(roomId, user, root.agentId, { expectedPromptVersion: 1, rolePrompt: '旧编辑' }))
      .rejects.toMatchObject({ code: 'prompt-version-conflict' });
    expect(promptHistory(f.agent(root.agentId)!)).toHaveLength(3);
    expect(f.audits()).toHaveLength(2);
  });

  it('能力清单变更由运行时在空闲时重建，保留原 Session 和运行投影', async () => {
    const member = resident('first', root.agentId, { tokenUsage: usage });
    const setup = fixture({ members: [member] });
    const idle = gate();
    let running = member;
    setup.history.set(member.sessionId, ['成员历史', '产物引用']);
    setup.deps.updateRuntimeConfig.mockImplementationOnce(async (_previous, next, policy, persist) => {
      expect(policy).toBe('idle-rebuild');
      expect(next.sessionId).toBe(member.sessionId);
      await persist();
      void idle.wait.then(() => { running = next; });
    });
    const updated = await setup.manager.updateConfig(roomId, user, member.agentId, {
      tools: { allow: ['bash'] }, skills: ['verify'],
    });
    expect(running).toEqual(member);
    expect(setup.agent(member.agentId)?.tools).toEqual({ allow: ['bash'], deny: ['write'], allowTemporaryOverride: false });
    idle.open();
    await vi.waitFor(() => expect(running).toEqual(updated));
    expect(running).toMatchObject({ sessionId: member.sessionId, tokenUsage: usage, skills: ['verify'] });
    expect(setup.history.get(member.sessionId)).toEqual(['成员历史', '产物引用']);
    expect(setup.audits()).toEqual([expect.objectContaining({ action: 'update', detail: { policy: 'idle-rebuild' } })]);
  });
});
