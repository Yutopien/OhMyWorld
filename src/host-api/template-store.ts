import { isDeepStrictEqual } from 'node:util';
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain';
import type { Domain } from '@deepseek-ai/dsh-storage-domain';
import { z } from 'zod';
import { isWorkspaceTemplate, TemplateCatalogError } from '../domain';
import type { WorkspaceTemplate, WorkspaceTemplateStore } from '../domain';

const workspace = z.string().min(1);
const template = z.custom<WorkspaceTemplate>(isWorkspaceTemplate);
export const templateStorageSpec = defineDomain({
  name: 'multiagent_room_templates', version: 1, layout: 'single',
  tables: { templates: domainTable(z.union([
    z.strictObject({ workspace, template }),
    z.strictObject({ workspace, templates: z.array(template) }),
  ])) },
});

const key = (scope: string, kind: string, id: string) => Buffer.from(JSON.stringify([scope, kind, id])).toString('base64url');
const snapshotKey = (scope: string) => Buffer.from(JSON.stringify([scope])).toString('base64url');
const conflict = () => new TemplateCatalogError('template/version-conflict', '模板版本已变化，请重新预览');
const invalid = () => new TemplateCatalogError('template/invalid', '模板记录字段无效');

/** 首次批量写入以单条工作区记录提交。即使清理旧行前中断，读取也只采用已提交的工作区记录。 */
export function templateStore(domain: Domain<typeof templateStorageSpec>, warn: (message: string) => void) {
  const table = domain.table('templates');
  let writes = Promise.resolve();
  const update = (work: () => Promise<void>) => {
    const pending = writes.then(work);
    writes = pending.catch(() => undefined);
    return pending;
  };
  function read(scope: string) {
    const snapshot = table.get(snapshotKey(scope));
    if (snapshot && (!('templates' in snapshot) || snapshot.workspace !== scope)) throw invalid();
    const rows = snapshot?.templates ?? [...table.entries()].flatMap(([, row]) =>
      row.workspace === scope && 'template' in row ? [row.template] : []);
    const records = new Map(rows.map(row => [key(scope, row.kind, row.templateId), row]));
    if (records.size !== rows.length) throw invalid();
    return { records, migrated: !!snapshot };
  }
  const save = async (scope: string, records: Map<string, WorkspaceTemplate>) => {
    const rows = [...records.values()];
    if (!scope.trim() || !rows.every(isWorkspaceTemplate)) throw invalid();
    await table.put(snapshotKey(scope), { workspace: scope, templates: structuredClone(rows) });
  };
  const store: WorkspaceTemplateStore = {
    list: scope => structuredClone([...read(scope).records.values()]),
    put: (scope, row, expected) => update(async () => {
      if (!isWorkspaceTemplate(row)) throw invalid();
      const { records, migrated } = read(scope);
      const id = key(scope, row.kind, row.templateId);
      if ((records.get(id)?.version ?? 'missing') !== expected || row.version !== (expected === 'missing' ? 1 : expected + 1)) throw conflict();
      if (!migrated) return table.put(id, { workspace: scope, template: structuredClone(row) });
      records.set(id, row);
      await save(scope, records);
    }),
    remove: (scope, kind, templateId, expected) => update(async () => {
      const { records, migrated } = read(scope);
      const id = key(scope, kind, templateId);
      if (records.get(id)?.version !== expected) throw conflict();
      if (!migrated) { await table.delete(id); return; }
      records.delete(id);
      await save(scope, records);
    }),
    putBatch: (scope, expected, changes) => update(async () => {
      const { records } = read(scope);
      const before = new Map(expected.map(row => [key(scope, row.kind, row.templateId), row]));
      if (!isDeepStrictEqual(records, before)) throw conflict();
      if (!changes.length) return;
      for (const row of changes) {
        if (!isWorkspaceTemplate(row)) throw invalid();
        const id = key(scope, row.kind, row.templateId);
        if ((records.get(id)?.version ?? 0) + 1 !== row.version) throw conflict();
        records.set(id, row);
      }
      const old = [...table.entries()].flatMap(([id, row]) => row.workspace === scope && 'template' in row ? [id] : []);
      await save(scope, records);
      if (old.length) await table.deleteMany(old).catch(() => warn('模板导入已提交，旧记录清理失败，下次导入重试'));
    }),
  };
  return { store, async close() { await writes; await domain.close(); } };
}
