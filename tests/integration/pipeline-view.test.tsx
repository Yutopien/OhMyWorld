// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { RoomReadModels } from '../../src/views/room-read-models';
import type { LedgerReader, LedgerTableName } from '../../src/storage';
import type { TableRecords } from '../../src/types';
import { PipelineSettings } from '../../ui/settings/PipelineSettings';
import { RoomClient } from '../../ui/room-client';

afterEach(cleanup);

async function snapshot() {
  const scope = { roomId: 'room', runId: 'run' };
  const nodes = [...'ABCDE'].map(nodeId => ({ nodeId, role: nodeId, completionCriteria: '完成',
    inputContract: { required: [nodeId] }, outputContract: {} }));
  const records: Partial<{ [K in LedgerTableName]: TableRecords[K][] }> = {
    rooms: [{ roomId: 'room', title: '并行', status: 'active', mode: 'pipeline', budget: { limit: 500, policy: 'alert' },
      configSnapshot: { configVersion: 1 }, createdAt: 1, updatedAt: 1, lastEventSeq: 0 }],
    runs: [{ ...scope, mode: 'pipeline', status: 'running', configVersion: 1, planVersion: 0, activeGateCount: 1, updatedAt: 2 }],
    pipelines: [{ roomId: 'room', pipelineId: 'flow', nodes, agentBindings: Object.fromEntries(nodes.map(node => [node.nodeId, node.role])),
      edges: [...'ABCD'].map(from => ({ from, to: 'E' })) }],
    pipeline_runs: [{ ...scope, pipelineId: 'flow', params: {}, currentStepId: 'A', status: 'running', updatedAt: 2 }],
    pipeline_steps: nodes.map(({ nodeId }) => ({ runId: 'run', stepRunId: `step-${nodeId}`, nodeId,
      attempt: 1, retryCount: 0, reworkCount: 0, lastEventSeq: 0,
      status: nodeId === 'E' ? 'pending' : nodeId === 'D' ? 'skipped' : nodeId === 'C' ? 'completed' : 'running' })),
    approvals: [{ ...scope, approvalId: 'gate', gateType: 'node_exit', subjectType: 'agent', subjectId: 'C', attempt: 1,
      pipelineStepId: 'step-C', status: 'pending', createdAt: 2, downstreamRefs: [], requestedBy: 'room', outputDigest: 'abc' }],
  };
  const ledger: LedgerReader = {
    get<K extends LedgerTableName>(table: K) { return records[table]?.[0]; },
    list<K extends LedgerTableName>(table: K): TableRecords[K][] { return records[table] ?? []; },
  };
  return (await new RoomReadModels({ ledger }).getRoom('room'))!;
}

it('运行视图同时显示多个活动工序，合流统计所有直接输入和退出审批，不依赖旧单节点指针', async () => {
  const view = await snapshot();
  const join = view.runs[0]!.pipelineSteps!.find(step => step.nodeId === 'E')!;
  expect(join.predecessorStepIds).toEqual(['step-A', 'step-B', 'step-C', 'step-D']);
  expect(join.inputs).toEqual([...'ABCD'].map(nodeId => ({ nodeId, released: nodeId === 'D' })));
  const client = new RoomClient('room', async () => new Response(JSON.stringify({ ok: true, value: [] })));
  render(<PipelineSettings room={view} client={client} readOnly={false} openTrajectory={vi.fn()} />);
  expect(screen.getByLabelText('工序依赖').textContent).toBe('A → E · B → E · C → E · D → E');
  expect(screen.getByText('活动工序 (2)').parentElement?.textContent).toContain('A, B');
  expect(screen.getByText('等待放行 A, B, C').parentElement?.textContent).toContain('合流 · A, B, C, D (1/4)');
  expect(screen.getByText('必填参数 A, B, C, D')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '启动流水线' }));
  expect((await screen.findByRole('alert')).textContent).toContain('缺少启动参数 A, B, C, D');
});
