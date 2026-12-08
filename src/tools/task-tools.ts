import { z } from 'zod';
import type { RoomOperations } from '../application';
import { TASK_STATUSES } from '../state-machines';
import { RoomToolError } from './ToolGuard';
import type { RoomToolDefinition } from './register-room-tools';

const id = z.string().min(1);
export const taskDraft = z.strictObject({
  title: id, objective: id, acceptance: z.array(id), assigneeId: id.optional(),
  execution: z.enum(['existing-member', 'temporary-agent']),
  temporaryRoleTemplateId: id.optional(), temporaryRolePrompt: id.optional(),
  writeScope: z.array(id), dependsOn: z.array(id), priority: z.enum(['normal', 'high', 'low']),
});
const createInput = taskDraft.extend({ parentTaskId: id.optional() });
const listInput = z.strictObject({ rootTaskId: id.optional(), status: z.enum(TASK_STATUSES).optional() });
const updateInput = z.strictObject({
  taskId: id, taskVersion: z.int().positive(), assigneeId: id.optional(),
  writeScope: z.array(id).optional(), acceptance: z.array(id).optional(), status: z.literal('cancelled').optional(),
});

export function taskTools(operations: RoomOperations): RoomToolDefinition[] {
  return [
    {
      name: 'task_create', description: '创建任务或子任务，可指派给你直接创建的成员。', input: createInput,
      async run(call, args) {
        const parsed = createInput.safeParse(args);
        if (!parsed.success) throw new RoomToolError('task/invalid-input', '任务创建字段无效');
        return { value: await operations.createModelTask(call, parsed.data) };
      },
    },
    {
      name: 'task_list', description: '列出当前运行已发布的任务树。', input: listInput,
      run(call, args) {
        const parsed = listInput.safeParse(args);
        if (!parsed.success) throw new RoomToolError('task/invalid-input', '任务查询字段无效');
        const { rootTaskId, status } = parsed.data;
        return { value: operations.listModelTasks(call, {
          ...(rootTaskId === undefined ? {} : { rootTaskId }), ...(status === undefined ? {} : { status }),
        }) };
      },
    },
    {
      name: 'task_update', description: '使用当前任务版本修改合同、指派待分配任务或取消任务。', input: updateInput,
      async run(call, args) {
        const parsed = updateInput.safeParse(args);
        if (!parsed.success) throw new RoomToolError('task/update-conflict', '更新字段或版本无效');
        return { value: await operations.updateModelTask(call, parsed.data) };
      },
    },
  ];
}
