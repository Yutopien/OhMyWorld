import { z } from 'zod';
import type { RoomOperations } from '../application';
import { RoomToolError } from './ToolGuard';
import type { RoomToolDefinition } from './register-room-tools';

const input = z.strictObject({});

const reasonText: Record<string, string> = {
  awaiting_approval: '仍有待用户决策的审批',
  runnable_work: '仍有可派发的任务',
  unsettled_execution: '仍有未结算的执行',
  open_question: '仍有未答复的提问',
  run_finished: '当前运行已结束',
  room_inactive: '房间不在活跃状态',
  not_root: '只有主控可以收工',
};

/** 主控在确认没有待办后主动结束本轮，避免会话长期停留在运行中。 */
export function roomFinishTurn(operations: RoomOperations): RoomToolDefinition {
  return {
    name: 'room_finish_turn', description: '主控确认当前没有待办后结束本轮；仍有待办时返回原因，不会强行收工。', input,
    async run(call) {
      const result = await operations.finishModelTurn(call);
      if (!result.concluded) {
        const detail = result.reasons.map(reason => reasonText[reason] ?? reason).join('；');
        throw new RoomToolError('room/pending-work', `当前仍有待办，暂不能收工：${detail}`);
      }
      return { value: { concluded: true }, conclude: true };
    },
  };
}
