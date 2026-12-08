import type { TableRecords } from '../types';
import { intentSchema, ledgerDomainSpec, matchesKey } from './domain-spec';
import type { LedgerDomain, LedgerIntent, LedgerStorage, LedgerTableName } from './domain-spec';
import { LedgerDraft, LedgerError, primaryKey, validateRecord } from './ledger-transactions';
import type { LedgerExpectedVersion, LedgerReader, LedgerTransaction, WriteImage } from './ledger-transactions';

/** 整组变更提交后可据此刷新已提交视图。 */
export interface LedgerChange {
  readonly table: LedgerTableName;
  readonly key: string;
}

type ChangeListener = (changes: readonly LedgerChange[]) => void | Promise<void>;
type IntentRequest = Omit<LedgerIntent, 'status'>;

/** 验证写入、串行比较版本、隔离未提交数据并在重开后向前补齐的运行账本。 */
export class RunLedger implements LedgerReader {
  private metadata: ReturnType<LedgerDomain['global']['get']>;
  private pending: readonly WriteImage[] | null;
  private queue: Promise<void> = Promise.resolve();
  private closing: Promise<void> | undefined;
  private reopenRequired = false;
  private readonly listeners = new Set<ChangeListener>();

  private constructor(
    private readonly domain: LedgerDomain,
    private readonly onListenerError?: (error: unknown) => void,
  ) {
    this.metadata = domain.global.get();
    this.pending = this.metadata.pending;
  }

  /** 打开并核对存储版本，未补齐时仍可查看上一次提交的状态。 */
  static async open(storage: LedgerStorage, onListenerError?: (error: unknown) => void): Promise<RunLedger> {
    const domain = await storage.open(ledgerDomainSpec);
    try {
      return new RunLedger(domain, onListenerError);
    } catch (error) {
      await domain.close();
      throw error;
    }
  }

  get<N extends LedgerTableName>(table: N, key: string): TableRecords[N] | undefined {
    const image = this.pending?.find(entry => entry.table === table && entry.key === key);
    const record = image ? image.before ?? undefined : this.domain.table(table).get(key);
    return record === undefined ? undefined : this.readRecord(table, key, record);
  }

  list<N extends LedgerTableName>(table: N): TableRecords[N][] {
    const records = new Map(this.domain.table(table).entries());
    for (const image of this.pending ?? []) {
      if (image.table !== table) continue;
      if (image.before === null) records.delete(image.key);
      else records.set(image.key, image.before);
    }
    return [...records].map(([key, record]) => this.readRecord(table, key, record));
  }

  /** 监听完整提交，一次联合写入只通知一次。 */
  subscribe(listener: ChangeListener): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  /** 写入经过校验的整条记录，可以附带乐观版本条件。 */
  async put<N extends LedgerTableName>(
    table: N, record: TableRecords[N], expected?: LedgerExpectedVersion,
  ): Promise<TableRecords[N]> {
    const snapshot = structuredClone(validateRecord(table, record));
    return this.transaction(tx => tx.put(table, snapshot, expected));
  }

  /** 在串行写入时点读取旧值，校验期望版本和变换后的完整记录。 */
  update<N extends LedgerTableName>(
    table: N, key: string, change: (current: TableRecords[N]) => TableRecords[N], expected?: LedgerExpectedVersion,
  ): Promise<TableRecords[N]> {
    return this.transaction(tx => tx.update(table, key, change, expected));
  }

  /** 在同步回调中组装一次写入，所有记录校验成功后才持久化。 */
  transaction<Result>(work: (tx: LedgerTransaction) => Result): Promise<Result> {
    return this.serial(async () => {
      this.assertReady();
      const draft = new LedgerDraft(this);
      const result = work(draft);
      if (result !== null && (typeof result === 'object' || typeof result === 'function') && 'then' in result &&
          typeof result.then === 'function') {
        void Promise.resolve(result).catch(() => {});
        throw new LedgerError('ledger/invalid-transaction', '联合写入回调必须同步返回');
      }
      const images = draft.images();
      if (images.length > 0) {
        // 提前遮蔽本次写入。后端拒绝时，磁盘上的写入结果也可能已经改变。
        this.pending = images;
        await this.durable(() => this.saveMetadata({ ...this.metadata, pending: images }));
        await this.commit(images);
      }
      return result;
    });
  }

  /** 按持久日志补齐。重复补齐已提交的记录不会再次通知。 */
  recover(): Promise<void> {
    return this.serial(async () => {
      this.assertOpenForWrites();
      if (this.pending) await this.commit(this.pending);
    });
  }

  /** 先保存操作意图，只有首次拿到 replay=false 的调用方可以开始执行。 */
  async beginIntent(request: IntentRequest): Promise<{ intent: LedgerIntent; replay: boolean }> {
    const intent = intentSchema.parse({ ...request, status: 'pending' });
    return this.serial(async () => {
      this.assertReady();
      const previous = this.metadata.intents.find(item => item.key === intent.key);
      if (previous) {
        if (previous.action !== intent.action || previous.targetId !== intent.targetId) {
          throw new LedgerError('ledger/intent-conflict', `操作键 ${intent.key} 已指向其他操作`);
        }
        return { intent: { ...previous }, replay: true };
      }
      await this.durable(() => this.saveMetadata({ ...this.metadata, intents: [...this.metadata.intents, intent] }));
      return { intent: { ...intent }, replay: false };
    });
  }

  /** 原操作结束后写入终态，重复确认返回同一份结果。 */
  finishIntent(key: string): Promise<LedgerIntent> {
    return this.serial(async () => {
      this.assertReady();
      const prior = this.metadata.intents.find(item => item.key === key);
      if (!prior) throw new LedgerError('ledger/missing-record', `操作意图 ${key} 不存在`);
      if (prior.status === 'completed') return { ...prior };
      const intent: LedgerIntent = { ...prior, status: 'completed' };
      await this.durable(() => this.saveMetadata({
        ...this.metadata, intents: this.metadata.intents.map(item => item.key === key ? intent : item),
      }));
      return { ...intent };
    });
  }

  /** 返回重启后需按外部证据继续核对的未完成意图。 */
  listPendingIntents(): LedgerIntent[] {
    return this.metadata.intents.filter(item => item.status === 'pending').map(item => ({ ...item }));
  }

  /** 排空已接受的写入，再关闭 DSH 存储句柄。 */
  close(): Promise<void> {
    this.closing ??= this.queue.then(async () => {
      this.listeners.clear();
      await this.domain.close();
    });
    return this.closing;
  }

  private serial<Result>(work: () => Promise<Result>): Promise<Result> {
    if (this.closing) return Promise.reject(new LedgerError('ledger/closed', '运行账本正在关闭或已经关闭'));
    const result = this.queue.then(work);
    this.queue = result.then(() => {}, () => {});
    return result;
  }

  private assertOpenForWrites(): void {
    if (this.reopenRequired) {
      throw new LedgerError('ledger/reopen-required', '上一次持久写入结果未知，请关闭并重开账本');
    }
  }

  private assertReady(): void {
    this.assertOpenForWrites();
    if (this.pending) {
      throw new LedgerError('ledger/invalid-transaction', '请先补齐上一次联合写入');
    }
  }

  private async durable(work: () => Promise<void>): Promise<void> {
    try {
      await work();
    } catch (error) {
      this.reopenRequired = true;
      throw error;
    }
  }

  private async saveMetadata(metadata: RunLedger['metadata']): Promise<void> {
    await this.domain.global.set(metadata);
    this.metadata = metadata;
  }

  private async commit(images: readonly WriteImage[]): Promise<void> {
    await this.durable(async () => {
      for (const image of images) {
        if (!matchesKey(image.table, image.key, image.after)) {
          throw new LedgerError('ledger/invalid-record', `${image.table}/${image.key} 的补齐记录未通过校验`);
        }
        await this.domain.table(image.table).put(image.key, image.after);
      }
      await this.saveMetadata({ ...this.metadata, pending: null });
    });
    this.pending = null;
    for (const listener of [...this.listeners]) {
      const changes = images.map(({ table, key }) => ({ table, key }));
      try {
        void Promise.resolve(listener(changes)).catch(error => this.reportListenerError(error));
      } catch (error) {
        this.reportListenerError(error);
      }
    }
  }

  private reportListenerError(error: unknown): void {
    try {
      this.onListenerError?.(error);
    } catch {
      // 通知及其日志发生故障时，已落盘的业务写入仍然成立。
    }
  }

  private readRecord<N extends LedgerTableName>(table: N, key: string, value: unknown): TableRecords[N] {
    const record = validateRecord(table, value);
    if (primaryKey(table, record) !== key) {
      throw new LedgerError('ledger/invalid-record', `${table}/${key} 的记录与主键不符`);
    }
    return structuredClone(record);
  }
}
