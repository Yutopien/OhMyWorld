/** 圆桌原生会话里提供多成员聊天的主视图编号。 */
export const ROOM_CONVERSATION_VIEW_ID = 'multiagent-room';

/**
 * 给尚未选择视图的圆桌房间记住聊天主视图。
 * 用户明确选过 Chat 或其他视图时保留原选择，不覆盖。
 */
export function rememberRoundtableView(sessionId: string): void {
  if (typeof localStorage === 'undefined') return;
  const key = `dsh.conversation.${sessionId}`;
  try {
    const raw = localStorage.getItem(key);
    const parsed: unknown = raw === null ? {} : JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return;
    const state = parsed as Record<string, unknown>;
    if (typeof state.view === 'string' && state.view.length > 0) return;
    localStorage.setItem(key, JSON.stringify({ ...state, view: ROOM_CONVERSATION_VIEW_ID }));
  } catch {
    // 浏览器存储不可用时沿用 DSH 的默认 Chat 视图。
  }
}
