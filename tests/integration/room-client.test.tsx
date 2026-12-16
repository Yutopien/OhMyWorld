// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RoomAction, RoomApprovalView, RoomHostRequest, RoomMemberView, RoomNodeView, RoomQuery, RoomReadView,
  RoomRecoveryExecutionView, RoomReportView, RoomRunDetailView, RoomTaskTreeView } from '../../src/contracts';
import type { JsonObject } from '../../src/types';
import { AgentDetailDrawer } from '../../ui/agent-detail/AgentDetailDrawer';
import { TemplateLibrary } from '../../ui/settings/TemplateLibrary';
import { PipelineSettings } from '../../ui/settings/PipelineSettings';
import { RoomClient, RoomClientError } from '../../ui/room-client';
import { RoomView } from '../../ui/room/RoomView';

const root = { agentId: 'room', sessionId: 'room', name: '主控甲', role: '主持', lifecycle: 'resident',
  inRoster: true, status: 'active', provider: 'test', model: 'model', exitGate: 'none' } as const;
const worker = { ...root, agentId: 'worker', sessionId: 'worker', name: '成员乙', parentAgentId: 'room' };

function room(overrides: Partial<RoomReadView> = {}): RoomReadView {
  return { roomId: 'room', rootAgentId: 'room', title: '我的房间', status: 'active', mode: 'roundtable',
    budget: { limit: 100, policy: 'alert' }, configSnapshot: { configVersion: 1 }, lastEventSeq: 0, createdAt: 1, updatedAt: 1,
    members: [root, worker], runs: [], timeline: [], nodes: [], edges: [], pipelines: [], recovery: [], approvals: [], reports: [],
    pendingApprovalCount: 0, pendingRecoveryCount: 0, suspendedMessageCount: 0, ...overrides };
}

function transport(initial: RoomReadView, update?: (state: RoomReadView, action: RoomAction) => RoomReadView,
  actionResult?: (state: RoomReadView, action: RoomAction) => unknown) {
  let state = initial;
  let version = 1;
  const recorded: RoomAction[] = [];
  const reply = (value: unknown) => new Response(JSON.stringify({ ok: true, value }));
  const fetcher: typeof fetch = async (_path, init) => {
    const request = JSON.parse(String(init?.body)) as RoomHostRequest;
    expect(request.roomId).toBe(initial.roomId);
    switch (request.operation) {
      case 'changes': return reply({ cursor: { generation: 'host', version }, changed: request.cursor?.version !== version });
      case 'query': return reply(request.query.type === 'room' ? state : []);
      case 'action':
        recorded.push(request.action);
        state = update?.(state, request.action) ?? state;
        version++;
        return reply(actionResult?.(state, request.action) ?? null);
    }
  };
  return { client: new RoomClient(initial.roomId, fetcher), recorded };
}

function pending(approvalId: string, createdAt: number): RoomApprovalView {
  return { approvalId, createdAt, roomId: 'room', runId: 'run', gateType: 'plan_approval', subjectType: 'plan', subjectId: approvalId,
    outputDigest: approvalId, requestedBy: 'room', downstreamRefs: [], status: 'pending' };
}

afterEach(() => cleanup());

describe('Web 房间使用受控 Host 契约', () => {
  it('保留 Host 业务错误，也不通知尚未成功的写入', async () => {
    const sender = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ ok: false,
      error: { code: 'room/read-only', message: '房间只读' } }), { status: 403 }));
    const client = new RoomClient('room', sender);
    const listener = vi.fn();
    const unsubscribe = client.subscribe(listener);
    await expect(client.action({ type: 'rename', title: '新名' })).rejects.toEqual(new RoomClientError('room/read-only', '房间只读'));
    expect(listener).not.toHaveBeenCalled();
    expect(sender).toHaveBeenCalledExactlyOnceWith('/api/multiagent-room', expect.objectContaining({ method: 'POST', credentials: 'same-origin' }));
    unsubscribe();
  });

  it('只有已通过 Host 核验的空白房间显示建房入口', async () => {
    const refused = new RoomClient('room', async () => new Response(JSON.stringify({ ok: false,
      error: { code: 'room/forbidden', message: '无权访问' } }), { status: 403 }));
    const view = render(<RoomView client={refused} openTrajectory={vi.fn()} />);
    await screen.findByRole('alert');
    expect(screen.queryByTestId('multiagent-room-create')).toBeNull();
    const eligible = new RoomClient('room', async (_url, init) => {
      const request = JSON.parse(String(init?.body)) as RoomHostRequest;
      return new Response(JSON.stringify(request.operation === 'query' ? { ok: true, value: [] }
        : { ok: false, error: { code: 'room/setup-required', message: '当前会话尚未配置房间' } }));
    });
    view.rerender(<RoomView client={eligible} openTrajectory={vi.fn()} />);
    expect(await screen.findByTestId('multiagent-room-create')).toBeTruthy();
  });

  it.each([0, 500])('用原生主控模型建房，房间预算为 %i', async limit => {
    const nativeModel = { provider: 'test', model: 'native', reasoningEffort: 'high' };
    const actions: RoomAction[] = [];
    const client = new RoomClient('room', async (_url, init) => {
      const request = JSON.parse(String(init?.body)) as RoomHostRequest;
      if (request.operation === 'changes') return new Response(JSON.stringify({ ok: false,
        error: { code: 'room/setup-required', message: '当前会话尚未配置房间' } }));
      if (request.operation === 'action') actions.push(request.action);
      const value = request.operation === 'query' && request.query.type === 'models' ? [
        { provider: 'test', model: 'other' }, { provider: 'test', model: 'native' },
      ] : [];
      return new Response(JSON.stringify({ ok: true, value }));
    });
    render(<RoomView client={client} nativeModel={nativeModel} openTrajectory={vi.fn()} />);
    const selector = await screen.findByLabelText<HTMLSelectElement>('主控模型');
    await within(selector).findByRole('option', { name: 'test / native' });
    expect(selector.selectedOptions[0]?.textContent).toContain('test / native');
    const budget = screen.getByLabelText<HTMLInputElement>('房间总预算');
    expect(budget.value).toBe('0');
    if (limit > 0) fireEvent.change(budget, { target: { value: String(limit) } });
    fireEvent.click(screen.getByRole('button', { name: '创建房间' }));
    await waitFor(() => expect(actions).toEqual([{ type: 'create', settings: { mode: 'roundtable', model: nativeModel,
      budget: { limit, policy: 'alert' } } }]));
  });

  async function renderCreateForm() {
    const model = { provider: 'test', model: 'native' };
    const actions: RoomAction[] = [];
    const client = new RoomClient('room', async (_url, init) => {
      const request = JSON.parse(String(init?.body)) as RoomHostRequest;
      if (request.operation === 'changes') return new Response(JSON.stringify({ ok: false,
        error: { code: 'room/setup-required', message: '当前会话尚未配置房间' } }));
      if (request.operation === 'action') actions.push(request.action);
      return new Response(JSON.stringify({ ok: true, value: [model] }));
    });
    render(<RoomView client={client} nativeModel={model} openTrajectory={vi.fn()} />);
    await within(await screen.findByLabelText('主控模型')).findByRole('option', { name: 'test / native' });
    return { actions, model };
  }

  it.each([
    ['bidding', '意愿竞价'], ['blackboard', '黑板协作'], ['swarm', '动态接力'],
    ['moa', '分层融合（MoA）'], ['jury', '陪审团投票'], ['custom', 'vendor-roundtable'],
  ])('圆桌建房提交 %s，从房间快照显示策略', async (choice, label) => {
    const { actions } = await renderCreateForm();
    const select = screen.getByLabelText<HTMLSelectElement>('圆桌策略');
    expect(select.value).toBe('');
    fireEvent.change(select, { target: { value: choice } });
    if (choice === 'custom') {
      const field = screen.getByLabelText<HTMLInputElement>('策略 ID');
      fireEvent.change(field, { target: { value: '   ' } });
      expect(field.checkValidity()).toBe(false);
      fireEvent.change(field, { target: { value: ` ${label} ` } });
    }
    const roundtableStrategy = choice === 'custom' ? label : choice;
    fireEvent.click(screen.getByRole('button', { name: '创建房间' }));
    await waitFor(() => expect(actions).toMatchObject([{ type: 'create', settings: { mode: 'roundtable', config: { roundtableStrategy } } }]));
    cleanup();
    const { client } = transport(room({ configSnapshot: { configVersion: 1, roundtableStrategy } }));
    render(<RoomView client={client} openTrajectory={vi.fn()} surface="roundtable" />);
    expect((await screen.findByTestId('multiagent-room-nav')).textContent).toContain(label);
  });

  it('辩论建房校验去空格后的名字与轮次，使用独立顶层配置', async () => {
    const { actions, model } = await renderCreateForm();
    fireEvent.change(screen.getByLabelText('圆桌策略'), { target: { value: 'bidding' } });
    fireEvent.change(screen.getByLabelText('协作模式'), { target: { value: 'debate' } });
    expect(screen.queryByLabelText('圆桌策略')).toBeNull();
    const fill = (key: string, value: string) => fireEvent.change(screen.getByTestId('debate-' + key), { target: { value } });
    const form = screen.getByTestId('multiagent-room-create');
    fill('topic', ' 公共交通应免费 ');
    fill('pro', ' 甲');
    fill('con', '甲 ');
    fireEvent.submit(form);
    expect(screen.getByRole('alert').textContent).toContain('互不重名');
    fill('con', '乙');
    fill('max-rounds', '21');
    fireEvent.submit(form);
    expect(actions).toEqual([]);
    fill('max-rounds', '2');
    fireEvent.submit(form);
    await waitFor(() => expect(actions).toEqual([{ type: 'create', settings: { mode: 'debate', model,
      budget: { limit: 0, policy: 'alert' }, debate: { topic: '公共交通应免费', pro: '甲', con: '乙', maxRounds: 2 } } }]));
  });

  it('辩论插话只发给根会话，显示回应关系并带版本裁决，结束后关闭操作', async () => {
    const debate = { topic: '公共交通应免费', pro: 'worker', con: 'other', maxRounds: 2, version: 4, phase: 'speaking' as const,
      inputs: [{ id: 'i', text: '考虑成本' }], arguments: [{ id: 'p', text: '可减少拥堵', side: 'pro' as const, respondsTo: ['i'] }] };
    const fixture = transport(room({ mode: 'debate', debate }), (view, action) => action.type === 'debateDecision'
      ? { ...view, debate: { ...debate, phase: 'ended', verdict: 'draw' } } : view);
    render(<RoomView client={fixture.client} openTrajectory={vi.fn()} />);
    expect((await screen.findByTestId('debate-argument')).textContent).toContain('回应用户消息 #1');
    expect(screen.getByRole('status').textContent).toContain('反方');
    expect(screen.queryByTestId('debate-decision-retry')).toBeNull();
    fireEvent.change(screen.getByTestId('debate-message'), { target: { value: ' 补充数据 ' } });
    fireEvent.click(screen.getByTestId('debate-send'));
    await waitFor(() => expect(screen.getByTestId<HTMLTextAreaElement>('debate-message').value).toBe(''));
    fireEvent.click(screen.getByTestId('debate-decision-draw'));
    expect((await screen.findByTestId('debate-verdict')).textContent).toContain('平局');
    expect(screen.queryByTestId('debate-message')).toBeNull();
    expect(screen.queryByTestId('debate-decision-pro')).toBeNull();
    expect(fixture.recorded).toEqual([{ type: 'chat', agentId: 'room', text: '补充数据' },
      { type: 'debateDecision', decision: 'draw', version: 4 }]);
  });

  it('提前裁决按最后一次公开发言显示轮次，缺失原文仍可沿攻防关系定位', async () => {
    const fixture = transport(room({ mode: 'debate', debate: { topic: '辩题', pro: 'worker', con: 'other', maxRounds: 3,
      version: 6, phase: 'ended', verdict: 'stop', inputs: [{ id: 'a', text: '' }],
      arguments: [{ id: 'one', side: 'pro', text: '', respondsTo: ['a'] },
        { id: 'two', side: 'con', text: '反方回应', respondsTo: ['a'], parentId: 'one' }] } }));
    render(<RoomView client={fixture.client} openTrajectory={vi.fn()} />);
    const panel = await screen.findByTestId('debate-panel');
    expect(within(panel).getByRole('status').textContent).toContain('轮次 1 / 3');
    expect(screen.getByTestId('debate-verdict').textContent).toContain('已停止，未判胜负');
    expect(screen.getAllByText('原文不可用', { exact: false })).toHaveLength(2);
    const points = screen.getAllByTestId('debate-argument');
    fireEvent.click(within(points[0]!).getByRole('button', { name: '查看论点 #2' }));
    expect(document.activeElement).toBe(points[1]);
    expect(screen.queryByTestId('debate-send')).toBeNull();
  });

  it('可单独引用未回应的用户意见，取消勾选后只提交剩余编号，缺失原文不可选', async () => {
    const fixture = transport(room({ mode: 'debate', debate: { topic: '辩题', pro: 'worker', con: 'other', maxRounds: 1,
      version: 7, phase: 'blocked', inputs: [{ id: 'a', text: '开场' }, { id: 'b', text: '追问' }, { id: 'c', text: '' }],
      arguments: [] } }));
    render(<RoomView client={fixture.client} openTrajectory={vi.fn()} />);
    const inputs = await screen.findAllByTestId('debate-input');
    expect(within(inputs[2]!).queryByRole('checkbox')).toBeNull();
    for (const index of [0, 1, 0]) fireEvent.click(within(inputs[index]!).getByRole('checkbox'));
    fireEvent.click(screen.getByTestId('debate-decision-stop'));
    await waitFor(() => expect(fixture.recorded).toEqual([{ type: 'debateDecision', decision: 'stop', version: 7,
      basis: { note: '', argumentIds: [], inputIds: ['b'] } }]));
  });

  it('辩论到达上限后列出双方未回应的消息编号，保留房间预算入口', async () => {
    const fixture = transport(room({ mode: 'debate', debate: { topic: '辩题', pro: 'worker', con: 'other', maxRounds: 1,
      version: 7, phase: 'waiting', inputs: [{ id: 'a', text: '开场' }, { id: 'b', text: '插话' }, { id: 'c', text: '追问' }],
      arguments: [{ id: 'one', side: 'pro', text: '正方论点', respondsTo: ['a'] },
        { id: 'two', side: 'con', text: '反方回应', respondsTo: ['a', 'b'], parentId: 'one' }] } }));
    render(<RoomView client={fixture.client} openTrajectory={vi.fn()} />);
    expect((await screen.findByTestId('debate-pending-pro')).textContent).toBe('正方未回应 · #2, #3');
    expect(screen.getByTestId('debate-pending-con').textContent).toBe('反方未回应 · #3');
    expect(screen.getByText('已达轮次上限，新增意见仅记录，不再安排发言')).toBeTruthy();
    const warning = screen.getByText('裁决或停止将立即结束辩论，操作不可撤销。');
    const inputs = screen.getAllByTestId('debate-input');
    const points = screen.getAllByTestId('debate-argument');
    expect(warning.compareDocumentPosition(inputs[0]!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const scrollIntoView = vi.fn();
    inputs[1]!.scrollIntoView = scrollIntoView;
    fireEvent.click(within(screen.getByTestId('debate-pending-pro')).getByRole('button', { name: '查看用户消息 #2' }));
    expect(scrollIntoView).toHaveBeenCalledWith({ block: 'center' });
    expect(document.activeElement).toBe(inputs[1]);
    expect(points[0]!.textContent).toContain('后续反驳 #2');
    expect(points[1]!.textContent).not.toContain('后续反驳');
    fireEvent.click(within(points[0]!).getByRole('button', { name: '查看论点 #2' }));
    expect(document.activeElement).toBe(points[1]);
    fireEvent.click(within(points[1]!).getByRole('button', { name: '查看论点 #1' }));
    expect(document.activeElement).toBe(points[0]);
    fireEvent.click(within(points[0]!).getByRole('button', { name: '查看用户消息 #1' }));
    expect(document.activeElement).toBe(inputs[0]);
    expect(inputs[0]!.textContent).toContain('正方回应 #1');
    expect(inputs[0]!.textContent).toContain('反方回应 #2');
    expect(within(inputs[2]!).queryByRole('button')).toBeNull();
    fireEvent.click(within(inputs[1]!).getByRole('button', { name: '查看论点 #2' }));
    expect(document.activeElement).toBe(points[1]);
    fireEvent.click(screen.getByRole('button', { name: '房间设置' }));
    fireEvent.change(screen.getByLabelText('房间总预算'), { target: { value: '200' } });
    fireEvent.click(screen.getByRole('button', { name: '保存预算' }));
    await waitFor(() => expect(fixture.recorded).toEqual([{ type: 'raiseBudget', limit: 200 }]));
    expect(screen.queryByRole('button', { name: '终止全部' })).toBeNull();
  });

  it('攻防树按分支列出完整反驳路径，点击编号跳至发言原文', async () => {
    const fixture = transport(room({ mode: 'debate', debate: { topic: '辩题', pro: 'worker', con: 'other', maxRounds: 2,
      version: 8, phase: 'waiting', inputs: [], arguments: [
        { id: 'a', side: 'pro', text: '立论', respondsTo: [] },
        { id: 'b', side: 'con', text: '质疑', parentId: 'a', respondsTo: [] },
        { id: 'c', side: 'pro', text: '回应', parentId: 'b', respondsTo: [] },
        { id: 'd', side: 'con', text: '追问立论', parentId: 'a', respondsTo: [] },
      ] } }));
    render(<RoomView client={fixture.client} openTrajectory={vi.fn()} />);
    const tree = await screen.findByTestId('debate-tree');
    fireEvent.click(within(tree).getByText('论点攻防树'));
    expect(within(tree).getAllByRole('listitem').map(item => item.firstElementChild?.textContent)).toEqual(['#1 → #2 → #3', '#1 → #4']);
    const cite = within(tree).getAllByRole('button', { name: '引用整条路径' });
    fireEvent.click(cite[1]!);
    fireEvent.click(cite[0]!);
    expect(within(tree).getAllByText('已引用整条路径')).toHaveLength(2);
    expect(screen.getByText(/引用论点/).textContent).toBe('引用论点 · #1, #4, #2, #3');
    fireEvent.click(screen.getByLabelText('作为裁决依据 #1'));
    expect(within(tree).getAllByText('引用整条路径')).toHaveLength(2);
    expect(screen.getByText(/引用论点/).textContent).toBe('引用论点 · #4, #2, #3');
    fireEvent.click(within(tree).getByRole('button', { name: '查看论点 #4' }));
    expect(document.activeElement).toBe(screen.getAllByTestId('debate-argument')[3]);
  });

  it('路径原文不全时禁用整条引用，仍可单选有原文的论点', async () => {
    const fixture = transport(room({ mode: 'debate', debate: { topic: '辩题', pro: 'worker', con: 'other', maxRounds: 1,
      version: 5, phase: 'waiting', inputs: [], arguments: [
        { id: 'a', side: 'pro', text: '', respondsTo: [] },
        { id: 'b', side: 'con', text: '质疑', parentId: 'a', respondsTo: [] },
      ] } }));
    render(<RoomView client={fixture.client} openTrajectory={vi.fn()} />);
    const tree = await screen.findByTestId('debate-tree');
    fireEvent.click(within(tree).getByText('论点攻防树'));
    expect(within(tree).getByText('路径中有原文不可用').hasAttribute('disabled')).toBe(true);
    fireEvent.click(screen.getByLabelText('作为裁决依据 #2'));
    expect(screen.getByText(/引用论点/).textContent).toBe('引用论点 · #2');
  });

  it('发言中断后展示原因并允许用户按版本重试', async () => {
    const fixture = transport(room({ mode: 'debate', debate: { topic: '辩题', pro: 'worker', con: 'other', maxRounds: 2,
      version: 7, phase: 'blocked', reason: 'interrupted', inputs: [], arguments: [] } }));
    render(<RoomView client={fixture.client} openTrajectory={vi.fn()} />);
    expect(await screen.findByText('发言已中断，请重试。')).toBeTruthy();
    fireEvent.change(screen.getByTestId('debate-note'), { target: { value: '尚未决定的理由' } });
    fireEvent.click(screen.getByTestId('debate-decision-retry'));
    await waitFor(() => expect(fixture.recorded).toEqual([{ type: 'debateDecision', decision: 'retry', version: 7 }]));
  });

  it('建房可填写五项高级设置，并和模式设置一起发给 Host', async () => {
    const model = { provider: 'test', model: 'native' };
    const actions: RoomAction[] = [];
    const client = new RoomClient('room', async (_url, init) => {
      const request = JSON.parse(String(init?.body)) as RoomHostRequest;
      if (request.operation === 'changes') return new Response(JSON.stringify({ ok: false,
        error: { code: 'room/setup-required', message: '当前会话尚未配置房间' } }));
      if (request.operation === 'action') actions.push(request.action);
      return new Response(JSON.stringify({ ok: true, value: request.operation === 'query' && request.query.type === 'models' ? [model] : [] }));
    });
    render(<RoomView client={client} nativeModel={model} openTrajectory={vi.fn()} />);
    const selector = await screen.findByLabelText('主控模型');
    await within(selector).findByRole('option', { name: 'test / native' });
    fireEvent.change(screen.getByLabelText('协作模式'), { target: { value: 'supervisor' } });
    fireEvent.change(screen.getByLabelText('执行模式'), { target: { value: 'autonomous' } });
    const depth = screen.getByLabelText<HTMLInputElement>('成员层级上限');
    expect(depth.value).toBe('2');
    const form = screen.getByTestId('multiagent-room-create');
    fireEvent.change(depth, { target: { value: '6' } });
    fireEvent.submit(form);
    expect(screen.getByRole('alert').textContent).toBe('高级设置超出允许范围，请检查输入');
    expect(actions).toEqual([]);
    for (const [label, value] of [['成员层级上限', '4'], ['常驻成员上限（含主控，留空不限）', '7'],
      ['失败重试上限', '5'], ['返工上限', '1'], ['节点超时（分钟）', '45']] as const) {
      fireEvent.change(screen.getByLabelText(label), { target: { value } });
    }
    fireEvent.click(screen.getByRole('button', { name: '创建房间' }));
    await waitFor(() => expect(actions).toEqual([{ type: 'create', settings: { mode: 'supervisor', model,
      budget: { limit: 0, policy: 'alert' },
      config: { executionMode: 'autonomous', maxDepth: 4, maxMembers: 7, retryLimit: 5, reworkLimit: 1, timeoutMinutes: 45 },
    } }]));
  });

  it('已建房间显示生效值，只保存改动的高级设置，并可清空人数上限', async () => {
    const fixture = transport(room({ configSnapshot: { configVersion: 1, maxDepth: 4, maxMembers: 9, timeoutMinutes: 60 } }));
    render(<RoomView client={fixture.client} openTrajectory={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: '房间设置' }));
    const group = within(screen.getByRole('group', { name: '高级设置' }));
    const members = group.getByLabelText<HTMLInputElement>('常驻成员上限（含主控，留空不限）');
    expect(members.value).toBe('9');
    expect(group.getByLabelText<HTMLInputElement>('成员层级上限').value).toBe('4');
    expect(group.getByLabelText<HTMLInputElement>('返工上限').value).toBe('2');
    expect(group.getByLabelText<HTMLInputElement>('失败重试上限').value).toBe('3');
    expect(group.getByLabelText<HTMLInputElement>('节点超时（分钟）').value).toBe('60');
    const save = group.getByRole('button', { name: '保存高级设置' });
    fireEvent.click(save);
    expect(fixture.recorded).toEqual([]);
    fireEvent.change(members, { target: { value: '' } });
    fireEvent.change(group.getByLabelText('节点超时（分钟）'), { target: { value: '20' } });
    fireEvent.click(save);
    await screen.findByText('已保存高级设置');
    expect(fixture.recorded).toEqual([{ type: 'settings', maxMembers: null, timeoutMinutes: 20 }]);
  });

  it.each([room({ status: 'archived' }), room({ mode: 'debate' })])('只读房间展示高级设置但禁用写入', async readOnly => {
    const fixture = transport(readOnly);
    render(<RoomView client={fixture.client} openTrajectory={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: '房间设置' }));
    const group = screen.getByRole<HTMLFieldSetElement>('group', { name: '高级设置' });
    expect(group.disabled).toBe(true);
    expect(within(group).queryByRole('button', { name: '保存高级设置' })).toBeNull();
    expect(fixture.recorded).toEqual([]);
  });

  it.each([['继续讨论', 'continue'], ['结束讨论', 'finish']] as const)('达到圆桌轮次上限时用户可%s', async (label, decision) => {
    const fixture = transport(room({ roundtableWaiting: true }), view => ({ ...view, roundtableWaiting: false }));
    render(<RoomView client={fixture.client} openTrajectory={vi.fn()} surface="roundtable" />);
    const composer = await screen.findByRole('button', { name: '发送' });
    const form = composer.closest('form')!;
    expect(screen.getByTestId('multiagent-room-nav').textContent).toContain('等待轮次决定');
    expect(within(form).getByLabelText<HTMLTextAreaElement>('房间消息').disabled).toBe(true);
    fireEvent.click(within(form).getByRole('button', { name: label }));
    expect(within(form).getByRole<HTMLButtonElement>('button', { name: '继续讨论' }).disabled).toBe(true);
    expect(within(form).getByRole<HTMLButtonElement>('button', { name: '结束讨论' }).disabled).toBe(true);
    await waitFor(() => expect(fixture.recorded).toEqual([{ type: 'roundtableDecision', decision }]));
    await waitFor(() => expect(screen.getByLabelText<HTMLTextAreaElement>('房间消息').disabled).toBe(false));
    expect(screen.queryByRole('button', { name: '结束讨论' })).toBeNull();
  });

  it('保留广播原话，成员筛选通过房间设置记忆', async () => {
    const fixture = transport(room({ timeline: [
      { eventSeq: 1, sourceId: 'room:1', sourceTable: 'session', eventType: 'user/message', actor: 'user',
        timestamp: 1, text: '@成员乙 请先发言', broadcast: true, originalMessageId: 'message' },
      { eventSeq: 2, sourceId: 'worker:2', sourceTable: 'session', eventType: 'assistant/message', actor: 'worker',
        timestamp: 2, agentId: 'worker', role: '专员', text: '乙的观点' },
    ] }), (state, action) => action.type === 'display' && action.memberId ? { ...state, configSnapshot: {
      ...state.configSnapshot, memberVisibility: { [action.memberId]: action.visible ?? true },
    } } : state);
    const draw = () => <RoomView client={fixture.client} openTrajectory={vi.fn()} />;
    const first = render(draw());
    expect(await screen.findByText('@成员乙 请先发言')).toBeTruthy();
    expect(screen.getByText('广播')).toBeTruthy();
    expect(screen.getByText('乙的观点')).toBeTruthy();
    fireEvent.click(screen.getByText('成员消息筛选'));
    fireEvent.click(screen.getByRole('checkbox', { name: '成员乙' }));
    await waitFor(() => expect(screen.queryByText('乙的观点')).toBeNull());
    expect(fixture.recorded).toEqual([{ type: 'display', memberId: 'worker', visible: false }]);
    first.unmount();
    render(draw());
    expect(await screen.findByText('@成员乙 请先发言')).toBeTruthy();
    expect(screen.queryByText('乙的观点')).toBeNull();
    fireEvent.click(screen.getByText('成员消息筛选'));
    expect(screen.getByRole<HTMLInputElement>('checkbox', { name: '成员乙' }).checked).toBe(false);
  });

  it('提供五个抽屉页签，按时间排待审卡，驳回须填意见并立即刷新', async () => {
    const fixture = transport(room({ approvals: [pending('late', 2), pending('early', 1)], pendingApprovalCount: 2 }), (state, action) => {
      if (action.type !== 'reject' || !action.comment) return state;
      const { approvalId, comment } = action;
      return { ...state, pendingApprovalCount: 1, approvals: state.approvals.map(row => row.approvalId === approvalId ?
        { ...row, status: 'rejected', comment } : row) };
    });
    render(<RoomView client={fixture.client} openTrajectory={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: '房间详情' }));
    const tabs = screen.getAllByRole('tab');
    expect(tabs.map(tab => tab.textContent)).toEqual(['成员', '节点图', '任务板', '审批 (2)', '待恢复', '产物库']);
    fireEvent.click(screen.getByRole('tab', { name: '审批 (2)' }));
    const cards = within(screen.getByRole('tabpanel')).getAllByRole('article');
    const first = within(cards[0]!);
    const reject = first.getByRole<HTMLButtonElement>('button', { name: '驳回' });
    expect(reject.disabled).toBe(true);
    fireEvent.change(first.getByLabelText('审批意见'), { target: { value: '请补验收条件' } });
    fireEvent.click(reject);
    await screen.findByRole('tab', { name: '审批 (1)' });
    expect(fixture.recorded).toEqual([{ type: 'reject', approvalId: 'early', runId: 'run', comment: '请补验收条件' }]);
    expect(screen.getByText('请补验收条件', { exact: false })).toBeTruthy();
  });

  it('批准已提交但任务复核失败时立即通知界面刷新，并保留错误码', async () => {
    const client = new RoomClient('room', async () => new Response(JSON.stringify({ ok: false,
      error: { code: 'plan/invalid-tree', message: '负责人不可用' } })));
    const refresh = vi.fn();
    const unsubscribe = client.subscribe(refresh);
    await expect(client.action({ type: 'approve', approvalId: 'card', runId: 'run' })).rejects.toMatchObject({ code: 'plan/invalid-tree' });
    expect(refresh).toHaveBeenCalledTimes(1);
    unsubscribe();
  });

  it('失败计划单列重试入口，不重复审批，卡片区分估算与样本不足', async () => {
    const plan = { planId: 'plan', runId: 'run', planVersion: 1, status: 'approved', materializeStatus: 'failed',
      summary: '待恢复', digest: 'digest', submittedBy: root.agentId, createdAt: 1, submittedAt: 1, content: {},
      publishedTaskIds: [], materializeError: '负责人不可用', canRetryMaterialization: true } as const;
    const fixture = transport(room({ mode: 'supervisor', runs: [{ ...run([]), currentPlanId: plan.planId, planVersion: 1 }],
      configSnapshot: { configVersion: 1, executionMode: 'approval-required' }, approvals: [
      { ...pending('card', 1), subjectId: plan.planId, status: 'approved', plan },
      { ...pending('past', 2), status: 'approved', plan: { ...plan, planId: 'past', estimatedBudget: 152, canRetryMaterialization: false } },
    ] }), state => ({ ...state, approvals: [] }));
    const board = await openTab(fixture.client, '任务板');
    expect(board.getByRole('alert').textContent).toContain('在审批页查看原因并重试');
    expect(board.queryByText(/请先批准/)).toBeNull();
    fireEvent.click(screen.getByRole('tab', { name: '审批' }));
    const panel = within(screen.getByRole('tabpanel'));
    expect(panel.getByText('待重试的计划')).toBeTruthy();
    expect(panel.getByText(/历史样本不足/)).toBeTruthy();
    expect(panel.queryByRole('button', { name: '批准' })).toBeNull();
    fireEvent.click(panel.getByText(/审批历史/));
    expect(panel.getByText(/152 tokens/)).toBeTruthy();
    fireEvent.click(panel.getByRole('button', { name: '重试创建任务' }));
    await waitFor(() => expect(panel.queryByText('待重试的计划')).toBeNull());
    expect(fixture.recorded).toEqual([{ type: 'retryPlanMaterialization', runId: 'run', planId: 'plan' }]);
  });

  it('计划物化中只显示进度，旧驳回仍可从历史查看', async () => {
    const fixture = transport(room({ approvals: [
      { ...pending('new', 3), status: 'approved', plan: { planId: 'new', runId: 'run', planVersion: 2,
        status: 'approved', materializeStatus: 'running', summary: '计划摘要', digest: 'new', submittedBy: root.agentId,
        createdAt: 3, submittedAt: 3, content: { tasks: [{ localId: 'unpublished', title: '尚未发布任务' }] }, publishedTaskIds: [] } },
      { ...pending('old', 2), status: 'rejected', comment: '旧版须补验收条件' },
    ] }));
    const panel = await openTab(fixture.client, '审批');
    expect(panel.getByRole('status').textContent).toContain('正在创建任务');
    expect(panel.queryByText('尚未发布任务')).toBeNull();
    expect(panel.queryByRole('button', { name: '批准' })).toBeNull();
    fireEvent.click(panel.getByText(/审批历史/));
    expect(panel.getByText(/旧版须补验收条件/)).toBeTruthy();
    expect(fixture.recorded).toEqual([]);
  });

  it('预算横幅提供确认、提额和终止，用户确认后刷新并收起', async () => {
    const fixture = transport(room({ budgetAlertState: 'pending_ack' }), (state, action) => action.type === 'acknowledgeBudget' ?
      { ...state, budgetAlertState: 'acknowledged' } : state);
    render(<RoomView client={fixture.client} openTrajectory={vi.fn()} />);
    const banner = await screen.findByRole('region', { name: '房间总预算 预算告警' });
    expect(within(banner).getByRole('button', { name: '提高预算' })).toBeTruthy();
    expect(within(banner).getByRole('button', { name: '终止' })).toBeTruthy();
    fireEvent.click(within(banner).getByRole('button', { name: '确认已知晓' }));
    await waitFor(() => expect(screen.queryByRole('region', { name: '房间总预算 预算告警' })).toBeNull());
    expect(fixture.recorded).toEqual([{ type: 'acknowledgeBudget' }]);
  });

  it('提额提交新上限，终止预算需要确认', async () => {
    const fixture = transport(room({ budgetAlertState: 'pending_ack', tokenUsage: {
      uncachedInputTokens: 50, cacheReadTokens: 40, cacheWriteTokens: 10, outputTokens: 25,
    } }));
    render(<RoomView client={fixture.client} openTrajectory={vi.fn()} />);
    const banner = await screen.findByRole('region', { name: '房间总预算 预算告警' });
    expect(within(banner).getByText('125 / 100 tokens')).toBeTruthy();
    fireEvent.click(within(banner).getByRole('button', { name: '提高预算' }));
    const newLimit = within(banner).getByRole('spinbutton', { name: '新预算' });
    expect(newLimit.getAttribute('min')).toBe('0');
    fireEvent.change(newLimit, { target: { value: '200' } });
    fireEvent.click(within(banner).getByRole('button', { name: '保存预算' }));
    await waitFor(() => expect(fixture.recorded).toEqual([{ type: 'raiseBudget', limit: 200 }]));
    fireEvent.click(within(banner).getByRole('button', { name: '终止' }));
    expect(fixture.recorded).toHaveLength(1);
    fireEvent.click(within(banner).getByRole('button', { name: '确认终止' }));
    await waitFor(() => expect(fixture.recorded).toEqual([{ type: 'raiseBudget', limit: 200 }, { type: 'stopForBudget' }]));
  });

  it('房间预算告警可设为不限，仍保留成员告警', async () => {
    const fixture = transport(room({ budgetAlertState: 'pending_ack', members: [root, {
      ...worker, budget: { limit: 20, policy: 'alert' }, budgetAlertState: 'pending_ack',
    }] }), (state, action) => action.type === 'raiseBudget' && action.limit === 0
      ? { ...state, budget: { ...state.budget, limit: 0 } } : state);
    render(<RoomView client={fixture.client} openTrajectory={vi.fn()} />);
    const banner = await screen.findByRole('region', { name: '房间总预算 预算告警' });
    fireEvent.click(within(banner).getByRole('button', { name: '提高预算' }));
    fireEvent.change(within(banner).getByRole('spinbutton', { name: '新预算' }), { target: { value: '0' } });
    fireEvent.click(within(banner).getByRole('button', { name: '保存预算' }));
    await waitFor(() => expect(screen.queryByRole('region', { name: '房间总预算 预算告警' })).toBeNull());
    expect(screen.getByRole('region', { name: '成员乙 预算告警' })).toBeTruthy();
    expect(fixture.recorded).toEqual([{ type: 'raiseBudget', limit: 0 }]);
  });

  it('归档房间可打开详情，恢复后只启用操作入口', async () => {
    const fixture = transport(room({ status: 'archived' }), (state, action) => action.type === 'restoreRoom' ?
      { ...state, status: 'active' } : state);
    render(<RoomView client={fixture.client} openTrajectory={vi.fn()} />);
    await screen.findByRole('heading', { name: '我的房间' });
    expect(screen.queryByLabelText('房间消息')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '房间详情' }));
    expect(screen.getByRole('tab', { name: '成员' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '新建成员' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '恢复房间' }));
    expect(await screen.findByRole('button', { name: '新建成员' })).toBeTruthy();
    expect(fixture.recorded).toEqual([{ type: 'restoreRoom' }]);
  });

  it('房间设置需要确认才终止全部，并明确保留已送达的消息', async () => {
    const fixture = transport(room());
    render(<RoomView client={fixture.client} openTrajectory={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: '房间设置' }));
    const settings = within(screen.getByRole('region', { name: '房间管理' }));
    fireEvent.click(settings.getByRole('button', { name: '终止全部' }));
    expect(settings.getByText('会终止房间内的运行，保留已经送达的待处理消息。')).toBeTruthy();
    expect(fixture.recorded).toEqual([]);
    fireEvent.click(settings.getByRole('button', { name: '取消' }));
    expect(settings.queryByRole('button', { name: '确认终止全部' })).toBeNull();
    expect(fixture.recorded).toEqual([]);
    fireEvent.click(settings.getByRole('button', { name: '终止全部' }));
    fireEvent.click(settings.getByRole('button', { name: '确认终止全部' }));
    expect(await screen.findByText('房间运行已终止')).toBeTruthy();
    expect(fixture.recorded).toEqual([{ type: 'terminateAll' }]);
  });

  it('清队列只提交给所选成员，同一请求进行中不能重发，失败可重试', async () => {
    const actions: RoomAction[] = [];
    let rejectFirst: (() => void) | undefined;
    const client = new RoomClient('room', async (_path, init) => {
      const request = JSON.parse(String(init?.body)) as RoomHostRequest;
      const ok = (value: unknown) => Response.json({ ok: true, value });
      if (request.operation === 'changes') return ok({ cursor: { generation: 'host', version: 1 }, changed: false });
      if (request.operation === 'query') return ok(request.query.type === 'room' ? room() : []);
      actions.push(request.action);
      if (actions.length === 1) {
        await new Promise<void>(resolve => { rejectFirst = resolve; });
        return Response.json({ ok: false, error: { code: 'room/internal', message: '暂时无法清空队列' } });
      }
      return ok(null);
    });
    render(<RoomView client={client} openTrajectory={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: '房间详情' }));
    const card = within(screen.getByRole('button', { name: worker.name }).closest('article')!);
    fireEvent.click(card.getByRole('button', { name: '清空队列' }));
    expect(card.getByText('会停止该成员并清除其收件箱中待处理的输入。')).toBeTruthy();
    expect(actions).toEqual([]);
    const confirm = card.getByRole<HTMLButtonElement>('button', { name: '确认清空队列' });
    fireEvent.click(confirm);
    expect(confirm.disabled).toBe(true);
    fireEvent.click(confirm);
    expect(actions).toEqual([{ type: 'clearQueue', agentId: worker.agentId }]);
    rejectFirst?.();
    expect((await screen.findByRole('alert')).textContent).toBe('暂时无法清空队列');
    fireEvent.click(confirm);
    expect(await screen.findByText('成员队列已清空')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(actions).toEqual(Array.from({ length: 2 }, () => ({ type: 'clearQueue', agentId: worker.agentId })));
    expect(screen.getByTestId('multiagent-room-nav').textContent).toContain('2 人');
  });

  it('成员归档后仍能查看详情和原会话，恢复后仍在常驻名单之外', async () => {
    const archivedWorker = { ...worker, inRoster: false, status: 'archived' } as const;
    const fixture = transport(room(), (state, action) => {
      if (action.type === 'archiveMember') return { ...state, members: [root], inactiveMembers: [archivedWorker] };
      if (action.type === 'restoreMember') return { ...state, inactiveMembers: [{ ...archivedWorker, status: 'active' }] };
      return state;
    });
    const openTrajectory = vi.fn();
    render(<RoomView client={fixture.client} openTrajectory={openTrajectory} />);
    fireEvent.click(await screen.findByRole('button', { name: '房间详情' }));
    const rootCard = within(screen.getByRole('button', { name: root.name }).closest('article')!);
    expect(rootCard.queryByRole('button', { name: '归档成员' })).toBeNull();
    const workerCard = within(screen.getByRole('button', { name: worker.name }).closest('article')!);
    fireEvent.click(workerCard.getByRole('button', { name: '归档成员' }));
    expect(fixture.recorded).toEqual([]);
    fireEvent.click(workerCard.getByRole('button', { name: '确认归档成员' }));
    const archived = within(await screen.findByRole('region', { name: '已归档成员' }));
    expect(archived.getByText(/ · 已归档 · /)).toBeTruthy();
    expect(archived.queryByRole('button', { name: '清空队列' })).toBeNull();
    expect(archived.queryByRole('button', { name: '移除成员' })).toBeNull();
    fireEvent.click(archived.getByRole('button', { name: worker.name }));
    const detail = within(screen.getByRole('complementary', { name: '成员详情' }));
    expect(detail.getByRole('heading', { name: worker.name })).toBeTruthy();
    expect(detail.queryByLabelText('发消息给成员')).toBeNull();
    fireEvent.click(detail.getByRole('button', { name: '关闭成员详情' }));
    fireEvent.click(archived.getByRole('button', { name: '打开会话' }));
    expect(openTrajectory).toHaveBeenCalledWith({ agentId: worker.agentId, sessionId: worker.sessionId });
    expect(screen.getByTestId('multiagent-room-nav').textContent).toContain('1 人');
    fireEvent.click(archived.getByRole('button', { name: '恢复成员' }));
    expect(archived.getByText('恢复成员可重新打开会话，成员仍在常驻名单之外。')).toBeTruthy();
    fireEvent.click(archived.getByRole('button', { name: '确认恢复成员' }));
    const outsideRoster = within(await screen.findByRole('region', { name: '名单外成员' }));
    expect(outsideRoster.getByRole('button', { name: worker.name })).toBeTruthy();
    expect(outsideRoster.getByRole('button', { name: '打开会话' })).toBeTruthy();
    expect(screen.queryByRole('region', { name: '已归档成员' })).toBeNull();
    expect(screen.getByTestId('multiagent-room-nav').textContent).toContain('1 人');
    expect(fixture.recorded).toEqual([
      { type: 'archiveMember', agentId: worker.agentId }, { type: 'restoreMember', agentId: worker.agentId },
    ]);
  });

  it('整个房间归档时只显示整房恢复，正式恢复后重新使用原名单', async () => {
    const archivedMembers = [root, worker].map(member => ({ ...member, inRoster: false, status: 'archived' as const }));
    const initial = room({ status: 'archived', members: [], inactiveMembers: archivedMembers });
    const fixture = transport(initial, (state, action) => action.type === 'restoreRoom' ? room() : state);
    render(<RoomView client={fixture.client} openTrajectory={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: '房间设置' }));
    expect(screen.queryByRole('button', { name: '终止全部' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '房间详情' }));
    const archived = within(screen.getByRole('region', { name: '已归档成员' }));
    expect(archived.getByRole('button', { name: worker.name })).toBeTruthy();
    expect(archived.queryByRole('button', { name: '恢复成员' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '恢复房间' }));
    expect(await screen.findByRole('button', { name: '新建成员' })).toBeTruthy();
    expect(screen.getByRole('button', { name: worker.name })).toBeTruthy();
    expect(screen.queryByRole('region', { name: '已归档成员' })).toBeNull();
    expect(fixture.recorded).toEqual([{ type: 'restoreRoom' }]);
  });

  it('待恢复任务与挂起消息可互跳，未知副作用保留核验证据', async () => {
    const safe = { runId: 'run', subjectType: 'task', subjectId: 'safe', attempt: 1 } as const;
    const unknown = { ...safe, subjectId: 'check' };
    const item = { execution: safe, status: 'needs_review', title: '安全任务', checkpoints: [], interrupts: [], artifacts: [],
      messageIds: [], pendingApprovalIds: [] } as const;
    const fixture = transport(room({ pendingRecoveryCount: 3, recovery: [{ runId: 'run', mode: 'supervisor',
      status: 'needs_review', canContinue: [item], needsReview: [{ ...item, title: '未知任务', execution: unknown,
        reviewReason: 'tool_outcome_unknown', messageIds: ['message'] }], messages: [{ messageId: 'message',
        contentRef: 'message', from: 'room', to: 'worker', kind: 'task_assign', status: 'suspended', createdAt: 1,
        sequenceNo: 1, attempt: 1, executions: [unknown], canResume: true, canDiscard: true }] }] }));
    render(<RoomView client={fixture.client} openTrajectory={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: '房间详情' }));
    fireEvent.click(screen.getByRole('tab', { name: '待恢复 (3)' }));
    expect(screen.getByText('可一键继续')).toBeTruthy();
    expect(screen.getByText('需逐条核验')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /未知任务/ }));
    expect(screen.getByText(/工具结果未知/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /查看消息/ }));
    fireEvent.click(screen.getByRole('button', { name: /查看关联执行/ }));
    expect(screen.getByRole('button', { name: /未知任务/ }).getAttribute('aria-expanded')).toBe('true');
    expect(fixture.recorded).toEqual([]);
  });
});

describe('原生会话中的自由圆桌', () => {
  const trajectory = { agentId: worker.agentId, sessionId: worker.sessionId, eventSeq: 2 };
  const timeline: RoomReadView['timeline'] = [
    { eventSeq: 1, sourceId: 'room:1', sourceTable: 'session', eventType: 'user/message', actor: 'user',
      timestamp: 1, text: '@成员乙 请先发言', broadcast: true, originalMessageId: 'message' },
    { eventSeq: 2, sourceId: 'worker:2', sourceTable: 'session', eventType: 'assistant/message', actor: 'worker',
      timestamp: 2, agentId: worker.agentId, role: '专员', text: '乙的观点', trajectory },
    { eventSeq: 3, sourceId: 'run', sourceTable: 'runs', eventType: 'run/running', actor: 'system', timestamp: 3 },
  ];

  it('主区域按账本顺序显示广播与成员发言，可查看事件和跳转原生会话', async () => {
    const fixture = transport(room({ timeline }));
    const openTrajectory = vi.fn();
    render(<RoomView client={fixture.client} openTrajectory={openTrajectory} surface="roundtable" />);
    const items = within(await screen.findByRole('region', { name: '房间时间线' })).getAllByRole('listitem');
    expect(items).toHaveLength(2);
    expect(within(items[0]!).getByText('@成员乙 请先发言')).toBeTruthy();
    expect(within(items[0]!).getByText('广播')).toBeTruthy();
    expect(within(items[1]!).getByText(worker.name)).toBeTruthy();
    expect(within(items[1]!).getByText('专员')).toBeTruthy();
    expect(within(items[1]!).getByText('乙的观点')).toBeTruthy();
    expect(screen.queryByRole('heading', { name: '我的房间' })).toBeNull();
    fireEvent.click(within(items[1]!).getByRole('button', { name: '原生轨迹' }));
    expect(openTrajectory).toHaveBeenCalledExactlyOnceWith(trajectory);
    const events = screen.getByRole('checkbox', { name: '显示房间事件' });
    fireEvent.click(events);
    expect(screen.getByText('run/running')).toBeTruthy();
    fireEvent.click(events);
    expect(screen.queryByText('run/running')).toBeNull();
    expect(fixture.recorded).toEqual([]);
  });

  it('圆桌聊天主视图直接展示主持人与成员的发言', async () => {
    const fixture = transport(room({ timeline: [
      { eventSeq: 1, sourceId: 'room:1', sourceTable: 'session', eventType: 'assistant/message', actor: 'room',
        timestamp: 1, agentId: 'room', role: '主持', text: '主持人的串场' },
      { eventSeq: 2, sourceId: 'worker:2', sourceTable: 'session', eventType: 'assistant/message', actor: 'worker',
        timestamp: 2, agentId: 'worker', role: '专员', text: '成员的观点' },
    ] }));
    render(<RoomView client={fixture.client} openTrajectory={vi.fn()} surface="roundtable" />);
    const region = within(await screen.findByRole('region', { name: '房间时间线' }));
    expect(region.getByText('主持人的串场')).toBeTruthy();
    expect(region.getByText('成员的观点')).toBeTruthy();
    expect(region.getAllByRole('listitem')).toHaveLength(2);
    expect(screen.getByTestId('multiagent-room-chat')).toBeTruthy();
  });

  it.each(['sidebar', 'roundtable'] as const)('%s 时间线隐藏工具过程并把原 Markdown 交给宿主', async surface => {
    const markdown = '| 方案 | 结论 |\n| --- | --- |\n| 甲 | **通过** |';
    const fixture = transport(room({ timeline: [
      ...timeline.map(event => event.eventType === 'assistant/message' ? { ...event, text: markdown } : event),
      { eventSeq: 4, sourceId: 'worker:4', sourceTable: 'session', eventType: 'tool/result', actor: 'worker',
        timestamp: 4, agentId: worker.agentId, text: '插件原始输出' },
      { eventSeq: 5, sourceId: 'worker:5', sourceTable: 'session', eventType: 'assistant/message', actor: 'worker',
        timestamp: 5, agentId: worker.agentId, text: ' \n ' },
    ] }));
    const renderMessage = vi.fn((_text: string) => <p>宿主渲染的 Markdown</p>);
    render(<RoomView client={fixture.client} openTrajectory={vi.fn()} surface={surface} renderMessage={renderMessage} />);
    const region = within(await screen.findByRole('region', { name: '房间时间线' }));
    expect(region.getByText('宿主渲染的 Markdown')).toBeTruthy();
    expect(region.getByText('@成员乙 请先发言')).toBeTruthy();
    expect(region.getAllByRole('listitem')).toHaveLength(2);
    expect(renderMessage).toHaveBeenCalledExactlyOnceWith(markdown);
    fireEvent.click(screen.getByRole('checkbox', { name: '显示房间事件' }));
    expect(region.getAllByRole('listitem')).toHaveLength(3);
    expect(region.getByText('run/running')).toBeTruthy();
    expect(region.queryByText('插件原始输出')).toBeNull();
  });

  it.each(['running', 'waiting_input', 'idle'] as const)('以原生会话活动 %s 显示圆桌状态', async activity => {
    const { client } = transport(room({
      members: [{ ...root, activity: 'idle' }, { ...worker, activity }],
      runs: [{ ...run([]), mode: 'roundtable' }],
    }));
    render(<RoomView client={client} openTrajectory={vi.fn()} surface="roundtable" />);
    const label = { running: '运行中', waiting_input: '等待输入', idle: '空闲' }[activity];
    expect((await screen.findByTestId('multiagent-room-nav')).textContent).toBe(`自由圆桌 · 经典轮转 · 2 人 · ${label}`);
  });

  it('沿用房间成员筛选和原有聊天动作', async () => {
    const fixture = transport(room({ timeline }), (state, action) => action.type === 'display' && action.memberId
      ? { ...state, configSnapshot: { ...state.configSnapshot, memberVisibility: { [action.memberId]: action.visible ?? true } } }
      : state);
    render(<RoomView client={fixture.client} openTrajectory={vi.fn()} surface="roundtable" />);
    fireEvent.click(await screen.findByText('成员消息筛选'));
    expect(screen.queryByText('只看主控')).toBeNull();
    expect(screen.getByRole<HTMLInputElement>('checkbox', { name: worker.name }).disabled).toBe(false);
    fireEvent.click(screen.getByRole('checkbox', { name: worker.name }));
    await waitFor(() => expect(screen.queryByText('乙的观点')).toBeNull());
    expect(screen.getByText('@成员乙 请先发言')).toBeTruthy();
    const composer = screen.getByRole<HTMLTextAreaElement>('textbox', { name: '房间消息' });
    fireEvent.change(composer, { target: { value: '  请继续讨论  ' } });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    await waitFor(() => expect(composer.value).toBe(''));
    expect(fixture.recorded).toEqual([
      { type: 'display', memberId: worker.agentId, visible: false },
      { type: 'chat', agentId: root.agentId, text: '请继续讨论' },
    ]);
  });

  it.each(['supervisor', 'pipeline', 'debate'] as const)('协作模式 %s 显示提示并保留原生输入区', async mode => {
    const { client } = transport(room({ mode, timeline }));
    render(<RoomView client={client} openTrajectory={vi.fn()} surface="roundtable" />);
    expect(await screen.findByText('此视图仅用于自由圆桌房间')).toBeTruthy();
    expect(screen.getByTestId('multiagent-roundtable-view').hasAttribute('data-room-composer')).toBe(false);
    expect(screen.queryByText('乙的观点')).toBeNull();
    expect(screen.queryByLabelText('房间消息')).toBeNull();
  });

  it('从加载转为尚未建房的提示，可单独显示 Host 权限错误', async () => {
    const setup = new RoomClient('room', async () => new Response(JSON.stringify({ ok: false,
      error: { code: 'room/setup-required', message: '当前会话尚未配置房间' } })));
    const forbidden = new RoomClient('other', async () => new Response(JSON.stringify({ ok: false,
      error: { code: 'room/forbidden', message: '无权访问' } }), { status: 403 }));
    const view = render(<RoomView client={setup} openTrajectory={vi.fn()} surface="roundtable" />);
    expect(screen.getByRole('status').textContent).toBe('正在读取房间');
    expect(await screen.findByText('请在房间侧栏创建自由圆桌房间')).toBeTruthy();
    expect(screen.queryByTestId('multiagent-room-create')).toBeNull();
    view.rerender(<RoomView client={forbidden} openTrajectory={vi.fn()} surface="roundtable" />);
    expect(await screen.findByRole('alert')).toBeTruthy();
  });

  it('归档的圆桌仍可查看历史，发送入口关闭', async () => {
    const fixture = transport(room({ timeline, status: 'archived' }));
    render(<RoomView client={fixture.client} openTrajectory={vi.fn()} surface="roundtable" />);
    expect(await screen.findByText('乙的观点')).toBeTruthy();
    expect(screen.getByRole('button', { name: '恢复房间' })).toBeTruthy();
    expect(screen.queryByLabelText('房间消息')).toBeNull();
    expect(screen.getByTestId('multiagent-roundtable-view').hasAttribute('data-room-composer')).toBe(true);
    expect(fixture.recorded).toEqual([]);
  });
});

function task(taskId: string, title: string, status: RoomTaskTreeView['status'], waitingForApproval = false): RoomTaskTreeView {
  const pendingApprovalIds = waitingForApproval ? ['gate'] : [];
  return { roomId: 'room', runId: 'run', taskId, title, status, taskVersion: 1, attempt: 1, retryCount: 0, reworkCount: 0,
    objective: '完成任务', acceptance: [], writeScope: [], dependsOn: [], priority: 'normal', createdBy: 'room', createdAt: 1, updatedAt: 1,
    waitingForApproval, pendingApprovalIds, approvalIds: [], artifacts: [], children: [],
    executionRef: { runId: 'run', subjectType: 'task', subjectId: taskId, attempt: 1 } };
}

function run(tasks: readonly RoomTaskTreeView[], status: RoomRunDetailView['status'] = 'running'): RoomRunDetailView {
  return { roomId: 'room', runId: 'run', mode: 'supervisor', status, activeGateCount: 0, configVersion: 1, planVersion: 0,
    updatedAt: 1, tasks, taskTree: tasks };
}

async function openTab(client: RoomClient, name: string | RegExp) {
  render(<RoomView client={client} openTrajectory={vi.fn()} />);
  fireEvent.click(await screen.findByRole('button', { name: '房间详情' }));
  fireEvent.click(screen.getByRole('tab', { name }));
  return within(screen.getByRole('tabpanel'));
}

describe('节点、任务与恢复操作', () => {
  it('节点与详情沿用同一实例的交接开关，终点禁用', async () => {
    const node = (member: RoomMemberView, canSetExitGate: boolean): RoomNodeView => ({ ...member,
      waitingForApproval: false, failed: false, needsReview: false, pendingApprovalIds: [], executions: [], canSetExitGate });
    const fixture = transport(room({ nodes: [node(root, true), node(worker, false)] }), (state, action) => action.type === 'exitGate'
      ? { ...state, nodes: state.nodes.map(item => item.agentId === action.agentId ? { ...item, exitGate: action.exitGate } : item) }
      : state);
    const panel = await openTab(fixture.client, '节点图');
    const gateFor = (name: string) => {
      const card = panel.getByRole('button', { name }).closest('article')!;
      return within(card).getByRole<HTMLInputElement>('checkbox', { name: '节点交接审批' });
    };
    const upstream = gateFor(root.name);
    const terminal = gateFor(worker.name);
    expect(upstream.checked).toBe(false);
    expect(terminal.disabled).toBe(true);
    fireEvent.click(upstream);
    await waitFor(() => expect(upstream.checked).toBe(true));
    fireEvent.click(panel.getByRole('button', { name: root.name }));
    const detail = within(screen.getByRole('complementary', { name: '成员详情' }));
    const detailGate = detail.getByRole<HTMLInputElement>('checkbox', { name: '节点交接审批' });
    expect(detailGate.checked).toBe(true);
    fireEvent.click(detailGate);
    await waitFor(() => expect(detailGate.checked).toBe(false));
    expect(upstream.checked).toBe(false);
    expect(fixture.recorded).toEqual([
      { type: 'exitGate', agentId: root.agentId, exitGate: 'user' },
      { type: 'exitGate', agentId: root.agentId, exitGate: 'none' },
    ]);
  });

  it('任务板分开呈现并筛选等待回复与等待审批', async () => {
    const reply = task('reply', '等回复任务', 'awaiting_reply');
    const gate = task('approval', '等放行任务', 'blocked', true);
    const fixture = transport(room({ mode: 'supervisor', runs: [run([reply, gate])] }));
    const panel = await openTab(fixture.client, '任务板');
    expect(panel.getByText(/等回复任务/).textContent).toContain('等待回复');
    expect(panel.getByText(/等放行任务/).textContent).toContain('等待审批');
    fireEvent.change(panel.getByLabelText('筛选状态'), { target: { value: 'awaiting_reply' } });
    expect(panel.getByText(/等回复任务/)).toBeTruthy();
    expect(panel.queryByText(/等放行任务/)).toBeNull();
    fireEvent.change(panel.getByLabelText('筛选状态'), { target: { value: 'waiting_approval' } });
    expect(panel.getByText(/等放行任务/)).toBeTruthy();
    expect(panel.queryByText(/等回复任务/)).toBeNull();
  });

  it('打开汇报读取原消息与返工请求，并刷新列表已读状态', async () => {
    const report: RoomReportView = { reportId: 'message', messageId: 'message', roomId: 'room', runId: 'run',
      fromAgentId: worker.agentId, toAgentId: root.agentId, summary: '完成汇报摘要', createdAt: 1, hasReworkRequest: true };
    const read = { ...report, readAt: 2, readBy: 'user' };
    const fixture = transport(room({ reports: [report] }),
      (state, action) => action.type === 'openReport' ? { ...state, reports: [read] } : state,
      (_state, action) => action.type === 'openReport' ? { report: read, content: '原消息完整正文', reworkRequest: { reason: '补测边界' } } : null);
    const panel = await openTab(fixture.client, '任务板');
    expect(panel.getByText(/未读/)).toBeTruthy();
    fireEvent.click(panel.getByRole('button', { name: report.summary }));
    expect(await panel.findByText('原消息完整正文')).toBeTruthy();
    expect(panel.getByText(/补测边界/)).toBeTruthy();
    await panel.findByText(/已读/);
    expect(panel.queryByText(/未读/)).toBeNull();
    expect(fixture.recorded).toEqual([{ type: 'openReport', reportId: report.reportId }]);
  });

  it('一键继续只提交运行级继续，未知副作用保留逐条核验', async () => {
    const one = (subjectId: string, title: string): RoomRecoveryExecutionView => ({
      execution: { runId: 'run', subjectType: 'task', subjectId, attempt: 1 }, title, status: 'needs_review',
      checkpoints: [], interrupts: [], artifacts: [], messageIds: [], pendingApprovalIds: [],
    });
    const safe = one('safe', '安全任务');
    const common = { roomId: 'room', agentId: 'worker', turnSeq: 7, createdAt: 1 };
    const unknown: RoomRecoveryExecutionView = { ...one('unknown', '待核验任务'), reviewReason: 'tool_outcome_unknown', interrupts: [
      { ...common, interruptId: '1', toolCallId: 'write', outcome: 'unknown' },
      { ...common, interruptId: '2', toolCallId: 'notify', outcome: 'known', resolution: 'TOOL_NOT_STARTED' },
    ] };
    const group = { runId: 'run', mode: 'supervisor', status: 'needs_review', canContinue: [safe], needsReview: [unknown], messages: [] } as const;
    const fixture = transport(room({ recovery: [group], pendingRecoveryCount: 2 }), (state, action) =>
      action.type === 'recover' && action.action.type === 'continue' && action.action.subjectId === undefined
        ? { ...state, recovery: [{ ...group, canContinue: [] }], pendingRecoveryCount: 1 } : state);
    const panel = await openTab(fixture.client, /待恢复/);
    fireEvent.click(panel.getByRole('button', { name: '一键继续' }));
    await waitFor(() => expect(panel.queryByRole('button', { name: '一键继续' })).toBeNull());
    expect(panel.queryByText(/安全任务/)).toBeNull();
    fireEvent.click(panel.getByRole('button', { name: /待核验任务/ }));
    expect(panel.getByText(/工具结果未知/)).toBeTruthy();
    expect(panel.queryByRole('button', { name: '继续执行' })).toBeNull();
    expect(panel.getByText('notify').parentElement?.textContent).toContain('工具未开始');
    expect(panel.getByText('write').parentElement?.textContent).toContain('TOOL_OUTCOME_UNKNOWN');
    fireEvent.click(panel.getByRole('button', { name: '跳过' }));
    const confirm = panel.getByRole('button', { name: '确认' });
    expect(confirm.hasAttribute('disabled')).toBe(true);
    fireEvent.click(panel.getByLabelText('已核验工具副作用'));
    expect(confirm.hasAttribute('disabled')).toBe(false);
    expect(fixture.recorded).toEqual([{ type: 'recover', runId: 'run', action: { type: 'continue' } }]);
  });

  it('已结项任务携带当前执行次数与原因发起返工', async () => {
    const delivered = task('delivered', '已交付任务', 'completed');
    const fixture = transport(room({ mode: 'supervisor', runs: [run([delivered], 'completed')] }));
    const panel = await openTab(fixture.client, '任务板');
    const summary = panel.getByText(/已交付任务/);
    const card = summary.closest('details')!;
    card.open = true;
    const controls = within(card);
    fireEvent.click(controls.getByRole('button', { name: '发起返工' }));
    fireEvent.change(controls.getByLabelText('返工原因'), { target: { value: '补充验收条件' } });
    fireEvent.click(controls.getByRole('button', { name: '提交返工' }));
    await waitFor(() => expect(fixture.recorded).toEqual([
      { type: 'rework', runId: 'run', taskId: delivered.taskId, attempt: delivered.attempt, reason: '补充验收条件' },
    ]));
  });
});

function settingsClient(roomId: string, query: (request: RoomQuery) => unknown, apply?: (action: RoomAction) => unknown) {
  const actions: RoomAction[] = [];
  const client = new RoomClient(roomId, async (_path, init) => {
    const request = JSON.parse(String(init?.body)) as RoomHostRequest;
    expect(request.roomId).toBe(roomId);
    let value: unknown = null;
    if (request.operation === 'query') value = query(request.query);
    else if (request.operation === 'action') {
      actions.push(request.action);
      value = apply?.(request.action) ?? null;
    }
    return new Response(JSON.stringify({ ok: true, value }));
  });
  return { client, actions };
}

function clickButton(name: string) {
  fireEvent.click(screen.getByRole('button', { name }));
}

function enter(label: string, value: string) {
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
}

function inspectTemplate(summary: HTMLElement) {
  const card = summary.closest('details')!;
  card.open = true;
  return within(card);
}

describe('成员配置与模板库', () => {
  it('显示宿主返回的 L0–L4 文本、排序和 token 估算，只保存 L2 并标注下一轮生效', async () => {
    const view = room({ mode: 'supervisor' });
    const worker = view.members.find(member => member.parentAgentId)!;
    let rolePrompt = '初始角色';
    const orders = [-900, 10, 20, 100, 101];
    const fixture = settingsClient(view.roomId, query => {
      if (query.type === 'models') return [{ provider: worker.provider, model: worker.model }];
      expect(query).toEqual({ type: 'memberSettings', agentId: worker.agentId });
      return { provider: worker.provider, model: worker.model, tools: {}, skills: [], promptProfile: { rolePrompt },
        prompt: orders.map((order, index) => ({ layer: `L${index}`, order, estimatedTokens: 23 + index,
          text: index === 2 ? rolePrompt : `宿主 L${index} 文本` })) };
    }, action => {
      if (action.type === 'configureMember' && action.input.rolePrompt !== undefined) rolePrompt = action.input.rolePrompt;
    });
    render(<AgentDetailDrawer room={view} agentId={worker.agentId} client={fixture.client} readOnly={false}
      onClose={vi.fn()} openTrajectory={vi.fn()} />);
    const heading = await screen.findByRole('heading', { name: '分层提示词' });
    const editor = within(heading.closest('section')!);
    const summaries = [...heading.closest('section')!.querySelectorAll('summary')];
    expect(summaries.map(summary => summary.textContent?.match(/^L\d/u)?.[0])).toEqual(['L0', 'L1', 'L2', 'L3', 'L4']);
    for (const [index, order] of orders.entries()) {
      expect(summaries[index]!.textContent).toContain(`顺序 ${order} · 估算 token ${23 + index}`);
      expect(within(summaries[index]!.parentElement!).getByText(index === 2 ? rolePrompt : `宿主 L${index} 文本`)).toBeTruthy();
    }
    expect(editor.getAllByRole('textbox')).toEqual([editor.getByRole('textbox', { name: '编辑 L2 角色提示词' })]);
    expect(editor.getByText('提示词修改从下一轮生效')).toBeTruthy();
    enter('编辑 L2 角色提示词', '新版角色');
    clickButton('保存角色提示词');
    await editor.findByText('新版角色', { selector: 'pre' });
    expect(fixture.actions).toEqual([{ type: 'configureMember', agentId: worker.agentId, input: { rolePrompt: '新版角色', expectedPromptVersion: 1 } }]);
  });

  function labFixture() {
    const history: { version: number; rolePrompt: string; restoredFrom?: number }[] = [
      { version: 1, rolePrompt: '原版' }, { version: 2, rolePrompt: '现版' },
    ];
    const steps = vi.fn(() => ({ steps: [{ id: 's1', label: '第一步', text: '原始输入' },
      { id: 's2', label: '第二步', text: '检查 artifact:2' }] }));
    const fixture = settingsClient('room', query => {
      if (query.type === 'models') return [{ provider: worker.provider, model: worker.model }];
      if (query.type === 'experimentSteps') return steps();
      return { provider: worker.provider, model: worker.model, tools: {}, skills: [], promptHistory: history,
        promptProfile: { rolePrompt: history.at(-1)!.rolePrompt }, prompt: [] };
    }, action => {
      if (action.type === 'experiment') {
        if (action.prompts[0] === '失败') throw new RoomClientError('room/conflict', '步骤已变化');
        return { provider: 'host', model: 'actual', results: action.prompts.map(text => ({ text: `结果-${text}`, tokens: 17 })) };
      }
      if (action.type === 'configureMember' && action.input.restorePromptVersion === 1) {
        history.push({ version: 3, rolePrompt: '原版', restoredFrom: 1 });
      }
    });
    const panel = (view = room(), readOnly = false) => <AgentDetailDrawer room={view} agentId={worker.agentId}
      client={fixture.client} readOnly={readOnly} onClose={vi.fn()} openTrajectory={vi.fn()} />;
    return { ...fixture, panel, steps, history };
  }

  it('实验台按需读取输入，单步和 A/B 仅提交步骤标识和 L2，关闭清除结果', async () => {
    const { panel, steps, actions } = labFixture();
    render(panel());
    const toggle = await screen.findByRole('button', { name: '提示词实验台' });
    expect(steps).not.toHaveBeenCalled();
    fireEvent.click(toggle);
    expect((await screen.findByLabelText('输入预览')).textContent).toBe('原始输入');
    enter('实验步骤', 's2');
    expect(screen.getByLabelText('输入预览').textContent).toBe('检查 artifact:2');
    clickButton('单步重跑');
    expect(toggle.hasAttribute('disabled')).toBe(true);
    expect((await screen.findByLabelText('输出 A')).textContent).toBe('结果-现版');
    expect(screen.queryByLabelText('输出 B')).toBeNull();
    enter('提示词 B', '现版');
    expect(screen.getByText('请使用两版不同的提示词进行对比。')).toBeTruthy();
    expect(screen.getByText('A/B 对比').hasAttribute('disabled')).toBe(true);
    enter('历史版本', '1');
    clickButton('将所选版本填入 B');
    enter('提示词 A', '测试版');
    clickButton('A/B 对比');
    expect((await screen.findByLabelText('输出 B')).textContent).toBe('结果-原版');
    expect(screen.getByLabelText('输出 A').textContent).toBe('结果-测试版');
    expect(screen.getAllByText(/17 token/)).toHaveLength(2);
    expect(screen.getByText(/host \/ actual/)).toBeTruthy();
    const base = { type: 'experiment', agentId: worker.agentId, stepId: 's2', expectedPromptVersion: 2 };
    expect(actions).toEqual([{ ...base, prompts: ['现版'] }, { ...base, prompts: ['测试版', '原版'] }]);
    enter('提示词 A', '失败');
    clickButton('单步重跑');
    await screen.findByText('步骤已变化');
    expect(screen.queryByLabelText('输出 A')).toBeNull();
    enter('提示词 A', '再试');
    clickButton('单步重跑');
    await screen.findByLabelText('输出 A');
    fireEvent.click(toggle);
    fireEvent.click(toggle);
    await screen.findByLabelText('输入预览');
    expect(screen.queryByLabelText('输出 A')).toBeNull();
  }, 30000);

  it('实验台回滚先确认再只提交两个版本号，刷新后可见来源', async () => {
    const { panel, actions } = labFixture();
    render(panel());
    fireEvent.click(await screen.findByRole('button', { name: '提示词实验台' }));
    enter('历史版本', '1');
    clickButton('回滚到此版本');
    expect(actions).toHaveLength(0);
    expect(screen.getByText('使用 v1 创建 v3，从下一轮生效。')).toBeTruthy();
    clickButton('确认回滚');
    await screen.findByText('当前版本 v3');
    expect(screen.getByText(/回滚自 v1/)).toBeTruthy();
    expect(actions).toEqual([{ type: 'configureMember', agentId: worker.agentId,
      input: { expectedPromptVersion: 2, restorePromptVersion: 1 } }]);
  });

  it('并发更新后保留草稿，阻止覆盖、过期回滚及实验', async () => {
    const { panel, history, actions } = labFixture();
    const { rerender } = render(panel());
    fireEvent.click(await screen.findByRole('button', { name: '提示词实验台' }));
    await screen.findByLabelText('输入预览');
    enter('编辑 L2 角色提示词', '未保存');
    enter('提示词 B', '实验草稿');
    enter('历史版本', '1');
    clickButton('回滚到此版本');
    history.push({ version: 3, rolePrompt: '远端新版' });
    rerender(panel(room({ lastEventSeq: 1 })));
    await screen.findByText('当前版本 v3');
    expect(screen.getByDisplayValue('未保存')).toBeTruthy();
    expect(screen.getByDisplayValue('实验草稿')).toBeTruthy();
    expect(screen.queryByText('确认回滚')).toBeNull();
    clickButton('保存角色提示词');
    clickButton('A/B 对比');
    expect(actions).toHaveLength(0);
    clickButton('载入最新版本');
    clickButton('重置实验提示词');
    expect(screen.getAllByDisplayValue('远端新版')).toHaveLength(2);
  }, 30000);

  it('只读和辩论成员不提供实验操作或读取实验步骤', async () => {
    const { panel, steps } = labFixture();
    const { rerender } = render(panel(room(), true));
    await screen.findByText('分层提示词');
    expect(screen.queryByText('提示词实验台')).toBeNull();
    rerender(panel(room({ mode: 'debate' })));
    expect(screen.queryByText('提示词实验台')).toBeNull();
    expect(steps).not.toHaveBeenCalled();
  });

  it('在内置模板保持只读时创建、编辑和确认删除工作区模板', async () => {
    const view = room();
    const builtin = { kind: 'role', templateId: 'architect', name: '内置架构师', version: 1, source: 'builtin',
      role: { role: '架构师', rolePrompt: '设计系统' } };
    let userTemplate: JsonObject | undefined;
    const fixture = settingsClient(view.roomId, () => userTemplate ? [builtin, userTemplate] : [builtin], action => {
      if (action.type === 'saveTemplate') userTemplate = { ...action.input, version: (action.expectedVersion ?? 0) + 1, source: 'workspace' };
      if (action.type === 'deleteTemplate') userTemplate = undefined;
    });
    render(<TemplateLibrary room={view} client={fixture.client} readOnly={false} />);
    const builtinCard = inspectTemplate(await screen.findByText('内置架构师 · 内置只读 · v1'));
    expect(builtinCard.queryByRole('button', { name: '编辑模板' })).toBeNull();
    expect(builtinCard.queryByRole('button', { name: '删除模板' })).toBeNull();

    clickButton('新建用户模板');
    const role = { role: '校对', rolePrompt: '核对引用' };
    enter('模板标识', 'proofread');
    enter('模板名称', '校对模板');
    enter('模板配置（JSON）', JSON.stringify({ role }));
    clickButton('保存用户模板');
    const createdInput = { kind: 'role', templateId: 'proofread', name: '校对模板', role };
    const created = inspectTemplate(await screen.findByText('校对模板 · 工作区模板 · v1'));
    expect(fixture.actions).toEqual([{ type: 'saveTemplate', input: createdInput }]);
    fireEvent.click(created.getByRole('button', { name: '编辑模板' }));
    enter('模板名称', '新版校对模板');
    clickButton('保存用户模板');
    const updated = inspectTemplate(await screen.findByText('新版校对模板 · 工作区模板 · v2'));
    expect(fixture.actions.at(-1)).toEqual({ type: 'saveTemplate', expectedVersion: 1, input: { ...createdInput, name: '新版校对模板' } });
    fireEvent.click(updated.getByRole('button', { name: '删除模板' }));
    const confirmation = screen.getByRole('region', { name: '确认删除用户模板' });
    expect(fixture.actions).toHaveLength(2);
    fireEvent.click(within(confirmation).getByRole('button', { name: '确认' }));
    await waitFor(() => expect(screen.queryByText('新版校对模板 · 工作区模板 · v2')).toBeNull());
    expect(fixture.actions.at(-1)).toEqual({ type: 'deleteTemplate', kind: 'role', templateId: 'proofread', expectedVersion: 2 });
  });

  it('单链默认衔接，分叉合流按稳定工序键保存，返工排除兄弟节点', async () => {
    const view = room({ mode: 'pipeline' });
    const fixture = transport(view);
    const { container } = render(<PipelineSettings room={view} client={fixture.client} readOnly={false} openTrajectory={vi.fn()} />);
    for (let i = 0; i < 4; i++) clickButton('添加工序');
    const steps = [...container.querySelectorAll('form > fieldset > details')].map(element => within(element as HTMLElement));
    for (const [index, step] of steps.entries()) {
      step.getByText(/^工序 step-/).parentElement!.setAttribute('open', '');
      fireEvent.change(step.getByLabelText('工序编号'), { target: { value: 'ABCD'[index] } });
      fireEvent.change(step.getByLabelText(/^绑定成员/), { target: { value: worker.agentId } });
      fireEvent.change(step.getByLabelText('完成判定'), { target: { value: '完成' } });
    }
    expect(screen.getByLabelText('工序依赖').textContent).toBe('A → B → C → D');
    const c = steps[2]!, d = steps[3]!;
    fireEvent.click(c.getByLabelText('上游工序 B'));
    clickButton('保存流水线定义');
    expect((await screen.findByRole('alert')).textContent).toContain('无环图');
    expect(fixture.recorded).toEqual([]);
    fireEvent.click(c.getByLabelText('上游工序 A'));
    fireEvent.click(d.getByLabelText('上游工序 B'));
    expect((steps[0]!.getByLabelText('上游工序 D') as HTMLInputElement).disabled).toBe(true);
    expect(c.getByLabelText(/^返工目标/).textContent).not.toContain('B');
    fireEvent.change(d.getByLabelText(/^返工目标/), { target: { value: '0' } });
    fireEvent.change(steps[0]!.getByLabelText('工序编号'), { target: { value: 'start' } });
    clickButton('保存流水线定义');
    await waitFor(() => expect(fixture.recorded).toHaveLength(1));
    expect(fixture.recorded[0]).toMatchObject({ type: 'savePipeline', definition: {
      nodes: [{ nodeId: 'start' }, { nodeId: 'B' }, { nodeId: 'C' }, { nodeId: 'D', reworkTo: 'start' }],
      edges: [{ from: 'start', to: 'B' }, { from: 'start', to: 'C' }, { from: 'B', to: 'D' }, { from: 'C', to: 'D' }],
      agentBindings: { start: 'worker', B: 'worker', C: 'worker', D: 'worker' },
    } });
  }, 30000);

  it('模板支持多起点多终点，拒绝断图、重复边、环与非祖先返工，确认后保存', async () => {
    const view = room({ mode: 'pipeline' });
    const fixture = settingsClient(view.roomId, () => []);
    render(<TemplateLibrary room={view} client={fixture.client} readOnly={false} />);
    await waitFor(() => expect(screen.queryByText('正在读取模板库')).toBeNull());
    enter('模板类型', 'pipeline');
    clickButton('新建用户模板');
    enter('模板标识', 'draft');
    enter('模板名称', '讨论稿');
    const nodes = [...'ABCDE'].map(nodeId => ({ nodeId, role: 'architect', inputContract: {}, outputContract: {}, completionCriteria: '交付产物' }));
    const edges = [{ from: 'A', to: 'C' }, { from: 'B', to: 'C' }, { from: 'C', to: 'D' }, { from: 'C', to: 'E' }];
    for (const invalid of [{ nodes, edges: edges.slice(1) }, { nodes, edges: [...edges, edges[0]] },
      { nodes, edges: [...edges, { from: 'E', to: 'A' }] }, { nodes: [...nodes.slice(0, 4), { ...nodes[4], reworkTo: 'D' }], edges }]) {
      enter('模板配置（JSON）', JSON.stringify({ definition: invalid }));
      clickButton('预览模板草案');
      expect(screen.getByRole('alert').textContent).toContain('无环图');
      expect(screen.queryByRole('region', { name: '确认保存流水线模板草案' })).toBeNull();
      expect(fixture.actions).toEqual([]);
    }
    const definition = { nodes, edges };
    enter('模板配置（JSON）', JSON.stringify({ definition }));
    clickButton('预览模板草案');
    const preview = await screen.findByRole('region', { name: '确认保存流水线模板草案' });
    expect(fixture.actions).toEqual([]);
    fireEvent.click(within(preview).getByRole('button', { name: '取消' }));
    expect(fixture.actions).toEqual([]);
    clickButton('预览模板草案');
    fireEvent.click(within(screen.getByRole('region', { name: '确认保存流水线模板草案' })).getByRole('button', { name: '确认' }));
    await screen.findByRole('status');
    expect(fixture.actions).toEqual([{ type: 'confirmTemplate', confirmed: true,
      input: { kind: 'pipeline', templateId: 'draft', name: '讨论稿', definition } }]);
  });
});
