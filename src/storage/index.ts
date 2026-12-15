/** 独立于运行账本的可重建压缩块。 */
export { RecallBlocks, recallDomainSpec } from './recall-blocks';
/** 账本域声明及 Host 所需的存储接口。 */
export { ledgerDomainSpec } from './domain-spec';
export type { LedgerDomain, LedgerIntent, LedgerStorage, LedgerTableName } from './domain-spec';

/** 账本和提交后的变更通知。 */
export { RunLedger } from './RunLedger';
export type { LedgerChange } from './RunLedger';

/** 联合写入接口、版本条件、待排队消息及账本错误。 */
export { LedgerError } from './ledger-transactions';
export type { LedgerExpectedVersion, LedgerMessageDraft, LedgerReader, LedgerTransaction } from './ledger-transactions';
