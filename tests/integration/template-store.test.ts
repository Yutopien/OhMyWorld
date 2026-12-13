import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain';
import { JsonStorageBackend } from '@deepseek-ai/dsh-storage-json';
import { expect, it, vi } from 'vitest';
import { templateStorageSpec, templateStore } from '../../src/host-api/template-store';
import { TemplateCatalog } from '../../src/domain';
import { validatePipeline } from '../../src/topology';

const user = { kind: 'user', id: 'owner' } as const;
const role = { kind: 'role', templateId: 'editor', name: '编辑', role: { role: '编辑', rolePrompt: '核对正文' } } as const;
const org = { kind: 'organization', templateId: 'team', name: '编辑部', members: [{ localId: 'lead', name: '主编', roleTemplateId: 'editor' }] };

async function fixture() {
  const folder = await mkdtemp(join(tmpdir(), 'template-transfer-'));
  const backend = new JsonStorageBackend(folder);
  const context = { emit: vi.fn(), logger: { warn: vi.fn() }, storage: { backend: { get: () => backend } } };
  const facility = new DomainFacility(context as unknown as ConstructorParameters<typeof DomainFacility>[0], { backend: 'json' });
  async function open() {
    const domain = await facility.open(templateStorageSpec);
    const { store, close } = templateStore(domain, context.logger.warn);
    return { catalog: new TemplateCatalog({ store, validatePipeline }), close, store, table: domain.table('templates') };
  }
  let current = await open();
  return { get current() { return current; }, warn: context.logger.warn,
    async reopen() { await current.close(); current = await open(); },
    async [Symbol.asyncDispose]() { await current.close(); await backend.close(); await rm(folder, { recursive: true, force: true }); } };
}

it('真实 JSON 域跨工作区导入并重开，清理旧行失败不复活已删模板', async () => {
  await using f = await fixture();
  const { catalog, table } = f.current;
  await catalog.save('A', user, role);
  await catalog.save('A', user, org);
  await catalog.save('B', user, { ...role, name: '旧版' });
  const bundle = await catalog.exportTemplates('A', { kind: 'organization', templateId: 'team' });
  const { fingerprint } = await catalog.previewTemplateImport('B', bundle);
  vi.spyOn(table, 'deleteMany').mockRejectedValueOnce(new Error('cleanup failed'));
  expect(await catalog.importTemplates('B', user, bundle, fingerprint, true, [{ kind: 'role', templateId: 'editor' }]))
    .toEqual({ written: 2, skipped: 0 });
  expect(f.warn).toHaveBeenCalled();
  await f.reopen();
  expect(await f.current.catalog.get('B', 'role', 'editor')).toMatchObject({ name: '编辑', version: 2 });
  await f.current.catalog.save('B', user, { ...role, name: '新版' }, 2);
  await f.current.catalog.remove('B', user, 'organization', 'team', 1);
  await f.current.catalog.remove('B', user, 'role', 'editor', 3);
  await f.reopen();
  expect(await f.current.store.list('B')).toEqual([]);
  expect(await f.current.catalog.exportTemplates('A')).toEqual(bundle);
});

it('持久化失败整包不写入，两个并发确认只有一次成功', async () => {
  await using f = await fixture();
  const { catalog, table, store } = f.current;
  await catalog.save('A', user, role);
  await catalog.save('A', user, org);
  const bundle = await catalog.exportTemplates('A');
  const { fingerprint } = await catalog.previewTemplateImport('B', bundle);
  const apply = () => catalog.importTemplates('B', user, bundle, fingerprint, true, []);
  vi.spyOn(table, 'put').mockRejectedValueOnce(new Error('storage failed'));
  await expect(apply()).rejects.toThrow('storage failed');
  expect(await store.list('B')).toEqual([]);
  const results = await Promise.allSettled([apply(), apply()]);
  expect(results.filter(row => row.status === 'fulfilled')).toHaveLength(1);
  expect(results).toContainEqual(expect.objectContaining({ status: 'rejected', reason: expect.objectContaining({ code: 'template/version-conflict' }) }));
  expect(await store.list('B')).toHaveLength(2);
});
