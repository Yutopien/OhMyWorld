import { relative } from 'node:path';
import { provisionTree, requireTree } from '../domain/GitWorktrees';
import { isDeliveryEligible } from '../types';
import type { AgentRecord, ModelReference, TaskRecord } from '../types';
import { AgentSingleflight } from './AgentSingleflight';
import { modelOptions, setupAgent } from './agent-setup';
import type { AgentSetupAdapters, LiveConfiguration, NativeAgent, NativeAgentContext, RuntimeRoomEnvironment } from './agent-setup';

type Setup<A extends NativeAgent, Scope> = (context: NativeAgentContext<A, Scope>, agent: A) => Promise<void>;
interface NativeHandle<A> { agent: A; dispose(): Promise<void> }

/** 供运行时调用的 DSH Agent、模型目录、持久 Session 及原生归档入口。 */
export interface AgentRuntimeContext<A extends NativeAgent, Scope> {
  agents: {
    get(agentId: string): A | undefined;
    create(options: {
      sessionId: string;
      meta: { cwd: string; parentSession?: string; agentPreset?: string };
      agentOptions: ModelReference;
      setup: Setup<A, Scope>;
    }): Promise<NativeHandle<A>>;
    resume(options: {
      resumeSessionId: string;
      agentOptions: ModelReference;
      setup: Setup<A, Scope>;
    }): Promise<NativeHandle<A>>;
  };
  sessionPersistence: { stat(sessionId: string): Promise<unknown | undefined> };
  workspaceRegistry: {
    readonly archivedSessionIds: readonly string[];
    list?(): readonly { readonly sessionIds: readonly string[]; attachSession(sessionId: string): Promise<void> }[];
    archiveSession(sessionId: string): Promise<unknown>;
  };
  llm: { listModels(provider: string): Promise<readonly { id: string }[]> };
}

/** 运行时从上层读取已保存的房间环境及成员档案，并报告延迟重建失败。 */
export interface AgentRuntimeAdapters<A extends NativeAgent, Scope> extends AgentSetupAdapters<A, Scope> {
  /** 原生 Session 当前生效的 cwd，可能因工作目录切换而不同于创建时的 header。 */
  workingDirectory?(agent: A): string;
  currentSandbox?(agent: A): RuntimeRoomEnvironment['sandbox'];
  environment(roomId: string): RuntimeRoomEnvironment | Promise<RuntimeRoomEnvironment>;
  /** 在安装版 DSH 中显式注入成员作用域的配置服务。 */
  runSetup?(context: NativeAgentContext<A, Scope>, configure: (scoped: NativeAgentContext<A, Scope>) => Promise<LiveConfiguration>): Promise<LiveConfiguration>;
  readMember(agentId: string): AgentRecord | undefined | Promise<AgentRecord | undefined>;
  /** 临时执行者投递前从已提交账本读取它绑定的任务。 */
  readTask?(taskId: string): TaskRecord | undefined;
  onConfigurationError(member: AgentRecord, error: unknown): void;
}

/** 投递前的运行时检查结果，供上层区分等待、失联和冷恢复失败。 */
export type DeliveryAgent<A> =
  | { kind: 'ready'; agent: A }
  | { kind: 'creating' }
  | { kind: 'unknown-target'; code: 'room/unknown-target'; reason: 'ineligible' | 'session_missing' }
  | { kind: 'resume-failed'; error: unknown };

interface OwnedAgent<A> { handle: NativeHandle<A>; configuration: LiveConfiguration }

function unknownTarget(reason: 'ineligible' | 'session_missing'): DeliveryAgent<never> {
  return { kind: 'unknown-target', code: 'room/unknown-target', reason };
}

/** 创建、复用、冷恢复及管理房间独立成员，Session 记录由 DSH 保管。 */
export class AgentRuntime<A extends NativeAgent, Scope> {
  private readonly owned = new Map<string, OwnedAgent<A>>();
  private readonly recovering = new AgentSingleflight<DeliveryAgent<A>>();
  private readonly rebuilding = new AgentSingleflight<void>();
  private readonly rebuildRequests = new Map<string, AgentRecord>();
  private readonly closing = new Set<string>();
  private readonly freshSessions = new Set<string>();

  constructor(private readonly ctx: AgentRuntimeContext<A, Scope>, private readonly adapters: AgentRuntimeAdapters<A, Scope>) {}

  async validateModel(reference: ModelReference): Promise<void> {
    const hint = `模型 ${reference.provider}/${reference.model} 不可用，请在 DSH 设置中配置渠道并选择可用模型`;
    let models: readonly { id: string }[];
    try {
      models = await this.ctx.llm.listModels(reference.provider);
    } catch (error) {
      throw new Error(hint, { cause: error });
    }
    if (!models.some(model => model.id === reference.model)) throw new Error(hint);
  }

  async create(member: AgentRecord, parent?: AgentRecord): Promise<A> {
    if (member.agentId !== member.sessionId) throw new Error('DSH 成员与 Session 必须使用同一标识');
    if (parent?.agentId !== member.parentAgentId || (parent !== undefined && parent.roomId !== member.roomId)) {
      throw new Error('成员父级与房间档案不一致');
    }
    await this.validateModel(member);
    const room = await this.memberEnvironment(member, 'create');
    const agent = await this.publish(member, room, setup => this.ctx.agents.create({
      sessionId: member.sessionId,
      meta: { cwd: room.workingDirectory, ...(member.presetId && { agentPreset: member.presetId }),
        ...(parent === undefined ? {} : { parentSession: parent.sessionId }) },
      agentOptions: modelOptions(member),
      setup: (context, agent) => {
        this.freshSessions.add(member.sessionId);
        return setup(context, agent);
      },
    }));
    // parentSession 记录谱系。独立工作树是另一个 cwd，不能把成员会话绑定到原生根工作区。
    if (parent && member.lifecycle !== 'temporary' && !room.gitWorktrees) {
      try {
        const workspace = this.ctx.workspaceRegistry.list?.().find(item => item.sessionIds.includes(member.roomId));
        await workspace?.attachSession(member.sessionId);
      } catch (error) {
        // 导航故障不应让已创建的成员失联。
        this.adapters.onConfigurationError(member, error);
      }
    }
    return agent;
  }

  async discardCreation(member: AgentRecord): Promise<void> {
    if (!this.freshSessions.has(member.sessionId)) return;
    await this.archive(member);
  }

  async forDelivery(member: AgentRecord | undefined): Promise<DeliveryAgent<A>> {
    if (member === undefined || !this.canDeliver(member)) {
      return unknownTarget('ineligible');
    }
    if (member.status === 'creating') return { kind: 'creating' };
    if (member.status === 'orphaned') return unknownTarget('session_missing');
    const live = this.ctx.agents.get(member.agentId);
    const rebuild = this.rebuilding.get(member.agentId);
    if (rebuild !== undefined) {
      try { await rebuild; } catch (error) { return { kind: 'resume-failed', error }; }
      return this.forDelivery(member);
    }
    if (live !== undefined) {
      if (this.rebuildRequests.has(member.agentId) && this.canRebuild(live)) {
        try { await this.rebuild(member.agentId); } catch (error) { return { kind: 'resume-failed', error }; }
        return this.forDelivery(member);
      }
      return this.checkLive(member, live);
    }
    return this.recovering.run(member.agentId, async () => {
      try {
        const current = await this.adapters.readMember(member.agentId);
        if (current === undefined || current.roomId !== member.roomId || !this.canDeliver(current)) return unknownTarget('ineligible');
        if (current.status === 'orphaned') return unknownTarget('session_missing');
        if (current.status === 'creating') return { kind: 'creating' };
        const existing = this.ctx.agents.get(current.agentId);
        if (existing !== undefined) return this.checkLive(current, existing);
        if (await this.ctx.sessionPersistence.stat(current.sessionId) === undefined) return unknownTarget('session_missing');
        if (!this.canDeliver(current)) return unknownTarget('ineligible');
        const agent = await this.resume(current);
        return this.canDeliver(current) ? { kind: 'ready', agent } : unknownTarget('ineligible');
      } catch (error) {
        return { kind: 'resume-failed', error };
      }
    });
  }

  /** 按房间创建树由根向下核对成员，返回每个常驻成员自己的恢复结果。 */
  async restoreRoster(root: AgentRecord, members: readonly AgentRecord[]): Promise<ReadonlyMap<string, DeliveryAgent<A>>> {
    const children = new Map<string, AgentRecord[]>();
    for (const member of members) {
      if (member.roomId !== root.roomId || member.parentAgentId === undefined) continue;
      const siblings = children.get(member.parentAgentId) ?? [];
      siblings.push(member);
      children.set(member.parentAgentId, siblings);
    }
    const results = new Map<string, DeliveryAgent<A>>();
    const visited = new Set<string>();
    const queue = [root];
    for (const member of queue) {
      if (visited.has(member.agentId)) continue;
      visited.add(member.agentId);
      if (member.inRoster) results.set(member.agentId, await this.forDelivery(member));
      for (const child of children.get(member.agentId) ?? []) queue.push(child);
    }
    return results;
  }

  /** 读取当前回合真正使用的配置，包括尚未切换到新版本的成员预算。 */
  currentConfiguration(agentId: string): AgentRecord | undefined {
    const owned = this.owned.get(agentId);
    if (owned === undefined || this.ctx.agents.get(agentId) !== owned.handle.agent) return undefined;
    return structuredClone(owned.configuration.current());
  }

  async updateConfiguration(
    previous: AgentRecord, next: AgentRecord, policy: 'next-turn' | 'idle-rebuild', persist: () => Promise<void>,
  ): Promise<void> {
    await this.validateModel(next);
    await persist();
    const id = previous.agentId;
    await this.recovering.get(id);
    await this.rebuilding.get(id);
    const owned = this.owned.get(id);
    const live = this.ctx.agents.get(id);
    if (owned === undefined || live !== owned.handle.agent || this.closing.has(id)) return;
    if (policy === 'next-turn' && !this.rebuildRequests.has(id)) {
      owned.configuration.update(next);
      return;
    }
    this.rebuildRequests.set(id, structuredClone(next));
    if (this.canRebuild(live)) await this.rebuild(id);
    else if (live.status === 'running') this.rebuildWhenIdle(live);
  }

  async stop(member: AgentRecord): Promise<void> {
    const agent = this.ctx.agents.get(member.agentId);
    if (agent === undefined) return;
    agent.cancel({ kind: 'user' }, { keepInbox: true });
    await agent.whenIdle();
  }

  async release(member: AgentRecord): Promise<void> {
    this.closing.add(member.agentId);
    try {
      await this.recovering.get(member.agentId);
      await this.rebuilding.get(member.agentId);
      this.rebuildRequests.delete(member.agentId);
      await this.dispose(member.agentId);
    } finally {
      this.closing.delete(member.agentId);
    }
  }

  async archive(member: AgentRecord): Promise<void> {
    this.closing.add(member.agentId);
    try {
      await this.recovering.get(member.agentId);
      await this.rebuilding.get(member.agentId);
      this.rebuildRequests.delete(member.agentId);
      await this.stop(member);
      const live = this.ctx.agents.get(member.agentId);
      live?.inbox.clear();
      if (live !== undefined || await this.ctx.sessionPersistence.stat(member.sessionId) !== undefined) {
        await this.ctx.workspaceRegistry.archiveSession(member.sessionId);
      }
      await this.dispose(member.agentId);
      this.freshSessions.delete(member.sessionId);
    } finally {
      this.closing.delete(member.agentId);
    }
  }

  private canDeliver(member: AgentRecord): boolean {
    const task = member.lifecycle === 'temporary' && member.currentTaskId !== undefined
      ? this.adapters.readTask?.(member.currentTaskId) : undefined;
    return isDeliveryEligible(member, task) && !this.closing.has(member.agentId)
      && !this.ctx.workspaceRegistry.archivedSessionIds.includes(member.sessionId);
  }

  // 仅首次创建允许分配新树。恢复、重建和存活实例投递都必须找到原树。
  private async memberEnvironment(member: AgentRecord, action: 'create' | 'existing'): Promise<RuntimeRoomEnvironment> {
    const room = await this.adapters.environment(member.roomId);
    if (!room.gitWorktrees || member.sessionId === member.roomId) return room;
    const key = { workspace: room.workingDirectory, roomId: member.roomId, agentId: member.agentId };
    return { ...room, workingDirectory: action === 'create' ? provisionTree(key) : requireTree(key) };
  }

  private checkDirectory(member: AgentRecord, agent: A, room: RuntimeRoomEnvironment, beforeSetup = false): void {
    if (!room.gitWorktrees || member.sessionId === member.roomId) return;
    const cwd = this.adapters.workingDirectory?.(agent);
    if (!cwd || relative(room.workingDirectory, cwd) !== '') throw new Error('成员 Session 的工作目录与已登记的 Git 工作树不一致');
    if (!beforeSetup && this.adapters.currentSandbox && this.adapters.currentSandbox(agent) !== room.sandbox) {
      throw new Error('成员 Session 的沙箱模式与房间不一致');
    }
  }

  async verifyWorkspace(member: AgentRecord): Promise<void> {
    const room = await this.memberEnvironment(member, 'existing');
    const live = this.ctx.agents.get(member.agentId);
    if (live) this.checkDirectory(member, live, room);
  }

  private async checkLive(member: AgentRecord, agent: A): Promise<DeliveryAgent<A>> {
    try {
      const room = await this.memberEnvironment(member, 'existing');
      this.checkDirectory(member, agent, room);
      return this.canDeliver(member) ? { kind: 'ready', agent } : unknownTarget('ineligible');
    } catch (error) { return { kind: 'resume-failed', error }; }
  }

  private async resume(member: AgentRecord): Promise<A> {
    await this.validateModel(member);
    const room = await this.memberEnvironment(member, 'existing');
    return this.publish(member, room, setup => this.ctx.agents.resume({
      resumeSessionId: member.sessionId, agentOptions: modelOptions(member), setup,
    }));
  }

  private async publish(
    member: AgentRecord, room: RuntimeRoomEnvironment,
    open: (setup: Setup<A, Scope>) => Promise<NativeHandle<A>>,
  ): Promise<A> {
    let configuration: LiveConfiguration | undefined;
    const handle = await open(async (context, agent) => {
      this.checkDirectory(member, agent, room, true);
      const configure = async (scoped: NativeAgentContext<A, Scope>) => {
        const result = await setupAgent(scoped, agent, structuredClone(member), room, this.adapters, () => {
          if (this.rebuildRequests.has(agent.id)) this.rebuildWhenIdle(agent);
        });
        if (room.gitWorktrees && member.sessionId !== member.roomId) {
          this.checkDirectory(member, agent, room);
          if (!scoped.tools.guard) throw new Error('DSH 缺少工作树工具守卫');
          scoped.tools.guard(exec => {
            if (exec.name === 'working_directory' && exec.arguments && typeof exec.arguments === 'object' && 'cd' in exec.arguments) {
              return '房间成员须保留独立 Git 工作树作为工作目录';
            }
            try { this.checkDirectory(member, agent, room); }
            catch { return '成员工作目录或沙箱已变化，请先核验工作树'; }
          });
        }
        return result;
      };
      configuration = this.adapters.runSetup ? await this.adapters.runSetup(context, configure) : await configure(context);
    });
    if (configuration === undefined) {
      await handle.dispose();
      throw new Error('DSH 未执行成员装配');
    }
    this.owned.set(member.agentId, { handle, configuration });
    return handle.agent;
  }

  private async dispose(id: string): Promise<void> {
    const owned = this.owned.get(id);
    if (owned === undefined) return;
    this.owned.delete(id);
    await owned.handle.dispose();
  }

  private canRebuild(agent: A): boolean {
    return agent.status === 'idle' && agent.inbox.nextTurn.length === 0 && agent.inbox.nextStep.length === 0;
  }

  private rebuildWhenIdle(agent: A): void {
    void agent.whenIdle().then(async () => {
      if (this.canRebuild(agent)) await this.rebuild(agent.id);
    }).catch(error => {
      const record = this.rebuildRequests.get(agent.id);
      if (record !== undefined) this.adapters.onConfigurationError(record, error);
    });
  }

  private rebuild(id: string): Promise<void> {
    return this.rebuilding.run(id, async () => {
      const next = this.rebuildRequests.get(id);
      if (next === undefined || this.closing.has(id)) return;
      const live = this.ctx.agents.get(id);
      if (live !== undefined && !this.canRebuild(live)) {
        if (live.status === 'running') this.rebuildWhenIdle(live);
        return;
      }
      await this.dispose(id);
      if (!this.closing.has(id)) await this.resume(next);
      if (this.rebuildRequests.get(id) === next) this.rebuildRequests.delete(id);
    });
  }
}
