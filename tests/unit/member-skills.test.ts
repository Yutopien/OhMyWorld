import { describe, expect, it, vi } from 'vitest';
import { setupAgent } from '../../src/runtime/agent-setup';
import type { NativeAgent, NativeAgentContext, RuntimeRoomEnvironment } from '../../src/runtime/agent-setup';
import type { AgentRecord } from '../../src/types';

type Context = NativeAgentContext<NativeAgent, string>;
type Section = Parameters<Context['systemPrompt']['section']>[0];
const noop = () => {};
const text = (section: Section) => typeof section.text === 'string' ? section.text : section.text();
const skill = (name: string, modelInvocable = true) => ({ name, invocation: { modelInvocable } });

async function setup(skills: string[], tools: AgentRecord['tools'] = {}, mode: RuntimeRoomEnvironment['mode'] = 'roundtable') {
  const agent: NativeAgent = {
    id: 'speaker', status: 'idle', session: { id: 'speaker' }, model: { select: noop },
    inbox: { nextTurn: [], nextStep: [], clear: noop }, cancel: noop, whenIdle: async () => {},
  };
  const member: AgentRecord = {
    agentId: agent.id, sessionId: agent.id, roomId: 'room', parentAgentId: 'room', name: '成员', role: '专家',
    lifecycle: 'resident', inRoster: true, status: 'active', provider: 'p', model: 'm',
    promptProfile: { rolePrompt: '角色' }, tools, skills, exitGate: 'none',
  };
  const catalog = [skill('format'), skill('other'), skill('user-only', false)];
  const sections: Section[] = [];
  let task: Section;
  let refresh!: () => Promise<void>;
  let check!: Parameters<NonNullable<Context['tools']['guard']>>[0];
  const restrict = vi.fn(() => noop);
  const register = vi.fn(() => noop);
  const context: Context = {
    tools: { restrict, guard(fn) { check = fn; return noop; } },
    skills: { list: async () => catalog, register },
    systemPrompt: {
      section(section) { sections.push(section); return noop; },
      context(section) { task = section; return noop; },
      async assemble() { return { sections: sections.map(s => ({ name: s.name, text: text(s) })) }; },
    },
    on(event: string, fn: unknown) {
      if (event === 'skills/change') refresh = fn as typeof refresh;
      return noop;
    },
  };
  await setupAgent(context, agent, member, { mode, workingDirectory: '/room', sandbox: 'read-only', modePrompt: '模式' }, {
    scopeOf: a => a.id, composePreset: async () => {}, setSandbox: noop, installGuard: noop,
    restrictableTools: () => new Set(['skill', 'read']), taskPrompt: () => '议题',
  }, noop);
  return { check, refresh, catalog, register, restrict, prompt: () => text(task) };
}

describe('成员技能白名单', () => {
  it('圆桌仅提示已安装且模型可调用的分配技能，刷新目录时保留议题并更新指引', async () => {
    const f = await setup(['format', 'user-only', 'later'], { allow: ['skill'] });
    expect(f.prompt()).toContain('议题\n\n');
    expect(f.prompt()).toContain('["format"]');
    expect(f.prompt()).toContain('先用 skill');
    expect(f.prompt()).not.toMatch(/other|user-only|later/);
    expect(f.register).toHaveBeenCalledWith(expect.objectContaining({ name: 'other',
      invocation: { modelInvocable: false, userInvocable: false } }));
    f.catalog.push(skill('later'), skill('new-other'));
    expect(f.check({ name: 'skill', arguments: { name: 'new-other' } })).toBeTruthy();
    await f.refresh();
    expect(f.prompt()).toContain('["format","later"]');
    expect(f.register).toHaveBeenCalledTimes(2);
    expect(f.check({ name: 'skill', arguments: { name: 'format' } })).toBeUndefined();
    expect(f.check({ name: 'skill', arguments: null })).toBeTruthy();
    expect(f.check({ name: 'read', arguments: {} })).toBeUndefined();
  });

  it.each([{}, { allow: ['skill'] }])('空技能列表关闭 skill 工具 %j', async tools => {
    const f = await setup([], tools);
    expect(f.restrict).toHaveBeenCalledWith(expect.objectContaining({ deny: ['skill'] }));
    expect(f.prompt()).toContain('没有可由模型加载的技能');
    expect(f.check({ name: 'skill', arguments: { name: 'format' } })).toBeTruthy();
  });

  it.each([{ allow: ['read'] }, { allow: ['skill'], deny: ['skill'] }])('工具配置优先于已分配技能 %j', async tools => {
    const f = await setup(['format'], tools);
    expect(f.prompt()).not.toContain('format');
    expect(f.check({ name: 'skill', arguments: { name: 'format' } })).toBeTruthy();
  });

  it('其他模式保留任务提示，仍按成员白名单检查技能名', async () => {
    const f = await setup(['format'], {}, 'pipeline');
    expect(f.prompt()).toBe('议题');
    expect(f.check({ name: 'skill', arguments: { name: 'other' } })).toBeTruthy();
  });
});
