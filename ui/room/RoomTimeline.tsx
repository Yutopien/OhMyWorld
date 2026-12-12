import { useState, type ReactNode } from 'react';
import type { RoomReadView, RoomTimelineEventView, RoomTrajectoryRef } from '../../src/contracts';
import { useRoomText } from '../room-client';

/** 房间正文可由宿主提供原生 Markdown 渲染。 */
export type RoomMessageRenderer = (text: string) => ReactNode;

// Host 将提问、通知和指派统一投影为 message，时间线不从正文猜测原始 kind。
const eventLabels = {
  message: '成员通信', report: '任务汇报', run: '运行状态', task: '任务状态', pipeline_step: '流水线工序',
  system_notice: '系统通知', node_result: '节点结果', checkpoint: '检查点', other: '其他事件',
};
type EventKind = keyof typeof eventLabels;
const defaultKinds: readonly EventKind[] = ['message', 'report', 'run', 'task'];

function eventKind(event: RoomTimelineEventView): EventKind {
  const kind = event.eventType.split('/')[0]!;
  if (kind === 'notice' || kind === 'question' || kind === 'task_assign') return 'message';
  if (kind === 'task_report') return 'report';
  return Object.hasOwn(eventLabels, kind) ? kind as EventKind : 'other';
}

export function useRoomEventFilter() {
  const t = useRoomText();
  const [enabled, setEnabled] = useState(false);
  const [selected, setSelected] = useState(defaultKinds);
  const controls = <>
    <label className="rm-chat-toggle"><input type="checkbox" checked={enabled}
      onChange={event => setEnabled(event.currentTarget.checked)} />{t('显示房间事件')}</label>
    {enabled && <div role="group" aria-label={t('房间事件类型')} style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
      {(Object.keys(eventLabels) as EventKind[]).map(kind => <label key={kind}>
        <input type="checkbox" checked={selected.includes(kind)} onChange={() => setSelected(current =>
          current.includes(kind) ? current.filter(item => item !== kind) : [...current, kind])} />{t(eventLabels[kind])}
      </label>)}
    </div>}
  </>;
  return { controls, kinds: enabled ? selected : undefined };
}

/** 按当前显示偏好筛选时间线事件，供时间线和圆桌聊天气泡共用。 */
export function visibleRoomEvents(room: RoomReadView, kinds?: readonly EventKind[]): readonly RoomTimelineEventView[] {
  const { onlyRoot, memberVisibility } = room.configSnapshot;
  return room.timeline.filter(event => {
    const userMessage = event.eventType === 'user/message' || event.eventType === 'user_input';
    if (event.sourceTable === 'session') {
      // 工具、命令及模型内部事件留在原生轨迹，时间线只展示有正文的发言。
      if ((!userMessage && event.eventType !== 'assistant/message') || !event.text?.trim()) return false;
    } else if (!kinds?.includes(eventKind(event))) return false;
    return event.broadcast || userMessage || event.agentId === undefined || (memberVisibility?.[event.agentId] !== false &&
      (!onlyRoot || event.agentId === room.rootAgentId));
  });
}

/** 按 Host 投影展示发言、房间事件及其原生会话出处。 */
export function RoomTimeline({ room, openTrajectory, eventKinds, renderMessage }: {
  room: RoomReadView; openTrajectory: (ref: RoomTrajectoryRef) => void; eventKinds: readonly EventKind[] | undefined;
  renderMessage?: RoomMessageRenderer | undefined;
}) {
  const t = useRoomText();
  const members = new Map([...room.nodes, ...room.members].map(member => [member.agentId, member]));
  const shown = visibleRoomEvents(room, eventKinds);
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
