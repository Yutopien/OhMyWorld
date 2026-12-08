import { MAILBOX_STATUSES } from '../state-machines';
import { defineTable, jsonObject, listOf, nonblank, oneOf, positiveInteger, shape, text, timestamp } from './schema';
import type { Infer } from './schema';

const mailboxKinds = ['system_notice', 'question', 'notice', 'task_assign', 'task_report', 'node_result'] as const;
/** 房间消息统一分类，user_input 走原生 Session，control 走控制账本。 */
export const MESSAGE_KINDS = ['user_input', 'control', ...mailboxKinds] as const;
export type MessageKind = typeof MESSAGE_KINDS[number];

const artifact = shape({ path: nonblank }, { role: nonblank });
const suspensionReason = oneOf([
  'room_terminated', 'archive', 'sender_turn_aborted', 'sender_turn_error',
  'sender_turn_max-tokens', 'sender_turn_interrupted',
]);

/** 存储实际业务消息及回执。内部 node_result 可省略传输字段。 */
export const mailboxSchema = defineTable('messageId', shape({
  messageId: nonblank,
  roomId: nonblank,
  from: nonblank,
  to: nonblank,
  kind: oneOf(mailboxKinds),
  content: text,
  status: oneOf(MAILBOX_STATUSES),
  idempotencyKey: nonblank,
  attempt: positiveInteger,
  createdAt: timestamp,
}, {
  runId: nonblank,
  taskId: nonblank,
  taskVersion: positiveInteger,
  correlationId: nonblank,
  payload: jsonObject,
  artifacts: listOf(artifact),
  senderSessionId: nonblank,
  senderTurn: nonblank,
  targetId: nonblank,
  sequenceNo: positiveInteger,
  turnAction: oneOf(['auto', 'continue', 'end']),
  deliveryIntent: oneOf(['final', 'progress', 'dispatch']),
  deliveryMode: oneOf(['barrier', 'immediate']),
  claimedTurn: nonblank,
  nextAttemptAt: timestamp,
  deliveredAt: timestamp,
  completedAt: timestamp,
  suspendReason: suspensionReason,
  suspendedAt: timestamp,
  suspendedBy: nonblank,
  resumeCheckedAt: timestamp,
  resumeCheckResult: nonblank,
}), message => {
  if (message.kind === 'node_result') return message.to === 'orchestrator';
  if (message.sequenceNo === undefined || message.senderSessionId === undefined || message.targetId === undefined ||
      message.deliveryMode === undefined || message.deliveryIntent === undefined) return false;
  return message.kind !== 'task_assign' || (message.taskId !== undefined && message.taskVersion !== undefined);
});

export type MailboxRecord = Infer<typeof mailboxSchema.is>;
