import type { MailboxRecord, RunRecord } from '../types';
import type { DebateState } from '../types/debate';
import type { DebateConfig } from '../types/rooms';

/** 调度和只读投影共用公开论点的归属检查。投递状态不决定已发表的论点是否可见。 */
export function matchesDebateArgument(run: RunRecord, config: DebateConfig,
  point: DebateState['arguments'][number] | undefined, row: MailboxRecord | undefined): row is MailboxRecord {
  return !!point && !!row && row.roomId === run.roomId && row.runId === run.runId && row.messageId === point.id &&
    row.from === config[point.side] && row.targetId === config[point.side === 'pro' ? 'con' : 'pro'] &&
    row.kind === 'notice' && row.to === 'broadcast';
}
