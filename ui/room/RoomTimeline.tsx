import type { RoomReadView, RoomTrajectoryRef } from '../../src/contracts';
import { useRoomText } from '../room-client';

/** 按 Host 投影展示发言及其原生会话出处。 */
export function RoomTimeline({ room, openTrajectory }: {
  room: RoomReadView; openTrajectory: (ref: RoomTrajectoryRef) => void;
}) {
  const t = useRoomText();
  const members = new Map([...room.nodes, ...room.members].map(member => [member.agentId, member]));
  const { onlyRoot, memberVisibility } = room.configSnapshot;
  const shown = room.timeline.filter(event => (event.text || event.broadcast || event.sourceTable !== 'session') &&
    (event.broadcast || event.eventType === 'user/message' || event.agentId === undefined || (memberVisibility?.[event.agentId] !== false &&
      (!onlyRoot || event.agentId === room.rootAgentId))));
  return <section aria-label={t('房间时间线')}>
    <h3>{t('房间时间线')}</h3>
    {shown.length === 0 && <p className="rm-muted">{t('还没有房间消息')}</p>}
    <ol className="rm-timeline">
      {shown.map(event => {
        const member = event.agentId ? members.get(event.agentId) : undefined;
        const user = event.broadcast || event.eventType === 'user/message' || event.actor === 'user';
        const trajectory = event.trajectory;
        return <li key={`${event.sourceTable}:${event.sourceId}`}>
          <div className="rm-line-meta">
            <strong>{user ? t('用户') : member?.name ?? event.actor}</strong>
            {!user && event.role && <span className="rm-tag">{event.role}</span>}
            {event.broadcast && <span className="rm-tag">{t('广播')}</span>}
            <time dateTime={new Date(event.timestamp).toISOString()}>{new Date(event.timestamp).toLocaleTimeString()}</time>
          </div>
          {event.text ? <p className="rm-message">{event.text}</p> : <p className="rm-muted">{event.eventType}</p>}
          {trajectory && <button type="button" onClick={() => openTrajectory(trajectory)}>{t('原生轨迹')}</button>}
        </li>;
      })}
    </ol>
  </section>;
}
