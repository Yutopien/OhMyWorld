import type { RoomPipelineStepDetailView, RoomRunDetailView } from '../../src/contracts';
import { useRoomText } from '../room-client';

export function PipelineProgress({ run }: { run: RoomRunDetailView }) {
  const t = useRoomText();
  const active = run.pipelineSteps?.filter(step => ['assigned', 'running', 'awaiting_reply'].includes(step.status));
  if (!active?.length || ['completed', 'failed', 'archived', 'cancelled'].includes(run.status)) return null;
  return <p><strong>{t('活动工序')} ({active.length})</strong> · {active.map(step => step.nodeId).join(', ')}</p>;
}

export function StepInputs({ step }: { step: RoomPipelineStepDetailView }) {
  const t = useRoomText();
  const inputs = step.inputs;
  if (!inputs?.length) return null;
  const waiting = inputs.filter(input => !input.released);
  const joining = inputs.length > 1;
  return <p>
    {t(joining ? '合流' : '直接上游')} · {inputs.map(input => input.nodeId).join(', ')}
    {joining && ` (${inputs.length - waiting.length}/${inputs.length})`}
    {waiting.length > 0 && ['pending', 'blocked', 'invalidated', 'ready'].includes(step.status) &&
      <> · <strong>{t('等待放行')} {waiting.map(input => input.nodeId).join(', ')}</strong></>}
  </p>;
}
