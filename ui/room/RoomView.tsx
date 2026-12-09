import { useEffect, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import type { RoomAction, RoomCreateSettings, RoomReadView, RoomTrajectoryRef } from '../../src/contracts';
import type { ModelReference } from '../../src/types';
import { AgentDetailDrawer } from '../agent-detail/AgentDetailDrawer';
import { RoomDrawer } from '../room-drawer/RoomDrawer';
import { RoomClientError, roomErrorText, useRoomText, useRoomView } from '../room-client';
import type { RoomClient } from '../room-client';
import { ModeSettings } from '../settings/ModeSettings';
import { MemberFilter } from './MemberFilter';
import { RoomTimeline } from './RoomTimeline';

const modes = { roundtable: '自由圆桌', supervisor: '主管-专员', pipeline: '顺序流水线', debate: '对抗辩论' } as const;
const runPhases = { pending: '待启动', running: '运行中', waiting_approval: '等待审批', needs_review: '待核验',
  completed: '已完成', failed: '失败', cancelled: '已终止', archived: '已归档' } as const;

/** 为原生会话行提供简明、无交互的房间状态。 */
export function RoomBadge({ room }: { room: RoomReadView }) {
  const t = useRoomText();
  const current = room.runs.find(run => ['running', 'waiting_approval', 'needs_review'].includes(run.status)) ??
    room.runs.reduce<RoomReadView['runs'][number] | undefined>((latest, run) => !latest || run.updatedAt > latest.updatedAt ? run : latest, undefined);
  const badge = [t(modes[room.mode]), `${room.members.length} ${t('人')}`,
    t(room.status === 'archived' ? '已归档' : current ? runPhases[current.status] : '待启动')].join(' · ');
  return <span title={badge} data-testid="multiagent-room-nav">{badge}</span>;
}

interface ModelOption { provider: string; model: string; label?: string }

function RoomCreate({ client, nativeModel }: { client: RoomClient; nativeModel?: ModelReference | null | undefined }) {
  const t = useRoomText();
  const [models, setModels] = useState<readonly ModelOption[]>([]);
  const [catalogError, setCatalogError] = useState<string>();
  const [mode, setMode] = useState<RoomReadView['mode']>('roundtable');
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<string>();
  const [modelOverride, setModelOverride] = useState<string>();
  const nativeIndex = models.findIndex(item => item.provider === nativeModel?.provider && item.model === nativeModel.model);
  const chosenModel = modelOverride ?? (nativeIndex < 0 ? '' : String(nativeIndex));
  const [templates, setTemplates] = useState<readonly { id: string; kind: string; name: string }[]>([]);
  useEffect(() => {
    const controller = new AbortController();
    void client.query({ type: 'models' }, controller.signal).then(data => {
      if (!Array.isArray(data)) return;
      setModels(data.flatMap(item => item !== null && typeof item === 'object' && !Array.isArray(item) &&
        typeof item.provider === 'string' && typeof item.model === 'string' ? [{ provider: item.provider, model: item.model,
          ...(typeof item.label === 'string' && { label: item.label }) }] : []));
    }).catch(error => { if (!controller.signal.aborted) setCatalogError(roomErrorText(error, t)); });
    void client.query({ type: 'templates' }, controller.signal).then(data => {
      if (!Array.isArray(data)) return;
      setTemplates(data.flatMap(item => item !== null && typeof item === 'object' && !Array.isArray(item) &&
        typeof item.templateId === 'string' && typeof item.kind === 'string' && typeof item.name === 'string' ?
        [{ id: item.templateId, kind: item.kind, name: item.name }] : []));
    }).catch(error => { if (!controller.signal.aborted) setCatalogError(roomErrorText(error, t)); });
    return () => controller.abort();
  }, [client]);

  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (mode === 'debate' || saving) return;
    const fields = new FormData(event.currentTarget);
    const selected = fields.get('model');
    const model = typeof selected === 'string' && selected !== '' ? models[Number(selected)] : undefined;
    if (!model) { setFailure(t('请先在 DSH 设置中配置模型渠道')); return; }
    const title = String(fields.get('title') ?? '').trim();
    const organizationTemplateId = String(fields.get('organization') ?? '');
    const pipelineTemplateId = String(fields.get('pipeline') ?? '');
    const summary = String(fields.get('summary') ?? '');
    const summarizationModel = summary === '' ? undefined : models[Number(summary)];
    const settings: RoomCreateSettings = {
      mode, ...(title && { title }), model: Number(selected) === nativeIndex && nativeModel ? nativeModel :
        { provider: model.provider, model: model.model },
      budget: { limit: Number(fields.get('budget')), policy: fields.get('policy') === 'terminate' ? 'terminate' : 'alert' },
      ...((organizationTemplateId || pipelineTemplateId) && { selection: {
        ...(organizationTemplateId && { organizationTemplateId }), ...(pipelineTemplateId && { pipelineTemplateId }),
      } }),
      ...(mode === 'supervisor' && { config: { executionMode: fields.get('execution') === 'autonomous' ? 'autonomous' : 'approval-required' } }),
      ...(mode === 'roundtable' && summarizationModel && { config: {
        summarizationModel: { provider: summarizationModel.provider, model: summarizationModel.model },
      } }),
    };
    setSaving(true);
    setFailure(undefined);
    try { await client.action({ type: 'create', settings }); }
    catch (error) { setFailure(roomErrorText(error, t)); }
    finally { setSaving(false); }
  }

  return <form data-testid="multiagent-room-create" onSubmit={event => void create(event)}>
    <h2>{t('创建房间')}</h2>
    <label>{t('协作模式')}<select value={mode} onChange={event => {
      const value = event.currentTarget.value;
      if (value === 'roundtable' || value === 'supervisor' || value === 'pipeline' || value === 'debate') setMode(value);
    }}>{Object.entries(modes).map(([value, label]) => <option key={value} value={value}>{t(label)}</option>)}</select></label>
    {mode === 'debate' ? <p>{t('对抗辩论目前仅供查看')}</p> : <>
      <p className="rm-muted">{t('同一工作区内，不同房间的写文件操作由用户或主控协调。')}</p>
      <label>{t('房间名称')}<input name="title" /></label>
      <label>{t('主控模型')}<select name="model" value={chosenModel} onChange={event => setModelOverride(event.currentTarget.value)} required>
        <option value="">{t('选择 DSH 模型')}</option>
        {models.map((model, index) => <option key={JSON.stringify([model.provider, model.model])} value={index}>
          {model.provider} / {model.label ?? model.model}</option>)}
      </select></label>
      {mode === 'supervisor' && <label>{t('执行模式')}<select name="execution">
        <option value="approval-required">{t('审批后执行')}</option><option value="autonomous">{t('自主执行')}</option>
      </select></label>}
      {templates.some(template => template.kind === 'organization') && <label>{t('组织模板')}<select name="organization">
        <option value="">{t('从空房间开始')}</option>
        {templates.filter(template => template.kind === 'organization').map(template => <option key={template.id} value={template.id}>{template.name}</option>)}
      </select></label>}
      {mode === 'pipeline' && templates.some(template => template.kind === 'pipeline') && <label>{t('流水线模板')}<select name="pipeline">
        <option value="">{t('从空房间开始')}</option>
        {templates.filter(template => template.kind === 'pipeline').map(template => <option key={template.id} value={template.id}>{template.name}</option>)}
      </select></label>}
      {mode === 'roundtable' && models.length > 0 && <label>{t('摘要模型')}<select name="summary">
        <option value="">{t('未配置')}</option>
        {models.map((model, index) => <option key={JSON.stringify([model.provider, model.model])} value={index}>
          {model.provider} / {model.label ?? model.model}</option>)}
      </select></label>}
      <label>{t('房间总预算')}<input name="budget" type="number" min={1} step={1} required /></label>
      <label>{t('超限处理')}<select name="policy"><option value="alert">{t('提醒')}</option><option value="terminate">{t('终止')}</option></select></label>
      {models.length === 0 && <p>{t('请先在 DSH 设置中配置模型渠道')}</p>}
      <button type="submit" disabled={saving || models.length === 0}>{t('创建房间')}</button>
    </>}
    {(failure || catalogError) && <p role="alert">{failure ?? catalogError}</p>}
  </form>;
}

function totalTokens(usage: RoomReadView['tokenUsage']): number | undefined {
  return usage && Object.values(usage).reduce((total, count) => total + count, 0);
}

function BudgetAlert({ label, limit, used, agentId, state, readOnly, change }: {
  label: string; limit: number; used?: number | undefined; agentId?: string | undefined;
  state: 'pending_ack' | 'terminate'; readOnly: boolean; change: (action: RoomAction) => void;
}) {
  const t = useRoomText();
  const [raising, setRaising] = useState(false);
  const [ending, setEnding] = useState(false);
  const target = agentId === undefined ? {} : { agentId };
  return <section className="rm-alert" aria-label={`${label} ${t('预算告警')}`}>
    <strong>{label} · {t(state === 'terminate' ? '已达预算上限并停止' : '已达预算上限')}</strong>
    <p>{used === undefined ? limit : `${used} / ${limit}`} tokens</p>
    {!readOnly && <div className="rm-actions">
      {state === 'pending_ack' && <button type="button" onClick={() => change({ type: 'acknowledgeBudget', ...target })}>{t('确认已知晓')}</button>}
      <button type="button" onClick={() => setRaising(!raising)}>{t('提高预算')}</button>
      {state === 'pending_ack' && <button type="button" onClick={() => setEnding(!ending)}>{t('终止')}</button>}
    </div>}
    {ending && !readOnly && <button type="button" onClick={() => { setEnding(false); change({ type: 'stopForBudget', ...target }); }}>{t('确认终止')}</button>}
    {raising && !readOnly && <form onSubmit={event => {
      event.preventDefault();
      change({ type: 'raiseBudget', ...target, limit: Number(new FormData(event.currentTarget).get('limit')) });
    }}><label>{t('新预算')}<input name="limit" type="number" min={Math.max(used ?? limit, limit) + 1} required /></label>
      <button type="submit">{t('保存预算')}</button></form>}
  </section>;
}

function RoomBody({ room, client, openTrajectory }: {
  room: RoomReadView; client: RoomClient; openTrajectory: (ref: RoomTrajectoryRef) => void;
}) {
  const t = useRoomText();
  const [panel, setPanel] = useState<'timeline' | 'drawer' | 'settings'>('timeline');
  const [agentId, setAgentId] = useState<string>();
  const [failure, setFailure] = useState<string>();
  const [message, setMessage] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [archiveConfirmation, setArchiveConfirmation] = useState(false);
  const readOnly = room.status === 'archived' || room.mode === 'debate';
  const change = (action: RoomAction) => {
    setFailure(undefined);
    void client.action(action).catch(error => setFailure(roomErrorText(error, t)));
  };

  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!room.rootAgentId || readOnly || !message.trim() || submitting) return;
    const text = message.trim();
    setSubmitting(true);
    setFailure(undefined);
    try { await client.action({ type: 'chat', agentId: room.rootAgentId, text }); setMessage(''); }
    catch (error) { setFailure(roomErrorText(error, t)); }
    finally { setSubmitting(false); }
  }

  return <>
    <header className="rm-header">
      <h2>{room.title || t('多智能体房间')}</h2>
      <RoomBadge room={room} />
    </header>
    {room.status === 'archived' && <div className="rm-alert">{t('房间已归档，可只读查看。恢复后请手动继续。')}
      <button type="button" onClick={() => change({ type: 'restoreRoom' })}>{t('恢复房间')}</button></div>}
    {room.budgetAlertState === 'pending_ack' || room.budgetAlertState === 'terminate' ?
      <BudgetAlert label={t('房间总预算')} state={room.budgetAlertState} limit={room.budget.limit} used={totalTokens(room.tokenUsage)}
        readOnly={readOnly} change={change} /> : null}
    {room.members.map(member => (member.budget && (member.budgetAlertState === 'pending_ack' || member.budgetAlertState === 'terminate')) &&
      <BudgetAlert key={member.agentId} label={member.name} state={member.budgetAlertState} limit={member.budget.limit} used={totalTokens(member.tokenUsage)}
        agentId={member.agentId} readOnly={readOnly} change={change} />)}
    <nav className="rm-actions" aria-label={t('房间导航')}>
      <button type="button" aria-pressed={panel === 'timeline'} onClick={() => setPanel('timeline')}>{t('时间线')}</button>
      <button type="button" aria-pressed={panel === 'drawer'} onClick={() => setPanel('drawer')}>{t('房间详情')}</button>
      <button type="button" aria-pressed={panel === 'settings'} onClick={() => setPanel('settings')}>{t('房间设置')}</button>
    </nav>
    {(room.pendingApprovalCount > 0 || room.pendingRecoveryCount > 0) && <p className="rm-line-meta" aria-live="polite">
      {room.pendingApprovalCount > 0 && <span className="rm-tag">{t('待审批')} {room.pendingApprovalCount}</span>}
      {room.pendingRecoveryCount > 0 && <span className="rm-tag">{t('待恢复')} {room.pendingRecoveryCount}</span>}
    </p>}
    {failure && <p role="alert">{failure}</p>}
    {panel === 'timeline' && <>
      <MemberFilter room={room} readOnly={readOnly} change={change} />
      <RoomTimeline room={room} openTrajectory={openTrajectory} />
      {!readOnly && room.rootAgentId && <form className="rm-compose" onSubmit={event => void send(event)}>
        <label>{t('房间消息')}<textarea rows={2} value={message} disabled={submitting} onChange={event => setMessage(event.currentTarget.value)} /></label>
        <button type="submit" disabled={submitting || !message.trim()}>{t('发送')}</button>
      </form>}
    </>}
    {panel === 'drawer' && <RoomDrawer room={room} client={client} readOnly={readOnly} openAgent={setAgentId} openTrajectory={openTrajectory} />}
    {panel === 'settings' && <>
      <ModeSettings room={room} client={client} readOnly={readOnly} onClose={() => setPanel('timeline')} openTrajectory={openTrajectory} />
      {!readOnly && <section aria-label={t('房间管理')}>
        <form key={room.title} onSubmit={event => {
          event.preventDefault();
          const title = String(new FormData(event.currentTarget).get('title') ?? '').trim();
          if (title && title !== room.title) change({ type: 'rename', title });
        }}><label>{t('重命名房间')}<input name="title" defaultValue={room.title} required /></label>
          <button type="submit">{t('保存名称')}</button>
        </form>
        <div className="rm-actions">
          {archiveConfirmation ? <>
            <button type="button" onClick={() => { setArchiveConfirmation(false); change({ type: 'archiveRoom' }); }}>{t('确认归档')}</button>
            <button type="button" onClick={() => setArchiveConfirmation(false)}>{t('取消')}</button>
          </> : <button type="button" onClick={() => setArchiveConfirmation(true)}>{t('归档房间')}</button>}
        </div>
      </section>}
    </>}
    {agentId && <AgentDetailDrawer key={agentId} room={room} client={client} agentId={agentId} readOnly={readOnly}
      onClose={() => setAgentId(undefined)} openTrajectory={openTrajectory} />}
  </>;
}

/** 原生右侧栏中的房间主视图。 */
export function RoomView({ client, openTrajectory, nativeModel }: {
  client: RoomClient; openTrajectory: (ref: RoomTrajectoryRef) => void; nativeModel?: ModelReference | null | undefined;
}) {
  const t = useRoomText();
  const state = useRoomView(client);
  let inner: ReactNode = <p role="status">{t('正在读取房间')}</p>;
  if (state?.room) inner = <RoomBody key={client.roomId} room={state.room} client={client} openTrajectory={openTrajectory} />;
  else if (state?.error instanceof RoomClientError && state.error.code === 'room/setup-required') inner = <RoomCreate client={client} nativeModel={nativeModel} />;
  else if (state?.error) inner = <p role="alert">{roomErrorText(state.error, t)}</p>;
  return <div className="rm-root" data-testid="multiagent-room">
    <style>{styles}</style>
    {state?.room && state.error !== undefined && <p role="status">{t('暂时无法刷新房间')} · {roomErrorText(state.error, t)}</p>}
    {inner}
  </div>;
}

const styles = `
.rm-root {box-sizing:border-box; height:100%; overflow:auto; padding:16px; color:var(--dsw-alias-label-primary); background:var(--dsw-alias-bg-layer-1); font:inherit; overflow-wrap:anywhere;}
.rm-root h2,.rm-root h3 {margin:0 0 10px; line-height:1.25;}
.rm-root h2 {font-size:1.15rem;} .rm-root h3 {font-size:1rem;}
.rm-root h4,.rm-root p,.rm-root ul,.rm-root ol {margin:6px 0;}
.rm-root section,.rm-root details {margin-block:10px;}
.rm-root form,.rm-root fieldset {display:grid; gap:8px; min-width:0;}
.rm-root fieldset,.rm-root details,.rm-alert {border:1px solid var(--dsw-alias-border-l1); border-radius:8px; padding:10px;}
.rm-root label {display:flex; flex-wrap:wrap; align-items:center; gap:6px;}
.rm-root input:not([type=checkbox]),.rm-root textarea,.rm-root select {box-sizing:border-box; width:100%; color:inherit; background:var(--dsw-alias-bg-layer-1); border:1px solid var(--dsw-alias-border-l2); border-radius:6px; padding:6px 8px; font:inherit;}
.rm-root button {width:fit-content; font:inherit; color:inherit; background:var(--dsw-alias-bg-layer-1); border:1px solid var(--dsw-alias-border-l2); border-radius:6px; padding:4px 8px; cursor:pointer;}
.rm-root button:hover:not(:disabled),.rm-root [aria-pressed=true],.rm-root [aria-selected=true] {background:var(--dsw-alias-bg-layer-2);}
.rm-root button:disabled {opacity:.55; cursor:default;}
.rm-root [role=alert] {color:var(--dsw-alias-state-error-primary);}
.rm-header,.rm-actions,.rm-line-meta,.room-drawer-tabs {display:flex; gap:6px; flex-wrap:wrap; align-items:center; margin-block:8px;}
.rm-header {align-items:baseline; justify-content:space-between;}
.rm-line-meta time {margin-inline-start:auto; white-space:nowrap;}
.rm-line-meta time,.rm-muted {color:var(--dsw-alias-label-secondary);}
.rm-root summary {cursor:pointer;}
.rm-alert {margin-block:10px; background:var(--dsw-alias-bg-layer-2); border-inline-start:3px solid var(--dsw-alias-state-warn-primary);}
.rm-tag {padding:1px 6px; border-radius:5px; background:var(--dsw-alias-bg-layer-2);}
.rm-root .rm-timeline {list-style:none; padding:0;}
.rm-timeline>li {padding:8px 0; border-bottom:1px solid var(--dsw-alias-border-l1);}
.rm-message,.rm-root pre {white-space:pre-wrap; overflow-wrap:anywhere;} .rm-compose {margin-block:14px;}
`;
