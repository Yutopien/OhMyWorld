// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { RoomReadView, RoomTimelineEventView } from '../../src/contracts';
import { RoomClient } from '../../ui/room-client';
import { RoomChat } from '../../ui/room/RoomChat';
import { RoomTimeline, useRoomEventFilter, visibleRoomEvents } from '../../ui/room/RoomTimeline';

afterEach(cleanup);

function event(eventSeq: number, sourceTable: RoomTimelineEventView['sourceTable'], eventType: string,
  text: string): RoomTimelineEventView {
  return { eventSeq, sourceTable, eventType, text, sourceId: String(eventSeq), timestamp: eventSeq, actor: 'system' };
}

const room: RoomReadView = {
  roomId: 'room', title: '圆桌', status: 'active', mode: 'roundtable', budget: { limit: 0, policy: 'alert' },
  configSnapshot: { configVersion: 1, model: { provider: 'provider', model: 'model' } },
  createdAt: 1, updatedAt: 1, members: [], runs: [], nodes: [], edges: [], pipelines: [], lastEventSeq: 9,
  recovery: [], approvals: [], reports: [], pendingApprovalCount: 0, pendingRecoveryCount: 0, suspendedMessageCount: 0,
  timeline: [
    event(1, 'session', 'assistant/message', '成员正文'), event(2, 'session', 'tool/result', '工具输出'),
    event(3, 'mailbox', 'notice', '点名消息'), event(4, 'runs', 'run/running', '运行中'),
    event(5, 'mailbox', 'system_notice', '内部信令'), event(6, 'mailbox', 'node_result', '节点输出'),
    event(7, 'checkpoints', 'checkpoint', ''), event(8, 'mailbox', 'future', '未知类型'),
    event(9, 'session', 'user/message', '用户正文'),
  ],
};

function Timeline() {
  const { controls, kinds } = useRoomEventFilter();
  return <>{controls}<RoomTimeline room={room} openTrajectory={vi.fn()} eventKinds={kinds} /></>;
}

it.each(['侧栏', '圆桌'])('%s 默认只读正文，开启房间事件后可独立选择类型并保留选择', surface => {
  render(surface === '侧栏' ? <Timeline /> :
    <RoomChat room={room} openTrajectory={vi.fn()} client={new RoomClient(room.roomId, vi.fn())} />);
  const toggle = (name: string) => fireEvent.click(screen.getByRole('checkbox', { name }));
  const rows = () => screen.getAllByRole('listitem');
  expect(rows()).toHaveLength(2);
  toggle('显示房间事件');
  expect(rows()).toHaveLength(4);
  expect(screen.getByText('点名消息')).toBeTruthy();
  expect(screen.getByText('运行中')).toBeTruthy();
  toggle('成员通信');
  toggle('系统通知');
  toggle('检查点');
  toggle('其他事件');
  expect(screen.queryByText('点名消息')).toBeNull();
  expect(screen.getByText('内部信令')).toBeTruthy();
  expect(screen.getByText('checkpoint')).toBeTruthy();
  expect(screen.getByText('未知类型')).toBeTruthy();
  expect(screen.queryByText('节点输出')).toBeNull();
  expect(screen.queryByText('工具输出')).toBeNull();
  toggle('显示房间事件');
  expect(rows()).toHaveLength(2);
  expect(screen.getByText('成员正文')).toBeTruthy();
  expect(screen.getByText('用户正文')).toBeTruthy();
  toggle('显示房间事件');
  expect(screen.getByText('内部信令')).toBeTruthy();
  expect(screen.queryByText('点名消息')).toBeNull();
});

it('类型筛选与只看主控和成员显隐叠加，广播仍受类型筛选约束', () => {
  const filtered = { ...room, rootAgentId: 'root', configSnapshot: { ...room.configSnapshot, onlyRoot: true,
    memberVisibility: { hidden: false } }, timeline: [
    { ...event(1, 'mailbox', 'report', ''), agentId: 'member' },
    { ...event(2, 'mailbox', 'node_result', '结果'), agentId: 'root' },
    { ...event(3, 'session', 'user_input', '用户'), agentId: 'hidden' },
    { ...event(4, 'mailbox', 'message', '广播'), agentId: 'hidden', broadcast: true as const },
    { ...event(5, 'mailbox', 'report', ''), agentId: 'hidden' },
  ] };
  expect(visibleRoomEvents(filtered, ['report', 'node_result']).map(item => item.eventSeq)).toEqual([2, 3]);
  expect(visibleRoomEvents({ ...filtered, configSnapshot: { ...filtered.configSnapshot, onlyRoot: false } },
    ['report', 'message']).map(item => item.eventSeq)).toEqual([1, 3, 4]);
});
