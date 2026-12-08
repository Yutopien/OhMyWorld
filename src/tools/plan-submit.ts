import { z } from 'zod';
import type { RoomOperations } from '../application';
import type { RoomToolDefinition } from './register-room-tools';
import { taskDraft } from './task-tools';

const input = z.strictObject({
  summary: z.string().min(1),
  tasks: z.array(taskDraft.extend({ localId: z.string().min(1), parentLocalId: z.string().nullish() })).min(1),
});

export function planSubmit(operations: RoomOperations): RoomToolDefinition {
  return {
    name: 'plan_submit', description: '提交本次运行的完整任务树供用户审批。计划版本由系统生成。', input,
    async run(call, args) {
      return { value: await operations.submitModelPlan(call, args) };
    },
  };
}
