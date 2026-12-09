import type { RoomTrajectoryRef } from '../../src/contracts';
import { useRoomText } from '../room-client';

interface AgentTrajectoryProps {
  trajectory?: RoomTrajectoryRef | undefined;
  openTrajectory: (trajectory: RoomTrajectoryRef) => void;
}

export function AgentTrajectory({ trajectory, openTrajectory }: AgentTrajectoryProps) {
  const t = useRoomText();
  return trajectory
    ? <button type="button" onClick={() => openTrajectory(trajectory)}>{t('打开原生轨迹')}</button>
    : <p>{t('当前没有可用的原生轨迹')}</p>;
}
