import { z } from 'zod';
import type { RoomModelCall, RoomOperations } from '../application';
import { RoomToolError, ToolGuard } from './ToolGuard';
import type { RoomToolAgent, RoomToolName, RoomToolTurnReader } from './ToolGuard';
import { nodeResult } from './node-result';
import { planSubmit } from './plan-submit';
import { roomFinishTurn } from './room-finish-turn';
import { roomMemberTools } from './room-member-tools';
import { roomMessage } from './room-message';
import { taskTools } from './task-tools';

export interface RoomToolDefinition {
  name: RoomToolName;
  description: string;
  input: z.ZodType;
  run(call: RoomModelCall, args: unknown): ToolOutcome | Promise<ToolOutcome>;
}

type ToolOutcome = { value: unknown; conclude?: boolean };
type TextBlock = { type: 'text'; text: string };
type ErrorInfo = { name: string; code: string };
type BlockingError = { reason: string; info: ErrorInfo };
type PostToolDecision = { kind: 'accept' } | { kind: 'block'; feedback: readonly TextBlock[]; info?: ErrorInfo };

type ToolExecution = { readonly agent?: RoomToolAgent; readonly name: string; readonly callId: string };
type ToolRunContext = ToolExecution & { readonly signal: AbortSignal; concludeTurn(): void };

type NativeTool = {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  output: { schema: Record<string, unknown>; render(args: unknown, value: unknown): TextBlock[] };
  execute(args: unknown, exec: ToolRunContext): Promise<unknown>;
};

/** DSH 工具注册、执行后错误转换和原生回合读取所需接口。 */
export interface RoomToolContext {
  tools: {
    register(tool: NativeTool, options: { when(scope: { agent?: RoomToolAgent }): boolean }): () => void;
    guard(check: (exec: ToolExecution) => BlockingError | undefined): () => void;
  };
  agents: { turnBoundaryOf: RoomToolTurnReader };
  on(event: 'tools/post-execute', listener: (
    exec: ToolExecution, result: unknown, next: () => Promise<PostToolDecision>,
  ) => Promise<PostToolDecision>): () => void;
}

const businessErrors = new Set([
  'RoomToolError', 'RoomOperationError', 'RoomMessageError', 'ApprovalError', 'TaskError',
  'CompletionError', 'ArtifactValidationError', 'MemberError',
]);

function businessError(error: unknown): BlockingError | undefined {
  if (!(error instanceof Error) || !businessErrors.has(error.name) || !('code' in error) || typeof error.code !== 'string') return undefined;
  return { reason: error.message, info: { name: error.name, code: error.code } };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// DSH 只接收 JSON Schema 的结构子集，长度等约束仍由工具和业务服务验证。
function nativeSchema(schema: unknown): Record<string, unknown> {
  if (!isObject(schema)) return {};
  const { type, description, required, properties, additionalProperties, items, anyOf, oneOf } = schema;
  const enums = schema.enum;
  const alternatives = oneOf ?? anyOf;
  return {
    ...(typeof type === 'string' && { type }), ...(typeof description === 'string' && { description }),
    ...(Array.isArray(required) && { required }), ...(Array.isArray(enums) && { enum: enums }),
    ...(Object.hasOwn(schema, 'const') && { const: schema.const }),
    ...(isObject(properties) && { properties: Object.fromEntries(Object.entries(properties).map(([key, value]) => [key, nativeSchema(value)])) }),
    ...(additionalProperties !== undefined && { additionalProperties: additionalProperties !== false }),
    ...(items !== undefined && { items: nativeSchema(items) }),
    ...(Array.isArray(alternatives) && { oneOf: alternatives.map(nativeSchema) }),
  };
}

/** 在 Host 注册当前可用房间工具和硬性守卫，返回统一卸载函数。 */
export function registerRoomTools(ctx: RoomToolContext, operations: RoomOperations): () => void {
  const guard = new ToolGuard(operations, session => ctx.agents.turnBoundaryOf(session));
  const failures = new WeakMap<ToolExecution, BlockingError>();
  const active = new WeakMap<RoomToolAgent['session'], Promise<unknown>>();
  const disposers: (() => void)[] = [];
  const dispose = () => {
    for (const detach of disposers.splice(0).reverse()) detach();
  };
  try {
    disposers.push(ctx.tools.guard(exec => businessError(guard.check(exec.agent, exec.name))));
    disposers.push(ctx.on('tools/post-execute', async (exec, _result, next) => {
      const failure = failures.get(exec);
      if (!failure) return next();
      return { kind: 'block', info: failure.info, feedback: [{ type: 'text', text: failure.reason }] };
    }));
    const definitions = [roomMessage(operations), nodeResult(operations), planSubmit(operations), roomFinishTurn(operations),
      ...taskTools(operations), ...roomMemberTools(operations)];
    for (const definition of definitions) {
      const { name, description, input } = definition;
      disposers.push(ctx.tools.register({
        name, description, parameters: nativeSchema(z.toJSONSchema(input, { io: 'input' })),
        output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
        async execute(args, exec) {
          const agent = exec.agent;
          try {
            if (!agent) throw new RoomToolError('room/forbidden', '缺少原生 Agent 身份');
            const initial = guard.modelCall(agent, name, exec.callId);
            const invoke = async () => {
              exec.signal.throwIfAborted();
              const call = guard.modelCall(agent, name, exec.callId);
              if (call.turn !== initial.turn) throw new RoomToolError('room/forbidden', '工具调用的原生回合已变化');
              const outcome = await definition.run(call, args);
              if (outcome.conclude) guard.conclude(agent, call, exec);
              return outcome.value;
            };
            // 同一会话的并行工具等前一项落账，再核验原回合和权限。
            const session = agent.session;
            const previous = active.get(session);
            const pending = previous ? previous.then(invoke, invoke) : invoke();
            active.set(session, pending);
            try { return await pending; }
            finally { if (active.get(session) === pending) active.delete(session); }
          } catch (error) {
            const failure = businessError(error);
            if (failure) failures.set(exec, failure);
            throw error;
          }
        },
      }, { when: scope => guard.canUse(scope.agent, name) }));
    }
    return dispose;
  } catch (error) {
    dispose();
    throw error;
  }
}
