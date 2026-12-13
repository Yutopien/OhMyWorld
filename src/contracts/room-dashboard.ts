import type { RoomMemberView, RoomReadView } from './room-views';

/** 跨房间只读摘要，不携带审批正文、成员资料或会话轨迹。 */
export interface RoomDashboardEntry {
  roomId: string;
  title: string;
  mode: RoomReadView['mode'];
  status: RoomReadView['status'];
  phase: string;
  memberCount: number;
  tokens: number | null;
  approvals: { approvalId: string; kind: string; createdAt: number }[];
}

const runPhases = { pending: '待启动', running: '运行中', waiting_approval: '等待审批', needs_review: '待核验',
  completed: '已完成', failed: '失败', cancelled: '已终止', archived: '已归档' } as const;

type PhaseRun = Pick<RoomReadView['runs'][number], 'status' | 'updatedAt'>;

/** 会话徽标与大厅共用的中文翻译键。 */
export function roomPhase(room: Pick<RoomReadView, 'mode' | 'status' | 'roundtableWaiting'> & {
  runs: readonly PhaseRun[];
  members: readonly Pick<RoomMemberView, 'activity'>[];
}): string {
  if (room.status === 'archived') return '已归档';
  if (room.mode === 'roundtable') {
    if (room.roundtableWaiting) return '等待轮次决定';
    if (room.members.some(member => member.activity === 'running')) return '运行中';
    return room.members.some(member => member.activity === 'waiting_input') ? '等待输入' : '空闲';
  }
  const current = room.runs.find(run => ['running', 'waiting_approval', 'needs_review'].includes(run.status)) ??
    room.runs.reduce<PhaseRun | undefined>((latest, run) => !latest || run.updatedAt > latest.updatedAt ? run : latest, undefined);
  return current ? runPhases[current.status] : '待启动';
}
