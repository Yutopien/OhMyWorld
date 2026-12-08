import { describe, expect, it } from 'vitest';
import { checkRoomPermission } from '../../src/domain';
import type { RoomMessageActor, RoomPermissionInput } from '../../src/domain';
import { MESSAGE_KINDS, ROOM_MODES } from '../../src/types';
import type { AgentRecord, MessageKind, RoomMode } from '../../src/types';

const roomId = 'room';

function agent(agentId: string, overrides: Partial<AgentRecord> = {}): AgentRecord {
  return {
    agentId,
    roomId,
    sessionId: `session-${agentId}`,
    name: agentId,
    role: 'member',
    lifecycle: 'resident',
    inRoster: true,
    status: 'active',
    promptProfile: {},
    provider: 'provider',
    model: 'model',
    tools: {},
    skills: [],
    exitGate: 'none',
    ...overrides,
  };
}

const root = agent('root', { role: 'manager' });
const child = agent('child', { parentAgentId: root.agentId });
const sibling = agent('sibling', { parentAgentId: root.agentId, role: root.role });
const grandchild = agent('grandchild', { parentAgentId: child.agentId });
const otherBranch = agent('other-branch', { parentAgentId: sibling.agentId });
const temporary = agent('temporary', { parentAgentId: root.agentId, lifecycle: 'temporary', inRoster: false });
const user = { source: 'user', userId: 'user' } as const;
const system = { source: 'system', actorId: 'scheduler' } as const;

function model(sender: AgentRecord): RoomMessageActor {
  return { source: 'model', agent: sender };
}

const baseInput = { roomId, rootAgentId: root.agentId };
const allowed = { allowed: true };
const invalidKind = { allowed: false, code: 'room/invalid-kind' };
const forbiddenTarget = { allowed: false, code: 'room/forbidden-target' };

type Source = RoomMessageActor['source'];
const sources = ['model', 'user', 'system'] as const satisfies readonly Source[];
const expectedSources: Record<RoomMode, Record<MessageKind, readonly Source[]>> = {
  supervisor: {
    user_input: ['user'],
    control: ['user', 'system'],
    system_notice: ['system'],
    question: ['model'],
    notice: ['model'],
    task_assign: ['model', 'user', 'system'],
    task_report: ['model'],
    node_result: ['model'],
  },
  pipeline: {
    user_input: ['user'],
    control: ['user', 'system'],
    system_notice: ['system'],
    question: ['model'],
    notice: ['model'],
    task_assign: ['model', 'system'],
    task_report: ['model'],
    node_result: ['model'],
  },
  roundtable: {
    user_input: ['user'],
    control: ['user', 'system'],
    system_notice: ['system'],
    question: ['model'],
    notice: ['model'],
    task_assign: [],
    task_report: [],
    node_result: [],
  },
  debate: {
    user_input: ['user'],
    control: ['user', 'system'],
    system_notice: ['system'],
    question: ['model'],
    notice: ['model'],
    task_assign: [],
    task_report: [],
    node_result: [],
  },
};

const exampleTargets: Record<MessageKind, RoomPermissionInput['target']> = {
  user_input: child,
  control: 'orchestrator',
  system_notice: root,
  question: child,
  notice: child,
  task_assign: child,
  task_report: root,
  node_result: 'orchestrator',
};

const sourceCases = MESSAGE_KINDS.flatMap(kind => sources.map(source => ({ kind, source })));

describe.each(ROOM_MODES)('C9 %s 模式的消息来源', mode => {
  it.each(sourceCases)('$source 发送 $kind', ({ kind, source }) => {
    const actors = { model: model(kind === 'task_report' || kind === 'node_result' ? child : root), user, system };
    expect(checkRoomPermission({
      ...baseInput, mode, kind, actor: actors[source], target: exampleTargets[kind], bindingAgentId: child.agentId,
    })).toEqual(expectedSources[mode][kind].includes(source) ? allowed : invalidKind);
  });
});

describe('C9 目标边界', () => {
  const supervisorAssign = { ...baseInput, mode: 'supervisor', kind: 'task_assign' } as const;
  it('模型可派给直属子代理，不能派给父级、隔层、平级、跨支路或自己', () => {
    expect(checkRoomPermission({ ...supervisorAssign, actor: model(child), target: grandchild })).toEqual(allowed);
    expect(checkRoomPermission({ ...supervisorAssign, actor: model(root), target: grandchild })).toEqual(forbiddenTarget);
    for (const target of [root, child, sibling, otherBranch]) {
      expect(checkRoomPermission({ ...supervisorAssign, actor: model(child), target })).toEqual(forbiddenTarget);
    }
  });

  it('主管用户可指派其他支路常驻成员', () => {
    expect(checkRoomPermission({ ...supervisorAssign, actor: user, target: otherBranch })).toEqual(allowed);
    expect(checkRoomPermission({ ...supervisorAssign, actor: user, target: temporary })).toEqual(forbiddenTarget);
  });

  it('只有流水线经理模型能按直属关系派活，经理角色名称不授予权限', () => {
    const input = { ...supervisorAssign, mode: 'pipeline' } as const;
    expect(checkRoomPermission({ ...input, actor: model(root), target: child })).toEqual(allowed);
    expect(checkRoomPermission({ ...input, actor: model(root), target: grandchild })).toEqual(forbiddenTarget);
    expect(checkRoomPermission({ ...input, actor: model(sibling), target: otherBranch })).toEqual(forbiddenTarget);
  });

  it.each(['supervisor', 'pipeline'] as const)('%s 系统仅向可信绑定执行者派发', mode => {
    const input = { ...supervisorAssign, mode, actor: system, target: otherBranch };
    expect(checkRoomPermission({ ...input, bindingAgentId: otherBranch.agentId })).toEqual(allowed);
    expect(checkRoomPermission({ ...input, bindingAgentId: child.agentId })).toEqual(forbiddenTarget);
    expect(checkRoomPermission(input)).toEqual(forbiddenTarget);
    expect(checkRoomPermission({ ...input, bindingAgentId: otherBranch.agentId, target: 'broadcast' })).toEqual(forbiddenTarget);
  });

  it.each(['supervisor', 'pipeline'] as const)('%s 结果仅由绑定执行者发往编排器', mode => {
    const input = { ...baseInput, mode, kind: 'node_result', actor: model(temporary), target: 'orchestrator' } as const;
    expect(checkRoomPermission({ ...input, bindingAgentId: temporary.agentId })).toEqual(allowed);
    expect(checkRoomPermission({ ...input, bindingAgentId: child.agentId })).toEqual(forbiddenTarget);
    expect(checkRoomPermission(input)).toEqual(forbiddenTarget);
    expect(checkRoomPermission({ ...input, bindingAgentId: temporary.agentId, target: root })).toEqual(forbiddenTarget);
  });

  it.each(['question', 'notice'] as const)('主管模式的 %s 沿直属关系双向发送', kind => {
    const input = { ...baseInput, mode: 'supervisor', kind } as const;
    expect(checkRoomPermission({ ...input, actor: model(child), target: grandchild })).toEqual(allowed);
    expect(checkRoomPermission({ ...input, actor: model(grandchild), target: child })).toEqual(allowed);
    for (const target of [sibling, otherBranch, 'broadcast', 'orchestrator'] as const) {
      expect(checkRoomPermission({ ...input, actor: model(child), target })).toEqual(forbiddenTarget);
    }
  });

  it.each(['question', 'notice'] as const)('流水线的 %s 在经理和直属节点间双向发送', kind => {
    const input = { ...baseInput, mode: 'pipeline', kind } as const;
    expect(checkRoomPermission({ ...input, actor: model(root), target: child })).toEqual(allowed);
    expect(checkRoomPermission({ ...input, actor: model(child), target: root })).toEqual(allowed);
    for (const target of [sibling, grandchild, 'broadcast', 'orchestrator'] as const) {
      expect(checkRoomPermission({ ...input, actor: model(child), target })).toEqual(forbiddenTarget);
    }
  });

  it('主管汇报发给直接创建者，流水线汇报发给经理', () => {
    const input = { ...baseInput, mode: 'supervisor', kind: 'task_report', actor: model(grandchild) } as const;
    expect(checkRoomPermission({ ...input, target: child })).toEqual(allowed);
    expect(checkRoomPermission({ ...input, target: root })).toEqual(forbiddenTarget);
    expect(checkRoomPermission({ ...input, mode: 'pipeline', target: child })).toEqual(forbiddenTarget);
    expect(checkRoomPermission({ ...input, mode: 'pipeline', actor: model(child), target: root })).toEqual(allowed);
  });

  it.each(['supervisor', 'pipeline'] as const)('%s 用户输入可默认主控或点名成员', mode => {
    const input = { ...baseInput, mode, kind: 'user_input', actor: user } as const;
    expect(checkRoomPermission({ ...input, target: root })).toEqual(allowed);
    expect(checkRoomPermission({ ...input, target: otherBranch })).toEqual(allowed);
    expect(checkRoomPermission({ ...input, target: 'broadcast' })).toEqual(forbiddenTarget);
  });

  it.each(['roundtable', 'debate'] as const)('%s 的用户输入、提问和通知支持点名和广播', mode => {
    const input = { ...baseInput, mode };
    expect(checkRoomPermission({ ...input, kind: 'user_input', actor: user, target: 'broadcast' })).toEqual(allowed);
    for (const kind of ['question', 'notice'] as const) {
      expect(checkRoomPermission({ ...input, kind, actor: model(child), target: sibling })).toEqual(allowed);
      expect(checkRoomPermission({ ...input, kind, actor: model(child), target: 'broadcast' })).toEqual(allowed);
      expect(checkRoomPermission({ ...input, kind, actor: model(child), target: 'orchestrator' })).toEqual(forbiddenTarget);
    }
  });

  it('控制信号发往编排器，系统通知发往具体成员', () => {
    const input = { ...baseInput, mode: 'supervisor' } as const;
    expect(checkRoomPermission({ ...input, kind: 'control', actor: user, target: root })).toEqual(forbiddenTarget);
    expect(checkRoomPermission({ ...input, kind: 'control', actor: system, target: 'broadcast' })).toEqual(forbiddenTarget);
    expect(checkRoomPermission({ ...input, kind: 'system_notice', actor: system, target: sibling })).toEqual(allowed);
    expect(checkRoomPermission({ ...input, kind: 'system_notice', actor: system, target: 'orchestrator' })).toEqual(forbiddenTarget);
    expect(checkRoomPermission({ ...input, kind: 'system_notice', actor: system, target: 'broadcast' })).toEqual(forbiddenTarget);
  });

  it('来源和目标必须属于同一房间，即使直属关系或绑定 ID 匹配', () => {
    const foreignChild = { ...child, roomId: 'other-room' };
    expect(checkRoomPermission({ ...supervisorAssign, actor: model(root), target: foreignChild })).toEqual(forbiddenTarget);
    expect(checkRoomPermission({ ...supervisorAssign, actor: system, target: foreignChild, bindingAgentId: child.agentId })).toEqual(forbiddenTarget);
    expect(checkRoomPermission({
      ...supervisorAssign, kind: 'question', actor: model(foreignChild), target: root,
    })).toEqual(forbiddenTarget);
  });
});

describe('C18 临时执行者权限', () => {
  it.each(['supervisor', 'pipeline'] as const)('%s 保留与直接创建者间获准的两向权限', mode => {
    const input = { ...baseInput, mode };
    for (const kind of ['question', 'notice', 'task_report'] as const) {
      expect(checkRoomPermission({ ...input, kind, actor: model(temporary), target: root })).toEqual(allowed);
      expect(checkRoomPermission({ ...input, kind, actor: model(temporary), target: child })).toEqual(forbiddenTarget);
    }
    for (const kind of ['question', 'notice', 'task_assign'] as const) {
      expect(checkRoomPermission({ ...input, kind, actor: model(root), target: temporary })).toEqual(allowed);
      expect(checkRoomPermission({ ...input, kind, actor: model(child), target: temporary })).toEqual(forbiddenTarget);
    }
  });

  it('归档临时执行者不能作为模型来源', () => {
    const archived = { ...temporary, status: 'archived' } as const;
    expect(checkRoomPermission({
      ...baseInput, mode: 'supervisor', kind: 'question', actor: model(archived), target: root,
    })).toEqual(forbiddenTarget);
  });

  it('权限允许发往创建中的直属成员，交由总线判断投递状态', () => {
    expect(checkRoomPermission({
      ...baseInput, mode: 'supervisor', kind: 'task_assign', actor: model(root), target: { ...child, status: 'creating' },
    })).toEqual(allowed);
  });
});
