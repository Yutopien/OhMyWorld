import { spawnSync } from 'node:child_process';
import { lstatSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { parseDocument } from 'yaml';
import manifest from '../../package.json';
import type { LedgerDomain } from '../../src/storage';

const bundleRoot = fileURLToPath(new URL('../../', import.meta.url));
const requireFromBundle = createRequire(join(bundleRoot, 'package.json'));

interface ClientRegistration {
  id: string;
  factory: (resolveModule: NodeJS.Require) => typeof import('../../ui');
}

/**
 * 删除临时验收目录，但不穿透其中的 junction。
 * Windows 上 rmSync(recursive) 会跟随 junction 删除它指向的真实目录，
 * 而这里的 junction 指向仓库 node_modules，直接递归会掏空真实依赖。
 */
function removeFixture(root: string): void {
  const link = join(root, 'node_modules');
  if (lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink()) unlinkSync(link);
  rmSync(root, { recursive: true, force: true });
}

describe('DSH bundle 构建产物', () => {
  it('通过包声明加载并调用 Host 入口，发布运行账本后可卸载', async () => {
    expect(requireFromBundle.resolve(manifest.name)).toBe(join(bundleRoot, manifest.exports['.']));
    const host = requireFromBundle(manifest.name) as typeof import('../../src');
    const close = vi.fn(async () => {});
    const domain: LedgerDomain = {
      name: 'multiagent_room',
      global: { get: () => ({ pending: null, intents: [] }), set: async () => {} },
      table: () => { throw new Error('空账本启动时无需读取业务表'); },
      close,
    };
    const open = vi.fn(async () => domain);
    const provide = vi.fn();
    let dispose: (() => Promise<void>) | undefined;
    expect(host.inject).toEqual(['storageDomain']);
    await host.apply({ storageDomain: { open }, logger: { warn: vi.fn() }, provide,
      effect: setup => { dispose = setup(); },
    });
    expect(open).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ name: domain.name }));
    expect(provide).toHaveBeenCalledExactlyOnceWith('multiagentRoomLedger', expect.anything());
    await dispose?.();
    expect(close).toHaveBeenCalledOnce();
  });

  it('通过包声明解析 Web 入口，并用包名向 DSH 加载器注册插件', () => {
    expect(manifest.dsh.client).toMatchObject({ platform: 'web', immediately: true });
    const path = requireFromBundle.resolve(`${manifest.name}/client`);
    expect(path).toBe(join(bundleRoot, manifest.exports['./client']));

    const registrations: ClientRegistration[] = [];
    runInNewContext(readFileSync(path, 'utf8'), {
      window: {
        __ModuleLoader__: {
          load: (registration: ClientRegistration) => registrations.push(registration),
        },
      },
    });
    expect(registrations.map(registration => registration.id)).toEqual([manifest.name]);
    const plugin = registrations[0]?.factory(requireFromBundle);
    expect(plugin?.inject).toContain('sidebarRight');
    const track = vi.fn(() => () => {});
    const register = vi.fn((_options: { name: string }) => () => {});
    const dispose: (() => void)[] = [];
    plugin?.apply({
      slots: { inject: (_slot, setup) => setup(), register },
      locale: { register: track, bind: () => key => key },
      uiWorkspace: { openSession: vi.fn() }, sidebarRight: { openTab: vi.fn(), openResource: vi.fn() },
      sidebarRightTabs: { register: track }, effect: setup => { dispose.push(setup()); },
    });
    expect(register.mock.calls.map(([slot]) => slot)).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'sidebar.right.pane.tab' }),
      expect.objectContaining({ name: 'conversation.composer.dock' }),
      expect.objectContaining({ name: 'sidebar.session.row.trailing' }),
    ]));
    dispose.reverse().forEach(detach => detach());
  });

  it('导出中英文展示元数据与图标，且图标为自包含 SVG', () => {
    for (const locale of ['zh', 'en']) {
      const path = requireFromBundle.resolve(`${manifest.name}/locale/${locale}.json`);
      expect(path).toBe(join(bundleRoot, 'locale', `${locale}.json`));
      const meta = JSON.parse(readFileSync(path, 'utf8')) as { meta?: { title?: unknown; description?: unknown } };
      expect(typeof meta.meta?.title).toBe('string');
      expect((meta.meta?.title as string).trim().length).toBeGreaterThan(0);
      expect(typeof meta.meta?.description).toBe('string');
      expect((meta.meta?.description as string).trim().length).toBeGreaterThan(0);
      // 详情页回退到 README，因此不得声明指向不存在文件的 meta.detail。
      expect(meta.meta).not.toHaveProperty('detail');
    }
    expect(manifest.files).toContain('icon.svg');
    const iconPath = requireFromBundle.resolve(`${manifest.name}/icon`);
    expect(iconPath).toBe(join(bundleRoot, 'icon.svg'));
    const icon = readFileSync(iconPath, 'utf8');
    expect(icon).toMatch(/^<svg[\s>]/);
    expect(icon).toContain('viewBox="0 0 36 36"');
    for (const forbidden of ['<script', '<style', 'foreignObject', '<image', 'onload=', 'xlink:href']) {
      expect(icon).not.toContain(forbidden);
    }
    expect(Buffer.byteLength(icon)).toBeLessThan(256 * 1024);
  });

  it('bundle 组装独立房间账本，并挂载原生会话持久化、压缩和技能组件', () => {
    expect(manifest.files).toEqual(expect.arrayContaining(['dist', 'cordis.patch.yml', 'locale', 'templates']));
    const patch = parseDocument(readFileSync(join(bundleRoot, manifest.dsh.bundle.patch), 'utf8'), {
      customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: (value: string) => value }],
    });
    expect(patch.errors).toEqual([]);
    expect(patch.warnings).toEqual([]);

    const rows: unknown = patch.toJS();
    expect(rows).toMatchObject([{
      insert: [
        {
          id: 'multiagent-room-storage',
          name: 'cordis:group',
          group: true,
          isolate: { storage: true, storageDomain: true, 'storage.backend.json': true },
          config: [
            { name: '@deepseek-ai/dsh-storage' },
            { name: '@deepseek-ai/dsh-storage-json', config: { root: "dshHomePath('plugin-data', 'multiagent-room')" } },
            { name: '@deepseek-ai/dsh-storage-domain', config: { backend: 'json' } },
            { id: 'multiagent-room', name: manifest.name },
          ],
        },
        {
          id: 'preset-multiagent-room',
          name: '@deepseek-ai/dsh-agent-preset',
          config: {
            id: 'multiagent-room',
            plugins: [
              { id: 'skill-filesystem', name: '@deepseek-ai/dsh-skill-filesystem' },
              { id: 'tool-skill', name: '@deepseek-ai/dsh-tool-skill' },
              {
                name: 'cordis:group',
                group: true,
                isolate: { sessionPersistence: true },
                config: [
                  {
                    name: '@deepseek-ai/dsh-session-persistence-jsonl',
                    config: { root: "dshHomePath('sessions')" },
                  },
                  { name: '@deepseek-ai/dsh-session-checkpoint-policy' },
                ],
              },
              {
                id: 'room-compaction',
                isolate: { compaction: true },
                config: [
                  { name: '@deepseek-ai/dsh-compaction-basic' },
                  { name: '@deepseek-ai/dsh-command-compact' },
                ],
              },
            ],
          },
        },
      ],
    }]);
  });
});

describe('任务验收命令', () => {
  let fixtureRoot: string | undefined;
  const runner = join(bundleRoot, 'scripts', 'test-task.mjs');

  beforeAll(() => {
    fixtureRoot = mkdtempSync(join(tmpdir(), 'dsh task checks '));
    symlinkSync(join(bundleRoot, 'node_modules'), join(fixtureRoot, 'node_modules'), 'junction');
    const fixtures = {
      'vitest.config.mjs': "export default { test: { include: ['*.test.mjs'] } };",
      'passing.test.mjs': "import { test, expect } from 'vitest'; test('通过样例', () => expect(true).toBe(true));",
      'failing.test.mjs': "import { test, expect } from 'vitest'; test('故意失败样例', () => expect(true).toBe(false));",
      'empty.test.mjs': 'export {};',
      'partial.test.mjs': "import { test } from 'vitest'; test('已执行样例', () => {}); test.todo('未执行样例');",
      'excluded.mjs': 'export {};',
    };
    for (const [name, source] of Object.entries(fixtures)) {
      writeFileSync(join(fixtureRoot, name), source, 'utf8');
    }
  });

  afterAll(() => {
    if (fixtureRoot === undefined) return;
    removeFixture(fixtureRoot);
  });

  function runTask(...paths: string[]) {
    const result = spawnSync(process.execPath, [runner, ...paths], {
      cwd: fixtureRoot,
      encoding: 'utf8',
      timeout: 20_000,
    });
    if (result.error) throw result.error;
    return { status: result.status, output: `${result.stdout}\n${result.stderr}` };
  }

  it('仅运行指定文件，逐条列出测试并在全过后报告数量', () => {
    const result = runTask('passing.test.mjs');
    expect(result.status, result.output).toBe(0);
    expect(result.output).toContain('通过样例');
    expect(result.output).toMatch(/^PASS \(1 个文件，1 条用例\)$/m);
    expect(result.output).not.toContain('故意失败样例');
  });

  it.each([
    ['未传文件', [], '请提供至少一个测试文件路径'],
    ['混入不存在的文件', ['passing.test.mjs', 'missing.test.mjs'], '测试文件不存在'],
    ['混入未被发现的文件', ['passing.test.mjs', 'excluded.mjs'], 'Vitest 未发现指定的测试文件：excluded.mjs'],
    ['混入没有用例的文件', ['passing.test.mjs', 'empty.test.mjs'], 'empty.test.mjs'],
    ['混入断言失败的文件', ['passing.test.mjs', 'failing.test.mjs'], '故意失败样例'],
    ['文件里有用例未执行', ['passing.test.mjs', 'partial.test.mjs'], '测试文件没有全部通过'],
  ] as const)('%s时返回失败且不打印通过标记', (_name, paths, diagnostic) => {
    const result = runTask(...paths);
    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain(diagnostic);
    expect(result.output).not.toMatch(/^PASS\b/m);
  }, 25_000);

  it('验收结束后保留真实依赖，只删除临时目录与 junction', () => {
    const realRoot = mkdtempSync(join(tmpdir(), 'dsh fixture real '));
    const fixture = mkdtempSync(join(tmpdir(), 'dsh fixture link '));
    try {
      writeFileSync(join(realRoot, 'marker.txt'), 'kept', 'utf8');
      symlinkSync(realRoot, join(fixture, 'node_modules'), 'junction');
      writeFileSync(join(fixture, 'fixture.txt'), 'temp', 'utf8');

      removeFixture(fixture);

      // 临时目录被整体删除，junction 指向的真实目录必须原样保留。
      expect(statSync(fixture, { throwIfNoEntry: false })).toBeUndefined();
      expect(readFileSync(join(realRoot, 'marker.txt'), 'utf8')).toBe('kept');
    } finally {
      rmSync(fixture, { recursive: true, force: true });
      rmSync(realRoot, { recursive: true, force: true });
    }
  });

  it('验收命令跑完不影响仓库依赖', () => {
    const marker = join(bundleRoot, 'node_modules', '@deepseek-ai', 'dsh-storage-domain', 'package.json');
    expect(statSync(marker, { throwIfNoEntry: false })?.isFile()).toBe(true);
    expect(runTask('passing.test.mjs').status).toBe(0);
    expect(statSync(marker, { throwIfNoEntry: false })?.isFile()).toBe(true);
  }, 25_000);
});
