/** 同一成员的并发恢复共用一次执行。成功或失败后释放占位。 */
export class AgentSingleflight<T> {
  private readonly active = new Map<string, Promise<T>>();

  get(agentId: string): Promise<T> | undefined {
    return this.active.get(agentId);
  }

  run(agentId: string, operation: () => Promise<T>): Promise<T> {
    const existing = this.active.get(agentId);
    if (existing !== undefined) return existing;
    const flight = Promise.resolve().then(operation).finally(() => this.active.delete(agentId));
    this.active.set(agentId, flight);
    return flight;
  }
}
