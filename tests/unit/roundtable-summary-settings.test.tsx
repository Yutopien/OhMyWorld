// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { RoomAction, RoomHostRequest, RoomHostResult, RoomReadView } from '../../src/contracts';
import { RoomClient } from '../../ui/room-client';
import { ModeSettings } from '../../ui/settings';

const room: RoomReadView = {
  roomId: 'room', title: '圆桌', status: 'active', mode: 'roundtable', budget: { limit: 0, policy: 'alert' },
  configSnapshot: { configVersion: 1, model: { provider: 'room-provider', model: 'room-model' } },
  lastEventSeq: 0, createdAt: 1, updatedAt: 1, members: [], runs: [], timeline: [], nodes: [], edges: [], pipelines: [],
  recovery: [], approvals: [], reports: [], pendingApprovalCount: 0, pendingRecoveryCount: 0, suspendedMessageCount: 0,
};
const chosen = { provider: 'channel-b', model: 'summary' };
const previous = { provider: 'channel-a', model: 'summary' };
const models = [previous, { ...chosen, label: '轻量摘要' }];
const selectedRoom = { ...room, configSnapshot: { ...room.configSnapshot, summarizationModel: previous } };

function fixture(overrides: { models?: typeof models; save?: (action: RoomAction) => RoomHostResult<unknown> } = {}) {
  const actions: RoomAction[] = [];
  const catalog = vi.fn(() => overrides.models ?? models);
  const client = new RoomClient(room.roomId, async (_path, init) => {
    const request = JSON.parse(String(init?.body)) as RoomHostRequest;
    let result: RoomHostResult<unknown> = { ok: true, value: [] };
    if (request.operation === 'query' && request.query.type === 'models') result = { ok: true, value: catalog() };
    if (request.operation === 'action') {
      actions.push(request.action);
      result = overrides.save?.(request.action) ?? { ok: true, value: { accepted: true } };
    }
    return new Response(JSON.stringify(result));
  });
  return { props: { room, client, readOnly: false, onClose: vi.fn(), openTrajectory: vi.fn() }, actions, catalog };
}

const select = () => screen.getByRole<HTMLSelectElement>('combobox', { name: '摘要模型' });
const saveButton = () => screen.getByRole<HTMLButtonElement>('button', { name: '保存摘要模型' });
const keyFor = (model: typeof previous) => JSON.stringify([model.provider, model.model]);

afterEach(cleanup);

it('打开圆桌设置后预选已保存的渠道和模型，可提交同名的另一个渠道', async () => {
  const { props, actions, catalog } = fixture();
  const view = render(<ModeSettings {...props} room={selectedRoom} />);
  await screen.findByRole('option', { name: 'channel-b / summary · 轻量摘要' });
  expect(catalog).toHaveBeenCalledOnce();
  expect(select().value).toBe(keyFor(previous));
  expect(saveButton().disabled).toBe(true);

  fireEvent.change(select(), { target: { value: keyFor(chosen) } });
  fireEvent.click(saveButton());
  await screen.findByText('已保存摘要模型');
  expect(actions).toEqual([{ type: 'settings', summarizationModel: chosen }]);
  view.rerender(<ModeSettings {...props} room={{ ...room, configSnapshot: { ...room.configSnapshot, summarizationModel: chosen } }} />);
  await screen.findByRole('option', { name: 'channel-b / summary · 轻量摘要' });
  expect(select().value).toBe(keyFor(chosen));
  expect(saveButton().disabled).toBe(true);
});

it('旧模型已从目录消失时仍可清除设置并恢复使用房间模型', async () => {
  const { props, actions } = fixture({ models: [] });
  render(<ModeSettings {...props} room={selectedRoom} />);
  await screen.findByText('模型或渠道不可用，请检查 DSH 的提供商设置。');
  expect(screen.getByRole<HTMLOptionElement>('option', { name: 'channel-a / summary' }).disabled).toBe(true);
  expect(select().value).toBe(keyFor(previous));
  expect(saveButton().disabled).toBe(true);

  fireEvent.change(select(), { target: { value: '' } });
  expect(screen.getByRole<HTMLOptionElement>('option', { name: '使用房间模型' }).selected).toBe(true);
  fireEvent.click(saveButton());
  await screen.findByText('已保存摘要模型');
  expect(actions).toEqual([{ type: 'settings', summarizationModel: null }]);
});

it('保存被拒绝时显示 DSH 设置提示，并保留选择供修正', async () => {
  const { props } = fixture({ save: () => ({ ok: false, error: { code: 'room/model-unavailable', message: '渠道失效' } }) });
  render(<ModeSettings {...props} />);
  await screen.findByRole('option', { name: 'channel-b / summary · 轻量摘要' });
  expect(select().value).toBe('');

  fireEvent.change(select(), { target: { value: keyFor(chosen) } });
  fireEvent.click(saveButton());
  expect((await screen.findByRole('alert')).textContent).toBe('模型或渠道不可用，请检查 DSH 的提供商设置。');
  expect(select().value).toBe(keyFor(chosen));
  expect(saveButton().disabled).toBe(false);
  expect(screen.queryByText('已保存摘要模型')).toBeNull();
});

it.each([
  { room: selectedRoom, readOnly: true, visible: true },
  { room: { ...selectedRoom, status: 'archived' } as const, readOnly: false, visible: true },
  { room: { ...room, mode: 'supervisor' } as const, readOnly: false, visible: false },
])('只有可写圆桌显示摘要模型选择器', ({ room: current, readOnly, visible }) => {
  const { props, catalog } = fixture();
  render(<ModeSettings {...props} room={current} readOnly={readOnly} />);
  expect(screen.queryByRole('combobox', { name: '摘要模型' })).toBeNull();
  expect(screen.queryByRole('button', { name: '保存摘要模型' })).toBeNull();
  expect(Boolean(screen.queryByText('摘要模型 · channel-a / summary'))).toBe(visible);
  expect(catalog).not.toHaveBeenCalled();
});
