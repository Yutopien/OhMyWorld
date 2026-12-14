import { randomUUID } from 'node:crypto';
import type { NativeAgent } from '../runtime';
import type { MailboxRecord } from '../types';
import type { RoomMessageSource } from './message-source';

interface AgentMessageSource {
  readonly kind: 'agent-message';
  readonly form: 'relay';
  readonly senderSessionId: string;
}

interface NativeUserMessage {
  readonly id: string;
  readonly role: 'user';
  readonly content: readonly { readonly type: 'text'; readonly text: string }[];
  readonly source: RoomMessageSource | AgentMessageSource;
}

interface FollowupAgent extends NativeAgent {
  followup(message: NativeUserMessage): void;
}

function canFollowup(agent: NativeAgent): agent is FollowupAgent {
  return 'followup' in agent && typeof agent.followup === 'function';
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function roomIdentity({ messageId, runId, from }: MailboxRecord): Omit<RoomMessageSource, 'kind'> {
  return { messageId, ...(runId === undefined ? {} : { runId }), from };
}

function relayReference(message: MailboxRecord): string {
  return ` sent a message: [multiagent-room ${JSON.stringify(roomIdentity(message))}]\n`;
}

function matchesRoomSource(message: MailboxRecord, source: Record<string, unknown>): boolean {
  return source.kind === 'multiagent-room' && source.messageId === message.messageId
    && source.runId === message.runId && source.from === message.from;
}

function matchesNativeMessage(message: MailboxRecord, evidence: unknown): boolean {
  const native = asRecord(evidence);
  if (native?.role !== 'user' || typeof native.id !== 'string' || !Array.isArray(native.content)) return false;
  const source = asRecord(native.source);
  if (source === undefined) return false;
  if (matchesRoomSource(message, source)) return true;

  // 用户正文可以重复前缀，回执还必须有 SDK 的 relay 来源和相同发送会话。
  if (source.kind !== 'agent-message' || source.form !== 'relay' || message.senderSessionId === undefined
      || source.senderSessionId !== message.senderSessionId) return false;
  const firstBlock = asRecord(native.content[0]);
  return firstBlock?.type === 'text' && typeof firstBlock.text === 'string'
    && firstBlock.text.startsWith('Agent ') && firstBlock.text.endsWith(relayReference(message));
}

/** 把已放行的房间消息送入 DSH Inbox，并核对实时或持久的原生证据。 */
export type PeerContext = string | { content: string; source: { roomId: string; originalMessageIds?: string[] } };

export class PeerTransport {
  constructor(private readonly sourceMode: 'multiagent-room' | 'agent-message' = 'multiagent-room') {}

  async deliver(agent: NativeAgent, message: MailboxRecord, context: PeerContext, senderName = message.from): Promise<void> {
    if (!canFollowup(agent)) throw new TypeError('DSH Agent does not expose followup()');

    const content = [{ type: 'text' as const, text: typeof context === 'string' ? context || message.content : context.content }];
    let source: NativeUserMessage['source'];
    if (this.sourceMode === 'agent-message') {
      if (message.senderSessionId === undefined) throw new TypeError('Relay delivery requires senderSessionId');
      source = { kind: 'agent-message', form: 'relay', senderSessionId: message.senderSessionId };
      content.unshift({ type: 'text', text: `Agent ${senderName}${relayReference(message)}` });
    } else {
      source = { ...(typeof context === 'string' ? {} : context.source), kind: 'multiagent-room', ...roomIdentity(message) };
    }

    await agent.followup({ id: randomUUID(), role: 'user', content, source });
  }

  /** 来源模式只控制发送，历史证据始终按各自的来源格式识别。 */
  matches(message: MailboxRecord, evidence: unknown): boolean {
    const record = asRecord(evidence);
    if (record === undefined) return false;
    if (record.kind === 'multiagent-room') return matchesRoomSource(message, record);
    if (record.type === 'agent/inbox/spliced') {
      const data = asRecord(record.data);
      return Array.isArray(data?.inserted) && data.inserted.some(inserted => matchesNativeMessage(message, inserted));
    }
    if (record.type === 'user/message') return matchesNativeMessage(message, record.data);
    return matchesNativeMessage(message, 'message' in record ? record.message : record);
  }
}
