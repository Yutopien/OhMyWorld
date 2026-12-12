// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest';
import { rememberRoundtableView, ROOM_CONVERSATION_VIEW_ID } from '../../ui/room/view-preference';

describe('圆桌聊天主视图偏好', () => {
  beforeEach(() => localStorage.clear());

  it('未选择视图时为会话写入圆桌聊天视图', () => {
    localStorage.setItem('dsh.conversation.room', JSON.stringify({ draft: '未发送草稿' }));
    rememberRoundtableView('room');
    expect(JSON.parse(localStorage.getItem('dsh.conversation.room')!)).toEqual({
      draft: '未发送草稿',
      view: ROOM_CONVERSATION_VIEW_ID,
    });
  });

  it('用户明确选择过 Chat 时保留原选择', () => {
    localStorage.setItem('dsh.conversation.room', JSON.stringify({ view: 'chat' }));
    rememberRoundtableView('room');
    expect(JSON.parse(localStorage.getItem('dsh.conversation.room')!)).toEqual({ view: 'chat' });
  });
});
