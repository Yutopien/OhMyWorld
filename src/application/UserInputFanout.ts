import type { RunLedger } from '../storage';
import type { AgentRecord, RoomMode } from '../types';

/** 根 Session 中一条用户原话，正文仍由 DSH 会话日志保管。 */
export interface RootUserInput {
  readonly originalMessageId: string;
  readonly text: string;
  readonly timestamp?: number;
  readonly mentions?: readonly string[];
  readonly replyTo?: string;
}

/** 逐成员注入的原生 UserMessage，不进入业务 mailbox 状态机。 */
export interface UserBroadcastMessage {
  readonly role: 'user';
  readonly content: string;
  readonly source: {
    readonly kind: 'multiagent-room';
    readonly roomId: string;
    readonly messageId: string;
    readonly originalMessageId: string;
    readonly broadcast: true;
  };
  readonly originalMessageId: string;
}

export interface UserInputFanoutOptions {
  ledger: Pick<RunLedger, 'get' | 'list'>;
  /** 读取根 Session 的用户发言；缺省时由调用方直接传入本批输入。 */
  readRootInput?: (sessionId: string) => Promise<readonly RootUserInput[] | undefined>;
  /** 把广播消息注入成员自己的原生 Session。 */
  deliverDebate?: (member: AgentRecord, message: ReturnType<UserInputFanout['debateInput']>, isCurrent: () => boolean) => Promise<boolean>;
  deliver: (member: AgentRecord, message: UserBroadcastMessage, isCurrent: () => boolean) => boolean | void | Promise<boolean | void>;
}

export class UserInputFanoutError extends Error {
  constructor(readonly code: 'room/invalid-kind' | 'room/unknown-target', message: string) {
    super(message);
    this.name = 'UserInputFanoutError';
  }
}

/**
 * 把圆桌（以及 v2 辩论）的用户广播从根会话逐成员注入原生 Session。
 * 用户原话只在根 Session 出现一次，其他成员收到原文加「广播」标记；不写业务 mailbox。
 */
export class UserInputFanout {
  constructor(private readonly options: UserInputFanoutOptions) {}

  /** 读取根 Session 的全部用户发言后广播；调用方可传入本批输入避免重复读取。 */
  async fanout(roomId: string, inputs?: readonly RootUserInput[]): Promise<{ deliveredTo: readonly string[]; messages: readonly UserBroadcastMessage[] }> {
    const room = this.options.ledger.get('rooms', roomId);
    if (room?.mode !== 'roundtable' || room.status !== 'active') {
      throw new UserInputFanoutError('room/invalid-kind', '仅活动圆桌允许全员广播，辩论按发言顺序投递');
    }
    const members = this.options.ledger.list('agents').filter(agent => agent.roomId === roomId);
    const root = members.find(agent => agent.parentAgentId === undefined && agent.inRoster);
    if (!root) throw new UserInputFanoutError('room/unknown-target', '房间缺少根 Session');
    const batch = inputs ?? (this.options.readRootInput ? await this.options.readRootInput(root.sessionId) : undefined) ?? [];
    const recipients = members.filter(agent => agent.lifecycle === 'resident' && agent.inRoster &&
      agent.status === 'active' && agent.agentId !== root.agentId).sort((left, right) => left.agentId.localeCompare(right.agentId));
    const deliveredTo: string[] = [];
    const messages: UserBroadcastMessage[] = [];
    for (const input of batch) {
      for (const member of recipients) {
        const message = await this.deliverTo(member, input);
        if (message) {
          messages.push(message);
          if (!deliveredTo.includes(member.agentId)) deliveredTo.push(member.agentId);
        }
      }
    }
    return { deliveredTo, messages };
  }

  /** 把同一条用户广播送入圆桌策略选中的成员会话。 */
  async deliverTo(member: AgentRecord, input: RootUserInput, isCurrent = () => true, context?: string): Promise<UserBroadcastMessage | undefined> {
    const message: UserBroadcastMessage = {
      role: 'user', content: `${context ? `${context}\n\n` : ''}【广播】${input.text}`,
      source: {
        kind: 'multiagent-room', roomId: member.roomId, messageId: input.originalMessageId,
        originalMessageId: input.originalMessageId, broadcast: true,
      },
      originalMessageId: input.originalMessageId,
    };
    return await this.options.deliver(member, message, isCurrent) === false ? undefined : message;
  }

  /** 同一发言席位只唤醒一次。用户原话随本次原生输入注入，业务邮箱仍仅保存对手论点。 */
  debateInput(roomId: string, messageId: string, heading: string, inputs: readonly RootUserInput[]) {
    const originalMessageIds = inputs.map(input => input.originalMessageId);
    return {
      content: [heading, ...inputs.map(input => `【广播】${input.text}`)].join('\n\n'),
      source: { kind: 'multiagent-room', roomId, messageId, ...(inputs.length && {
        broadcast: true, originalMessageId: originalMessageIds[0], originalMessageIds,
      }) },
    };
  }

  async deliverDebate(member: AgentRecord, input: ReturnType<UserInputFanout['debateInput']>, isCurrent: () => boolean) {
    return this.options.deliverDebate?.(member, input, isCurrent) ?? false;
  }

  /** 单条用户发言的广播入口，供原生事件适配层逐条调用。 */
  async fanoutOne(roomId: string, input: RootUserInput): Promise<{ deliveredTo: readonly string[]; messages: readonly UserBroadcastMessage[] }> {
    return this.fanout(roomId, [input]);
  }
}

/** 房间是否允许用户广播；模式判定单独暴露给入口做提示。 */
export function supportsUserBroadcast(mode: RoomMode): boolean {
  return mode === 'roundtable' || mode === 'debate';
}
