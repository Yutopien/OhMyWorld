import { expect, it } from 'vitest';
import { memberPresets } from '../../src/runtime/member-presets';

it('忽略预设加载故障、完整 persona 和损坏文档，不执行 Cordis 表达式', async () => {
  const entries: Record<string, string> = {
    standard: '- name: "@deepseek-ai/dsh-persona"\n  disabled: !!js process.platform === "win32"',
    minimal: '- group: true\n  config:\n    - name: "@deepseek-ai/dsh-persona"\n      config: {complete: true}',
    bad: '[', empty: '[]', broken: '[]',
  };
  const rows = await memberPresets({
    async list() { return [{ id: 'standard', name: '标准' }, { id: 'minimal' }, { id: 'bad' }, { id: 'removed' },
      { id: 'broken', broken: 'error' }, { id: 'empty' }]; },
    async readDocument(id) {
      if (entries[id] === undefined) throw new Error('已卸载');
      return { content: entries[id] };
    },
  });
  expect(rows).toEqual([{ id: 'standard', name: '标准' }, { id: 'empty', name: 'empty' }]);
});
