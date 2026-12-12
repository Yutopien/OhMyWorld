import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain';
import { JsonStorageBackend } from '@deepseek-ai/dsh-storage-json';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RunLedger } from '../../src/storage';
import { RoomEventLogView, RoomReadModels, nextRoomEventSeq } from '../../src/views';
import type { NativeSessionEvent } from '../../src/views';
import type { AgentRecord, CheckpointRecord, RoomRecord, RunRecord, TaskRecord } from '../../src/types';

const now = 1_800_000_000_000;
const roomId = 'room';
const runId = 'run';
const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function member(agentId: string, parentAgentId?: string): AgentRecord {
  return {
    agentId, sessionId: `${agentId}-session`, roomId, name: agentId, role: '执行', lifecycle: 'resident', inRoster: true,
    status: 'active', promptProfile: {}, provider: 'provider', model: 'model', tools: {}, skills: [], exitGate: 'none',
    ...(parentAgentId === undefined ? {} : { parentAgentId }),
  };
}

async function fixture() {
  const workspace = await mkdtemp(join(tmpdir(), 'room-event-log-'));
  cleanups.push(() => rm(workspace, { recursive: true, force: true }));
  const backend = new JsonStorageBackend(join(workspace, 'ledger'));
  cleanups.push(() => backend.close());
  const context = { emit: vi.fn(), logger: { warn: vi.fn() }, storage: { backend: { get: () => backend } } };
  const ledger = await RunLedger.open(new DomainFacility(
    context as unknown as ConstructorParameters<typeof DomainFacility>[0], { backend: 'json' },
  ));
  cleanups.push(() => ledger.close());
  const room: RoomRecord = {
    roomId, mode: 'supervisor', title: '房间', status: 'active', lastEventSeq: 10,
    configSnapshot: { configVersion: 1 }, budget: { limit: 1000, policy: 'alert' }, createdAt: now, updatedAt: now,
  };
  const run: RunRecord = { roomId, runId, mode: 'supervisor', status: 'running', configVersion: 1, planVersion: 0, activeGateCount: 0, updatedAt: now };
  const root = member('root');
  const worker = member('worker', 'root');
  const task: TaskRecord = {
    roomId, runId, taskId: 'task-1', taskVersion: 1, attempt: 1, retryCount: 0, reworkCount: 0, status: 'running',
    assigneeId: 'worker', claimedTurn: 'turn-1', title: '任务', objective: '目标', acceptance: [], writeScope: [], dependsOn: [],
    priority: 'normal', createdBy: 'root', createdAt: now, updatedAt: now,
  };
  const checkpoint: CheckpointRecord = {
    checkpointId: 'checkpoint-1', runId, subjectType: 'task', subjectId: 'task-1', status: 'running', attempt: 1,
    lastEventSeq: 3, createdAt: now,
  };
  await ledger.transaction(tx => {
    tx.put('rooms', room);
    tx.put('runs', run);
    tx.put('agents', root);
    tx.put('agents', worker);
    tx.put('tasks', task);
    tx.put('checkpoints', checkpoint);
    tx.enqueueMessage({
      messageId: 'message-1', roomId, runId, from: 'worker', to: 'root', kind: 'notice', content: '正文不应出现在时间线',
      status: 'delivered', idempotencyKey: 'message-1', attempt: 1, createdAt: now, senderSessionId: worker.sessionId,
      targetId: root.agentId, turnAction: 'continue', deliveryIntent: 'progress', deliveryMode: 'immediate',
      senderTurn: 'turn-1', correlationId: 'question-1',
    });
  });
  const sessionEvents: Record<string, readonly NativeSessionEvent[]> = {
    [root.sessionId]: [{ type: 'user_input', seq: 1, timestamp: now, agentId: root.agentId, messageId: 'user-message-1', data: { text: '用户原话不应复制' } }],
    [worker.sessionId]: [
      { type: 'turn/end', seq: 2, timestamp: now + 1, agentId: worker.agentId, target: root.agentId, data: { turn: 'turn-1' } },
      { type: 'message', seq: 3, timestamp: now + 2, agentId: worker.agentId, messageId: 'message-1', originalMessageId: 'user-message-1' },
    ],
  };
  const view = new RoomEventLogView({ ledger, readSession: async sessionId => sessionEvents[sessionId] });
  return { ledger, view, room, sessionEvents };
}

describe('Task 6.2 房间事件只读聚合', () => {
  it('从 DSH 会话日志与账本聚合来源引用，不复制任何原文', async () => {
    const f = await fixture();
    const events = await f.view.list(roomId);
    expect(events.map(event => event.sourceTable)).toEqual(expect.arrayContaining(['session', 'mailbox', 'runs', 'tasks', 'checkpoints']));
    expect(events.find(event => event.sourceTable === 'mailbox' && event.sourceId === 'message-1')).toMatchObject({
      eventType: 'message', actor: 'worker', target: 'root', contentRef: 'message-1',
    });
    expect(events.find(event => event.sourceTable === 'session' && event.originalMessageId === 'user-message-1')).toBeDefined();
    const serialized = JSON.stringify(events);
    expect(serialized).not.toContain('正文不应出现在时间线');
    expect(serialized).not.toContain('用户原话不应复制');
  });

  it('重复查询顺序与序号稳定，且查询没有写入副作用', async () => {
    const f = await fixture();
    const before = ['rooms', 'agents', 'runs', 'tasks', 'checkpoints', 'mailbox', 'reports', 'audit'].map(table =>
      [table, JSON.stringify(f.ledger.list(table as 'rooms'))]);
    const first = await f.view.list(roomId);
    const second = await f.view.list(roomId);
    expect(second).toEqual(first);
    for (let index = 1; index < first.length; index += 1) {
      expect(first[index]!.eventSeq).toBeGreaterThan(first[index - 1]!.eventSeq);
    }
    expect(first[0]?.eventSeq).toBeGreaterThan(10);
    const after = ['rooms', 'agents', 'runs', 'tasks', 'checkpoints', 'mailbox', 'reports', 'audit'].map(table =>
      [table, JSON.stringify(f.ledger.list(table as 'rooms'))]);
    expect(after).toEqual(before);
  });

  it('房间事件高水位只按纯函数递增；未知房间返回空数组', async () => {
    const f = await fixture();
    expect(nextRoomEventSeq(f.room)).toBe(11);
    expect(await f.view.list('missing-room')).toEqual([]);
  });

  it('房间时间线不展示 DSH runtime-context 用户消息，只保留真实用户发言', async () => {
    const f = await fixture();
    const rootSession = 'root-session';
    const runtimeEvent: NativeSessionEvent = {
      type: 'user/message', seq: 4, timestamp: now + 3, agentId: 'root', messageId: 'runtime-1',
      data: {
        role: 'user', id: 'runtime-1',
        source: { kind: 'runtime-context', form: 'snapshot' },
        content: [{ type: 'text', text: '<system-reminder>\nCurrent DSH file policy: workspace-write.\n</system-reminder>' }],
      },
    };
    const realEvent: NativeSessionEvent = {
      type: 'user/message', seq: 5, timestamp: now + 4, agentId: 'root', messageId: 'user-2',
      data: { role: 'user', id: 'user-2', source: { kind: 'user' }, content: [{ type: 'text', text: '真实用户发言' }] },
    };
    const intermediateEvent: NativeSessionEvent = {
      type: 'assistant/message', seq: 6, timestamp: now + 5, agentId: 'root',
      data: {
        message: {
          role: 'assistant',
          source: { kind: 'model' },
          content: [{ type: 'text', text: 'Let me first check the situation in this room.' },
            { type: 'tool-call', id: 'call-1', name: 'room_member_list', arguments: '{}' }],
        },
      },
    };
    const sessions: Record<string, readonly NativeSessionEvent[]> = {
      ...f.sessionEvents, [rootSession]: [...(f.sessionEvents[rootSession] ?? []), runtimeEvent, realEvent, intermediateEvent],
    };
    const models = new RoomReadModels({ ledger: f.ledger, readSession: async sessionId => sessions[sessionId] });
    const timeline = await models.listTimeline(roomId);
    expect(JSON.stringify(timeline)).not.toContain('system-reminder');
    expect(JSON.stringify(timeline)).not.toContain('Current DSH file policy');
    expect(JSON.stringify(timeline)).not.toContain('Let me first check');
    expect(timeline.find(event => event.sourceId === `${rootSession}:5`)?.text).toBe('真实用户发言');
  });
});
