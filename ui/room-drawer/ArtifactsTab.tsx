/** @jsxRuntime automatic */
import { useEffect, useState } from 'react';
import type { RoomExecutionRef } from '../../src/contracts';
import type { ArtifactCheck } from '../../src/contracts/room-actions';
import type { ArtifactRecord } from '../../src/types';
import { roomErrorText, useRoomText } from '../room-client';
import type { RoomClient } from '../room-client';
import { ArtifactReference } from './TaskBoardTab';

const labels = { verified: '内容与历史副本校验通过', missing: '内容或历史副本缺失', corrupt: '内容或历史副本校验失败' } as const;
const pageSize = 30;
type Props = { client: RoomClient; openExecution: (ref: RoomExecutionRef, history: boolean) => void };

function VersionCard({ client, openExecution, row, count }: Props & { row: ArtifactRecord; count: number }) {
  const t = useRoomText();
  const [checking, setChecking] = useState(false);
  const [result, setResult] = useState<ArtifactCheck>();
  const [error, setError] = useState<unknown>();
  useEffect(() => {
    if (!checking) return;
    const controller = new AbortController();
    const { signal } = controller;
    void client.query({ type: 'verifyArtifact', artifactId: row.artifactId }, signal)
      .then(value => { if (!signal.aborted) setResult(value); }, reason => { if (!signal.aborted) setError(reason); })
      .finally(() => { if (!signal.aborted) setChecking(false); });
    return () => controller.abort();
  }, [client, row.artifactId, checking]);
  return <article className="room-drawer-card" style={{ overflowWrap: 'anywhere' }}>
    <strong>{row.source}</strong>
    <div>{row.size.toLocaleString()} B · {row.role && `${row.role} · `}{row.mime && `${row.mime} · `}{new Date(row.createdAt).toLocaleString()}</div>
    <div>{row.subjectId} · {t('执行次数')} {row.attempt}</div>
    <small className="rm-muted">{row.runId}</small>
    <div>SHA-256 · <code>{row.sha256}</code></div>
    {count > 1 && <span className="rm-tag">{t('相同内容引用数')} {count}</span>}
    <div className="rm-actions">
      <button type="button" disabled={checking} onClick={() => {
        setError(undefined); setResult(undefined); setChecking(true);
      }}>{t(checking ? '正在校验产物' : '校验完整性')}</button>
      <button type="button" onClick={() => openExecution({ runId: row.runId, subjectType: row.subjectType,
        subjectId: row.subjectId, attempt: row.attempt }, true)}>{t('查看执行详情')}</button>
    </div>
    {result && <p role={result === 'verified' ? 'status' : 'alert'}>{t(labels[result])}</p>}
    {error !== undefined && <p role="alert">{roomErrorText(error, t)}</p>}
    {result === 'verified' && <ArtifactReference path={row.historyPath} />}
  </article>;
}

export function ArtifactsTab(props: Props) {
  const t = useRoomText();
  const [rows, setRows] = useState<readonly ArtifactRecord[]>();
  const [error, setError] = useState<unknown>();
  const [revision, setRevision] = useState(0);
  const [query, setQuery] = useState('');
  const [duplicates, setDuplicates] = useState(false);
  const [limit, setLimit] = useState(pageSize);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void props.client.query({ type: 'artifacts' }, signal).then(value => {
      if (!signal.aborted) setRows(value);
    }, reason => { if (!signal.aborted) setError(reason); });
    return () => controller.abort();
  }, [props.client, revision]);
  const counts = new Map<string, number>();
  for (const row of rows ?? []) counts.set(row.sha256, (counts.get(row.sha256) ?? 0) + 1);
  const term = query.trim().toLowerCase();
  const filtered = (rows ?? []).filter(row => (!duplicates || counts.get(row.sha256)! > 1) &&
    [row.source, row.runId, row.subjectId, row.sha256].some(text => text.toLowerCase().includes(term)));
  return <section aria-label={t('产物库')}>
    <div className="rm-actions">
      <button type="button" onClick={() => {
        setRows(undefined); setError(undefined); setRevision(n => n + 1); setLimit(pageSize);
      }}>{t('刷新产物')}</button>
      {rows && <span>{t('文件版本数')} {rows.length} · {t('不同内容数')} {counts.size}</span>}
    </div>
    {error !== undefined && <p role="alert">{roomErrorText(error, t)}</p>}
    {!rows && error === undefined && <p role="status">{t('正在加载产物')}</p>}
    {rows && rows.length === 0 && <p role="status">{t('尚无登记的产物')}</p>}
    {!!rows?.length && <>
      <div className="rm-actions">
        <input type="search" aria-label={t('搜索路径、执行标识或摘要')} placeholder={t('搜索路径、执行标识或摘要')}
          value={query} onChange={event => { setQuery(event.target.value); setLimit(pageSize); }} />
        <label><input type="checkbox" checked={duplicates} onChange={event => {
          setDuplicates(event.target.checked); setLimit(pageSize);
        }} />{t('仅看重复内容')}</label>
      </div>
      {!filtered.length && <p role="status">{t('无匹配的产物')}</p>}
      {filtered.slice(0, limit).map(row => <VersionCard key={row.artifactId} {...props} row={row} count={counts.get(row.sha256)!} />)}
      {filtered.length > limit && <button type="button" onClick={() => setLimit(limit + pageSize)}>{t('加载更多产物')}</button>}
    </>}
  </section>;
}
