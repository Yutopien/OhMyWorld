import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain';
import { JsonStorageBackend } from '@deepseek-ai/dsh-storage-json';
import { afterEach, expect, it, vi } from 'vitest';
import { RoomOperations, RoomRecall } from '../../src/application';
import { RecallBlocks, recallDomainSpec } from '../../src/storage';
import { RoomMessageBus } from '../../src/bus';
import { ApprovalManager, CompletionWriter, MemberManager, TaskManager, artifactDirectory } from '../../src/domain';
import { apply } from '../../src/index';
import { RunLedger } from '../../src/storage';
import type { LedgerReader } from '../../src/storage';
import { registerRoomTools } from '../../src/tools';
import type { RoomToolAgent, RoomToolContext } from '../../src/tools';
import type { AgentRecord, RoomMode, RoomRecord, TaskRecord } from '../../src/types';

type Registration = Parameters<RoomToolContext['tools']['register']>;
type NativeGuard = Parameters<RoomToolContext['tools']['guard']>[0];
type PostExecute = Parameters<RoomToolContext['on']>[1];

class NativeTools {
  readonly registered = new Map<string, Registration>();
  readonly guards = new Set<NativeGuard>();
  readonly post = new Set<PostExecute>();
  readonly turns = new Map<string, number | null>();
  readonly concluded = vi.fn();
  private calls = 0;

  readonly ctx: RoomToolContext = {
    tools: {
      register: (tool, options) => {
        this.registered.set(tool.name, [tool, options]);
        return () => { this.registered.delete(tool.name); };
      },
      guard: check => { this.guards.add(check); return () => { this.guards.delete(check); }; },
    },
    agents: {
      turnBoundaryOf: session => {
        const turn = this.turns.get(session.id);
        return { lastTurn: turn ?? 1, openTurnStartSeq: turn === null ? null : 1 };
      },
    },
    on: (_event, post) => { this.post.add(post); return () => { this.post.delete(post); }; },
  };

  visible(agent?: RoomToolAgent): string[] {
    return [...this.registered.values()].filter(([, options]) => options.when(agent ? { agent } : {})).map(([tool]) => tool.name).sort();
  }

  // 直接按名称调用，模拟跳过发现列表、通过 DSH 单次授权后进入硬性守卫的请求。
  async call(agent: RoomToolAgent, name: string, args: unknown = {}, directBody = false) {
    const callId = `call-${++this.calls}`;
    const exec = { name, agent, callId, signal: new AbortController().signal,
      concludeTurn: () => this.concluded(agent.id, this.turns.get(agent.session.id) ?? 1, callId),
    };
    if (!directBody) {
      for (const guard of this.guards) {
        const denied = guard(exec);
        if (denied) return { isError: true, error: denied.info };
      }
    }
    const definition = this.registered.get(name)?.[0];
    if (!definition) return { isError: false, value: '原生工具已执行' };
    let value: unknown;
    let executionError: unknown;
    try { value = await definition.execute(args, exec); }
    catch (error) { executionError = error; }
    for (const post of this.post) {
      const decision = await post(exec, { value, executionError }, async () => ({ kind: 'accept' }));
      if (decision.kind === 'block') return { isError: true, error: decision.info };
    }
    if (executionError) throw executionError;
    return { isError: false, value };
  }
}

const scope = { roomId: 'root', runId: 'run' };
const actor = (id: string): RoomToolAgent => ({ id, session: { id } });
const root = actor('root');
const writer = actor('writer');
const reviewer = actor('reviewer');
const helper = actor('helper');
const cleanups: (() => void | Promise<void>)[] = [];

const draft = { title: '复核', objective: '核对报告', execution: 'existing-member',
  acceptance: [], writeScope: [], dependsOn: [], priority: 'normal' } as const;
const result = { taskId: 'delivery', taskVersion: 2, attempt: 1, status: 'completed', summary: '已交付', artifacts: [], payload: {} };

function member(agentId: string, roomId: string, options: Partial<AgentRecord> = {}): AgentRecord {
  return { agentId, roomId, sessionId: agentId, name: agentId, role: '成员', lifecycle: 'resident', inRoster: true,
    status: 'active', tools: {}, skills: [], exitGate: 'none', promptProfile: { rolePrompt: '角色' },
    provider: 'provider', model: 'model', ...options };
}

function task(taskId: string, options: Partial<TaskRecord> = {}): TaskRecord {
  return { ...scope, taskId, taskVersion: 2, status: 'running', assigneeId: 'writer', claimedTurn: '1',
    attempt: 1, reworkCount: 0, retryCount: 0, title: '复核', objective: '核对报告', acceptance: [], writeScope: [],
    dependsOn: [], priority: 'normal', createdBy: root.id, createdAt: 1, updatedAt: 1, ...options };
}

function memberReader(reader: LedgerReader) {
  return { getRoom: (roomId: string) => reader.get('rooms', roomId),
    listAgents: (roomId: string) => reader.list('agents').filter(row => row.roomId === roomId) };
}

async function setup(executionMode: 'autonomous' | 'approval-required' = 'autonomous',
  extra: Partial<ConstructorParameters<typeof RoomOperations>[0]> = {}) {
  const workspace = await mkdtemp(join(tmpdir(), 'room-tools-'));
  cleanups.push(() => rm(workspace, { recursive: true, force: true }));
  const backend = new JsonStorageBackend(join(workspace, 'ledger'));
  cleanups.push(() => backend.close());
  const storageContext = { emit: vi.fn(), logger: { warn: vi.fn() }, storage: { backend: { get: () => backend } } };
  const storage = new DomainFacility(storageContext as unknown as ConstructorParameters<typeof DomainFacility>[0], { backend: 'json' });
  const ledger = await RunLedger.open(storage);
  cleanups.push(() => ledger.close());
  const native = new NativeTools();
  const runtimeCreate = vi.fn(async () => {});
  const runtimeArchive = vi.fn(async () => {});
  const bus = new RoomMessageBus({ ledger, startupReconciliation: true,
    runtime: { forDelivery: async () => { throw new Error('该用例只检查已提交投递'); } },
    authorize: () => true, systemBinding: () => undefined, dispatchCommitted: () => false,
    canReadReport: () => false, buildContext: message => message.content, readSenderTurn: () => undefined,
  });
  cleanups.push(() => bus.close());
  const tasks = new TaskManager({ ledger, appendAssignment: bus.append.bind(bus) });
  const plans = new ApprovalManager({ ledger, tasks });
  const results = new CompletionWriter({ ledger, tasks, stageNodeApproval: plans.stageNodeApproval.bind(plans) });
  let ids = 0;
  const members = new MemberManager({
    records: { ...memberReader(ledger), transaction: write => ledger.transaction(tx => write({
      ...memberReader(tx), putAgent: (record, expected) => { tx.put('agents', record, expected); },
      putAudit: audit => { tx.put('audit', audit); },
    })) },
    resolveRole: () => undefined, validateModel: () => {}, createRuntime: runtimeCreate, archiveRuntime: runtimeArchive,
    discardCreation: async () => {}, updateRuntimeConfig: async (_before, _after, _policy, persist) => persist(),
    disposeTasks: async () => {}, emit: () => {}, reportBackgroundError: (_member, error) => { throw error; },
    newId: kind => `${kind}-${++ids}`, now: () => 10,
  });
  const blocks = new RecallBlocks(() => storage.open(recallDomainSpec));
  cleanups.push(() => blocks.close());
  const memory = new RoomRecall({ ledger, blocks });
  const operations = new RoomOperations({ ledger, model: { memory, messages: { ledger, bus }, tasks, plans, results, members }, ...extra });
  cleanups.push(registerRoomTools(native.ctx, operations));
  const room = (roomId: string, mode: RoomMode): RoomRecord => ({ roomId, mode, title: roomId, status: 'active',
    lastEventSeq: 0, configSnapshot: { configVersion: 1, workingDirectory: workspace, executionMode },
    budget: { limit: 1000, policy: 'alert' }, createdAt: 1, updatedAt: 1,
  });
  await ledger.transaction(tx => {
    tx.put('rooms', room(scope.roomId, 'supervisor'));
    tx.put('runs', { ...scope, mode: 'supervisor', status: 'running', configVersion: 1, planVersion: 0, activeGateCount: 0, updatedAt: 1 });
    for (const row of [member('root', scope.roomId), member('writer', scope.roomId, { parentAgentId: 'root', exitGate: 'user' }),
      member('reviewer', scope.roomId, { parentAgentId: 'root' }), member('helper', scope.roomId, { parentAgentId: 'writer' }),
      member('temporary', scope.roomId, { lifecycle: 'temporary', inRoster: false, parentAgentId: 'writer' }),
      member('limited', scope.roomId, { parentAgentId: 'root', tools: { allow: ['room_message'], deny: ['room_message'], allowTemporaryOverride: true } })]) {
      tx.put('agents', row);
    }
    for (const mode of ['roundtable', 'pipeline', 'debate'] as const) {
      tx.put('rooms', room(mode, mode));
      tx.put('agents', member(mode, mode));
      tx.put('agents', member(`${mode}-child`, mode, { parentAgentId: mode }));
    }
  });
  return { ledger, storage, native, workspace, operations, tasks, plans, runtimeCreate, runtimeArchive, blocks, memory };
}

afterEach(async () => {
  for (const dispose of cleanups.splice(0).reverse()) await dispose();
});

it('工具目录按房间模式、当前成员、角色和已分配能力变化', async () => {
  const { ledger, native } = await setup('approval-required');
  expect(native.visible(root)).toEqual(['node_result', 'plan_submit', 'room_finish_turn', 'room_member_create', 'room_member_list',
    'room_member_remove', 'room_message', 'task_create', 'task_list', 'task_update']);
  expect(native.visible(writer)).not.toContain('plan_submit');
  expect(native.visible(actor('roundtable'))).toEqual(['room_member_create', 'room_member_list', 'room_member_remove', 'room_message']);
  expect(native.visible(actor('pipeline'))).toEqual(['node_result', 'room_finish_turn', 'room_member_create', 'room_member_list',
    'room_member_remove', 'room_message']);
  expect(native.visible(actor('temporary'))).toEqual(['node_result', 'room_member_list', 'room_message', 'task_list']);
  for (const excluded of [undefined, actor('outsider'), actor('limited'), actor('debate'), { ...root, session: { id: writer.id } }]) {
    expect(native.visible(excluded)).toEqual([]);
  }
  await ledger.update('agents', writer.id, row => ({ ...row, status: 'archived', inRoster: false }));
  expect(native.visible(writer)).toEqual([]);
  expect(await native.call(writer, 'room_message', { to: root.id, content: '归档后发送', kind: 'notice' }, true))
    .toMatchObject({ isError: true, error: { code: 'room/forbidden' } });
});

it('主控确认无待办后可收工，仍有待办时拒绝并保留本轮', async () => {
  const concludeRootTurn = vi.fn(async () => ({ concluded: false as const, reasons: ['runnable_work'] as const }));
  const { native } = await setup('autonomous', { coordinator: { concludeRootTurn } as never });
  expect(await native.call(root, 'room_finish_turn')).toMatchObject({ isError: true, error: { code: 'room/pending-work' } });
  expect(native.concluded).not.toHaveBeenCalled();
  expect(concludeRootTurn).toHaveBeenCalledWith(scope, root.id, root.id, '1');

  concludeRootTurn.mockResolvedValue({ concluded: true } as never);
  expect(await native.call(root, 'room_finish_turn')).toMatchObject({ isError: false, value: { concluded: true } });
  expect(native.concluded).toHaveBeenCalledTimes(1);
});

it('收工只对主控开放，圆桌由调度器收轮', async () => {
  const { native } = await setup('autonomous', { coordinator: { pendingWorkForRoot: () => [] } as never });
  expect(native.visible(root)).toContain('room_finish_turn');
  // 主管与流程经理的主控都可以收工，其余成员与圆桌主持人不行。
  expect(native.visible(actor('pipeline'))).toContain('room_finish_turn');
  for (const excluded of [writer, reviewer, helper, actor('temporary'), actor('roundtable')]) {
    expect(native.visible(excluded)).not.toContain('room_finish_turn');
  }
  // 越权直连同样被硬性守卫拒绝。
  expect(await native.call(writer, 'room_finish_turn', {}, true))
    .toMatchObject({ isError: true, error: { code: 'room/forbidden' } });
});

it.each(['send_message', 'subagent', 'wait_agent', 'interrupt_agent'])('单次授权后硬性拒绝原生工具 %s，普通 Session 不受房间守卫影响', async name => {  const { native } = await setup();
  for (const member of [root, writer, actor('limited'), actor('temporary')]) {
    expect(await native.call(member, name)).toMatchObject({ isError: true, error: { code: 'room/native-message-forbidden' } });
  }
  expect(await native.call(actor('outsider'), name)).toMatchObject({ isError: false });
});

it('临时执行者即使直接调用也不能创建任务或成员', async () => {
  const { native, ledger } = await setup();
  const temporary = actor('temporary');
  expect(await native.call(temporary, 'task_create', draft, true)).toMatchObject({ isError: true, error: { code: 'room/forbidden' } });
  expect(await native.call(temporary, 'room_member_create', { name: '下级', rolePrompt: '执行' }, true))
    .toMatchObject({ isError: true, error: { code: 'room/forbidden' } });
  expect(ledger.list('tasks')).toHaveLength(0);
  expect(ledger.list('agents').some(agent => agent.name === '下级')).toBe(false);
});

it('原生提问仅开放给活跃主控，关闭的原生回合不能执行房间工具', async () => {
  const { native } = await setup();
  expect(await native.call(root, 'ask_user_question')).toMatchObject({ isError: false });
  expect(await native.call(writer, 'ask_user_question')).toMatchObject({ isError: true, error: { code: 'room/forbidden' } });
  native.turns.set(root.id, null);
  expect(await native.call(root, 'task_list')).toMatchObject({ isError: true, error: { code: 'room/forbidden' } });
  expect(native.concluded).not.toHaveBeenCalled();
});

it.each(['user_input', 'control', 'system_notice', 'node_result'])('业务消息拒绝内部消息种类 %s', async kind => {
  const { ledger, native } = await setup();
  expect(await native.call(writer, 'room_message', { to: 'supervisor', kind, content: '非法消息' }))
    .toMatchObject({ isError: true, error: { code: 'room/invalid-kind' } });
  expect(ledger.list('mailbox')).toEqual([]);
  expect(native.concluded).not.toHaveBeenCalled();
});

it('提问校验失败可在同轮修正，成功落账后同轮的业务与原生工具一并拦截', async () => {
  const { ledger, native } = await setup();
  const question = { to: 'supervisor', kind: 'question', content: '请确认验收标准' };
  const failures = [
    [{ ...question, turnAction: 'continue' }, 'room/invalid-turn-action'],
    [{ ...question, content: '测'.repeat(22000) }, 'room/message-too-large'],
    [{ ...question, payload: { large: 'x'.repeat(65536) } }, 'room/message-too-large'],
    [{ ...question, artifacts: Array.from({ length: 33 }, () => ({ path: 'test.txt' })) }, 'room/message-too-large'],
  ] as const;
  for (const [args, code] of failures) {
    expect(await native.call(writer, 'room_message', args)).toMatchObject({ isError: true, error: { code } });
  }
  expect(ledger.list('mailbox')).toEqual([]);
  expect(native.concluded).not.toHaveBeenCalled();
  expect(await native.call(writer, 'room_message', question)).toMatchObject({ isError: false, value: { accepted: true, delivery: 'queued' } });
  expect(ledger.list('mailbox')).toMatchObject([{ to: root.id, from: writer.id, senderTurn: '1', deliveryMode: 'barrier' }]);
  expect(native.concluded).toHaveBeenCalledTimes(1);
  expect(await native.call(writer, 'task_list')).toMatchObject({ isError: true, error: { code: 'room/turn-concluded' } });
  expect(await native.call(writer, 'node_result', result)).toMatchObject({ isError: true, error: { code: 'node/turn-completed' } });
  expect(await native.call(writer, 'bash')).toMatchObject({ isError: true, error: { code: 'room/turn-concluded' } });
  expect(await native.call(root, 'task_list')).toMatchObject({ isError: false });
  native.turns.set(writer.id, 2);
  expect(await native.call(writer, 'task_list')).toMatchObject({ isError: false });
});

it('进度通知默认立即投递，显式收轮汇报进入屏障并与汇报索引一起落账', async () => {
  const { ledger, native } = await setup();
  expect(await native.call(writer, 'room_message', { to: 'supervisor', kind: 'notice', content: '正在复核' }))
    .toMatchObject({ isError: false });
  expect(native.concluded).not.toHaveBeenCalled();
  const payload = { reworkRequest: { reason: '要补证据' } };
  expect(await native.call(writer, 'room_message', { to: 'supervisor', kind: 'task_report', turnAction: 'end', content: '汇报', payload }))
    .toMatchObject({ isError: false });
  expect(ledger.list('mailbox')).toEqual(expect.arrayContaining([
    expect.objectContaining({ kind: 'notice', turnAction: 'continue', deliveryMode: 'immediate' }),
    expect.objectContaining({ kind: 'task_report', turnAction: 'end', deliveryMode: 'barrier', payload }),
  ]));
  expect(ledger.list('reports')).toMatchObject([{ reportId: ledger.list('mailbox').find(row => row.kind === 'task_report')?.messageId }]);
  expect(native.concluded).toHaveBeenCalledTimes(1);
});

it('圆桌广播自动收轮，主管房间不能借广播向其他成员投递', async () => {
  const { ledger, native } = await setup();
  const broadcast = { to: 'broadcast', kind: 'notice', content: '请各位补充' };
  expect(await native.call(root, 'room_message', broadcast)).toMatchObject({ isError: true, error: { code: 'room/forbidden-target' } });
  expect(await native.call(actor('roundtable'), 'room_message', broadcast)).toMatchObject({ isError: false });
  expect(ledger.list('mailbox')).toMatchObject([{ roomId: 'roundtable', targetId: 'roundtable-child', turnAction: 'end', deliveryMode: 'barrier' }]);
  expect(native.concluded).toHaveBeenCalledTimes(1);
});

async function publicNotice() {
  const f = await setup();
  const text = '公开论点🌳\n'.repeat(150) + '仅原文末尾';
  const speaker = actor('roundtable');
  const reader = actor('roundtable-child');
  await f.native.call(speaker, 'room_message', { to: 'broadcast', kind: 'notice', content: text });
  const id = f.ledger.list('mailbox')[0]!.messageId;
  expect(await f.memory.list('roundtable')).toEqual({ sections: [] });
  await f.ledger.update('mailbox', id, row => ({ ...row, status: 'completed' }));
  return { ...f, speaker, reader, text, id };
}

it('工具只读召回不入队不收轮，拒绝伪造、跨房间、移出名单和过期回合', async () => {
  const { native, ledger, reader, memory, text } = await publicNotice();
  const query = { to: 'self', kind: 'recall', content: '' };
  const list = await memory.list('roundtable');
  expect(JSON.stringify(list)).not.toContain('仅原文末尾');
  expect(await native.call(reader, 'room_message', query)).toEqual({ isError: false, value: list });
  const ref = list.sections[0]!.entries[0]!.ref;
  const prefix = await memory.prefix('roundtable', reader.id);
  expect(prefix).toContain(ref);
  expect(prefix).not.toContain('仅原文末尾');
  expect(await memory.prefix('roundtable', 'roundtable')).toBe('');
  const request = { ...query, content: ref };
  expect(await native.call(reader, 'room_message', request)).toEqual({ isError: false, value: { ref, text } });
  expect(await native.call(reader, 'room_message', { ...request, payload: {} })).toMatchObject({ isError: true });
  expect(await native.call(root, 'room_message', request)).toMatchObject({ isError: true });
  expect(await native.call({ ...reader, session: root.session }, 'room_message', request, true)).toMatchObject({ isError: true });
  native.turns.set(reader.id, null);
  expect(await native.call(reader, 'room_message', request)).toMatchObject({ isError: true });
  native.turns.set(reader.id, 2);
  await ledger.update('agents', reader.id, row => ({ ...row, inRoster: false }));
  expect(await native.call(reader, 'room_message', request, true)).toMatchObject({ isError: true });
  expect(ledger.list('mailbox')).toHaveLength(1);
  expect(native.concluded).toHaveBeenCalledTimes(1);
});

it('圆桌用户议题不授权给成员，解压途中撤销名单也不返回历史', async () => {
  const { ledger, blocks, reader } = await publicNotice();
  const readInputs = vi.fn(async () => [{ originalMessageId: 'topic', text: '根用户议题' }]);
  const memory = new RoomRecall({ ledger, blocks, readInputs });
  const own = await memory.list('roundtable', reader.id);
  expect(readInputs).not.toHaveBeenCalled();
  const all = await memory.list('roundtable');
  const ref = all.sections.find(section => section.title === '圆桌议题')!.entries[0]!.ref;
  await expect(memory.recall('roundtable', ref, reader.id)).rejects.toMatchObject({ code: 'room/recall-unavailable' });
  expect(await memory.recall('roundtable', ref)).toEqual({ ref, text: '根用户议题' });
  const read = blocks.read.bind(blocks);
  vi.spyOn(blocks, 'read').mockImplementationOnce(async (...args) => {
    const text = await read(...args);
    await ledger.update('agents', reader.id, row => ({ ...row, inRoster: false }));
    return text;
  });
  await expect(memory.recall('roundtable', own.sections[0]!.entries[0]!.ref, reader.id)).rejects.toMatchObject({ code: 'room/recall-unavailable' });
});

it('并发预存与查询只写一块，重开后直接单条读取，损坏拒绝并允许从原记录重建', async () => {
  const { memory, ledger, storage, text, id, blocks } = await publicNotice();
  const [list, again] = await Promise.all([memory.list('roundtable'), memory.list('roundtable'), memory.archive('roundtable', id)]);
  expect(list).toEqual(again);
  const ref = list.sections[0]!.entries[0]!.ref;
  await blocks.close();
  const domain = await storage.open(recallDomainSpec);
  const table = domain.table('blocks');
  const saved = [...table.entries()];
  expect(saved).toHaveLength(1);
  const [key, row] = saved[0]!;
  expect(row.data.length).toBeLessThan(text.length);
  const reopened = new RecallBlocks(async () => domain);
  cleanups.push(() => reopened.close());
  const service = new RoomRecall({ ledger, blocks: reopened });
  const get = vi.spyOn(table, 'get');
  await expect(service.recall('root', ref)).rejects.toMatchObject({ code: 'room/recall-unavailable' });
  await expect(service.recall('roundtable', ref, 'roundtable')).rejects.toMatchObject({ code: 'room/recall-unavailable' });
  expect(get).not.toHaveBeenCalled();
  expect(await service.recall('roundtable', ref)).toEqual({ ref, text });
  expect(get).toHaveBeenCalledTimes(1);
  await table.put(key, { ...row, data: 'broken' });
  await expect(service.recall('roundtable', ref)).rejects.toMatchObject({ code: 'room/recall-unavailable' });
  expect(await service.list('roundtable')).toEqual(list);
  expect(await service.recall('roundtable', ref)).toEqual({ ref, text });
  await ledger.update('mailbox', id, current => ({ ...current, content: '替换后的来源' }));
  await expect(service.recall('roundtable', ref)).rejects.toMatchObject({ code: 'room/recall-unavailable' });
});

it('并行入队的第二个收轮工具在第一项写账成功后被拦截', async () => {
  const { ledger, native } = await setup();
  const ask = (content: string) => native.call(writer, 'room_message', { to: 'supervisor', kind: 'question', content });
  const [first, second] = await Promise.all([ask('第一条'), ask('第二条')]);
  expect(first).toMatchObject({ isError: false });
  expect(second).toMatchObject({ isError: true, error: { code: 'room/turn-concluded' } });
  expect(ledger.list('mailbox')).toMatchObject([{ content: '第一条' }]);
  expect(native.concluded).toHaveBeenCalledTimes(1);
});

it('任务工具走共享业务校验，伪造用户、系统身份及跨房间运行均被拦截', async () => {
  const { ledger, native } = await setup();
  for (const source of ['user', 'system']) {
    expect(await native.call(root, 'task_create', { ...draft, source, assigneeId: helper.id }))
      .toMatchObject({ isError: true, error: { code: 'task/invalid-input' } });
  }
  expect(await native.call(root, 'task_create', { ...draft, assigneeId: helper.id }))
    .toMatchObject({ isError: true, error: { code: 'room/forbidden-target' } });
  expect(await native.call(root, 'task_list', { roomId: 'pipeline' }))
    .toMatchObject({ isError: true, error: { code: 'task/invalid-input' } });
  expect(await native.call(root, 'task_create', { ...draft, assigneeId: writer.id }))
    .toMatchObject({ isError: false, value: { status: 'assigned', taskVersion: 1 } });
  const [created] = ledger.list('tasks');
  if (!created) throw new Error('任务未落账');
  expect(await native.call(root, 'task_list', { rootTaskId: created.taskId })).toMatchObject({ isError: false, value: [{ taskId: created.taskId }] });
  expect(await native.call(root, 'task_update', { taskId: created.taskId, taskVersion: 2, acceptance: ['附证据'] }))
    .toMatchObject({ isError: true, error: { code: 'task/version-conflict' } });
  expect(await native.call(root, 'task_update', { taskId: created.taskId, taskVersion: 1, acceptance: ['附证据'] }))
    .toMatchObject({ isError: false, value: { taskVersion: 2 } });
  expect(ledger.get('tasks', created.taskId)).toMatchObject({ createdBy: root.id, acceptance: ['附证据'] });
  expect(native.concluded).not.toHaveBeenCalled();
});

it('派发消息按当前合同版本和负责人入队，待审批的合同不能通过消息提前派发', async () => {
  const { ledger, native } = await setup();
  const taskId = 'assigned-task';
  await ledger.put('tasks', task(taskId, { status: 'assigned', blockedByApprovalIds: ['pending-gate'] }));
  const message = { to: writer.id, content: '按合同执行', kind: 'task_assign', payload: { taskId, taskVersion: 2 } };
  expect(await native.call(root, 'room_message', message)).toMatchObject({ isError: true, error: { code: 'task/update-conflict' } });
  expect(ledger.list('mailbox')).toEqual([]);
  await ledger.update('tasks', taskId, row => ({ ...row, blockedByApprovalIds: [] }));
  expect(await native.call(root, 'room_message', { ...message, taskVersion: 1 })).toMatchObject({ isError: true, error: { code: 'room/invalid-message' } });
  expect(await native.call(root, 'room_message', message)).toMatchObject({ isError: false, value: { delivery: 'queued' } });
  expect(ledger.list('mailbox')).toMatchObject([{ targetId: writer.id, taskId, taskVersion: 2, turnAction: 'continue' }]);
  expect(native.concluded).not.toHaveBeenCalled();
});

it('不能向其他房间成员投递、冒用会话或上报其他房间的执行对象', async () => {
  const { ledger, native } = await setup();
  const foreignScope = { roomId: 'foreign', runId: 'foreign-run' };
  await ledger.transaction(tx => {
    tx.put('runs', { ...foreignScope, mode: 'supervisor', status: 'running', configVersion: 1, planVersion: 0, activeGateCount: 0, updatedAt: 1 });
    tx.put('tasks', task('foreign-task', foreignScope));
  });
  expect(await native.call(writer, 'room_message', { to: 'roundtable-child', kind: 'notice', content: '越房间消息' }))
    .toMatchObject({ isError: true, error: { code: 'room/unknown-target' } });
  expect(await native.call({ ...writer, session: root.session }, 'node_result', result, true))
    .toMatchObject({ isError: true, error: { code: 'room/forbidden' } });
  expect(await native.call(writer, 'node_result', { ...result, taskId: 'foreign-task' }))
    .toMatchObject({ isError: true, error: { code: 'room/forbidden' } });
  expect(ledger.list('mailbox')).toEqual([]);
});

it('过期版本和缺失产物不会收轮，完成入账及后续回放均不重复审批、写结果或派发', async () => {
  const { ledger, native, workspace } = await setup();
  await ledger.transaction(tx => {
    tx.put('tasks', task(result.taskId));
    tx.put('tasks', task('downstream', { status: 'pending', dependsOn: [result.taskId], assigneeId: reviewer.id }));
  });
  expect(await native.call(writer, 'node_result', { ...result, taskVersion: 1 })).toMatchObject({ isError: true, error: { code: 'node/version-conflict' } });
  const output = { ...result, artifacts: [{ path: 'output.txt' }] };
  expect(await native.call(writer, 'node_result', output)).toMatchObject({ isError: true, error: { code: 'node/artifact-missing' } });
  expect(native.concluded).not.toHaveBeenCalled();
  expect(ledger.list('mailbox')).toEqual([]);
  await writeFile(join(workspace, 'output.txt'), '已交付');
  expect(await native.call(writer, 'node_result', output)).toMatchObject({ isError: false, value: { status: 'completed' } });
  expect(native.concluded).toHaveBeenCalledTimes(1);
  expect(await native.call(writer, 'node_result', output)).toMatchObject({ isError: true, error: { code: 'node/turn-completed' } });
  native.turns.set(writer.id, 2);
  expect(await native.call(writer, 'node_result', { ...output, summary: '换正文' })).toMatchObject({ isError: true, error: { code: 'node/result-mismatch' } });
  expect(await native.call(writer, 'node_result', output)).toMatchObject({ isError: false, value: { replay: true, originalResult: { status: 'completed' } } });
  expect(native.concluded).toHaveBeenCalledTimes(2);
  expect(ledger.list('approvals')).toMatchObject([{ gateType: 'node_exit', status: 'pending' }]);
  expect(ledger.list('mailbox')).toMatchObject([{ kind: 'node_result', senderTurn: '1' }]);
  expect(ledger.list('checkpoints')).toMatchObject([{ subjectId: result.taskId, status: 'completed' }]);
});

it.each(['failed', 'blocked'] as const)('节点结果 %s 成功落账后也结束当前轮', async status => {
  const { ledger, native } = await setup();
  await ledger.put('tasks', task(result.taskId));
  expect(await native.call(writer, 'node_result', { ...result, status })).toMatchObject({ isError: false, value: { status } });
  expect(native.concluded).toHaveBeenCalledTimes(1);
  expect(ledger.list('approvals')).toEqual([]);
  expect(ledger.list('mailbox')).toMatchObject([{ kind: 'node_result', payload: { status } }]);
});

it('流水线工序可省略任务版本，仍须由该工序的绑定成员在领取轮上报', async () => {
  const { ledger, native, workspace } = await setup();
  const pipelineScope = { roomId: 'pipeline', runId: 'pipeline-run' };
  const stepRunId = 'step-run';
  const nodeId = 'step';
  const pipelineId = 'definition';
  await ledger.transaction(tx => {
    tx.put('runs', { ...pipelineScope, mode: 'pipeline', status: 'running', configVersion: 1, planVersion: 0, activeGateCount: 0, updatedAt: 1 });
    tx.put('pipelines', { pipelineId, roomId: pipelineScope.roomId, nodes: [{
      nodeId, role: '执行', inputContract: {}, outputContract: {}, completionCriteria: '写交付清单',
    }], edges: [], agentBindings: { [nodeId]: 'pipeline-child' } });
    tx.put('pipeline_runs', { ...pipelineScope, pipelineId, status: 'running', params: {}, currentStepId: stepRunId, updatedAt: 1 });
    tx.put('pipeline_steps', { runId: pipelineScope.runId, stepRunId, nodeId, status: 'running', claimedTurn: '1',
      attempt: 1, retryCount: 0, reworkCount: 0, lastEventSeq: 0 });
  });
  const directory = join(workspace, artifactDirectory(pipelineScope.runId, stepRunId));
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, 'manifest.json'), JSON.stringify({
    runId: pipelineScope.runId, stepRunId, nodeId, attempt: 1, status: 'completed', summary: '已交付', artifacts: [], createdAt: 1,
  }));
  const { taskVersion: _unused, ...input } = { ...result, taskId: stepRunId };
  expect(await native.call(actor('pipeline'), 'node_result', input)).toMatchObject({ isError: true, error: { code: 'node/not-assigned' } });
  expect(await native.call(actor('pipeline-child'), 'node_result', input)).toMatchObject({ isError: false, value: { status: 'completed' } });
  expect(ledger.list('mailbox')).toMatchObject([{ taskId: stepRunId, taskVersion: 1, from: 'pipeline-child' }]);
  expect(native.concluded).toHaveBeenCalledTimes(1);
});

it('已绑定的临时执行者仍能上报自己的结果', async () => {
  const { ledger, native } = await setup();
  await ledger.put('tasks', task(result.taskId, { assigneeId: 'temporary', execution: 'temporary-agent' }));
  expect(await native.call(actor('temporary'), 'node_result', result)).toMatchObject({ isError: false, value: { status: 'completed' } });
  expect(ledger.list('mailbox')).toMatchObject([{ kind: 'node_result', from: 'temporary' }]);
});

it('计划工具只接主控审批模式，拒绝客户端版本并由账本生成和回放版本', async () => {
  const { ledger, native } = await setup('approval-required');
  const plan = { summary: '交付计划', tasks: [{ ...draft, localId: 'review', parentLocalId: null, assigneeId: writer.id }] };
  expect(await native.call(writer, 'plan_submit', plan, true)).toMatchObject({ isError: true, error: { code: 'approval/forbidden' } });
  expect(await native.call(root, 'plan_submit', { ...plan, planVersion: 1 })).toMatchObject({ isError: true, error: { code: 'plan/version-conflict' } });
  expect(await native.call(root, 'plan_submit', { ...plan, tasks: [{ ...plan.tasks[0], assigneeId: helper.id }] }))
    .toMatchObject({ isError: true, error: { code: 'plan/invalid-tree' } });
  expect(await native.call(root, 'plan_submit', plan)).toMatchObject({ isError: false, value: { planVersion: 1, status: 'submitted' } });
  expect(await native.call(root, 'plan_submit', plan)).toMatchObject({ isError: false, value: { planVersion: 1, replay: true } });
  expect(ledger.list('plans')).toHaveLength(1);
  expect(ledger.list('tasks')).toEqual([]);
  expect(native.concluded).not.toHaveBeenCalled();
});

it('成员工具只允许模型管理直属成员并隐去临时和其他房间成员', async () => {
  const { ledger, native, runtimeCreate, runtimeArchive } = await setup();
  const request = { name: '校订', rolePrompt: '校核验收记录' };
  expect(await native.call(writer, 'room_member_create', { ...request, parentAgentId: reviewer.id }))
    .toMatchObject({ isError: true, error: { code: 'forbidden' } });
  expect(await native.call(writer, 'room_member_remove', { agentId: reviewer.id, mode: 'terminate' }))
    .toMatchObject({ isError: true, error: { code: 'forbidden' } });
  expect(await native.call(writer, 'room_member_list')).toMatchObject({ isError: false, value: expect.arrayContaining([
    expect.objectContaining({ agentId: writer.id }), expect.objectContaining({ agentId: helper.id }),
  ]) });
  const listed = (await native.call(writer, 'room_member_list')).value;
  expect(listed).not.toEqual(expect.arrayContaining([expect.objectContaining({ agentId: 'temporary' })]));
  expect(listed).not.toEqual(expect.arrayContaining([expect.objectContaining({ agentId: 'pipeline' })]));
  expect(native.registered.has('room_member_update')).toBe(false);
  expect(await native.call(writer, 'room_member_create', request)).toMatchObject({ isError: false, value: { accepted: true, status: 'creating' } });
  await vi.waitFor(() => expect(ledger.list('agents').find(row => row.name === request.name)).toMatchObject({ status: 'active', parentAgentId: writer.id }));
  expect(runtimeCreate).toHaveBeenCalledTimes(1);
  expect(await native.call(writer, 'room_member_remove', { agentId: helper.id, mode: 'reassign' }))
    .toMatchObject({ isError: true, error: { code: 'invalid-reassignment' } });
  expect(await native.call(writer, 'room_member_remove', { agentId: helper.id, mode: 'terminate' }))
    .toMatchObject({ isError: false, value: { agentId: helper.id, status: 'archived' } });
  expect(runtimeArchive).toHaveBeenCalledTimes(1);
  expect(ledger.get('agents', helper.id)).toMatchObject({ inRoster: false, status: 'archived' });
});

it('Host 使用同一应用服务注册工具，卸载后释放工具、守卫和错误监听', async () => {
  const { storage, ledger } = await setup();
  await ledger.close();
  const native = new NativeTools();
  const effects: (() => Promise<void>)[] = [];
  const effect = (mount: () => () => Promise<void>) => { effects.push(mount()); };
  const createRoomOperations = vi.fn((opened: RunLedger) => new RoomOperations({ ledger: opened,
    model: { tasks: new TaskManager({ ledger: opened, appendAssignment: () => { throw new Error('该用例只查询任务'); } }) },
  }));
  try {
    await apply({ storageDomain: storage, effect, logger: { warn: vi.fn() }, provide: vi.fn(), createRoomOperations,
      inject: (services, mount) => {
        expect(services).toEqual(['tools', 'agents']);
        mount({ ...native.ctx, effect });
      },
    });
    expect(createRoomOperations).toHaveBeenCalledOnce();
    expect(native.visible(root)).toContain('task_create');
    expect(await native.call(writer, 'task_list')).toMatchObject({ isError: false, value: [] });
  } finally {
    for (const detach of effects.reverse()) await detach();
  }
  expect(native.registered.size).toBe(0);
  expect(native.guards.size).toBe(0);
  expect(native.post.size).toBe(0);
});
