/** 空闲成员通过 DSH 原生服务压缩，调用方可传入预设内或 Host 上的服务。 */
export async function compactIdleAgent<Agent extends { readonly status: 'idle' | 'running' }, Result>(
  agent: Agent,
  compaction: { compactNow(agent: Agent, signal?: AbortSignal): Promise<Result> },
  signal?: AbortSignal,
): Promise<Result> {
  if (agent.status !== 'idle') throw new Error('成员仍在运行，空闲后才能压缩');
  signal?.throwIfAborted();
  return compaction.compactNow(agent, signal);
}
