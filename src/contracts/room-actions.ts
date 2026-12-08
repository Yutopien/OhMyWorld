import type { AgentRecord, BudgetConfig, JsonObject, JsonValue, ModelReference, PipelineDefinition, RoomConfigSnapshot } from '../types';
import type { RoomApprovalFilter, RoomApprovalView, RoomReadView, RoomReportDetailView, RoomTimelineEventView } from './room-views';

/** 由网页发送的请求标识；用户、工作区和原生成员身份由 Host 核验。 */
export const ROOM_HOST_PATH = '/api/multiagent-room';
export type RoomTemplateKind = 'role' | 'organization' | 'pipeline';
export type ReportingStyle = 'milestone' | 'fully-automatic' | 'live-stream';
export type RoomTemplateSelection = {
  organizationTemplateId?: string;
  pipelineTemplateId?: string;
  agentBindings?: Record<string, string>;
  reportingStyle?: ReportingStyle;
};

export interface RoomCreateSettings {
  mode: 'roundtable' | 'supervisor' | 'pipeline';
  title?: string;
  model: ModelReference;
  budget: BudgetConfig;
  rootBudget?: BudgetConfig;
  selection?: RoomTemplateSelection;
  config?: Pick<RoomConfigSnapshot, 'executionMode' | 'maxDepth' | 'maxMembers' | 'maxRounds' |
    'summarizationModel' | 'retryLimit' | 'reworkLimit' | 'timeoutMinutes'>;
  deliveryPolicy?: 'conservative' | 'responsive';
}

export interface MemberCreateSettings extends Partial<ModelReference> {
  name: string;
  parentAgentId?: string;
  roleTemplateId?: string;
  rolePrompt?: string;
  tools?: string[] | NonNullable<AgentRecord['tools']>;
  skills?: string[];
  budgetTokens?: number;
}

export type MemberConfigSettings = Partial<Pick<AgentRecord, 'skills' | 'tools'>> & {
  model?: ModelReference;
  roleTemplateId?: string;
  rolePrompt?: string;
  budget?: BudgetConfig | null;
};

type TaskDraft = {
  parentTaskId?: string;
  title: string;
  objective: string;
  acceptance: string[];
  assigneeId?: string;
  execution: 'existing-member' | 'temporary-agent';
  temporaryRoleTemplateId?: string;
  temporaryRolePrompt?: string;
  writeScope: string[];
  dependsOn: string[];
  priority: 'normal' | 'high' | 'low';
};

type TaskUpdate = {
  taskId: string;
  taskVersion: number;
  assigneeId?: string;
  acceptance?: string[];
  writeScope?: string[];
  status?: 'cancelled';
};

type ManualCompletion = {
  taskId: string;
  completionNote: string;
  artifactsConfirmed: boolean;
  artifacts?: { path: string; role?: string }[];
  lastEventSeq?: number;
  attempt?: number;
};
export type RoomRecoveryCommand =
  | { type: 'continue'; subjectId?: string }
  | { type: 'retry'; subjectId: string; attempt: number; verified?: boolean }
  | { type: 'skip'; subjectId: string; verified?: boolean }
  | { type: 'complete'; input: ManualCompletion; verified?: boolean }
  | { type: 'resume_message' | 'discard_message'; messageId: string };

/** 操作只接受可序列化业务字段，标识的归属由 Host 守卫验证。 */
export type RoomAction =
  | { type: 'create'; settings: RoomCreateSettings }
  | { type: 'rename'; title: string }
  | { type: 'display'; memberId?: string; visible?: boolean; onlyRoot?: boolean }
  | { type: 'settings'; executionMode?: 'approval-required' | 'autonomous'; deliveryPolicy?: 'conservative' | 'responsive'; maxRounds?: number }
  | { type: 'createTask'; runId: string; input: TaskDraft }
  | { type: 'updateTask'; runId: string; input: TaskUpdate }
  | { type: 'rework'; runId: string; taskId: string; attempt: number; reason: string }
  | { type: 'createMember'; input: MemberCreateSettings }
  | ({ type: 'removeMember'; agentId: string } & ({ mode: 'terminate' } | { mode: 'reassign'; reassignToAgentId: string }))
  | { type: 'configureMember'; agentId: string; input: MemberConfigSettings }
  | { type: 'exitGate'; agentId: string; exitGate: 'none' | 'user' }
  | { type: 'approve' | 'reject'; runId: string; approvalId: string; comment?: string }
  | { type: 'openReport' | 'markReportRead'; reportId: string }
  | { type: 'recover'; runId: string; action: RoomRecoveryCommand }
  | { type: 'terminateRun'; runId: string }
  | { type: 'stopMember' | 'clearQueue' | 'archiveMember' | 'restoreMember'; agentId: string }
  | { type: 'terminateAll' | 'archiveRoom' | 'restoreRoom' }
  | { type: 'acknowledgeBudget' | 'stopForBudget'; agentId?: string }
  | { type: 'raiseBudget'; agentId?: string; limit: number }
  | { type: 'chat' | 'steer'; agentId: string; text: string }
  | { type: 'reselectTemplates'; selection: RoomTemplateSelection }
  | { type: 'saveTemplate'; input: JsonObject; expectedVersion?: number }
  | { type: 'confirmTemplate'; input: JsonObject; confirmed: boolean; expectedVersion?: number }
  | { type: 'deleteTemplate'; kind: RoomTemplateKind; templateId: string; expectedVersion: number }
  | { type: 'saveOrganization'; templateId: string; name: string; expectedVersion?: number }
  | { type: 'savePipeline'; definition: PipelineDefinition; pipelineId?: string }
  | { type: 'startPipeline'; pipelineId: string; params?: JsonObject };

export type RoomQuery =
  | { type: 'room' | 'timeline' | 'models' }
  | { type: 'approvals'; filter?: RoomApprovalFilter }
  | { type: 'report'; reportId: string }
  | { type: 'templates'; kind?: RoomTemplateKind }
  | { type: 'memberSettings'; agentId: string };

export interface RoomChangeCursor { generation: string; version: number }

/** 轮询已提交变更。Host 重启或序号前进时客户端刷新当前房间。 */
export interface RoomChangePoll { cursor: RoomChangeCursor; changed: boolean }

export type RoomHostRequest = { roomId: string } & (
  | { operation: 'query'; query: RoomQuery }
  | { operation: 'action'; action: RoomAction }
  | { operation: 'changes'; cursor?: RoomChangeCursor }
);

export type RoomQueryValue = RoomReadView | readonly RoomTimelineEventView[] | readonly RoomApprovalView[] |
  RoomReportDetailView | JsonValue;

/** 成功和业务失败使用同一传输形状，错误保留原业务代码。 */
export type RoomHostResult<Value> = { ok: true; value: Value } | { ok: false; error: { code: string; message: string } };
