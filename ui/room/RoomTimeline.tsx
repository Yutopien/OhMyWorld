import type { ReactNode } from 'react';
import type { RoomReadView, RoomTimelineEventView, RoomTrajectoryRef } from '../../src/contracts';
import { useRoomText } from '../room-client';

/** 房间正文可由宿主提供原生 Markdown 渲染。 */
export type RoomMessageRenderer = (text: string) => ReactNode;

/** 按当前显示偏好筛选时间线事件，供时间线和圆桌聊天气泡共用。 */
export function visibleRoomEvents(room: RoomReadView, showRoomEvents: boolean): readonly RoomTimelineEventView[] {
  const { onlyRoot, memberVisibility } = room.configSnapshot;
  return room.timeline.filter(event => {
    const userMessage = event.eventType === 'user/message' || event.eventType === 'user_input';
    if (event.sourceTable === 'session') {
      // 工具、命令及模型内部事件留在原生轨迹，时间线只展示有正文的发言。
      if ((!userMessage && event.eventType !== 'assistant/message') || !event.text?.trim()) return false;
    } else if (!showRoomEvents) return false;
    return event.broadcast || userMessage || event.agentId === undefined || (memberVisibility?.[event.agentId] !== false &&
      (!onlyRoot || event.agentId === room.rootAgentId));
  });
}

/** 按 Host 投影展示发言、房间事件及其原生会话出处。 */
export function RoomTimeline({ room, openTrajectory, showRoomEvents, renderMessage }: {
  room: RoomReadView; openTrajectory: (ref: RoomTrajectoryRef) => void; showRoomEvents: boolean;
  renderMessage?: RoomMessageRenderer | undefined;
}) {
  const t = useRoomText();
  const members = new Map([...room.nodes, ...room.members].map(member => [member.agentId, member]));
  const shown = visibleRoomEvents(room, showRoomEvents);
  return <section aria-label={t('房间时间线')}>
    <h3>{t('房间时间线')}</h3>
    {shown.length === 0 && <p className="rm-muted">{t('还没有房间消息')}</p>}
    <ol className="rm-timeline">
      {shown.map(event => {
        const member = event.agentId ? members.get(event.agentId) : undefined;
        const user = event.eventType === 'user/message' || event.eventType === 'user_input' || event.actor === 'user';
        const trajectory = event.trajectory;
        return <li key={`${event.sourceTable}:${event.sourceId}`}>
          <div className="rm-line-meta">
            <strong>{user ? t('用户') : member?.name ?? event.actor}</strong>
            {!user && event.role && <span className="rm-tag">{event.role}</span>}
            {event.broadcast && <span className="rm-tag">{t('广播')}</span>}
            <time dateTime={new Date(event.timestamp).toISOString()}>{new Date(event.timestamp).toLocaleTimeString()}</time>
          </div>
          {event.text ? renderMessage && !user ? <div>{renderMessage(event.text)}</div> :
            <p className="rm-message">{event.text}</p> : <p className="rm-muted">{event.eventType}</p>}
          {trajectory && <button type="button" onClick={() => openTrajectory(trajectory)}>{t('原生轨迹')}</button>}
        </li>;
      })}
    </ol>
  </section>;
}
