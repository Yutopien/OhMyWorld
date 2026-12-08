import type { MailboxRecord } from '../types';

/** 随原生 UserMessage 持久化的房间账本身份。 */
export interface RoomMessageSource {
  readonly kind: 'multiagent-room';
  readonly messageId: MailboxRecord['messageId'];
  readonly runId?: NonNullable<MailboxRecord['runId']>;
  readonly from: MailboxRecord['from'];
}

// 与 DSH 原生生产方相同，扩展 SDK 包根的可合并消息来源映射。
declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'multiagent-room': RoomMessageSource;
  }
}
