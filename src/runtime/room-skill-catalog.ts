/** DSH 原生技能目录返回的描述和调用策略。 */
export interface NativeSkillSummary {
  readonly name: string;
  readonly description: string;
  readonly whenToUse?: string;
  readonly invocation: { readonly modelInvocable: boolean };
}

/** 只读 DSH 技能注册表及房间预设作用域。 */
export interface NativeSkillCatalogSource {
  acquireScope(): Promise<{ readonly key: unknown } & AsyncDisposable>;
  snapshot(options: { cwd: string; scope: unknown }): Promise<{
    readonly skills: readonly NativeSkillSummary[];
    readonly complete: boolean;
  }>;
}

/** 按根会话缓存房间预设的技能目录，独立于任一成员的技能白名单。 */
export class RoomSkillCatalog {
  private readonly cache = new Map<string, { cwd: string; read: Promise<readonly NativeSkillSummary[]> }>();

  constructor(private readonly source: NativeSkillCatalogSource) {}

  list(sessionId: string, cwd: string): Promise<readonly NativeSkillSummary[]> {
    const cached = this.cache.get(sessionId);
    if (cached?.cwd === cwd) return cached.read;
    this.cache.delete(sessionId);
    if (this.cache.size >= 128) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
    const read = this.read(cwd).catch(error => {
      if (this.cache.get(sessionId)?.read === read) this.cache.delete(sessionId);
      throw error;
    });
    this.cache.set(sessionId, { cwd, read });
    return read;
  }

  invalidate(): void { this.cache.clear(); }

  private async read(cwd: string) {
    await using scope = await this.source.acquireScope();
    const { skills, complete } = await this.source.snapshot({ cwd, scope: scope.key });
    if (!complete) {
      throw Object.assign(new Error('DSH 技能目录暂未读取完整，请重试'), { code: 'room/skill-catalog-incomplete' });
    }
    return skills;
  }
}
