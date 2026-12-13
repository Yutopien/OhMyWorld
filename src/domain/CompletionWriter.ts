import { requireTree } from './GitWorktrees';
import { createHash, randomUUID } from 'node:crypto';
import {
  constants, copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { basename, dirname, resolve, toNamespacedPath } from 'node:path';
import { z } from 'zod';
import { transitionApproval, transitionCheckpoint, transitionRun, transitionTask } from '../state-machines';
import type { TaskTransition } from '../state-machines';
import type { LedgerReader, LedgerTransaction, RunLedger } from '../storage';
import type { AgentRecord, ArtifactRecord, JsonObject, JsonValue, MailboxRecord } from '../types';
import { fingerprintFile, storeArtifact, verifyArtifactSync } from './ArtifactRegistry';
import { jsonObject } from '../types/schema';
import { ArtifactValidationError, ArtifactValidator, artifactDirectory, validateWriteScope } from './ArtifactValidator';
import type { ArtifactReference, NodeResultStatus } from './ArtifactValidator';
import { ExecutionGraph, TaskError, executionDigest, executionOutputRef, executionState } from './TaskManager';
import type { ExecutionSubject, TaskActor, TaskManager, TaskScope } from './TaskManager';

const nonblank = z.string().refine(value => value.trim().length > 0);
const artifact = z.strictObject({ path: nonblank, role: nonblank.optional() });
const nodeStatus = z.enum(['completed', 'failed', 'blocked']);
const nodeInput = z.strictObject({ taskId: nonblank, taskVersion: z.int().positive().optional(), attempt: z.int().positive(),
  status: nodeStatus, summary: nonblank, artifacts: z.array(artifact), payload: z.custom<JsonObject>(jsonObject), notes: z.string().optional(),
});
const manualInput = z.strictObject({ taskId: nonblank, completionNote: nonblank, artifactsConfirmed: z.boolean(),
  artifacts: z.array(artifact).optional(), lastEventSeq: z.int().nonnegative().optional(), attempt: z.int().positive().optional(),
});

/** 模型结果、用户确认产物的人工完成请求及可安全返回的回执。 */
export type NodeResultInput = z.input<typeof nodeInput>;
export type ManualCompletionInput = z.input<typeof manualInput>;
export type CompletionReceipt = { accepted: true; taskId: string; status: NodeResultStatus; nextTaskId?: string };
export type NodeResultReplay = { accepted: true; replay: true; originalResult: CompletionReceipt };
export type NodeResultLookup = NodeResultReplay | { accepted: false; canResubmit: true };

export type CompletionErrorCode = 'node/invalid-input' | 'node/not-assigned' | 'node/not-running' | 'node/version-conflict' |
  'node/conflict' | 'node/result-mismatch' | 'task/manual-completion-forbidden' | 'task/manual-completion-conflict';

/** 完成写入的业务拒绝原因，产物校验错误保持原有错误码。 */
export class CompletionError extends Error {
  constructor(readonly code: CompletionErrorCode, message: string) {
    super(message);
    this.name = 'CompletionError';
  }
}

/** 仅在结果已校验且存在交接审批条件时，交给上层追加同一事务的审批事实。 */
export interface NodeApprovalFacts {
  scope: TaskScope;
  subjectType: ExecutionSubject['type'];
  subjectId: string;
  attempt: number;
  agentId: string;
  outputDigest: string;
  downstreamIds: readonly string[];
  nextNodeId?: string;
  now: number;
}

/** 完成服务依赖已提交账本、返工规则及可选的节点审批写入回调。 */
export interface CompletionWriterDependencies {
  ledger: Pick<RunLedger, 'get' | 'list' | 'transaction'>;
  tasks: Pick<TaskManager, 'reconcileDownstream'>;
  now?(): number;
  newId?(): string;
  stageNodeApproval?(tx: LedgerTransaction, facts: NodeApprovalFacts): void;
}

interface PreparedResult {
  graph: ExecutionGraph;
  subject: ExecutionSubject;
  request: NodeResultInput;
  version: number;
  requestDigest: string;
}

interface OutputEvidence {
  digest: string;
  ref?: string;
  artifacts: ArtifactReference[];
  save(tx: LedgerTransaction, at: number): void;
}

function artifactReferences(artifacts: z.output<typeof artifact>[]): ArtifactReference[] {
  return artifacts.map(({ path, role }) => ({ path, ...(role === undefined ? {} : { role }) }));
}

function outputHash(files: readonly { source: string; role?: string | undefined; mime?: string | undefined; sha256: string }[],
  data: JsonValue): string {
  const parts = files.map(({ source, role, mime, sha256 }) => [source, role ?? null, mime ?? null, sha256]);
  return executionDigest(['execution-output', parts, data]);
}

const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

function registeredFiles(reader: LedgerReader, roomId: string, subject: ExecutionSubject) {
  return reader.list('artifacts').filter(row => row.roomId === roomId && row.runId === subject.row.runId &&
    row.subjectType === subject.type && row.subjectId === subject.id && row.attempt === subject.row.attempt);
}

type ArchiveFile = { path: string; sha256: string } & ({ sourcePath: string } | { bytes: Buffer });
const outputIndex = z.strictObject({ artifacts: z.array(z.strictObject({ source: nonblank, path: nonblank,
  role: nonblank.optional(), mime: nonblank.optional(), sha256: z.string().regex(/^[0-9a-f]{64}$/) })),
  data: z.custom<JsonValue>(value => jsonObject({ value })), manifestHash: nonblank.optional(),
});

function historyDirectory(subject: ExecutionSubject): string {
  const nodeId = subject.type === 'pipeline_step' ? subject.row.nodeId : undefined;
  return `${artifactDirectory(subject.row.runId, subject.id, nodeId)}/history/${subject.type}/${subject.row.attempt}`;
}

function readWorkspaceJson(path: string): unknown {
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(path)));
}

function invalidOutput(message: string, cause?: unknown): ArtifactValidationError {
  return new ArtifactValidationError('node/artifact-invalid', message, { cause });
}

/** 普通任务和工序共用的模型结果、未知结果查证和人工完成写入服务。 */
export class CompletionWriter {
  private readonly validator = new ArtifactValidator();
  private readonly now: () => number;
  private readonly newId: () => string;

  constructor(private readonly deps: CompletionWriterDependencies) {
    this.now = deps.now ?? Date.now;
    this.newId = deps.newId ?? randomUUID;
  }

  /** 验证身份、合同版本和产物，在一次提交中记录结果、检查点、审批事实和运行进度。 */
  async writeNodeResult(scope: TaskScope, actor: TaskActor, input: NodeResultInput): Promise<CompletionReceipt | NodeResultReplay> {
    const request = this.parseResult(input);
    const caller = { ...actor };
    const target = { ...scope };
    return this.deps.ledger.transaction(tx => {
      const prepared = this.prepareResult(tx, target, request);
      const replay = this.findResult(prepared, caller);
      if (replay) return replay;
      const { graph, subject, version, requestDigest } = prepared;
      const agent = this.requireReporter(prepared, caller);
      const transition = transitionTask(executionState(subject), { type: 'node_result', turnId: subject.row.claimedTurn!, result: request.status });
      if (!transition) throw new CompletionError('node/conflict', '不能从当前执行状态提交结果');
      const output = this.captureOutput(graph, subject, request.status, artifactReferences(request.artifacts));
      const at = this.now();
      const downstream = graph.downstream(subject);
      const nextNodeId = graph.nextStepNode(subject);
      const downstreamIds = graph.downstreamRefs(subject);
      const receipt = this.receipt(subject, request.status, downstream);
      this.stageOutcome(tx, graph, subject, transition, output, at, graph.room.lastEventSeq,
        { source: 'node_result', summary: request.summary, ...(request.notes === undefined ? {} : { notes: request.notes }) });
      tx.put('mailbox', {
        messageId: this.newId(), ...target, from: agent.agentId, to: 'orchestrator', kind: 'node_result', content: request.summary,
        status: 'completed', senderSessionId: agent.sessionId, senderTurn: subject.row.claimedTurn!,
        taskId: subject.id, taskVersion: version, attempt: subject.row.attempt, createdAt: at, completedAt: at,
        idempotencyKey: executionDigest(['node_result', target.runId, subject.id, version, request.attempt, request.status, requestDigest]),
        artifacts: output.artifacts, payload: { status: request.status, resultDigest: requestDigest, outputDigest: output.digest,
          payload: request.payload, ...(receipt.nextTaskId === undefined ? {} : { nextTaskId: receipt.nextTaskId }),
          ...(request.notes === undefined ? {} : { notes: request.notes }),
        },
      }, 'missing');
      graph.audit(tx, this.newId(), subject, agent.agentId, 'node_result', at,
        { status: request.status, attempt: request.attempt, taskVersion: version, resultDigest: requestDigest });
      if (request.status === 'completed') {
        if (agent.exitGate === 'user' && downstreamIds.length > 0) {
          this.deps.stageNodeApproval?.(tx, { scope: target, subjectType: subject.type, subjectId: subject.id,
            attempt: request.attempt, agentId: agent.agentId, outputDigest: output.digest,
            downstreamIds, now: at, ...(nextNodeId === undefined ? {} : { nextNodeId }),
          });
        }
        this.stageReconciliation(tx, target, subject.id);
      }
      this.stageProgress(tx, graph, subject, request.status === 'completed', false, at);
      output.save(tx, at);
      return receipt;
    });
  }

  /** 先查已提交账本。查无记录时，只有原执行者仍在对应执行中才可重新提交。 */
  lookupNodeResult(scope: TaskScope, actor: TaskActor, input: NodeResultInput): NodeResultLookup {
    const prepared = this.prepareResult(this.deps.ledger, scope, this.parseResult(input));
    const replay = this.findResult(prepared, actor);
    if (replay) return replay;
    this.requireReporter(prepared, actor);
    return { accepted: false, canResubmit: true };
  }

  /** 用户核验产物后直接完成，取消本次未决节点审批并保留原决定历史。 */
  async completeManually(scope: TaskScope, actor: TaskActor, input: ManualCompletionInput): Promise<CompletionReceipt> {
    if (actor.source !== 'user') throw new CompletionError('task/manual-completion-forbidden', '仅用户可以人工确认完成');
    const parsed = manualInput.safeParse(input);
    if (!parsed.success) throw new CompletionError('task/manual-completion-conflict', '人工完成须填写备注并确认产物');
    const request = parsed.data;
    const userId = actor.userId;
    const target = { ...scope };
    return this.deps.ledger.transaction(tx => {
      const graph = new ExecutionGraph(tx, target);
      graph.requireOpen();
      const subject = graph.require(request.taskId);
      const note = request.completionNote.trim();
      const changed = transitionTask(executionState(subject), { type: 'manual_complete', actor: 'user', note,
        artifactsConfirmed: request.artifactsConfirmed });
      if (!changed || (request.attempt !== undefined && request.attempt !== subject.row.attempt) ||
          (subject.type === 'pipeline_step' && !graph.dependenciesReleased(subject))) {
        throw new CompletionError('task/manual-completion-conflict', '仅当前待核验的执行可人工完成');
      }
      const previousRef = executionOutputRef(subject) ?? graph.checkpoint(subject)?.artifactRef;
      const refs = request.artifacts !== undefined ? artifactReferences(request.artifacts)
        : subject.type === 'task' && previousRef !== undefined ? [{ path: previousRef }] : [];
      const registered = registeredFiles(tx, graph.room.roomId, subject);
      const verified = request.artifacts === undefined || registered.length > 0
        ? readArchivedOutput(graph.room.configSnapshot.workingDirectory, subject, registered) : undefined;
      if (registered.length && (!verified || request.artifacts !== undefined &&
          (refs.length !== registered.length || !registered.every(row => refs.some(ref => ref.path === row.source || ref.path === row.historyPath))))) {
        throw invalidOutput('已登记的执行产物不可替换或已损坏，请返工');
      }
      const output = verified ?? this.captureOutput(graph, subject, 'completed', refs);
      const at = this.now();
      this.stageOutcome(tx, graph, subject, changed, output, at, Math.max(graph.room.lastEventSeq, request.lastEventSeq ?? 0),
        { source: 'manual', summary: note, notes: note });
      graph.audit(tx, this.newId(), subject, userId, 'manual_complete', at,
        { note, completionNote: note, attempt: subject.row.attempt });
      for (const approval of graph.approvals()) {
        if (!graph.ownsApproval(subject, approval)) continue;
        graph.removeApprovalBlock(tx, approval.approvalId, at);
        const status = transitionApproval(approval.status, { type: 'cancel' });
        if (!status) continue;
        tx.put('approvals', { ...approval, status, comment: '用户核验后人工完成本次执行', decidedBy: userId, decidedAt: at });
        graph.audit(tx, this.newId(), subject, userId, 'manual_complete/cancel-approval', at, {
          approvalId: approval.approvalId, attempt: subject.row.attempt, reason: 'manual_complete',
        });
      }
      this.stageReconciliation(tx, target, subject.id);
      this.stageProgress(tx, graph, subject, true, true, at);
      output.save(tx, at);
      return this.receipt(subject, 'completed', graph.downstream(subject));
    });
  }

  /** 上层确认交接放行后，可以单独复核先前已失效的下游结果。 */
  async reconcileRework(scope: TaskScope, taskId: string): Promise<void> {
    const target = { ...scope };
    await this.deps.ledger.transaction(tx => {
      const graph = new ExecutionGraph(tx, target);
      if (!graph.isOpen) return;
      const subject = graph.require(taskId);
      if (!graph.isReleased(subject)) return;
      this.stageReconciliation(tx, target, taskId);
      this.stageProgress(tx, graph, subject, true, false, this.now());
    });
  }

  private parseResult(input: NodeResultInput): NodeResultInput {
    const parsed = nodeInput.safeParse(input);
    if (!parsed.success) throw new CompletionError('node/invalid-input', '结果字段、合同版本或执行次数无效');
    return structuredClone(parsed.data);
  }

  private prepareResult(reader: LedgerReader, scope: TaskScope, request: NodeResultInput): PreparedResult {
    let graph: ExecutionGraph;
    try {
      graph = new ExecutionGraph(reader, scope);
    } catch (error) {
      if (!(error instanceof TaskError)) throw error;
      throw new CompletionError('node/conflict', '结果不属于当前房间的有效运行');
    }
    const subject = graph.get(request.taskId);
    if (!subject) throw new CompletionError('node/conflict', '执行对象不在当前运行或尚未发布');
    const version = request.taskVersion ?? (subject.type === 'pipeline_step' ? 1 : undefined);
    if (version === undefined) throw new CompletionError('node/version-conflict', '普通任务结果须携带合同版本');
    const artifacts = artifactReferences(request.artifacts).map(({ path, role }) => [path, role ?? null]);
    return { graph, subject, request, version, requestDigest: executionDigest([request.summary, artifacts, request.payload]) };
  }

  private findResult({ graph, subject, request, version, requestDigest }: PreparedResult, actor: TaskActor): NodeResultReplay | undefined {
    const prior = graph.reader.list('mailbox').find(row => row.roomId === graph.room.roomId && row.runId === graph.run.runId &&
      row.kind === 'node_result' && row.taskId === subject.id && row.taskVersion === version && row.attempt === request.attempt);
    if (!prior) return undefined;
    if (actor.source !== 'model' || actor.agentId !== prior.from) throw new CompletionError('node/not-assigned', '仅原上报成员可查回结果');
    if (prior.payload?.status !== request.status) throw new CompletionError('node/conflict', '本次执行已记录另一结果状态');
    if (prior.payload.resultDigest !== requestDigest) throw new CompletionError('node/result-mismatch', '重报内容与已记录的结果不同');
    const nextTaskId = prior.payload.nextTaskId;
    return { accepted: true, replay: true, originalResult: { accepted: true, taskId: subject.id, status: request.status,
      ...(typeof nextTaskId === 'string' ? { nextTaskId } : {}),
    } };
  }

  private requireReporter({ graph, subject, request, version }: PreparedResult, actor: TaskActor): AgentRecord {
    const agent = actor.source === 'model' ? graph.reader.get('agents', actor.agentId) : undefined;
    if (actor.source !== 'model' || agent?.roomId !== graph.room.roomId || agent.status !== 'active' ||
        agent.agentId !== graph.assignee(subject)) throw new CompletionError('node/not-assigned', '仅已绑定的执行者可以上报结果');
    if (version !== (subject.type === 'task' ? subject.row.taskVersion : 1)) {
      throw new CompletionError('node/version-conflict', '结果所用任务合同版本已失效');
    }
    if (subject.row.attempt !== request.attempt || !graph.isOpen) throw new CompletionError('node/conflict', '执行次数或运行状态已变化');
    if (subject.row.status !== 'running') throw new CompletionError('node/not-running', '该任务或工序尚未开工');
    if (!actor.senderTurn || actor.senderTurn !== subject.row.claimedTurn || graph.hasConcurrentStep(subject)) {
      throw new CompletionError('node/conflict', '结果回合或执行者的工序领取记录不符');
    }
    if (subject.type === 'pipeline_step' && !graph.dependenciesReleased(subject)) {
      throw new CompletionError('node/conflict', '前驱工序尚未全部放行');
    }
    return agent;
  }

  private receipt(subject: ExecutionSubject, status: NodeResultStatus, downstream: ExecutionSubject[]): CompletionReceipt {
    const nextTaskId = status === 'completed' && subject.type === 'pipeline_step' && downstream.length === 1 ? downstream[0]?.id : undefined;
    return { accepted: true, taskId: subject.id, status, ...(nextTaskId === undefined ? {} : { nextTaskId }) };
  }

  private stageOutcome(tx: LedgerTransaction, graph: ExecutionGraph, subject: ExecutionSubject, transition: TaskTransition,
    output: OutputEvidence, now: number, lastEventSeq: number,
    outcome: { source: 'node_result' | 'manual'; summary: string; notes?: string },
  ): void {
    const previous = graph.checkpoint(subject);
    const requested = transition.checkpoint;
    if (!requested) throw new CompletionError('node/conflict', '执行结果缺少检查点状态');
    let prior = previous?.status;
    // 从可信的执行状态补齐缺失的开工或待核验证据，再走共享的检查点守卫。
    if (outcome.source === 'node_result' && prior === undefined) prior = transitionCheckpoint(undefined, 'running');
    if (outcome.source === 'manual' && prior !== undefined && prior !== 'running' && prior !== 'needs_review') {
      prior = transitionCheckpoint(prior, 'needs_review') ?? prior;
    }
    const status = prior === requested && outcome.source === 'manual' ? requested : transitionCheckpoint(prior, requested);
    if (!status) throw new CompletionError('node/conflict', '检查点与当前执行状态不一致');
    const inputDigest = previous?.inputDigest ?? subject.row.inputDigest ?? graph.inputDigest(subject);
    const inputRef = previous?.inputRef ?? (subject.type === 'pipeline_step' ? subject.row.inputRef : undefined);
    const completion = transition.state.status === 'completed';
    const eventSeq = Math.max(lastEventSeq, previous?.lastEventSeq ?? 0, subject.type === 'pipeline_step' ? subject.row.lastEventSeq : 0);
    graph.write(tx, subject, { status: transition.state.status, outputDigest: output.digest,
      ...(inputDigest === undefined ? {} : { inputDigest }),
      ...(subject.type === 'pipeline_step' ? { lastEventSeq: eventSeq } : {}),
      ...(output.ref === undefined ? {} : subject.type === 'task' ? { artifactRef: output.ref } : { outputRef: output.ref }),
      ...(completion ? { completionSource: outcome.source } : {}),
      ...(outcome.source === 'manual' ? { completionNote: outcome.summary } : {}),
    }, now, ['reviewReason', 'pendingQuestionIds', 'waitingSince', ...(output.ref === undefined ? ['artifactRef', 'outputRef'] as const : [])]);
    tx.put('checkpoints', { checkpointId: previous?.checkpointId ?? this.newId(), runId: graph.run.runId, subjectType: subject.type,
      subjectId: subject.id, attempt: subject.row.attempt, status, lastEventSeq: eventSeq, createdAt: previous?.createdAt ?? now,
      outputDigest: output.digest, summary: outcome.summary, ...(inputDigest === undefined ? {} : { inputDigest }),
      ...(inputRef === undefined ? {} : { inputRef }), ...(output.ref === undefined ? {} : { artifactRef: output.ref }),
      ...(status === 'failed' ? { error: outcome.notes?.trim() || outcome.summary } : {}),
      ...(status === 'stopped' ? { stopReason: 'node_blocked' } : {}),
    }, previous ? undefined : 'missing');
  }

  /** 在调用方的账本事务中核对可复用的下游产物和已生效的放行证据。 */
  stageReconciliation(tx: LedgerTransaction, scope: TaskScope, taskId: string): void {
    const workspace = tx.get('rooms', scope.roomId)?.configSnapshot.workingDirectory;
    this.deps.tasks.reconcileDownstream(tx, scope, taskId, subject =>
      readArchivedOutput(workspace, subject, registeredFiles(tx, scope.roomId, subject)) !== undefined);
  }

  private stageProgress(tx: LedgerTransaction, graph: ExecutionGraph, subject: ExecutionSubject, completed: boolean,
    manual: boolean, now: number): void {
    const pending = graph.approvals().some(approval => approval.status === 'pending');
    const hasRunnableWork = graph.hasRunnableWork();
    const settled = manual && graph.isSettled() && !pending;
    const event = { hasRunnableWork: hasRunnableWork || settled,
      waitingOnlyForApprovals: pending && !hasRunnableWork && !graph.hasUnresolvedExecution() };
    const prior = graph.run.status;
    const progress = transitionRun(prior, { type: 'branch_progress', ...event }) ??
      ((hasRunnableWork || settled) && manual ? transitionRun(prior, { type: 'continue', ...event }) : undefined) ?? prior;
    // 其他叶子的模型结果仍要等协调器核对收轮回执，不能被最后一次人工完成提前结项。
    let status = progress;
    if (settled && !graph.hasModelLeaf()) status = transitionRun(progress, { type: 'finish', result: 'completed' }) ?? progress;
    else if (!hasRunnableWork && graph.waitingForPipelineReview()) status = transitionRun(progress, { type: 'require_review' }) ?? progress;
    const next = completed ? graph.nextUnreleasedStep(subject) : undefined;
    graph.recordProgress(tx, status, now, next, completed && subject.type === 'pipeline_step' && next === undefined);
  }

  private captureOutput(graph: ExecutionGraph, subject: ExecutionSubject, status: NodeResultStatus, refs: ArtifactReference[]): OutputEvidence {
    const archive = graph.room.configSnapshot.workingDirectory;
    if (subject.type === 'task' && refs.length === 0) return { digest: outputHash([], null), artifacts: [], save() {} };
    if (!archive) throw new ArtifactValidationError('node/artifact-outside-workspace', '房间没有可核验的工作区');
    const agentId = graph.assignee(subject);
    const member = agentId && graph.reader.get('agents', agentId);
    let workspace = archive;
    if (graph.room.configSnapshot.gitWorktrees) {
      if (!member || member.roomId !== graph.room.roomId) throw invalidOutput('无法核对产物所属成员');
      if (member.parentAgentId) workspace = requireTree({ workspace: archive, roomId: member.roomId, agentId: member.agentId });
    }
    let manifest: JsonObject | undefined;
    let validated: readonly ArtifactReference[];
    if (subject.type === 'pipeline_step') {
      const path = subject.node.outputContract.outputArtifactPath;
      const accepted = this.validator.validatePipeline({ workspace, runId: graph.run.runId, stepRunId: subject.id,
        nodeId: subject.node.nodeId, attempt: subject.row.attempt, status, artifacts: refs,
        ...(subject.node.outputSchema === undefined ? {} : { outputSchema: subject.node.outputSchema }),
        ...(typeof path === 'string' ? { outputArtifactPath: path } : {}),
      });
      const raw = readWorkspaceJson(resolve(realpathSync.native(workspace), accepted.outputRef));
      if (!jsonObject(raw)) throw invalidOutput('工序清单无法保存到执行历史');
      manifest = raw;
      validated = accepted.artifacts;
    } else {
      validated = this.validator.validateTask({ workspace, artifacts: refs }).artifacts;
    }
    const root = realpathSync.native(archive);
    const sourceRoot = realpathSync.native(workspace);
    const declared = Array.isArray(manifest?.artifacts) ? manifest.artifacts : [];
    const files = validated.map(({ path, role }, index) => {
      if (graph.room.configSnapshot.gitWorktrees && path.split('/').some(part => part.toLowerCase() === '.git')) {
        throw invalidOutput('禁止将 Git 管理文件作为产物');
      }
      const sourcePath = resolve(sourceRoot, path);
      const declaration = declared[index];
      const mime = jsonObject(declaration) && typeof declaration.mime === 'string' ? declaration.mime : undefined;
      const actual = fingerprintFile(sourcePath);
      if (jsonObject(declaration) && ((declaration.size !== undefined && declaration.size !== actual.size) ||
          (typeof declaration.sha256 === 'string' && declaration.sha256.toLowerCase() !== actual.sha256))) {
        throw invalidOutput('工序清单声明的产物大小或 SHA-256 与实际文件不一致');
      }
      return { source: path, sourcePath, ...actual,
        ...(role === undefined ? {} : { role }), ...(mime === undefined ? {} : { mime }) };
    }).sort((a, b) => a.source < b.source ? -1 : a.source === b.source ? 0 : 1);
    // 清单的时间与摘要用于留档。比较下游输入时只用文件内容、引用和结构化数据。
    const data = manifest !== undefined && Object.hasOwn(manifest, 'data') ? [manifest.data ?? null] : null;
    const digest = outputHash(files, data);
    const archiveId = manifest === undefined ? digest : executionDigest([digest, manifest]);
    const directory = `${historyDirectory(subject)}/${archiveId}`;
    const entries = files.map((file, index) => ({ ...file, path: `${directory}/files/${index}/${basename(file.source)}` }));
    const artifacts = entries.map(({ path, role }) => ({ path, ...(role === undefined ? {} : { role }) }));
    const manifestRef = `${directory}/manifest.json`;
    const manifestBytes = manifest && Buffer.from(JSON.stringify({ ...manifest, artifacts: entries.map(({ source, sourcePath, ...entry }) => entry) }));
    const ref = manifest === undefined ? artifacts[0]?.path : manifestRef;
    if (ref === undefined) throw invalidOutput('产物证据未生成可追溯引用');
    const indexRef = `${directory}/output.json`;
    const index = { data, artifacts: entries.map(({ size, sourcePath, ...entry }) => entry),
      ...(manifestBytes === undefined ? {} : { manifestHash: sha256(manifestBytes) }),
    };
    const content: ArchiveFile[] = entries.map(({ path, sourcePath, sha256 }) => ({ path, sourcePath, sha256 }));
    if (manifestBytes !== undefined) content.push({ path: manifestRef, bytes: manifestBytes, sha256: sha256(manifestBytes) });
    const indexBytes = Buffer.from(JSON.stringify(index));
    content.push({ path: indexRef, bytes: indexBytes, sha256: sha256(indexBytes) });
    return { digest, ref, artifacts, save: (tx, createdAt) => {
      saveOutput(root, directory, content);
      for (const { sourcePath, path, ...file } of entries) {
        const { roomId } = graph.room;
        const { runId, attempt } = subject.row;
        const artifactId = executionDigest(['artifact', roomId, runId, subject.type, subject.id, attempt, file.source]);
        const row: ArtifactRecord = { ...file, artifactId, roomId, runId, attempt, subjectType: subject.type,
          subjectId: subject.id, historyPath: path, createdAt };
        storeArtifact(root, row);
        tx.put('artifacts', row, 'missing');
      }
    } };
  }
}

function saveOutput(root: string, directory: string, files: readonly ArchiveFile[]): void {
  validateWriteScope(root, files.map(file => file.path));
  const destination = resolve(root, directory);
  const parent = dirname(destination);
  mkdirSync(parent, { recursive: true });
  if (realpathSync.native(parent) !== parent) throw invalidOutput('产物历史目录不能经过链接');
  // Windows 的 mkdtemp 需要扩展路径以支持深层工作区，账本仍记录相对路径。
  const staging = mkdtempSync(toNamespacedPath(resolve(parent, '.pending-')));
  try {
    for (const file of files) {
      const path = resolve(staging, file.path.slice(directory.length + 1));
      mkdirSync(dirname(path), { recursive: true });
      if ('sourcePath' in file) {
        copyFileSync(file.sourcePath, path, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
        if (fingerprintFile(path).sha256 !== file.sha256) throw invalidOutput('产物在核验过程中发生变化');
      } else {
        writeFileSync(path, file.bytes, { flag: 'wx', flush: true });
      }
    }
    try {
      renameSync(staging, toNamespacedPath(destination));
    } catch (cause) {
      // 结果未知时同一组文件可重用，不能覆盖已保存的历史证据。
      const entries = new ArtifactValidator().validateTask({ workspace: root, artifacts: files.map(({ path }) => ({ path })) }).artifacts;
      if (files.some((file, index) => entries[index]?.path !== file.path ||
          fingerprintFile(resolve(root, file.path)).sha256 !== file.sha256)) throw invalidOutput('同一次执行的产物存档不一致', cause);
    }
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

/** 派发与返工复核共用历史索引、清单、产物登记和内容对象校验。 */
export function verifyArchivedOutput(graph: ExecutionGraph, subject: ExecutionSubject): boolean {
  return readArchivedOutput(graph.room.configSnapshot.workingDirectory, subject,
    registeredFiles(graph.reader, graph.room.roomId, subject)) !== undefined;
}

function readArchivedOutput(workspace: string | undefined, subject: ExecutionSubject, rows: ArtifactRecord[], destination?: string): OutputEvidence | undefined {
  const { outputDigest } = subject.row;
  const ref = executionOutputRef(subject);
  if (ref === undefined) return !rows.length && subject.type === 'task' && outputDigest === outputHash([], null)
    ? { digest: outputDigest, artifacts: [], save() {} } : undefined;
  if (!workspace || !outputDigest || !/^[0-9a-f]{64}$/.test(outputDigest)) return undefined;
  try {
    const history = historyDirectory(subject);
    const directory = subject.type === 'pipeline_step' ? ref.slice(0, ref.lastIndexOf('/')) : `${history}/${outputDigest}`;
    if (subject.type === 'pipeline_step' && (!directory.startsWith(`${history}/`) ||
        !/^[0-9a-f]{64}$/.test(directory.slice(history.length + 1)))) return undefined;
    const indexRef = `${directory}/output.json`;
    const validator = new ArtifactValidator();
    const resolveExact = (paths: string[]) => validator.validateTask({ workspace, artifacts: paths.map(path => ({ path })) })
      .artifacts.every((reference, i) => reference.path === paths[i]);
    if (!resolveExact([indexRef, ref])) return undefined;
    const root = realpathSync.native(workspace);
    const index = outputIndex.parse(readWorkspaceJson(resolve(root, indexRef)));
    const paths = index.artifacts.map(artifact => artifact.path);
    if (paths.some(path => !path.startsWith(`${directory}/files/`)) || !resolveExact(paths)) return undefined;
    if (subject.type === 'pipeline_step' ? ref !== `${directory}/manifest.json` ||
        index.manifestHash !== fingerprintFile(resolve(root, ref)).sha256 : ref !== paths[0]) return undefined;
    if (outputDigest !== outputHash(index.artifacts, index.data)) return undefined;
    if (rows.length) {
      const byPath = new Map(rows.map(row => [row.historyPath, row]));
      if (rows.length !== paths.length || index.artifacts.some(file => {
        const row = byPath.get(file.path);
        return !row || row.source !== file.source || row.sha256 !== file.sha256 || row.role !== file.role ||
          row.mime !== file.mime || verifyArtifactSync(root, row) !== 'verified';
      })) return undefined;
    } else if (index.artifacts.some(file => file.sha256 !== fingerprintFile(resolve(root, file.path)).sha256)) return undefined;
    if (destination) {
      const files: ArchiveFile[] = index.artifacts.map(file => ({ path: file.path, sourcePath: resolve(root, file.path), sha256: file.sha256 }));
      if (subject.type === 'pipeline_step') files.push({ path: ref, sourcePath: resolve(root, ref), sha256: index.manifestHash! });
      saveOutput(destination, directory, files);
    }
    return { digest: outputDigest, ref, artifacts: artifactReferences(index.artifacts), save() {} };
  } catch {
    return undefined;
  }
}

/** 只投放直接上游的已发布历史文件，保持清单中的相对路径，不复制工作区的其他内容。 */
export function deliverTreeInputs(graph: ExecutionGraph, subject: ExecutionSubject, agent: AgentRecord): void {
  const { workingDirectory: workspace, gitWorktrees } = graph.room.configSnapshot;
  if (!gitWorktrees || !agent.parentAgentId) return;
  if (!workspace || agent.roomId !== graph.room.roomId || graph.assignee(subject) !== agent.agentId) throw invalidOutput('工作树成员不一致');
  const ids = graph.dependencyIds(subject);
  if (!ids.length) return;
  const destination = requireTree({ workspace, roomId: agent.roomId, agentId: agent.agentId });
  for (const id of ids) {
    const prior = id && graph.get(id);
    if (!prior || !graph.isReleased(prior)) throw invalidOutput('上游尚未放行');
    if (!executionOutputRef(prior)) continue;
    const rows = registeredFiles(graph.reader, graph.room.roomId, prior);
    if (!readArchivedOutput(workspace, prior, rows, destination)) throw invalidOutput('无法向工作树交付上游产物');
  }
}
