import { z } from 'zod';
import type { RoomOperations } from '../application';
import { RoomToolError } from './ToolGuard';
import type { RoomToolDefinition } from './register-room-tools';

const input = z.strictObject({
  taskId: z.string().min(1), taskVersion: z.int().positive().optional(), attempt: z.int().positive(),
  status: z.enum(['completed', 'failed', 'blocked']), summary: z.string().min(1),
  artifacts: z.array(z.strictObject({ path: z.string().min(1), role: z.string().min(1).optional() })),
  payload: z.looseObject({}), notes: z.string().optional(),
});
const jsonPayload = z.record(z.string(), z.json());

export function nodeResult(operations: RoomOperations): RoomToolDefinition {
  return {
    name: 'node_result', description: '提交本次任务或工序的执行结果，成功后结束本轮。', input,
    async run(call, args) {
      const parsed = input.safeParse(args);
      if (!parsed.success) throw new RoomToolError('node/invalid-input', '节点结果字段无效');
      const payload = jsonPayload.safeParse(parsed.data.payload);
      if (!payload.success) throw new RoomToolError('node/invalid-input', '结果载荷须为 JSON 对象');
      const value = await operations.writeModelResult(call, { ...parsed.data, payload: payload.data });
      return { value, conclude: true };
    },
  };
}
