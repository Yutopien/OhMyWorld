import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const project = fileURLToPath(new URL('../', import.meta.url));
const manifest = readJson(join(project, 'package.json'));
const targetVersion = manifest.dependencies['@deepseek-ai/dsh-storage-domain'];
const scenarios = [
  'creates a room from the native preset and opens it from native navigation',
  'replays a native turn without tools and restores an L2 version after restart',
  'delivers a roundtable mention and preserves the broadcast text',
  'orders roundtable broadcasts by bid and retains the strategy after reload',
  'runs a supervisor plan and gates the handoff between resident members',
  'runs an A to B pipeline with a verified manifest and artifact files',
  'restarts DSH and continues work from the recovery drawer',
  'keeps mixed native tool interruptions under review after DSH restart and reload',
  'acknowledges a token budget alert',
  'alternates private debate sessions, answers an interruption and records the user verdict',
  'commits and merges an isolated member worktree',
  'runs parallel B and C worktrees and joins only their direct outputs at D',
];

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

function run(label, command, args, options = {}) {
  const { capture, cwd = project, env = process.env, timeout } = options;
  const result = spawnSync(command, args, {
    cwd, env, timeout, encoding: 'utf8', windowsHide: true,
    stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error || result.status !== 0) {
    throw new Error([`${label}失败 (${result.error?.message ?? result.signal ?? result.status})`, result.stderr?.trim()].filter(Boolean).join('\n'));
  }
  return result.stdout ?? '';
}

function pnpm(label, args, options) {
  const cli = process.env.npm_execpath;
  if (!cli || !/^pnpm(?:\.c?m?js)?$/i.test(cli.split(/[/\\]/).at(-1))) {
    throw new Error('请使用 pnpm run test:release，发布验收需要同一个 pnpm 打包和安装。');
  }
  return run(label, process.execPath, [cli, ...args], options);
}

function packRelease(directory) {
  pnpm('打包', ['pack', '--pack-destination', directory]);
  const archives = readdirSync(directory).filter(file => file.endsWith('.tgz'));
  if (archives.length !== 1) throw new Error(`应生成一个发布包，实际生成 ${archives.length} 个。`);
  const archive = join(directory, archives[0]);
  const paths = new Set(run('读取发布包清单', 'tar', ['-tzf', archive], { capture: true }).trim().split(/\r?\n/));
  const required = [
    'package.json', 'dist/host.js', 'dist/client.js', 'cordis.patch.yml', 'locale/zh.json', 'locale/en.json',
    'templates/organizations/supervisor-specialists.yaml', 'templates/pipelines/delivery.yaml',
    ...['architect', 'developer', 'tester', 'reviewer', 'researcher', 'product-manager'].map(name => `templates/roles/${name}.yaml`),
    ...['milestone', 'fully-automatic', 'live-stream'].map(name => `templates/reporting-prompts/${name}.md`),
  ];
  for (const file of required) {
    if (!paths.has(`package/${file}`)) throw new Error(`实际发布包缺少 ${file}`);
  }
  const packed = JSON.parse(run('读取发布包配置', 'tar', ['-xOzf', archive, 'package/package.json'], { capture: true }));
  if (packed.name !== manifest.name || packed.version !== manifest.version ||
    packed.exports?.['.'] !== './dist/host.js' || packed.exports?.['./client'] !== './dist/client.js' ||
    packed.dsh?.bundle?.patch !== './cordis.patch.yml' || packed.dsh?.client?.platform !== 'web') {
    throw new Error('发布包未声明实际 Host、Web Client 或配置补丁入口。');
  }
  return archive;
}

function resolveTarget() {
  const explicitExecutable = process.env.DSH_RELEASE_EXECUTABLE;
  const desktopExecutable = explicitExecutable ?? process.env.DSH_NODE_EXECUTABLE;
  const installDir = process.env.DSH_RELEASE_INSTALL_DIR ?? process.env.DSH_INSTALL_DIR ?? (desktopExecutable &&
    join(dirname(resolve(desktopExecutable)), 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh'));
  if (!installDir) throw new Error(`找不到目标 DSH ${targetVersion}。请通过 DSH_RELEASE_INSTALL_DIR 指向同版 CLI 安装。`);
  const electron = /[/\\]app\.asar[/\\]/i.test(installDir);
  const executable = electron ? desktopExecutable : explicitExecutable ?? process.execPath;
  if (!executable) throw new Error('找不到目标安装的 Electron 可执行文件，请设置 DSH_RELEASE_EXECUTABLE。');
  return { installDir: resolve(installDir), executable: resolve(executable), electron };
}

function unlinkPackageLinks(directory) {
  // Windows junctions must be removed before recursive deletion. pnpm may
  // create junctions both in its base installation and in the test profiles.
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const file = join(directory, entry.name);
    if (entry.isSymbolicLink()) unlinkSync(file);
    else if (entry.isDirectory()) unlinkPackageLinks(file);
  }
}

function assertPlaywrightReport(path) {
  const report = readJson(path);
  const all = report.suites.flatMap(function walk(suite) {
    return [...(suite.specs ?? []), ...(suite.suites ?? []).flatMap(walk)];
  });
  if (report.errors.length || all.length !== scenarios.length || report.stats.expected !== scenarios.length ||
    report.stats.skipped || report.stats.unexpected || report.stats.flaky) {
    throw new Error('真实 DSH 浏览器场景存在遗漏、跳过或未通过项目。');
  }
  for (const name of scenarios) {
    const spec = all.find(item => item.title === name);
    const [test] = spec?.tests ?? [];
    if (!spec?.ok || spec.tests.length !== 1 || test.expectedStatus !== 'passed' || test.results.length !== 1 || test.results[0].status !== 'passed') {
      throw new Error(`真实 DSH 场景未通过 ${name}`);
    }
  }
}

let scratch;
try {
  pnpm('类型检查', ['run', 'typecheck']);
  console.log('PASS typecheck');
  pnpm('构建', ['run', 'build']);
  console.log('PASS build');
  pnpm('Vitest', ['exec', 'vitest', 'run', '--allowOnly=false', '--passWithNoTests=false', '--maxWorkers=2', '--testTimeout=30000']);
  console.log('PASS vitest');
  scratch = mkdtempSync(join(tmpdir(), 'dshr-'));
  const archiveDirectory = join(scratch, 'release');
  mkdirSync(archiveDirectory);
  const archive = packRelease(archiveDirectory);
  console.log('PASS package');

  const target = resolveTarget();
  const releaseHome = join(scratch, 'dsh-home');
  const workspace = join(scratch, 'w');
  for (const directory of [releaseHome, workspace]) mkdirSync(directory);
  const systemEnvironment = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(path|systemroot|windir|comspec|pathext|programfiles(?:\(x86\))?|programw6432|systemdrive|lang|lc_all|tmp|temp|tmpdir)$/i.test(key)));
  const dshEnvironment = {
    ...systemEnvironment,
    DSH_HOME: releaseHome, DSH_AGENTS_HOME: join(scratch, 'agents-home'),
    DSH_INSTALL_DIR: target.installDir, DSH_TELEMETRY_MODE: 'DISABLED',
    ...(target.electron && { ELECTRON_RUN_AS_NODE: '1' }),
  };
  const cli = join(target.installDir, 'lib', 'bin.js');
  const targetManifest = JSON.parse(run('读取目标 DSH', target.executable, ['-e',
    'process.stdout.write(require("node:fs").readFileSync(require("node:path").join(process.env.DSH_INSTALL_DIR, "package.json"), "utf8"))'],
  { capture: true, cwd: workspace, env: dshEnvironment }));
  if (targetManifest.name !== '@deepseek-ai/dsh' || targetManifest.version !== targetVersion) {
    throw new Error(`发布验收要求 DSH ${targetVersion}，实际安装 ${targetManifest.name}@${targetManifest.version}。`);
  }
  run('初始化临时 DSH Web 配置', target.executable, [cli, 'web', '--dump-config'], { capture: true, cwd: workspace, env: dshEnvironment });
  const profile = join(releaseHome, 'profiles', 'web');
  const profilePath = join(profile, 'package.json');
  const configuration = readJson(profilePath);
  configuration.dsh.profile.bundles.push(manifest.name);
  writeFileSync(profilePath, `${JSON.stringify(configuration, null, 2)}\n`);
  for (const scenario of scenarios) {
    const scenarioHome = join(scratch, 'profiles', createHash('sha256').update(scenario).digest('hex').slice(0, 12));
    const scenarioProfile = join(scenarioHome, 'profiles', 'web');
    cpSync(profile, scenarioProfile, { recursive: true });
    pnpm('安装实际发布包', ['add', '--ignore-scripts', '--prefer-offline', archive], { cwd: scenarioProfile, timeout: 120_000 });
  }

  const report = join(scratch, 'playwright.json');
  const resultDir = join(scratch, 'playwright-results');
  run('真实 DSH Playwright 验收', process.execPath, [join(project, 'node_modules', '@playwright', 'test', 'cli.js'), 'test'], {
    env: {
      ...process.env,
      DSH_RELEASE_CONTEXT: JSON.stringify({ executable: target.executable, cli, workspace, env: dshEnvironment, resultDir }),
      PLAYWRIGHT_JSON_OUTPUT_FILE: report,
    },
  });
  assertPlaywrightReport(report);
  console.log(`PASS playwright (DSH ${targetVersion}, ${scenarios.length} 场景)`);
} catch (error) {
  console.error(`发布验收失败 ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
} finally {
  if (scratch) {
    try {
      unlinkPackageLinks(scratch);
      rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
    } catch (error) {
      console.error(`清理临时发布验收配置失败 ${String(error)}`);
      process.exitCode = 1;
    }
  }
}
if (!process.exitCode) console.log('PASS release');
