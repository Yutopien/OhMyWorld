import { z } from 'zod';
import type { RoomOperations } from '../application';
import { RoomToolError } from './ToolGuard';
import type { RoomToolDefinition } from './register-room-tools';

const text = z.string().min(1);
const create = z.strictObject({
  name: text, roleTemplateId: text.optional(), rolePrompt: text.optional(), parentAgentId: text.optional(),
  provider: text.optional(), model: text.optional(), tools: z.array(text).optional(), skills: z.array(text).optional(),
  budgetTokens: z.int().positive().optional(),
});
const list = z.strictObject({});
const remove = z.strictObject({
  agentId: text, mode: z.enum(['terminate', 'reassign']), reassignToAgentId: text.optional(),
});

export function roomMemberTools(operations: RoomOperations): RoomToolDefinition[] {
  return [
    {
      name: 'room_member_create', description: '创建你直接管理的常驻成员。', input: create,
      async run(call, args) {
        const parsed = create.safeParse(args);
        if (!parsed.success) throw new RoomToolError('invalid-config', '成员创建字段无效');
        const { name, roleTemplateId, rolePrompt, parentAgentId, provider, model, tools, skills, budgetTokens } = parsed.data;
        const value = await operations.createModelMember(call, { name,
          ...(roleTemplateId === undefined ? {} : { roleTemplateId }), ...(rolePrompt === undefined ? {} : { rolePrompt }),
          ...(parentAgentId === undefined ? {} : { parentAgentId }), ...(provider === undefined ? {} : { provider }),
          ...(model === undefined ? {} : { model }), ...(tools === undefined ? {} : { tools }),
          ...(skills === undefined ? {} : { skills }), ...(budgetTokens === undefined ? {} : { budgetTokens }),
        });
        return { value };
      },
    },
    {
      name: 'room_member_list', description: '查看当前房间的常驻成员树。', input: list,
      run(call, args) {
        if (!list.safeParse(args).success) throw new RoomToolError('invalid-config', '成员列表不接受身份或房间参数');
        return { value: operations.listModelMembers(call) };
      },
    },
    {
      name: 'room_member_remove', description: '归档直属常驻成员，先终止相关任务或移交给明确指定的成员。', input: remove,
      async run(call, args) {
        const parsed = remove.safeParse(args);
        if (!parsed.success) throw new RoomToolError('invalid-config', '成员移除字段无效');
        const { agentId, mode, reassignToAgentId } = parsed.data;
        if (mode === 'reassign') {
          if (!reassignToAgentId) throw new RoomToolError('invalid-reassignment', '移交时须明确填写接手成员');
          return { value: await operations.removeModelMember(call, { agentId, mode, reassignToAgentId }) };
        }
        if (reassignToAgentId !== undefined) throw new RoomToolError('invalid-reassignment', '终止任务时不能同时指定接手成员');
        return { value: await operations.removeModelMember(call, { agentId, mode }) };
      },
    },
  ];
}
