import { expect, it } from 'vitest';
import type { RoomMemberView } from '../../src/contracts';
import { memberStatusLabel } from '../../ui/room-drawer/MembersTab';

type MemberState = Pick<RoomMemberView, 'status' | 'activity'>;

it.each<{ member: MemberState; label: string }>([
  { member: { status: 'creating', activity: 'running' }, label: '创建中' },
  { member: { status: 'active' }, label: '空闲' },
  { member: { status: 'active', activity: 'idle' }, label: '空闲' },
  { member: { status: 'active', activity: 'running' }, label: '运行中' },
  { member: { status: 'active', activity: 'waiting_input' }, label: '等待输入' },
  { member: { status: 'archived', activity: 'waiting_input' }, label: '已归档' },
  { member: { status: 'orphaned', activity: 'running' }, label: '异常（会话缺失）' },
])('成员档案 $member.status 显示为 $label', ({ member, label }) => {
  expect(memberStatusLabel(member)).toBe(label);
});

it('节点待审、失败和待核验不覆盖成员活动', () => {
  const node = { status: 'active', activity: 'idle', waitingForApproval: true, failed: true, needsReview: true } as const;
  expect(memberStatusLabel(node)).toBe('空闲');
});
