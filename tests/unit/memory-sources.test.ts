import { describe, expect, it } from 'vitest';
import type { LedgerTableName, RunLedger } from '../../src/storage';
import { tableSchemas, type RoomMode, type TableRecords } from '../../src/types';
import { memorySources } from '../../src/views/memory-sources';

const roomId = 'room';
const runId = 'run';
const debate = { pro: 'a', con: 'b', topic: '测试', maxRounds: 2 };
const notice = { roomId, runId, kind: 'notice', to: 'broadcast', from: 'a', targetId: 'b', status: 'completed',
  content: '公开内容', createdAt: 1 } as const;
type Rows = { [N in LedgerTableName]?: Partial<TableRecords[N]>[] };

// 仅给出投影读取的字段，按真实账本主键查找。
function ledger(mode: RoomMode, rows: Rows): Pick<RunLedger, 'list' | 'get'> {
  const data: Rows = {
    rooms: [{ roomId, mode, configSnapshot: { configVersion: 1, debate } }],
    runs: [{ runId, roomId, mode }],
    agents: ['root', 'a', 'b', 'c'].map(agentId => ({ agentId, roomId, name: `成员${agentId}`, lifecycle: 'resident',
      status: 'active', inRoster: true, ...(agentId !== 'root' && { parentAgentId: 'root' }) })),
    ...rows,
  };
  function list<N extends LedgerTableName>(name: N): TableRecords[N][] {
    return (data[name] ?? []) as TableRecords[N][];
  }
  return { list, get: (name, key) => list(name).find(row => Reflect.get(row, tableSchemas[name].primaryKey) === key) };
}

describe('按模式投影获准召回的业务来源', () => {
  it('只给实际收件人已完成的公开广播，三栏只附在最新摘要，不污染原话', () => {
    const source = ledger('roundtable', { mailbox: [
      { ...notice, messageId: 'later', content: '后发言\n  保留原文', createdAt: 2 },
      { ...notice, messageId: 'first', targetId: 'c' },
      { ...notice, messageId: 'private', to: 'b' }, { ...notice, messageId: 'pending', status: 'queued' },
      { ...notice, messageId: 'other', roomId: 'elsewhere' }, { ...notice, messageId: 'system', kind: 'system_notice' },
    ] });
    const snapshot = { revision: 1, settled: ['定案A'], disputes: ['分歧B'], stances: { 甲: '观察C' } };
    const rows = memorySources(source, roomId, snapshot);
    expect(rows.map(row => [row.id, row.readers])).toEqual([['first', ['c']], ['later', ['b']]]);
    expect(rows[1]?.summary).toMatch(/已定案事项.*定案A.*争议焦点.*分歧B.*各角色最新立场.*观察C/);
    expect(rows[1]?.text).toBe('后发言\n  保留原文');
    expect(memorySources(source, roomId)[1]?.summary).toBe('后发言 保留原文');
    expect(memorySources(source, 'missing', snapshot)).toEqual([]);
    expect(memorySources(ledger('roundtable', {}), roomId, snapshot)).toEqual([]);
  });

  it('攻防树沿公开父链，保留分支和完整单条论据，排除冒名、私信和未发表内容', () => {
    const points = ['p1', 'p2', 'p3', 'p4', 'bad', 'direct'].map((id, index) => ({ id,
      side: index % 2 ? 'con' as const : 'pro' as const, respondsTo: [],
      ...(index && { parentId: index === 2 ? 'p2' : 'p1' }) }));
    const long = '反驳理由' + '证据'.repeat(150) + '仅在原文';
    const source = ledger('debate', {
      runs: [{ runId, roomId, mode: 'debate', debate: { version: 4, phase: 'waiting', inputs: [], arguments: points } }],
      mailbox: [
        { ...notice, messageId: 'unpublished' }, { ...notice, messageId: 'bad', from: 'root' },
        { ...notice, messageId: 'direct', from: 'b', targetId: 'a', to: 'a' },
        { ...notice, messageId: 'p1' }, { ...notice, messageId: 'p2', from: 'b', targetId: 'a' },
        { ...notice, messageId: 'p3' },
        { ...notice, messageId: 'p4', from: 'b', targetId: 'a', content: long, status: 'queued' },
      ],
    });
    const rows = memorySources(source, roomId);
    expect(rows.map(row => row.id)).toEqual(['p1', 'p2', 'p3', 'p4']);
    expect(rows[2]?.label).toContain('#1 → #2 → #3');
    expect(rows[3]).toMatchObject({ label: '#1 → #4 · 成员b', text: long, readers: ['a', 'b'] });
    expect(rows[3]?.summary).toMatch(/^反驳理由.*…$/);
    expect(rows[3]?.summary.length).toBeLessThanOrEqual(120);
  });

  it('主管只读直接下属的结构化汇报，排除正文回退、返工正文和篡改的关联', () => {
    const report = { roomId, runId, fromAgentId: 'a', toAgentId: 'root', summary: '已交付', hasReworkRequest: true };
    const row = { ...notice, kind: 'task_report', to: 'root', targetId: 'root', content: '私有调试',
      payload: { summary: report.summary, reworkRequest: '私有返工' } } as const;
    const rows = memorySources(ledger('supervisor', {
      reports: [{ ...report, reportId: 'ok' }, { ...report, reportId: 'fallback', summary: row.content },
        { ...report, reportId: 'unrelated' }, { ...report, reportId: 'orphan' }, { ...report, reportId: 'pending' }],
      mailbox: [{ ...row, messageId: 'ok' }, { ...row, messageId: 'fallback', payload: {} },
        { ...row, messageId: 'unrelated', runId: 'other' }, { ...row, messageId: 'pending', status: 'queued' }],
    }), roomId);
    expect(rows.map(item => item.id)).toEqual(['ok', 'fallback', 'pending']);
    expect(rows[0]?.readers).toEqual(['root']);
    expect(rows[2]?.readers).toEqual([]);
    expect(JSON.parse(rows[0]!.text)).toEqual({ summary: '已交付', hasReworkRequest: true });
    expect(JSON.stringify(rows)).not.toContain('私有');
  });

  it('工序清单只向直接下游开放，终点仅供用户读取，不使用旧轮、跳过或未完成的产物', () => {
    const node = (nodeId: string) => ({ nodeId, role: '执行者', inputContract: {}, outputContract: {}, completionCriteria: '通过' });
    const step = { runId, status: 'completed', outputRef: 'out/a.json', nodeId: 'A' } as const;
    const rows = memorySources(ledger('pipeline', {
      pipeline_runs: [{ roomId, runId, pipelineId: 'p' }],
      pipelines: [{ roomId, pipelineId: 'p', nodes: ['A', 'B', 'C'].map(node), agentBindings: { A: 'a', B: 'b', C: 'c' },
        edges: [{ from: 'A', to: 'B' }, { from: 'B', to: 'C' }] }],
      pipeline_steps: [{ ...step, stepRunId: 's1', inputRef: '私有输入' }, { ...step, stepRunId: 's2', status: 'skipped' },
        { ...step, stepRunId: 's3', status: 'running' }, { ...step, stepRunId: 's4', runId: 'elsewhere' },
        { ...step, stepRunId: 'end', nodeId: 'C', outputRef: 'out/c.json' }],
      mailbox: [{ ...notice, kind: 'node_result', content: '私有过程' }],
    }), roomId);
    expect(rows.map(row => [row.id, row.readers])).toEqual([['s1', ['b']], ['end', []]]);
    expect(JSON.parse(rows[0]!.text)).toEqual({ outputRef: 'out/a.json' });
    expect(JSON.stringify(rows)).not.toContain('私有');
  });
});
