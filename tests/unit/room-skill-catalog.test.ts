import { describe, expect, it, vi } from 'vitest';
import { RoomSkillCatalog } from '../../src/runtime';
import type { NativeSkillCatalogSource } from '../../src/runtime';

const skill = { name: 'office', description: '处理办公文件', whenToUse: '遇到文档时', invocation: { modelInvocable: true } };

function fixture() {
  const release = vi.fn(async () => {});
  const scopeKey = Symbol('room preset');
  const acquireScope = vi.fn(async () => ({ key: scopeKey, [Symbol.asyncDispose]: release }));
  const snapshot = vi.fn<NativeSkillCatalogSource['snapshot']>(async () => ({ skills: [skill], complete: true }));
  return { catalog: new RoomSkillCatalog({ acquireScope, snapshot }), acquireScope, snapshot, release, scopeKey };
}

describe('房间技能目录', () => {
  it('并发查询共用同一根会话的预设目录，不同会话和工作目录各自读取', async () => {
    const { catalog, acquireScope, snapshot, release, scopeKey } = fixture();
    const first = catalog.list('root-a', 'project-a');
    expect(catalog.list('root-a', 'project-a')).toBe(first);
    await expect(first).resolves.toEqual([skill]);
    await expect(catalog.list('root-a', 'project-a')).resolves.toEqual([skill]);
    expect(snapshot).toHaveBeenCalledExactlyOnceWith({ cwd: 'project-a', scope: scopeKey });
    await catalog.list('root-b', 'project-a');
    await catalog.list('root-a', 'project-b');
    expect(snapshot.mock.calls.map(([input]) => input.cwd)).toEqual(['project-a', 'project-a', 'project-b']);
    expect(acquireScope).toHaveBeenCalledTimes(3);
    expect(release).toHaveBeenCalledTimes(3);
  });

  it('技能变更后重新读取，变更前尚未结束的查询不会覆盖新结果', async () => {
    const { catalog, snapshot } = fixture();
    type Snapshot = Awaited<ReturnType<NativeSkillCatalogSource['snapshot']>>;
    let resolvePrevious!: (value: Snapshot) => void;
    snapshot.mockReturnValueOnce(new Promise<Snapshot>(resolve => { resolvePrevious = resolve; }));
    const previous = catalog.list('room', 'project');
    await vi.waitFor(() => expect(snapshot).toHaveBeenCalledTimes(1));
    const newSkill = { ...skill, name: 'office-docx' };
    snapshot.mockResolvedValue({ skills: [newSkill], complete: true });
    catalog.invalidate();
    await expect(catalog.list('room', 'project')).resolves.toEqual([newSkill]);
    const rejected = expect(previous).rejects.toMatchObject({ code: 'room/skill-catalog-incomplete' });
    resolvePrevious({ skills: [skill], complete: false });
    await rejected;
    await expect(catalog.list('room', 'project')).resolves.toEqual([newSkill]);
    expect(snapshot).toHaveBeenCalledTimes(2);
  });

  it('原生目录读取失败或结果不完整时允许下次重试，并释放预设作用域', async () => {
    const { catalog, snapshot, release } = fixture();
    snapshot.mockRejectedValueOnce(new Error('技能提供方不可用'));
    snapshot.mockResolvedValueOnce({ skills: [], complete: false });
    await expect(catalog.list('root', 'project')).rejects.toThrow('技能提供方不可用');
    await expect(catalog.list('root', 'project')).rejects.toMatchObject({ code: 'room/skill-catalog-incomplete' });
    await expect(catalog.list('root', 'project')).resolves.toEqual([skill]);
    expect(release).toHaveBeenCalledTimes(3);
  });
});
