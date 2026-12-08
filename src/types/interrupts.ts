import { defineTable, nonblank, nonnegativeInteger, oneOf, shape, timestamp } from './schema';
import type { Infer } from './schema';

/** 记录工具中断与处置证据，处理前可省略 resolution。 */
export const interruptSchema = defineTable('interruptId', shape({
  interruptId: nonblank,
  roomId: nonblank,
  agentId: nonblank,
  turnSeq: nonnegativeInteger,
  toolCallId: nonblank,
  outcome: oneOf(['known', 'unknown']),
  createdAt: timestamp,
}, { resolution: nonblank }));

export type InterruptRecord = Infer<typeof interruptSchema.is>;
