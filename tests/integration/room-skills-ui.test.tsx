// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RoomAction, RoomHostRequest, RoomMemberView, RoomReadView, RoomSkillOption } from '../../src/contracts';
import { RoomView } from '../../ui/room/RoomView';
import { RoomClient } from '../../ui/room-client';

const skills: RoomSkillOption[] = [
  { name: 'office', description: '处理文档', installed: true, modelInvocable: true },
  { name: 'sheets', description: '制作表格', whenToUse: '分析季度账单', installed: true, modelInvocable: true },
  { name: 'retired', description: '', installed: false, modelInvocable: false },
];
const templates = [
  { kind: 'role', source: 'workspace', templateId: 'editor', name: '编辑', version: 3,
    role: { role: '编辑', rolePrompt: '编辑文档', skills: ['office', 'retired', 'not-listed'], tools: { deny: ['bash'] } } },
  { kind: 'role', source: 'builtin', templateId: 'tester', name: '测试', version: 1,
    role: { role: '测试', rolePrompt: '检查产物', skills: ['missing-test'] } },
  { kind: 'plugin', source: 'workspace', templateId: 'tables', name: '表格插件', version: 2,
    presetId: 'writer', tools: { allow: ['read', 'skill'], deny: ['write'] }, skills: ['sheets'] },
  { kind: 'plugin', source: 'workspace', templateId: 'minimal', name: '沿用角色', version: 1, presetId: 'old' },
  { kind: 'plugin', source: 'builtin', templateId: 'not-selectable', name: '非工作区插件', version: 1, presetId: 'writer' },
  { kind: 'organization', source: 'workspace', templateId: 'org', name: '编辑组', version: 1,
    members: [
      { localId: 'root', name: '编辑主管', roleTemplateId: 'editor' },
      { localId: 'explicit', parentLocalId: 'root', name: '使用显式技能', roleTemplateId: 'tester', skills: ['missing-override'] },
      { localId: 'empty', parentLocalId: 'root', name: '显式清空', roleTemplateId: 'tester', skills: [] },
    ] },
  { kind: 'pipeline', source: 'workspace', templateId: 'flow', name: '交付流程', version: 1,
    definition: { nodes: [{ nodeId: 'step1', role: 'tester' }], edges: [] } },
];

const rootSessionId = 'room-root';
const root = { agentId: rootSessionId, sessionId: rootSessionId, name: '主持人', role: '主持', lifecycle: 'resident',
  status: 'active', inRoster: true, activity: 'idle', provider: 'test', model: 'model', exitGate: 'none' } as const;
const worker = { ...root, agentId: 'worker', sessionId: 'worker', name: '成员乙', parentAgentId: root.agentId };
const model = { provider: 'test', model: 'model' };
const ok = (value: unknown) => new Response(JSON.stringify({ ok: true, value }));
const failure = (code: string) => new Response(JSON.stringify({ ok: false, error: { code, message: code } }), { status: 400 });

function renderRoom({ setup = false, activity = 'idle', skillResponse = () => ok(skills), binding }: {
  binding?: { presetId: string; pluginTemplateId: string };
  setup?: boolean; activity?: RoomMemberView['activity']; skillResponse?: () => Response;
} = {}) {
  const room: RoomReadView = { roomId: rootSessionId, rootAgentId: root.agentId, title: '编辑部', mode: 'roundtable', status: 'active',
    configSnapshot: { configVersion: 1 }, budget: { limit: 0, policy: 'alert' }, createdAt: 1, updatedAt: 1, lastEventSeq: 0,
    members: [root, { ...worker, activity }], nodes: [], edges: [], timeline: [], runs: [], pipelines: [], recovery: [], approvals: [],
    reports: [], pendingApprovalCount: 0, pendingRecoveryCount: 0, suspendedMessageCount: 0 };
  let memberSkills = ['office', 'retired', 'not-listed'];
  const actions: RoomAction[] = [];
  const requests: RoomHostRequest[] = [];
  const client = new RoomClient(rootSessionId, async (_path, init) => {
    const request = JSON.parse(String(init?.body)) as RoomHostRequest;
    requests.push(request);
    if (request.operation === 'changes') return setup ? failure('room/setup-required')
      : ok({ cursor: { generation: 'host', version: 1 }, changed: !request.cursor });
    if (request.operation === 'action') {
      actions.push(request.action);
      if (request.action.type === 'configureMember' && request.action.input.skills) memberSkills = request.action.input.skills;
      return ok(null);
    }
    const { query } = request;
    switch (query.type) {
      case 'room': return ok(room);
      case 'models': return ok([model]);
      case 'templates': return ok(templates.filter(template => !query.kind || template.kind === query.kind));
      case 'skills': return skillResponse();
      case 'presets': return ok([{ id: 'writer', name: '写作' }]);
      case 'memberSettings': return ok({ ...model, ...binding, promptProfile: {}, prompt: [], skills: memberSkills, tools: { deny: ['bash'] } });
      default: return ok([]);
    }
  });
  render(<RoomView client={client} nativeModel={model} openTrajectory={vi.fn()} />);
  return { actions, requests };
}

function change(element: HTMLElement, value: string) {
  fireEvent.change(element, { target: { value } });
}

function checkbox(scope: ReturnType<typeof within>, name: string) {
  return scope.getByRole('checkbox', { name }) as HTMLInputElement;
}

async function openMemberForm() {
  fireEvent.click(await screen.findByRole('button', { name: '房间详情' }));
  fireEvent.click(screen.getByRole('button', { name: '新建成员' }));
  await screen.findByRole('option', { name: '编辑' });
  const picker = within(screen.getByRole('group', { name: '技能' }));
  await picker.findByRole('checkbox', { name: 'office' });
  return picker;
}

async function openMemberDetails() {
  fireEvent.click(await screen.findByRole('button', { name: '房间详情' }));
  fireEvent.click(screen.getByRole('button', { name: '成员乙' }));
  return within(await screen.findByRole('group', { name: '技能' }));
}

afterEach(cleanup);

describe('2.10 工作区插件模板', () => {
  async function openPlugins() {
    fireEvent.click(await screen.findByRole('button', { name: '房间设置' }));
    change(await screen.findByLabelText('模板类型'), 'plugin');
    await screen.findByText(/表格插件 · 工作区模板/);
    expect(screen.queryByText(/非工作区插件/)).toBeNull();
  }

  it('从预设目录创建模板，未设置的工具留空，技能可以显式清空', async () => {
    const { actions } = renderRoom();
    await openPlugins();
    fireEvent.click(screen.getByRole('button', { name: '新建用户模板' }));
    await screen.findByRole('option', { name: '写作 · writer' });
    change(screen.getByLabelText('模板标识'), 'custom');
    change(screen.getByLabelText('模板名称'), '自定义');
    change(screen.getByLabelText('DSH 预设'), 'writer');
    fireEvent.click(screen.getByLabelText('覆盖角色技能'));
    fireEvent.click(screen.getByRole('button', { name: '保存用户模板' }));
    await waitFor(() => expect(actions).toEqual([{ type: 'saveTemplate', input: {
      kind: 'plugin', name: '自定义', templateId: 'custom', presetId: 'writer', skills: [],
    } }]));
  });

  it('编辑时预填工具和技能，保存与确认删除均使用目录版本', async () => {
    const { actions } = renderRoom();
    await openPlugins();
    const entry = screen.getByText(/表格插件 · 工作区模板/);
    fireEvent.click(entry);
    const card = within(entry.closest('details')!);
    fireEvent.click(card.getByRole('button', { name: '编辑模板' }));
    await screen.findByRole('option', { name: '写作 · writer' });
    expect(screen.getByLabelText<HTMLSelectElement>('DSH 预设').value).toBe('writer');
    expect(screen.getByLabelText<HTMLTextAreaElement>('工具白名单（每行一项）').value).toBe('read\nskill');
    expect((await screen.findByRole<HTMLInputElement>('checkbox', { name: 'sheets' })).checked).toBe(true);
    change(screen.getByLabelText('工具黑名单（每行一项）'), 'bash');
    fireEvent.click(screen.getByRole('button', { name: '保存用户模板' }));
    await screen.findByText('已更新模板设置');
    expect(actions[0]).toMatchObject({ type: 'saveTemplate', expectedVersion: 2, input: { kind: 'plugin',
      templateId: 'tables', presetId: 'writer', tools: { allow: ['read', 'skill'], deny: ['bash'] }, skills: ['sheets'] } });
    fireEvent.click(card.getByRole('button', { name: '删除模板' }));
    expect(actions).toHaveLength(1);
    fireEvent.click(within(screen.getByRole('region', { name: '确认删除用户模板' })).getByRole('button', { name: '确认' }));
    await waitFor(() => expect(actions[1]).toEqual({ type: 'deleteTemplate', kind: 'plugin', templateId: 'tables', expectedVersion: 2 }));
  });

  it('预设已失效时禁止直接覆盖模板', async () => {
    renderRoom();
    await openPlugins();
    const entry = screen.getByText(/沿用角色 · 工作区模板/);
    fireEvent.click(entry);
    fireEvent.click(within(entry.closest('details')!).getByRole('button', { name: '编辑模板' }));
    await screen.findByText('原预设已不可用，请重新选择。');
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '保存用户模板' }).disabled).toBe(true);
  });

  it('插件默认值覆盖角色，缺省字段回退角色，切换模板保留显式修改', async () => {
    const { actions } = renderRoom();
    const picker = await openMemberForm();
    const plugin = screen.getByLabelText('插件模板');
    expect(screen.queryByRole('option', { name: '非工作区插件' })).toBeNull();
    change(screen.getByLabelText('角色模板'), 'editor');
    change(plugin, 'minimal');
    expect(checkbox(picker, 'office').checked).toBe(true);
    expect(screen.getByText(/模板禁用的工具 · bash/)).toBeTruthy();
    change(plugin, 'tables');
    expect(checkbox(picker, 'sheets').checked).toBe(true);
    expect(checkbox(picker, 'office').checked).toBe(false);
    const tools = screen.getByLabelText<HTMLTextAreaElement>('允许的工具（每行一项）');
    expect(tools.value).toBe('read\nskill');
    change(tools, 'read');
    fireEvent.click(picker.getByRole('button', { name: '清空技能' }));
    change(screen.getByLabelText('角色模板'), 'tester');
    expect(checkbox(picker, 'sheets').checked).toBe(false);
    expect(tools.value).toBe('read');
    change(screen.getByLabelText('名称'), '分析');
    fireEvent.click(screen.getByRole('button', { name: '创建成员' }));
    await waitFor(() => expect(actions).toEqual([{ type: 'createMember', input: {
      name: '分析', roleTemplateId: 'tester', pluginTemplateId: 'tables', tools: ['read'], skills: [],
    } }]));
  });

  it.each([undefined, { presetId: 'writer', pluginTemplateId: 'tables' }])('详情只读显示预设和模板绑定 %j', async binding => {
    renderRoom(binding ? { binding } : {});
    await openMemberDetails();
    const area = within(screen.getByLabelText('插件绑定（只读）'));
    expect(area.getByText(binding?.presetId ?? 'multiagent-room')).toBeTruthy();
    expect(area.getByText(binding?.pluginTemplateId ?? '未绑定')).toBeTruthy();
    expect(area.queryByRole('combobox')).toBeNull();
  });
});

describe('Task 1.5 Web 技能配置', () => {
  it('预填角色模板技能，可按名称、描述和使用场景查找，清空会显式提交空数组', async () => {
    const { actions } = renderRoom();
    const picker = await openMemberForm();
    change(screen.getByLabelText('角色模板'), 'editor');
    expect(checkbox(picker, 'office').checked).toBe(true);
    expect(picker.getByText('处理文档')).toBeTruthy();
    const unavailable = within(picker.getByRole('list', { name: '已失效的技能' }));
    expect(unavailable.getAllByText('· 已失效')).toHaveLength(2);

    const search = picker.getByRole('searchbox', { name: '搜索技能' });
    change(search, 'OFFICE');
    expect(checkbox(picker, 'office').checked).toBe(true);
    expect(picker.queryByRole('checkbox', { name: 'sheets' })).toBeNull();
    change(search, '制作表格');
    expect(checkbox(picker, 'sheets').checked).toBe(false);
    change(search, '季度账单');
    expect(picker.getByText('分析季度账单')).toBeTruthy();
    fireEvent.click(picker.getByRole('button', { name: '全选可用技能' }));
    expect(checkbox(picker, 'sheets').checked).toBe(true);
    fireEvent.click(unavailable.getByRole('button', { name: '移除技能 retired' }));
    expect(picker.queryByText('retired')).toBeNull();
    expect(picker.getByText('not-listed')).toBeTruthy();
    change(search, '');
    expect(checkbox(picker, 'office').checked).toBe(true);
    fireEvent.click(picker.getByRole('button', { name: '清空技能' }));
    expect(picker.queryByRole('list', { name: '已失效的技能' })).toBeNull();
    expect(checkbox(picker, 'office').checked).toBe(false);
    expect(checkbox(picker, 'sheets').checked).toBe(false);

    change(screen.getByLabelText('名称'), '新编辑');
    fireEvent.click(screen.getByRole('button', { name: '创建成员' }));
    await waitFor(() => expect(actions).toEqual([{ type: 'createMember', input: { name: '新编辑', roleTemplateId: 'editor', skills: [] } }]));
  });

  it('沿用模板默认值时把已安装和缺失的技能一并提交', async () => {
    const { actions } = renderRoom();
    await openMemberForm();
    change(screen.getByLabelText('角色模板'), 'editor');
    change(screen.getByLabelText('名称'), '沿用模板的编辑');
    fireEvent.click(screen.getByRole('button', { name: '创建成员' }));
    await waitFor(() => expect(actions).toEqual([{ type: 'createMember',
      input: { name: '沿用模板的编辑', roleTemplateId: 'editor', skills: ['office', 'retired', 'not-listed'] } }]));
  });

  it('切回自定义角色时回到空技能清单', async () => {
    const { actions } = renderRoom();
    const picker = await openMemberForm();
    expect(checkbox(picker, 'office').checked).toBe(false);
    change(screen.getByLabelText('角色模板'), 'editor');
    expect(checkbox(picker, 'office').checked).toBe(true);
    change(screen.getByLabelText('角色模板'), '');
    expect(checkbox(picker, 'office').checked).toBe(false);
    expect(picker.queryByRole('list', { name: '已失效的技能' })).toBeNull();
    change(screen.getByLabelText('名称'), '自定义成员');
    change(screen.getByLabelText('角色提示词'), '写一条简报');
    fireEvent.click(screen.getByRole('button', { name: '创建成员' }));
    await waitFor(() => expect(actions).toEqual([{ type: 'createMember', input: { name: '自定义成员', rolePrompt: '写一条简报', skills: [] } }]));
  });

  it('成员详情只保存已修改的技能，仍保留未删除的失效项', async () => {
    const skillResponse = vi.fn().mockReturnValueOnce(failure('room/skill-catalog')).mockImplementation(() => ok(skills));
    const { actions } = renderRoom({ skillResponse });
    const picker = await openMemberDetails();
    expect((await picker.findByRole('alert')).textContent).toContain('技能目录暂不可用');
    expect(within(picker.getByRole('list', { name: '已选技能' })).getByText('retired')).toBeTruthy();
    expect(picker.queryByRole('list', { name: '已失效的技能' })).toBeNull();
    fireEvent.click(picker.getByRole('button', { name: '重试' }));
    await picker.findByRole('checkbox', { name: 'sheets' });
    fireEvent.click(picker.getByRole('button', { name: '移除技能 retired' }));
    fireEvent.click(checkbox(picker, 'sheets'));
    fireEvent.click(screen.getByRole('button', { name: '保存工具和技能' }));
    await waitFor(() => expect(actions).toEqual([{ type: 'configureMember', agentId: 'worker', input: { skills: ['office', 'not-listed', 'sheets'] } }]));
  });

  it('成员运行时可以搜索和刷新技能目录，能力清单保持锁定', async () => {
    const skillResponse = vi.fn().mockReturnValueOnce(failure('room/skill-catalog-incomplete')).mockImplementation(() => ok(skills));
    const { actions } = renderRoom({ activity: 'running', skillResponse });
    const picker = await openMemberDetails();
    const retry = await picker.findByRole('button', { name: '重试' });
    expect(retry.matches(':disabled')).toBe(false);
    fireEvent.click(retry);
    await picker.findByRole('checkbox', { name: 'office' });
    expect(checkbox(picker, 'office').matches(':disabled')).toBe(true);
    expect(picker.getByRole('button', { name: '移除技能 retired' }).matches(':disabled')).toBe(true);
    expect(screen.getByRole('button', { name: '保存工具和技能' }).matches(':disabled')).toBe(true);
    change(picker.getByRole('searchbox'), 'sheets');
    expect(picker.queryByRole('checkbox', { name: 'office' })).toBeNull();
    skillResponse.mockImplementation(() => ok([
      { name: 'sheets-updated', description: '升级表格能力', modelInvocable: true, installed: true } satisfies RoomSkillOption,
    ]));
    fireEvent.click(picker.getByRole('button', { name: '刷新技能目录' }));
    expect((await picker.findByRole('checkbox', { name: 'sheets-updated' })).matches(':disabled')).toBe(true);
    expect(actions).toEqual([]);
  });

  it('角色模板选择器更新嵌套技能字段，损坏的技能 JSON 阻止提交', async () => {
    const { actions } = renderRoom();
    fireEvent.click(await screen.findByRole('button', { name: '房间设置' }));
    const entry = await screen.findByText(/编辑 · 工作区模板/);
    fireEvent.click(entry);
    const details = entry.closest('details')!;
    fireEvent.click(within(details).getByRole('button', { name: '编辑模板' }));
    const body = screen.getByLabelText<HTMLTextAreaElement>('模板配置（JSON）');
    const originalBody = body.value;
    change(body, JSON.stringify({ role: { ...templates[0]!.role, skills: ['  ', 2] } }));
    fireEvent.click(screen.getByRole('button', { name: '保存用户模板' }));
    expect(screen.getByRole('alert').textContent).toContain('role.skills 必须是非空技能名组成的数组');
    expect(actions).toEqual([]);
    change(body, originalBody);
    const picker = within(screen.getByRole('group', { name: '技能' }));
    await picker.findByRole('checkbox', { name: 'office' });
    expect(checkbox(picker, 'office').checked).toBe(true);
    fireEvent.click(picker.getByRole('button', { name: '清空技能' }));
    fireEvent.click(checkbox(picker, 'sheets'));
    expect(JSON.parse(body.value).role.skills).toEqual(['sheets']);
    fireEvent.click(screen.getByRole('button', { name: '保存用户模板' }));
    await waitFor(() => expect(actions).toEqual([{ type: 'saveTemplate', expectedVersion: 3,
      input: { kind: 'role', templateId: 'editor', name: '编辑', role: { ...templates[0]!.role, skills: ['sheets'] } } }]));
  });

  it('预建房根会话可核对组织和流水线引用，缺失技能不阻断建房', async () => {
    const { actions, requests } = renderRoom({ setup: true });
    const organization = await screen.findByLabelText('组织模板');
    expect(requests.some(request => request.operation === 'query' && request.query.type === 'skills')).toBe(false);
    change(organization, 'org');
    const notice = (await screen.findByText(/以下模板技能未安装/)).closest('[role="status"]')!;
    expect(notice.textContent).toContain('编辑组 · 编辑主管 · retired, not-listed');
    expect(notice.textContent).toContain('编辑组 · 使用显式技能 · missing-override');
    expect(notice.textContent).not.toMatch(/office|missing-test|显式清空/);
    expect(requests).toContainEqual({ roomId: rootSessionId, operation: 'query', query: { type: 'skills' } });
    change(screen.getByLabelText('协作模式'), 'pipeline');
    change(screen.getByLabelText('流水线模板'), 'flow');
    expect(notice.textContent).toContain('交付流程 · 测试 · missing-test');
    expect(notice.textContent).toContain('复用现有成员时，沿用该成员的技能');
    const create = screen.getByRole<HTMLButtonElement>('button', { name: '创建房间' });
    expect(create.disabled).toBe(false);
    fireEvent.click(create);
    await waitFor(() => expect(actions).toEqual([{ type: 'create', settings: { mode: 'pipeline', model, budget: { limit: 0, policy: 'alert' },
      selection: { organizationTemplateId: 'org', pipelineTemplateId: 'flow' } } }]));
  });

  it('预建房目录读取失败仍可直接建房', async () => {
    const { actions } = renderRoom({ setup: true, skillResponse: () => failure('room/skill-catalog') });
    change(await screen.findByLabelText('组织模板'), 'org');
    await screen.findByText('暂时无法核对模板技能，仍可继续建房。');
    expect(screen.queryByText(/以下模板技能未安装/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '创建房间' }));
    await waitFor(() => expect(actions).toHaveLength(1));
  });
});
