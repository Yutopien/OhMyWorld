import { tableSchemas } from '../types';
import type { ApprovalRecord, MailboxRecord, PlanRecord, ReportRecord, RunRecord, TableRecords, TaskRecord } from '../types';
import type { LedgerTableName } from './domain-spec';

/** 写入可要求记录尚未存在，或要求任务、计划、运行或产物的业务版本仍等于给定值。 */
export type LedgerExpectedVersion = number | 'missing';

/** 账本给调用方的可判别错误，DSH 后端错误按原样传播。 */
export class LedgerError extends Error {
  constructor(readonly code: 'ledger/invalid-record' | 'ledger/invalid-transaction' | 'ledger/missing-record' |
    'ledger/version-conflict' | 'task/version-conflict' | 'ledger/reopen-required' | 'ledger/closed' |
    'ledger/intent-conflict', message: string) {
    super(message);
    this.name = 'LedgerError';
  }
}

/** 投递消息的序号由账本分配，发送会话和收件人共同确定序列。 */
export type LedgerMessageDraft = Omit<MailboxRecord, 'sequenceNo' | 'senderSessionId' | 'targetId' | 'kind'> & {
  senderSessionId: string;
  targetId: string;
  kind: Exclude<MailboxRecord['kind'], 'node_result'>;
};

/** 已提交视图的只读入口，返回可以独立使用的记录副本。 */
export interface LedgerReader {
  get<N extends LedgerTableName>(table: N, key: string): TableRecords[N] | undefined;
  list<N extends LedgerTableName>(table: N): TableRecords[N][];
}

export interface WriteImage {
  table: LedgerTableName;
  key: string;
  before: unknown;
  after: unknown;
}

export function validateRecord<N extends LedgerTableName>(table: N, record: unknown): TableRecords[N] {
  if (!tableSchemas[table].is(record)) {
    throw new LedgerError('ledger/invalid-record', `${table} 记录未通过写入校验`);
  }
  return record as TableRecords[N];
}

export function primaryKey<N extends LedgerTableName>(table: N, row: TableRecords[N]): string {
  const key: unknown = Object.getOwnPropertyDescriptor(row, tableSchemas[table].primaryKey)?.value;
  if (typeof key !== 'string') throw new LedgerError('ledger/invalid-record', `${table} 缺少主键`);
  return key;
}

function recordVersion(table: LedgerTableName, record: object | undefined): unknown {
  if (!record) return undefined;
  if (table === 'artifacts' && 'attempt' in record) return record.attempt;
  if (table === 'tasks' && 'taskVersion' in record) return record.taskVersion;
  if ((table === 'runs' || table === 'plans') && 'planVersion' in record) return record.planVersion;
  return undefined;
}

function checkVersion<N extends LedgerTableName>(
  table: N, key: string, previous: TableRecords[N] | undefined, expected: LedgerExpectedVersion | undefined,
): void {
  const actual = recordVersion(table, previous);
  if (expected === undefined || (expected === 'missing' ? previous === undefined : expected === actual)) return;
  throw new LedgerError(table === 'tasks' ? 'task/version-conflict' : 'ledger/version-conflict', `${table}/${key} 预期版本不符`);
}

function invalidTransaction(message: string): never {
  throw new LedgerError('ledger/invalid-transaction', message);
}

/** 一次联合写入中的读写入口，后续操作能看到本次已暂存的记录。 */
export type LedgerTransaction = Pick<LedgerDraft,
  'get' | 'list' | 'put' | 'update' | 'enqueueMessage' | 'writeTaskAssignment' | 'writeReport' | 'writePlanSubmission'>;

export class LedgerDraft implements LedgerReader {
  private readonly tables = new Map<LedgerTableName, Map<string, WriteImage>>();
  private jointFailure: { error: unknown } | undefined;

  constructor(private readonly committed: LedgerReader) {}

  get<N extends LedgerTableName>(table: N, key: string): TableRecords[N] | undefined {
    const image = this.tables.get(table)?.get(key);
    return image ? structuredClone(validateRecord(table, image.after)) : this.committed.get(table, key);
  }

  list<N extends LedgerTableName>(table: N): TableRecords[N][] {
    const records = new Map(this.committed.list(table).map(row => [primaryKey(table, row), row]));
    for (const image of this.tables.get(table)?.values() ?? []) {
      records.set(image.key, structuredClone(validateRecord(table, image.after)));
    }
    return [...records.values()];
  }

  put<N extends LedgerTableName>(table: N, record: TableRecords[N], expected?: LedgerExpectedVersion): TableRecords[N] {
    return this.stage(table, record, expected);
  }

  update<N extends LedgerTableName>(
    table: N, key: string, change: (current: TableRecords[N]) => TableRecords[N], expected?: LedgerExpectedVersion,
  ): TableRecords[N] {
    const current = this.get(table, key);
    checkVersion(table, key, current, expected);
    if (!current) throw new LedgerError('ledger/missing-record', `${table}/${key} 不存在`);
    const next = validateRecord(table, change(current));
    if (primaryKey(table, next) !== key) invalidTransaction(`${table}/${key} 的主键不可修改`);
    return this.stage(table, next, expected);
  }

  /** 为指定发送会话和目标分配下一个序号，并暂存消息。 */
  enqueueMessage(draft: LedgerMessageDraft): MailboxRecord {
    let previous = 0;
    for (const row of this.list('mailbox')) {
      if (row.kind !== 'node_result' && row.senderSessionId === draft.senderSessionId && row.targetId === draft.targetId) {
        previous = Math.max(previous, row.sequenceNo ?? 0);
      }
    }
    return this.stage('mailbox', { ...draft, sequenceNo: previous + 1 }, 'missing', true);
  }

  /** 同时暂存更新后的任务和与该版本匹配的指派消息。 */
  writeTaskAssignment(task: TaskRecord, message: LedgerMessageDraft, expected: LedgerExpectedVersion): MailboxRecord {
    return this.joint(() => {
      if (message.kind !== 'task_assign' || message.taskId !== task.taskId || message.taskVersion !== task.taskVersion ||
          message.roomId !== task.roomId || message.runId !== task.runId || message.targetId !== task.assigneeId) {
        invalidTransaction('指派消息应与任务、版本及负责人对应');
      }
      this.put('tasks', task, expected);
      return this.enqueueMessage(message);
    });
  }

  /** 同时暂存汇报原消息及其列表索引，正文留在消息中。 */
  writeReport(message: LedgerMessageDraft, report: ReportRecord): MailboxRecord {
    return this.joint(() => {
      this.put('reports', report, 'missing');
      return this.enqueueMessage(message);
    });
  }

  /** 同时暂存待审批计划、审批记录和运行指针，使用上层传入的版本和状态。 */
  writePlanSubmission(plan: PlanRecord, approval: ApprovalRecord, run: RunRecord, expectedVersion: number): void {
    this.joint(() => {
      const previous = this.get('runs', run.runId);
      if (!previous || run.pendingPlanId !== plan.planId || run.currentPlanId !== previous.currentPlanId ||
          run.planVersion !== plan.planVersion || plan.runId !== run.runId || approval.runId !== run.runId ||
          approval.roomId !== run.roomId || approval.status !== 'pending' || plan.status !== 'submitted' ||
          approval.gateType !== 'plan_approval' || approval.subjectType !== 'plan' ||
          approval.subjectId !== plan.planId || approval.outputDigest !== plan.digest) {
        invalidTransaction('待批计划、审批记录和运行指针不一致');
      }
      this.put('plans', plan, 'missing');
      this.put('approvals', approval, 'missing');
      this.put('runs', run, expectedVersion);
    });
  }

  images(): WriteImage[] {
    if (this.jointFailure) throw this.jointFailure.error;
    const images = [...this.tables.values()].flatMap(table => [...table.values()]);
    for (const image of images) {
      if (image.before !== null) continue;
      if (image.table === 'reports') this.checkReportPair(image.key);
      if (image.table === 'mailbox' && validateRecord('mailbox', image.after).kind === 'task_report') {
        this.checkReportPair(image.key);
      }
    }
    return images;
  }

  private joint<Result>(stage: () => Result): Result {
    try {
      return stage();
    } catch (error) {
      // 调用方即使捕获错误，也不能提交这次联合写入已经暂存的部分。
      this.jointFailure ??= { error };
      throw error;
    }
  }

  private checkReportPair(key: string): void {
    const message = this.get('mailbox', key);
    const report = this.get('reports', key);
    if (this.tables.get('mailbox')?.get(key)?.before !== null ||
        this.tables.get('reports')?.get(key)?.before !== null ||
        !message || !report || message.kind !== 'task_report' || report.roomId !== message.roomId ||
        report.runId !== message.runId || report.taskId !== message.taskId || report.fromAgentId !== message.from ||
        report.toAgentId !== message.targetId || report.hasReworkRequest !== Object.hasOwn(message.payload ?? {}, 'reworkRequest')) {
      invalidTransaction('汇报原消息与同编号的索引必须配对提交');
    }
  }

  private stage<N extends LedgerTableName>(
    table: N, record: TableRecords[N], expected?: LedgerExpectedVersion, allocatingSequence = false,
  ): TableRecords[N] {
    const next = structuredClone(validateRecord(table, record));
    const key = primaryKey(table, next);
    const previous = this.get(table, key);
    checkVersion(table, key, previous, expected);
    if (table === 'rooms' && previous) {
      const before = validateRecord('rooms', previous).configSnapshot;
      const after = validateRecord('rooms', next).configSnapshot;
      if (!!before.gitWorktrees !== !!after.gitWorktrees || (before.gitWorktrees && before.workingDirectory !== after.workingDirectory)) {
        invalidTransaction('不能更改已创建房间的工作树模式或隔离仓库');
      }
    }
    if (table === 'mailbox') {
      const message = validateRecord('mailbox', next);
      const prior = previous === undefined ? undefined : validateRecord('mailbox', previous);
      if (!prior && message.kind !== 'node_result' && !allocatingSequence) {
        invalidTransaction('投递消息必须通过账本分配序号');
      }
      if (prior && (prior.kind !== message.kind || prior.sequenceNo !== message.sequenceNo ||
          prior.senderSessionId !== message.senderSessionId || prior.targetId !== message.targetId)) {
        invalidTransaction('已分配的投递序列不可修改');
      }
    }
    const images = this.tables.get(table) ?? new Map<string, WriteImage>();
    const staged = images.get(key);
    images.set(key, { table, key, before: staged ? staged.before : previous ?? null, after: next });
    this.tables.set(table, images);
    return structuredClone(next);
  }
}
