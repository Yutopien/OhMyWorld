import type { AgentRecord, MessageKind, RoomMode } from '../types';

export type RoomMessageActor =
  | { source: 'model'; agent: AgentRecord }
  | { source: 'user'; userId: string }
  | { source: 'system'; actorId: string };

export interface RoomPermissionInput {
  mode: RoomMode;
  roomId: string;
  kind: MessageKind;
  actor: RoomMessageActor;
  target: AgentRecord | 'broadcast' | 'orchestrator';
  rootAgentId: string;
  /** 由已验证的任务或工序绑定取得。 */
  bindingAgentId?: string;
}

/** 允许发送，或返回入口可以直接识别的权限错误码。 */
export type RoomPermissionResult =
  | { allowed: true }
  | { allowed: false; code: 'room/invalid-kind' | 'room/forbidden-target' };

const sourcesByKind: Record<MessageKind, readonly RoomMessageActor['source'][]> = {
  user_input: ['user'],
  control: ['user', 'system'],
  system_notice: ['system'],
  question: ['model'],
  notice: ['model'],
  task_assign: ['model', 'user', 'system'],
  task_report: ['model'],
  node_result: ['model'],
};

/** 校验 C9 来源和目标关系。实际投递前由总线检查目标的名单和档案状态。 */
export function checkRoomPermission(input: RoomPermissionInput): RoomPermissionResult {
  const { mode, roomId, kind, actor, target, rootAgentId, bindingAgentId } = input;
  const openDiscussion = mode === 'roundtable' || mode === 'debate';
  if (!sourcesByKind[kind]?.includes(actor.source)
    || (openDiscussion && (kind === 'task_assign' || kind === 'task_report' || kind === 'node_result'))
    || (mode === 'pipeline' && kind === 'task_assign' && actor.source === 'user')) {
    return { allowed: false, code: 'room/invalid-kind' };
  }

  const sender = actor.source === 'model' ? actor.agent : undefined;
  const recipient = typeof target === 'string' ? undefined : target;
  const forbidden = { allowed: false, code: 'room/forbidden-target' } as const;
  if ((sender && (sender.roomId !== roomId || sender.status !== 'active'))
    || (recipient && recipient.roomId !== roomId)) {
    return forbidden;
  }

  const toChild = sender !== undefined && recipient?.parentAgentId === sender.agentId;
  const toParent = recipient !== undefined && sender?.parentAgentId === recipient.agentId;
  const managerIsSender = sender?.agentId === rootAgentId;
  const managerIsRecipient = recipient?.agentId === rootAgentId;
  const toAgent = recipient !== undefined || (openDiscussion && target === 'broadcast');
  const allowed = { allowed: true } as const;

  const temporarySender = sender?.lifecycle === 'temporary';
  const temporaryTarget = recipient?.lifecycle === 'temporary';
  // C18 在模式权限之外约束临时执行者，避免把圆桌广播或跨支路点名当作临时消息通道。
  if ((kind === 'question' || kind === 'notice') && (temporarySender || temporaryTarget) &&
      (temporarySender ? !toParent || temporaryTarget : !toChild)) return forbidden;
  if ((kind === 'task_report' && temporaryTarget) || (kind === 'task_assign' && temporarySender)) return forbidden;

  switch (kind) {
    case 'user_input':
      return toAgent ? allowed : forbidden;
    case 'control':
      return target === 'orchestrator' ? allowed : forbidden;
    case 'system_notice':
      return recipient ? allowed : forbidden;
    case 'question':
    case 'notice':
      if (openDiscussion) return toAgent ? allowed : forbidden;
      if (mode === 'pipeline') {
        return (toChild && managerIsSender) || (toParent && managerIsRecipient) ? allowed : forbidden;
      }
      return toChild || toParent ? allowed : forbidden;
    case 'task_assign':
      if (actor.source === 'system') {
        return recipient && recipient.agentId === bindingAgentId ? allowed : forbidden;
      }
      if (actor.source === 'user') {
        return recipient?.lifecycle === 'resident' ? allowed : forbidden;
      }
      return toChild && (mode === 'supervisor' || managerIsSender) ? allowed : forbidden;
    case 'task_report':
      return toParent && (mode === 'supervisor' || managerIsRecipient) ? allowed : forbidden;
    case 'node_result':
      return target === 'orchestrator' && sender && sender.agentId === bindingAgentId ? allowed : forbidden;
  }
}
