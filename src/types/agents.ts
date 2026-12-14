import {
  budget, budgetTrackingFields, exitGate, exitGateConfig, modelParameterFields, modelReferenceFields,
  promptProfile, tools,
} from './configuration';
import { boolean, defineTable, listOf, nonblank, oneOf, positiveInteger, shape, text, timestamp } from './schema';
import type { Infer } from './schema';
import type { TaskRecord } from './tasks';

/** 成员档案状态与从运行事实派生的界面活动分开。 */
export const AGENT_STATUSES = ['creating', 'active', 'archived', 'orphaned'] as const;

/** 主控省略 parentAgentId，临时成员通过 lifecycle 和 inRoster 标识。 */
export const agentSchema = defineTable('agentId', shape({
  agentId: nonblank,
  roomId: nonblank,
  sessionId: nonblank,
  name: nonblank,
  role: nonblank,
  lifecycle: oneOf(['resident', 'temporary']),
  inRoster: boolean,
  status: oneOf(AGENT_STATUSES),
  promptProfile,
  ...modelReferenceFields,
  tools,
  skills: listOf(nonblank),
  exitGate,
}, {
  parentAgentId: nonblank,
  promptHistory: listOf(shape({ version: positiveInteger, rolePrompt: text }, {
    createdAt: timestamp, restoredFrom: positiveInteger,
  })),
  presetId: nonblank,
  pluginTemplateId: nonblank,
  ...modelParameterFields,
  exitGateConfig,
  currentTaskId: nonblank,
  budget,
  ...budgetTrackingFields,
}), agent => {
  if (agent.lifecycle === 'temporary' && agent.inRoster) return false;
  const history = agent.promptHistory;
  if (history) {
    if (history.at(-1)?.rolePrompt !== (agent.promptProfile.rolePrompt ?? '')) return false;
    if (history.some(({ version, restoredFrom, rolePrompt }, index) => version !== index + 1 ||
      (restoredFrom !== undefined && (restoredFrom >= version || history[restoredFrom - 1]?.rolePrompt !== rolePrompt)))) return false;
  }
  if (agent.presetId === undefined && agent.pluginTemplateId === undefined) return true;
  return agent.lifecycle === 'resident' && agent.parentAgentId !== undefined && agent.sessionId !== agent.roomId &&
    agent.presetId !== undefined && agent.pluginTemplateId !== undefined;
});

export type AgentRecord = Infer<typeof agentSchema.is>;

/** 核对点对点投递的档案与任务绑定，创建中和失联的目标交给调用方分流。 */
export function isDeliveryEligible(member: AgentRecord, task?: TaskRecord): boolean {
  if (member.status === 'archived') return false;
  if (member.lifecycle === 'resident') return member.inRoster;
  return task !== undefined && task.taskId === member.currentTaskId && task.roomId === member.roomId &&
    task.execution === 'temporary-agent' &&
    (task.assigneeId === member.agentId || (member.status === 'creating' && task.assigneeId === undefined)) &&
    !['completed', 'failed', 'cancelled', 'skipped', 'invalidated'].includes(task.status);
}
