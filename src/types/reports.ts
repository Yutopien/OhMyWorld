import { boolean, defineTable, nonblank, shape, text, timestamp } from './schema';
import type { Infer } from './schema';

/** reportId 取原消息主键，汇报正文和返工请求从 mailbox 读取。 */
export const reportSchema = defineTable('reportId', shape({
  reportId: nonblank,
  roomId: nonblank,
  runId: nonblank,
  fromAgentId: nonblank,
  toAgentId: nonblank,
  summary: text,
  hasReworkRequest: boolean,
  createdAt: timestamp,
}, {
  taskId: nonblank,
  readAt: timestamp,
  readBy: nonblank,
}), report => (report.readAt === undefined) === (report.readBy === undefined));

export type ReportRecord = Infer<typeof reportSchema.is>;
