import { useEffect, useState } from 'react';
import type { RoomMemory } from '../../src/contracts';
import { useRoomText, type RoomClient } from '../room-client';

/** 仅在用户打开面板后读取摘要。刷新或切换房间时丢弃原文和未完成的查询。 */
export function RoomMemoryPanel({ client, onClose }: { client: RoomClient; onClose: () => void }) {
  const t = useRoomText();
  const [revision, setRevision] = useState(0);
  return <section aria-label={t('房间摘要')} data-testid="room-memory">
    <div className="rm-actions">
      <strong>{t('房间摘要')}</strong>
      <button type="button" onClick={() => setRevision(value => value + 1)}>{t('刷新摘要')}</button>
      <button type="button" onClick={onClose}>{t('关闭摘要')}</button>
    </div>
    <Summary key={`${client.roomId}:${revision}`} client={client} />
  </section>;
}

function Summary({ client }: { client: RoomClient }) {
  const t = useRoomText();
  const [memory, setMemory] = useState<RoomMemory | null>();
  const [selected, setSelected] = useState<string>();
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void client.query({ type: 'memory' }, signal).then(
      value => { if (!signal.aborted) setMemory(value); },
      () => { if (!signal.aborted) setMemory(null); },
    );
    return () => controller.abort();
  }, [client]);
  if (memory === undefined) return <p role="status">{t('正在读取摘要')}</p>;
  if (memory === null) return <p role="alert">{t('无法读取摘要，请刷新后重试。')}</p>;
  const sections = memory.sections.filter(section => section.entries.length);
  if (!sections.length) return <p className="rm-muted">{t('暂无可引用的公开消息')}</p>;
  return <>{sections.map(section => <section key={section.title}>
    <h3>{t(section.title)}</h3>
    {section.entries.map(({ ref, label, summary }) => <article key={ref} data-testid="memory-entry">
      <strong>{section.title === '圆桌议题' ? t(label) : label}</strong>
      <p className="rm-message">{summary}</p>
      <button type="button" aria-expanded={selected === ref} style={{ whiteSpace: 'normal', overflowWrap: 'anywhere' }}
        onClick={() => setSelected(selected === ref ? undefined : ref)}>
        {t(selected === ref ? '收起原文' : '召回原文')} <code>{ref}</code>
      </button>
      {selected === ref && <Original client={client} anchor={ref} />}
    </article>)}
  </section>)}</>;
}

function Original({ client, anchor }: { client: RoomClient; anchor: string }) {
  const t = useRoomText();
  const [text, setText] = useState<string | null>();
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void client.query({ type: 'recall', ref: anchor }, signal).then(
      value => { if (!signal.aborted) setText(value?.ref === anchor ? value.text : null); },
      () => { if (!signal.aborted) setText(null); },
    );
    return () => controller.abort();
  }, [client, anchor]);
  if (text === undefined) return <p role="status">{t('正在召回原文')}</p>;
  if (text === null) return <p role="alert">{t('原文暂不可用，请刷新摘要后重试。')}</p>;
  return <blockquote className="rm-message" data-testid="memory-original" style={{ marginInline: 0, padding: 12,
    borderInlineStart: '3px solid var(--dsw-alias-border-l1)', background: 'var(--dsw-alias-bg-layer-2)' }}>{text}</blockquote>;
}
