import { useEffect, useState } from 'react';
import type { RoomDashboardEntry } from '../../src/contracts';
import { roomErrorText, useRoomText } from '../room-client';
import type { RoomClient } from '../room-client';

export const modes = { roundtable: '自由圆桌', supervisor: '主管-专员', pipeline: '顺序流水线', debate: '对抗辩论' } as const;
export type OpenRoom = (roomId: string, approvalId?: string) => void;

/** 仅在大厅可见时读取跨房间摘要，手动刷新会取消尚未完成的请求。 */
export function RoomDashboard({ client, open }: { client: RoomClient; open: OpenRoom }) {
  const t = useRoomText();
  const [rows, setRows] = useState<readonly RoomDashboardEntry[]>();
  const [error, setError] = useState<unknown>();
  const [revision, setRevision] = useState(0);
  const [updated, setUpdated] = useState<Date>();
  const [search, setSearch] = useState('');
  const [phase, setPhase] = useState('');
  const [archived, setArchived] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      try {
        const next = await client.query({ type: 'dashboard' }, signal);
        if (signal.aborted) return;
        setRows(next);
        setError(undefined);
        setUpdated(new Date());
      } catch (reason) {
        if (signal.aborted) return;
        setRows(undefined);
        setUpdated(undefined);
        setError(reason);
      }
      timer = setTimeout(() => void refresh(), 15_000);
    }
    void refresh();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [client, revision]);

  const term = search.trim().toLowerCase();
  const scope = (rows ?? []).filter(row => (archived || row.status !== 'archived') &&
    `${row.title} ${row.roomId}`.toLowerCase().includes(term));
  const phases = new Map<string, number>();
  for (const row of scope) phases.set(row.phase, (phases.get(row.phase) ?? 0) + 1);
  const visible = scope.filter(row => !phase || row.phase === phase)
    .sort((a, b) => b.approvals.length - a.approvals.length || (b.tokens ?? -1) - (a.tokens ?? -1) || a.roomId.localeCompare(b.roomId));
  const queue = visible.flatMap(room => room.approvals.map(item => ({ room, item })))
    .sort((a, b) => a.item.createdAt - b.item.createdAt || a.item.approvalId.localeCompare(b.item.approvalId));
  const known = visible.filter(row => row.tokens !== null);
  const total = known.reduce((sum, row) => sum + (row.tokens ?? 0), 0);
  const label = (row: RoomDashboardEntry) => row.title || t('多智能体房间');
  return <section aria-label={t('跨房间仪表盘')} className="rm-hall">
    <style>{styles}</style>
    <header className="rm-actions"><h3>{t('跨房间仪表盘')}</h3>
      <button type="button" onClick={() => setRevision(n => n + 1)}>{t('刷新大厅')}</button>
      {updated && <small className="rm-muted">{t('更新于')} {updated.toLocaleTimeString()}</small>}
    </header>
    {error !== undefined && <p role="alert">{roomErrorText(error, t)}</p>}
    {!rows && error === undefined && <p role="status">{t('正在汇总房间')}</p>}
    {rows && <>
      <input type="search" aria-label={t('搜索房间名称或标识')} placeholder={t('搜索房间名称或标识')}
        value={search} onChange={event => { setSearch(event.target.value); setPhase(''); }} />
      <div className="rm-actions">
        <label><input type="checkbox" checked={archived} onChange={event => { setArchived(event.target.checked); setPhase(''); }} />{t('包含已归档房间')}</label>
      </div>
      <div className="rm-actions" role="group" aria-label={t('按房间阶段筛选')}>
        <button type="button" aria-pressed={!phase} onClick={() => setPhase('')}>{t('全部阶段')} {scope.length}</button>
        {phase && !phases.has(phase) && <button type="button" aria-pressed onClick={() => setPhase('')}>{t(phase)} 0</button>}
        {[...phases].map(([key, count]) => <button key={key} type="button" aria-pressed={phase === key}
          onClick={() => setPhase(phase === key ? '' : key)}>{t(key)} {count}</button>)}
      </div>
      <dl className="rm-hall-stats">
        <div><dt>{t('房间数')}</dt><dd>{visible.length}</dd></div>
        <div><dt>{t('待审批')}</dt><dd>{queue.length}</dd></div>
        <div><dt>{t('累计 Token')}</dt><dd>{known.length ? total.toLocaleString() : '—'}</dd></div>
      </dl>
      {known.length < visible.length && <p className="rm-muted">{t('未计入用量未知的房间')} · {visible.length - known.length}</p>}
      {!visible.length ? <p role="status">{t('当前筛选下没有房间')}</p> : <>
        <h4>{t('待审批队列')} · {queue.length}</h4>
        {!queue.length && <p className="rm-muted">{t('暂无待审批')}</p>}
        {queue.map(({ item, room }) => <button type="button" className="rm-hall-row" key={item.approvalId}
          onClick={() => open(room.roomId, item.approvalId)}>
          <strong>{label(room)}</strong><span>{t(item.kind === 'plan_approval' ? '计划审批' : '节点交接审批')} ↗</span>
          <small>{room.roomId} · {new Date(item.createdAt).toLocaleString()}</small>
        </button>)}
        <h4>{t('房间概览')}</h4>
        {visible.map(row => <button type="button" className="rm-hall-row" key={row.roomId}
          aria-current={row.roomId === client.roomId ? 'page' : undefined} onClick={() => open(row.roomId)}>
          <strong>{label(row)}</strong><span className="rm-tag">{t(row.phase)}</span>
          <small>{row.roomId === client.roomId && `${t('当前房间')} · `}{row.roomId}</small>
          <small>{t(modes[row.mode])} · {row.memberCount} {t('人')} · {row.tokens?.toLocaleString() ?? '—'} tokens · {t('待审批')} {row.approvals.length}</small>
          {total > 0 && row.tokens !== null && <meter min={0} max={total} value={row.tokens} aria-label={t('用量占比')} />}
        </button>)}
      </>}
    </>}
  </section>;
}

const styles = `
.rm-hall input[type=search] {width:100%;box-sizing:border-box}
.rm-hall .rm-actions h3 {margin:0 auto 0 0}
.rm-hall-stats {display:grid;grid-template-columns:1fr 1fr 1.6fr;gap:6px;margin:12px 0 16px;font-variant-numeric:tabular-nums}
.rm-hall-stats div {padding:10px 8px;border-radius:8px;background:var(--dsw-alias-bg-layer-2);min-width:0}
.rm-hall-stats dt,.rm-hall-row small {font-size:.85em;color:var(--dsw-alias-label-secondary)}
.rm-hall-stats dd {margin:4px 0 0;font-size:1.15em;font-weight:600}
.rm-root button.rm-hall-row {display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:center;gap:5px 8px;text-align:start;width:100%;padding:10px;margin-bottom:8px;overflow-wrap:anywhere}
.rm-hall-row small,.rm-hall-row meter {grid-column:1/-1;width:100%}
.rm-hall-row[aria-current] {box-shadow:inset 3px 0 var(--dsw-alias-label-primary)}
`;
