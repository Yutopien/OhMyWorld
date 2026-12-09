// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RoomAction, RoomApprovalView, RoomHostRequest, RoomMemberView, RoomNodeView, RoomQuery, RoomReadView,
  RoomRecoveryExecutionView, RoomReportView, RoomRunDetailView, RoomTaskTreeView } from '../../src/contracts';
import type { JsonObject } from '../../src/types';
import { AgentDetailDrawer } from '../../ui/agent-detail/AgentDetailDrawer';
import { TemplateLibrary } from '../../ui/settings/TemplateLibrary';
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

  it('建房默认使用原生主控模型选择与推理强度', async () => {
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
    fireEvent.change(screen.getByLabelText('房间总预算'), { target: { value: '500' } });
    fireEvent.click(screen.getByRole('button', { name: '创建房间' }));
    await waitFor(() => expect(actions).toEqual([{ type: 'create', settings: { mode: 'roundtable', model: nativeModel,
      budget: { limit: 500, policy: 'alert' } } }]));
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
    expect(tabs.map(tab => tab.textContent)).toEqual(['成员', '节点图', '任务板', '审批 (2)', '待恢复']);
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
    expect(newLimit.getAttribute('min')).toBe('126');
    fireEvent.change(newLimit, { target: { value: '200' } });
    fireEvent.click(within(banner).getByRole('button', { name: '保存预算' }));
    await waitFor(() => expect(fixture.recorded).toEqual([{ type: 'raiseBudget', limit: 200 }]));
    fireEvent.click(within(banner).getByRole('button', { name: '终止' }));
    expect(fixture.recorded).toHaveLength(1);
    fireEvent.click(within(banner).getByRole('button', { name: '确认终止' }));
    await waitFor(() => expect(fixture.recorded).toEqual([{ type: 'raiseBudget', limit: 200 }, { type: 'stopForBudget' }]));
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
    const unknown = { ...one('unknown', '待核验任务'), reviewReason: 'tool_outcome_unknown' };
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
    expect(fixture.actions).toEqual([{ type: 'configureMember', agentId: worker.agentId, input: { rolePrompt: '新版角色' } }]);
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

  it('阻止并行流水线草案写入，合法草案只有在用户确认后保存', async () => {
    const view = room({ mode: 'pipeline' });
    const fixture = settingsClient(view.roomId, () => []);
    render(<TemplateLibrary room={view} client={fixture.client} readOnly={false} />);
    await waitFor(() => expect(screen.queryByText('正在读取模板库')).toBeNull());
    enter('模板类型', 'pipeline');
    clickButton('新建用户模板');
    enter('模板标识', 'draft');
    enter('模板名称', '讨论稿');
    const nodes = ['A', 'B', 'C'].map(nodeId => ({ nodeId, role: 'architect', inputContract: {}, outputContract: {}, completionCriteria: '交付产物' }));
    enter('模板配置（JSON）', JSON.stringify({ definition: { nodes, edges: [{ from: 'A', to: 'B' }, { from: 'A', to: 'C' }] } }));
    clickButton('预览模板草案');
    expect(screen.getByRole('alert').textContent).toContain('流水线模板必须是一条单链');
    expect(screen.queryByRole('region', { name: '确认保存流水线模板草案' })).toBeNull();
    expect(fixture.actions).toEqual([]);

    const definition = { nodes, edges: [{ from: 'A', to: 'B' }, { from: 'B', to: 'C' }] };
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
