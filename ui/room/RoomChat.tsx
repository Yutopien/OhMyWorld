import { useEffect, useMemo, useRef, useState } from 'react';
import type { FormEvent, KeyboardEvent, ReactNode } from 'react';
import type { RoomAction, RoomReadView, RoomTimelineEventView, RoomTrajectoryRef } from '../../src/contracts';
import { roomErrorText, useRoomText } from '../room-client';
import type { RoomClient } from '../room-client';
import { MemberFilter } from './MemberFilter';
import { RoomMemoryPanel } from './RoomMemoryPanel';
import { useRoomEventFilter, visibleRoomEvents } from './RoomTimeline';
import type { RoomMessageRenderer } from './RoomTimeline';

/** 圆桌房间的聊天主界面：按时间展示所有成员发言，不要求用户再翻时间线。 */
export function RoomChat({ room, client, openTrajectory, renderMessage, badge }: {
  room: RoomReadView; client: RoomClient; openTrajectory: (ref: RoomTrajectoryRef) => void;
  renderMessage?: RoomMessageRenderer | undefined; badge?: ReactNode;
}) {
  const t = useRoomText();
  const { controls, kinds } = useRoomEventFilter();
  const [message, setMessage] = useState('');
  const [memoryOpen, setMemoryOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [deciding, setDeciding] = useState(false);
  const [failure, setFailure] = useState<string>();
  const endRef = useRef<HTMLLIElement>(null);
  const previousCount = useRef(0);
  const readOnly = room.status === 'archived' || room.mode === 'debate';
  const members = useMemo(() => new Map([...room.nodes, ...room.members].map(member => [member.agentId, member])),
    [room.nodes, room.members]);
  const visible = useMemo(() => visibleRoomEvents(room, kinds), [room, kinds]);

  // 新消息到达时贴到底部；用户主动上翻查看历史时不强行拉回。
  useEffect(() => {
    const count = visible.length;
    if (count > previousCount.current) {
      const end = endRef.current;
      if (end && typeof end.scrollIntoView === 'function') end.scrollIntoView({ block: 'end' });
    }
    previousCount.current = count;
  }, [visible.length]);

  async function change(action: RoomAction): Promise<void> {
    setFailure(undefined);
    try { await client.action(action); } catch (error) { setFailure(roomErrorText(error, t)); }
  }

  async function send(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const text = message.trim();
    if (!room.rootAgentId || readOnly || room.roundtableWaiting || !text || submitting) return;
    setSubmitting(true);
    setFailure(undefined);
    try {
      await client.action({ type: 'chat', agentId: room.rootAgentId, text });
      setMessage('');
    } catch (error) {
      setFailure(roomErrorText(error, t));
    } finally {
      setSubmitting(false);
    }
  }

  async function decide(decision: 'continue' | 'finish'): Promise<void> {
    if (deciding) return;
    setDeciding(true);
    await change({ type: 'roundtableDecision', decision });
    setDeciding(false);
  }

  function submitOnEnter(event: KeyboardEvent<HTMLTextAreaElement>): void {
    if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return;
    event.preventDefault();
    event.currentTarget.form?.requestSubmit();
  }

  return <section className="rm-chat" aria-label={t('房间时间线')} data-testid="multiagent-room-chat">
    <style>{chatStyles}</style>
    <div className="rm-chat-toolbar">
      <span className="rm-chat-badge">{badge}</span>
      {room.status === 'archived' && <button type="button" onClick={() => void change({ type: 'restoreRoom' })}>{t('恢复房间')}</button>}
      <MemberFilter room={room} readOnly={readOnly} change={change} />
      {controls}
      <button type="button" aria-expanded={memoryOpen} onClick={() => setMemoryOpen(!memoryOpen)}>{t('房间摘要')}</button>
    </div>
    {memoryOpen && <RoomMemoryPanel client={client} onClose={() => setMemoryOpen(false)} />}
    {failure && <p role="alert">{failure}</p>}
    {visible.length === 0 && <p className="rm-muted">{t('还没有房间消息')}</p>}
    <ol className="rm-chat-list">
      {visible.map(event => <ChatRow key={`${event.sourceTable}:${event.sourceId}`} event={event}
        room={room} members={members} openTrajectory={openTrajectory} renderMessage={renderMessage} t={t} />)}
      <li ref={endRef} aria-hidden="true" className="rm-chat-end" />
    </ol>
    {!readOnly && room.rootAgentId && <form className="rm-chat-compose" onSubmit={event => void send(event)}>
      {room.roundtableWaiting && <div className="rm-chat-decision" role="status">
        <span>{t('已达到圆桌轮次上限，请选择继续或结束。')}</span>
        <button type="button" disabled={deciding} onClick={() => void decide('continue')}>{t('继续讨论')}</button>
        <button type="button" disabled={deciding} onClick={() => void decide('finish')}>{t('结束讨论')}</button>
      </div>}
      <label>{t('房间消息')}<textarea rows={2} value={message} disabled={submitting || room.roundtableWaiting}
        placeholder={t('可输入 @成员名 点名发言')} onKeyDown={submitOnEnter}
        onChange={event => setMessage(event.currentTarget.value)} /></label>
      <button type="submit" disabled={submitting || room.roundtableWaiting || !message.trim()}>{t('发送')}</button>
    </form>}
  </section>;
}

function ChatRow({ event, room, members, openTrajectory, renderMessage, t }: {
  event: RoomTimelineEventView; room: RoomReadView; members: Map<string, { name: string; role: string }>;
  openTrajectory: (ref: RoomTrajectoryRef) => void; renderMessage?: RoomMessageRenderer | undefined;
  t: (key: string) => string;
}) {
  if (!event.text?.trim()) {
    return <li className="rm-chat-event"><span className="rm-muted">{event.eventType}</span></li>;
  }
  const user = event.eventType === 'user/message' || event.eventType === 'user_input' || event.actor === 'user';
  const member = event.agentId ? members.get(event.agentId) : undefined;
  const name = user ? t('用户') : member?.name ?? event.actor;
  const role = user ? undefined : event.role ?? member?.role;
  return <li className={user ? 'rm-chat-item rm-chat-item-user' : 'rm-chat-item'}>
    {!user && <span className="rm-chat-avatar" aria-hidden="true">{[...name][0] ?? '·'}</span>}
    <div className="rm-chat-bubble">
      <div className="rm-line-meta">
        <strong>{name}</strong>
        {role && <span className="rm-tag">{role}</span>}
        {event.broadcast && <span className="rm-tag">{t('广播')}</span>}
        <time dateTime={new Date(event.timestamp).toISOString()}>{new Date(event.timestamp).toLocaleTimeString()}</time>
      </div>
      {user ? <p className="rm-message">{event.text}</p> :
        renderMessage ? <div className="rm-chat-markdown">{renderMessage(event.text)}</div> : <p className="rm-message">{event.text}</p>}
      {event.trajectory && <button type="button" className="rm-chat-trajectory" onClick={() => openTrajectory(event.trajectory!)}>
        {t('原生轨迹')}
      </button>}
    </div>
  </li>;
}

const chatStyles = `
.rm-chat {display:flex; flex:1 1 auto; flex-direction:column; gap:12px; min-height:0; width:100%;}
.rm-chat-toolbar {display:flex; gap:8px; flex-wrap:wrap; align-items:center; margin-block:4px 2px;}
.rm-chat-badge {display:flex; align-items:center;}
.rm-chat-toggle {color:var(--dsw-alias-label-secondary); font-size:12px;}
.rm-chat-list {list-style:none; margin:0; padding:0; display:flex; flex-direction:column; gap:14px;}
.rm-chat-item {display:flex; gap:9px; align-items:flex-start; max-width:92%;}
.rm-chat-item-user {align-self:flex-end; flex-direction:row-reverse; max-width:82%;}
.rm-chat-avatar {flex:none; display:grid; place-items:center; width:28px; height:28px; border-radius:9px;
  background:var(--dsw-alias-bg-layer-2); color:var(--dsw-alias-label-secondary); font-size:13px; font-weight:600;}
.rm-chat-bubble {min-width:0; max-width:100%; padding:8px 11px; border:1px solid var(--dsw-alias-border-l1);
  border-radius:13px; background:var(--dsw-alias-bg-layer-1); box-shadow:0 1px 0 rgb(0 0 0 / 3%);}
.rm-chat-item-user .rm-chat-bubble {background:var(--dsw-alias-bg-layer-2); border-color:transparent;}
.rm-chat-bubble .rm-line-meta {margin:0 0 3px;}
.rm-chat-bubble .rm-line-meta time {font-size:11px;}
.rm-chat-bubble .rm-message {margin:0; white-space:pre-wrap; overflow-wrap:anywhere;}
.rm-chat-markdown {min-width:0; overflow-wrap:anywhere;}
.rm-chat-markdown > :first-child {margin-block-start:0;}
.rm-chat-markdown > :last-child {margin-block-end:0;}
.rm-chat-trajectory {margin-block-start:5px; padding:0; border:0; background:transparent; color:var(--dsw-alias-label-secondary);
  font-size:12px; text-decoration:underline; cursor:pointer;}
.rm-chat-event {align-self:center; max-width:100%; padding:2px 8px; color:var(--dsw-alias-label-secondary); font-size:12px;}
.rm-chat-end {height:1px; margin:0; padding:0;}
.rm-chat-compose {position:sticky; bottom:0; display:grid; gap:8px; padding-block:10px 4px; background:var(--dsw-alias-bg-base);}
.rm-chat-decision {display:flex; gap:6px; flex-wrap:wrap; align-items:center; padding:8px 10px; border-radius:8px;
  background:var(--dsw-alias-bg-layer-2); color:var(--dsw-alias-label-secondary); font-size:13px;}
.rm-chat-compose label {display:grid; gap:5px;}
.rm-chat-compose textarea {box-sizing:border-box; width:100%; resize:vertical; min-height:44px; max-height:180px;}
`;
