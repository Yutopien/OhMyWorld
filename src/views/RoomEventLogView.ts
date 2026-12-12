import type { RoomEventView } from '../contracts';
import type { RunLedger } from '../storage';
import type { AgentRecord, MailboxRecord, RoomRecord } from '../types';

/** DSH Session 中可被只读聚合的原生事件最小形状。 */
export interface NativeSessionEvent {
  readonly type: string;
  readonly seq?: number;
  readonly timestamp?: number;
  readonly agentId?: string;
  readonly target?: string;
  readonly messageId?: string;
  readonly originalMessageId?: string;
  readonly contentRef?: string;
  readonly mentions?: readonly string[];
  readonly replyTo?: string;
  readonly handRaise?: boolean;
  readonly data?: unknown;
}

/** 读取一个 Session 的只读事件；Session 不存在时返回 undefined。 */
export type SessionEventReader = (sessionId: string) => Promise<readonly NativeSessionEvent[] | undefined>;

/** 时间线事件在统一来源字段之外保留圆桌所需的点名、回应与举手信号。 */
export interface RoomTimelineEvent extends RoomEventView {
  readonly mentions?: readonly string[];
  readonly replyTo?: string;
  readonly handRaise?: boolean;
}

export interface RoomEventLogViewOptions {
  ledger: Pick<RunLedger, 'get' | 'list'>;
  /** DSH Session 日志读取适配；缺省时只聚合业务账本。 */
  readSession?: SessionEventReader;
}

interface SourceItem {
  readonly sourceTable: RoomEventView['sourceTable'];
  readonly rank: number;
  readonly sourceId: string;
  readonly timestamp: number;
  readonly eventType: string;
  readonly actor: string;
  readonly target?: string;
  readonly contentRef?: string;
  readonly originalMessageId?: string;
  readonly mentions?: readonly string[];
  readonly replyTo?: string;
  readonly handRaise?: boolean;
}

const sourceRank: Readonly<Record<RoomEventView['sourceTable'], number>> = {
  session: 0, mailbox: 1, runs: 2, tasks: 3, pipeline_steps: 4, checkpoints: 5,
};

function stringField(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined;
}

function nested(event: NativeSessionEvent, key: string): unknown {
  return typeof event.data === 'object' && event.data !== null && key in event.data
    ? (event.data as Record<string, unknown>)[key] : undefined;
}

function sessionContentRef(event: NativeSessionEvent): string | undefined {
  return event.messageId ?? event.contentRef ?? stringField(nested(event, 'messageId')) ?? stringField(nested(event, 'contentRef'));
}

function sessionOriginalId(event: NativeSessionEvent): string | undefined {
  return event.originalMessageId ?? stringField(nested(event, 'originalMessageId'));
}

function mailboxEventType(kind: string): string {
  if (kind === 'node_result') return 'node_result';
  if (kind === 'task_report') return 'report';
  if (kind === 'system_notice') return 'system_notice';
  return 'message';
}

function mailboxItem(message: MailboxRecord, target = message.to): SourceItem {
  return {
    sourceTable: 'mailbox', rank: sourceRank.mailbox, sourceId: message.messageId, timestamp: message.createdAt,
    eventType: mailboxEventType(message.kind), actor: message.from, target, contentRef: message.messageId,
  };
}

/**
 * 房间合并时间线：只读聚合 DSH Session 日志、mailbox 与运行账本，不复制对话原文。
 * 重复查询使用相同的确定性排序，返回基于房间 lastEventSeq 的稳定序号。
 */
export class RoomEventLogView {
  constructor(private readonly options: RoomEventLogViewOptions) {}

  /** 只投影这次放行的业务消息；广播以实际收件人区分，原生历史由各会话持有。 */
  deliveryEvent(roomId: string, messageId: string, agentId: string): RoomTimelineEvent | undefined {
    const room = this.options.ledger.get('rooms', roomId);
    const message = this.options.ledger.get('mailbox', messageId);
    if (!room || message?.roomId !== roomId || message.targetId !== agentId || message.kind === 'node_result') return undefined;
    const { rank: _rank, ...event } = mailboxItem(message, agentId);
    return { ...event, eventSeq: room.lastEventSeq };
  }

  /** 按来源聚合房间全部可见事件，正文只以 contentRef 引用权威记录。 */
  async list(roomId: string): Promise<RoomTimelineEvent[]> {
    const room = this.options.ledger.get('rooms', roomId);
    if (!room) return [];
    const agents = this.options.ledger.list('agents').filter(agent => agent.roomId === roomId);
    const items: SourceItem[] = [];

    for (const agent of agents) {
      if (!this.options.readSession) continue;
      const events = await this.options.readSession(agent.sessionId);
      for (const [index, event] of (events ?? []).entries()) {
        const sourceId = `${agent.sessionId}:${event.seq ?? index + 1}`;
        const contentRef = sessionContentRef(event);
        const originalMessageId = sessionOriginalId(event);
        items.push({
          sourceTable: 'session', rank: sourceRank.session, sourceId,
          timestamp: event.timestamp ?? room.updatedAt,
          eventType: event.type === 'turn/end' ? 'turn_end' : event.type,
          actor: event.agentId ?? this.actorForSession(agents, agent.sessionId) ?? 'user',
          ...(event.target === undefined ? {} : { target: event.target }),
          ...(contentRef === undefined ? {} : { contentRef }),
          ...(originalMessageId === undefined ? {} : { originalMessageId }),
          ...(event.mentions === undefined ? {} : { mentions: event.mentions }),
          ...(event.replyTo === undefined ? {} : { replyTo: event.replyTo }),
          ...(event.handRaise === undefined ? {} : { handRaise: event.handRaise }),
        });
      }
    }

    for (const message of this.options.ledger.list('mailbox').filter(row => row.roomId === roomId)) {
      items.push(mailboxItem(message));
    }

    for (const run of this.options.ledger.list('runs').filter(row => row.roomId === roomId)) {
      items.push({
        sourceTable: 'runs', rank: sourceRank.runs, sourceId: run.runId, timestamp: run.updatedAt,
        eventType: 'run', actor: 'system', target: run.runId,
      });
    }

    for (const task of this.options.ledger.list('tasks').filter(row => row.roomId === roomId)) {
      const target = task.assigneeId;
      items.push({
        sourceTable: 'tasks', rank: sourceRank.tasks, sourceId: task.taskId, timestamp: task.updatedAt,
        eventType: 'task', actor: task.assigneeId ?? task.createdBy,
        ...(target === undefined ? {} : { target }),
        ...(task.artifactRef === undefined ? {} : { contentRef: task.artifactRef }),
      });
    }

    for (const step of this.options.ledger.list('pipeline_steps')) {
      const run = this.options.ledger.get('runs', step.runId);
      if (run?.roomId !== roomId) continue;
      items.push({
        sourceTable: 'pipeline_steps', rank: sourceRank.pipeline_steps, sourceId: step.stepRunId,
        timestamp: run.updatedAt, eventType: 'pipeline_step', actor: 'system', target: step.nodeId,
        ...(step.outputRef === undefined ? {} : { contentRef: step.outputRef }),
      });
    }

    for (const checkpoint of this.options.ledger.list('checkpoints')) {
      const run = this.options.ledger.get('runs', checkpoint.runId);
      if (run?.roomId !== roomId) continue;
      items.push({
        sourceTable: 'checkpoints', rank: sourceRank.checkpoints, sourceId: checkpoint.checkpointId,
        timestamp: checkpoint.createdAt, eventType: 'checkpoint', actor: 'system', target: checkpoint.subjectId,
      });
    }

    items.sort((left, right) => left.timestamp - right.timestamp || left.rank - right.rank ||
      left.sourceId.localeCompare(right.sourceId));
    const base = room.lastEventSeq;
    return items.map((item, index) => {
      const { rank: _rank, ...event } = item;
      return { ...event, eventSeq: base + index + 1 };
    });
  }

  private actorForSession(agents: readonly AgentRecord[], sessionId: string): string | undefined {
    return agents.find(agent => agent.sessionId === sessionId)?.agentId;
  }
}

/** 房间级事件序号高水位，写入方在同一事务中调用以推进 rooms.lastEventSeq。 */
export function nextRoomEventSeq(room: RoomRecord): number {
  return room.lastEventSeq + 1;
}
