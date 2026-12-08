import type {
  ArtifactReference, DeliveryPlan, DeliveryTask, MessageOutcome, SpeakerDecision, TopologyAgent, TopologyConfig,
  TopologyContext, TopologyFacts, TopologyIncomingMessage, TopologyInitResult, TopologyResult, TopologyResultSummary,
  TopologyStats, TopologyStrategy, TopologyTask,
} from '../TopologyEngine';

const SETTLED: readonly TopologyTask['status'][] = ['completed', 'failed', 'cancelled', 'skipped'];
const RUNNABLE: readonly TopologyTask['status'][] = ['assigned', 'ready'];
const PRIORITY_RANK: Readonly<Record<NonNullable<TopologyTask['priority']>, number>> = { high: 2, normal: 1, low: 0 };

function activeResident(agent: TopologyAgent): boolean {
  return agent.lifecycle === 'resident' && agent.inRoster && agent.status === 'active';
}

function isSettled(status: TopologyTask['status']): boolean {
  return SETTLED.includes(status);
}

function dependenciesSatisfied(task: TopologyTask, byId: ReadonlyMap<string, TopologyTask>): boolean {
  return task.dependsOn.every(id => {
    const dependency = byId.get(id);
    return dependency !== undefined && (dependency.status === 'completed' || dependency.status === 'skipped');
  });
}

function scopeOverlaps(scope: readonly string[], busy: readonly (readonly string[])[]): boolean {
  if (scope.length === 0) return false;
  return busy.some(other => scope.some(path => other.includes(path)));
}

function summarize(results: readonly TopologyResult[]): TopologyResultSummary {
  const artifacts: ArtifactReference[] = [];
  const outputRefs: string[] = [];
  let completed = 0;
  let failed = 0;
  for (const result of results) {
    if (result.status === 'completed') completed += 1;
    if (result.status === 'failed' || result.status === 'blocked') failed += 1;
    for (const artifact of result.artifacts ?? []) artifacts.push(artifact);
    if (result.outputRef) outputRefs.push(result.outputRef);
  }
  return { completed, failed, artifacts, outputRefs, summary: `共 ${results.length} 项结果，完成 ${completed} 项，失败 ${failed} 项。` };
}

/**
 * 主管-专员：按已授权负责人、依赖完成情况和节点审批状态挑可做任务；
 * 同一写范围串行，只读任务可并行，等待审批的常驻执行者暂停接新任务。
 */
export class SupervisorStrategy implements TopologyStrategy {
  readonly mode = 'supervisor' as const;

  init(agents: readonly TopologyAgent[], _config: TopologyConfig): TopologyInitResult {
    return { mode: this.mode, participants: agents.filter(activeResident).map(agent => agent.agentId) };
  }

  /** 返回本次可以并行启动的任务编号；写范围互斥的任务只保留最早一个。 */
  selectRunnableTasks(context: TopologyContext): readonly string[] {
    const activeIds = new Set((context.agents ?? []).filter(activeResident).map(agent => agent.agentId));
    const tasks = context.tasks ?? [];
    const byId = new Map(tasks.map(task => [task.taskId, task]));
    const paused = new Set((context.approvals ?? [])
      .filter(approval => approval.gateType === 'node_exit' && approval.status === 'pending')
      .map(approval => approval.subjectId));
    const candidates = tasks
      .filter(task => task.assigneeId !== undefined && activeIds.has(task.assigneeId) && RUNNABLE.includes(task.status) &&
        (task.blockedByApprovalIds?.length ?? 0) === 0 && !paused.has(task.assigneeId) &&
        dependenciesSatisfied(task, byId))
      .sort((left, right) => PRIORITY_RANK[right.priority ?? 'normal'] - PRIORITY_RANK[left.priority ?? 'normal']);

    const selected: string[] = [];
    const busyScopes: string[][] = tasks.filter(task => task.status === 'running').map(task => [...task.writeScope]);
    for (const task of candidates) {
      if (scopeOverlaps(task.writeScope, busyScopes)) continue;
      selected.push(task.taskId);
      if (task.writeScope.length > 0) busyScopes.push([...task.writeScope]);
    }
    return selected;
  }

  selectNextSpeaker(context: TopologyContext): SpeakerDecision {
    const runnable = this.selectRunnableTasks(context);
    const firstId = runnable[0];
    if (firstId === undefined) {
      const hasPaused = (context.approvals ?? []).some(approval => approval.gateType === 'node_exit' && approval.status === 'pending');
      return { agentId: null, reason: hasPaused ? 'awaiting_approval' : 'no_runnable_task' };
    }
    const task = (context.tasks ?? []).find(item => item.taskId === firstId);
    return { agentId: task?.assigneeId ?? null, reason: 'task', taskId: firstId };
  }

  filterContext(agentId: string, facts: TopologyFacts): DeliveryPlan {
    const tasks = facts.tasks ?? [];
    const byId = new Map(tasks.map(task => [task.taskId, task]));
    const own = tasks
      .filter(task => task.assigneeId === agentId && !isSettled(task.status))
      .sort((left, right) => (left.status === 'running' ? -1 : 0) - (right.status === 'running' ? -1 : 0));
    const current = own[0];

    const artifacts: ArtifactReference[] = [];
    if (current) {
      const visited = new Set<string>();
      const collect = (task: TopologyTask): void => {
        for (const dependencyId of task.dependsOn) {
          if (visited.has(dependencyId)) continue;
          visited.add(dependencyId);
          const dependency = byId.get(dependencyId);
          if (!dependency) continue;
          if (dependency.artifactRef) artifacts.push({ path: dependency.artifactRef, role: 'upstream' });
          collect(dependency);
        }
      };
      collect(current);
    }

    const messages = (facts.events ?? [])
      .filter(event => event.target === agentId && (event.eventType === 'message' || event.eventType === 'system'))
      .map(event => ({
        eventSeq: event.eventSeq,
        kind: event.eventType === 'system' ? 'system_notice' as const : 'message' as const,
        ...(event.contentRef === undefined ? {} : { contentRef: event.contentRef }),
      }));

    const reports = (facts.reports ?? []).filter(report => report.toAgentId === agentId);
    const task: DeliveryTask | undefined = current === undefined ? undefined : {
      subjectId: current.taskId,
      title: current.title ?? current.taskId,
      objective: current.objective ?? '',
      status: current.status,
      attempt: current.attempt,
      writeScope: current.writeScope,
      acceptance: current.acceptance ?? [],
    };
    return {
      messages,
      artifacts,
      ...(task === undefined ? {} : { task }),
      reports,
    };
  }

  onMessage(message: TopologyIncomingMessage): MessageOutcome {
    if (message.kind === 'node_result' && message.taskId !== undefined) {
      if (message.status === 'completed') {
        return { subjectId: message.taskId, state: 'completed', next: 'dispatch' };
      }
      if (message.status === 'failed' || message.status === 'blocked') {
        return { subjectId: message.taskId, state: message.status, next: 'wait' };
      }
    }
    return { next: 'none' };
  }

  shouldTerminate(stats: TopologyStats): boolean {
    if (stats.runStatus === 'cancelled') return true;
    const tasks = stats.tasks ?? [];
    // 失败、阻塞和待核验都还要处置，不能当成整场正常结束。
    return tasks.length > 0 && tasks.every(task => task.status === 'completed' || task.status === 'skipped');
  }

  onFinish(results: readonly TopologyResult[]): TopologyResultSummary {
    return summarize(results);
  }
}
