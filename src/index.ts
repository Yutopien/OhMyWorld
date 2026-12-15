import { pipelineInputs } from './application/pipeline-inputs';
import { PromptExperiment, experimentUsage } from './application/prompt-experiment';
import { memberPresets } from './runtime/member-presets';
import { createHash, randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { templateStorageSpec, templateStore } from './host-api/template-store';
import { DebateScheduling } from './application/debate-scheduling';
import { DeliveryContext, RoomOperations, RoundtableConsensus, RoundtableDiscussion, RoundtableScheduling, RunCoordinator, UserInputFanout } from './application';
import { PeerTransport, RoomMessageBus } from './bus';
import type { RoomMessageBusOptions } from './bus';
import type { RoomOperationsOptions } from './application';
import { ApprovalManager, BudgetMonitor, CompletionWriter, MemberManager, RoomSetup, TaskManager, TemplateCatalog,
  artifactDirectory, validateTemplateTools } from './domain';
import type { BudgetMonitorOptions, MemberRecordReader } from './domain';
import { bindBudgetEvents, EventHandlers } from './events';
import type { RoomEventSource } from './events';
import { RoomEndpoints, registerRoomEndpoints } from './host-api';
import type { RoomHostPorts, RoomWebContext } from './host-api';
import { MailboxReconciliation, RecoveryCoordinator, sessionRecoveryReaders } from './recovery';
import type { RecoveryCoordinatorOptions } from './recovery';
/** 可信 Host 插件可注册圆桌排序策略，并在卸载时调用返回的注销函数。 */
export { registerTopology, hasTopology } from './topology';
export type { TopologyProvider, RoundtableOrderInput } from './topology';
import { AgentRuntime, RoomSkillCatalog, SessionReaders, generateRoomText, generateRoundtableSummary, providerUsageSchema, readCompletedTurnTexts,
  readTurnInputSources, setupAgent } from './runtime';
import type { AgentRuntimeAdapters, AgentRuntimeContext, LiveConfiguration, NativeAgent, NativeAgentContext,
  NativeSkillCatalogSource, RoundtableModelRequest, RuntimeRoomEnvironment, RuntimeSandbox, SessionReaderContext } from './runtime';
import { RunLedger, RecallBlocks, recallDomainSpec } from './storage';
import { RoomRecall } from './application';
import type { LedgerReader, LedgerStorage } from './storage';
import { registerRoomTools } from './tools';
import type { RoomToolContext } from './tools';
import { validatePipeline } from './topology';
import type { AgentRecord, MailboxRecord, RoomRecord } from './types';
import { RoomEventLogView, RoomReadModels } from './views';
import type { NativeSessionEvent, SessionEventReader } from './views';

/** 已装配好的原生事件处理器与事件源，由 Host 启动阶段注入。 */
export interface RoomEventBinding {
  handlers: EventHandlers;
  source: RoomEventSource;
}

/** 由房间服务装配恢复所需的原生读取和业务操作，使用同一个已打开的账本。 */
export interface RoomRecoveryBinding {
  options: Omit<RecoveryCoordinatorOptions, 'ledger'>;
  /** 账本与原生证据对账完成后，再解除总线的启动投递保护。 */
  finishStartup?(roomId: string): void | Promise<void>;
  /** 在挂载原生事件前提供受控恢复入口。 */
  ready?(coordinator: RecoveryCoordinator): void;
}

/** 已有房间服务可提供同一应用实例及总线，供预算业务复用。 */
export interface RoomBudgetBinding {
  readUsage?: BudgetMonitorOptions['readUsage'];
  operations?: Pick<RoomOperations, 'stopForBudget' | 'notifyBudget'>;
  publish?: RoomOperationsOptions['publish'];
  authorize?: NonNullable<RoomOperationsOptions['budget']>['authorize'];
  runtime?: NonNullable<RoomOperationsOptions['budgetStop']>['runtime'];
  ready?(monitor: BudgetMonitor, operations: RoomOperations): void;
}

type NativeSession = { header: unknown; snapshotEvents(): readonly unknown[] };
type NativeReaders = SessionReaderContext<unknown, unknown, NativeSession>;
type LlmListener = (request: { sessionId?: string; signal?: AbortSignal }, next: () => AsyncIterable<unknown>) => AsyncIterable<unknown>;

interface RoomNativeSession extends NativeSession {
  readonly id: string;
  readonly header: { readonly cwd?: string; readonly agentPreset?: string; readonly parentSession?: string };
  append(type: 'sandbox/mode', data: { mode: RuntimeSandbox }): unknown;
}
type RoomNativeMessage = { id: string; role: 'user'; content: readonly { type: 'text'; text: string }[]; source: object };
interface RoomAgentFiber extends PromiseLike<unknown> { dispose(): void | Promise<void> }
interface RoomAgentContext extends NativeAgentContext<RoomNativeAgent, unknown> {
  plugin(plugin: object, config?: object): RoomAgentFiber;
}
interface RoomNativeAgent extends NativeAgent {
  ctx: RoomAgentContext;
  session: RoomNativeSession;
  followup(message: RoomNativeMessage): void;
  steer(message: RoomNativeMessage): void;
  runMaintenance<T>(work: () => Promise<T>): Promise<T>;
}
interface NativeRoomServices {
  agents: AgentRuntimeContext<RoomNativeAgent, unknown>['agents'];
  sessions: { get(id: string): RoomNativeSession | undefined };
  workspaceRegistry: AgentRuntimeContext<RoomNativeAgent, unknown>['workspaceRegistry'] & { unarchiveSession(id: string): Promise<void> };
  llm: {
    listProviders(): readonly { id: string }[];
    listModels(provider: string): Promise<readonly { id: string; name: string }[]>;
    stream(request: RoundtableModelRequest): AsyncIterable<unknown>;
  };
  agentPresets: {
    readDocument(id: string): Promise<{ content: string }>;
    list(): Promise<readonly { id: string; name?: string; broken?: unknown }[]>;
    mount(context: NativeAgentContext<RoomNativeAgent, unknown>, presetId: string): Promise<unknown>;
    presetForSession(session: RoomNativeSession): string | undefined;
    acquireScope(presetId: string): ReturnType<NativeSkillCatalogSource['acquireScope']>;
  };
  skills: Pick<NativeSkillCatalogSource, 'snapshot'>;
  sandboxPolicy: { resolve(input: { session: RoomNativeSession }): { mode: RuntimeSandbox } };
  workingDirectory: { get(session: RoomNativeSession): string };
  sessionTitle: { get(session: RoomNativeSession): { title: string } | undefined; rename(session: RoomNativeSession, title: string): { title: string } };
  tools: { definitions(scope?: unknown): readonly { name: string }[] };
}

interface HostContext {
  storageDomain: LedgerStorage;
  get?(name: string): unknown;
  logger: { warn(message: string): void };
  effect(setup: () => () => Promise<void>): unknown;
  provide(name: 'multiagentRoomLedger', ledger: RunLedger): unknown;
  /** 原生事件源可用时，入口在此挂载房间事件翻译与调度。 */
  roomEvents?: RoomEventBinding;
  createRoomRecovery?(ledger: RunLedger): RoomRecoveryBinding;
  /** 用同一已恢复账本装配任务、审批、消息和成员业务。 */
  createRoomOperations?(ledger: RunLedger): RoomOperations;
  inject?(services: ['tools', 'agents'], setup: (ctx: RoomToolContext & Pick<HostContext, 'effect'>) => void): unknown;
  roomBudget?: RoomBudgetBinding;
  sessions?: NativeReaders['sessions'];
  sessionPersistence?: NativeReaders['sessionPersistence'];
  sessionProjections?: NativeReaders['sessionProjections'];
  agents?: { get(agentId: string): {
    cancel(reason: { kind: 'hook'; reason: string }, options: { keepInbox: true }): void;
    whenIdle(): Promise<void>;
  } | undefined };
  on?: RoomEventSource['on'] & ((event: 'llm/stream', listener: LlmListener) => (() => void) | void);
}

/** 等待 DSH 存储域服务可用后再装配房间账本。 */
export const inject = ['storageDomain'];

/** 在 Host 启动时补齐账本，再发布服务，并在卸载时关闭存储与原生事件订阅。 */
export async function apply(ctx: HostContext): Promise<void> {
  const opening = RunLedger.open(ctx.storageDomain, error => ctx.logger.warn(`运行账本通知失败 ${String(error)}`));
  let disposed = false;
  ctx.effect(() => async () => {
    disposed = true;
    const ledger = await opening.catch(() => undefined);
    await ledger?.close();
  });
  const ledger = await opening;
  if (disposed) return;
  try {
    await ledger.recover();
    if (ctx.get && ctx.inject) {
      const start = ctx.inject as unknown as NativeInjection;
      start.call(ctx, [...nativeServiceNames, 'sessionPersistence', 'sessionProjections'], async nativeContext => {
        if (disposed) return;
        const native = nativeRoomServices(nativeContext);
        if (!native) throw new Error('房间 Host 缺少 DSH 原生运行服务');
        await attachNativeRoom(nativeContext, native, ledger, () => disposed);
      });
      if (!disposed) ctx.provide('multiagentRoomLedger', ledger);
      return;
    }
    const binding = ctx.createRoomRecovery?.(ledger);
    const budget = openBudget(ctx, ledger, binding);
    if (budget) {
      await budget.operations.recoverLifecycleIntents();
      await budget.monitor.startup();
      budget.attach();
    }
    if (disposed) return;
    const recovery = binding && new RecoveryCoordinator({ ...binding.options, ledger });
    if (recovery) {
      await recovery.startup();
      if (disposed) return;
      const detach = recovery.attach();
      const interval = setInterval(() => {
        void recovery.checkTimeouts().catch(error => ctx.logger.warn(`恢复超时核对失败 ${String(error)}`));
      }, 30_000);
      interval.unref();
      ctx.effect(() => async () => { clearInterval(interval); detach(); });
      binding.ready?.(recovery);
    }
    if (disposed) return;
    if (ctx.roomEvents) {
      const disposeEvents = ctx.roomEvents.handlers.attach(ctx.roomEvents.source);
      ctx.effect(() => async () => { disposeEvents(); });
    }
    if (binding?.finishStartup) {
      for (const room of ledger.list('rooms').filter(row => row.status === 'active')) {
        await binding.finishStartup(room.roomId);
        if (disposed) return;
      }
    }
    if (budget) ctx.roomBudget?.ready?.(budget.monitor, budget.operations);
    ctx.provide('multiagentRoomLedger', ledger);
    const recoveryOperations = binding?.options.operations;
    const toolOperations = ctx.createRoomOperations?.(ledger) ?? (recoveryOperations instanceof RoomOperations
      ? recoveryOperations : budget?.operations ?? new RoomOperations({ ledger }));
    ctx.inject?.(['tools', 'agents'], toolContext => {
      if (disposed) return;
      const detachTools = registerRoomTools(toolContext, toolOperations);
      toolContext.effect(() => async () => { detachTools(); });
    });
  } catch (error) {
    await ledger.close();
    throw error;
  }
}

function openBudget(ctx: HostContext, ledger: RunLedger, recovery: RoomRecoveryBinding | undefined) {
  const { sessions, sessionPersistence, sessionProjections, roomBudget: binding } = ctx;
  const readers = sessions && sessionPersistence && sessionProjections
    ? new SessionReaders({ sessions, sessionPersistence, sessionProjections }) : undefined;
  const readUsage = binding?.readUsage ?? (readers && (sessionId => readers.readTokenUsage(sessionId)));
  if (!readUsage) return undefined;
  const nativeEvidence = readers && sessionRecoveryReaders(readers);
  const transport = new PeerTransport();
  const runtime = binding?.runtime ?? {
    async hasInboxEntry(message) {
      const member = ledger.get('agents', message.targetId ?? message.to);
      if (!nativeEvidence || member?.roomId !== message.roomId) return false;
      const evidence = await nativeEvidence.readInboxEvidence(message, member.sessionId);
      return evidence?.some(event => transport.matches(message, event)) ?? false;
    },
    async stop(member) {
      const agent = ctx.agents?.get(member.agentId);
      if (!agent) return;
      agent.cancel({ kind: 'hook', reason: 'budget_exhausted' }, { keepInbox: true });
      await agent.whenIdle();
    },
  } satisfies NonNullable<RoomOperationsOptions['budgetStop']>['runtime'];
  const monitor: BudgetMonitor = new BudgetMonitor({
    ledger, readUsage,
    stop: notice => (binding?.operations ?? operations).stopForBudget(notice),
    notify: notice => (binding?.operations ?? operations).notifyBudget(notice),
  });
  const publish = binding?.publish ?? ctx.roomEvents?.handlers.publishRoomMessage;
  const operations: RoomOperations = new RoomOperations({
    ledger, budgetStop: { ledger, runtime },
    ...(recovery === undefined ? {} : { coordinator: recovery.options.coordinator }),
    ...(publish === undefined ? {} : { publish }),
    budget: {
      monitor,
      authorize: request => binding?.authorize?.(request)
        ?? recovery?.options.authorize(request.roomId, { source: 'user', userId: request.userId }) ?? false,
    },
  });
  return {
    monitor, operations,
    attach() {
      const source = ctx.on ? ctx : ctx.roomEvents?.source;
      const onError = (error: unknown) => ctx.logger.warn(`预算重算失败 ${String(error)}`);
      const detach = source?.on ? bindBudgetEvents({ on: source.on.bind(source) }, id => monitor.onSessionUsage(id), onError) : undefined;
      const disposeGate = ctx.on?.('llm/stream', (request, next) => (async function* () {
        if (request.sessionId !== undefined) await monitor.admitRequest(request.sessionId);
        request.signal?.throwIfAborted();
        yield* next();
      })());
      let reminder: Promise<void> | undefined;
      const interval = setInterval(() => {
        if (reminder) return;
        reminder = monitor.checkReminders().catch(onError).finally(() => { reminder = undefined; });
      }, 1000);
      interval.unref();
      ctx.effect(() => async () => { clearInterval(interval); detach?.(); disposeGate?.(); await reminder; });
    },
  };
}

type NativeInjection = (services: string[], apply: (context: HostContext) => void | Promise<void>) => unknown;
const roomPreset = 'multiagent-room';
const nativeServiceNames = ['agents', 'sessions', 'workspaceRegistry', 'llm', 'agentPresets', 'sandboxPolicy',
  'workingDirectory', 'sessionTitle', 'tools', 'skills'] as const;
const agentSetupServices = ['systemPrompt', 'tools', 'skills'];
const nativeFileToolNames = ['read', 'read_image', 'write', 'edit', 'apply_patch'];


function nativeRoomServices(ctx: HostContext): NativeRoomServices | undefined {
  if (!ctx.get || !ctx.sessionPersistence || !ctx.sessionProjections || !ctx.on) return undefined;
  const services = Object.fromEntries(nativeServiceNames.map(key => [key, ctx.get?.(key)]));
  if (nativeServiceNames.some(key => services[key] == null)) return undefined;
  return services as unknown as NativeRoomServices;
}

async function openTemplates(ctx: HostContext, listPresetIds: () => Promise<string[]>) {
  // 同一 DSH StorageDomain 服务以具体域定义决定表和记录类型。
  const storage = ctx.storageDomain as unknown as { open(spec: typeof templateStorageSpec): Promise<import('@deepseek-ai/dsh-storage-domain').Domain<typeof templateStorageSpec>> };
  const { store, close } = templateStore(await storage.open(templateStorageSpec), message => ctx.logger.warn(message));
  ctx.effect(() => close);
  return new TemplateCatalog({ store, validatePipeline, listPresetIds });
}

// ScopeKey 由正在运行的 DSH 实例创建，必须从同一安装解析 scopeOf。
async function installedRoomSdk() {
  const require = createRequire(import.meta.url);
  const paths = [process.env.DSH_INSTALL_DIR, process.argv[1]].filter((path): path is string => Boolean(path));
  const load = (name: string): Promise<unknown> => import(pathToFileURL(require.resolve(name, paths.length ? { paths } : undefined)).href);
  const scope = await load('@deepseek-ai/dsh-scope') as { scopeOf(context: RoomNativeAgent['ctx']): unknown };
  const agent = await load('@deepseek-ai/dsh-agent') as { installModelSelection(context: NativeAgentContext<RoomNativeAgent, unknown>): unknown };
  const fileTools = await load('@deepseek-ai/dsh-tool-fs') as object;
  return { ...scope, ...agent, fileTools };
}

const modePrompt: Record<RoomRecord['mode'], string> = {
  roundtable: '系统按点名、举手和加入顺序安排发言，收到点名或回应的成员应当回复。成员可用 room_message 向主持人发 notice，载荷设为 {"handRaise":true}。主持人负责串场和展示共识，不发表立场或投票。',
  supervisor: '主管分解目标并按房间执行模式提交计划。专员只处理授权任务，按合同记录产物并汇报阻塞。',
  pipeline: '按顺序完成分配的工序。读取前序清单和产物，写自己的 manifest 并提交节点结果。',
  debate: '辩论由用户随时裁决。主持人只接收用户意见，不代判。正反方只在自己的发言轮逐条回应用户和对方，必须通过 room_message 向 broadcast 发一条 notice 公开完整论点和证据。默认反驳对方最新论点，如需反驳更早的对方论点，仅可附加 payload.rebuttalTo 指定其公开编号。',
};

function roomEnvironment(room: RoomRecord): RuntimeRoomEnvironment {
  const { workingDirectory, sandbox } = room.configSnapshot;
  if (!workingDirectory || (sandbox !== 'read-only' && sandbox !== 'workspace-write' && sandbox !== 'danger-full-access')) {
    throw new Error('房间缺少已核验的工作区或 sandbox 策略');
  }
  return { workingDirectory, sandbox, gitWorktrees: room.configSnapshot.gitWorktrees ?? false,
    mode: room.mode, modePrompt: modePrompt[room.mode] };
}

function nativeMessage(text: string, source: object = { kind: 'user' }, messageId: string = randomUUID()): RoomNativeMessage {
  return { id: messageId, role: 'user', source, content: [{ type: 'text', text }] };
}

function bindingFor(reader: LedgerReader, roomId: string, runId: string | undefined, subjectId: string | undefined) {
  if (!runId || !subjectId) return undefined;
  const run = reader.get('runs', runId);
  if (run?.roomId !== roomId) return undefined;
  if (run.mode === 'supervisor') {
    const task = reader.get('tasks', subjectId);
    if (task?.runId === runId && task.roomId === roomId) return { agentId: task.assigneeId, attempt: task.attempt,
      version: task.taskVersion, status: task.status };
  }
  if (run.mode === 'pipeline') {
    const step = reader.get('pipeline_steps', subjectId);
    const instance = reader.get('pipeline_runs', runId);
    const definition = instance && reader.get('pipelines', instance.pipelineId);
    if (step?.runId === runId && definition?.roomId === roomId) return {
      agentId: Object.hasOwn(definition.agentBindings, step.nodeId) ? definition.agentBindings[step.nodeId] : undefined,
      version: 1, attempt: step.attempt, status: step.status,
    };
  }
  return undefined;
}

function objectRow(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function sessionEvent(raw: unknown): NativeSessionEvent | undefined {
  const row = objectRow(raw);
  if (typeof row?.type !== 'string') return undefined;
  const data = objectRow(row.data);
  const source = objectRow(data?.source);
  const messageId = typeof data?.id === 'string' ? data.id : undefined;
  const originalMessageId = source?.broadcast === true && typeof source.originalMessageId === 'string'
    ? source.originalMessageId : undefined;
  return { type: row.type, data: row.data,
    ...(typeof row.seq === 'number' ? { seq: row.seq } : {}), ...(typeof row.time === 'number' ? { timestamp: row.time } : {}),
    ...(messageId === undefined ? {} : { messageId }), ...(originalMessageId === undefined ? {} : { originalMessageId }),
  };
}

function promptTask(ledger: LedgerReader, member: AgentRecord): string {
  const record = ledger.get('agents', member.agentId);
  const subjectId = record?.currentTaskId;
  if (!subjectId) return '';
  const task = ledger.get('tasks', subjectId);
  if (task?.roomId === member.roomId && task.assigneeId === member.agentId) {
    const artifacts = task.dependsOn.flatMap(id => {
      const dependency = ledger.get('tasks', id);
      return dependency?.roomId === task.roomId && dependency.runId === task.runId && dependency.artifactRef ? [dependency.artifactRef] : [];
    });
    return JSON.stringify({ taskId: subjectId, title: task.title, goal: task.objective, acceptance: task.acceptance,
      taskVersion: task.taskVersion, attempt: task.attempt, writeScope: task.writeScope, artifacts });
  }
  const step = ledger.get('pipeline_steps', subjectId);
  const pipelineRun = step && ledger.get('pipeline_runs', step.runId);
  const pipeline = pipelineRun && ledger.get('pipelines', pipelineRun.pipelineId);
  if (!step || pipeline?.roomId !== member.roomId || pipeline.agentBindings[step.nodeId] !== member.agentId) return '';
  const node = pipeline.nodes.find(item => item.nodeId === step.nodeId);
  const inputs = pipelineInputs(pipeline, ledger.list('pipeline_steps').filter(row => row.runId === step.runId), step.nodeId);
  const manifestRef = `${artifactDirectory(step.runId, subjectId, step.nodeId)}/manifest.json`;
  return JSON.stringify({ taskId: subjectId, attempt: step.attempt, node, manifestRef,
    ...(inputs.multiple ? { artifactRefs: inputs.refs } : { artifactRef: inputs.refs[0] }) });
}

async function attachNativeRoom(ctx: HostContext, native: NativeRoomServices, ledger: RunLedger, disposed: () => boolean) {
  const persistence = ctx.sessionPersistence;
  const projections = ctx.sessionProjections;
  const source = ctx.on && { on: ctx.on.bind(ctx) };
  if (!persistence || !projections || !source) return;
  const sdk = await installedRoomSdk();
  if (disposed()) return;
  const listPresets = () => memberPresets(native.agentPresets);
  const templates = await openTemplates(ctx, async () => (await listPresets()).map(row => row.id));
  if (disposed()) return;
  const onError = (error: unknown) => ctx.logger.warn(`房间 Host 操作失败 ${String(error)}`);
  const owner = (id: string) => id === 'owner';
  const readers = new SessionReaders({ sessions: { get: native.sessions.get.bind(native.sessions),
    ...(ctx.sessions?.flush && { flush: ctx.sessions.flush.bind(ctx.sessions) }),
  }, sessionPersistence: persistence, sessionProjections: projections });
  const evidence = sessionRecoveryReaders(readers);
  const usageAction = 'roundtable/summary-usage';
  const fallbackNotified = new Set<string>();
  const publishConsensusNotice = async (roomId: string, content: string) => {
    if (disposed() || ledger.get('rooms', roomId)?.status !== 'active') return;
    const root = ledger.get('agents', roomId);
    if (root?.status !== 'active' || !root.inRoster) return;
    await bus.publish({ roomId, actor: { source: 'system', actorId: 'orchestrator' }, senderSessionId: root.sessionId,
      to: root.agentId, kind: 'system_notice', content, idempotencyKey: `roundtable-consensus:${randomUUID()}` });
  };
  const consensus = new RoundtableConsensus({
    onError,
    notify: notice => publishConsensusNotice(notice.roomId, notice.content),
    async generate(input, roomId, signal) {
      await budget.admitRoomRequest(roomId);
      signal.throwIfAborted();
      const room = ledger.get('rooms', roomId);
      if (room?.status !== 'active' || room.mode !== 'roundtable') throw new Error('圆桌已停止');
      const { summarizationModel, model } = room.configSnapshot;
      const route = summarizationModel ?? model;
      if (!route) throw new Error('房间缺少摘要模型和默认模型');
      if (!summarizationModel && !fallbackNotified.has(roomId)) {
        fallbackNotified.add(roomId);
        void publishConsensusNotice(roomId, '未配置轻量摘要模型，已使用房间模型。').catch(onError);
      }
      return generateRoundtableSummary(request => native.llm.stream(request), route, input, signal, async usage => {
        await ledger.put('audit', { auditId: randomUUID(), action: usageAction, roomId, targetId: roomId, targetType: 'room',
          actorId: 'orchestrator', createdAt: Date.now(), detail: { ...usage } }, 'missing');
        await budget.refreshRoom(roomId);
      });
    },
  });
  const roundtable = new RoundtableDiscussion({ ledger, consensus, onError,
    async readUtterances(sessionId) { return readCompletedTurnTexts((await readers.read(sessionId))?.events ?? []); },
  });
  const deliveryContext = new DeliveryContext({ ledger, events: new RoomEventLogView({ ledger }),
    snapshotFor: member => roundtable.snapshotFor(member), onError,
  });
  const transport = new PeerTransport();
  const hasInboxEntry = async (message: MailboxRecord) => {
    const member = ledger.get('agents', message.targetId ?? message.to);
    return member?.roomId === message.roomId && ((await evidence.readInboxEvidence(message, member.sessionId))
      ?.some(item => transport.matches(message, item)) ?? false);
  };
  const configured = new WeakSet<RoomNativeAgent>();
  const rootConfigurations = new Map<RoomNativeAgent, { configuration: LiveConfiguration; fiber: RoomAgentFiber }>();
  const mountConfiguration = (context: NativeAgentContext<RoomNativeAgent, unknown>,
    configure: (scoped: NativeAgentContext<RoomNativeAgent, unknown>) => Promise<LiveConfiguration>) => {
    let configuration: LiveConfiguration | undefined;
    const fiber = (context as RoomAgentContext).plugin({ inject: agentSetupServices,
      async apply(scoped: NativeAgentContext<RoomNativeAgent, unknown>) { configuration = await configure(scoped); },
    });
    const ready = async () => {
      try {
        await fiber;
        if (!configuration) throw new Error('未能装配会话的提示词与权限');
        return configuration;
      } catch (error) {
        await fiber.dispose();
        throw error;
      }
    };
    return { fiber, ready };
  };
  const adapters: AgentRuntimeAdapters<RoomNativeAgent, unknown> = {
    scopeOf: agent => sdk.scopeOf(agent.ctx),
    runSetup: (context, setup) => mountConfiguration(context, setup).ready(),
    async composePreset(context, _agent, _roomId, presetId) {
      sdk.installModelSelection(context);
      await native.agentPresets.mount(context, presetId ?? roomPreset);
    },
    defaultMemberTools: () => ['read', 'skill', ...native.tools.definitions().map(tool => tool.name)],
    async configureFileTools(context, member, inherited) {
      const allowed = (name: string) => !member.tools.deny?.includes(name) && member.tools.allow?.includes(name);
      const config = { read: member.tools.allow === undefined ? !member.tools.deny?.includes('read') : Boolean(allowed('read')),
        readImage: Boolean(allowed('read_image')), write: Boolean(allowed('write')), edit: Boolean(allowed('edit')),
        applyPatch: Boolean(allowed('apply_patch')) };
      if (member.presetId) {
        if (inherited.has('read')) config.read = false;
        if (inherited.has('read_image')) config.readImage = false;
        if (inherited.has('write')) config.write = false;
        if (inherited.has('edit')) config.edit = false;
        if (inherited.has('apply_patch')) config.applyPatch = false;
      }
      if (Object.values(config).some(Boolean)) await (context as RoomAgentContext).plugin(sdk.fileTools, config);
    },
    setSandbox(agent, mode) {
      if (native.sandboxPolicy.resolve({ session: agent.session }).mode !== mode) agent.session.append('sandbox/mode', { mode });
    },
    restrictableTools: (_context, agent) => new Set(native.tools.definitions(sdk.scopeOf(agent.ctx)).map(tool => tool.name)),
    // 全局房间守卫按已提交 Agent/Session 双重身份鉴别；冷恢复复用同一份守卫。
    installGuard(_context, agent) { configured.add(agent); },
    taskPrompt: member => deliveryContext.roundtablePrompt(member) || promptTask(ledger, member),
    workingDirectory: agent => native.workingDirectory.get(agent.session),
    currentSandbox: agent => native.sandboxPolicy.resolve({ session: agent.session }).mode,
    environment(roomId) {
      const room = ledger.get('rooms', roomId);
      if (!room) throw new Error('房间尚未建立');
      return roomEnvironment(room);
    },
    readMember: id => ledger.get('agents', id), readTask: id => ledger.get('tasks', id),
    onConfigurationError: (_member, error) => onError(error),
  };
  const runtime = new AgentRuntime({ agents: native.agents, workspaceRegistry: native.workspaceRegistry,
    llm: native.llm, sessionPersistence: persistence }, adapters);
  const configureRoot = async (member: AgentRecord, room: RoomRecord, agent = native.agents.get(member.agentId)) => {
    if (!agent || agent.status !== 'idle') throw Object.assign(new Error('请等待根会话空闲后配置房间'), { code: 'room/config-conflict' });
    if (configured.has(agent)) return;
    // 根 Session 已有 DSH preset。独立的 Cordis 子作用域负责房间配置的安装和清理。
    const { fiber, ready } = mountConfiguration(agent.ctx, context => setupAgent(context, agent, member, roomEnvironment(room), {
      ...adapters, composePreset: async () => {}, installGuard: () => {},
    }, () => {}));
    const configuration = await ready();
    configured.add(agent);
    rootConfigurations.set(agent, { configuration, fiber });
  };
  const defineRoot = source.on('agent/created', async payload => {
    const agentId = objectRow(objectRow(payload)?.agent)?.id;
    const member = typeof agentId === 'string' ? ledger.get('agents', agentId) : undefined;
    const room = member && ledger.get('rooms', member.roomId);
    if (room?.status === 'active' && member?.sessionId === room.roomId && member.status === 'active') {
      await configureRoot(member, room);
    }
  });
  const validateToolCatalog = (tools: AgentRecord['tools']) => {
    const definitions = new Set([...nativeFileToolNames, 'skill', ...native.tools.definitions().map(tool => tool.name)]);
    const unknown = tools.allow?.find(name => !definitions.has(name));
    if (unknown) throw Object.assign(new Error(`DSH 工具目录中没有 ${unknown}`), { code: 'room/invalid-config' });
  };
  const validateMemberTools = async (member: AgentRecord) => {
    validateTemplateTools(member.tools, false);
    if (!member.presetId) return validateToolCatalog(member.tools);
    await using scope = await native.agentPresets.acquireScope(member.presetId);
    const known = new Set([...nativeFileToolNames, ...native.tools.definitions(scope.key).map(tool => tool.name)]);
    const unknown = member.tools.allow?.find(name => !known.has(name) || name === 'run_code');
    if (unknown) throw Object.assign(new Error(`预设 ${member.presetId} 不支持工具 ${unknown}`), { code: 'room/invalid-config' });
  };
  const setup = new RoomSetup({ ledger, catalog: templates, validatePipeline, validateModel: model => runtime.validateModel(model),
    validateTools: validateToolCatalog, configureRoot, createRuntime: (member, _room, parent) => runtime.create(member, parent),
    discardCreation: member => runtime.discardCreation(member), onMemberCreated: () => bus.onAgentCreated(),
    reportMemberError: (_member, error) => onError(error),
  });
  async function deliverInput(member: AgentRecord, input: { content: string; source: object }, isCurrent: () => boolean) {
    const target = await runtime.forDelivery(member);
    if (target.kind !== 'ready' || !isCurrent()) return false;
    const prefix = await historyPrefix(member.roomId, member.agentId);
    if (!isCurrent()) return false;
    target.agent.followup(nativeMessage(prefix + input.content, input.source));
    return true;
  }
  const fanout = new UserInputFanout({ ledger, deliver: deliverInput, deliverDebate: deliverInput });
  const readInputs = (sessionId: string, turn: string) => readTurnInputSources(native.sessions.get(sessionId)?.snapshotEvents() ?? [], turn);
  const bus: RoomMessageBus = new RoomMessageBus({ ledger, runtime, transport, startupReconciliation: true,
    allowDelivery: (message): boolean => ledger.get('rooms', message.roomId)?.mode === 'debate'
      ? debate.allowDelivery(message) : roundtableScheduling.allowDelivery(message),
    authorize(input) {
      if (input.actor.source === 'user') return owner(input.actor.userId);
      if (input.mode === 'roundtable' && input.actor.source === 'model' && input.actor.agent.lifecycle === 'resident' &&
          (input.kind === 'question' || input.kind === 'notice') &&
          (typeof input.target === 'string' || input.target.lifecycle === 'resident')) {
        return roundtableScheduling.acceptsDiscussionMessages(input.roomId);
      }
      return true;
    },
    systemBinding: (input, reader) => bindingFor(reader, input.roomId, input.runId, input.taskId)?.agentId,
    dispatchCommitted(message, reader) {
      const binding = bindingFor(reader, message.roomId, message.runId, message.taskId);
      return binding?.agentId === message.targetId && binding?.version === message.taskVersion &&
        binding?.attempt === (message.payload?.executionAttempt ?? 1) && ['assigned', 'ready'].includes(binding.status);
    },
    canReadReport: (roomId, userId, reader) => owner(userId) && reader.get('rooms', roomId) !== undefined,
    async buildContext(message) {
      const { roomId, messageId, targetId } = message;
      const prefix = targetId ? await historyPrefix(roomId, targetId, messageId) : '';
      if (ledger.get('rooms', roomId)?.mode !== 'debate') return prefix + deliveryContext.buildContext(message);
      const input = await debate.context(roomId, messageId, message);
      return input && { ...input, content: prefix + input.content };
    },
    readInboxEvidence: evidence.readInboxEvidence,
    // 在线结算由 EventHandlers 通知总线；离线结算证据由启动对账读取。
    readSenderTurn: () => undefined, onError,
    onSignal: signal => {
      const { roomId, messageId } = signal.message;
      if (ledger.get('rooms', roomId)?.mode !== 'debate') void coordinator.onDeliverySignal(signal).catch(onError);
      else if (['unknown-target', 'needs_review', 'discarded'].includes(signal.kind) || signal.message.status === 'dead_letter') {
        void debate.block(roomId, messageId, 'delivery_failed').catch(onError);
      }
    },
  } satisfies RoomMessageBusOptions);
  const tasks = new TaskManager({ ledger, appendAssignment: (tx, request) => bus.append(tx, request), systemBinding: (_reader, task) => task.assigneeId });
  const approvals = new ApprovalManager({ ledger, tasks });
  const completions = new CompletionWriter({ ledger, tasks, stageNodeApproval: (tx, facts) => approvals.stageNodeApproval(tx, facts) });
  const orderUsage = 'roundtable/order-usage';
  const roundtableScheduling: RoundtableScheduling = new RoundtableScheduling({ ledger, bus, fanout, readTurnInputSources: readInputs,
    async consult(member, system, input, signal) {
      const { roomId } = member;
      await budget.admitRoomRequest(roomId);
      signal.throwIfAborted();
      const current = ledger.get('agents', member.agentId);
      const room = ledger.get('rooms', roomId);
      if (room?.status !== 'active' || room.mode !== 'roundtable' || current?.roomId !== roomId || !current.inRoster ||
          current.lifecycle !== 'resident' || current.status !== 'active' || current.sessionId !== member.sessionId) return '';
      return generateRoomText(request => native.llm.stream(request), current, system, input, signal, async usage => {
        await ledger.put('audit', { auditId: randomUUID(), action: orderUsage, roomId, targetId: member.agentId,
          targetType: 'agent', actorId: 'orchestrator', createdAt: Date.now(), detail: { ...usage } }, 'missing');
        await budget.refreshRoom(roomId);
      }, '圆桌征询未正常结束');
    },
    onChange: (roomId): void => endpoints.noteSessionChange(roomId), onError });
  async function readRootInputs(roomId: string) {
    return ((await readers.read(roomId))?.events ?? []).flatMap(raw => {
      const event = objectRow(raw);
      const data = objectRow(event?.data);
      return event?.type === 'user/message' && objectRow(data?.source)?.kind === 'user' && typeof data?.id === 'string'
        ? [{ originalMessageId: data.id, text: nativeInputText(event) }] : [];
    });
  }
  const storage = ctx.storageDomain as unknown as Pick<import('@deepseek-ai/dsh-storage-domain').DomainFacility, 'open'>;
  const blocks = new RecallBlocks(() => storage.open(recallDomainSpec));
  const memory = new RoomRecall({ ledger, blocks, readInputs: readRootInputs, snapshot: id => consensus.snapshot(id) });
  async function historyPrefix(roomId: string, memberId: string, currentId?: string) {
    // 冷缓存故障不能阻断正常投递，更不能回退到全量记录。
    try { return await memory.prefix(roomId, memberId, currentId); }
    catch (error) { onError(error); return ''; }
  }
  const debate: DebateScheduling = new DebateScheduling({ ledger, bus, fanout, onError, stop: member => runtime.stop(member),
    readInputs: readRootInputs,
    async readTurns(sessionId) {
      const events = (await readers.read(sessionId))?.events ?? [];
      return events.flatMap(raw => {
        const event = objectRow(raw);
        const data = objectRow(event?.data);
        if (event?.type !== 'turn/end' || !data) return [];
        const turn = String(data.turn);
        return readTurnInputSources(events, turn).flatMap(source => source.kind === 'multiagent-room' && typeof source.messageId === 'string'
          ? [{ turn, id: source.messageId, completed: objectRow(data.reason)?.kind === 'completed' }] : []);
      });
    },
  });
  const coordinator = new RunCoordinator({ ledger, tasks, bus, roundtable, roundtableScheduling, debate,
    readTurnOutcome: evidence.readSenderTurn, readTurnInputSources: readInputs,
    temporary: {
      async create(member, parent) {
        try { await runtime.create(member, parent); }
        catch (error) {
          await runtime.discardCreation(member).catch(onError);
          onError(error);
          throw error;
        }
      },
      archive: member => runtime.archive(member),
    },
    async notify(notice) {
      ctx.logger.warn(notice.content);
      if (notice.kind !== 'assignee_unavailable' || !notice.recipients.includes('root')) return;
      const root = ledger.get('agents', notice.roomId);
      if (root?.status !== 'active' || !root.inRoster) return;
      await bus.publish({
        roomId: notice.roomId, runId: notice.runId, actor: { source: 'system', actorId: 'orchestrator' },
        senderSessionId: root.sessionId, to: root.agentId, kind: 'system_notice', content: notice.content,
        idempotencyKey: `assignee-unavailable:${notice.runId}:${notice.subjectId}:${notice.createdAt}`,
      }).catch(onError);
    },
  });
  const members = new MemberManager({
    async resolvePluginTemplate(workspace, id) {
      const template = await templates.get(workspace, 'plugin', id);
      if (!template || !(await listPresets()).some(row => row.id === template.presetId)) return undefined;
      return template;
    },
    records: {
      ...memberRecords(ledger),
      transaction: work => ledger.transaction(tx => work({ ...memberRecords(tx),
        putAgent: (record, expected) => { tx.put('agents', record, expected); }, putAudit: record => { tx.put('audit', record, 'missing'); },
      })),
    },
    resolveRole: (room, id) => setup.resolveRole(room, id), validateModel: model => runtime.validateModel(model),
    validateMemberTools,
    createRuntime: (member, _room, parent) => runtime.create(member, parent),
    discardCreation: member => runtime.discardCreation(member),
    archiveRuntime: member => runtime.archive(member), disposeTasks: (member, disposition, actor) => operations.disposeMemberTasks(member, disposition, actor),
    async updateRuntimeConfig(previous, next, policy, persist) {
      if (next.parentAgentId !== undefined) await validateMemberTools(next);
      else {
        validateTemplateTools(next.tools, true);
        validateToolCatalog(next.tools);
      }
      const live = native.agents.get(next.agentId);
      const root = live && rootConfigurations.get(live);
      if (root && live) {
        await persist();
        if (policy === 'next-turn') root.configuration.update(next);
        else {
          const rebuild = async () => {
            await live.whenIdle();
            const latest = ledger.get('agents', next.agentId);
            const room = latest && ledger.get('rooms', latest.roomId);
            if (!latest || room?.status !== 'active' || native.agents.get(next.agentId) !== live || disposed()) return;
            await live.runMaintenance(async () => {
              await rootConfigurations.get(live)?.fiber.dispose();
              rootConfigurations.delete(live);
              configured.delete(live);
              await configureRoot(latest, room, live);
            });
          };
          if (live.status === 'idle') await rebuild();
          else void rebuild().catch(onError);
        }
        return;
      }
      await runtime.updateConfiguration(previous, next, policy, persist);
    },
    emit: () => bus.onAgentCreated(), reportBackgroundError: (_member, error) => onError(error), newId: () => randomUUID(), now: Date.now,
  });
  const lifecycleRuntime = {
    stop: (member: AgentRecord) => runtime.stop(member),
    async clearQueue(member: AgentRecord) {
      const agent = native.agents.get(member.agentId);
      if (agent) { agent.cancel({ kind: 'user' }, { keepInbox: true }); await agent.whenIdle(); agent.inbox.clear(); }
    },
    archive: (member: AgentRecord) => runtime.archive(member),
    async restore(member: AgentRecord) {
      if (!native.sessions.get(member.sessionId) && !await persistence.stat(member.sessionId)) return false;
      await runtime.verifyWorkspace(member);
      await native.workspaceRegistry.unarchiveSession(member.sessionId);
      return true;
    },
    async release(member: AgentRecord) { await runtime.release(member); await native.workspaceRegistry.archiveSession(member.sessionId); },
    hasInboxEntry,
  };
  const budget = new BudgetMonitor({ ledger, readUsage: id => readers.readTokenUsage(id),
    readRoomUsage(roomId) {
      // 审计只保存用量样本，模型的输入发言和输出快照都不落账。
      const samples = ledger.list('audit').flatMap(row => {
        if (row.roomId !== roomId || (row.action !== usageAction && row.action !== orderUsage && row.action !== experimentUsage)) return [];
        const usage = providerUsageSchema.safeParse(row.detail);
        return usage.success ? [{ time: row.createdAt, usage: usage.data }] : [];
      });
      return readers.projectAuxiliaryUsage(roomId, samples);
    },
    stop: notice => operations.stopForBudget(notice), notify: notice => operations.notifyBudget(notice),
  });
  const operations: RoomOperations = new RoomOperations({ ledger, completions, coordinator, publish: request => bus.publish(request),
    model: { memory, messages: { ledger, bus }, tasks, results: completions, plans: approvals, members },
    lifecycle: { ledger, runtime: lifecycleRuntime, approvals, authorize: input => owner(input.userId) },
    budget: { monitor: budget, authorize: input => owner(input.userId) },
    users: { ledger, tasks, members, approvals, reports: bus, coordinator, roundtableScheduling, debate,
      validateModel: model => setup.validateModel(model), resolveRole: (room, id) => setup.resolveRole(room, id),
      async rename(roomId, title) {
        const root = ledger.get('agents', roomId);
        const result = await runtime.forDelivery(root);
        if (result.kind !== 'ready') throw Object.assign(new Error('根会话暂不可用'), { code: 'room/unknown-target' });
        return native.sessionTitle.rename(result.agent.session, title).title;
      },
      async directMessage(member, text, mode) {
        const result = await runtime.forDelivery(member);
        if (result.kind !== 'ready') throw Object.assign(new Error('目标会话暂不可用'), { code: 'room/unknown-target' });
        if (mode === 'steer') result.agent.steer(nativeMessage(text));
        else result.agent.followup(nativeMessage(text));
      },
    },
  });
  const mailbox = new MailboxReconciliation({ ledger, ...evidence, readClaimedTurn: evidence.readSenderTurn, flush: () => bus.flush() });
  const recovery = new RecoveryCoordinator({ ledger, coordinator, approvals, tasks, operations, mailbox, sessions: readers,
    runtime: {
      forDelivery: member => runtime.forDelivery(member),
      async continueExecution(input) {
        const result = await runtime.forDelivery(input.member);
        if (result.kind !== 'ready') throw new Error('执行者没有可继续的原生会话');
        return continueNativeExecution(ledger, source, result.agent, input);
      },
    },
    authorize: (roomId, actor) => ledger.get('rooms', roomId) !== undefined && (
      actor.source === 'user' ? owner(actor.userId) : actor.source === 'model' && ledger.get('agents', actor.agentId)?.roomId === roomId),
    notify: notice => ctx.logger.warn(`房间恢复 ${notice.reason} ${notice.subjectId ?? ''}`),
  });
  const readSession: SessionEventReader = async id => (await readers.read(id))?.events.flatMap(raw => sessionEvent(raw) ?? []);
  const views = new RoomReadModels({ ledger, readSession,
    roundtableWaiting: roomId => roundtableScheduling.waitingForDecision(roomId),
    readActivity(member) {
      const live = native.agents.get(member.agentId);
      if (live?.status !== 'running') return undefined;
      const question = objectRow(projections.snapshot(live.session, ['userQuestions']).values.userQuestions);
      return Array.isArray(question?.pending) && question.pending.length > 0 ? 'waiting_input' : 'running';
    },
  });
  const skillCatalog = new RoomSkillCatalog({
    acquireScope: () => native.agentPresets.acquireScope(roomPreset),
    snapshot: options => native.skills.snapshot(options),
  });
  const detachSkills = source.on('skills/change', () => skillCatalog.invalidate());
  const ports = roomHostPorts(native, sdk, ledger, readers, persistence, skillCatalog);
  const experimentLifetime = new AbortController();
  ctx.effect(() => async () => experimentLifetime.abort());
  const experiment = new PromptExperiment({ ledger, budget, modePrompt, signal: experimentLifetime.signal,
    events: async id => (await readers.read(id))?.events ?? [], stream: request => native.llm.stream(request),
  });
  const endpoints = new RoomEndpoints({ ...ports, memory, experiment, listPresets, ledger, views, operations, setup, templates, recovery, onError,
    isAgentBusy(agentId) {
      const agent = native.agents.get(agentId);
      return !!agent && (agent.status !== 'idle' || agent.inbox.nextTurn.length > 0 || agent.inbox.nextStep.length > 0);
    },
    async afterCreate(roomId, title) {
      await bus.finishStartupReconciliation(roomId);
      if (title !== undefined) await operations.performUserAction(roomId, 'owner', { type: 'rename', title });
    },
    async afterRestore(roomId) {
      await mailbox.startup(roomId);
      await bus.finishStartupReconciliation(roomId);
    },
    afterReselect(roomId) {
      const member = ledger.get('agents', roomId);
      const agent = native.agents.get(roomId);
      if (member && agent) rootConfigurations.get(agent)?.configuration.update(member);
    },
  });
  const detachRoot = source.on('agent/disposed', payload => {
    const id = objectRow(objectRow(payload)?.agent)?.id;
    for (const agent of rootConfigurations.keys()) if (agent.id === id) rootConfigurations.delete(agent);
  });
  const detachRoundtable = ledger.subscribe(changes => {
    const rosterChanged = new Set<string>();
    const scheduleChanged = new Set<string>();
    const stopped = new Set<string>();
    for (const { table, key } of changes) {
      if (table === 'audit') {
        const row = ledger.get('audit', key);
        if (row?.action === 'lifecycle/intent' && (row.detail.operation === 'terminateAll' || row.detail.operation === 'archiveRoom' ||
            row.detail.operation === 'budgetStopRoom')) {
          stopped.add(row.roomId);
          roundtable.stop(row.roomId);
          roundtableScheduling.stop(row.roomId);
        }
      } else if (table === 'agents') {
        const member = ledger.get('agents', key);
        if (member) rosterChanged.add(member.roomId);
      } else if (table === 'mailbox') {
        const message = ledger.get('mailbox', key);
        if (message?.kind === 'notice' || message?.kind === 'question') scheduleChanged.add(message.roomId);
        if (message && (message.kind === 'notice' || message.kind === 'task_report') && message.content.length > 120) {
          void memory.archive(message.roomId, key).catch(onError);
        }
      } else if (table === 'pipeline_steps') {
        const step = ledger.get('pipeline_steps', key);
        const run = step?.status === 'completed' && ledger.get('runs', step.runId);
        if (run) void memory.archive(run.roomId, key).catch(onError);
      }
    }
    for (const roomId of rosterChanged) {
      roundtable.onRosterChanged(roomId);
      scheduleChanged.add(roomId);
    }
    for (const roomId of scheduleChanged) if (!stopped.has(roomId)) roundtableScheduling.onRoomChanged(roomId);
  });
  ctx.effect(() => async () => {
    detachRoundtable(); roundtable.close(); roundtableScheduling.close();
    endpoints.close(); defineRoot?.(); detachRoot?.(); detachSkills?.(); await bus.close();
    await blocks.close();
    await Promise.all([...rootConfigurations.values()].map(root => root.fiber.dispose()));
    rootConfigurations.clear();
  });
  // 恢复可能在启动核对阶段唤醒成员，须先注册房间工具，避免空目录被固化为成员白名单。
  ctx.inject?.(['tools', 'agents'], toolContext => {
    if (disposed()) return;
    const detachTools = registerRoomTools(toolContext, operations);
    toolContext.effect(() => async () => { detachTools(); });
  });
  await recovery.startup();
  if (disposed()) return;
  await budget.startup();
  if (disposed()) return;
  const detachRecovery = recovery.attach();
  const events = new EventHandlers({ bus, coordinator, onError,
    onInboxDiscarded(roomId, sessionId, evidence) {
      if (ledger.get('rooms', roomId)?.mode !== 'debate') return roundtableScheduling.onInboxDiscarded(roomId, sessionId, evidence);
      const source = objectRow(objectRow(evidence)?.source);
      if (source?.kind === 'multiagent-room' && typeof source.messageId === 'string') {
        void debate.block(roomId, source.messageId, 'delivery_failed').catch(onError);
      }
    },
    onActivityChanged: roomId => endpoints.noteSessionChange(roomId),
    locate(sessionId) {
      const member = ledger.get('agents', sessionId);
      return member && { roomId: member.roomId, agentId: member.agentId };
    },
  });
  const detachEvents = events.attach({ on(event, listener) {
    if (event !== 'agent/inbox/claimed') return source.on(event, listener);
    return source.on(event, payload => {
      const claimed = objectRow(payload);
      const message = objectRow(claimed?.message);
      const marker = objectRow(message?.source);
      if (claimed && message) listener({ ...claimed, message: { ...message, turn: claimed.turn, messageId: marker?.messageId } });
    });
  } });
  const detachViewUpdates = source.on('session/event', (payload, raw) => {
    void onRoomSessionEvent(ledger, endpoints, roundtableScheduling, debate, payload, raw).catch(onError);
  });
  const detachBudget = bindBudgetEvents(source, id => budget.onSessionUsage(id), onError);
  const detachGate = ctx.on?.('llm/stream', (request, next) => (async function* () {
    if (request.sessionId !== undefined) await budget.admitRequest(request.sessionId);
    request.signal?.throwIfAborted();
    yield* next();
  })());
  let checks: Promise<unknown> | undefined;
  const interval = setInterval(() => { checks ??= Promise.all([recovery.checkTimeouts(), budget.checkReminders()])
    .catch(onError).finally(() => { checks = undefined; }); }, 1000);
  interval.unref();
  ctx.effect(() => async () => { clearInterval(interval); detachGate?.(); detachBudget(); detachViewUpdates?.(); detachEvents(); detachRecovery(); await checks; });
  for (const room of ledger.list('rooms')) {
    if (room.status !== 'active') continue;
    const root = ledger.get('agents', room.roomId);
    const agent = root && native.agents.get(root.agentId);
    if (root && agent?.status === 'idle') await configureRoot(root, room, agent);
    if (room.mode === 'debate') await debate.recover(room.roomId);
    await bus.finishStartupReconciliation(room.roomId);
    roundtableScheduling.onRoomChanged(room.roomId);
  }
  const attachWeb = ctx.inject as unknown as NativeInjection | undefined;
  attachWeb?.call(ctx, ['webServer', 'connection'], webContext => {
    const webServer = webContext.get?.('webServer') as RoomWebContext['webServer'] | undefined;
    const connection = webContext.get?.('connection') as RoomWebContext['connection'] | undefined;
    if (disposed() || !webServer || !connection) return;
    const detach = registerRoomEndpoints({ webServer, connection }, endpoints);
    webContext.effect(() => async () => { detach(); });
  });
}

function memberRecords(reader: LedgerReader): MemberRecordReader {
  return { getRoom: id => reader.get('rooms', id), listAgents: id => reader.list('agents').filter(member => member.roomId === id) };
}

function roomHostPorts(native: NativeRoomServices, sdk: Awaited<ReturnType<typeof installedRoomSdk>>, ledger: RunLedger,
  readers: RecoveryCoordinatorOptions['sessions'], persistence: NativeReaders['sessionPersistence'], skillCatalog: RoomSkillCatalog): RoomHostPorts {
  return {
    async resolveSession(user, roomId, access) {
      if (user.userId !== 'owner') return undefined;
      const live = native.agents.get(roomId);
      const session = live?.session ?? native.sessions.get(roomId);
      const header = session?.header ?? objectRow(objectRow(await persistence.stat(roomId))?.header);
      if (!header || typeof header.cwd !== 'string' || header.parentSession !== undefined) return undefined;
      const room = ledger.get('rooms', roomId);
      if (access === 'create' && (!live || !session || native.agentPresets.presetForSession(session) !== roomPreset)) return undefined;
      if (access !== 'create' && !room) return undefined;
      const rawWorkspace = session ? native.workingDirectory.get(session) : header.cwd;
      const workspace = await realpath(rawWorkspace).catch(() => rawWorkspace);
      const sandbox = session ? native.sandboxPolicy.resolve({ session }).mode : 'read-only';
      const title = session && native.sessionTitle.get(session)?.title;
      return { sessionId: roomId, workspace, sandbox, ...(live && { agentId: live.id }), ...(title && { title }) };
    },
    async listModels() {
      const settled = await Promise.allSettled(native.llm.listProviders().map(async provider =>
        (await native.llm.listModels(provider.id)).map(model => ({ provider: provider.id, model: model.id, label: model.name }))));
      return settled.flatMap(item => item.status === 'fulfilled' ? item.value : []);
    },
    async listSkills(session) {
      const skills = await skillCatalog.list(session.sessionId, session.workspace);
      return skills.map(({ name, description, whenToUse, invocation }) => ({
        name, description, ...(whenToUse === undefined ? {} : { whenToUse }), modelInvocable: invocation.modelInvocable,
      }));
    },
    async previewPrompt(member) {
      const live = native.agents.get(member.agentId);
      const prompt = live && await live.ctx.systemPrompt.assemble({ scope: sdk.scopeOf(live.ctx) });
      const sections = prompt?.sections ?? [];
      const contexts = prompt && 'contexts' in prompt && Array.isArray(prompt.contexts) ? prompt.contexts as readonly { name: string; text: string }[] : [];
      const events = (await readers.read(member.sessionId))?.events ?? [];
      const lastInput = events.findLast(raw => objectRow(raw)?.type === 'user/message');
      const preview = (layer: 'L0' | 'L1' | 'L2' | 'L3' | 'L4', order: number, text: string) =>
        ({ layer, order, text, estimatedTokens: Math.ceil([...text].length / 3) });
      const section = (name: string) => sections.find(row => row.name === `multiagent.${name}`)?.text ?? '';
      return [preview('L0', -900, section('l0.platform')), preview('L1', 10, section('l1.mode')),
        preview('L2', 20, section('l2.role') || member.promptProfile.rolePrompt || ''),
        preview('L3', 100, contexts.find(row => row.name === 'multiagent.l3.task')?.text ?? ''),
        preview('L4', 101, nativeInputText(lastInput)),
      ];
    },
  };
}

async function continueNativeExecution(ledger: RunLedger, source: RoomEventSource, agent: RoomNativeAgent,
  input: Parameters<NonNullable<RecoveryCoordinatorOptions['runtime']['continueExecution']>>[0]): Promise<{ turn: string }> {
  if (agent.status !== 'idle' || agent.inbox.nextTurn.length > 0 || agent.inbox.nextStep.length > 0) {
    throw new Error('执行者已有排队或正在处理的原生回合，请待其空闲后继续');
  }
  const id = createHash('sha256').update(JSON.stringify([input.roomId, input.runId, input.subjectId,
    input.attempt, input.checkpoint.checkpointId])).digest('hex').slice(0, 32);
  if (agent.session.snapshotEvents().some(raw => {
    const event = objectRow(raw);
    const data = objectRow(event?.data);
    return (event?.type === 'user/message' && data?.id === id) ||
      (event?.type === 'agent/inbox/spliced' && Array.isArray(data?.inserted) && data.inserted.some(item => objectRow(item)?.id === id));
  })) throw new Error('原生会话已有本次继续记录，请核验该记录后再操作');

  let turn: string | undefined;
  let claimed!: (value: { turn: string }) => void;
  let claimFailed!: (error: Error) => void;
  const claim = new Promise<{ turn: string }>((resolve, reject) => { claimed = resolve; claimFailed = reject; });
  let settled!: (value: boolean) => void;
  const committed = new Promise<boolean>(resolve => { settled = resolve; });
  const detachClaim = source.on('agent/inbox/claimed', payload => {
    const row = objectRow(payload);
    if (objectRow(row?.agent)?.id === agent.id && objectRow(row?.message)?.id === id && typeof row?.turn === 'number') {
      turn = String(row.turn);
      claimed({ turn });
    }
  });
  // 先等原生领取，再等上层把同一次 attempt 的回合持久化，之后才允许模型请求继续。
  const detachRequest = agent.ctx.on('agent/request', async ({ agent: target }, next) => {
    if (target === agent && turn !== undefined && !await committed) throw new Error('继续执行的回合证据未完成提交');
    return next();
  });
  const detachLedger = ledger.subscribe(() => {
    const row = input.checkpoint.subjectType === 'task' ? ledger.get('tasks', input.subjectId) : ledger.get('pipeline_steps', input.subjectId);
    if (turn !== undefined && row?.runId === input.runId && row.attempt === input.attempt && row.claimedTurn === turn && row.status === 'running') settled(true);
  });
  const timer = setTimeout(() => { settled(false); claimFailed(new Error('未取得原生继续回合的领取或提交证据')); }, 10_000);
  timer.unref();
  void committed.then(() => { clearTimeout(timer); detachClaim?.(); detachRequest(); detachLedger(); });
  try {
    const { artifactRef, inputDigest, lastEventSeq } = input.checkpoint;
    agent.followup(nativeMessage(`从已核验的检查点继续当前执行。${JSON.stringify({ taskId: input.subjectId,
      attempt: input.attempt, artifactRef, inputDigest, lastEventSeq })}`, { kind: 'multiagent-room', messageId: id, runId: input.runId, from: 'orchestrator' }, id));
    return await claim;
  } catch (error) {
    settled(false);
    throw error;
  }
}

function nativeInputText(raw: unknown): string {
  const data = objectRow(objectRow(raw)?.data);
  if (!Array.isArray(data?.content)) return '';
  return data.content.flatMap((block: unknown) => {
    const value = objectRow(block);
    return value?.type === 'text' && typeof value.text === 'string' ? [value.text] : [];
  }).join('\n');
}

async function onRoomSessionEvent(ledger: RunLedger, endpoints: RoomEndpoints, roundtable: RoundtableScheduling, debate: DebateScheduling, payload: unknown, raw: unknown) {
  const input = objectRow(payload);
  const sessionId = objectRow(input?.session ?? input)?.id;
  if (typeof sessionId !== 'string') return;
  const member = ledger.get('agents', sessionId);
  if (!member) return;
  const event = objectRow(raw ?? input?.event);
  if (!event) return;
  endpoints.noteSessionChange(member.roomId);
  if (member.sessionId !== member.roomId) return;
  const room = ledger.get('rooms', member.roomId);
  if (!room) return;
  const data = objectRow(event.data);
  if (event.type === 'session/title' && typeof data?.title === 'string') {
    const title = data.title;
    if (room.title !== title) await ledger.update('rooms', room.roomId, current => ({ ...current, title, updatedAt: Date.now() }));
  }
  if (room.status === 'active' && (room.mode === 'roundtable' || room.mode === 'debate') && event.type === 'user/message' && objectRow(data?.source)?.kind === 'user' && typeof data?.id === 'string') {
    const text = nativeInputText(event);
    if (text && room.mode === 'debate') await debate.onUserInput(room.roomId, data.id);
    else if (text) roundtable.onUserInput(room.roomId, { originalMessageId: data.id, text });
  }
}
