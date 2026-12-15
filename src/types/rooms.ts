import { budget, budgetTrackingFields, modelReference, promptProfile, roomBudget, roomMode, tools } from './configuration';
import { pipelineDefinition } from './pipelines';
import {
  boolean, defineTable, dictionary, integerBetween, listOf, nonblank, nonnegativeInteger, oneOf,
  positiveInteger, shape, text, timestamp,
} from './schema';
import type { Infer } from './schema';

const debateFields = shape({ topic: nonblank, pro: nonblank, con: nonblank, maxRounds: integerBetween(1, 20) });
export type DebateConfig = Infer<typeof debateFields>;
export const debate = (value: unknown): value is DebateConfig => debateFields(value) && value.pro.trim() !== value.con.trim();

/** 建房时两方是显示名，快照中则是独立的常驻成员 ID。 */
export function validDebateNames(value: unknown): value is DebateConfig {
  return debate(value) && value.topic.length <= 65536 && [value.pro, value.con].every(name =>
    name.length <= 512 && name.trim() !== '主持人' && !/[\r\n]/.test(name));
}

const snapshotMember = shape({ localId: nonblank, name: nonblank, role: nonblank }, {
  parentLocalId: nonblank,
  promptProfile,
  model: modelReference,
  tools,
  skills: listOf(nonblank),
  budget,
});

/** 房间未配置高级选项时，运行时和表单共用的默认值。 */
export const ROOM_ADVANCED_DEFAULTS = {
  maxDepth: 2,
  retryLimit: 3,
  reworkLimit: 2,
  timeoutMinutes: 30,
} as const;

/** 快照按字段保存房间配置和模板副本，模型配置沿用 DSH 目录引用。 */
const configSnapshot = shape({ configVersion: positiveInteger }, {
  workingDirectory: nonblank,
  /** 仅建房时可启用，旧快照省略时使用共享工作区。 */
  gitWorktrees: boolean,
  sandbox: nonblank,
  executionMode: oneOf(['approval-required', 'autonomous']),
  model: modelReference,
  members: listOf(snapshotMember),
  pipeline: pipelineDefinition,
  debate,
  memberVisibility: dictionary(boolean),
  onlyRoot: boolean,
  maxDepth: integerBetween(1, 5),
  maxMembers: positiveInteger,
  maxRounds: positiveInteger,
  // 只持久化注册名。读取时不依赖本机是否仍装有提供方。
  roundtableStrategy: (value: unknown): value is string => typeof value === 'string' && /^[a-z][a-z0-9_-]{0,63}$/.test(value),
  summarizationModel: modelReference,
  retryLimit: integerBetween(1, 5),
  reworkLimit: integerBetween(1, 5),
  timeoutMinutes: positiveInteger,
  /** 圆桌主持人是否参与轮转发言；省略时按默认不参与处理。 */
  hostParticipates: boolean,
});
export type RoomConfigSnapshot = Infer<typeof configSnapshot>;

/** roomId 即根 Session ID，title 只缓存原生标题。 */
export const roomSchema = defineTable('roomId', shape({
  roomId: nonblank,
  mode: roomMode,
  title: text,
  // 草案未定义完整枚举，v1 区分可用与已归档。
  status: oneOf(['active', 'archived']),
  configSnapshot,
  budget: roomBudget,
  lastEventSeq: nonnegativeInteger,
  createdAt: timestamp,
  updatedAt: timestamp,
}, {
  // 省略时上层采用 conservative，避免校验时隐式改写记录。
  deliveryPolicy: oneOf(['conservative', 'responsive']),
  ...budgetTrackingFields,
  archivedAt: timestamp,
  archivedBy: nonblank,
}));

export type RoomRecord = Infer<typeof roomSchema.is>;
