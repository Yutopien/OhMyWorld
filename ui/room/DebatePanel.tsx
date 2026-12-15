import { Fragment, useId, useState } from 'react';
import { debatePaths } from '../../src/domain/debate-argument';
import type { RoomReadView } from '../../src/contracts';
import { useRoomOperation, useRoomText } from '../room-client';
import type { RoomClient } from '../room-client';

const reasons = new Map([
  ['missing_argument', '未收到有效论点，请重试。'], ['interrupted', '发言已中断，请重试。'],
  ['assignee_unavailable', '当前辩手不可用。'], ['delivery_failed', '消息投递失败，请重试。'],
  ['budget_exhausted', '预算已耗尽，请提高预算后重试。'],
]);
const phases = {
  ready: '发送首条消息开始辩论', speaking: '正在发言', waiting: '等待用户裁决', blocked: '发言受阻', ended: '辩论已结束',
};
const verdicts = { pro: '正方胜', con: '反方胜', draw: '平局', stop: '停止辩论' };

export function DebatePanel({ room, client }: { room: RoomReadView; client: RoomClient }) {
  const t = useRoomText();
  const prefix = useId();
  const [message, setMessage] = useState('');
  const [note, setNote] = useState('');
  const [selected, setSelected] = useState<string[]>([]);
  const [selectedInputs, setSelectedInputs] = useState<string[]>([]);
  const { busy, error, perform } = useRoomOperation();
  const debate = room.debate;
  if (!debate) return null;
  const { topic, maxRounds, phase, reason, verdict, version, arguments: points, inputs } = debate;
  const current = points.length % 2 === 0 ? 'pro' : 'con';
  const round = phase === 'ended' ? Math.ceil(points.length / 2) : Math.min(maxRounds, Math.floor(points.length / 2) + 1);
  const sideName = (side: 'pro' | 'con') => {
    const member = room.members.find(item => item.agentId === debate[side]);
    return `${t(side === 'pro' ? '正方' : '反方')} · ${member?.name ?? debate[side]}`;
  };
  const numberById = new Map(points.map((point, index) => [point.id, index + 1]));
  const inputById = new Map(inputs.map((input, index) => [input.id, index + 1]));
  const replies = { pro: new Map<string, string>(), con: new Map<string, string>() };
  const rebuttals = new Map<string, string[]>();
  for (const point of points) {
    if (point.parentId) rebuttals.set(point.parentId, [...(rebuttals.get(point.parentId) ?? []), point.id]);
    for (const id of point.respondsTo) replies[point.side].set(id, point.id);
  }
  const references = (kind: 'input' | 'point', ids: string[]) => ids.map((id, index) => {
    const number = (kind === 'input' ? inputById : numberById).get(id);
    const label = t(kind === 'input' ? '查看用户消息' : '查看论点');
    return <Fragment key={id}>{index > 0 && ', '}{number === undefined ? id :
      <button className="rm-debate-ref" type="button" aria-label={`${label} #${number}`} onClick={event => {
        const target = event.currentTarget.ownerDocument.getElementById(`${prefix}-${kind}-${number}`);
        const viewport = target?.closest('.rm-root');
        const tall = target && viewport && target.clientHeight > viewport.clientHeight;
        target?.scrollIntoView?.({ block: tall ? 'start' : 'center' });
        target?.focus({ preventScroll: true });
      }}>#{number}</button>}</Fragment>;
  });
  const paths = debatePaths(points);
  const writable = room.status === 'active' && phase !== 'ended';
  const decide = (decision: keyof typeof verdicts | 'retry') =>
    void perform(() => client.action({ type: 'debateDecision', decision, version,
      ...(decision !== 'retry' && (note.trim() || selected.length || selectedInputs.length) && { basis: {
        note: note.trim(), argumentIds: selected, ...(selectedInputs.length > 0 && { inputIds: selectedInputs }),
      } }),
    }));
  return <section data-testid="debate-panel" data-phase={phase} className="rm-debate">
    <h3>{topic}</h3>
    <p>{sideName('pro')} / {sideName('con')}</p>
    <p role="status">{t('轮次')} {round} / {maxRounds} · {t(phases[phase])}
      {(phase === 'speaking' || phase === 'blocked') && ` · ${sideName(current)}`}</p>
    {points.length > 0 && <details className="rm-debate-tree" data-testid="debate-tree">
      <summary>{t('论点攻防树')}</summary>
      <ul>{points.filter(point => !rebuttals.has(point.id)).map(point => {
        const path = paths.get(point.id)!.map(number => points[number - 1]!);
        const available = path.every(item => item.text);
        const cited = path.every(item => selected.includes(item.id));
        return <li key={point.id}>
          <div>{path.map((item, index) => <span key={item.id}>
            {index > 0 && ' → '}{references('point', [item.id])}
          </span>)}</div>
          {writable && <button type="button" disabled={busy || !available || cited}
            onClick={() => setSelected(ids => [...new Set([...ids, ...path.map(item => item.id)])])}>
            {t(!available ? '路径中有原文不可用' : cited ? '已引用整条路径' : '引用整条路径')}
          </button>}
        </li>;
      })}</ul>
    </details>}
    {phase === 'speaking' && debate.activeInputIds && <p data-testid="debate-active-inputs">
      {t('本次发言包含的用户消息')} · {debate.activeInputIds.length ? references('input', debate.activeInputIds) : t('无')}
    </p>}
    {reason && <p className="rm-alert">{t(reasons.get(reason) ?? reason)}</p>}
    {verdict && <strong data-testid="debate-verdict" data-verdict={verdict}>{t('裁决结果')} · {t(verdict === 'stop' ? '已停止，未判胜负' : verdicts[verdict])}</strong>}
    {verdict && debate.basis && <div data-testid="debate-basis">
      {debate.basis.note && <p>{debate.basis.note}</p>}
      {!!debate.basis.inputIds?.length && <p>{t('引用用户消息')} · {references('input', debate.basis.inputIds)}</p>}
      {debate.basis.argumentIds.length > 0 && <p>{t('引用论点')} · {references('point', debate.basis.argumentIds)}</p>}
    </div>}
    {writable && <>
      {phase === 'waiting' && <p className="rm-alert">{t('已达轮次上限，新增意见仅记录，不再安排发言')}</p>}
      <form onSubmit={async event => {
        event.preventDefault();
        const text = message.trim();
        const agentId = room.rootAgentId;
        if (text && agentId && await perform(() => client.action({ type: 'chat', agentId, text }))) setMessage('');
      }}>
        <label>{t(phase === 'ready' ? '开场消息' : '插话')}<textarea data-testid="debate-message" rows={2} maxLength={65536}
          value={message} disabled={busy} onChange={event => setMessage(event.currentTarget.value)} /></label>
        <button type="submit" data-testid="debate-send" disabled={busy || !room.rootAgentId || !message.trim()}>{t('发送')}</button>
      </form>
      {phase === 'blocked' && <button type="button" disabled={busy} data-testid="debate-decision-retry"
        onClick={() => decide('retry')}>{t('重试发言')}</button>}
      <h4>{t('用户裁决')}</h4>
      {inputs.length > 0 && <small className="rm-muted">{t('可在下方勾选用户消息和论点作为裁决依据。')}</small>}
      <label>{t('裁决理由（选填）')}<textarea data-testid="debate-note" rows={2} maxLength={2000}
        value={note} disabled={busy} onChange={event => setNote(event.currentTarget.value)} /></label>
      {selectedInputs.length > 0 && <p data-testid="debate-cited-inputs">{t('引用用户消息')} · {references('input', selectedInputs)}</p>}
      {selected.length > 0 && <p>{t('引用论点')} · {references('point', selected)}</p>}
      <small className="rm-muted">{t('裁决或停止将立即结束辩论，操作不可撤销。')}</small>
      <div className="rm-actions">
        {(['pro', 'con', 'draw', 'stop'] as const).map(decision => <button key={decision} type="button" disabled={busy}
          data-testid={`debate-decision-${decision}`} onClick={() => decide(decision)}>{t(verdicts[decision])}</button>)}
      </div>
    </>}
    {error && <p role="alert">{error}</p>}
    {inputs.length > 0 && <section><h4>{t('用户消息')}</h4>
      {inputs.map((input, index) => <p key={input.id} id={`${prefix}-input-${index + 1}`} tabIndex={-1} data-testid="debate-input">
        {writable && (input.text.trim() || selectedInputs.includes(input.id)) ? <label>
          <input type="checkbox" disabled={busy} checked={selectedInputs.includes(input.id)} onChange={event => {
            const checked = event.currentTarget.checked;
            setSelectedInputs(ids => checked ? [...ids, input.id] : ids.filter(id => id !== input.id));
          }} />{t('引用此用户消息')} #{index + 1}
        </label> : `#${index + 1}`} {input.text || t('原文不可用')}
        {(['pro', 'con'] as const).map(side => {
          const reply = replies[side].get(input.id);
          return reply && <small key={side}> · {t(side === 'pro' ? '正方回应' : '反方回应')} {references('point', [reply])}</small>;
        })}
      </p>)}
      {(['pro', 'con'] as const).map(side => {
        const pending = inputs.flatMap(input => replies[side].has(input.id) ? [] : [input.id]);
        return <p key={side} data-testid={`debate-pending-${side}`}>
          {t(side === 'pro' ? '正方未回应' : '反方未回应')} · {pending.length ? references('input', pending) : t('无')}
        </p>;
      })}
    </section>}
    {points.length > 0 && <section><h4>{t('论点与回应')}</h4>
      {points.map((point, index) => <article key={point.id} id={`${prefix}-point-${index + 1}`} tabIndex={-1}
        data-testid="debate-argument" data-side={point.side}>
        <strong>#{index + 1} · {t('轮次')} {Math.floor(index / 2) + 1} · {sideName(point.side)}</strong>
        {point.parentId && <small> · {t('回应论点')} {references('point', [point.parentId])}</small>}
        {point.respondsTo.length > 0 && <small> · {t('回应用户消息')} {references('input', point.respondsTo)}</small>}
        {writable && (point.text || selected.includes(point.id)) && <label>
          <input type="checkbox" disabled={busy} checked={selected.includes(point.id)} onChange={event => {
            const checked = event.currentTarget.checked;
            setSelected(ids => checked ? [...ids, point.id] : ids.filter(id => id !== point.id));
          }} />{t('作为裁决依据')} #{index + 1}
        </label>}
        <p>{point.text || t('原文不可用')}</p>
        {rebuttals.has(point.id) && <small>{t('后续反驳')} {references('point', rebuttals.get(point.id)!)}</small>}
      </article>)}
    </section>}
  </section>;
}
