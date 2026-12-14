import { describe, expect, it } from 'vitest';
import { TopologyEngine, TopologyError, type TopologyAgent } from '../../src/topology';
import type { DebateState } from '../../src/types/debate';
import { runSchema } from '../../src/types/runs';

const members: TopologyAgent[] = ['host', 'b', 'a'].map(agentId => ({
  agentId, name: agentId, role: '成员', lifecycle: 'resident', inRoster: true, status: 'active',
}));
const config = { topic: '辩题', pro: 'a', con: 'b', maxRounds: 2 };
const ready: DebateState = { version: 0, phase: 'ready', inputs: [], arguments: [] };
const speaking: DebateState = {
  version: 3, phase: 'speaking', inputs: [{ id: 'u1' }, { id: 'u2' }],
  arguments: [{ side: 'pro', id: 'a1', respondsTo: ['u1'] }],
  active: { id: 'dispatch', inputIds: ['u1'], turn: 'turn' },
};

function createEngine() {
  const engine = new TopologyEngine('debate');
  engine.init(members, { debate: config });
  return engine;
}

describe('辩论拓扑', () => {
  it('只允许将两个不同的在册常驻成员绑定为辩手', () => {
    const engine = new TopologyEngine('debate');
    for (const invalid of [{ pro: 'b' }, { con: 'missing' }, { topic: ' ' }, { maxRounds: 0 }, { maxRounds: 21 }]) {
      expect(() => engine.init(members, { debate: { ...config, ...invalid } })).toThrow(TopologyError);
    }
    for (const change of [{ status: 'archived' }, { lifecycle: 'temporary' }, { inRoster: false }] as const) {
      const unavailable = members.map(member => member.agentId === 'a' ? { ...member, ...change } : member);
      expect(() => engine.init(unavailable, { debate: config })).toThrow(TopologyError);
    }
    expect(engine.init(members, { debate: config }).participants).toEqual(['a', 'b']);
    expect(engine.selectNextSpeaker({ agents: members.slice(0, 2), debate: { ...ready, inputs: [{ id: 'u' }] } }))
      .toEqual({ agentId: null, reason: 'no_participants' });
  });

  it('首条输入启动，双方按 ID 独立回应，每轮各发言一次，到上限只等待裁决', () => {
    const engine = createEngine();
    const debate = structuredClone(ready);
    expect(engine.selectNextSpeaker({ debate })).toEqual({ agentId: null, reason: 'not_started' });
    debate.inputs.push({ id: 'u1' }, { id: 'u1' });
    expect(engine.selectNextSpeaker({ debate })).toEqual({ agentId: 'a', side: 'pro', reason: 'rotation', round: 1, inputIds: ['u1'] });
    debate.arguments.push({ id: 'a1', side: 'pro', respondsTo: ['u1'] });
    debate.inputs.push({ id: 'u2' });
    expect(engine.selectNextSpeaker({ debate })).toMatchObject({ agentId: 'b', round: 1, parentId: 'a1', inputIds: ['u1', 'u2'] });
    debate.arguments.push({ id: 'b1', side: 'con', parentId: 'a1', respondsTo: ['u1', 'u2'] });
    expect(engine.selectNextSpeaker({ debate })).toMatchObject({ agentId: 'a', round: 2, parentId: 'b1', inputIds: ['u2'] });
    debate.arguments.push({ id: 'a2', side: 'pro', parentId: 'b1', respondsTo: ['u2'] });
    expect(engine.selectNextSpeaker({ debate })).toMatchObject({ agentId: 'b', round: 2, parentId: 'a2', inputIds: [] });
    debate.arguments.push({ id: 'b2', side: 'con', parentId: 'a2', respondsTo: [] });
    expect(engine.selectNextSpeaker({ debate })).toEqual({ agentId: null, reason: 'round_limit', round: 2 });
    expect(engine.shouldTerminate({ debate })).toBe(false);
    for (const verdict of ['pro', 'con', 'draw', 'stop'] as const) {
      const ended = { ...debate, phase: 'ended' as const, verdict };
      expect(engine.selectNextSpeaker({ debate: ended })).toEqual({ agentId: null, reason: 'finished' });
      expect(engine.shouldTerminate({ debate: ended })).toBe(true);
    }
  });

  it('恢复在途发言只读对方论点和派发时的插话，阻塞和等待不派发', () => {
    const engine = createEngine();
    expect(engine.selectNextSpeaker({ debate: speaking })).toMatchObject({ side: 'con', inputIds: ['u1'] });
    expect(engine.filterContext('b', { debate: speaking, events: [
      { eventSeq: 1, actor: 'a', eventType: 'message', target: 'broadcast', contentRef: 'draft' },
    ] }).messages).toEqual([{ kind: 'message', contentRef: 'a1' }, { kind: 'user_input', contentRef: 'u1' }]);
    expect(engine.filterContext('a', { debate: speaking }).messages).toEqual([{ kind: 'user_input', contentRef: 'u2' }]);
    for (const phase of ['blocked', 'waiting'] as const) {
      expect(engine.selectNextSpeaker({ debate: { ...speaking, phase } }).agentId).toBeNull();
    }
  });
});

describe('运行账本辩论状态', () => {
  it('兼容旧记录，校验在途字段、论点引用、用户输入与枚举，禁止复制正文', () => {
    const run = { runId: 'r', roomId: 'room', mode: 'debate', status: 'running', configVersion: 1,
      planVersion: 0, activeGateCount: 0, updatedAt: 1 };
    expect(runSchema.is(run)).toBe(true);
    expect(runSchema.is({ ...run, debate: ready })).toBe(true);
    expect(runSchema.is({ ...run, debate: speaking })).toBe(true);
    const argument = speaking.arguments[0];
    for (const invalid of [
      { version: -1 }, { phase: 'running' }, { verdict: 'agent' }, { inputs: [{ id: ' ' }] },
      ...[{ id: '' }, { side: 'host' }, { parentId: '' }, { respondsTo: [' '] }, { content: '正文' }]
        .map(fields => ({ arguments: [{ ...argument, ...fields }] })),
      ...[{ id: '' }, { inputIds: [''] }, { turn: ' ' }].map(fields => ({ active: { ...speaking.active, ...fields } })),
    ]) expect(runSchema.is({ ...run, debate: { ...speaking, ...invalid } })).toBe(false);
  });
});
