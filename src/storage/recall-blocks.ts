import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { gzip, gunzip } from 'node:zlib';
import { defineDomain, domainTable, type Domain } from '@deepseek-ai/dsh-storage-domain';
import { z } from 'zod';

const compress = promisify(gzip);
const decompress = promisify(gunzip);
const limit = 8 * 1024 * 1024;
const block = z.strictObject({ digest: z.string().regex(/^[a-f0-9]{64}$/), data: z.string().min(1).max(limit * 2) });

/** 每条授权来源独立压缩，缓存可丢弃，原始记录仍由原生会话或账本管理。 */
export const recallDomainSpec = defineDomain({ name: 'multiagent_room_recall', version: 1, layout: 'per-record',
  tables: { blocks: domainTable(block) } });
type Store = Domain<typeof recallDomainSpec>;

/** 内容寻址使相同输入幂等。先完成持久写入再提供可点击的锚点。 */
export class RecallBlocks {
  private readonly writes = new Map<string, Promise<void>>();
  private domain?: Promise<Store>;
  constructor(private readonly open: () => Promise<Store>) {}

  private store() {
    return this.domain ??= this.open().catch(error => { delete this.domain; throw error; });
  }

  digest(roomId: string, id: string, text: string) {
    return createHash('sha256').update(JSON.stringify([roomId, id, text])).digest('hex');
  }

  ref(digest: string) { return `[Ref: m${digest.slice(0, 24)}]`; }

  async save(roomId: string, id: string, text: string) {
    const digest = this.digest(roomId, id, text);
    const pending = this.writes.get(digest);
    if (pending) return pending;
    const write = this.persist(digest, text);
    this.writes.set(digest, write);
    try { await write; } finally { this.writes.delete(digest); }
  }

  private async persist(digest: string, text: string) {
    const table = (await this.store()).table('blocks');
    if (table.get(digest)?.digest === digest) return;
    const bytes = Buffer.from(JSON.stringify(text));
    if (bytes.length > limit) throw new RangeError('单条内容超过冷存储上限');
    const data = (await compress(bytes)).toString('base64');
    await table.put(digest, block.parse({ digest, data }));
  }

  /** 只解压命中的一条，校验上限和原始来源摘要，损坏的缓存允许下次重建。 */
  async read(roomId: string, id: string, digest: string): Promise<string | undefined> {
    const table = (await this.store()).table('blocks');
    const row = table.get(digest);
    if (!row) return undefined;
    try {
      const value: unknown = JSON.parse((await decompress(Buffer.from(row.data, 'base64'), { maxOutputLength: limit })).toString());
      if (row.digest === digest && typeof value === 'string' && this.digest(roomId, id, value) === digest) return value;
    } catch { /* 损坏或超限时不向调用方暴露内容。 */ }
    await table.delete(digest);
    return undefined;
  }

  async close() {
    await Promise.allSettled(this.writes.values());
    await (await this.domain)?.close();
  }
}
