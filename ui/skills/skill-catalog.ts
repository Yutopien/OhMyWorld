import { useEffect, useState } from 'react';
import type { RoomSkillOption } from '../../src/contracts';
import { roomErrorText, useRoomText } from '../room-client';
import type { RoomClient } from '../room-client';

export function useSkillCatalog(client: RoomClient | undefined) {
  const t = useRoomText();
  const [revision, setRevision] = useState(0);
  const [result, setResult] = useState<{ client: RoomClient; revision: number;
    options?: readonly RoomSkillOption[]; error?: string }>();

  useEffect(() => {
    if (!client) return;
    const controller = new AbortController();
    void client.query({ type: 'skills' }, controller.signal).then(options => {
      if (!Array.isArray(options)) throw new Error(t('技能目录暂不可用'));
      if (!controller.signal.aborted) setResult({ client, revision, options });
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) setResult({ client, revision, error: roomErrorText(error, t) });
    });
    return () => controller.abort();
  }, [client, revision, t]);

  const current = result && result.client === client && result.revision === revision ? result : undefined;
  return { options: current?.options, error: current?.error, loading: !!client && !current,
    retry: () => setRevision(value => value + 1) };
}

export function readSkillNames(value: unknown): string[] | undefined {
  return Array.isArray(value) && value.every(name => typeof name === 'string' && name.trim() !== '') ? value : undefined;
}
