import { RunLedger } from './storage';
import type { LedgerStorage } from './storage';

interface HostContext {
  storageDomain: LedgerStorage;
  logger: { warn(message: string): void };
  effect(setup: () => () => Promise<void>): unknown;
  provide(name: 'multiagentRoomLedger', ledger: RunLedger): unknown;
}

/** 等待 DSH 存储域服务可用后再装配房间账本。 */
export const inject = ['storageDomain'];

/** 在 Host 启动时补齐账本，再发布服务，并在卸载时关闭存储。 */
export async function apply(ctx: HostContext): Promise<void> {
  const opening = RunLedger.open(ctx.storageDomain, error => ctx.logger.warn(`运行账本通知失败 ${String(error)}`));
  let disposed = false;
  ctx.effect(() => async () => {
    disposed = true;
    const ledger = await opening.catch(() => undefined);
    await ledger?.close();
  });
  const ledger = await opening;
  if (disposed) return;
  try {
    await ledger.recover();
    if (!disposed) ctx.provide('multiagentRoomLedger', ledger);
  } catch (error) {
    await ledger.close();
    throw error;
  }
}
