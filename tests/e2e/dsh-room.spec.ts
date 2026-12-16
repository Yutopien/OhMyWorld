import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, readdir, readFile, realpath, truncate, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, test as base, type Locator, type Page } from '@playwright/test';
import type { RoomCreateSettings, RoomHostRequest, RoomHostResult, RoomSkillOption } from '../../src/contracts';
import type { RoomReadView } from '../../src/contracts/room-views';

const provider = 'room-release';
const model = 'room-release-model';
const modelName = 'DSH Release Test';
const summaryModel = 'room-release-summary';
const summaryModelName = 'DSH Roundtable Summary';
const hostPath = '/api/multiagent-room';
const broadcast = 'E2E_ROUNDTABLE\n请核对原句：甲，乙。';
const mention = 'E2E_MENTION';
const supervisorPrompt = 'E2E_SUPERVISOR';
const recoveryPrompt = 'E2E_RECOVERY';
const budgetPrompt = 'E2E_BUDGET';
const approvalTask = 'E2E 准备交接';
const downstreamTask = 'E2E 接收交接';
const recoveryTask = 'E2E 重启核验';

interface Runtime {
  executable: string;
  cli: string;
  workspace: string;
  env: NodeJS.ProcessEnv;
  resultDir: string;
}

interface ModelMessage {
  role: string;
  content?: string | { text?: string }[] | null;
}

interface ModelRequest {
  model: string;
  messages: ModelMessage[];
  tools?: { function: { name: string } }[];
}

type ToolAnswer = { tool: string; args: object; draft?: string; second?: { tool: string; args: object } };
type ModelAnswer = { text: string; tokens?: number } | ToolAnswer | { hold: true };
type ModelScript = (request: ModelRequest) => ModelAnswer | Promise<ModelAnswer>;
type Mode = RoomCreateSettings['mode'];
type DebateSettings = NonNullable<RoomCreateSettings['debate']>;

function text(message: ModelMessage): string {
  if (typeof message.content === 'string') return message.content;
  return message.content?.map(block => block.text ?? '').join('\n') ?? '';
}

function userInput(message: ModelMessage): string {
  return message.role === 'user' ? text(message).replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim() : '';
}

function input(request: ModelRequest): string {
  const message = request.messages.findLast(item => userInput(item) !== '');
  return message ? userInput(message) : '';
}

function scriptedTool(request: ModelRequest, tool: string, args: object): ToolAnswer {
  expect(request.tools?.map(item => item.function.name), `DSH model request exposes ${tool}`).toContain(tool);
  return { tool, args };
}

const worktreeScenario = 'commits and merges an isolated member worktree';
const dagScenario = 'runs parallel B and C worktrees and joins only their direct outputs at D';

function git(cwd: string, ...args: string[]) {
  // Do not inherit repository selectors, hooks, signing or author configuration from the developer.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^git_/i.test(key)));
  return execFileSync('git', args, { cwd, encoding: 'utf8', timeout: 15_000, windowsHide: true,
    env: { ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
      GIT_TERMINAL_PROMPT: '0' } }).trim();
}

async function initializeWorktreeFixture(runtime: Runtime, workspace: string, title: string) {
  const parent = await realpath(runtime.workspace);
  const scratch = dirname(parent);
  const project = await realpath(process.cwd());
  const fromProject = relative(project, scratch);
  if (dirname(scratch) !== await realpath(tmpdir()) || !/^dshr-[a-zA-Z0-9]{6}$/.test(basename(scratch)) ||
      basename(parent) !== 'w' || (!isAbsolute(fromProject) && !fromProject.startsWith(`..${sep}`))) {
    throw new Error('Worktree test requires the isolated release directory outside the project');
  }
  // Require a fresh scenario directory. Never initialize a repository in a reused workspace or through a link.
  const scenario = createHash('sha256').update(title).digest('hex').slice(0, 12);
  expect(await realpath(runtime.env.DSH_HOME!)).toBe(join(scratch, 'dsh-home'));
  const profile = join(scratch, 'profiles', scenario);
  expect(await realpath(profile)).toBe(profile);
  const directory = join(parent, scenario);
  await mkdir(directory);
  await mkdir(join(directory, 'deepseek-harness'));
  const root = join(directory, 'deepseek-harness', 'default-workspace');
  await mkdir(root);
  expect(await realpath(workspace)).toBe(root);
  git(root, 'init', '--initial-branch=main', '--template=', '.');
  expect(await realpath(git(root, 'rev-parse', '--absolute-git-dir'))).toBe(join(root, '.git'));
  if (title === navigationScenario) return;
  git(root, 'config', '--local', 'user.name', 'DSH Release Test');
  git(root, 'config', '--local', 'user.email', 'dsh-release@example.invalid');
  await writeFile(join(root, 'baseline.txt'), 'isolated baseline\n', { flag: 'wx' });
  git(root, 'add', '--', 'baseline.txt');
  git(root, 'commit', '-m', 'Isolated baseline');
}

const interruptionScenario = 'keeps mixed native tool interruptions under review after DSH restart and reload';
const navigationScenario = 'creates a room from the native preset and opens it from native navigation';

const test = base.extend<{ dsh: DshWeb }>({
  dsh: async ({}, use, info) => {
    const runtime: Runtime = JSON.parse(process.env.DSH_RELEASE_CONTEXT!);
    const web = new DshWeb(runtime, info.title);
    // DSH discovers project skills at the nearest Git root, which may otherwise be above the test directory.
    if (info.title === navigationScenario || info.title === worktreeScenario || info.title === dagScenario) {
      await initializeWorktreeFixture(runtime, web.workspace, info.title);
    }
    try {
      await web.start();
      await use(web);
      expect(web.modelErrors).toEqual([]);
    } finally {
      await web.close();
      await info.attach('dsh-web.log', { body: web.log, contentType: 'text/plain' });
      if (info.status !== 'passed') {
        if (web.log) console.error(web.log);
        for (const error of web.modelErrors) console.error(`Deterministic model fixture: ${error}`);
      }
    }
  },
});

class DshWeb {
  readonly workspace: string;
  private readonly releaseHome: string;
  readonly requests: ModelRequest[] = [];
  readonly modelErrors: string[] = [];
  private readonly logs: string[] = [];
  url = '';

  get log() { return this.logs.join('').replace(/([?&]token=)[^&\s]+/g, '$1[redacted]'); }
  script: ModelScript = () => ({ text: 'DSH release fixture' });
  private port = 0;
  private child: ChildProcess | undefined;
  private readonly modelServer = createServer(async (req, res) => {
    try {
      if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
        res.writeHead(404).end();
        return;
      }
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const request: ModelRequest = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      this.requests.push(request);
      const answer = await this.script(request);
      if ('hold' in answer) return;
      const id = `dsh-release-${this.requests.indexOf(request)}`;
      const chunk = (delta: object, finishReason: string | null, usage?: object) => ({
        id, object: 'chat.completion.chunk', created: 1, model: request.model,
        choices: usage ? [] : [{ index: 0, delta, finish_reason: finishReason }], ...(usage && { usage }),
      });
      const completion = 'tool' in answer ? {
        tool_calls: (answer.second ? [answer, answer.second] : [answer]).map(({ tool, args }, index) => ({
          index, id: index ? `call_${id}_${index}` : `call_${id}`, type: 'function', function: { name: tool, arguments: JSON.stringify(args) },
        })),
      } : { content: answer.text };
      const tokens = 'tokens' in answer ? answer.tokens ?? 20 : 20;
      const frames = [
        ...('draft' in answer ? [chunk({ role: 'assistant', content: answer.draft }, null), chunk(completion, null)] :
          [chunk({ role: 'assistant', ...completion }, null)]),
        chunk({}, 'tool' in answer ? 'tool_calls' : 'stop'),
        chunk({}, null, { prompt_tokens: tokens, completion_tokens: 8, total_tokens: tokens + 8 }),
      ];
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      res.end(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join('') + 'data: [DONE]\n\n');
    } catch (error) {
      this.modelErrors.push(String(error));
      res.writeHead(500).end(JSON.stringify({ error: { message: String(error) } }));
    }
  });

  constructor(private readonly runtime: Runtime, private readonly title: string) {
    const name = createHash('sha256').update(title).digest('hex').slice(0, 12);
    this.workspace = join(runtime.workspace, name, 'deepseek-harness', 'default-workspace');
    const home = runtime.env.DSH_HOME;
    if (!home) throw new Error('Temporary DSH home is missing');
    this.releaseHome = join(dirname(home), 'profiles', name);
  }

  async start() {
    if (!this.modelServer.listening) {
      this.modelServer.listen(0, '127.0.0.1');
      await once(this.modelServer, 'listening');
    }
    const address = this.modelServer.address();
    if (!address || typeof address === 'string') throw new Error('Local test model did not bind loopback');
    const documentsDirectory = join(this.workspace, '../..');
    await mkdir(documentsDirectory, { recursive: true });
    const patch = join(documentsDirectory, 'release-config.yml');
    // JSON is a YAML subset. The overlay configures only stock DSH services.
    await writeFile(patch, JSON.stringify([
      { id: 'workspace-controller', config: { documentsDirectory } },
      ...(this.title === interruptionScenario ? [{ id: 'session-persistence-jsonl', config: {
        root: join(this.releaseHome, 'sessions'), compression: 'none',
      } }] : []),
      { id: 'agent-default-model', config: { provider, model } },
      { id: 'session-title-llm', disabled: true },
      { id: 'llm-deepseek', disabled: true },
      { id: 'llm-deepseek-account', disabled: true },
      { id: 'llm-pi-ai', config: { providers: { [provider]: {
        api: 'openai-completions', apiKeyEnv: 'DSH_RELEASE_MODEL_KEY', displayName: modelName,
        baseURL: `http://127.0.0.1:${address.port}/v1`, models: [{ id: model, name: modelName }, { id: summaryModel, name: summaryModelName }],
      } } } },
    ]));
    const testEnv = { ...this.runtime.env, DSH_HOME: this.releaseHome, DSH_AGENTS_HOME: join(this.releaseHome, 'agents'),
      DSH_RELEASE_MODEL_KEY: 'local-release-test' };
    const bundle = join(this.releaseHome, 'profiles', 'web', 'node_modules', '@local', 'dsh-multiagent-room', 'package.json');
    await readFile(bundle);
    const child = spawn(this.runtime.executable,
      [this.runtime.cli, 'web', '--patch', patch, '--no-open', '--host', '127.0.0.1', '--port', String(this.port)],
      { cwd: documentsDirectory, env: testEnv, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    this.child = child;
    let stdout = '';
    child.stderr.on('data', data => { this.logs.push(String(data)); });
    this.url = await new Promise<string>((resolve, reject) => {
      let ready = false;
      const timer = setTimeout(() => finish(new Error('Timed out waiting for the actual DSH Web Host to start')), 45_000);
      const finish = (value: Error | string) => {
        ready = true;
        clearTimeout(timer);
        child.off('exit', exited);
        if (typeof value === 'string') resolve(value);
        else reject(value);
      };
      const exited = (code: number | null) => finish(new Error(`DSH Web exited during startup (${code})`));
      child.once('error', finish);
      child.once('exit', exited);
      child.stdout.on('data', data => {
        const chunk = String(data);
        this.logs.push(chunk);
        if (ready) return;
        stdout += chunk;
        const match = stdout.match(/^dsh web: (http:\/\/127\.0\.0\.1:\d+\/[^\r\n]*)\r?\n/m);
        if (match?.[1]) finish(match[1]);
      });
    });
    this.port = Number(new URL(this.url).port);
    const failedEntry = this.log.split(/\r?\n/).find(line => /(?:multiagent-room|workspace|session-controller).*: (?:pending|failed to import|Error:)/.test(line));
    if (failedEntry) throw new Error(`DSH Web could not activate the packaged room or native workspace: ${failedEntry}`);
  }

  async stop() {
    const child = this.child;
    this.child = undefined;
    if (!child || !child.pid || child.exitCode !== null || child.signalCode !== null) return;
    const stopped = once(child, 'exit');
    child.kill('SIGKILL');
    try {
      await Promise.race([stopped, delay(10_000, undefined, { ref: false }).then(() => { throw new Error('Isolated DSH process did not exit'); })]);
    } finally {
      // Windows descendants may retain inherited pipes after the Host exits.
      child.stdout?.destroy();
      child.stderr?.destroy();
    }
  }

  async stopAfterFirstToolCall(sessionId: string) {
    expect(this.title).toBe(interruptionScenario);
    await this.stop();
    const scratch = dirname(dirname(this.releaseHome));
    // Windows 的临时目录可能是 8.3 短路径。先展开父目录，再逐层拒绝重定向。
    expect(basename(scratch)).toMatch(/^dshr-[a-zA-Z0-9]{6}$/);
    const canonical = join(await realpath(tmpdir()), basename(scratch));
    expect(await realpath(scratch)).toBe(canonical);
    const root = join(canonical, 'profiles', basename(this.releaseHome), 'sessions');
    expect(await realpath(root)).toBe(root);
    const matches: { path: string; lines: string[] }[] = [];
    for (const file of await readdir(root, { recursive: true })) {
      if (!file.endsWith('.jsonl')) continue;
      const path = join(root, file);
      expect(await realpath(path)).toBe(path);
      const lines = (await readFile(path, 'utf8')).split('\n');
      const header = JSON.parse(lines[0]!);
      if (header.type === 'session' && header.id === sessionId) matches.push({ path, lines });
    }
    expect(matches, `isolated session ${sessionId}`).toHaveLength(1);
    const { path, lines } = matches[0]!;
    const events = lines.map(line => line && JSON.parse(line));
    const message = events.findLastIndex(event => event.type === 'assistant/message');
    const calls = events[message].data.message.content.filter((block: { type: string }) => block.type === 'tool-call');
    expect(calls).toMatchObject([{ name: 'read' }, { name: 'read' }]);
    const first = events.findIndex((event, index) => index > message && event.type === 'tool/call');
    expect(first).toBeGreaterThan(message);
    expect(events[first].data.callId).toBe(calls[0].id);
    // Preserve the native prefix byte-for-byte. DSH supplies both nested tool/result events on resume.
    await truncate(path, Buffer.byteLength(lines.slice(0, first + 1).join('\n') + '\n'));
    return { unknown: calls[0].id as string, notStarted: calls[1].id as string };
  }

  async close() {
    try { await this.stop(); }
    finally {
      this.modelServer.closeAllConnections();
      if (this.modelServer.listening) await new Promise<void>((resolve, reject) => {
        this.modelServer.close(error => error ? reject(error) : resolve());
      });
    }
  }
}

function room(page: Page): Locator { return page.getByTestId('multiagent-room'); }
function openButton(page: Page): Locator { return page.getByTestId('multiagent-room-open').first(); }

async function openCreate(page: Page, web: DshWeb, additional = false) {
  if (additional) {
    await page.getByRole('button', { name: '新建会话', exact: true }).first().click();
  } else {
    await page.goto(web.url);
    const welcome = page.getByRole('dialog', { name: '预览版说明', exact: true });
    await welcome.getByRole('button', { name: '继续', exact: true }).click();
  }
  await expect(page.getByRole('treeitem', { name: '新会话', exact: true })).toBeVisible();
  const preset = page.getByTitle('选择新任务使用的 Agent 预设');
  await expect(preset).toBeEnabled();
  await preset.click();
  await page.getByRole('menuitem', { name: /^多智能体房间/ }).click();
  await expect(openButton(page)).toBeVisible();
  if (additional) {
    const composer = page.getByRole('textbox', { name: /描述你想要构建/ });
    await composer.fill('E2E_LOBBY_SESSION');
    await composer.press('Enter');
    await expect.poll(() => web.requests.some(request => input(request) === 'E2E_LOBBY_SESSION')).toBe(true);
  }
  const form = page.getByTestId('multiagent-room-create');
  if (!await form.isVisible()) await openButton(page).click();
  await expect(form).toBeVisible();
  return form;
}

async function host<Value>(page: Page, request: RoomHostRequest): Promise<Value> {
  const result = await page.evaluate(async ({ path, body }) => {
    const response = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
    try { return await response.json(); }
    catch { throw new Error(`DSH Room Host did not serve JSON (${response.status})`); }
  }, { path: hostPath, body: JSON.stringify(request) }) as RoomHostResult<Value>;
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.value;
}

async function queryRoom(page: Page, roomId: string): Promise<RoomReadView> {
  return host(page, { operation: 'query', roomId, query: { type: 'room' } });
}

async function createRoom(page: Page, web: DshWeb, title: string, mode: Mode, options: {
  budget?: number; autonomous?: boolean; additional?: boolean; gitWorktrees?: boolean; debate?: DebateSettings;
  roundtableStrategy?: string;
} = {}) {
  const form = await openCreate(page, web, options.additional);
  await form.getByLabel('协作模式').selectOption(mode);
  if (options.roundtableStrategy) await form.getByLabel('圆桌策略').selectOption(options.roundtableStrategy);
  if (options.debate) {
    const { topic, pro, con, maxRounds } = options.debate;
    await form.getByTestId('debate-topic').fill(topic);
    await form.getByTestId('debate-pro').fill(pro);
    await form.getByTestId('debate-con').fill(con);
    await form.getByTestId('debate-max-rounds').fill(String(maxRounds));
  }
  if (options.gitWorktrees) await form.locator('input[name=gitWorktrees]').check();
  await form.getByLabel('房间名称').fill(title);
  await form.getByLabel('房间总预算').fill(String(options.budget ?? 1_000_000));
  if (options.autonomous) await form.getByLabel('执行模式').selectOption('autonomous');
  await form.getByLabel('主控模型').selectOption({ label: `${provider} / ${modelName}` });
  if (mode === 'roundtable') await form.getByLabel('摘要模型').selectOption({ label: `${provider} / ${summaryModelName}` });
  const creating = page.waitForResponse(response => response.url().endsWith(hostPath) && response.request().method() === 'POST' &&
    response.request().postDataJSON()?.action?.type === 'create');
  await form.getByRole('button', { name: '创建房间' }).click();
  const response = await creating;
  const outcome: RoomHostResult<unknown> = await response.json();
  if (!outcome.ok) throw new Error(`${outcome.error.code}: ${outcome.error.message}`);
  const creation = response.request().postDataJSON();
  if (options.debate) expect(creation.action.settings.debate).toEqual(options.debate);
  const id: string = creation.roomId;
  await expect(room(page).getByRole('heading', { name: title, exact: true })).toBeVisible();
  expect((await queryRoom(page, id)).configSnapshot.workingDirectory).toBe(await realpath(web.workspace));
  return id;
}

async function sendRoom(page: Page, content: string) {
  await room(page).getByRole('button', { name: '时间线', exact: true }).click();
  await room(page).getByLabel('房间消息', { exact: true }).fill(content);
  await room(page).getByRole('button', { name: '发送', exact: true }).click();
}

async function drawer(page: Page, tab: string) {
  await room(page).getByRole('button', { name: '房间详情', exact: true }).click();
  await room(page).getByRole('tab', { name: new RegExp(`^${tab}(?:\\s|$)`) }).click();
  return room(page).getByRole('tabpanel');
}

async function addMember(page: Page, id: string, name: string, rolePrompt: string, tools?: string, pluginTemplateId?: string) {
  const panel = await drawer(page, '成员');
  await panel.getByRole('button', { name: '新建成员', exact: true }).click();
  await panel.getByLabel('名称', { exact: true }).fill(name);
  await panel.getByLabel('角色提示词', { exact: true }).fill(rolePrompt);
  if (pluginTemplateId) await panel.getByRole('combobox', { name: '插件模板', exact: true }).selectOption(pluginTemplateId);
  if (tools) await panel.getByLabel('允许的工具（每行一项）').fill(tools);
  const creating = page.waitForResponse(response => response.url().endsWith(hostPath) && response.request().method() === 'POST' &&
    response.request().postDataJSON()?.action?.type === 'createMember');
  await panel.getByRole('button', { name: '创建成员', exact: true }).click();
  const outcome: RoomHostResult<unknown> = await (await creating).json();
  if (!outcome.ok) throw new Error(`${outcome.error.code}: ${outcome.error.message}`);
  await expect.poll(async () => (await queryRoom(page, id)).members.find(member => member.name === name)?.status).toBe('active');
  return (await queryRoom(page, id)).members.find(member => member.name === name)!;
}

function taskDraft(title: string, objective: string, assigneeId: string, dependsOn: string[] = []) {
  return { title, objective, assigneeId, execution: 'existing-member', acceptance: ['返回已完成的验收结果'],
    writeScope: [], dependsOn, priority: 'normal' };
}

function completeNode(request: ModelRequest, task: { taskId: string; attempt: number; taskVersion?: number }, summary: string, artifacts: { path: string }[] = []) {
  return scriptedTool(request, 'node_result', { taskId: task.taskId, attempt: task.attempt,
    ...(task.taskVersion === undefined ? {} : { taskVersion: task.taskVersion }), status: 'completed', summary, artifacts, payload: {} });
}

async function reopenRoom(page: Page, title: string) {
  const row = page.getByRole('treeitem').filter({ has: page.getByText(title, { exact: true }) });
  await expect(row).toBeVisible();
  await row.getByText(title, { exact: true }).click();
  if (!(await room(page).getByRole('heading', { name: title, exact: true }).isVisible())) await openButton(page).click();
  await expect(room(page).getByRole('heading', { name: title, exact: true })).toBeVisible();
}

test('replays a native turn without tools and restores an L2 version after restart', async ({ page, dsh }) => {
  const title = '发布验收：提示词实验台';
  const id = await createRoom(page, dsh, title, 'supervisor');
  const member = await addMember(page, id, '实验专员', '原始角色');
  await sendRoom(page, 'E2E_LAB_ROOT_PRIVATE');
  await expect.poll(() => dsh.requests.some(request => input(request) === 'E2E_LAB_ROOT_PRIVATE')).toBe(true);
  const agentId = member.agentId;
  const message = 'E2E_LAB_SOURCE';
  const steps = () => host<{ steps: { text: string }[] }>(page, { operation: 'query', roomId: id, query: { type: 'experimentSteps', agentId } });
  await host(page, { operation: 'action', roomId: id, action: { type: 'chat', agentId, text: message } });
  await expect.poll(async () => (await steps()).steps.map(step => step.text)).toEqual([message]);
  const panel = await drawer(page, '成员');
  await panel.getByRole('button', { name: member.name, exact: true }).click();
  const detail = page.locator('.rm-agent-detail');
  await detail.getByLabel('编辑 L2 角色提示词').fill('更新角色');
  await detail.getByRole('button', { name: '保存角色提示词' }).click();
  await detail.getByRole('button', { name: '提示词实验台' }).click();
  await expect(detail).toContainText('当前版本 v2');
  await expect(detail.getByLabel('输入预览')).toHaveText(message);
  const usage = async () => Object.values((await queryRoom(page, id)).tokenUsage ?? {}).reduce<number>((sum, n) => sum + Number(n), 0);
  await expect.poll(usage).toBeGreaterThanOrEqual(56);
  const before = await usage();
  const calls: ModelRequest[] = [];
  dsh.script = request => {
    calls.push(request);
    return { text: request.messages.map(text).join('').includes('实验乙') ? '乙版结果' : '甲版结果' };
  };
  await detail.getByRole('textbox', { name: '提示词 A', exact: true }).fill('实验甲');
  await detail.getByRole('button', { name: '单步重跑' }).click();
  await expect(detail.getByLabel('输出 A')).toHaveText('甲版结果');
  await detail.getByRole('textbox', { name: '提示词 B', exact: true }).fill('实验乙');
  await detail.getByRole('button', { name: 'A/B 对比' }).click();
  await expect(detail.getByLabel('输出 A')).toHaveText('甲版结果');
  await expect(detail.getByLabel('输出 B')).toHaveText('乙版结果');
  expect(calls).toHaveLength(3);
  for (const request of calls) {
    expect(request.tools ?? []).toEqual([]);
    expect(input(request)).toBe(message);
    expect(request.messages.map(text).join('')).not.toContain('E2E_LAB_ROOT_PRIVATE');
  }
  expect(calls[1]?.messages).toEqual(calls[0]?.messages);
  await expect.poll(usage).toBe(before + 84);
  await dsh.stop();
  await dsh.start();
  await page.goto(dsh.url);
  await reopenRoom(page, title);
  expect(await usage()).toBe(before + 84);
  expect((await steps()).steps.map(step => step.text)).toEqual([message]);
  await (await drawer(page, '成员')).getByRole('button', { name: member.name, exact: true }).click();
  await detail.getByRole('button', { name: '提示词实验台' }).click();
  await detail.getByLabel('历史版本').selectOption('1');
  await detail.getByRole('button', { name: '回滚到此版本' }).click();
  await detail.getByRole('button', { name: '确认回滚' }).click();
  await expect(detail).toContainText('当前版本 v3');
  await expect(detail.getByLabel('编辑 L2 角色提示词')).toHaveValue('原始角色');
  await host(page, { operation: 'action', roomId: id, action: { type: 'chat', agentId, text: 'E2E_LAB_NEXT' } });
  await expect.poll(() => calls.find(request => input(request) === 'E2E_LAB_NEXT')?.messages.map(text).join('')).toContain('原始角色');
});

test(navigationScenario, async ({ page, dsh }) => {
  const title = '发布验收：原生导航';
  const skillName = 'room-release-skill';
  const skillDir = join(dsh.workspace, '.agents', 'skills', skillName);
  await mkdir(skillDir, { recursive: true });
  await writeFile(join(skillDir, 'SKILL.md'), [
    '---', `name: ${skillName}`, 'description: 记录发布验收数据', '---', '', '保留验收记录。',
  ].join('\n'));
  const id = await createRoom(page, dsh, title, 'roundtable');
  const catalog = await host<RoomSkillOption[]>(page, { operation: 'query', roomId: id, query: { type: 'skills' } });
  expect(catalog).toContainEqual(expect.objectContaining({
    name: skillName, description: '记录发布验收数据', modelInvocable: true, installed: true,
  }));
  // DSH publishes a titled, reopenable workspace row after the first native turn.
  await sendRoom(page, 'E2E_NAVIGATION_FIRST_TURN');
  await expect.poll(() => dsh.requests.some(request => input(request) === 'E2E_NAVIGATION_FIRST_TURN')).toBe(true);
  const rootRequest = dsh.requests.find(request => input(request) === 'E2E_NAVIGATION_FIRST_TURN');
  expect(rootRequest?.messages.map(text).join('\n')).not.toContain(skillName);
  const badge = page.getByRole('treeitem').getByTestId('multiagent-room-nav');
  await expect(badge).toHaveText(/自由圆桌.*1.*空闲/);
  await page.reload();
  await reopenRoom(page, title);
  await expect(room(page).getByLabel('房间消息', { exact: true })).toBeVisible();

  const panel = await drawer(page, '成员');
  await panel.getByRole('button', { name: '新建成员', exact: true }).click();
  await panel.getByLabel('名称', { exact: true }).fill('技能验收成员');
  await panel.getByLabel('角色提示词', { exact: true }).fill('整理验收记录。');
  await panel.getByLabel('允许的工具（每行一项）').fill('skill');
  const option = panel.getByRole('checkbox', { name: skillName, exact: true });
  await expect(option).not.toBeChecked();
  await option.check();
  await panel.getByRole('button', { name: '创建成员', exact: true }).click();
  await expect.poll(async () => (await queryRoom(page, id)).members.find(member => member.name === '技能验收成员')?.status).toBe('active');
  const memberId = (await queryRoom(page, id)).members.find(member => member.name === '技能验收成员')!.agentId;
  expect(await host(page, { operation: 'query', roomId: id, query: { type: 'memberSettings', agentId: memberId } }))
    .toMatchObject({ skills: [skillName], tools: { deny: expect.arrayContaining(['bash', 'write']) } });
  const message = 'E2E_CHECK_MEMBER_SKILL';
  await host(page, { operation: 'action', roomId: id, action: { type: 'chat', agentId: memberId, text: message } });
  await expect.poll(() => dsh.requests.find(request => input(request) === message)?.messages.map(text).join('\n'))
    .toContain(skillName);

  const second = await addMember(page, id, '记录成员', '整理讨论记录。');
  const check = 'E2E_SECOND_MEMBER';
  await host(page, { operation: 'action', roomId: id, action: { type: 'chat', agentId: second.agentId, text: check } });
  await expect.poll(() => dsh.requests.some(request => input(request) === check)).toBe(true);
  await page.reload();
  await reopenRoom(page, title);
  const members = await drawer(page, '成员');
  const children = members.locator('.room-drawer-members > ul > li > ul > li');
  await expect(children).toHaveCount(2);
  for (const name of ['技能验收成员', second.name]) {
    const child = children.filter({ has: page.getByRole('button', { name, exact: true }) });
    await expect(child.getByRole('button', { name: '打开会话', exact: true })).toBeVisible();
  }
  const ungrouped = page.locator('[data-row-key="workspace:"]');
  for (const sessionId of [id, second.sessionId, (await queryRoom(page, id)).members.find(member => member.agentId === memberId)!.sessionId]) {
    await expect(page.locator(`[data-row-key="session:${sessionId}"]`)).toBeVisible();
  }
  // 隔离配置只有一个工作区，所有会话均已归组时 DSH 隐藏「未分组」。
  await expect(ungrouped).toHaveCount(0);
  if (process.env.ROOM_NAV_SCREENSHOT) await page.screenshot({ path: process.env.ROOM_NAV_SCREENSHOT });
  await expect(page.locator('[data-row-key^="session:"]')).toHaveCount(3);
  await room(page).getByRole('button', { name: '房间设置', exact: true }).click();
  const participation = room(page).locator('input[name="hostParticipates"]');
  await expect(participation).not.toBeChecked();
  for (const enabled of [true, false]) {
    await participation.setChecked(enabled);
    await room(page).getByRole('button', { name: '保存模式设置', exact: true }).click();
    await expect.poll(async () => (await queryRoom(page, id)).configSnapshot.hostParticipates).toBe(enabled);
  }

  const role = { kind: 'role', templateId: 'editor', name: '迁移角色', role: { role: '编辑', rolePrompt: '保留原始要求' } };
  const upload = room(page).getByLabel('导入模板 JSON');
  const bundle = { format: 'multiagent-room.templates', version: 1, templates: [{ ...role, version: 9 }] };
  const preview = room(page).getByRole('region', { name: '模板导入预览' });
  const read = () => host<{ templateId: string; name: string; version: number }[]>(page,
    { operation: 'query', roomId: id, query: { type: 'templates', kind: 'role' } }).then(rows => rows.find(row => row.templateId === 'editor'));
  await upload.setInputFiles({ name: 'roles.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(bundle)) });
  await expect(preview).toContainText('迁移角色');
  expect(await read()).toBeUndefined();
  await preview.getByRole('button', { name: '确认导入', exact: true }).click();
  await expect.poll(read).toMatchObject({ name: '迁移角色', version: 1 });
  await expect(preview).toHaveCount(0);
  const download = page.waitForEvent('download');
  await room(page).getByRole('button', { name: '导出全部用户模板 JSON' }).click();
  const file = await (await download).path();
  expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ ...bundle, templates: [{ ...role, version: 1 }] });
  await host(page, { operation: 'action', roomId: id, action: { type: 'saveTemplate', input: { ...role, name: '本地修改' }, expectedVersion: 1 } });
  await upload.setInputFiles({ name: 'exported.json', mimeType: 'application/json', buffer: await readFile(file) });
  const conflict = preview.getByLabel('冲突处理 · role · editor');
  await expect(conflict).toHaveValue('');
  await expect(preview.getByRole('button', { name: '确认导入', exact: true })).toBeDisabled();
  await conflict.selectOption('replace');
  await preview.getByRole('button', { name: '确认导入', exact: true }).click();
  await expect.poll(read).toMatchObject({ name: '迁移角色', version: 3 });
});

test('orders roundtable broadcasts by bid and retains the strategy after reload', async ({ page, dsh }) => {
  const title = '发布验收：意愿竞价';
  const id = await createRoom(page, dsh, title, 'roundtable', { roundtableStrategy: 'bidding' });
  const badge = room(page).getByTestId('multiagent-room-nav');
  await expect(badge).toContainText('意愿竞价');
  // Reverse the joining order so classic rotation cannot satisfy the assertion.
  const low = await addMember(page, id, '先加入者', 'E2E_BID_LOW');
  const high = await addMember(page, id, '后加入者', 'E2E_BID_HIGH');
  const original = '请各自回答：先看成本，还是先看风险？\n保留  两个空格。';
  const bids = new Set<string>();
  const deliveries: { name: string; content: string }[] = [];
  dsh.script = request => {
    const system = request.messages.filter(message => message.role === 'system').map(text).join('\n');
    if (system.includes('[roundtable:bidding]')) {
      expect(request.tools ?? []).toEqual([]);
      const candidates = [low, high].filter(member => system.includes(member.name));
      expect(candidates).toHaveLength(1);
      const name = candidates[0]!.name;
      bids.add(name);
      return { text: name === high.name ? '95' : '15' };
    }
    if (request.model === summaryModel) return { text: JSON.stringify({ settled: [], disputes: [], stances: {} }) };
    const content = input(request);
    if (content.startsWith('【广播】')) {
      expect(bids).toEqual(new Set([high.name, low.name]));
      const name = system.includes('E2E_BID_HIGH') ? high.name : system.includes('E2E_BID_LOW') ? low.name : 'unknown';
      deliveries.push({ name, content });
      return { text: `${name}已发言` };
    }
    return { text: '主持人已收到' };
  };
  await sendRoom(page, original);
  await expect.poll(() => deliveries).toEqual([high, low].map(({ name }) => ({ name, content: `【广播】${original}` })));
  expect(bids).toEqual(new Set([high.name, low.name]));
  await expect(badge).toContainText('空闲');
  const row = page.getByRole('treeitem').filter({ has: page.getByText(title, { exact: true }) });
  await expect(row.getByTestId('multiagent-room-nav')).toHaveText('自由圆桌 · 3 人 · 空闲');
  await expect(row.getByText(title, { exact: true })).toBeVisible();
  await page.reload();
  await reopenRoom(page, title);
  await expect(badge).toContainText('意愿竞价');
  expect((await queryRoom(page, id)).configSnapshot.roundtableStrategy).toBe('bidding');
});

test('delivers a roundtable mention and preserves the broadcast text', async ({ page, dsh }) => {
  const id = await createRoom(page, dsh, '发布验收：圆桌', 'roundtable');
  const recipient = await addMember(page, id, '圆桌成员', 'E2E_ROUND_MEMBER');
  await host(page, { operation: 'action', roomId: id, action: { type: 'settings', maxRounds: 3 } });
  const firstTurn = 'E2E_ROUNDTABLE_FIRST_TURN';
  const memberReply = 'E2E_MEMBER_ACK';
  const rootReply = 'E2E_BROADCAST_ACK';
  const memberMarkdown = `${memberReply}\n\n| 项目 | 结果 |\n| --- | --- |\n| 圆桌验收 | **通过** |`;
  const completion = `【圆桌回合完成】${recipient.name}已完成本轮发言。`;
  const settled = '验收定案：原句保留';
  const nextTopic = '@圆桌成员 E2E_CHECK_ROUNDTABLE_PREFIX';
  const allowMention = new AbortController();
  const waitForBroadcastSummary = once(allowMention.signal, 'abort');
  const total = (usage?: RoomReadView['tokenUsage']) => Object.values(usage ?? {}).reduce((sum, value) => sum + value, 0);
  const summaryUsage = async () => {
    const view = await queryRoom(page, id);
    return total(view.tokenUsage) - view.members.reduce((sum, member) => sum + total(member.tokenUsage), 0);
  };
  let mentioned = false;
  dsh.script = async request => {
    const prompt = input(request);
    if (request.model === summaryModel) {
      const decision = prompt.includes(memberReply) ? settled : '先交换意见';
      return { text: JSON.stringify({ settled: [decision], disputes: [], stances: {} }), tokens: 4200 };
    }
    if (prompt.includes(completion)) return { text: '主持人已收到成员完成回报' };
    if (prompt.includes(firstTurn)) return { text: 'E2E_FIRST_TURN_ACK' };
    if (prompt === nextTopic || prompt === `【广播】${nextTopic}`) return { text: 'E2E_PREFIX_ACK' };
    if (prompt === broadcast && !mentioned) {
      mentioned = true;
      await waitForBroadcastSummary;
      return scriptedTool(request, 'room_message', { kind: 'notice', to: recipient.name, content: mention });
    }
    if (prompt.includes(mention) || prompt === `【广播】${broadcast}`) return { text: memberMarkdown };
    return { text: rootReply };
  };
  // Native DSH shows the View tabs after the first conversation turn.
  await sendRoom(page, firstTurn);
  const conversation = page.locator(`[data-conversation-session="${id}"]`);
  const tabs = page.locator('[data-conversation-tabs]');
  const roundtableTab = tabs.getByRole('tab', { name: '多智能体房间', exact: true });
  const chatTab = tabs.getByRole('tab', { name: /^(对话|聊天|Chat)$/ });
  await expect(chatTab).toBeVisible();
  await roundtableTab.click();
  const discussion = conversation.getByTestId('multiagent-roundtable-view');
  await expect(discussion.getByRole('region', { name: '房间时间线' })).toBeVisible();
  await expect(conversation.locator('[data-composer-seat]')).toBeHidden();
  await discussion.getByLabel('房间消息', { exact: true }).fill(broadcast);
  await discussion.getByRole('button', { name: '发送', exact: true }).click();
  await expect.poll(() => dsh.requests.some(request => input(request) === `【广播】${broadcast}`)).toBe(true);
  // 等广播这一轮的摘要落账，再让主持人点名形成下一轮。
  await expect.poll(summaryUsage).toBeGreaterThanOrEqual(4208);
  allowMention.abort();
  await expect.poll(() => dsh.requests.some(request => input(request).includes(mention))).toBe(true);
  const broadcastItem = discussion.getByRole('listitem').filter({ hasText: '请核对原句：甲，乙。' });
  await expect(broadcastItem).toHaveCount(1);
  await expect(broadcastItem.getByText('广播', { exact: true })).toBeVisible();
  const memberItem = discussion.getByRole('listitem').filter({ hasText: memberReply }).first();
  await expect(memberItem.locator('.rm-line-meta strong')).toHaveText(recipient.name);
  const table = memberItem.getByRole('table');
  await expect(table.getByRole('columnheader', { name: '结果' })).toBeVisible();
  await expect(table.getByRole('cell', { name: '通过', exact: true })).toBeVisible();
  await expect.poll(() => dsh.requests.some(request => input(request).includes(completion))).toBe(true);
  const summaryRequests = () => dsh.requests.filter(request => request.model === summaryModel);
  await expect.poll(() => summaryRequests().some(request => input(request).includes(memberReply))).toBe(true);
  const memberSummary = summaryRequests().find(request => input(request).includes(memberReply))!;
  expect(memberSummary.tools ?? []).toEqual([]);
  expect(memberSummary.messages.filter(message => message.role !== 'system')).toHaveLength(1);
  expect(input(memberSummary)).not.toContain(rootReply);
  await expect(discussion.getByLabel('房间消息', { exact: true })).toBeDisabled();
  await discussion.getByRole('button', { name: '继续讨论', exact: true }).click();
  await expect(discussion.getByLabel('房间消息', { exact: true })).toBeEnabled();
  await host(page, { operation: 'action', roomId: id, action: { type: 'settings', maxRounds: 1 } });
  await discussion.getByLabel('房间消息', { exact: true }).fill(nextTopic);
  await discussion.getByRole('button', { name: '发送', exact: true }).click();
  for (const prompt of [nextTopic, `【广播】${nextTopic}`]) {
    await expect.poll(() => dsh.requests.some(request => request.model === model && input(request) === prompt &&
      request.messages.some(message => text(message).includes(settled)))).toBe(true);
  }
  await expect.poll(() => summaryRequests().some(request => input(request).includes('E2E_PREFIX_ACK'))).toBe(true);
  await expect.poll(summaryUsage).toBeGreaterThanOrEqual(2 * 4208);
  await discussion.getByRole('button', { name: '结束讨论', exact: true }).click();
  await expect(discussion.getByLabel('房间消息', { exact: true })).toBeEnabled();
  await expect(page.getByRole('treeitem').filter({ hasText: '发布验收：圆桌' }).getByTestId('multiagent-room-nav')).toHaveText(/空闲/);
  const events = discussion.getByRole('checkbox', { name: '显示房间事件' });
  await expect(discussion.getByText(mention, { exact: true })).toHaveCount(0);
  await events.check();
  await expect(discussion.getByText(mention, { exact: true })).toBeVisible();
  const timeline = (await queryRoom(page, id)).timeline;
  expect(timeline.filter(event => event.text === broadcast)).toHaveLength(1);
  expect(timeline.some(event => event.text === mention && event.target === recipient.agentId)).toBe(true);

  await chatTab.click();
  await expect(discussion).toHaveCount(0);
  await expect(conversation.locator('[data-composer-seat]')).toBeVisible();
  await expect(conversation.getByText(rootReply, { exact: true })).toBeVisible();
  await expect(conversation.getByText(memberReply, { exact: true })).toHaveCount(0);

  await roundtableTab.click();
  await memberItem.getByRole('button', { name: '原生轨迹', exact: true }).click();
  await expect(page.locator(`[data-conversation-session="${recipient.sessionId}"]`)
    .getByText(memberReply, { exact: true }).first()).toBeVisible();
  await dsh.stop();
  await dsh.start();
  await page.setViewportSize({ width: 1024, height: 768 });
  await page.goto(dsh.url);
  await reopenRoom(page, '发布验收：圆桌');
  await roundtableTab.click();
  await expect(discussion.getByText(memberReply, { exact: true }).first()).toBeVisible();
  await expect(discussion.getByLabel('房间消息', { exact: true })).toBeVisible();
});

test('runs a supervisor plan and gates the handoff between resident members', async ({ page, dsh }) => {
  const id = await createRoom(page, dsh, '发布验收：主管专员', 'supervisor');
  await sendRoom(page, 'E2E_SUPERVISOR_SESSION');
  await expect.poll(() => dsh.requests.some(request => input(request) === 'E2E_SUPERVISOR_SESSION')).toBe(true);
  const lobbyId = await createRoom(page, dsh, '发布验收：大厅入口', 'roundtable', { additional: true });
  expect(lobbyId).not.toBe(id);
  await reopenRoom(page, '发布验收：主管专员');
  const first = await addMember(page, id, '准备专员', 'E2E_PREP_MEMBER');
  const second = await addMember(page, id, '接收专员', 'E2E_NEXT_MEMBER');
  let submitted = false;
  let releaseFirst: () => void = () => {};
  const firstApprovalSetup = new Promise<void>(resolve => { releaseFirst = resolve; });
  dsh.script = async request => {
    if (!submitted && input(request) === supervisorPrompt) {
      submitted = true;
      expect(request.tools?.map(tool => tool.function.name)).toContain('room_finish_turn');
      return scriptedTool(request, 'plan_submit', { summary: 'E2E 完整交接计划', tasks: [
        { localId: 'prepare', ...taskDraft(approvalTask, 'E2E_PREPARE_WORK', first.agentId) },
        { localId: 'receive', ...taskDraft(downstreamTask, 'E2E_RECEIVE_WORK', second.agentId, ['prepare']) },
      ] });
    }
    const objective = input(request);
    if (!objective.includes('E2E_PREPARE_WORK') && !objective.includes('E2E_RECEIVE_WORK')) return { text: 'E2E 计划已提交' };
    if (objective.includes('E2E_PREPARE_WORK')) await firstApprovalSetup;
    const tasks = (await queryRoom(page, id)).runs.flatMap(run => run.tasks);
    const task = tasks.find(item => item.objective === objective || objective.includes(item.objective));
    if (!task) throw new Error(`Could not resolve the real dispatched task ${objective}`);
    return completeNode(request, task, `${task.title}已完成`);
  };
  try {
    await sendRoom(page, supervisorPrompt);
    await expect.poll(async () => (await queryRoom(page, id)).pendingApprovalCount).toBe(1);
    await room(page).getByRole('button', { name: '房间大厅' }).click();
    await room(page).getByRole('button', { name: /发布验收：大厅入口.*自由圆桌/ }).click();
    await expect(room(page).getByRole('heading', { name: '发布验收：大厅入口' })).toBeVisible();
    await room(page).getByRole('button', { name: '房间大厅' }).click();
    const hall = room(page).getByRole('region', { name: '跨房间仪表盘' });
    await expect(hall.getByRole('button', { name: '全部阶段 2' })).toBeVisible();
    await hall.getByRole('button', { name: /发布验收：主管专员.*计划审批/ }).click();
    await expect(room(page).getByRole('heading', { name: '发布验收：主管专员' })).toBeVisible();
    await expect(room(page).locator('[data-approval-id]')).toBeFocused();
    const panel = room(page).getByRole('tabpanel');
    const plan = panel.locator('.room-drawer-card').filter({ hasText: 'E2E 完整交接计划' });
    await expect(plan.getByText(approvalTask)).toBeVisible();
    expect((await queryRoom(page, id)).runs.flatMap(run => run.tasks)).toHaveLength(0);
    await plan.getByRole('button', { name: '批准', exact: true }).click();
    const graph = await drawer(page, '节点图');
    const gate = graph.locator('.room-drawer-card').filter({ hasText: first.name }).getByLabel('节点交接审批');
    await gate.click();
    await expect(gate).toBeChecked();
    await expect.poll(async () => (await queryRoom(page, id)).nodes.find(node => node.agentId === first.agentId)?.exitGate).toBe('user');
    releaseFirst();
    await drawer(page, '审批');
    const handoff = panel.locator('.room-drawer-card').filter({ hasText: '节点交接审批' });
    await expect(handoff.getByText(`${approvalTask}已完成`, { exact: false }).first()).toBeVisible();
    expect(dsh.requests.some(request => input(request).includes('E2E_RECEIVE_WORK'))).toBe(false);
    await handoff.getByRole('button', { name: '批准', exact: true }).click();
    await expect.poll(async () => (await queryRoom(page, id)).runs.flatMap(run => run.tasks).map(task => task.status)).toEqual(['completed', 'completed']);
    const board = await drawer(page, '任务板');
    await expect(board.locator('summary').filter({ hasText: `${downstreamTask} · 已完成 · ${second.name}` })).toBeVisible();
  } finally {
    releaseFirst();
  }
});

test('runs an A to B pipeline with a verified manifest and artifact files', async ({ page, dsh }) => {
  const id = await createRoom(page, dsh, '发布验收：顺序流水线', 'pipeline');
  const a = await addMember(page, id, '工序甲', 'E2E_STAGE_A', 'read\nwrite\nnode_result');
  const b = await addMember(page, id, '工序乙', 'E2E_STAGE_B', 'read\nwrite\nnode_result');
  await room(page).getByRole('button', { name: '房间设置', exact: true }).click();
  const settings = room(page).locator('.rm-pipeline-settings');
  const add = settings.getByRole('button', { name: '添加工序', exact: true });
  await add.click();
  await add.click();
  const steps = settings.locator('form').first().locator('details');
  for (const [index, fixture] of [
    { id: 'A', member: a, input: { source: 'parameters', required: ['objective'] } },
    { id: 'B', member: b, input: { source: 'previousManifest' } },
  ].entries()) {
    const step = steps.nth(index);
    await step.locator('summary').click();
    await step.getByLabel('工序编号').fill(fixture.id);
    await step.getByLabel(/^绑定成员/).selectOption(fixture.member.agentId);
    await step.getByLabel('输入契约（JSON）').fill(JSON.stringify(fixture.input));
    await step.getByLabel('输出契约（JSON）').fill(JSON.stringify({ objective: `E2E_PIPE_${fixture.id}` }));
    await step.getByLabel('完成判定').fill('写入实际文件并提交清单');
  }
  await settings.getByRole('button', { name: '保存流水线定义', exact: true }).click();
  await expect.poll(async () => (await queryRoom(page, id)).pipelines[0]?.edges).toEqual([{ from: 'A', to: 'B' }]);
  const completedStages: string[] = [];
  dsh.script = async request => {
    const system = request.messages.filter(message => message.role === 'system').map(text).join('\n');
    const isB = system.includes('E2E_STAGE_B');
    if (!isB && !system.includes('E2E_STAGE_A')) return { text: 'DSH release fixture' };
    const nodeId = isB ? 'B' : 'A';
    const current = await queryRoom(page, id);
    const run = current.runs.find(item => item.pipelineSteps?.some(step => step.nodeId === nodeId));
    const step = run?.pipelineSteps?.find(item => item.nodeId === nodeId);
    if (!run || !step) throw new Error(`Missing real execution for pipeline stage ${nodeId}`);
    const folder = `.multiagent/artifacts/${run.runId}/${step.stepRunId}`;
    const prior = run.pipelineSteps?.find(item => item.nodeId === 'A');
    const previousFile = prior?.artifacts.find(item => item.kind === 'artifact')?.ref;
    const manifest = `${folder}/manifest.json`;
    const artifact = `${folder}/${nodeId}.txt`;
    const toolResults = [];
    for (const message of request.messages.slice(request.messages.findLastIndex(item => userInput(item) !== '') + 1)) {
      if (message.role !== 'tool') continue;
      const result = text(message);
      if (/^Error:/i.test(result)) throw new Error(`Native pipeline tool failed at ${nodeId}: ${result}`);
      toolResults.push(result);
    }
    if (isB) {
      expect(prior?.status).toBe('completed');
      expect(previousFile).toBeTruthy();
      // The delivered assignment must carry the predecessor's archived manifest.
      expect(input(request)).toContain(prior?.outputRef);
      if (toolResults.length === 0) return scriptedTool(request, 'read', { file_path: prior?.outputRef });
      if (toolResults.length === 1) {
        expect(toolResults[0]).toContain(previousFile);
        return scriptedTool(request, 'read', { file_path: previousFile });
      }
      expect(toolResults[1]).toContain('A produced deterministic evidence');
    }
    const writeCount = toolResults.length - (isB ? 2 : 0);
    if (writeCount === 0) return scriptedTool(request, 'write', { file_path: artifact,
      content: isB ? 'B consumed deterministic evidence from A' : 'A produced deterministic evidence' });
    const writeResult = toolResults[isB ? 2 : 0];
    expect(writeResult).toContain(`${nodeId}.txt`);
    if (writeCount === 1) return scriptedTool(request, 'write', { file_path: manifest, content: JSON.stringify({
      runId: run.runId, stepRunId: step.stepRunId, nodeId, attempt: step.attempt, status: 'completed', summary: `${nodeId} completed`,
      artifacts: [{ path: artifact }], createdAt: Date.now(),
    }) });
    completedStages.push(nodeId);
    return completeNode(request, { taskId: step.stepRunId, attempt: step.attempt }, `${nodeId} completed`, [{ path: artifact }]);
  };
  await room(page).getByRole('button', { name: '房间设置', exact: true }).click();
  await room(page).getByLabel('启动参数（JSON）').fill(JSON.stringify({ objective: 'E2E pipeline objective' }));
  await room(page).getByRole('button', { name: '启动流水线', exact: true }).click();
  await expect.poll(async () => (await queryRoom(page, id)).runs.find(run => run.pipelineRun)?.status, { timeout: 40_000 }).toBe('completed');
  expect(completedStages).toEqual(['A', 'B']);
  const pipeline = (await queryRoom(page, id)).runs.find(run => run.pipelineRun)!;
  await room(page).locator('.rm-pipeline-settings summary').filter({ hasText: pipeline.runId }).click();
  for (const step of pipeline.pipelineSteps ?? []) {
    expect(step.outputRef).toMatch(/\/manifest\.json$/);
    const manifest = JSON.parse(await readFile(join(dsh.workspace, step.outputRef!), 'utf8'));
    expect(manifest).toMatchObject({ runId: pipeline.runId, stepRunId: step.stepRunId, nodeId: step.nodeId, attempt: 1, status: 'completed' });
    const artifact = step.artifacts.find(item => item.kind === 'artifact')?.ref;
    expect(artifact).toBeTruthy();
    const content = await readFile(join(dsh.workspace, artifact!));
    expect(content.toString('utf8')).toBe(step.nodeId === 'A' ? 'A produced deterministic evidence' : 'B consumed deterministic evidence from A');
    expect(manifest.artifacts).toEqual([expect.objectContaining({
      path: artifact, size: content.length, sha256: createHash('sha256').update(content).digest('hex'),
    })]);
    await expect(room(page).getByText(step.outputRef!, { exact: false }).first()).toBeVisible();
  }
  expect(pipeline.pipelineSteps).toHaveLength(2);
  const first = pipeline.pipelineSteps?.find(step => step.nodeId === 'A');
  if (!first?.outputRef) throw new Error('Completed pipeline stage A has no archived manifest');
  const library = await drawer(page, '产物库');
  await expect(library.getByRole('article')).toHaveCount(2);
  const stageA = library.getByRole('article').filter({ hasText: 'A.txt' });
  await expect(stageA).toContainText(first.stepRunId);
  await stageA.getByRole('button', { name: '校验完整性' }).click();
  await expect(stageA.getByRole('status')).toHaveText('内容与历史副本校验通过');
  await room(page).getByRole('button', { name: '房间设置', exact: true }).click();
  await room(page).locator('.rm-pipeline-settings summary').filter({ hasText: pipeline.runId }).click();
  await room(page).getByRole('button', { name: first.outputRef, exact: true }).click();
  const preview = page.locator('[data-textpreview-content]');
  await expect(preview).toContainText('A completed');
  await expect(preview).toContainText(first.stepRunId);
});

test('restarts DSH and continues work from the recovery drawer', async ({ page, dsh }) => {
  const title = '发布验收：重启恢复';
  const id = await createRoom(page, dsh, title, 'supervisor', { autonomous: true });
  const presets = await host<{ id: string }[]>(page, { operation: 'query', roomId: id, query: { type: 'presets' } });
  expect(presets.map(row => row.id)).toContain('standard');
  expect(presets.map(row => row.id)).not.toContain('minimal');
  // standard 的时间上下文可能排在任务消息之后。
  const hasWork = (request: ModelRequest) => request.messages.some(item => text(item).includes('E2E_RECOVERY_WORK')) &&
    request.tools?.length === 1 && request.tools[0]?.function.name === 'node_result';
  const templateId = 'recovery-preset';
  await host(page, { operation: 'action', roomId: id, action: { type: 'saveTemplate', input: {
    kind: 'plugin', templateId, name: '精简恢复', presetId: 'standard', skills: [],
    tools: { allow: ['node_result'], allowTemporaryOverride: false },
  } } });
  const member = await addMember(page, id, '恢复专员', 'E2E_RECOVERY_MEMBER', undefined, templateId);
  await host(page, { operation: 'action', roomId: id, action: { type: 'deleteTemplate', kind: 'plugin', templateId, expectedVersion: 1 } });
  const settings = () => host(page, { operation: 'query', roomId: id, query: { type: 'memberSettings', agentId: member.agentId } });
  expect(await settings()).toMatchObject({ presetId: 'standard', pluginTemplateId: templateId });
  let created = false;
  dsh.script = request => {
    if (!created && input(request) === recoveryPrompt) {
      created = true;
      return scriptedTool(request, 'task_create', taskDraft(recoveryTask, 'E2E_RECOVERY_WORK', member.agentId));
    }
    if (hasWork(request)) return { hold: true };
    return { text: '等待恢复测试' };
  };
  await sendRoom(page, recoveryPrompt);
  await expect.poll(() => dsh.requests.some(request => hasWork(request))).toBe(true);
  await expect.poll(async () => (await queryRoom(page, id)).runs.flatMap(run => run.tasks).find(task => task.title === recoveryTask)?.status).toBe('running');
  await dsh.stop();
  dsh.script = async request => {
    if (!hasWork(request)) return { text: '恢复测试' };
    const task = (await queryRoom(page, id)).runs.flatMap(run => run.tasks).find(item => item.title === recoveryTask);
    if (!task) throw new Error('Cannot find recovered task');
    // 重启后原生收件箱可能先认领上轮已投递的任务更新。结束旧回合，让重试指派被认领。
    if (task.attempt !== 2 || task.status !== 'running') return { text: '等待本次指派' };
    expect(request.tools?.map(item => item.function.name)).toEqual(['node_result']);
    return completeNode(request, task, 'E2E 重试已完成');
  };
  await dsh.start();
  await page.goto(dsh.url);
  await reopenRoom(page, title);
  const recovery = await drawer(page, '待恢复');
  await expect(recovery.getByRole('heading', { name: '需逐条核验' })).toBeVisible();
  const card = recovery.locator('.room-drawer-card').filter({ hasText: recoveryTask }).first();
  await card.getByRole('button', { name: new RegExp(recoveryTask) }).click();
  await expect(card.getByRole('heading', { name: '检查点', exact: true })).toBeVisible();
  await expect(card.getByRole('button', { name: '查看原生轨迹', exact: true })).toBeVisible();
  await card.getByRole('button', { name: '重试', exact: true }).click();
  await card.getByRole('checkbox', { name: '已确认原执行停止', exact: true }).check();
  await card.getByRole('button', { name: '确认', exact: true }).click();
  await expect.poll(async () => {
    const task = (await queryRoom(page, id)).runs.flatMap(run => run.tasks).find(row => row.title === recoveryTask);
    return { status: task?.status, attempt: task?.attempt, reason: task?.reviewReason,
      memberRequests: dsh.requests.filter(hasWork).length };
  }, { timeout: 30000 }).toMatchObject({ status: 'completed', attempt: 2 });
  expect(await settings()).toMatchObject({ presetId: 'standard', pluginTemplateId: templateId });
});

test(interruptionScenario, async ({ page, dsh }) => {
  const title = '发布验收：混合工具中断';
  const id = await createRoom(page, dsh, title, 'supervisor', { autonomous: true });
  const member = await addMember(page, id, '中断专员', 'E2E_INTERRUPTED_MEMBER', 'read\nnode_result');
  const files = ['first.txt', 'second.txt'];
  for (const file of files) await writeFile(join(dsh.workspace, file), file, { flag: 'wx' });
  let created = false;
  let held = false;
  dsh.script = request => {
    if (!created && input(request) === recoveryPrompt) {
      created = true;
      return scriptedTool(request, 'task_create', taskDraft(recoveryTask, 'E2E_INTERRUPTED_WORK', member.agentId));
    }
    if (!request.messages.some(item => item.role === 'system' && text(item).includes('E2E_INTERRUPTED_MEMBER')) ||
        !request.messages.some(item => text(item).includes('E2E_INTERRUPTED_WORK'))) return { text: '等待工具核验' };
    const results = request.messages.filter(item => item.role === 'tool');
    if (!results.length) return { ...scriptedTool(request, 'read', { file_path: files[0] }),
      second: scriptedTool(request, 'read', { file_path: files[1] }) };
    expect(results).toHaveLength(2);
    held = true;
    return { hold: true };
  };
  await sendRoom(page, recoveryPrompt);
  await expect.poll(() => held).toBe(true);
  const run = (await queryRoom(page, id)).runs.find(row => row.tasks.some(task => task.title === recoveryTask))!;
  const task = run.tasks.find(row => row.title === recoveryTask)!;
  expect(task).toMatchObject({ status: 'running', attempt: 1 });
  const calls = await dsh.stopAfterFirstToolCall(member.sessionId);
  dsh.script = () => ({ hold: true });
  await dsh.start();
  await page.goto(dsh.url);
  for (const refresh of [false, true]) {
    if (refresh) await page.reload();
    await reopenRoom(page, title);
    const recovery = await drawer(page, '待恢复');
    const review = recovery.locator('section').filter({ has: page.getByRole('heading', { name: '需逐条核验' }) });
    const card = review.locator('.room-drawer-card').filter({ has: page.getByRole('button', { name: new RegExp(recoveryTask) }) });
    await card.getByRole('button', { name: new RegExp(recoveryTask) }).click();
    await expect(card.getByRole('alert')).toContainText('工具结果未知');
    await expect(card.getByRole('heading', { name: '工具中断证据' })).toBeVisible();
    const evidence = (callId: string) => card.getByRole('listitem').filter({ has: page.getByText(callId, { exact: true }) });
    await expect(evidence(calls.unknown)).toContainText('TOOL_OUTCOME_UNKNOWN');
    await expect(evidence(calls.notStarted)).toContainText('工具未开始');
    await expect(evidence(calls.notStarted)).toContainText('TOOL_NOT_STARTED');
    await expect(recovery.getByRole('button', { name: /^(一键继续|继续执行)$/ })).toHaveCount(0);
    await card.getByRole('button', { name: '重试', exact: true }).click();
    await expect(card.getByRole('checkbox', { name: '已核验工具副作用' })).not.toBeChecked();
    await expect(card.getByRole('button', { name: '确认', exact: true })).toBeDisabled();
    const result = await host(page, { operation: 'action', roomId: id, action: { type: 'recover', runId: run.runId,
      action: refresh ? { type: 'continue' } : { type: 'continue', subjectId: task.taskId } } });
    expect(result).toMatchObject({ continued: [], needsReview: [task.taskId] });
    const current = await queryRoom(page, id);
    expect(current.runs.flatMap(row => row.tasks).find(row => row.taskId === task.taskId)).toMatchObject({
      status: 'needs_review', reviewReason: 'tool_outcome_unknown', attempt: 1,
    });
    const group = current.recovery.find(row => row.runId === run.runId)!;
    expect(group.canContinue).toHaveLength(0);
    const item = group.needsReview.find(row => row.execution.subjectId === task.taskId)!;
    expect(item.interrupts).toHaveLength(2);
    expect(item.interrupts).toEqual(expect.arrayContaining([
      expect.objectContaining({ toolCallId: calls.unknown, outcome: 'unknown' }),
      expect.objectContaining({ toolCallId: calls.notStarted, outcome: 'known' }),
    ]));
  }
});

test('acknowledges a token budget alert', async ({ page, dsh }) => {
  const id = await createRoom(page, dsh, '发布验收：预算提醒', 'roundtable', { budget: 10 });
  dsh.script = () => ({ text: 'E2E 已产生实际模型用量', tokens: 120 });
  await sendRoom(page, budgetPrompt);
  const acknowledgement = room(page).getByRole('button', { name: '确认已知晓', exact: true });
  await expect(acknowledgement).toBeVisible();
  const before = await queryRoom(page, id);
  const usedTokens = Object.values(before.tokenUsage ?? {}).reduce((total, value) => total + value, 0);
  expect(usedTokens).toBeGreaterThan(before.budget.limit);
  await expect(room(page).getByRole('region', { name: '房间总预算 预算告警' })).toContainText(`/ ${before.budget.limit} tokens`);
  expect(before.budgetAlertState).toBe('pending_ack');
  await acknowledgement.click();
  await expect(acknowledgement).toHaveCount(0);
  expect((await queryRoom(page, id)).budgetAlertState).toBe('acknowledged');
});

test('alternates private debate sessions, answers an interruption and records the user verdict', async ({ page, dsh }) => {
  const title = '发布验收：对抗辩论';
  const debate = { topic: '图书馆应延长开放时间吗？', pro: '夜读代表', con: '运营代表', maxRounds: 2 };
  const opening = 'E2E_DEBATE_OPEN 请从读者需求出发';
  const interruption = 'E2E_DEBATE_COST 请回应夜班成本';
  const argumentsByTurn = ['延时开放能服务晚归读者', '回应夜班成本：人力预算不足', '可用预约制降低成本', '晚归读者人数尚不足以支持延时开放' + '\n需补充客流数据。'.repeat(100)];
  const turns: string[] = [];
  const gate = new AbortController();
  const interrupted = once(gate.signal, 'abort');
  dsh.script = async request => {
    const prompt = request.messages.map(userInput).findLast(message => /【辩论·(正方|反方)】/.test(message));
    if (!prompt) {
      expect([opening, interruption]).toContain(input(request));
      return { text: '主持人已收到意见。' };
    }
    const side = prompt.includes('【辩论·正方】') ? 'pro' : 'con';
    const turn = turns.length;
    turns.push(side);
    expect(turn).toBeLessThan(argumentsByTurn.length);
    expect(side).toBe(turn % 2 === 0 ? 'pro' : 'con');
    const context = request.messages.map(text).join('\n');
    expect(context).toContain(debate.topic);
    expect(context).not.toContain(`E2E_PRIVATE_${side === 'pro' ? 'con' : 'pro'}`);
    if (turn === 0) {
      expect(prompt).toContain(opening);
      await interrupted;
    } else {
      expect(prompt).toContain(argumentsByTurn[turn - 1]!);
      if (turn === 3) expect(prompt).toContain('【最新论点的攻防路径】#1 → #2 → #3（');
      if (turn === 1 || turn === 2) expect(prompt).toContain(`【广播】${interruption}`);
    }
    // Stream a private assistant draft before the tool call that ends the turn.
    return { draft: `E2E_PRIVATE_${side}_${turn}`,
      ...scriptedTool(request, 'room_message', { kind: 'notice', to: 'broadcast', content: argumentsByTurn[turn],
        ...(turn === 3 && { payload: { rebuttalTo: 1 } }) }) };
  };

  const id = await createRoom(page, dsh, title, 'debate', { debate });
  const view = await queryRoom(page, id);
  expect(view.members).toHaveLength(3);
  expect(new Set(view.members.map(member => member.sessionId)).size).toBe(3);
  expect(view.debate).toMatchObject({ phase: 'ready', arguments: [], inputs: [] });
  for (const side of ['pro', 'con'] as const) {
    expect(view.members.find(member => member.name === debate[side])).toMatchObject({
      agentId: view.debate![side], parentAgentId: view.rootAgentId, lifecycle: 'resident', inRoster: true, status: 'active',
    });
  }
  const panel = room(page).getByTestId('debate-panel');
  const send = async (message: string) => {
    await room(page).getByTestId('debate-message').fill(message);
    await room(page).getByTestId('debate-send').click();
  };
  await expect(panel).toContainText(debate.topic);
  expect(dsh.requests).toHaveLength(0);
  try {
    await send(opening);
    await expect.poll(() => turns.slice()).toEqual(['pro']);
    await send(interruption);
    await expect(panel.getByTestId('debate-input').filter({ hasText: interruption })).toBeVisible();
    const active = (await queryRoom(page, id)).debate!;
    expect(active.activeInputIds).toEqual([active.inputs[0]!.id]);
    expect(active).not.toHaveProperty('active');
    await expect(panel.getByTestId('debate-active-inputs').getByRole('button')).toHaveText(['#1']);
    expect(turns).toEqual(['pro']);
  } finally {
    gate.abort();
  }
  await expect(panel).toHaveAttribute('data-phase', 'waiting');
  const speeches = panel.getByTestId('debate-argument');
  await expect(speeches).toHaveCount(4);
  await expect(speeches).toContainText(argumentsByTurn);
  expect(turns).toEqual(['pro', 'con', 'pro', 'con']);
  expect(await speeches.evaluateAll(items => items.map(item => item.getAttribute('data-side')))).toEqual(turns);
  await expect(panel).not.toContainText('E2E_PRIVATE_');
  await expect(panel.getByTestId('debate-verdict')).toHaveCount(0);
  const publicView = await queryRoom(page, id);
  expect(JSON.stringify(publicView)).not.toContain('E2E_PRIVATE_');
  const waiting = publicView.debate!;
  expect(waiting.phase).toBe('waiting');
  expect(waiting.arguments.map(item => item.text)).toEqual(argumentsByTurn);
  expect(waiting.inputs.map(item => item.text)).toEqual([opening, interruption]);
  const opinion = waiting.inputs[1]!;
  expect(waiting.arguments.map(item => item.respondsTo.includes(opinion.id))).toEqual([false, true, true, false]);
  expect(waiting.arguments.slice(1).map(item => item.parentId)).toEqual([0, 1, 0].map(index => waiting.arguments[index]!.id));

  const recallLastArgument = async () => {
    await room(page).getByRole('button', { name: '房间摘要', exact: true }).click();
    const memory = room(page).getByTestId('room-memory');
    const entry = memory.getByTestId('memory-entry').filter({ hasText: '晚归读者人数尚不足' });
    await expect(entry).toHaveCount(1);
    await expect(memory).not.toContainText('E2E_PRIVATE_');
    await expect(memory.getByTestId('memory-original')).toHaveCount(0);
    const ref = await entry.locator('code').innerText();
    expect(ref).toMatch(/^\[Ref: m[^\]]+\]$/);
    const recalling = page.waitForResponse(response => response.url().endsWith(hostPath) && response.request().method() === 'POST' &&
      response.request().postDataJSON()?.query?.type === 'recall');
    await entry.getByRole('button', { name: /召回原文/ }).click();
    const result = await recalling;
    expect(result.request().postDataJSON()).toMatchObject({ operation: 'query', roomId: id, query: { type: 'recall', ref } });
    expect(await result.json()).toEqual({ ok: true, value: { ref, text: argumentsByTurn[3] } });
    await expect(entry.getByTestId('memory-original')).toHaveText(argumentsByTurn[3]!);
    await expect(memory).not.toContainText('E2E_PRIVATE_');
    await memory.getByRole('button', { name: '关闭摘要' }).click();
    await expect(memory).toHaveCount(0);
    return ref;
  };
  const originalRef = await recallLastArgument();

  await dsh.stop();
  await dsh.start();
  await page.goto(dsh.url);
  await reopenRoom(page, title);
  await expect(panel).toHaveAttribute('data-phase', 'waiting');
  await expect(speeches).toContainText(argumentsByTurn);
  expect((await queryRoom(page, id)).debate).toEqual(waiting);
  expect(waiting).not.toHaveProperty('activeInputIds');
  const publicInputs = publicView.timeline.filter(event => event.sourceTable === 'session');
  expect(publicInputs.map(event => event.text)).toEqual([opening, interruption]);
  expect(publicInputs.every(event => event.broadcast && event.actor === 'user')).toBe(true);
  const tree = panel.getByTestId('debate-tree');
  await tree.locator('summary').click();
  await expect(tree.locator('li > div')).toHaveText(['#1 → #2 → #3', '#1 → #4']);
  await tree.getByRole('button', { name: / #4$/ }).click();
  await expect(speeches.nth(3)).toBeFocused();
  await expect(speeches.nth(3).locator('strong')).toBeInViewport();
  await speeches.nth(1).getByRole('button').filter({ hasText: '#3' }).click();
  await expect(speeches.nth(2)).toBeFocused();
  await speeches.nth(2).getByRole('button', { name: /^(查看论点|View argument) #2$/ }).click();
  await expect(speeches.nth(1)).toBeFocused();
  const replies = panel.getByTestId('debate-input').nth(1).getByRole('button');
  await expect(replies).toHaveText(['#3', '#2']);
  await replies.first().click();
  await expect(speeches.nth(2)).toBeFocused();
  await replies.last().click();
  await expect(speeches.nth(1)).toBeFocused();
  for (const decision of ['pro', 'con', 'draw', 'stop']) await expect(panel.getByTestId(`debate-decision-${decision}`)).toBeEnabled();
  const basis = { note: '客流数据仍然不足。\n需要补充夜班预算。', argumentIds: [waiting.arguments[1]!.id, waiting.arguments[3]!.id],
    inputIds: [opinion.id] };
  const citeOpinion = panel.getByTestId('debate-input').nth(1).getByRole('checkbox');
  const draftInputs = panel.getByTestId('debate-cited-inputs');
  await citeOpinion.check();
  await expect(draftInputs.getByRole('button')).toHaveText(['#2']);
  await citeOpinion.uncheck();
  await expect(draftInputs).toHaveCount(0);
  await citeOpinion.check();
  await speeches.nth(1).getByRole('checkbox').check();
  await tree.getByRole('button', { name: /引用整条路径|Cite entire path/ }).last().click();
  await expect(speeches.nth(0).getByRole('checkbox')).toBeChecked();
  await expect(speeches.nth(2).getByRole('checkbox')).not.toBeChecked();
  await expect(speeches.nth(3).getByRole('checkbox')).toBeChecked();
  await speeches.nth(0).getByRole('checkbox').uncheck();
  await panel.getByTestId('debate-note').fill(basis.note);
  const deciding = page.waitForResponse(response => response.url().endsWith(hostPath) && response.request().method() === 'POST' &&
    response.request().postDataJSON()?.action?.type === 'debateDecision');
  await panel.getByTestId('debate-decision-con').click();
  const response = await deciding;
  expect(response.request().postDataJSON().action).toEqual({ type: 'debateDecision', decision: 'con', version: waiting.version, basis });
  expect(await response.json()).toMatchObject({ ok: true });
  await expect(panel.getByTestId('debate-verdict')).toHaveAttribute('data-verdict', 'con');
  await page.reload();
  await reopenRoom(page, title);
  await expect(panel).toHaveAttribute('data-phase', 'ended');
  await expect(panel.getByTestId('debate-verdict')).toHaveAttribute('data-verdict', 'con');
  const recorded = panel.getByTestId('debate-basis');
  await expect(recorded.locator('p').first()).toHaveText(basis.note);
  await expect(recorded.getByRole('button')).toHaveText(['#2', '#2', '#4']);
  await recorded.getByRole('button').first().click();
  await expect(panel.getByTestId('debate-input').nth(1)).toBeFocused();
  await recorded.getByRole('button').last().click();
  await expect(speeches.nth(3)).toBeFocused();
  expect((await queryRoom(page, id)).debate?.basis).toEqual(basis);
  await expect(panel.getByRole('checkbox')).toHaveCount(0);
  await expect(panel).not.toContainText('E2E_PRIVATE_');
  expect(await recallLastArgument()).toBe(originalRef);
  expect(turns).toHaveLength(4);
  expect(dsh.requests).toHaveLength(6);
});

test(worktreeScenario, async ({ page, dsh }) => {
  const root = await realpath(dsh.workspace);
  const baseline = git(root, 'rev-parse', 'HEAD');
  const id = await createRoom(page, dsh, '发布验收：独立工作树', 'supervisor', { gitWorktrees: true });
  const member = await addMember(page, id, '工作树专员', 'E2E_WORKTREE_MEMBER');
  const panel = await drawer(page, '工作树');
  await panel.locator('select[name=treeMember]').selectOption(member.agentId);
  const refresh = panel.getByRole('button', { name: '刷新工作树', exact: true });
  await refresh.click();
  const path = panel.getByTestId('tree-directory');
  await expect(path).toHaveText(/\.dsh-worktree-/);
  const selected = (await path.innerText()).trim();
  expect(isAbsolute(selected)).toBe(true);
  const tree = await realpath(selected);
  expect(dirname(tree)).toBe(dirname(root));
  expect(basename(tree)).toMatch(/^\.dsh-worktree-/);
  expect(await realpath(git(tree, 'rev-parse', '--show-toplevel'))).toBe(tree);
  expect(await realpath(git(tree, 'rev-parse', '--path-format=absolute', '--git-common-dir'))).toBe(join(root, '.git'));
  expect(git(tree, 'rev-parse', 'HEAD')).toBe(baseline);

  const file = 'member-result.txt';
  const contents = 'E2E isolated member result';
  await writeFile(join(tree, file), contents, { flag: 'wx' });
  await refresh.click();
  const message = 'E2E commit member result';
  await panel.locator('input[name=treeMessage]').fill(message);
  await panel.getByRole('button', { name: '提交成员改动', exact: true }).click();
  await panel.getByRole('button', { name: '确认提交', exact: true }).click();
  await expect(panel.getByText('已提交成员改动', { exact: true })).toBeVisible();
  await expect(panel.getByText(file, { exact: true })).toBeVisible();
  expect(git(tree, 'log', '-1', '--format=%s')).toBe(message);
  const commit = git(tree, 'rev-parse', 'HEAD');
  expect(git(tree, 'show', `HEAD:${file}`)).toBe(contents);
  expect(git(root, 'rev-parse', 'HEAD')).toBe(baseline);
  await expect(readFile(join(root, file))).rejects.toMatchObject({ code: 'ENOENT' });
  await panel.getByRole('button', { name: '合并到主工作区', exact: true }).click();
  await panel.getByRole('button', { name: '确认合并', exact: true }).click();
  await expect(panel.getByText('已合并到主工作区', { exact: true })).toBeVisible();
  expect(git(root, 'rev-parse', 'HEAD')).not.toBe(baseline);
  expect(git(root, 'merge-base', 'HEAD', commit)).toBe(commit);
  expect(await readFile(join(root, file), 'utf8')).toBe(contents);
  expect(git(root, 'show', `HEAD:${file}`)).toBe(contents);
});

test(dagScenario, async ({ page, dsh }) => {
  test.setTimeout(240_000);
  const id = await createRoom(page, dsh, '发布验收：并行工序汇聚', 'pipeline', { gitWorktrees: true });
  const nodes = ['A', 'B', 'C', 'D'];
  const members = new Map<string, string>();
  for (const node of nodes) {
    const member = await addMember(page, id, `工序 ${node}`, `E2E_DAG_MEMBER_${node}`, 'read\nwrite\nnode_result');
    members.set(node, member.agentId);
  }
  const root = await realpath(dsh.workspace);
  const trees = new Map<string, string>();
  for (const [node, agentId] of members) {
    const { directory } = await host<{ directory: string }>(page, { operation: 'query', roomId: id, query: { type: 'inspectTree', agentId } });
    const tree = await realpath(directory);
    expect(dirname(tree)).toBe(dirname(root));
    expect(basename(tree)).toMatch(/^\.dsh-worktree-/);
    expect(await realpath(git(tree, 'rev-parse', '--path-format=absolute', '--git-common-dir'))).toBe(join(root, '.git'));
    trees.set(node, tree);
  }
  expect(new Set(trees.values()).size).toBe(4);

  const openSettings = () => room(page).getByRole('button', { name: '房间设置', exact: true }).click();
  await openSettings();
  const settings = room(page).locator('.rm-pipeline-settings');
  const add = settings.getByRole('button', { name: '添加工序', exact: true });
  for (let n = 0; n < nodes.length; n++) await add.click();
  const steps = settings.locator('form').first().locator('details');
  for (const [index, node] of nodes.entries()) {
    const step = steps.nth(index);
    await step.locator('summary').click();
    await step.getByLabel('工序编号').fill(node);
    await step.getByLabel(/^绑定成员/).selectOption(members.get(node)!);
    await step.getByLabel('输入契约（JSON）').fill(JSON.stringify({ source: node === 'A' ? 'parameters' : 'upstreamManifests' }));
    await step.getByLabel('输出契约（JSON）').fill(JSON.stringify({ objective: `DAG output ${node}` }));
    await step.getByLabel('完成判定').fill('读取所有直接上游文件，写入实际文件并提交清单');
  }
  await steps.nth(2).getByLabel('上游工序 B', { exact: true }).uncheck();
  await steps.nth(2).getByLabel('上游工序 A', { exact: true }).check();
  await steps.nth(3).getByLabel('上游工序 B', { exact: true }).check();
  await settings.getByRole('button', { name: '保存流水线定义', exact: true }).click();
  await expect.poll(async () => (await queryRoom(page, id)).pipelines[0]?.edges).toEqual([
    { from: 'A', to: 'B' }, { from: 'A', to: 'C' }, { from: 'B', to: 'D' }, { from: 'C', to: 'D' },
  ]);

  // Hold both real model requests at entry, then hold C's result until B has committed its output.
  let releaseBranches!: () => void;
  let releaseJoin!: () => void;
  const branches = new Promise<void>(resolve => { releaseBranches = resolve; });
  const joinGate = new Promise<void>(resolve => { releaseJoin = resolve; });
  const started = new Set<string>();
  const completed: string[] = [];
  const evidence = (node: string) => `DAG evidence generated by ${node}`;
  const pipeline = async () => (await queryRoom(page, id)).runs.find(run => run.pipelineRun);
  dsh.script = async request => {
    const system = request.messages.filter(message => message.role === 'system').map(text).join('\n');
    const nodeId = /E2E_DAG_MEMBER_([ABCD])/.exec(system)?.[1];
    if (!nodeId) return { text: 'DSH release fixture' };
    started.add(nodeId);
    if (nodeId === 'B' || nodeId === 'C') await branches;
    const run = await pipeline();
    const step = run?.pipelineSteps?.find(item => item.nodeId === nodeId);
    if (!run || !step) throw new Error(`Missing DAG step ${nodeId}`);
    const outputs = request.messages.slice(request.messages.findLastIndex(item => userInput(item) !== '') + 1)
      .filter(message => message.role === 'tool').map(text);
    for (const result of outputs) expect(result, `DAG tool at ${nodeId}`).not.toMatch(/^Error:/i);
    const upstream = (source: string) => {
      const prior = run.pipelineSteps?.find(item => item.nodeId === source);
      const file = prior?.artifacts.find(item => item.kind === 'artifact')?.ref;
      if (prior?.status !== 'completed' || !prior.outputRef || !file) throw new Error(`${nodeId} started before ${source} completed`);
      return { source, manifest: prior.outputRef, file };
    };
    const direct = nodeId === 'D' ? [upstream('B'), upstream('C')] : nodeId === 'A' ? [] : [upstream('A')];
    if (nodeId === 'D') {
      const assignment = input(request);
      const line = assignment.split('\n').find(part => part.startsWith('{') && part.includes('"upstreamManifests":') && part.includes('"artifacts":'));
      if (!line) throw new Error('D did not receive upstreamManifests');
      const context = JSON.parse(line) as { upstreamManifests: string[]; artifacts: { path: string }[] };
      expect(context.upstreamManifests.toSorted()).toEqual(direct.map(item => item.manifest).sort());
      expect(context.artifacts.map(item => item.path).sort()).toEqual(direct.map(item => item.file).sort());
      const ancestor = upstream('A');
      for (const ref of [ancestor.manifest, ancestor.file]) {
        expect(assignment).not.toContain(ref);
        expect(system).not.toContain(ref);
        await expect(readFile(join(trees.get('D')!, ref))).rejects.toMatchObject({ code: 'ENOENT' });
      }
    }
    for (const [index, prior] of direct.entries()) {
      expect(input(request)).toContain(prior.manifest);
      if (outputs.length === 2 * index) return scriptedTool(request, 'read', { file_path: prior.manifest });
      expect(outputs[2 * index]).toContain(prior.file);
      if (outputs.length === 2 * index + 1) return scriptedTool(request, 'read', { file_path: prior.file });
      expect(outputs[2 * index + 1]).toContain(evidence(prior.source));
    }
    const folder = `.multiagent/artifacts/${run.runId}/${step.stepRunId}`;
    const artifact = `${folder}/${nodeId}.txt`;
    const writes = outputs.slice(2 * direct.length);
    if (!writes.length) return scriptedTool(request, 'write', { file_path: artifact, content: evidence(nodeId) });
    expect(writes[0]).toContain(`${nodeId}.txt`);
    const summary = `DAG ${nodeId} completed`;
    if (writes.length === 1) return scriptedTool(request, 'write', { file_path: `${folder}/manifest.json`, content: JSON.stringify({
      runId: run.runId, stepRunId: step.stepRunId, nodeId, attempt: step.attempt, status: 'completed', summary,
      artifacts: [{ path: artifact }], createdAt: Date.now(),
    }) });
    expect(await readFile(join(trees.get(nodeId)!, artifact), 'utf8')).toBe(evidence(nodeId));
    if (nodeId === 'C') await joinGate;
    completed.push(nodeId);
    return completeNode(request, { taskId: step.stepRunId, attempt: step.attempt }, summary, [{ path: artifact }]);
  };
  await openSettings();
  await room(page).getByLabel('启动参数（JSON）').fill(JSON.stringify({ objective: 'DAG diamond' }));
  await room(page).getByRole('button', { name: '启动流水线', exact: true }).click();
  const statuses = async () => Object.fromEntries((await pipeline())?.pipelineSteps?.map(step => [step.nodeId, step.status]) ?? []);
  try {
    await expect.poll(() => [...started].sort(), { timeout: 60_000 }).toEqual(['A', 'B', 'C']);
    // 模型请求可能先于领取回执写入。保持两个分支阻塞，直到读模型也确认并行运行。
    await expect.poll(statuses, { timeout: 60_000 }).toEqual({ A: 'completed', B: 'running', C: 'running', D: 'pending' });
    releaseBranches();
    await expect.poll(statuses, { timeout: 60_000 }).toEqual({ A: 'completed', B: 'completed', C: 'running', D: 'pending' });
    expect(started.has('D')).toBe(false);
  } finally {
    releaseBranches();
    releaseJoin();
  }
  await expect.poll(async () => (await pipeline())?.status, { timeout: 75_000 }).toBe('completed');
  expect(completed).toEqual(nodes);
  expect(await statuses()).toEqual({ A: 'completed', B: 'completed', C: 'completed', D: 'completed' });
});
