import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain';
import type { Domain } from '@deepseek-ai/dsh-storage-domain';
import { z } from 'zod';
import { tableSchemas } from '../types';
import type { TableRecords } from '../types';

/** 运行账本的十五张业务表。 */
export type LedgerTableName = keyof TableRecords;

const tableNames = Object.keys(tableSchemas) as LedgerTableName[];

export function matchesKey(table: LedgerTableName, key: string, record: unknown): boolean {
  const schema = tableSchemas[table];
  return schema.is(record) && Object.getOwnPropertyDescriptor(record, schema.primaryKey)?.value === key;
}

const imageSchema = z.object({
  table: z.enum(tableNames),
  key: z.string(),
  before: z.unknown(),
  after: z.unknown(),
}).refine(({ table, key, before, after }) =>
  (before === null || matchesKey(table, key, before)) && matchesKey(table, key, after),
);

const nonblank = z.string().refine(value => value.trim().length > 0);

export const intentSchema = z.object({
  key: nonblank,
  targetId: nonblank,
  action: z.enum(['creating', 'deleting', 'stopping']),
  status: z.enum(['pending', 'completed']),
});

const metadataSchema = z.object({
  pending: z.array(imageSchema).nonempty().nullable(),
  intents: z.array(intentSchema),
});

type LedgerMetadata = z.infer<typeof metadataSchema>;

/** 可在重启后查回的创建、删除或停止意图。 */
export type LedgerIntent = z.infer<typeof intentSchema>;

/** DSH 账本域。全局槽保存写入日志和操作意图，业务记录沿用十五表的校验规则。 */
export const ledgerDomainSpec = defineDomain({
  name: 'multiagent_room',
  version: 1,
  // 整域的版本不匹配时必须拒绝打开；逐条布局会把不兼容记录视为缺失。
  layout: 'single',
  tables: Object.fromEntries(tableNames.map(name => [name, domainTable(z.custom<unknown>(tableSchemas[name].is))])),
  global: { schema: metadataSchema, initial: { pending: null, intents: [] } satisfies LedgerMetadata },
});

export type LedgerDomain = Domain<typeof ledgerDomainSpec>;

/** 运行账本所需的 DSH 存储入口，可用同一契约注入测试存储。 */
export interface LedgerStorage {
  open(spec: typeof ledgerDomainSpec): Promise<LedgerDomain>;
}
