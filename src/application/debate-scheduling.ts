import { randomUUID } from 'node:crypto';
import type { RoomMessageBus } from '../bus';
import { budgetBlocksExecution } from '../domain/BudgetMonitor';
import { debateParent, debatePaths, matchesDebateArgument } from '../domain/debate-argument';
import { transitionMailbox, transitionRun } from '../state-machines';
import type { LedgerReader, LedgerTransaction, RunLedger } from '../storage';
import { TopologyEngine } from '../topology';
import type { AgentRecord, MailboxRecord, RunRecord } from '../types';
import { validVerdictBasis } from '../types/debate';
import type { DebateState, VerdictBasis } from '../types/debate';
import type { InboxClaimedInput, TurnEndInput } from './RunCoordinator';
import type { RootUserInput, UserInputFanout } from './UserInputFanout';

interface Options {
  ledger: Pick<RunLedger, 'get' | 'list' | 'transaction'>;
  bus: Pick<RoomMessageBus, 'flush'>;
  fanout: Pick<UserInputFanout, 'debateInput' | 'deliverDebate'>;
  readInputs(roomId: string): Promise<readonly RootUserInput[]>;
  readTurns(sessionId: string): Promise<readonly { turn: string; id: string; completed: boolean }[]>;
  stop?(member: AgentRecord): Promise<void>;
  onError(error: unknown): void;
}

type Decision = NonNullable<DebateState['verdict']> | 'retry';
function current(reader: LedgerReader, roomId: string) {
  const room = reader.get('rooms', roomId);
  const config = room?.configSnapshot.debate;
  const run = reader.list('runs').find(row => row.roomId === roomId && row.mode === 'debate' && row.debate);
  if (room?.mode !== 'debate' || room.status !== 'active' || !config || !run?.debate ||
      run.mode !== 'debate' || run.roomId !== roomId || run.debate.phase === 'ended') return;
  const side = run.debate.arguments.length % 2 === 0 ? 'pro' : 'con';
  return { room, config, run, state: run.debate, member: reader.get('agents', config[side]), side } as const;
}

function isOpponentArgument(live: NonNullable<ReturnType<typeof current>>, row: MailboxRecord | undefined): row is MailboxRecord {
  return matchesDebateArgument(live.run, live.config, live.state.arguments.at(-1), row) && row.targetId === live.config[live.side];
}

function save(tx: LedgerTransaction, run: RunRecord, state: DebateState) {
  tx.put('runs', { ...run, updatedAt: Date.now(), debate: { ...state, version: state.version + 1 } }, run.planVersion);
}

function discard(tx: LedgerTransaction, row: MailboxRecord) {
  const next = transitionMailbox(row.status, row.status === 'suspended'
    ? { type: 'review_suspended', decision: 'discarded' } : { type: 'inbox_discarded' });
  if (next) tx.put('mailbox', { ...row, status: next.status });
}

function blocked(state: DebateState, reason: string): DebateState {
  const { active: _active, ...rest } = state;
  return { ...rest, phase: 'blocked', reason };
}

/** 仅在账本事务内分配席位。派发后的插话不改变该席位已经领取的输入集合。 */
export class DebateScheduling {
  constructor(private readonly options: Options) {}

  async onUserInput(roomId: string, id: string) {
    const start = await this.options.ledger.transaction(tx => {
      const live = current(tx, roomId);
      if (!live || live.run.status !== 'running' || live.state.inputs.some(input => input.id === id)) return false;
      save(tx, live.run, { ...live.state, inputs: [...live.state.inputs, { id }] });
      return live.state.phase === 'ready';
    });
    if (start) await this.advance(roomId);
  }

  async onInboxClaimed(input: InboxClaimedInput) {
    await this.options.ledger.transaction(tx => {
      const live = current(tx, input.roomId);
      const active = live?.state.active;
      if (!live || !active || active.turn || active.id !== input.messageId || live.member?.sessionId !== input.sessionId ||
          live.run.status !== 'running' || live.state.phase !== 'speaking') return;
      // 领取属于内部回执，不使用户正在查看的裁决版本失效。
      tx.put('runs', { ...live.run, debate: { ...live.state, active: { ...active, turn: String(input.turn) } } }, live.run.planVersion);
    });
  }

  async onTurnEnd(input: TurnEndInput) {
    const { roomId, sessionId } = input;
    const turn = String(input.turn);
    const next = await this.options.ledger.transaction(tx => {
      const live = current(tx, roomId);
      if (!live || live.run.status !== 'running' || live.member?.sessionId !== sessionId || live.state.phase !== 'speaking') return;
      const { state, run, member, side, config } = live;
      const { active, ...rest } = state;
      if (!active || active.turn !== turn) return;
      const row = tx.list('mailbox').find(row => row.roomId === roomId && row.runId === run.runId && row.senderSessionId === sessionId &&
        row.from === member.agentId && row.senderTurn === turn && row.kind === 'notice' && row.to === 'broadcast' &&
        row.targetId === config[side === 'pro' ? 'con' : 'pro']);
      if (input.outcome !== 'completed' || !row || row.status !== 'queued') {
        if (row) discard(tx, row);
        save(tx, run, blocked(state, input.outcome === 'completed' ? 'missing_argument' : 'interrupted'));
        return;
      }
      const parentId = debateParent(run, config, side, row.payload, id => tx.get('mailbox', id));
      if (parentId === null) {
        discard(tx, row);
        save(tx, run, blocked(state, 'missing_argument'));
        return;
      }
      // 结算本席位收到的最新发言，即使本次反驳的是更早的论点。
      const latest = state.arguments.at(-1);
      const received = latest && tx.get('mailbox', latest.id);
      if (isOpponentArgument(live, received)) {
        const complete = transitionMailbox(received.status, { type: 'business_completed', matches: true });
        if (complete) tx.put('mailbox', { ...received, status: complete.status });
      }
      const node = { id: row.messageId, side, respondsTo: active.inputIds, ...(parentId && { parentId }) };
      const args = [...state.arguments, node];
      const limit = args.length >= config.maxRounds * 2;
      if (limit) discard(tx, row); // 最后一条仍是公开证据，但不再唤醒对手。
      save(tx, run, { ...rest, arguments: args, phase: limit ? 'waiting' : 'ready' });
      return !limit;
    });
    if (next) await this.advance(roomId);
  }

  private async advance(roomId: string) {
    const seat = await this.options.ledger.transaction(tx => {
      const live = current(tx, roomId);
      if (!live || live.state.phase !== 'ready' || live.run.status !== 'running' || !live.state.inputs.length) return;
      const { room, config, run, state, member } = live;
      const agents = tx.list('agents').filter(agent => agent.roomId === roomId);
      const engine = new TopologyEngine('debate');
      if (!member || [config.pro, config.con].some(id => !agents.some(agent => agent.agentId === id &&
        agent.status === 'active' && agent.lifecycle === 'resident' && agent.inRoster && agent.parentAgentId === roomId))) {
        save(tx, run, blocked(state, 'assignee_unavailable'));
        return;
      }
      if (budgetBlocksExecution(room) || budgetBlocksExecution(member)) {
        save(tx, run, blocked(state, 'budget_exhausted'));
        return;
      }
      engine.init(agents, { debate: config });
      const decision = engine.selectNextSpeaker({ debate: state });
      if (decision.agentId !== member.agentId) return;
      const parent = decision.parentId ? tx.get('mailbox', decision.parentId) : undefined;
      if (decision.parentId && !isOpponentArgument(live, parent)) {
        save(tx, run, blocked(state, 'delivery_failed'));
        return;
      }
      const peer = parent?.status === 'queued';
      const id = peer ? parent.messageId : randomUUID();
      const active = { id, inputIds: [...(decision.inputIds ?? [])] };
      save(tx, run, { ...state, phase: 'speaking', active });
      return { member, id, peer };
    });
    if (!seat) return;
    try {
      if (seat.peer) return await this.options.bus.flush();
      const input = await this.context(roomId, seat.id);
      if (input && await this.options.fanout.deliverDebate(seat.member, input,
        () => current(this.options.ledger, roomId)?.state.active?.id === seat.id) === false) {
        await this.block(roomId, seat.id, 'assignee_unavailable');
      }
    } catch (error) {
      await this.block(roomId, seat.id, 'delivery_failed');
      this.options.onError(error);
    }
  }

  allowDelivery(row: MailboxRecord) {
    const live = current(this.options.ledger, row.roomId);
    return live?.run.status === 'running' && live.state.phase === 'speaking' && live.state.active?.id === row.messageId &&
      live.member?.agentId === row.targetId && isOpponentArgument(live, row);
  }

  async context(roomId: string, id: string, message?: MailboxRecord) {
    const { ledger, fanout } = this.options;
    const live = current(ledger, roomId);
    if (!live?.member || live.state.active?.id !== id || (message && !this.allowDelivery(message))) return;
    const { config, state, member, side } = live;
    try {
      const engine = new TopologyEngine('debate');
      engine.init(ledger.list('agents').filter(agent => agent.roomId === roomId), { debate: config });
      const plan = engine.filterContext(member.agentId, { debate: state });
      // 手工重试不会重新发布已入账的论点。只从策略许可的引用重建该席位的提示。
      const parentId = state.arguments.at(-1)?.id;
      const opponent = message ?? (parentId ? ledger.get('mailbox', parentId) : undefined);
      if (parentId && (!isOpponentArgument(live, opponent) ||
          !plan.messages.some(ref => ref.kind === 'message' && ref.contentRef === parentId))) {
        throw new Error('论点引用不匹配');
      }
      const originals = new Map((await this.options.readInputs(roomId)).map(input => [input.originalMessageId, input]));
      const inputs = plan.messages.filter(ref => ref.kind === 'user_input').map(ref => {
        const input = ref.contentRef && originals.get(ref.contentRef);
        if (!input) throw new Error('根会话缺少插话记录');
        return input;
      });
      const targets = state.arguments.flatMap((point, index) => point.side !== side &&
        matchesDebateArgument(live.run, config, point, ledger.get('mailbox', point.id)) ? [index + 1] : []);
      const path = parentId && debatePaths(state.arguments).get(parentId);
      const branch = path && path.length > 1 ? `\n【最新论点的攻防路径】${path.map(n => `#${n}`).join(' → ')}（箭头右侧反驳左侧）。` : '';
      const heading = `【辩论·${side === 'pro' ? '正方' : '反方'}】第 ${Math.floor(state.arguments.length / 2) + 1} 轮，辩题「${config.topic}」。` +
        '请逐条回应用户意见并陈述论据。用 room_message 发送一次 to=broadcast、kind=notice，content 为全部公开发言。' +
        (targets.length > 1 ? `可反驳的对方论点编号：${targets.join('、')}。如要回应较早的论点，可附加 payload={"rebuttalTo":${targets[0]}}，将数字换成目标编号。` : '') +
        branch + (opponent ? `\n【对方公开论点】#${state.arguments.length} ${opponent.content}` : '');
      return fanout.debateInput(roomId, id, heading, inputs);
    } catch (error) {
      await this.block(roomId, id, 'delivery_failed');
      this.options.onError(error);
      return;
    }
  }

  async block(roomId: string, id: string, reason: string) {
    await this.options.ledger.transaction(tx => {
      const live = current(tx, roomId);
      if (live?.state.active?.id !== id) return;
      for (const row of tx.list('mailbox')) {
        if (row.roomId === roomId && row.runId === live.run.runId && row.to === 'broadcast' &&
            (row.messageId === id || (row.senderSessionId === live.member?.sessionId && row.senderTurn === live.state.active.turn))) {
          discard(tx, row);
        }
      }
      save(tx, live.run, blocked(live.state, reason));
    });
  }

  async decide(roomId: string, userId: string, decision: Decision, version: number, basis?: VerdictBasis) {
    // 在事务外读取根会话，进入事务后仍须核对版本和本场登记记录。
    const originals = decision !== 'retry' && validVerdictBasis(basis) && basis.inputIds?.length
      ? new Set((await this.options.readInputs(roomId)).filter(input => input.text.trim()).map(input => input.originalMessageId))
      : undefined;
    const speaker = await this.options.ledger.transaction(tx => {
      const live = current(tx, roomId);
      if (!live || live.state.version !== version || !['running', 'needs_review'].includes(live.run.status) ||
          (decision === 'retry' && live.state.phase !== 'blocked')) {
        throw Object.assign(new Error('辩论状态已变化，请刷新后重试'), { code: 'room/config-conflict' });
      }
      if (basis !== undefined && (decision === 'retry' || !validVerdictBasis(basis) || basis.argumentIds.some(id => {
        const point = live.state.arguments.find(item => item.id === id);
        return !matchesDebateArgument(live.run, live.config, point, tx.get('mailbox', id));
      }))) {
        throw Object.assign(new Error('裁决依据无效，请检查引用的公开论点'), { code: 'room/config-conflict' });
      }
      if (basis?.inputIds?.length) {
        const registered = new Set(live.state.inputs.map(input => input.id));
        if (basis.inputIds.some(id => !registered.has(id) || !originals?.has(id))) {
          throw Object.assign(new Error('裁决依据无效，请检查引用的用户消息'), { code: 'room/config-conflict' });
        }
      }
      const { active: _active, reason: _reason, ...state } = live.state;
      const { reviewReason: _review, ...run } = live.run;
      const running = transitionRun(run.status, { type: 'continue', hasRunnableWork: true, waitingOnlyForApprovals: false }) ?? run.status;
      if (decision === 'retry') {
        save(tx, { ...run, status: running }, { ...state, phase: 'ready' });
      } else {
        const status = transitionRun(running, decision === 'stop' ? { type: 'terminate' } : { type: 'finish', result: 'completed' });
        if (!status) throw new Error('辩论已结束');
        save(tx, { ...run, status }, { ...state, phase: 'ended', verdict: decision, ...(basis && { basis }) });
        for (const row of tx.list('mailbox')) {
          if (row.roomId === roomId && row.runId === run.runId && row.to === 'broadcast') discard(tx, row);
        }
      }
      tx.put('audit', { auditId: randomUUID(), actorId: userId, roomId, action: `debate/${decision}`,
        targetType: 'run', targetId: run.runId, detail: { version }, createdAt: Date.now() }, 'missing');
      return decision !== 'retry' && live.state.active ? live.member : undefined;
    });
    if (decision === 'retry') await this.advance(roomId);
    else if (speaker) await this.options.stop?.(speaker).catch(this.options.onError);
  }

  /** 只回放已持久化的收轮证据。缺少收轮时保留席位，等待用户明确重试。 */
  async recover(roomId: string) {
    const live = current(this.options.ledger, roomId);
    if (!live) return;
    const { state, member } = live;
    if (state.active) {
      const id = state.active.id;
      const turns = member && await this.options.readTurns(member.sessionId).catch(error => {
        this.options.onError(error);
        return [];
      });
      const evidence = turns?.find(row => row.id === id && (!state.active?.turn || row.turn === state.active.turn));
      if (!member || !evidence) return this.block(roomId, id, 'interrupted');
      const input = { roomId, sessionId: member.sessionId, turn: evidence.turn };
      await this.onInboxClaimed({ ...input, messageId: id });
      await this.onTurnEnd({ ...input, outcome: evidence.completed ? 'completed' : 'interrupted' });
    } else if (state.phase === 'ready') await this.advance(roomId);
  }
}
