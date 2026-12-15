// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RoomHostRequest, RoomMemory, RoomReadView } from '../../src/contracts';
import { RoomClient } from '../../ui/room-client';
import { RoomView } from '../../ui/room/RoomView';

const first = '[Ref: m0001]';
const second = '[Ref: m0002]';
const memory: RoomMemory = { sections: [{ title: '圆桌公开发言', entries: [
  { ref: first, label: '主持', summary: '开场摘要' }, { ref: second, label: '成员乙', summary: '下一项' },
] }] };
function clientFor(mode: RoomReadView['mode'], read: (ref?: string) => unknown, roomId = 'room') {
  const room: RoomReadView = { roomId, title: roomId, mode, status: 'active', budget: { limit: 10, policy: 'alert' },
    configSnapshot: { configVersion: 1 }, lastEventSeq: 0, createdAt: 1, updatedAt: 1, members: [], runs: [],
    timeline: [], nodes: [], edges: [], pipelines: [], recovery: [], approvals: [], reports: [], pendingApprovalCount: 0,
    pendingRecoveryCount: 0, suspendedMessageCount: 0 };
  return new RoomClient(roomId, async (_url, init) => {
    const request = JSON.parse(String(init?.body)) as RoomHostRequest;
    const ok = (value: unknown) => new Response(JSON.stringify({ ok: true, value }));
    if (request.operation === 'changes') return ok({ cursor: { generation: 'host', version: 1 }, changed: false });
    if (request.operation !== 'query') throw Error('unexpected action');
    const { query } = request;
    if (query.type === 'room') return ok(room);
    if (query.type === 'memory') return ok(await read());
    if (query.type === 'recall') return ok(await read(query.ref));
    throw Error('unexpected query');
  });
}
const open = async () => fireEvent.click(await screen.findByRole('button', { name: '房间摘要' }));
const recall = async (ref: string) => fireEvent.click(await screen.findByRole('button', { name: `召回原文 ${ref}` }));
afterEach(cleanup);

describe('按公开引用召回房间原文', () => {
  it.each(['roundtable', 'supervisor', 'debate', 'pipeline'] as const)('%s 仅点击后查询，保留完整锚点与原文，刷新清空', async mode => {
    const read = vi.fn((ref?: string) => ref ? { ref, text: '<b>公开正文</b>\n  两行' } : memory);
    render(<RoomView client={clientFor(mode, read)} openTrajectory={vi.fn()} />);
    await screen.findByRole('button', { name: '房间摘要' });
    expect(read).not.toHaveBeenCalled();
    await open();
    await screen.findByText('开场摘要');
    expect(read.mock.calls).toEqual([[]]);
    await recall(first);
    expect((await screen.findByTestId('memory-original')).textContent).toBe('<b>公开正文</b>\n  两行');
    expect(read.mock.calls).toEqual([[], [first]]);
    fireEvent.click(screen.getByText('刷新摘要'));
    expect(screen.queryByTestId('memory-original')).toBeNull();
    await screen.findByText('开场摘要');
    expect(read.mock.calls).toEqual([[], [first], []]);
    fireEvent.click(screen.getByText('关闭摘要'));
    expect(screen.queryByTestId('room-memory')).toBeNull();
  });

  it('原生圆桌切换条目时忽略迟到的旧原文，收起后移除正文', async () => {
    let finish!: (value: unknown) => void;
    const slow = new Promise(resolve => { finish = resolve; });
    const client = clientFor('roundtable', ref => !ref ? memory : ref === first ? slow : { ref, text: '新正文' });
    render(<RoomView client={client} surface="roundtable" openTrajectory={vi.fn()} />);
    await open();
    await recall(first);
    await recall(second);
    await screen.findByText('新正文');
    await act(async () => finish({ ref: first, text: '迟到的正文' }));
    expect(screen.queryByText('迟到的正文')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: `收起原文 ${second}` }));
    expect(screen.queryByText('新正文')).toBeNull();
  });

  it('切换房间清除旧摘要，晚到响应不能覆盖新房间', async () => {
    let finish!: (value: unknown) => void;
    const slow = new Promise(resolve => { finish = resolve; });
    const view = render(<RoomView client={clientFor('roundtable', ref => ref ? slow : memory)} openTrajectory={vi.fn()} />);
    await open();
    await recall(first);
    view.rerender(<RoomView client={clientFor('pipeline', () => ({ sections: [] }), 'other')} openTrajectory={vi.fn()} />);
    await open();
    await screen.findByText('暂无可引用的公开消息');
    await act(async () => finish({ ref: first, text: '上一房间' }));
    expect(screen.queryByText('上一房间')).toBeNull();
    expect(screen.queryByText('开场摘要')).toBeNull();
  });

  it('摘要读取失败可刷新重试，引用不匹配或失败不显示原文和底层错误', async () => {
    const read = vi.fn().mockRejectedValueOnce(Error('private')).mockResolvedValueOnce(memory)
      .mockResolvedValueOnce({ ref: second, text: 'private' }).mockRejectedValueOnce(Error('private'));
    render(<RoomView client={clientFor('roundtable', read)} openTrajectory={vi.fn()} />);
    await open();
    await screen.findByText('无法读取摘要，请刷新后重试。');
    fireEvent.click(screen.getByText('刷新摘要'));
    for (const ref of [first, second]) {
      await recall(ref);
      await screen.findByText('原文暂不可用，请刷新摘要后重试。');
      expect(screen.queryByText('private')).toBeNull();
    }
  });
});
