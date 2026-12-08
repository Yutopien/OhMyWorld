/** 启动对账、节点失败处置和经用户确认的继续、重试及跳过。 */
export { RecoveryCoordinator, recoveryToolEvidence, sessionRecoveryReaders } from './RecoveryCoordinator';
export type {
  RecoveryAction, RecoveryCoordinatorOptions, RecoveryNotice, RecoveryResult, RecoveryToolEvidence, RetrySafetyEvidence,
} from './RecoveryCoordinator';

/** 核验原生回执，安全恢复或丢弃挂起消息。 */
export { MailboxReconciliation } from './mailbox-reconciliation';
export type {
  MailboxReconciliationNotice, MailboxReconciliationOptions, MailboxReviewReason, MailboxStartupResult,
} from './mailbox-reconciliation';
