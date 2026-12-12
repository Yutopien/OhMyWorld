// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { RoomHostRequest, RoomReadView } from '../../src/contracts';
import { ToolSettings } from '../../ui/agent-detail/ToolSettings';
import { RoomClient } from '../../ui/room-client';
import { ModeSettings } from '../../ui/settings/ModeSettings';

const room: RoomReadView = {
  roomId: 'room', title: '房间', status: 'active', mode: 'roundtable', budget: { limit: 0, policy: 'alert' },
  configSnapshot: { configVersion: 1 }, lastEventSeq: 0, createdAt: 1, updatedAt: 1,
  members: [], runs: [], timeline: [], nodes: [], edges: [], pipelines: [], recovery: [], approvals: [], reports: [],
  pendingApprovalCount: 0, pendingRecoveryCount: 0, suspendedMessageCount: 0,
};

afterEach(cleanup);

it('房间设置可以启用正数上限并切回不限', async () => {
  const actions: RoomHostRequest[] = [];
  const client = new RoomClient(room.roomId, async (_path, init) => {
    const request = JSON.parse(String(init?.body)) as RoomHostRequest;
    if (request.operation === 'action') actions.push(request);
    return new Response(JSON.stringify({ ok: true, value: request.operation === 'action' ? true : [] }));
  });
  const props = { room, client, readOnly: false, onClose: vi.fn(), openTrajectory: vi.fn() };
  const view = render(<ModeSettings {...props} />);
  const input = screen.getByRole<HTMLInputElement>('spinbutton', { name: '房间总预算' });
  const save = screen.getByRole<HTMLButtonElement>('button', { name: '保存预算' });
  expect(input.value).toBe('0');
  expect(save.disabled).toBe(true);
  fireEvent.change(input, { target: { value: '200' } });
  fireEvent.click(save);
  await screen.findByText('已保存预算');
  view.rerender(<ModeSettings {...props} room={{ ...room, budget: { ...room.budget, limit: 200 } }} />);
  expect(input.value).toBe('200');
  fireEvent.change(input, { target: { value: '0' } });
  fireEvent.click(save);
  await screen.findByText('已保存预算');
  expect(actions.map(request => request.operation === 'action' && request.action)).toEqual([
    { type: 'raiseBudget', limit: 200 }, { type: 'raiseBudget', limit: 0 },
  ]);
});

it('不限额房间允许保存正整数成员子预算，成员零预算无效', () => {
  const save = vi.fn(async () => false);
  render(<ToolSettings tools={{}} skills={[]} budget={undefined} budgetLimit={0} isRoot={false} idle readOnly={false}
    disabled={false} save={save} />);
  const input = screen.getByRole('spinbutton', { name: '子预算 token（留空则不设上限）' });
  const submit = screen.getByRole<HTMLButtonElement>('button', { name: '保存成员预算' });
  expect(input.hasAttribute('max')).toBe(false);
  fireEvent.change(input, { target: { value: '0' } });
  expect(submit.disabled).toBe(true);
  fireEvent.change(input, { target: { value: '1500' } });
  fireEvent.click(submit);
  expect(save).toHaveBeenCalledExactlyOnceWith({ budget: { limit: 1500, policy: 'alert' } });
});
