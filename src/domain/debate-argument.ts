import type { JsonObject, MailboxRecord, RunRecord } from '../types';
import type { DebateState } from '../types/debate';
import type { DebateConfig } from '../types/rooms';

/** 公开编号从 1 开始。首条立论无父节点，null 表示引用不合法。 */
export function debateParent(run: RunRecord, config: DebateConfig, side: 'pro' | 'con',
  payload: JsonObject | undefined, lookup: (id: string) => MailboxRecord | undefined): string | undefined | null {
  const points = run.debate?.arguments;
  if (!points) return null;
  if (payload === undefined && !points.length) return undefined;
  const number = payload === undefined ? points.length : payload.rebuttalTo;
  if ((payload && Object.keys(payload).length !== 1) || typeof number !== 'number' || !Number.isSafeInteger(number)) return null;
  const point = points[number - 1];
  if (!point || point.side === side || !matchesDebateArgument(run, config, point, lookup(point.id))) return null;
  return point.id;
}

/** 调度和只读投影共用公开论点的归属检查。投递状态不决定已发表的论点是否可见。 */
export function matchesDebateArgument(run: RunRecord, config: DebateConfig,
  point: DebateState['arguments'][number] | undefined, row: MailboxRecord | undefined): row is MailboxRecord {
  return !!point && !!row && row.roomId === run.roomId && row.runId === run.runId && row.messageId === point.id &&
    row.from === config[point.side] && row.targetId === config[point.side === 'pro' ? 'con' : 'pro'] &&
    row.kind === 'notice' && row.to === 'broadcast';
}
