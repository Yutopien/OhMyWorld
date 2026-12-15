import { describe, expect, it } from 'vitest';
import {
  hasTopology, registerTopology, TopologyEngine, TopologyError,
  type RoundtableOrderInput, type TopologyProvider,
} from '../../src/topology';

const engine = new TopologyEngine('roundtable');
const input: RoundtableOrderInput = {
  candidates: ['a', 'b', 'c', 'd'], responses: {}, fallback: ['d', 'b', 'c', 'a'],
};
function select(id: string, responses: Record<string, string> = {}) {
  return engine.selectRoundtableOrder(id, { ...input, responses });
}

describe('圆桌发言排序', () => {
  it.each(['bidding', 'blackboard'])('%s 降序排列有效分数，平分按经典顺序', id => {
    expect(select(id, { a: ' 100 ', b: '67.5', c: '67.5', d: '0' })).toEqual(['a', 'b', 'c', 'd']);
    for (const invalid of ['101', '-1', '0x60', '1e1', '90分', '得分 90', '', 'Infinity']) {
      expect(select(id, { a: '0', b: invalid })).toEqual(['a', 'd', 'b', 'c']);
    }
  });

  it('接力只优先上一位成员明确指定的候选人', () => {
    expect(select('swarm', { previous: ' c\n' })).toEqual(['c', 'd', 'b', 'a']);
    expect(select('swarm', { previous: '推荐 c' })).toEqual(input.fallback);
    expect(select('swarm', { previous: 'outside' })).toEqual(input.fallback);
  });

  it('陪审团每名候选一票，忽略外部投票和无效目标，平票按经典顺序', () => {
    expect(select('jury', { a: 'c', b: ' c ', c: 'a', d: 'other', outsider: 'a' }))
      .toEqual(['c', 'a', 'd', 'b']);
    expect(select('jury', { a: 'c', b: 'a', outsider: 'a' })).toEqual(['c', 'a', 'd', 'b']);
  });

  it('MoA 保留提案顺序，经典末位负责融合', () => {
    expect(hasTopology('moa')).toBe(true);
    expect(select('moa', { a: '100' })).toEqual(['d', 'b', 'c', 'a']);
  });

  it('缺失的扩展也遵守候选边界，并修复经典顺序中的重复和缺项', () => {
    expect(engine.selectRoundtableOrder('missing', {
      candidates: ['a', 'b', 'b', 'c'], fallback: ['c', 'x', 'c'], responses: {},
    })).toEqual(['c', 'a', 'b']);
    expect(engine.selectRoundtableOrder('jury', { ...input, candidates: [] })).toEqual([]);
    expect(() => new TopologyEngine('debate').selectRoundtableOrder('jury', input)).toThrow(TopologyError);
  });
});

describe('Host 圆桌策略注册', () => {
  const provider: TopologyProvider = () => ['x', 'c', 'c', 'a'];

  it('校验编号、函数及内置保留名', () => {
    for (const id of ['', 'x y', '../bad', 'x'.repeat(65), 'classic', 'bidding', 'jury', 'swarm', 'blackboard', 'moa']) {
      expect(() => registerTopology(id, provider)).toThrow(TopologyError);
    }
    expect(() => registerTopology('invalid', null as unknown as TopologyProvider)).toThrow(TopologyError);
  });

  it('拒绝覆盖，忽略越界和重复，按经典顺序补齐，旧注销句柄不影响新注册', () => {
    const unregister = registerTopology('test-order', provider);
    try {
      expect(() => registerTopology('test-order', () => [])).toThrow(TopologyError);
      expect(select('test-order')).toEqual(['c', 'a', 'd', 'b']);
    } finally { unregister(); }
    expect(hasTopology('test-order')).toBe(false);
    const dispose = registerTopology('test-order', provider);
    try {
      unregister();
      expect(hasTopology('test-order')).toBe(true);
    } finally { dispose(); }
  });

  it('只交付冻结的字段副本，写入异常回退且不影响调用方', () => {
    const source = { ...input, responses: { a: '50' }, extra: 'private' };
    let received: RoundtableOrderInput | undefined;
    const dispose = registerTopology('readonly', snapshot => {
      received = snapshot;
      (snapshot.responses as Record<string, string>).a = '1';
      return ['a'];
    });
    try {
      expect(engine.selectRoundtableOrder('readonly', source)).toEqual(input.fallback);
      expect(received).toEqual({ ...input, responses: { a: '50' } });
      for (const field of [received, received?.responses, received?.candidates, received?.fallback]) {
        expect(Object.isFrozen(field)).toBe(true);
      }
      expect(source.responses.a).toBe('50');
      expect(Object.isFrozen(source.fallback)).toBe(false);
    } finally { dispose(); }
  });

  it('异常或非数组返回值均回退', () => {
    for (const bad of [() => { throw new Error('failed'); }, () => 'abc' as unknown as string[]]) {
      const dispose = registerTopology('bad', bad);
      try { expect(select('bad')).toEqual(input.fallback); } finally { dispose(); }
    }
  });
});
