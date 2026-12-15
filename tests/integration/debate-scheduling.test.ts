import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain';
import { JsonStorageBackend } from '@deepseek-ai/dsh-storage-json';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DebateScheduling } from '../../src/application/debate-scheduling';
import { UserInputFanout } from '../../src/application/UserInputFanout';
import { RoomMessageBus, type RoomPublishRequest } from '../../src/bus';
import { RunLedger } from '../../src/storage';
import { RoomReadModels } from '../../src/views/room-read-models';
import type { AgentRecord } from '../../src/types';

const roomId = 'host';
const runId = `${roomId}:initial`;
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

function member(agentId: string): AgentRecord {
  return {
    agentId, roomId, sessionId: `${agentId}-session`, name: agentId, role: agentId, lifecycle: 'resident',
    inRoster: true, status: 'active', provider: 'p', model: 'm', promptProfile: {}, tools: {}, skills: [], exitGate: 'none',
    ...(agentId === roomId ? {} : { parentAgentId: roomId }),
  };
}
const pro = member('a');
const con = member('b');
const host = { ...member(roomId), sessionId: roomId };
function request(agent: AgentRecord, turn: string): RoomPublishRequest {
  return {
    roomId, runId, actor: { source: 'model', agent }, senderSessionId: agent.sessionId, senderTurn: turn,
    kind: 'notice', content: `公开论点-${turn}`, to: 'broadcast', idempotencyKey: `key-${turn}`,
  };
}

async function fixture(maxRounds = 2) {
  const dir = await mkdtemp(join(tmpdir(), 'debate-scheduling-'));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const deliveries: { target: string; text: string; source: unknown }[] = [];
  const errors: unknown[] = [];
  const turns = new Map<string, { turn: string; id: string; completed: boolean }[]>();
  const inputs = ['u1', 'u2', 'private'].map(originalMessageId => ({ originalMessageId, text: `原话-${originalMessageId}` }));
  const onError = (error: unknown) => { errors.push(error); };
  async function open() {
    const backend = new JsonStorageBackend(dir);
    const context = { emit: vi.fn(), logger: { warn: vi.fn() }, storage: { backend: { get: () => backend } } };
    const ledger = await RunLedger.open(new DomainFacility(context as unknown as ConstructorParameters<typeof DomainFacility>[0], { backend: 'json' }));
    const fanout = new UserInputFanout({ ledger, deliver: () => { throw new Error('不应全员广播'); },
      async deliverDebate(agent, message, current) {
        if (!current()) return false;
        deliveries.push({ target: agent.agentId, text: message.content, source: message.source });
        return true;
      },
    });
    const bus: RoomMessageBus = new RoomMessageBus({
      ledger, authorize: () => true, systemBinding: () => undefined, dispatchCommitted: () => false, canReadReport: () => false,
      allowDelivery: row => debate.allowDelivery(row), buildContext: row => debate.context(roomId, row.messageId, row),
      readSenderTurn: (session, turn) => {
        const evidence = turns.get(session)?.find(item => item.turn === turn);
        return evidence && (evidence.completed ? 'completed' : 'interrupted');
      },
      runtime: { async forDelivery(agent) {
        const native = {
          id: agent.agentId, session: { id: agent.sessionId }, status: 'running' as const,
          inbox: { nextTurn: [], nextStep: [], clear() {} }, model: { select() {} }, cancel() {}, async whenIdle() {},
          followup(message: { content: { text: string }[]; source: unknown }) {
            deliveries.push({ target: agent.agentId, text: message.content.map(block => block.text).join(''), source: message.source });
          },
        };
        return { kind: 'ready', agent: native };
      } }, onError,
    });
    const debate = new DebateScheduling({ ledger, bus, fanout, readInputs: async () => inputs,
      readTurns: async session => turns.get(session) ?? [], onError });
    const state = () => ledger.get('runs', runId)!.debate!;
    async function claim(agent: AgentRecord, turn: string) {
      const messageId = state().active!.id;
      const sessionId = agent.sessionId;
      const row = ledger.get('mailbox', messageId);
      if (row) {
        const evidence = { kind: 'multiagent-room', messageId, runId, from: row.from };
        await bus.onInboxReceipt({ kind: 'inserted', sessionId, evidence });
        await bus.onInboxReceipt({ kind: 'claimed', sessionId, turn, evidence });
      }
      await debate.onInboxClaimed({ roomId, messageId, sessionId, turn });
    }
    async function finish(agent: AgentRecord, turn: string) {
      await bus.onSenderTurnEnd(agent.sessionId, turn, 'completed');
      await debate.onTurnEnd({ roomId, sessionId: agent.sessionId, turn, outcome: 'completed' });
      await bus.flush();
    }
    async function close() { await bus.close(); await ledger.close(); await backend.close(); }
    return { ledger, bus, debate, state, claim, finish, close, deliveries, turns };
  }
  let current = await open();
  cleanup.push(async () => { await current.close(); expect(errors).toEqual([]); });
  await current.ledger.transaction(tx => {
    tx.put('rooms', { roomId, mode: 'debate', title: '辩论', status: 'active', lastEventSeq: 0,
      configSnapshot: { configVersion: 1, debate: { topic: '辩题', pro: pro.agentId, con: con.agentId, maxRounds } },
      budget: { limit: 1000, policy: 'alert' }, createdAt: 1, updatedAt: 1 });
    for (const agent of [host, pro, con]) tx.put('agents', agent);
    tx.put('runs', { runId, roomId, mode: 'debate', status: 'running', configVersion: 1, planVersion: 0,
      activeGateCount: 0, updatedAt: 1, debate: { version: 0, phase: 'ready', inputs: [], arguments: [] } });
  });
  return { ...current, async reopen() { await current.close(); current = await open(); return current; } };
}

async function publishFirstThree(f: Awaited<ReturnType<typeof fixture>>) {
  await f.debate.onUserInput(roomId, 'u1');
  for (const [agent, turn] of [[pro, 'p1'], [con, 'c1'], [pro, 'p2']] as const) {
    await f.claim(agent, turn);
    await f.bus.publish(request(agent, turn));
    await f.finish(agent, turn);
  }
}

describe('辩论调度与真实账本、总线', () => {
  it('去重并冻结输入，收轮后只投给对手，迟到回执不会占用新席位', async () => {
    const f = await fixture();
    await Promise.all([f.debate.onUserInput(roomId, 'u1'), f.debate.onUserInput(roomId, 'u1')]);
    expect(f.deliveries).toHaveLength(1);
    expect(f.deliveries[0]).toMatchObject({ target: 'a', source: { originalMessageIds: ['u1'] } });
    await f.claim(pro, 'p1');
    await f.debate.onUserInput(roomId, 'u2');
    const first = await f.bus.publish(request(pro, 'p1'));
    expect((await f.bus.publish(request(pro, 'p1'))).messageId).toBe(first.messageId);
    await f.bus.flush();
    expect(f.deliveries).toHaveLength(1);
    await f.finish(pro, 'p1');
    expect(f.deliveries[1]).toMatchObject({ target: 'b', source: { originalMessageIds: ['u1', 'u2'] } });
    expect(f.deliveries[1]?.text).toContain('公开论点-p1');
    await f.claim(con, 'c1');
    const second = await f.bus.publish(request(con, 'c1'));
    await f.finish(con, 'c1');
    await f.claim(pro, 'p2');
    await f.debate.onTurnEnd({ roomId, sessionId: pro.sessionId, turn: 'p1', outcome: 'completed' });
    expect(f.state().active?.turn).toBe('p2');
    expect(f.state().arguments).toEqual([
      { id: first.messageId, side: 'pro', respondsTo: ['u1'] },
      { id: second.messageId, side: 'con', parentId: first.messageId, respondsTo: ['u1', 'u2'] },
    ]);
    expect(f.deliveries).toHaveLength(3);
    expect(f.deliveries[2]).toMatchObject({ target: 'a', source: { originalMessageIds: ['u2'] } });
    expect(f.deliveries[2]?.text).not.toContain('原话-u1');
    expect(JSON.stringify(f.deliveries)).not.toContain('原话-private');
    expect(JSON.stringify(f.ledger.list('mailbox'))).not.toContain('原话-');
    expect(JSON.stringify(f.state())).not.toContain('公开论点');
  });

  it('拒绝越权、伪造领取、私信与同一轮重复发言，到上限后等待裁决', async () => {
    const f = await fixture(1);
    await f.debate.onUserInput(roomId, 'u1');
    await f.debate.onInboxClaimed({ roomId, sessionId: con.sessionId, messageId: f.state().active!.id, turn: 'p1' });
    await f.debate.onInboxClaimed({ roomId, sessionId: pro.sessionId, messageId: 'stale', turn: 'p1' });
    expect(f.state().active?.turn).toBeUndefined();
    await f.claim(pro, 'p1');
    for (const bad of [request(con, 'p1'), request(host, 'p1'), request(pro, 'old'), { ...request(pro, 'p1'), to: con.name }]) {
      await expect(f.bus.publish(bad)).rejects.toMatchObject({ code: 'room/forbidden-target' });
    }
    await f.bus.publish(request(pro, 'p1'));
    await expect(f.bus.publish({ ...request(pro, 'p1'), idempotencyKey: 'other' })).rejects.toMatchObject({ code: 'room/forbidden-target' });
    await f.finish(pro, 'p1');
    await f.claim(con, 'c1');
    await f.bus.publish(request(con, 'c1'));
    await f.finish(con, 'c1');
    expect(f.state().phase).toBe('waiting');
    expect(f.state().arguments).toHaveLength(2);
    expect(f.ledger.get('runs', runId)?.status).toBe('running');
    expect(f.deliveries).toHaveLength(2);
    await f.debate.decide(roomId, 'user', 'draw', f.state().version);
    expect(f.state().verdict).toBe('draw');
  });

  it('只引用本场登记且根会话有原文的意见，拒绝时不写裁决或审计', async () => {
    const f = await fixture();
    for (const id of ['u1', 'u2', 'missing']) await f.debate.onUserInput(roomId, id);
    const { version } = f.state();
    const basis = { note: '', argumentIds: [], inputIds: ['u2', 'u1'] };
    for (const id of ['private', 'missing', 'u1']) {
      await expect(f.debate.decide(roomId, 'user', 'stop', version, { ...basis, inputIds: ['u1', id] }))
        .rejects.toMatchObject({ code: 'room/config-conflict' });
    }
    expect(f.state().version).toBe(version);
    expect(f.ledger.list('audit').filter(row => row.action === 'debate/stop')).toHaveLength(0);
    await f.debate.decide(roomId, 'user', 'stop', version, basis);
    const reopened = await f.reopen();
    expect(reopened.state().basis).toEqual(basis);
    expect(JSON.stringify(reopened.state())).not.toContain('原话-');
  });

  it('裁决只引用本场已公开论点，重启保留依据且不向辩手发送理由', async () => {
    const f = await fixture(2);
    await publishFirstThree(f);
    await f.claim(con, 'c2');
    const pending = await f.bus.publish(request(con, 'c2'));
    const { version, arguments: points } = f.state();
    const basis = { note: '仍需客流数据', argumentIds: [points[0]!.id, points[2]!.id] };
    for (const id of [pending.messageId, 'u1', 'unknown']) {
      await expect(f.debate.decide(roomId, 'user', 'draw', version, { ...basis, argumentIds: [id] }))
        .rejects.toMatchObject({ code: 'room/config-conflict' });
    }
    expect(f.state().version).toBe(version);
    await f.debate.decide(roomId, 'user', 'draw', version, basis);
    await f.finish(con, 'c2');
    expect(JSON.stringify(f.deliveries)).not.toContain(basis.note);
    const reopened = await f.reopen();
    expect(reopened.state()).toMatchObject({ phase: 'ended', verdict: 'draw', basis, arguments: points });
    const audit = reopened.ledger.list('audit').filter(row => row.action === 'debate/draw');
    expect(audit).toHaveLength(1);
    expect(JSON.stringify(audit)).not.toContain(basis.note);
  });

  it.each(['pro', 'con', 'draw', 'stop'] as const)('发言中裁决 %s，版本冲突和迟到收轮不覆盖裁决', async verdict => {
    const f = await fixture();
    await f.debate.onUserInput(roomId, 'u1');
    await f.claim(pro, 'p1');
    const { messageId } = await f.bus.publish(request(pro, 'p1'));
    const { version } = f.state();
    await expect(f.debate.decide(roomId, 'user', verdict, version - 1)).rejects.toMatchObject({ code: 'room/config-conflict' });
    await f.debate.decide(roomId, 'user', verdict, version);
    await expect(f.debate.decide(roomId, 'user', 'retry', version)).rejects.toMatchObject({ code: 'room/config-conflict' });
    await f.finish(pro, 'p1');
    await f.debate.onUserInput(roomId, 'u2');
    expect(f.state()).toMatchObject({ phase: 'ended', verdict, arguments: [], inputs: [{ id: 'u1' }] });
    expect(f.state().active).toBeUndefined();
    expect(f.ledger.get('runs', runId)?.status).toBe(verdict === 'stop' ? 'cancelled' : 'completed');
    expect(f.ledger.get('mailbox', messageId)?.status).toBe('discarded');
    expect(f.ledger.list('audit').filter(row => row.action === `debate/${verdict}`)).toHaveLength(1);
    expect(f.deliveries).toHaveLength(1);
  });

  it('对方不可用时不改派，恢复后由用户重试，缺少论点时阻塞', async () => {
    const f = await fixture();
    await f.ledger.transaction(tx => tx.put('agents', { ...con, inRoster: false }));
    await f.debate.onUserInput(roomId, 'u1');
    expect(f.state()).toMatchObject({ phase: 'blocked', reason: 'assignee_unavailable' });
    expect(f.deliveries).toHaveLength(0);
    await f.ledger.transaction(tx => tx.put('agents', con));
    await f.debate.decide(roomId, 'user', 'retry', f.state().version);
    expect(f.deliveries[0]?.target).toBe('a');
    await f.claim(pro, 'p1');
    await f.finish(pro, 'p1');
    expect(f.state()).toMatchObject({ phase: 'blocked', reason: 'missing_argument', arguments: [] });
  });

  it('反方未提交时重试保留对应论点和未回应插话，不重复发布正方论点', async () => {
    const f = await fixture(1);
    await f.debate.onUserInput(roomId, 'u1');
    await f.claim(pro, 'p1');
    const first = await f.bus.publish(request(pro, 'p1'));
    await f.finish(pro, 'p1');
    await f.claim(con, 'c1');
    await f.finish(con, 'c1');
    await f.debate.onUserInput(roomId, 'u2');
    await f.debate.decide(roomId, 'user', 'retry', f.state().version);
    expect(f.deliveries.at(-1)).toMatchObject({ target: 'b', text: expect.stringContaining('公开论点-p1'),
      source: { originalMessageIds: ['u1', 'u2'] } });
    expect(f.ledger.list('mailbox')).toHaveLength(1);
    await f.claim(con, 'c2');
    await f.bus.publish(request(con, 'c2'));
    await f.finish(con, 'c2');
    expect(f.ledger.get('mailbox', first.messageId)?.status).toBe('completed');
    expect(f.state().phase).toBe('waiting');
    await f.debate.onUserInput(roomId, 'private');
    expect(f.deliveries).toHaveLength(3);
    expect(f.state().arguments.at(-1)?.respondsTo).toEqual(['u1', 'u2']);
  });

  it.each(['queued', 'claimed'] as const)('重试时拒绝引用同房间其他运行的 %s 消息，修复后可继续', async status => {
    const f = await fixture();
    await f.debate.onUserInput(roomId, 'u1');
    await f.claim(pro, 'p1');
    const { messageId } = await f.bus.publish(request(pro, 'p1'));
    await f.finish(pro, 'p1');
    await f.claim(con, 'c1');
    await f.finish(con, 'c1');
    const original = f.ledger.get('mailbox', messageId)!;
    await f.ledger.transaction(tx => tx.put('mailbox', { ...original, status, runId: 'other', content: '其他运行内容' }));
    await f.debate.decide(roomId, 'user', 'retry', f.state().version);
    expect(f.state()).toMatchObject({ phase: 'blocked', reason: 'delivery_failed' });
    expect(f.state().active).toBeUndefined();
    expect(f.deliveries).toHaveLength(2);
    expect(f.ledger.get('mailbox', messageId)?.status).toBe(status);
    const views = new RoomReadModels({ ledger: f.ledger });
    const view = await views.getRoom(roomId);
    expect(view?.debate?.arguments[0]?.text).toBe('');
    expect(JSON.stringify(view)).not.toContain('其他运行内容');
    expect(JSON.stringify(await views.listTimeline(roomId))).not.toContain('其他运行内容');
    await f.ledger.transaction(tx => tx.put('mailbox', original));
    await f.debate.decide(roomId, 'user', 'retry', f.state().version);
    expect(f.deliveries.at(-1)?.text).toContain('公开论点-p1');
    expect(f.deliveries).toHaveLength(3);
  });

  it('公开视图只读根会话已登记的插话和已收轮的论点，私有日志不可读也能查看', async () => {
    const f = await fixture();
    await f.debate.onUserInput(roomId, 'u1');
    await f.claim(pro, 'p1');
    await f.bus.publish(request(pro, 'p1'));
    const readSession = vi.fn(async (sessionId: string) => {
      if (sessionId !== roomId) throw new Error('不应读取辩手会话');
      return ['u1', 'private'].map(messageId => ({ type: 'user/message', messageId, data: { content: `原话-${messageId}` } }));
    });
    const views = new RoomReadModels({ ledger: f.ledger, readSession });
    const pending = await views.listTimeline(roomId);
    expect(pending.filter(event => event.sourceTable === 'session')).toMatchObject([
      { originalMessageId: 'u1', broadcast: true, actor: 'user', text: '原话-u1' },
    ]);
    expect(pending.some(event => event.sourceTable === 'mailbox')).toBe(false);
    await f.finish(pro, 'p1');
    const view = await views.getRoom(roomId);
    expect(view?.timeline.filter(event => event.sourceTable === 'mailbox')).toMatchObject([{ text: '公开论点-p1' }]);
    expect(JSON.stringify(view)).not.toContain('原话-private');
    expect(readSession.mock.calls).toEqual([[roomId], [roomId]]);
  });

  it('无辩论状态的旧房间不公开会话草稿、未登记的原话或历史邮箱消息', async () => {
    const f = await fixture();
    await f.debate.onUserInput(roomId, 'u1');
    await f.claim(pro, 'p1');
    await f.bus.publish(request(pro, 'p1'));
    await f.ledger.transaction(tx => {
      const { debate: _debate, ...legacy } = tx.get('runs', runId)!;
      tx.put('runs', legacy, legacy.planVersion);
    });
    const views = new RoomReadModels({ ledger: f.ledger, readSession: async () => [
      { type: 'assistant/message', data: { content: '草稿' } }, { type: 'user/message', messageId: 'u1', data: { content: '原话' } },
    ] });
    const view = await views.getRoom(roomId);
    expect(view?.debate).toBeUndefined();
    expect(view?.timeline.filter(event => ['session', 'mailbox'].includes(event.sourceTable))).toEqual([]);
    expect(await views.listTimeline(roomId)).toEqual(view?.timeline);
  });

  it('跨轮反驳可形成分支，重启恢复仍结算实际收到的上一条发言', async () => {
    const f = await fixture();
    await publishFirstThree(f);
    expect(f.deliveries.at(-1)?.text).toContain('可反驳的对方论点编号：1、3');
    await f.claim(con, 'c2');
    for (const payload of [{ rebuttalTo: 0 }, { rebuttalTo: 2 }, { rebuttalTo: 4 }, { rebuttalTo: 1.1 },
      { rebuttalTo: '1' }, { rebuttalTo: 1, verdict: 'con' }, { handRaise: true }]) {
      await expect(f.bus.publish({ ...request(con, 'c2'), payload })).rejects.toMatchObject({ code: 'room/invalid-message' });
    }
    const [first, second, third] = f.state().arguments;
    const original = f.ledger.get('mailbox', first!.id)!;
    await f.ledger.transaction(tx => tx.put('mailbox', { ...original, runId: 'other' }));
    const reply = { ...request(con, 'c2'), payload: { rebuttalTo: 1 } };
    await expect(f.bus.publish(reply)).rejects.toMatchObject({ code: 'room/invalid-message' });
    await f.ledger.transaction(tx => tx.put('mailbox', original));
    await f.bus.publish(reply);
    f.turns.set(con.sessionId, [{ turn: 'c2', id: third!.id, completed: true }]);
    const restored = await f.reopen();
    await restored.debate.recover(roomId);
    expect(restored.state().phase).toBe('waiting');
    expect(restored.state().arguments.map(point => point.parentId)).toEqual([undefined, first!.id, second!.id, first!.id]);
    expect(restored.ledger.get('mailbox', third!.id)?.status).toBe('completed');
    expect(restored.deliveries).toHaveLength(4);
  });

  it('收轮复核反驳目标，引用失效时阻塞，重试后沿最新发言轮转', async () => {
    const f = await fixture(3);
    await publishFirstThree(f);
    const original = f.ledger.get('mailbox', f.state().arguments[0]!.id)!;
    await f.claim(con, 'c2');
    const bad = await f.bus.publish({ ...request(con, 'c2'), payload: { rebuttalTo: 1 } });
    await f.ledger.transaction(tx => tx.put('mailbox', { ...original, runId: 'other' }));
    await f.finish(con, 'c2');
    expect(f.state()).toMatchObject({ phase: 'blocked', reason: 'missing_argument' });
    expect(f.ledger.get('mailbox', bad.messageId)?.status).toBe('discarded');
    expect(f.state().arguments).toHaveLength(3);
    await f.ledger.transaction(tx => tx.put('mailbox', original));
    await f.debate.decide(roomId, 'user', 'retry', f.state().version);
    await f.claim(con, 'retry');
    const reply = await f.bus.publish({ ...request(con, 'retry'), payload: { rebuttalTo: 1 } });
    await f.finish(con, 'retry');
    expect(f.state().arguments.at(-1)?.parentId).toBe(original.messageId);
    expect(f.state().active?.id).toBe(reply.messageId);
    expect(f.deliveries.at(-1)).toMatchObject({ target: 'a', text: expect.stringContaining('#4 公开论点-retry') });
  });

  it('重启收轮和手工重试都向下一席标明跨轮反驳路径，不重放其他发言正文', async () => {
    const f = await fixture(3);
    await publishFirstThree(f);
    await f.claim(con, 'c2');
    await f.bus.publish({ ...request(con, 'c2'), payload: { rebuttalTo: 1 } });
    f.turns.set(con.sessionId, [{ turn: 'c2', id: f.state().active!.id, completed: true }]);
    const restored = await f.reopen();
    await restored.debate.recover(roomId);
    const prompt = restored.deliveries.at(-1)!.text;
    expect(prompt).toContain('【最新论点的攻防路径】#1 → #4（');
    expect(prompt.match(/公开论点-\w+/g)).toEqual(['公开论点-c2']);
    await restored.claim(pro, 'p3');
    await restored.finish(pro, 'p3');
    await restored.debate.decide(roomId, 'user', 'retry', restored.state().version);
    expect(restored.deliveries.at(-1)).toMatchObject({ target: 'a', text: prompt });
    expect(restored.state().arguments).toHaveLength(4);
  });

  it('重开账本后由收轮证据恢复已发表论点，只唤醒一次对手', async () => {
    const before = await fixture();
    await before.debate.onUserInput(roomId, 'u1');
    await before.claim(pro, 'p1');
    const { messageId } = await before.bus.publish(request(pro, 'p1'));
    before.turns.set(pro.sessionId, [{ turn: 'p1', id: before.state().active!.id, completed: true }]);
    const f = await before.reopen();
    await f.debate.recover(roomId);
    await f.bus.flush();
    expect(f.state().arguments).toEqual([{ id: messageId, side: 'pro', respondsTo: ['u1'] }]);
    expect(f.deliveries.map(row => row.target)).toEqual(['a', 'b']);
  });

  it('恢复遇到相同消息的错误回合证据时不会让席位一直停在发言中', async () => {
    const f = await fixture();
    await f.debate.onUserInput(roomId, 'u1');
    await f.claim(pro, 'p1');
    f.turns.set(pro.sessionId, [{ turn: 'old', id: f.state().active!.id, completed: true }]);
    await f.debate.recover(roomId);
    expect(f.state()).toMatchObject({ phase: 'blocked', reason: 'interrupted', arguments: [] });
  });

  it('重开账本后缺少收轮证据则阻塞，重试分配新席位，旧领取无效', async () => {
    const before = await fixture();
    await before.debate.onUserInput(roomId, 'u1');
    const id = before.state().active!.id;
    const f = await before.reopen();
    await f.debate.recover(roomId);
    expect(f.state()).toMatchObject({ phase: 'blocked', reason: 'interrupted' });
    expect(f.deliveries).toHaveLength(1);
    await f.debate.decide(roomId, 'user', 'retry', f.state().version);
    expect(f.state().active?.id).not.toBe(id);
    await f.debate.onInboxClaimed({ roomId, sessionId: pro.sessionId, messageId: id, turn: 'old' });
    expect(f.state().active?.turn).toBeUndefined();
    expect(f.deliveries.map(row => row.target)).toEqual(['a', 'a']);
  });
});
