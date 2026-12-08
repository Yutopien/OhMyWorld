import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain';
import { JsonStorageBackend } from '@deepseek-ai/dsh-storage-json';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RoomMessageBus } from '../../src/bus/RoomMessageBus';
import type { RoomMessageBusOptions, RoomPublishRequest } from '../../src/bus/RoomMessageBus';
import { RunLedger } from '../../src/storage';
import type { AgentRecord, RoomRecord } from '../../src/types';

const createdAt = 1_800_000_000_000;
const roomId = 'room';
const otherRoomId = 'other-room';
const runId = 'run';
const taskId = 'task';
const model = { provider: 'channel', model: 'model' };
const room: RoomRecord = {
  roomId, mode: 'supervisor', title: '交付房间', status: 'active', lastEventSeq: 0,
  budget: { limit: 1_000, policy: 'alert' }, deliveryPolicy: 'conservative',
  configSnapshot: { configVersion: 1, model }, createdAt, updatedAt: createdAt,
};
const manager: AgentRecord = {
  agentId: 'manager', roomId, sessionId: 'manager-session', name: '主管', role: '主管', lifecycle: 'resident',
  inRoster: true, status: 'active', promptProfile: {}, ...model, exitGate: 'none', tools: {}, skills: [],
};
const worker: AgentRecord = {
  ...manager, agentId: 'worker', parentAgentId: manager.agentId, sessionId: 'worker-session', name: '专员', role: '专员',
};

const reworkRequest = {
  reason: '补齐失败场景的验收证据',
  taskId,
  changes: [{ path: 'results/check.txt', expected: ['断点前状态', '恢复后状态'] }],
};

const directories: string[] = [];
const backends: JsonStorageBackend[] = [];
const ledgers: RunLedger[] = [];
const buses: RoomMessageBus[] = [];

afterEach(async () => {
  for (const bus of buses.splice(0)) bus.close();
  await Promise.all(ledgers.splice(0).map(ledger => ledger.close()));
  await Promise.all(backends.splice(0).map(backend => backend.close()));
  await Promise.all(directories.splice(0).map(path => rm(path, { force: true, recursive: true })));
});

async function openLedger(directory: string, interrupt = { afterFirstReportRow: false }) {
  const backend = new JsonStorageBackend(directory);
  backends.push(backend);
  const open: JsonStorageBackend['kv']['open'] = async descriptor => {
    const unit = await backend.kv.open(descriptor);
    const putRecord = unit.putRecord.bind(unit);
    unit.putRecord = async (table, key, value) => {
      await putRecord(table, key, value);
      if (interrupt.afterFirstReportRow && (table === 'reports' || table === 'mailbox')) {
        interrupt.afterFirstReportRow = false;
        throw new Error('写入首条汇报记录后中断');
      }
    };
    return unit;
  };
  const context = { emit: vi.fn(), logger: { warn: vi.fn() }, storage: { backend: { get: () => ({ kv: { open } }) } } };
  const storage = new DomainFacility(context as unknown as ConstructorParameters<typeof DomainFacility>[0], { backend: 'json' });
  const ledger = await RunLedger.open(storage);
  ledgers.push(ledger);
  return ledger;
}

function createBus(ledger: RunLedger, options: Partial<Pick<RoomMessageBusOptions, 'newId' | 'now'>> = {}) {
  const bus = new RoomMessageBus({
    ledger,
    runtime: { forDelivery: async () => { throw new Error('汇报测试只使用已记录的 Inbox 证据'); } },
    authorize: () => true,
    systemBinding: () => undefined,
    dispatchCommitted: () => false,
    canReadReport: (id, userId, reader) => reader.get('rooms', id)?.status === 'active' &&
      (userId === 'reader-a' || userId === 'reader-b'),
    buildContext: message => message.content,
    readSenderTurn: () => undefined,
    now: () => createdAt,
    ...options,
  });
  buses.push(bus);
  return bus;
}

async function setup(interrupt?: Parameters<typeof openLedger>[1]) {
  const directory = await mkdtemp(join(tmpdir(), 'multiagent-report-'));
  directories.push(directory);
  const ledger = await openLedger(directory, interrupt);
  await ledger.transaction(tx => {
    tx.put('rooms', room);
    tx.put('rooms', { ...room, roomId: otherRoomId });
    tx.put('agents', manager);
    tx.put('agents', worker);
  });
  return { directory, ledger };
}

function report(overrides: Partial<RoomPublishRequest> = {}): RoomPublishRequest {
  return {
    roomId, runId, taskId, actor: { source: 'model', agent: worker }, senderSessionId: worker.sessionId,
    senderTurn: 'report-turn', to: 'supervisor', kind: 'task_report', content: '首轮验证已完成。',
    idempotencyKey: 'worker-report', turnAction: 'end', ...overrides,
  };
}

describe('R-06 汇报投影', () => {
  it('物理半写不进入已提交视图，重开补齐后按原消息 ID 只显示一组记录', async () => {
    const interrupt = { afterFirstReportRow: false };
    const { directory, ledger } = await setup(interrupt);
    const messageId = 'interrupted-report';
    const request = report({ payload: { summary: '验证进度', reworkRequest } });
    const bus = createBus(ledger, { newId: () => messageId });
    const notified = vi.fn();
    ledger.subscribe(notified);

    interrupt.afterFirstReportRow = true;
    await expect(bus.publish(request)).rejects.toThrow('写入首条汇报记录后中断');
    expect(ledger.list('reports')).toEqual([]);
    expect(ledger.list('mailbox')).toEqual([]);
    expect(notified).not.toHaveBeenCalled();
    bus.close();
    await ledger.close();

    const persisted = JSON.parse(await readFile(join(directory, 'multiagent_room.json'), 'utf8')) as {
      tables: { reports?: Record<string, unknown>; mailbox?: Record<string, unknown> };
    };
    const physicalIds = [...Object.keys(persisted.tables.reports ?? {}), ...Object.keys(persisted.tables.mailbox ?? {})];
    expect(physicalIds).toEqual([messageId]);

    const reopened = await openLedger(directory);
    expect(reopened.list('reports')).toEqual([]);
    expect(reopened.list('mailbox')).toEqual([]);
    expect(reopened.get('reports', messageId)).toBeUndefined();
    expect(reopened.get('mailbox', messageId)).toBeUndefined();
    const repaired = vi.fn();
    reopened.subscribe(() => repaired({ reports: reopened.list('reports'), messages: reopened.list('mailbox') }));
    await reopened.recover();
    await reopened.recover();
    expect(repaired).toHaveBeenCalledExactlyOnceWith({
      reports: [{ reportId: messageId, roomId, runId, taskId, fromAgentId: worker.agentId, toAgentId: manager.agentId,
        summary: '验证进度', hasReworkRequest: true, createdAt }],
      messages: [expect.objectContaining({ messageId, kind: 'task_report', content: request.content,
        payload: request.payload, status: 'queued', sequenceNo: 1 })],
    });

    const restartedBus = createBus(reopened);
    await expect(restartedBus.publish(request)).resolves.toEqual({
      accepted: true, messageId, messageIds: [messageId], delivery: 'queued',
    });
    expect(reopened.list('reports')).toHaveLength(1);
    expect(reopened.list('mailbox')).toHaveLength(1);
  });

  it('普通汇报的列表只存摘要和标志，按消息 ID 打开取得完整正文', async () => {
    const { ledger } = await setup();
    const bus = createBus(ledger);
    const content = '已通过验收。'.repeat(30) + '完整正文末尾。';
    const { messageId } = await bus.publish(report({ content }));
    expect(ledger.list('reports')).toEqual([{
      reportId: messageId, roomId, runId, taskId, fromAgentId: worker.agentId, toAgentId: manager.agentId,
      summary: content.slice(0, 160), hasReworkRequest: false, createdAt,
    }]);
    const originalMessage = ledger.get('mailbox', messageId);
    expect(originalMessage).toMatchObject({ content, status: 'queued', deliveryMode: 'barrier' });
    const detail = await bus.readReport(roomId, messageId, 'reader-a', 'open');
    expect(detail.content).toEqual(content);
    expect(detail).not.toHaveProperty('reworkRequest');
    expect(ledger.get('mailbox', messageId)).toEqual(originalMessage);
  });

  it('检查两种读操作的授权和审计，返回完整返工请求并保留投递证据', async () => {
    const { ledger } = await setup();
    let now = createdAt;
    const bus = createBus(ledger, { now: () => now });
    const request = report({ content: '两项验证通过，一项待补。', payload: { summary: '待补证据', reworkRequest } });
    const { messageId } = await bus.publish(request);
    const receipt = {
      sessionId: manager.sessionId,
      evidence: {
        id: 'native-inbox-message', role: 'user', content: [{ type: 'text', text: request.content }],
        source: { kind: 'multiagent-room', messageId, runId, from: worker.agentId },
      },
    };
    await bus.onInboxReceipt({ ...receipt, kind: 'inserted' });
    const delivered = ledger.get('mailbox', messageId);
    const unread = ledger.get('reports', messageId);
    expect(delivered).toMatchObject({ status: 'delivered', deliveredAt: now });
    expect(unread).toMatchObject({ reportId: messageId, summary: '待补证据', hasReworkRequest: true });

    for (const action of ['open', 'mark_read'] as const) {
      await expect(bus.readReport(roomId, messageId, 'unauthorized', action)).rejects.toMatchObject({ code: 'room/forbidden-target' });
      await expect(bus.readReport(otherRoomId, messageId, 'reader-a', action)).rejects.toMatchObject({ code: 'room/unknown-report' });
    }
    expect(ledger.list('audit')).toEqual([]);
    expect(ledger.get('reports', messageId)).toEqual(unread);
    expect(ledger.get('mailbox', messageId)).toEqual(delivered);

    now += 1_000;
    const opened = { ...unread, readAt: now, readBy: 'reader-a' };
    await expect(bus.readReport(roomId, messageId, 'reader-a', 'open')).resolves.toEqual({
      report: opened, content: request.content, reworkRequest,
    });
    expect(ledger.get('mailbox', messageId)).toEqual(delivered);

    await bus.onInboxReceipt({ ...receipt, kind: 'claimed', turn: 'manager-turn' });
    const claimed = ledger.get('mailbox', messageId);
    expect(claimed).toMatchObject({ status: 'claimed', deliveredAt: createdAt, claimedTurn: 'manager-turn' });
    expect(ledger.get('reports', messageId)).toEqual(opened);

    now += 1_000;
    const marked = { ...opened, readAt: now, readBy: 'reader-b' };
    await expect(bus.readReport(roomId, messageId, 'reader-b', 'mark_read')).resolves.toEqual({
      report: marked, content: request.content, reworkRequest,
    });
    expect(ledger.get('reports', messageId)).toEqual(marked);
    expect(ledger.get('mailbox', messageId)).toEqual(claimed);
    expect(ledger.list('audit')).toEqual([
      expect.objectContaining({ roomId, action: 'report/open', actorId: 'reader-a', targetType: 'report', targetId: messageId, createdAt: opened.readAt }),
      expect.objectContaining({ roomId, action: 'report/mark_read', actorId: 'reader-b', targetType: 'report', targetId: messageId, createdAt: marked.readAt }),
    ]);
  });
});
