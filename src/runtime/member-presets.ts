import { parseDocument } from 'yaml';

interface PresetSource {
  list(): Promise<readonly { id: string; name?: string; broken?: unknown }[]>;
  readDocument(id: string): Promise<{ content: string }>;
}

/** 从声明中排除整段替换系统提示词的预设。只解析数据，不执行 Cordis 的 !!js 表达式。
 * 实际挂载依然必须经过 setupPrompt 的 L0/L1/L2 组装校验。 */
function compatible(entries: unknown): boolean {
  return Array.isArray(entries) && entries.every(entry => {
    if (!entry || typeof entry !== 'object') return false;
    if (entry.disabled === true) return true;
    if (entry.name === '@deepseek-ai/dsh-persona' && entry.config?.complete) return false;
    return !entry.group || compatible(entry.config);
  });
}

export async function memberPresets(source: PresetSource) {
  const rows = await source.list();
  const choices = await Promise.all(rows.map(async row => {
    if (row.broken !== undefined) return;
    try {
      const { content } = await source.readDocument(row.id);
      const document = parseDocument(content);
      if (!document.errors.length && compatible(document.toJS({ maxAliasCount: 0 }))) {
        return { id: row.id, name: row.name ?? row.id };
      }
    } catch {
      // 列表读取期间预设可能已被卸载，保留其他可用项。
    }
  }));
  return choices.filter(row => row !== undefined);
}
