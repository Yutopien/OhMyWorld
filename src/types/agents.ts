import {
  budget, budgetTrackingFields, exitGate, exitGateConfig, modelParameterFields, modelReferenceFields,
  promptProfile, tools,
} from './configuration';
import { boolean, defineTable, listOf, nonblank, oneOf, shape } from './schema';
import type { Infer } from './schema';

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
  ...modelParameterFields,
  exitGateConfig,
  currentTaskId: nonblank,
  budget,
  ...budgetTrackingFields,
}), agent => agent.lifecycle !== 'temporary' || !agent.inRoster);

export type AgentRecord = Infer<typeof agentSchema.is>;
