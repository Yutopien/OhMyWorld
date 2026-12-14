import { nativeMessagingTools } from '../contracts/native-tools';
import type { RoomModelCall, RoomModelServices, RoomOperations } from '../application';


/** DSH 原生工具从 Agent 与 Session 提供的身份。 */
export interface RoomToolAgent {
  readonly id: string;
  readonly session: { readonly id: string };
}

/** 从 DSH 会话投影取得当前打开的回合。 */
export type RoomToolTurnReader = (session: RoomToolAgent['session']) => {
  readonly lastTurn: number;
  readonly openTurnStartSeq: number | null;
};

/** 可由 DSH 执行守卫记录的房间工具错误。 */
export class RoomToolError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = 'RoomToolError';
  }
}

const services = {
  room_message: 'messages', node_result: 'results', plan_submit: 'plans',
  task_create: 'tasks', task_list: 'tasks', task_update: 'tasks',
  room_member_create: 'members', room_member_list: 'members', room_member_remove: 'members',
  room_finish_turn: 'results',
} as const satisfies Record<string, keyof RoomModelServices>;

/** 由本插件注册给模型的工具名。 */
export type RoomToolName = keyof typeof services;

function isRoomTool(name: string): name is RoomToolName {
  return Object.hasOwn(services, name);
}

function identity(agent: RoomToolAgent) {
  return { agentId: agent.id, sessionId: agent.session.id };
}

/** 在工具曝光和实际执行两处核验房间成员，并记录当前轮是否已成功收口。 */
export class ToolGuard {
  private readonly concluded = new WeakMap<RoomToolAgent['session'], number>();

  constructor(private readonly operations: RoomOperations, private readonly readTurn: RoomToolTurnReader) {}

  canUse(agent: RoomToolAgent | undefined, name: RoomToolName): boolean {
    return this.roomToolError(agent, name) === undefined;
  }

  check(agent: RoomToolAgent | undefined, name: string): RoomToolError | undefined {
    const location = agent && this.operations.findToolMember(identity(agent));
    if (location) {
      if (nativeMessagingTools.has(name)) {
        return new RoomToolError('room/native-message-forbidden', '房间成员须使用房间业务工具通信');
      }
      const { member, room } = location;
      if (name === 'ask_user_question' && (member.parentAgentId !== undefined || member.sessionId !== room?.roomId ||
          !member.inRoster || member.lifecycle !== 'resident' || member.status !== 'active' || room?.status !== 'active')) {
        return new RoomToolError('room/forbidden', '仅活跃房间的主控可以使用原生提问工具');
      }
      const boundary = this.readTurn(agent.session);
      if (boundary.openTurnStartSeq !== null && this.concluded.get(agent.session) === boundary.lastTurn) {
        return new RoomToolError(name === 'node_result' ? 'node/turn-completed' : 'room/turn-concluded', '本轮已收口，请在下一轮继续');
      }
    }
    if (isRoomTool(name)) return this.roomToolError(agent, name);
    return undefined;
  }

  modelCall(agent: RoomToolAgent | undefined, name: RoomToolName, callId: string): RoomModelCall {
    const error = this.check(agent, name);
    if (error) throw error;
    if (agent && callId) {
      const boundary = this.readTurn(agent.session);
      if (boundary.openTurnStartSeq !== null) {
        return { ...identity(agent), callId, turn: String(boundary.lastTurn) };
      }
    }
    throw new RoomToolError('room/forbidden', '缺少可信的原生工具回合');
  }

  conclude(agent: RoomToolAgent, call: RoomModelCall, exec: { concludeTurn(): void }): void {
    const turn = Number(call.turn);
    if (this.concluded.get(agent.session) === turn) return;
    exec.concludeTurn();
    this.concluded.set(agent.session, turn);
  }

  private roomToolError(agent: RoomToolAgent | undefined, name: RoomToolName): RoomToolError | undefined {
    const location = agent && this.operations.findToolMember(identity(agent));
    if (location?.room?.status !== 'active' || location.member.status !== 'active' ||
        (location.room.mode === 'debate' && (name !== 'room_message' || !location.room.configSnapshot.debate ||
          ![location.room.configSnapshot.debate.pro, location.room.configSnapshot.debate.con].includes(location.member.agentId)))) {
      return new RoomToolError('room/forbidden', '该工具仅对活跃房间成员开放');
    }
    const { member, room } = location;
    const resident = member.inRoster && member.lifecycle === 'resident';
    if (member.lifecycle === 'resident' && !resident) return new RoomToolError('room/forbidden', '该成员已移出房间名单');
    const supervisorMode = room.mode === 'supervisor';
    if (member.tools.deny?.includes(name) || (member.tools.allow && !member.tools.allow.includes(name))) {
      return new RoomToolError('room/forbidden', '该成员的能力配置未开放此房间工具');
    }
    if ((name === 'task_create' || name === 'task_update' || name === 'room_member_create' || name === 'room_member_remove') && !resident) {
      return new RoomToolError('room/forbidden', '仅常驻成员可以管理任务或成员');
    }
    if ((services[name] === 'tasks' && !supervisorMode) || (name === 'node_result' && room.mode === 'roundtable')) {
      return new RoomToolError('room/invalid-kind', '当前协作模式不使用该任务工具');
    }
    // 收工只对主控开放，且圆桌由调度器收轮，不需要主控主动结束。
    if (name === 'room_finish_turn' &&
        (member.parentAgentId !== undefined || member.sessionId !== room.roomId || room.mode === 'roundtable')) {
      return new RoomToolError('room/forbidden', '仅主管或流程经理可以主动收工');
    }
    if (name === 'plan_submit') {
      if (!resident || member.parentAgentId !== undefined || member.sessionId !== room.roomId) {
        return new RoomToolError('approval/forbidden', '仅主控可以提交计划');
      }
      if (!supervisorMode || room.configSnapshot.executionMode !== 'approval-required') {
        return new RoomToolError('plan/not-approval-mode', '当前房间未启用主管审批后执行');
      }
    }
    if (!this.operations.hasModelService(services[name])) return new RoomToolError('room/tool-unavailable', '房间工具尚未接通对应服务');
    return undefined;
  }
}
