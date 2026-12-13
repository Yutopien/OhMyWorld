import { deliverTreeInputs } from '../domain/CompletionWriter';
import { ArtifactValidationError, ArtifactValidator, ExecutionGraph, TaskError } from '../domain';
import type { LedgerReader } from '../storage';
import { TopologyEngine, toTopologyPipeline } from '../topology';
import type { ConsensusSnapshot, DeliveryPlan, TopologyEvent, TopologyFacts } from '../topology';
import type { AgentRecord, MailboxRecord } from '../types';
import type { RoomEventLogView } from '../views';
import { formatConsensusPrompt } from './roundtable-consensus';

/** 投递路由读取已提交的账本、当前事件引用和圆桌共享快照。 */
export interface DeliveryContextOptions {
  readonly ledger: LedgerReader;
  readonly events: Pick<RoomEventLogView, 'deliveryEvent'>;
  readonly snapshotFor?: (member: AgentRecord) => ConsensusSnapshot | undefined;
  readonly onError?: (error: unknown) => void;
}

/** 用同一拓扑入口为当前收件人生成投递计划，并把本次正文与允许的产物送入原生 Inbox。 */
export class DeliveryContext {
  private readonly artifacts = new ArtifactValidator();

  constructor(private readonly options: DeliveryContextOptions) {}

  /** 按已提交的收件人、任务版本和 attempt 路由本次投递；历史正文由原有会话持有。 */
  planFor(message: MailboxRecord): DeliveryPlan | undefined {
    const { ledger, events } = this.options;
    const room = ledger.get('rooms', message.roomId);
    const member = message.targetId && ledger.get('agents', message.targetId);
    if (!room || room.mode === 'debate' || !member || member.roomId !== room.roomId) return undefined;
    const event = events.deliveryEvent(room.roomId, message.messageId, member.agentId);
    if (!event) return undefined;

    const eventType: TopologyEvent['eventType'] = event.eventType === 'report' ? 'report' :
      event.eventType === 'system_notice' ? 'system' : 'message';
    const report = eventType === 'report' ? ledger.get('reports', message.messageId) : undefined;
    const assignment = this.assignmentGraph(message, member);
    const facts = assignment ? this.assignmentFacts(assignment.graph, assignment.taskId) : {};
    const deliveryEvents: TopologyEvent[] = [{
      eventSeq: event.eventSeq, eventType, actor: event.actor, target: member.agentId, contentRef: event.sourceId,
    }];
    const plan = room.mode === 'roundtable' ? this.roundtablePlan(member, deliveryEvents) :
      new TopologyEngine(room.mode).filterContext(member.agentId, {
        ...facts, events: deliveryEvents, ...(report?.roomId === room.roomId ? { reports: [report] } : {}),
      });
    const manifests = plan.manifests ?? (plan.manifest ? [plan.manifest] : []);
    const upstreamFiles = assignment ? manifests.flatMap(ref => this.pipelineFiles(assignment.graph, ref, facts)) : [];
    const artifacts = new Map(plan.artifacts.map(file => [file.path, file]));
    for (const file of [...upstreamFiles, ...(message.artifacts ?? [])]) artifacts.set(file.path, file);
    return { ...plan, artifacts: [...artifacts.values()] };
  }

  /** 保留已授权消息正文；共识快照由现有 L3 前缀读取同一来源。 */
  buildContext(message: MailboxRecord): string {
    if (message.kind === 'task_assign' && message.targetId && this.options.ledger.get('rooms', message.roomId)?.configSnapshot.gitWorktrees) {
      const agent = this.options.ledger.get('agents', message.targetId);
      const assignment = agent && this.assignmentGraph(message, agent);
      if (agent && assignment) deliverTreeInputs(assignment.graph, assignment.graph.get(assignment.taskId)!, agent);
    }
    const plan = this.planFor(message);
    const selected = plan?.messages.some(reference => reference.contentRef === message.messageId);
    const body = message.content;
    if (!plan || !selected) return body;
    const sender = message.kind === 'question' ? this.options.ledger.get('agents', message.from) : undefined;
    const reply = sender?.lifecycle === 'temporary' && sender.roomId === message.roomId
      ? `请用 room_message 向 ${sender.agentId} 发送 notice 回复，correlationId 填写 ${message.messageId}。` : '';
    const { task, manifest, manifests, artifacts } = plan;
    const context = task || manifest || manifests || artifacts.length > 0 ? JSON.stringify({
      ...(task === undefined ? {} : { task }),
      ...(manifest === undefined ? {} : { upstreamManifest: manifest }),
      ...(manifests === undefined ? {} : { upstreamManifests: manifests }),
      ...(artifacts.length === 0 ? {} : { artifacts }),
    }) : '';
    return [body, reply, context].filter(Boolean).join('\n\n');
  }

  /** 从投递计划读取同一份三栏快照，作为每次请求的 L3 前缀。 */
  roundtablePrompt(member: AgentRecord): string {
    if (this.options.ledger.get('rooms', member.roomId)?.mode !== 'roundtable') return '';
    return formatConsensusPrompt(this.roundtablePlan(member, []).snapshot);
  }

  private roundtablePlan(member: AgentRecord, events: readonly TopologyEvent[]): DeliveryPlan {
    const snapshot = this.options.snapshotFor?.(member);
    return new TopologyEngine('roundtable').filterContext(member.agentId, {
      events, ...(snapshot === undefined ? {} : { snapshot }),
    });
  }

  private assignmentGraph(message: MailboxRecord, member: AgentRecord): { graph: ExecutionGraph; taskId: string } | undefined {
    const { kind, runId, taskId, taskVersion, roomId, payload } = message;
    if (kind !== 'task_assign' || !runId || !taskId) return undefined;
    try {
      const graph = new ExecutionGraph(this.options.ledger, { roomId, runId });
      const subject = graph.get(taskId);
      const version = subject?.type === 'task' ? subject.row.taskVersion : 1;
      if (subject && graph.isOpen && graph.assignee(subject) === member.agentId && version === taskVersion &&
          subject.row.attempt === (payload?.executionAttempt ?? 1) &&
          ['assigned', 'ready', 'running'].includes(subject.row.status) && graph.dependenciesReleased(subject)) return { graph, taskId };
    } catch (error) {
      if (!(error instanceof TaskError)) throw error;
      this.options.onError?.(error);
    }
    return undefined;
  }

  private assignmentFacts(graph: ExecutionGraph, taskId: string): TopologyFacts {
    if (graph.pipeline) {
      const steps = graph.reader.list('pipeline_steps').flatMap(row => {
        if (row.runId !== graph.run.runId) return [];
        const step = graph.get(row.stepRunId);
        if (step?.type !== 'pipeline_step') return [];
        const { outputRef, ...progress } = step.row;
        return [outputRef !== undefined && graph.isReleased(step) ? { ...progress, outputRef } : progress];
      });
      return { steps, currentStepId: taskId, pipeline: toTopologyPipeline(graph.pipeline.definition) };
    }
    const tasks = graph.reader.list('tasks').flatMap(row => {
      if (row.roomId !== graph.room.roomId || row.runId !== graph.run.runId) return [];
      const task = graph.get(row.taskId);
      return task?.type === 'task' && (task.id === taskId || graph.isReleased(task)) ? [task.row] : [];
    });
    return { tasks };
  }

  private pipelineFiles(graph: ExecutionGraph, manifest: string, facts: TopologyFacts) {
    const workspace = graph.room.configSnapshot.workingDirectory;
    const step = facts.steps?.find(row => row.outputRef === manifest);
    if (!workspace || !step) return [];
    try {
      return this.artifacts.readPipelineOutput({ ...step, workspace, runId: graph.run.runId }, manifest).artifacts;
    } catch (error) {
      if (!(error instanceof ArtifactValidationError)) throw error;
      this.options.onError?.(error);
      return [];
    }
  }
}
