// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { RoomDashboardEntry } from '../../src/contracts';
import { RoomClient } from '../../ui/room-client';
import { RoomDashboard } from '../../ui/room/RoomDashboard';

const entry: RoomDashboardEntry = { roomId: 'primary', mode: 'roundtable', title: '同名', status: 'active', phase: '空闲', memberCount: 2,
  tokens: 100, approvals: [] };
const rows: RoomDashboardEntry[] = [entry,
  { ...entry, roomId: 'second', mode: 'supervisor', phase: '等待审批', tokens: 12, approvals: [
    { approvalId: 'plan', kind: 'plan_approval', createdAt: 20 },
  ] },
  { ...entry, roomId: 'third', mode: 'pipeline', phase: '等待审批', tokens: null, approvals: [
    { approvalId: 'node', kind: 'node_exit', createdAt: 10 },
  ] },
  { ...entry, roomId: 'old', status: 'archived', phase: '已归档', tokens: 7 },
];
const reply = (value: unknown) => new Response(JSON.stringify({ ok: true, value }));
const button = (name: string) => screen.getByRole('button', { name });
const metric = (name: string) => screen.getByText(name).nextElementSibling?.textContent;
afterEach(() => { cleanup(); vi.useRealTimers(); });

it('筛选同步更新房间、四桶汇总与待审批，区分重名房间和未知用量', async () => {
  const open = vi.fn();
  const client = new RoomClient('primary', async () => reply(rows));
  render(<RoomDashboard client={client} open={open} />);
  await screen.findByText('全部阶段 3');
  expect(metric('累计 Token')).toBe('112');
  expect(metric('待审批')).toBe('2');
  expect(screen.getByText(/未计入用量未知的房间/).textContent).toContain('1');
  const queue = screen.getAllByRole('button', { name: /计划审批|节点交接审批/ });
  fireEvent.click(queue[0]!);
  expect(open).toHaveBeenCalledWith('third', 'node');
  fireEvent.click(button('等待审批 2'));
  expect(metric('累计 Token')).toBe('12');
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'THIRD' } });
  expect(metric('累计 Token')).toBe('—');
  expect(metric('房间数')).toBe('1');
  fireEvent.click(screen.getByRole('button', { name: /顺序流水线/ }));
  expect(open).toHaveBeenLastCalledWith('third');
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'old' } });
  expect(screen.getByRole('status').textContent).toContain('没有房间');
  fireEvent.click(screen.getByRole('checkbox'));
  expect(metric('累计 Token')).toBe('7');
  expect(screen.getByText('暂无待审批')).toBeTruthy();
});

it('只发只读请求，刷新取消上次查询，拒绝访问时清空旧摘要，卸载终止轮询', async () => {
  const signals: AbortSignal[] = [];
  const requests: unknown[] = [];
  let release!: (value: Response) => void;
  const delayed = new Promise<Response>(resolve => { release = resolve; });
  const client = new RoomClient('primary', async (_, init) => {
    signals.push(init!.signal!);
    requests.push(JSON.parse(String(init!.body)));
    if (requests.length === 1) return delayed;
    if (requests.length === 2) return reply(rows);
    return new Response(JSON.stringify({ ok: false, error: { code: 'room/forbidden', message: '访问已撤销' } }));
  });
  const view = render(<RoomDashboard client={client} open={vi.fn()} />);
  fireEvent.click(button('刷新大厅'));
  await screen.findByText('全部阶段 3');
  expect(signals[0]?.aborted).toBe(true);
  await act(async () => release(reply([])));
  expect(metric('房间数')).toBe('3');
  fireEvent.click(button('刷新大厅'));
  await screen.findByRole('alert');
  expect(within(view.container).queryByText('房间数')).toBeNull();
  view.unmount();
  expect(signals.every(signal => signal.aborted)).toBe(true);
  expect(requests).toEqual(Array(3).fill({ roomId: 'primary', operation: 'query', query: { type: 'dashboard' } }));
});

it('打开时每十五秒更新一次，关闭后停止', async () => {
  vi.useFakeTimers();
  const fetcher = vi.fn(async () => reply([]));
  const view = render(<RoomDashboard client={new RoomClient('primary', fetcher)} open={vi.fn()} />);
  await act(async () => { await vi.advanceTimersByTimeAsync(15001); });
  expect(fetcher).toHaveBeenCalledTimes(2);
  view.unmount();
  await vi.advanceTimersByTimeAsync(30000);
  expect(fetcher).toHaveBeenCalledTimes(2);
});
