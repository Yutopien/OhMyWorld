import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { requireTree } from '../../src/domain/GitWorktrees';
import { describe, expect, it, vi } from 'vitest';
import { parseDocument } from 'yaml';
import { AgentRuntime, SessionReaders, compactIdleAgent } from '../../src/runtime';
import type { AgentRuntimeContext, NativeAgentContext, RuntimePrompt } from '../../src/runtime';
import type { AgentRecord, ModelReference } from '../../src/types';

function member(overrides: Partial<AgentRecord> = {}): AgentRecord {
  return {
    agentId: 'member', sessionId: 'member', parentAgentId: 'root', roomId: 'root',
    name: '专员', role: '实现', lifecycle: 'resident', inRoster: true, status: 'active',
    provider: 'dsh', model: 'original', reasoningEffort: 'high', maxTokens: 1200,
    promptProfile: { rolePrompt: '实现需求' }, tools: { allow: ['read', 'send_message', 'ask_user_question'] },
    skills: ['coding'], exitGate: 'none', ...overrides,
  };
}

type Section = Parameters<RuntimePrompt<string>['section']>[0];
type ContextSection = Parameters<RuntimePrompt<string>['context']>[0];
type Assembly = Awaited<ReturnType<RuntimePrompt<string>['assemble']>>;
type Controls = { maxTokens?: number; provider?: string };
type FakeSession = { id: string; events: string[]; cwd?: string };

class FakeAgent {
  status: 'idle' | 'running' = 'idle';
  selected: Omit<ModelReference, 'maxTokens'> | undefined;
  readonly idleWaiters: (() => void)[] = [];
  readonly nextTurn: unknown[] = [];
  readonly nextStep: unknown[] = [];
  readonly inbox = {
    nextTurn: this.nextTurn, nextStep: this.nextStep,
    clear: vi.fn(() => { this.nextTurn.length = 0; this.nextStep.length = 0; }),
  };
  readonly model = { select: vi.fn((model: Omit<ModelReference, 'maxTokens'>) => { this.selected = model; }) };
  readonly cancel = vi.fn(() => this.end());
  readonly whenIdle = () => this.status === 'idle' ? Promise.resolve() : new Promise<void>(resolve => this.idleWaiters.push(resolve));
  onEvent?: (session: FakeSession, event: { type: string }) => void;
  onClaim?: (payload: { agent: FakeAgent }) => void;
  onStatus?: (payload: { agent: FakeAgent; status: 'idle' | 'running' }) => void;
  onRequest?: (payload: { agent: FakeAgent }, next: () => Promise<Controls>) => Promise<Controls>;
  onSkills?: () => Promise<void>;

  constructor(readonly id: string, readonly session: FakeSession) {}

  turn(): void {
    this.status = 'running';
    this.session.events.push('turn/start');
    this.onEvent?.(this.session, { type: 'turn/start' });
    this.claim();
  }

  claim(): void { this.onClaim?.({ agent: this }); }

  end(): void {
    this.status = 'idle';
    this.onStatus?.({ agent: this, status: 'idle' });
    for (const resolve of this.idleWaiters.splice(0)) resolve();
  }
}

type Hooks =
  | [event: 'skills/change', listener: NonNullable<FakeAgent['onSkills']>]
  | [event: 'session/event', listener: NonNullable<FakeAgent['onEvent']>]
  | [event: 'agent/status', listener: NonNullable<FakeAgent['onStatus']>]
  | [event: 'agent/inbox/claimed', listener: NonNullable<FakeAgent['onClaim']>]
  | [event: 'agent/request', listener: NonNullable<FakeAgent['onRequest']>];

type Ports = AgentRuntimeContext<FakeAgent, string>;

function fixture(transform: (assembly: Assembly) => Assembly = assembly => assembly, workspace?: string) {
  const skillPaths = new Map<string, string>();
  const tools = new Map<string, Parameters<NonNullable<NativeAgentContext<FakeAgent, string>['tools']['guard']>>[0]>();
  const currentSandbox = vi.fn<() => 'read-only' | 'workspace-write'>(() => 'workspace-write');
  const attachSession = vi.fn(async (_id: string) => {});
  const records = new Map<string, AgentRecord>();
  const sessions = new Map<string, FakeSession>();
  const live = new Map<string, FakeAgent>();
  const prompts = new Map<string, RuntimePrompt<string>>();
  const contexts = new Map<string, ContextSection>();
  const guards = new Map<string, AgentRecord>();
  const masks = new Map<string, Set<string>>();
  const restriction = vi.fn();
  const sandbox = vi.fn();
  const archivedSessionIds: string[] = [];
  const archived = vi.fn(async (id: string) => { archivedSessionIds.push(id); });
  const error = vi.fn();
  const task = new Map<string, string>();
  const knownSkills = ['coding', 'research'];
  const listModels = vi.fn(async (provider: string) => {
    if (provider !== 'dsh') throw new Error('missing adapter');
    return [{ id: 'original' }, { id: 'updated' }];
  });
  const previousOpens: string[] = [];

  async function publish(id: string, setup: Parameters<Ports['agents']['create']>[0]['setup']) {
    const session = sessions.get(id);
    if (session === undefined) throw new Error('Session 不存在');
    const agent = new FakeAgent(id, session);
    const sections: Section[] = [{ name: 'harness:identity', text: 'DSH', order: -1000 }];
    const prompt: RuntimePrompt<string> = {
      section(section) { sections.push(section); return () => undefined; },
      context(context) { contexts.set(id, context); return () => undefined; },
      async assemble({ scope }) {
        if (scope !== id) throw new Error('作用域没有绑定到当前成员');
        return transform({ sections: sections.toSorted((left, right) => left.order - right.order).map(({ name, text }) => ({
          name, text: typeof text === 'function' ? text() : text,
        })) });
      },
    };
    const masked = new Set<string>();
    masks.set(id, masked);
    const context: NativeAgentContext<FakeAgent, string> = {
      systemPrompt: prompt,
      tools: {
        restrict(filter) { restriction(id, filter); return () => undefined; },
        guard(check) { tools.set(id, check); return () => { tools.delete(id); }; },
      },
      skills: {
        list: async ({ cwd }) => { skillPaths.set(id, cwd); return knownSkills.map(name => ({ name })); },
        register(skill) {
          expect(skill.invocation).toEqual({ modelInvocable: false, userInvocable: false });
          masked.add(skill.name);
          return () => undefined;
        },
      },
      on(...hook: Hooks) {
        switch (hook[0]) {
          case 'skills/change': agent.onSkills = hook[1]; break;
          case 'session/event': agent.onEvent = hook[1]; break;
          case 'agent/status': agent.onStatus = hook[1]; break;
          case 'agent/inbox/claimed': agent.onClaim = hook[1]; break;
          case 'agent/request': agent.onRequest = hook[1]; break;
        }
        return () => undefined;
      },
    };
    await setup(context, agent);
    prompts.set(id, prompt);
    live.set(id, agent);
    const dispose = vi.fn(async () => { live.delete(id); });
    return { agent, dispose };
  }

  const ctx: Ports = {
    agents: {
      get: vi.fn(id => live.get(id)),
      create: vi.fn(async ({ sessionId, setup, meta }) => {
        if (sessions.has(sessionId)) throw new Error('Session 已存在');
        sessions.set(sessionId, { id: sessionId, events: [], cwd: meta.cwd });
        return publish(sessionId, setup);
      }),
      resume: vi.fn(async ({ resumeSessionId, setup }) => {
        previousOpens.push(resumeSessionId);
        return publish(resumeSessionId, setup);
      }),
    },
    sessionPersistence: { stat: vi.fn(async id => sessions.get(id)) },
    workspaceRegistry: { archivedSessionIds, archiveSession: archived, list: () => [{ sessionIds: ['root'], attachSession }] },
    llm: { listModels },
  };
  const composePreset = vi.fn(async () => undefined);
  const runtime = new AgentRuntime(ctx, {
    scopeOf: agent => agent.id,
    workingDirectory: agent => agent.session.cwd ?? '', currentSandbox,
    readTask: taskId => ({ taskId, roomId: 'root', runId: 'run', status: 'running', attempt: 1, retryCount: 0, reworkCount: 0,
      execution: 'temporary-agent', assigneeId: 'temp', priority: 'normal', taskVersion: 1, objective: 'test', title: 'test',
      acceptance: [], writeScope: [], dependsOn: [], createdBy: 'root', createdAt: 1, updatedAt: 1 }),
    environment: roomId => ({ workingDirectory: workspace ?? `C:/workspace/${roomId}`, gitWorktrees: !!workspace, sandbox: 'workspace-write', modePrompt: '房间协作规则' }),
    readMember: id => records.get(id), composePreset, setSandbox: sandbox,
    defaultMemberTools: () => ['read', 'node_result'],
    restrictableTools: () => new Set(['read', 'write', 'bash', 'send_message', 'subagent', 'wait_agent', 'interrupt_agent', 'ask_user_question',
      'subagent_fork', 'workflow', 'node_result', 'schedule_create', 'pwsh']),
    installGuard: (_context, agent, record) => { guards.set(agent.id, record); },
    taskPrompt: record => task.get(record.agentId) ?? '',
    onConfigurationError: error,
  });
  const cold = (record: AgentRecord) => {
    records.set(record.agentId, record);
    const session = { id: record.sessionId, events: ['既有会话', '产物引用'] };
    sessions.set(record.sessionId, session);
    return session;
  };
  const root = member({ agentId: 'root', sessionId: 'root' });
  delete root.parentAgentId;
  const assembly = async (id: string) => {
    const prompt = prompts.get(id);
    if (prompt === undefined) throw new Error('成员尚未装配');
    return (await prompt.assemble({ scope: id })).sections;
  };
  return { ctx, runtime, records, sessions, live, restriction, masks, sandbox, guards, archived, knownSkills,
    cold, root, composePreset, assembly, contexts, task, previousOpens, error, skillPaths, attachSession, tools, currentSandbox };
}

const role = (sections: Assembly['sections']) => sections.find(section => section.name === 'multiagent.l2.role')?.text;

describe('成员运行时', () => {
  it('真实 Git 工作树隔离常驻和临时成员，重建保留改动，投递和冷恢复拒绝目录漂移或树丢失', async () => {
    const base = await realpath(await mkdtemp(join(tmpdir(), 'room-worktree-')));
    try {
      const workspace = join(base, 'main');
      await mkdir(workspace);
      const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
      git(workspace, 'init', '-q', '-b', 'main');
      git(workspace, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-qm', 'init');
      const f = fixture(undefined, workspace);
      const root = await f.runtime.create(f.root);
      expect(root.session.cwd).toBe(workspace);
      const resident = member();
      const temporary = member({ agentId: 'temp', sessionId: 'temp', lifecycle: 'temporary', inRoster: false,
        parentAgentId: resident.agentId, currentTaskId: 'task' });
      const child = await f.runtime.create(resident, f.root);
      const temp = await f.runtime.create(temporary, resident);
      const tree = (agentId: string) => requireTree({ workspace, roomId: 'root', agentId });
      const cwd = tree('member');
      const temporaryCwd = tree('temp');
      expect(new Set([workspace, cwd, temporaryCwd]).size).toBe(3);
      expect(child.session.cwd).toBe(cwd);
      expect(temp.session.cwd).toBe(temporaryCwd);
      expect(f.skillPaths).toEqual(new Map([['root', workspace], ['member', cwd], ['temp', temporaryCwd]]));
      expect(f.sandbox).toHaveBeenCalledWith(temp, 'workspace-write');
      expect(f.attachSession).not.toHaveBeenCalled();
      expect(await f.runtime.forDelivery(temporary)).toMatchObject({ kind: 'ready' });
      const branch = git(cwd, 'branch', '--show-current');
      expect(branch).not.toBe('main');
      expect(git(temporaryCwd, 'branch', '--show-current')).not.toBe(branch);
      await writeFile(join(cwd, 'draft.txt'), 'uncommitted');
      expect(git(workspace, 'status', '--porcelain')).toBe('');
      await f.runtime.updateConfiguration(resident, resident, 'idle-rebuild', async () => {});
      expect(f.live.get('member')?.session.cwd).toBe(cwd);
      expect(await readFile(join(cwd, 'draft.txt'), 'utf8')).toBe('uncommitted');
      const restart = fixture(undefined, workspace);
      for (const record of [resident, temporary]) {
        restart.records.set(record.agentId, record);
        restart.sessions.set(record.sessionId, f.sessions.get(record.sessionId)!);
      }
      await Promise.all([restart.runtime.forDelivery(temporary), restart.runtime.forDelivery(temporary)]);
      expect(restart.previousOpens).toEqual(['temp']);
      expect(restart.skillPaths.get('temp')).toBe(temporaryCwd);
      await restart.runtime.archive(temporary);
      expect(tree('temp')).toBe(temporaryCwd);
      const guard = f.tools.get('member')!;
      expect(guard({ name: 'read', arguments: {} })).toBeUndefined();
      expect(guard({ name: 'working_directory', arguments: { cd: workspace } })).toContain('保留');
      f.currentSandbox.mockReturnValueOnce('read-only');
      expect(guard({ name: 'write', arguments: {} })).toContain('沙箱');
      child.session.cwd = workspace;
      expect(guard({ name: 'read', arguments: {} })).toContain('工作目录');
      expect(await f.runtime.forDelivery(resident)).toMatchObject({ kind: 'resume-failed' });
      expect(await restart.runtime.forDelivery(resident)).toMatchObject({ kind: 'resume-failed' });
      expect(restart.live.has('member')).toBe(false);
      child.session.cwd = cwd;
      await rename(cwd, join(base, 'offline'));
      expect(await f.runtime.forDelivery(resident)).toMatchObject({ kind: 'resume-failed' });
      await expect(f.runtime.verifyWorkspace(resident)).rejects.toThrow();
      expect(await restart.runtime.forDelivery(resident)).toMatchObject({ kind: 'resume-failed' });
      expect(restart.previousOpens).toEqual(['temp', 'member']);
      await expect(realpath(cwd)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(git(workspace, 'branch', '--list', branch)).toContain(branch);
    } finally { await rm(base, { recursive: true, force: true }); }
  }, 30_000);

  it('创建和冷恢复使用同一成员预设，预设缺失时不降级到默认组合', async () => {
    const record = member({ presetId: 'minimal', pluginTemplateId: 'reader' });
    const f = fixture();
    const agent = await f.runtime.create(record, f.root);
    expect(f.ctx.agents.create).toHaveBeenCalledWith(expect.objectContaining({
      meta: expect.objectContaining({ agentPreset: 'minimal', parentSession: 'root' }),
    }));
    expect(f.composePreset).toHaveBeenCalledWith(expect.anything(), agent, 'root', 'minimal');
    const restart = fixture();
    restart.cold(record);
    const error = new Error('预设已卸载');
    restart.composePreset.mockRejectedValueOnce(error);
    expect(await restart.runtime.forDelivery(record)).toEqual({ kind: 'resume-failed', error });
    expect(restart.composePreset).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.anything(), 'root', 'minimal');
    expect(restart.live.size).toBe(0);
  });

  it('预设未指定白名单时保留基础能力，不自动授予预设附带的调度和终端工具', async () => {
    const f = fixture();
    const record = member({ presetId: 'standard', pluginTemplateId: 'basic', tools: { allowTemporaryOverride: false } });
    await f.runtime.create(record, f.root);
    expect(f.restriction).toHaveBeenCalledWith('member', {
      allow: ['read', 'node_result'], deny: expect.arrayContaining(['subagent_fork', 'workflow', 'ask_user_question']),
    });
  });

  it('仅加入根会话所在工作区，导航写入失败仍保留可用成员', async () => {
    const f = fixture();
    const unrelated = vi.fn();
    const failure = new Error('工作区不可写');
    const attachSession = vi.fn().mockRejectedValue(failure);
    Object.assign(f.ctx.workspaceRegistry, { list: () => [
      { sessionIds: ['other'], attachSession: unrelated }, { sessionIds: ['root'], attachSession },
    ] });
    const record = member();
    const agent = await f.runtime.create(record, f.root);
    expect(attachSession).toHaveBeenCalledWith(record.sessionId);
    expect(unrelated).not.toHaveBeenCalled();
    expect(f.error).toHaveBeenCalledWith(record, failure);
    expect(f.live.get(record.agentId)).toBe(agent);
  });

  it('独立创建沿用根工作区和房间 sandbox，原生回放只记录会话血缘', async () => {
    const f = fixture();
    const record = member();
    const agent = await f.runtime.create(record, f.root);
    expect(f.ctx.agents.create).toHaveBeenCalledWith({ sessionId: 'member',
      meta: { cwd: 'C:/workspace/root', parentSession: 'root' },
      agentOptions: { provider: 'dsh', model: 'original', reasoningEffort: 'high', maxTokens: 1200 }, setup: expect.any(Function),
    });
    expect(f.sandbox).toHaveBeenCalledWith(agent, 'workspace-write');
    expect(f.composePreset).toHaveBeenCalledOnce();
    expect(f.restriction).toHaveBeenCalledWith('member', { allow: ['read'], deny: expect.arrayContaining([
      'bash', 'write', 'send_message', 'subagent', 'wait_agent', 'interrupt_agent', 'ask_user_question',
    ]) });
    expect(f.masks.get('member')).toEqual(new Set(['research']));
    f.knownSkills.push('new-skill');
    await agent.onSkills?.();
    expect(f.masks.get('member')).toEqual(new Set(['research', 'new-skill']));
    expect(f.guards.get('member')).toEqual(record);
    expect(agent.session.events).toEqual([]);
  });

  it('在线直接复用，并发冷恢复只开同一个原 Session 并重新装配各项配置', async () => {
    const f = fixture();
    const record = member();
    const session = f.cold(record);
    const results = await Promise.all(Array.from({ length: 8 }, () => f.runtime.forDelivery(record)));
    const agent = f.live.get('member');
    expect(agent?.session).toBe(session);
    expect(agent?.selected).toEqual({ provider: 'dsh', model: 'original', reasoningEffort: 'high' });
    for (const result of results) expect(result).toEqual({ kind: 'ready', agent });
    expect(f.ctx.agents.resume).toHaveBeenCalledOnce();
    expect(f.ctx.sessionPersistence.stat).toHaveBeenCalledOnce();
    expect(f.composePreset).toHaveBeenCalledOnce();
    expect(f.masks.get('member')).toEqual(new Set(['research']));
    expect(f.guards.get('member')).toEqual(record);
    expect(role(await f.assembly('member'))).toBe('实现需求');
    expect(await f.runtime.forDelivery(record)).toEqual({ kind: 'ready', agent });
    expect(f.ctx.sessionPersistence.stat).toHaveBeenCalledOnce();
  });

  it('按根、直属成员、下一层的顺序恢复而且各自保留原 Session', async () => {
    const f = fixture();
    const grandchild = member({ agentId: 'grandchild', sessionId: 'grandchild', parentAgentId: 'member' });
    const direct = member();
    for (const record of [grandchild, direct, f.root]) f.cold(record);
    const results = await f.runtime.restoreRoster(f.root, [grandchild, direct]);
    expect(f.previousOpens).toEqual(['root', 'member', 'grandchild']);
    expect([...results.values()].every(result => result.kind === 'ready')).toBe(true);
    expect(f.live.get('grandchild')?.session).toBe(f.sessions.get('grandchild'));
  });

  it('区分创建中、拒投、失联和冷恢复失败，不误唤醒在线档案', async () => {
    const f = fixture();
    const record = member();
    await f.runtime.create(record, f.root);
    for (const blocked of [undefined, member({ status: 'archived' }), member({ inRoster: false, lifecycle: 'temporary' })]) {
      expect(await f.runtime.forDelivery(blocked)).toMatchObject({ kind: 'unknown-target', reason: 'ineligible' });
    }
    expect(await f.runtime.forDelivery(member({ status: 'creating' }))).toEqual({ kind: 'creating' });
    expect(await f.runtime.forDelivery(member({ status: 'orphaned' }))).toMatchObject({ reason: 'session_missing' });
    const missing = member({ agentId: 'missing', sessionId: 'missing' });
    f.records.set(missing.agentId, missing);
    expect(await f.runtime.forDelivery(missing)).toMatchObject({ reason: 'session_missing' });
    expect(f.ctx.agents.resume).not.toHaveBeenCalled();
    const failed = member({ agentId: 'failed', sessionId: 'failed', provider: 'missing' });
    f.cold(failed);
    expect(await f.runtime.forDelivery(failed)).toMatchObject({ kind: 'resume-failed' });
    expect(f.ctx.agents.resume).not.toHaveBeenCalled();
  });

  it.each([
    ['缺平台段', (sections: Assembly['sections']) => sections.filter(section => section.name !== 'multiagent.l0.platform')],
    ['重复平台段', (sections: Assembly['sections']) => [...sections, ...sections.filter(section => section.name === 'multiagent.l0.platform')]],
    ['平台和模式错序', (sections: Assembly['sections']) => [...sections].reverse()],
    ['模式段被其他作用域污染', (sections: Assembly['sections']) => sections.map(section => section.name === 'multiagent.l1.mode'
      ? { ...section, text: '另一房间的规则' } : section)],
  ] as const)('实际装配出现%s时拒绝启动并允许清理半成品', async (_label, mutate) => {
    const f = fixture(assembly => ({ sections: mutate(assembly.sections) }));
    const record = member();
    await expect(f.runtime.create(record, f.root)).rejects.toThrow('房间提示词装配无效');
    expect(f.live.size).toBe(0);
    await f.runtime.discardCreation(record);
    expect(f.archived).toHaveBeenCalledWith('member');
  });

  it('独立装配 L0 至 L3，角色不会串用，任务上下文按请求重读', async () => {
    const f = fixture();
    const record = member();
    await f.runtime.create(record, f.root);
    const sibling = member({ agentId: 'other', sessionId: 'other', promptProfile: { rolePrompt: '审阅产物' } });
    await f.runtime.create(sibling, f.root);
    const sections = await f.assembly('member');
    expect(sections.map(section => section.name)).toEqual(['harness:identity', 'multiagent.l0.platform', 'multiagent.l1.mode', 'multiagent.l2.role']);
    expect(role(sections)).toBe('实现需求');
    expect(role(await f.assembly('other'))).toBe('审阅产物');
    const layer = f.contexts.get('member');
    expect(layer).toMatchObject({ name: 'multiagent.l3.task', order: 100, required: true });
    const text = layer?.text;
    if (typeof text !== 'function') throw new Error('任务层应按请求读取');
    f.task.set('member', '第一次输入');
    expect(text()).toBe('第一次输入');
    f.task.set('member', '新的上游产物');
    expect(text()).toBe('新的上游产物');
    expect(await f.assembly('member')).toEqual(sections);
  });

  it('新模型、角色和输出上限从下一轮生效，同轮后续领取继续用旧配置', async () => {
    const f = fixture();
    const record = member({ budget: { limit: 100, policy: 'alert' } });
    const agent = await f.runtime.create(record, f.root);
    agent.turn();
    const next = member({ model: 'updated', promptProfile: { rolePrompt: '审阅新方案' }, maxTokens: 2500,
      budget: { limit: 300, policy: 'alert' },
    });
    const persist = vi.fn(async () => { f.records.set(next.agentId, next); });
    await f.runtime.updateConfiguration(record, next, 'next-turn', persist);
    agent.claim();
    expect(persist).toHaveBeenCalledOnce();
    expect(agent.selected?.model).toBe('original');
    expect(f.runtime.currentConfiguration('member')?.budget?.limit).toBe(100);
    expect(role(await f.assembly('member'))).toBe('实现需求');
    expect(await agent.onRequest?.({ agent }, async () => ({ maxTokens: 1200 }))).toEqual({ maxTokens: 1200 });
    agent.turn();
    expect(agent.selected?.model).toBe('updated');
    expect(f.runtime.currentConfiguration('member')?.budget?.limit).toBe(300);
    expect(role(await f.assembly('member'))).toBe('审阅新方案');
    expect(await agent.onRequest?.({ agent }, async () => ({ maxTokens: 1200, provider: 'dsh' }))).toEqual({ maxTokens: 2500, provider: 'dsh' });
    expect(f.ctx.agents.resume).not.toHaveBeenCalled();
  });

  it('放宽能力等到真正空闲才重建，并保留会话历史、产物引用和技能隔离', async () => {
    const f = fixture();
    const record = member();
    const session = f.cold(record);
    await f.runtime.forDelivery(record);
    const agent = f.live.get('member');
    if (agent === undefined) throw new Error('未恢复成员');
    agent.turn();
    const next = member({ tools: { allow: ['read', 'write'] }, skills: ['research'] });
    await f.runtime.updateConfiguration(record, next, 'idle-rebuild', async () => { f.records.set('member', next); });
    expect(f.live.get('member')).toBe(agent);
    expect(f.ctx.agents.resume).toHaveBeenCalledOnce();
    agent.end();
    await vi.waitFor(() => {
      expect(f.live.get('member')?.session).toBe(session);
      expect(f.live.get('member')).not.toBe(agent);
    });
    expect(f.ctx.agents.resume).toHaveBeenCalledTimes(2);
    expect(f.restriction).toHaveBeenLastCalledWith('member', { allow: ['read', 'write'], deny: expect.not.arrayContaining(['write']) });
    expect(f.masks.get('member')).toEqual(new Set(['coding']));
    expect(session.events).toEqual(['既有会话', '产物引用', 'turn/start']);
    expect(f.error).not.toHaveBeenCalled();
  });

  it('模型缺失在创建和装配之前拦下并指向 DSH 设置', async () => {
    const f = fixture();
    for (const record of [member({ model: 'unknown' }), member({ provider: 'unknown' })]) {
      await expect(f.runtime.create(record, f.root)).rejects.toThrow('DSH 设置');
    }
    expect(f.ctx.agents.create).not.toHaveBeenCalled();
    expect(f.composePreset).not.toHaveBeenCalled();
  });

  it('普通停止保留队列，归档清队列并释放实例，缺失的 Session 也能完成档案移除', async () => {
    const f = fixture();
    const record = member();
    const agent = await f.runtime.create(record, f.root);
    agent.turn();
    agent.nextTurn.push({ id: 'queued' });
    await f.runtime.stop(record);
    expect(agent.cancel).toHaveBeenCalledWith({ kind: 'user' }, { keepInbox: true });
    expect(agent.nextTurn).toHaveLength(1);
    await f.runtime.archive(record);
    expect(agent.inbox.clear).toHaveBeenCalledOnce();
    expect(f.archived).toHaveBeenCalledWith('member');
    expect(f.live.has('member')).toBe(false);
    expect(f.sessions.has('member')).toBe(true);
    expect(await f.runtime.forDelivery(record)).toMatchObject({ kind: 'unknown-target', reason: 'ineligible' });
    expect(f.ctx.agents.resume).not.toHaveBeenCalled();
    await expect(f.runtime.archive(member({ agentId: 'gone', sessionId: 'gone', status: 'orphaned' }))).resolves.toBeUndefined();
    expect(f.archived).toHaveBeenCalledOnce();
  });
});

describe('原生会话读取与压缩', () => {
  it('离线用完整持久日志恢复 DSH Inbox 与四桶用量，不发起 Agent 恢复', async () => {
    const header = { id: 'cold' };
    const events = [{ type: 'agent/inbox/spliced' }, { type: 'assistant/message' }];
    const tokenUsage = { uncachedInputTokens: 3, cacheReadTokens: 2, cacheWriteTokens: 1, outputTokens: 7 };
    const inbox = { 'next-turn': [{ id: 'queued' }], 'next-step': [] };
    const close = vi.fn(async () => undefined);
    const restore = vi.fn(() => ({ snapshot: { values: { tokenUsage, inbox } } }));
    const live = { header, snapshotEvents: () => events };
    const stat = vi.fn(async () => header);
    const open = vi.fn(async () => ({ header, inheritedEventCount: 0, read: async () => ({ events }), close }));
    const snapshot = vi.fn(() => ({ values: { tokenUsage, inbox } }));
    const readers = new SessionReaders({
      sessions: { get: id => id === 'live' ? live : undefined },
      sessionPersistence: { stat, open }, sessionProjections: { snapshot, restore },
    });
    expect(await readers.read('live')).toEqual({ header, events, inbox, tokenUsage });
    expect(snapshot).toHaveBeenCalledWith(live, ['inbox', 'tokenUsage']);
    expect(open).not.toHaveBeenCalled();
    expect(await readers.read('cold')).toEqual({ header, events, inbox, tokenUsage });
    expect(open).toHaveBeenCalledWith('cold', 'read');
    expect(restore).toHaveBeenCalledWith({}, events, 0, header, 0);
    expect(close).toHaveBeenCalledOnce();
  });

  it('空闲手动压缩只调用 compactNow，原生压缩后轨迹与平台、模式提示仍可回放', async () => {
    const f = fixture();
    const record = member();
    const session = f.cold(record);
    const delivery = await f.runtime.forDelivery(record);
    if (delivery.kind !== 'ready') throw new Error('未恢复成员');
    const agent = delivery.agent;
    const sections = await f.assembly('member');
    const signal = new AbortController().signal;
    const compactNow = vi.fn(async (target: FakeAgent) => { target.session.events.push('compaction/applied'); return { applied: true }; });
    const native = { compactNow, compactRegion: vi.fn() };
    expect(await compactIdleAgent(agent, native, signal)).toEqual({ applied: true });
    expect(compactNow).toHaveBeenCalledWith(agent, signal);
    expect(native.compactRegion).not.toHaveBeenCalled();
    expect(session.events).toEqual(['既有会话', '产物引用', 'compaction/applied']);
    expect(await f.assembly('member')).toEqual(sections);
    agent.turn();
    await expect(compactIdleAgent(agent, native, signal)).rejects.toThrow('空闲后');
    expect(compactNow).toHaveBeenCalledOnce();
  });

  it('房间预设挂载 DSH 压缩后端和手动命令，沿用 Host 的自动压力与溢出恢复', async () => {
    const source = await readFile(new URL('../../cordis.patch.yml', import.meta.url), 'utf8');
    const patch = parseDocument(source, {
      customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: (value: string) => value }],
    });
    expect(patch.errors).toEqual([]);
    expect(patch.warnings).toEqual([]);
    const rows: unknown = patch.toJS();
    expect(rows).toEqual(expect.arrayContaining([expect.objectContaining({ insert: expect.arrayContaining([
      expect.objectContaining({ id: 'preset-multiagent-room', config: expect.objectContaining({ plugins: expect.arrayContaining([
        expect.objectContaining({ id: 'room-session-durability', config: expect.arrayContaining([
          expect.objectContaining({ name: '@deepseek-ai/dsh-session-checkpoint-policy' }),
          expect.objectContaining({ name: '@deepseek-ai/dsh-session-persistence-jsonl' }),
        ]) }),
        expect.objectContaining({ id: 'room-compaction', isolate: { compaction: true }, config: expect.arrayContaining([
          expect.objectContaining({ name: '@deepseek-ai/dsh-compaction-basic', config: { auto: false } }),
          expect.objectContaining({ name: '@deepseek-ai/dsh-command-compact' }),
        ]) }),
      ]) }) }),
    ]) })]));
  });
});
