import { defineTable, jsonObject, nonblank, shape, timestamp } from './schema';
import type { Infer } from './schema';

/** v1 的业务操作审计，detail 随动作保存必要的可序列化事实。 */
export const auditSchema = defineTable('auditId', shape({
  auditId: nonblank,
  roomId: nonblank,
  actorId: nonblank,
  action: nonblank,
  targetType: nonblank,
  targetId: nonblank,
  detail: jsonObject,
  createdAt: timestamp,
}));

export type AuditRecord = Infer<typeof auditSchema.is>;
