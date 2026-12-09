import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, test as base, type Locator, type Page } from '@playwright/test';
import type { RoomHostRequest, RoomHostResult } from '../../src/contracts/room-actions';
import type { RoomReadView } from '../../src/contracts/room-views';

const provider = 'room-release';
const model = 'room-release-model';
const modelName = 'DSH Release Test';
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
  messages: ModelMessage[];
  tools?: { function: { name: string } }[];
}

type ModelAnswer = { text: string; tokens?: number } | { tool: string; args: object } | { hold: true };
type ModelScript = (request: ModelRequest) => ModelAnswer | Promise<ModelAnswer>;
type Mode = 'roundtable' | 'supervisor' | 'pipeline';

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

function scriptedTool(request: ModelRequest, tool: string, args: object): ModelAnswer {
  expect(request.tools?.map(item => item.function.name), `DSH model request exposes ${tool}`).toContain(tool);
  return { tool, args };
}

const test = base.extend<{ dsh: DshWeb }>({
  dsh: async ({}, use, info) => {
    const runtime: Runtime = JSON.parse(process.env.DSH_RELEASE_CONTEXT!);
    const web = new DshWeb(runtime, info.title);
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
        id, object: 'chat.completion.chunk', created: 1, model,
        choices: usage ? [] : [{ index: 0, delta, finish_reason: finishReason }], ...(usage && { usage }),
      });
      const completion = 'tool' in answer ? {
        tool_calls: [{ index: 0, id: `call_${id}`, type: 'function', function: { name: answer.tool, arguments: JSON.stringify(answer.args) } }],
      } : { content: answer.text };
      const tokens = 'tokens' in answer ? answer.tokens ?? 20 : 20;
      const frames = [
        chunk({ role: 'assistant', ...completion }, null),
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

  constructor(private readonly runtime: Runtime, title: string) {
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
      { id: 'agent-default-model', config: { provider, model } },
      { id: 'session-title-llm', disabled: true },
      { id: 'llm-deepseek', disabled: true },
      { id: 'llm-deepseek-account', disabled: true },
      { id: 'llm-pi-ai', config: { providers: { [provider]: {
        api: 'openai-completions', apiKeyEnv: 'DSH_RELEASE_MODEL_KEY', displayName: modelName,
        baseURL: `http://127.0.0.1:${address.port}/v1`, models: [{ id: model, name: modelName }],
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

async function openCreate(page: Page, web: DshWeb) {
  await page.goto(web.url);
  const welcome = page.getByRole('dialog', { name: '预览版说明', exact: true });
  await welcome.getByRole('button', { name: '继续', exact: true }).click();
  await expect(page.getByRole('treeitem', { name: '新会话', exact: true })).toBeVisible();
  const preset = page.getByTitle('选择新任务使用的 Agent 预设');
  await expect(preset).toBeEnabled();
  await preset.click();
  await page.getByRole('menuitem', { name: /^多智能体房间/ }).click();
  await expect(openButton(page)).toBeVisible();
  await openButton(page).click();
  const form = page.getByTestId('multiagent-room-create');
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

async function createRoom(page: Page, web: DshWeb, title: string, mode: Mode, options: { budget?: number; autonomous?: boolean } = {}) {
  const form = await openCreate(page, web);
  await form.getByLabel('协作模式').selectOption(mode);
  await form.getByLabel('房间名称').fill(title);
  await form.getByLabel('房间总预算').fill(String(options.budget ?? 1_000_000));
  if (options.autonomous) await form.getByLabel('执行模式').selectOption('autonomous');
  await form.getByLabel('主控模型').selectOption({ label: `${provider} / ${modelName}` });
  const creating = page.waitForResponse(response => response.url().endsWith(hostPath) && response.request().method() === 'POST' &&
    response.request().postDataJSON()?.action?.type === 'create');
  await form.getByRole('button', { name: '创建房间' }).click();
  const response = await creating;
  const outcome: RoomHostResult<unknown> = await response.json();
  if (!outcome.ok) throw new Error(`${outcome.error.code}: ${outcome.error.message}`);
  const id: string = response.request().postDataJSON().roomId;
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

async function addMember(page: Page, id: string, name: string, rolePrompt: string, tools?: string) {
  const panel = await drawer(page, '成员');
  await panel.getByRole('button', { name: '新建成员', exact: true }).click();
  await panel.getByLabel('名称', { exact: true }).fill(name);
  await panel.getByLabel('角色提示词', { exact: true }).fill(rolePrompt);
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

test('creates a room from the native preset and opens it from native navigation', async ({ page, dsh }) => {
  const title = '发布验收：原生导航';
  await createRoom(page, dsh, title, 'roundtable');
  // DSH publishes a titled, reopenable workspace row after the first native turn.
  await sendRoom(page, 'E2E_NAVIGATION_FIRST_TURN');
  await expect.poll(() => dsh.requests.some(request => input(request) === 'E2E_NAVIGATION_FIRST_TURN')).toBe(true);
  const badge = page.getByRole('treeitem').getByTestId('multiagent-room-nav');
  await expect(badge).toHaveText(/自由圆桌.*1.*运行中/);
  await page.reload();
  await reopenRoom(page, title);
  await expect(room(page).getByLabel('房间消息', { exact: true })).toBeVisible();
});

test('delivers a roundtable mention and preserves the broadcast text', async ({ page, dsh }) => {
  const id = await createRoom(page, dsh, '发布验收：圆桌', 'roundtable');
  const recipient = await addMember(page, id, '圆桌成员', 'E2E_ROUND_MEMBER');
  let mentioned = false;
  dsh.script = request => {
    if (input(request) === broadcast && !mentioned) {
      mentioned = true;
      return scriptedTool(request, 'room_message', { kind: 'notice', to: recipient.name, content: mention });
    }
    if (input(request).includes(mention)) return { text: 'E2E_MEMBER_ACK' };
    return { text: 'E2E_BROADCAST_ACK' };
  };
  await sendRoom(page, broadcast);
  await expect.poll(() => dsh.requests.some(request => input(request) === `【广播】${broadcast}`)).toBe(true);
  await expect.poll(() => dsh.requests.some(request => input(request).includes(mention))).toBe(true);
  await expect(room(page).getByText('请核对原句：甲，乙。', { exact: false }).first()).toBeVisible();
  await expect(room(page).getByText(mention, { exact: false }).first()).toBeVisible();
  const timeline = (await queryRoom(page, id)).timeline;
  expect(timeline.filter(event => event.text === broadcast)).toHaveLength(1);
  expect(timeline.some(event => event.text === mention && event.target === recipient.agentId)).toBe(true);
});

test('runs a supervisor plan and gates the handoff between resident members', async ({ page, dsh }) => {
  const id = await createRoom(page, dsh, '发布验收：主管专员', 'supervisor');
  const first = await addMember(page, id, '准备专员', 'E2E_PREP_MEMBER');
  const second = await addMember(page, id, '接收专员', 'E2E_NEXT_MEMBER');
  let submitted = false;
  let releaseFirst: () => void = () => {};
  const firstApprovalSetup = new Promise<void>(resolve => { releaseFirst = resolve; });
  dsh.script = async request => {
    if (!submitted && input(request) === supervisorPrompt) {
      submitted = true;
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
    const panel = await drawer(page, '审批');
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
  await room(page).getByRole('button', { name: first.outputRef, exact: true }).click();
  const preview = page.locator('[data-textpreview-content]');
  await expect(preview).toContainText('A completed');
  await expect(preview).toContainText(first.stepRunId);
});

test('restarts DSH and continues work from the recovery drawer', async ({ page, dsh }) => {
  const title = '发布验收：重启恢复';
  const id = await createRoom(page, dsh, title, 'supervisor', { autonomous: true });
  const member = await addMember(page, id, '恢复专员', 'E2E_RECOVERY_MEMBER');
  let created = false;
  dsh.script = request => {
    if (!created && input(request) === recoveryPrompt) {
      created = true;
      return scriptedTool(request, 'task_create', taskDraft(recoveryTask, 'E2E_RECOVERY_WORK', member.agentId));
    }
    if (input(request).includes('E2E_RECOVERY_WORK')) return { hold: true };
    return { text: '等待恢复测试' };
  };
  await sendRoom(page, recoveryPrompt);
  await expect.poll(() => dsh.requests.some(request => input(request).includes('E2E_RECOVERY_WORK'))).toBe(true);
  await expect.poll(async () => (await queryRoom(page, id)).runs.flatMap(run => run.tasks).find(task => task.title === recoveryTask)?.status).toBe('running');
  await dsh.stop();
  dsh.script = async request => {
    if (!input(request).includes('E2E_RECOVERY_WORK')) return { text: '恢复测试' };
    const task = (await queryRoom(page, id)).runs.flatMap(run => run.tasks).find(item => item.title === recoveryTask);
    if (!task) throw new Error('Cannot find recovered task');
    expect(task.attempt).toBe(2);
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
  await expect.poll(async () => (await queryRoom(page, id)).runs.flatMap(run => run.tasks).find(task => task.title === recoveryTask)?.status).toBe('completed');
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

test('shows debate as read-only', async ({ page, dsh }) => {
  const form = await openCreate(page, dsh);
  await form.getByLabel('协作模式').selectOption('debate');
  await expect(form.getByText('对抗辩论目前仅供查看', { exact: true })).toBeVisible();
  await expect(form.getByRole('button', { name: '创建房间', exact: true })).toHaveCount(0);
  await expect(room(page).getByLabel('房间消息', { exact: true })).toHaveCount(0);
  expect(dsh.requests).toHaveLength(0);
});
