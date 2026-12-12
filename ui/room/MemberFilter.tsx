import type { RoomAction, RoomReadView } from '../../src/contracts';
import { useRoomText } from '../room-client';

/** 消息显隐只写显示偏好，交由 Host 持久化。 */
export function MemberFilter({ room, readOnly, change }: {
  room: RoomReadView; readOnly: boolean; change: (action: RoomAction) => void;
}) {
  const t = useRoomText();
  const { memberVisibility } = room.configSnapshot;
  return <details className="rm-filter">
    <summary>{t('成员消息筛选')}</summary>
    <fieldset disabled={readOnly}>
      <legend>{t('显示的成员')}</legend>
      {room.members.map(member => <label key={member.agentId}>
        <input type="checkbox" checked={memberVisibility?.[member.agentId] !== false}
          onChange={event => change({ type: 'display', memberId: member.agentId, visible: event.currentTarget.checked })} />
        {member.name}
      </label>)}
    </fieldset>
  </details>;
}
