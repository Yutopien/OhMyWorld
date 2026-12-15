import type { AgentRecord, BudgetConfig, JsonObject, JsonValue, ModelReference, PipelineDefinition, RoomConfigSnapshot } from '../types';
import type { RoomDashboardEntry } from './room-dashboard';
import type { RoomApprovalFilter, RoomApprovalView, RoomReadView, RoomReportDetailView, RoomTimelineEventView } from './room-views';

/** 由网页发送的请求标识；用户、工作区和原生成员身份由 Host 核验。 */
export const ROOM_HOST_PATH = '/api/multiagent-room';
export type RoomTemplateKind = 'role' | 'organization' | 'pipeline' | 'plugin';
export type TemplateKey = { kind: RoomTemplateKind; templateId: string };
export type ReportingStyle = 'milestone' | 'fully-automatic' | 'live-stream';
export type RoomTemplateSelection = {
  organizationTemplateId?: string;
  pipelineTemplateId?: string;
  agentBindings?: Record<string, string>;
  reportingStyle?: ReportingStyle;
};

/** 建房时可指定的成员、重试、返工和节点超时限制。 */
export type RoomAdvancedSettings = Pick<RoomConfigSnapshot, 'maxDepth' | 'maxMembers' | 'retryLimit' | 'reworkLimit' | 'timeoutMinutes'>;

/** 只更新请求中提供的字段，成员上限为 null 时恢复为不限。 */
export type RoomAdvancedSettingsPatch = Omit<RoomAdvancedSettings, 'maxMembers'> & { maxMembers?: number | null };

export interface RoomCreateSettings {
  mode: 'roundtable' | 'supervisor' | 'pipeline' | 'debate';
  debate?: NonNullable<RoomConfigSnapshot['debate']>;
  title?: string;
  model: ModelReference;
  budget?: BudgetConfig;
  rootBudget?: BudgetConfig;
  selection?: RoomTemplateSelection;
  config?: Pick<RoomConfigSnapshot, 'gitWorktrees' | 'executionMode' | 'maxRounds' | 'roundtableStrategy' | 'summarizationModel'> & RoomAdvancedSettings;
  deliveryPolicy?: 'conservative' | 'responsive';
}

export interface MemberCreateSettings extends Partial<ModelReference> {
  pluginTemplateId?: string;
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
  expectedPromptVersion?: number;
  restorePromptVersion?: number;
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
  | ({ type: 'settings'; executionMode?: 'approval-required' | 'autonomous'; deliveryPolicy?: 'conservative' | 'responsive'; maxRounds?: number;
    /** 圆桌主持人是否参与轮转发言。 */
    hostParticipates?: boolean;
    /** 圆桌摘要模型引用，传 null 恢复使用房间模型。 */
    summarizationModel?: ModelReference | null;
  } & RoomAdvancedSettingsPatch)
  | { type: 'debateDecision'; decision: 'pro' | 'con' | 'draw' | 'stop' | 'retry'; version: number;
      basis?: import('../types/debate').VerdictBasis }
  | { type: 'roundtableDecision'; decision: 'continue' | 'finish' }
  | { type: 'createTask'; runId: string; input: TaskDraft }
  | { type: 'updateTask'; runId: string; input: TaskUpdate }
  | { type: 'rework'; runId: string; taskId: string; attempt: number; reason: string }
  | { type: 'createMember'; input: MemberCreateSettings }
  | ({ type: 'removeMember'; agentId: string } & ({ mode: 'terminate' } | { mode: 'reassign'; reassignToAgentId: string }))
  | { type: 'configureMember'; agentId: string; input: MemberConfigSettings }
  | { type: 'experiment'; agentId: string; stepId: string; expectedPromptVersion: number; prompts: string[] }
  | { type: 'exitGate'; agentId: string; exitGate: 'none' | 'user' }
  | { type: 'approve' | 'reject'; runId: string; approvalId: string; comment?: string }
  | { type: 'retryPlanMaterialization'; runId: string; planId: string }
  | { type: 'openReport' | 'markReportRead'; reportId: string }
  | { type: 'recover'; runId: string; action: RoomRecoveryCommand }
  | { type: 'terminateRun'; runId: string }
  | { type: 'commitTree'; agentId: string; fingerprint: string; message: string; confirm: true }
  | { type: 'mergeTree'; agentId: string; fingerprint: string; confirm: true }
  | { type: 'stopMember' | 'clearQueue' | 'archiveMember' | 'restoreMember'; agentId: string }
  | { type: 'terminateAll' | 'archiveRoom' | 'restoreRoom' }
  | { type: 'acknowledgeBudget' | 'stopForBudget'; agentId?: string }
  | { type: 'raiseBudget'; agentId?: string; limit: number }
  | { type: 'chat' | 'steer'; agentId: string; text: string }
  | { type: 'reselectTemplates'; selection: RoomTemplateSelection }
  | { type: 'importTemplates'; bundle: JsonObject; fingerprint: string; confirmed: true; replace: TemplateKey[] }
  | { type: 'saveTemplate'; input: JsonObject; expectedVersion?: number }
  | { type: 'confirmTemplate'; input: JsonObject; confirmed: boolean; expectedVersion?: number }
  | { type: 'deleteTemplate'; kind: RoomTemplateKind; templateId: string; expectedVersion: number }
  | { type: 'saveOrganization'; templateId: string; name: string; expectedVersion?: number }
  | { type: 'savePipeline'; definition: PipelineDefinition; pipelineId?: string }
  | { type: 'startPipeline'; pipelineId: string; params?: JsonObject };

/** 可供房间配置选择的 DSH 技能元数据，以及已有配置的失效状态。 */
export type RoomSkillOption = {
  name: string;
  description: string;
  whenToUse?: string;
  modelInvocable: boolean;
  installed: boolean;
};

export type ArtifactCheck = 'verified' | 'missing' | 'corrupt';

/** 按模式分组的短摘要，原文只通过单条引用返回。 */
export interface RoomMemory {
  sections: { title: string; entries: { ref: string; label: string; summary: string }[] }[];
}
/** 已完成房间、来源、权限及内容完整性核验的一条原文。 */
export interface RecalledMessage { ref: string; text: string }

export type RoomQuery =
  | { type: 'memory' }
  | { type: 'recall'; ref: string }
  | { type: 'artifacts' }
  | { type: 'treeMembers' }
  | { type: 'inspectTree'; agentId: string }
  | { type: 'verifyArtifact'; artifactId: string }
  | { type: 'dashboard' }
  | { type: 'room' | 'timeline' | 'models' | 'skills' | 'presets' }
  | { type: 'approvals'; filter?: RoomApprovalFilter }
  | { type: 'report'; reportId: string }
  | { type: 'exportTemplates'; selection?: TemplateKey }
  | { type: 'previewTemplateImport'; bundle: JsonObject }
  | { type: 'templates'; kind?: RoomTemplateKind }
  | { type: 'experimentSteps'; agentId: string }
  | { type: 'memberSettings'; agentId: string };

export interface RoomChangeCursor { generation: string; version: number }

/** 轮询已提交变更。Host 重启或序号前进时客户端刷新当前房间。 */
export interface RoomChangePoll { cursor: RoomChangeCursor; changed: boolean }

export type RoomHostRequest = { roomId: string } & (
  | { operation: 'query'; query: RoomQuery }
  | { operation: 'action'; action: RoomAction }
  | { operation: 'changes'; cursor?: RoomChangeCursor }
);

export type RoomQueryValue = RoomMemory | RecalledMessage | RoomReadView | import('../types').ArtifactRecord[] | RoomDashboardEntry[] | readonly RoomTimelineEventView[] | readonly RoomApprovalView[] |
  RoomReportDetailView | JsonValue;

/** 成功和业务失败使用同一传输形状，错误保留原业务代码。 */
export type RoomHostResult<Value> = { ok: true; value: Value } | { ok: false; error: { code: string; message: string } };
