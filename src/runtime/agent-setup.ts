import type { AgentRecord, ModelReference } from '../types';
import { setupPrompt } from './prompt-sections';
import type { RuntimePrompt } from './prompt-sections';

/** 房间继承的 DSH 工作区文件权限。 */
export type RuntimeSandbox = 'read-only' | 'workspace-write' | 'danger-full-access';

/** DSH 原生运行原语所需的 Agent 接口。 */
export interface NativeAgent {
  readonly id: string;
  readonly status: 'idle' | 'running';
  readonly session: { readonly id: string };
  readonly inbox: { readonly nextTurn: readonly unknown[]; readonly nextStep: readonly unknown[]; clear(): void };
  readonly model: { select(model: Omit<ModelReference, 'maxTokens'>): void };
  cancel(cause: { kind: 'user' }, options: { keepInbox: true }): void;
  whenIdle(): Promise<void>;
}

interface RequestControls { maxTokens?: number }

/** scoped Agent 上下文中用于装配提示词和回合配置的 DSH 服务。 */
export interface NativeAgentContext<A extends NativeAgent, Scope> {
  systemPrompt: RuntimePrompt<Scope>;
  tools: { restrict(filter: { allow?: readonly string[]; deny?: readonly string[] }): () => void };
  skills: {
    list(options: { scope: Scope; cwd: string }): Promise<readonly { name: string }[]>;
    register(skill: {
      name: string; source: 'runtime'; description: string; content: string;
      invocation: { modelInvocable: false; userInvocable: false };
    }): () => void;
  };
  on(event: 'skills/change', listener: () => Promise<void>): () => void;
  on(event: 'agent/status', listener: (payload: { agent: A; status: 'idle' | 'running' }) => void): () => void;
  on(event: 'session/event', listener: (session: A['session'], event: { type: string }) => void): () => void;
  on(event: 'agent/inbox/claimed', listener: (payload: { agent: A }) => void): () => void;
  on(event: 'agent/request', listener: (
    payload: { agent: A }, next: () => Promise<RequestControls>,
  ) => Promise<RequestControls>): () => void;
}

/** 从根 Session 得到的房间环境，以及房间固定的模式提示词。 */
export interface RuntimeRoomEnvironment {
  workingDirectory: string;
  sandbox: RuntimeSandbox;
  modePrompt: string;
}

/** 由上层装配的 DSH 能力和房间任务上下文提供函数。 */
export interface AgentSetupAdapters<A extends NativeAgent, Scope> {
  scopeOf(agent: A): Scope;
  composePreset(context: NativeAgentContext<A, Scope>, agent: A, roomId: string): Promise<void>;
  configureFileTools?(context: NativeAgentContext<A, Scope>, member: AgentRecord): Promise<void>;
  setSandbox(agent: A, mode: RuntimeSandbox): void;
  restrictableTools(context: NativeAgentContext<A, Scope>, agent: A): ReadonlySet<string>;
  installGuard(context: NativeAgentContext<A, Scope>, agent: A, member: AgentRecord): void | Promise<void>;
  taskPrompt(member: AgentRecord): string;
}

const NATIVE_MESSAGE_TOOLS = ['send_message', 'subagent', 'wait_agent', 'interrupt_agent'];

export function modelOptions(member: AgentRecord): ModelReference {
  const { provider, model, reasoningEffort, maxTokens } = member;
  return {
    provider, model,
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
    ...(maxTokens === undefined ? {} : { maxTokens }),
  };
}

function selectModel(agent: NativeAgent, member: AgentRecord): void {
  const { maxTokens: _maxTokens, ...selection } = modelOptions(member);
  agent.model.select(selection);
}

export interface LiveConfiguration {
  current(): AgentRecord;
  update(member: AgentRecord): void;
}

export async function setupAgent<A extends NativeAgent, Scope>(
  context: NativeAgentContext<A, Scope>, agent: A, member: AgentRecord,
  room: RuntimeRoomEnvironment, adapters: AgentSetupAdapters<A, Scope>, onIdle: () => void,
): Promise<LiveConfiguration> {
  await adapters.composePreset(context, agent, member.roomId);
  adapters.setSandbox(agent, room.sandbox);
  await adapters.configureFileTools?.(context, member);
  const known = adapters.restrictableTools(context, agent);
  const allow = member.tools.allow;
  const deny = new Set([...NATIVE_MESSAGE_TOOLS, ...(member.tools.deny ?? [])]);
  if (member.parentAgentId !== undefined) deny.add('ask_user_question');
  for (const name of ['bash', 'write']) if (!allow?.includes(name)) deny.add(name);
  const allowed = allow?.filter(name => known.has(name) && !deny.has(name));
  const denied = [...deny].filter(name => known.has(name));
  if (allowed !== undefined || denied.length > 0) {
    context.tools.restrict({ ...(allowed === undefined ? {} : { allow: allowed }), deny: denied });
  }
  const scope = adapters.scopeOf(agent);
  const allowedSkills = new Set(member.skills);
  const maskedSkills = new Set<string>();
  const restrictSkills = async () => {
    const catalog = await context.skills.list({ scope, cwd: room.workingDirectory });
    for (const { name } of catalog) {
      if (allowedSkills.has(name) || maskedSkills.has(name)) continue;
      maskedSkills.add(name);
      context.skills.register({
        name, source: 'runtime', description: '房间未分配此技能', content: '',
        invocation: { modelInvocable: false, userInvocable: false },
      });
    }
  };
  await restrictSkills();
  context.on('skills/change', restrictSkills);
  await adapters.installGuard(context, agent, member);

  let effective = member;
  let pending: AgentRecord | undefined;
  let turn = 0;
  let pendingAfter = 0;
  const apply = (next: AgentRecord) => {
    selectModel(agent, next);
    effective = next;
    pending = undefined;
  };
  selectModel(agent, member);
  context.on('session/event', (session, event) => {
    if (session === agent.session && event.type === 'turn/start') turn += 1;
  });
  // The inbox emits its claim after the log append has returned and before model selection.
  context.on('agent/inbox/claimed', ({ agent: claimant }) => {
    if (claimant === agent && pending !== undefined && turn > pendingAfter) apply(pending);
  });
  context.on('agent/request', async ({ agent: requester }, next) => {
    const controls = await next();
    if (requester !== agent || effective.maxTokens === controls.maxTokens) return controls;
    // DSH persists request controls in the header. Drop the old override when the user clears it.
    const { maxTokens: _oldCap, ...rest } = controls;
    return effective.maxTokens === undefined ? rest : { ...rest, maxTokens: effective.maxTokens };
  });
  context.on('agent/status', ({ agent: changed, status }) => {
    if (changed === agent && status === 'idle') onIdle();
  });
  await setupPrompt(context.systemPrompt, scope, room.modePrompt,
    () => effective.promptProfile.rolePrompt ?? '', () => adapters.taskPrompt(effective));

  return {
    current: () => effective,
    update(next) {
      if (agent.status === 'idle') apply(next);
      else {
        pending = next;
        pendingAfter = turn;
      }
    },
  };
}
