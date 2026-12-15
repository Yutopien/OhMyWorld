import { useEffect, useId, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import type { RoomAction, RoomCreateSettings, RoomReadView, RoomTrajectoryRef } from '../../src/contracts';
import type { ModelReference } from '../../src/types';
import { AgentDetailDrawer } from '../agent-detail/AgentDetailDrawer';
import { RoomDrawer } from '../room-drawer/RoomDrawer';
import { RoomClientError, roomErrorText, useRoomOperation, useRoomText, useRoomView } from '../room-client';
import type { RoomClient } from '../room-client';
import { ModeSettings, RoomAdvancedSettingsFields, readRoomAdvancedSettings } from '../settings';
import { validDebateNames } from '../../src/types/rooms';
import { DebatePanel } from './DebatePanel';
import { MemberFilter } from './MemberFilter';
import { RoomChat } from './RoomChat';
import { RoomMemoryPanel } from './RoomMemoryPanel';
import { RoomTimeline, useRoomEventFilter } from './RoomTimeline';
import type { RoomMessageRenderer } from './RoomTimeline';
import { rememberRoundtableView } from './view-preference';
import { isRoomCreateTemplate, RoomTemplateSkillPreview } from './RoomTemplateSkillPreview';
import type { RoomCreateTemplate } from './RoomTemplateSkillPreview';

import { roomPhase } from '../../src/contracts';
import { modes, RoomDashboard } from './RoomDashboard';
import type { OpenRoom } from './RoomDashboard';

type HallNavigation = { openRoom?: OpenRoom | undefined; initialApproval?: string | undefined };

const strategies = [
  { id: '', label: '经典轮转', help: '点名优先，通常按成员加入顺序轮流发言。' },
  { id: 'bidding', label: '意愿竞价', help: '成员用 0–100 分表示发言意愿，分数高的先发言。' },
  { id: 'blackboard', label: '黑板协作', help: '成员共享黑板内容，能补充更多缺漏的成员优先发言。' },
  { id: 'swarm', label: '动态接力', help: '由上一位发言成员选择下一位发言人。' },
  { id: 'moa', label: '分层融合（MoA）', help: '成员先独立提出方案，最后一位成员综合各方提案。' },
  { id: 'jury', label: '陪审团投票', help: '成员投票选出第一位发言人。' },
];

function RoundtableStrategyField() {
  const t = useRoomText();
  const helpId = useId();
  const [selection, setSelection] = useState('');
  const strategy = strategies.find(item => item.id === selection);
  return <>
    <label>{t('圆桌策略')}<select name="strategy" aria-describedby={helpId} value={selection}
      onChange={event => setSelection(event.currentTarget.value)}>
      {strategies.map(item => <option key={item.id} value={item.id}>{t(item.label)}</option>)}
      <option value="custom">{t('自定义策略')}</option>
    </select></label>
    {!strategy && <label>{t('策略 ID')}<input name="customStrategy" required pattern="\s*[a-z][a-z0-9_\-]{0,63}\s*" aria-describedby={helpId} /></label>}
    <small className="rm-muted" id={helpId}>{strategy ? t(strategy.help) : t('输入主机已注册的 ID，以小写字母开头，最多 64 位，可含小写字母、数字、下划线和连字符。')}</small>
  </>;
}

/** 为原生会话行提供简明、无交互的房间状态。 */
export function RoomBadge({ room, showStrategy = false }: { room: RoomReadView; showStrategy?: boolean }) {
  const t = useRoomText();
  const id = room.configSnapshot.roundtableStrategy ?? '';
  const strategy = strategies.find(item => item.id === (id === 'classic' ? '' : id));
  const badge = [t(modes[room.mode]), ...(showStrategy && room.mode === 'roundtable' ? [strategy ? t(strategy.label) : id] : []),
    `${room.members.length} ${t('人')}`, t(roomPhase(room))].join(' · ');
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
  const budgetHelpId = useId();
  const [modelOverride, setModelOverride] = useState<string>();
  const nativeIndex = models.findIndex(item => item.provider === nativeModel?.provider && item.model === nativeModel.model);
  const chosenModel = modelOverride ?? (nativeIndex < 0 ? '' : String(nativeIndex));
  const [templates, setTemplates] = useState<readonly RoomCreateTemplate[]>([]);
  const [organizationId, setOrganizationId] = useState('');
  const [pipelineId, setPipelineId] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    void client.query({ type: 'models' }, controller.signal).then(data => {
      if (!Array.isArray(data)) return;
      setModels(data.flatMap(item => item !== null && typeof item === 'object' && !Array.isArray(item) &&
        typeof item.provider === 'string' && typeof item.model === 'string' ? [{ provider: item.provider, model: item.model,
          ...(typeof item.label === 'string' && { label: item.label }) }] : []));
    }).catch(error => { if (!controller.signal.aborted) setCatalogError(roomErrorText(error, t)); });
    void client.query({ type: 'templates' }, controller.signal).then(data => {
      if (Array.isArray(data)) setTemplates(data.filter(isRoomCreateTemplate));
    }).catch(error => { if (!controller.signal.aborted) setCatalogError(roomErrorText(error, t)); });
    return () => controller.abort();
  }, [client]);

  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving) return;
    const fields = new FormData(event.currentTarget);
    const selected = fields.get('model');
    const model = typeof selected === 'string' && selected !== '' ? models[Number(selected)] : undefined;
    if (!model) { setFailure(t('请先在 DSH 设置中配置模型渠道')); return; }
    const title = String(fields.get('title') ?? '').trim();
    const organizationTemplateId = String(fields.get('organization') ?? '');
    const pipelineTemplateId = String(fields.get('pipeline') ?? '');
    const roundtableStrategy = String(fields.get('customStrategy') ?? fields.get('strategy') ?? '').trim();
    const summary = String(fields.get('summary') ?? '');
    const summarizationModel = summary === '' ? undefined : models[Number(summary)];
    const debate = mode === 'debate' ? {
      topic: String(fields.get('topic') ?? '').trim(), pro: String(fields.get('pro') ?? '').trim(),
      con: String(fields.get('con') ?? '').trim(), maxRounds: Number(fields.get('maxRounds')),
    } : undefined;
    if (debate && !validDebateNames(debate)) {
      setFailure(t('请填写辩题及与主持人互不重名的两位辩手，轮数为 1 至 20 的整数。'));
      return;
    }
    const advanced = debate ? {} : readRoomAdvancedSettings(fields);
    if (!advanced) { setFailure(t('高级设置超出允许范围，请检查输入')); return; }
    const { maxMembers, ...limits } = advanced;
    const config: RoomCreateSettings['config'] = {
      ...limits,
      ...(fields.has('gitWorktrees') && { gitWorktrees: true }),
      ...(typeof maxMembers === 'number' && { maxMembers }),
      ...(mode === 'supervisor' && { executionMode: fields.get('execution') === 'autonomous' ? 'autonomous' : 'approval-required' }),
      ...(mode === 'roundtable' && roundtableStrategy && { roundtableStrategy }),
      ...(mode === 'roundtable' && summarizationModel && { summarizationModel: {
        provider: summarizationModel.provider, model: summarizationModel.model,
      } }),
    };
    const settings: RoomCreateSettings = {
      mode, ...(debate && { debate }), ...(title && { title }), model: Number(selected) === nativeIndex && nativeModel ? nativeModel :
        { provider: model.provider, model: model.model },
      budget: { limit: Number(fields.get('budget')), policy: fields.get('policy') === 'terminate' ? 'terminate' : 'alert' },
      ...((organizationTemplateId || pipelineTemplateId) && { selection: {
        ...(organizationTemplateId && { organizationTemplateId }), ...(pipelineTemplateId && { pipelineTemplateId }),
      } }),
      ...(Object.keys(config).length > 0 && { config }),
    };
    setSaving(true);
    setFailure(undefined);
    try {
      await client.action({ type: 'create', settings });
      if (mode === 'roundtable') rememberRoundtableView(client.roomId);
    } catch (error) { setFailure(roomErrorText(error, t)); }
    finally { setSaving(false); }
  }

  return <form data-testid="multiagent-room-create" onSubmit={event => void create(event)}>
    <h2>{t('创建房间')}</h2>
    <label>{t('协作模式')}<select value={mode} onChange={event => {
      const value = event.currentTarget.value;
      if (value === 'roundtable' || value === 'supervisor' || value === 'pipeline' || value === 'debate') {
        setMode(value);
        if (value !== 'pipeline') setPipelineId('');
        if (value === 'debate') setOrganizationId('');
      }
    }}>{Object.entries(modes).map(([value, label]) => <option key={value} value={value}>{t(label)}</option>)}</select></label>
    {mode === 'roundtable' && <RoundtableStrategyField />}
    {mode === 'debate' ? <fieldset disabled={saving}>
      <legend>{t('对抗辩论')}</legend>
      <label>{t('辩题')}<textarea data-testid="debate-topic" name="topic" rows={2} maxLength={65536} required /></label>
      <label>{t('正方名称')}<input data-testid="debate-pro" name="pro" maxLength={512} defaultValue={t('正方')} required /></label>
      <label>{t('反方名称')}<input data-testid="debate-con" name="con" maxLength={512} defaultValue={t('反方')} required /></label>
      <label>{t('轮次上限')}<input data-testid="debate-max-rounds" name="maxRounds" type="number" min={1} max={20} step={1} defaultValue={3} required /></label>
      <small>{t('双方使用主控模型，各自独立发言。每轮正反方各发言一次，您可随时插话或裁决。')}</small>
    </fieldset> : <>
      <p className="rm-muted">{t('同一工作区内，不同房间的写文件操作由用户或主控协调。')}</p>
      <label><input type="checkbox" name="gitWorktrees" />{t('为每位成员创建独立 Git 工作树')}</label>
      <p className="rm-muted">{t('需要有提交记录的 Git 仓库根目录。成员从当前提交开始，主控留在原目录。仅建房时可选，合并需手动确认。')}</p>
    </>}
      <label>{t('房间名称')}<input name="title" /></label>
      <label>{t('主控模型')}<select name="model" value={chosenModel} onChange={event => setModelOverride(event.currentTarget.value)} required>
        <option value="">{t('选择 DSH 模型')}</option>
        {models.map((model, index) => <option key={JSON.stringify([model.provider, model.model])} value={index}>
          {model.provider} / {model.label ?? model.model}</option>)}
      </select></label>
      {mode === 'supervisor' && <label>{t('执行模式')}<select name="execution">
        <option value="approval-required">{t('审批后执行')}</option><option value="autonomous">{t('自主执行')}</option>
      </select></label>}
      {mode !== 'debate' && templates.some(template => template.kind === 'organization') && <label>{t('组织模板')}
        <select name="organization" value={organizationId} onChange={event => setOrganizationId(event.currentTarget.value)}>
          <option value="">{t('从空房间开始')}</option>
          {templates.filter(template => template.kind === 'organization').map(template =>
            <option key={template.templateId} value={template.templateId}>{template.name}</option>)}
        </select>
      </label>}
      {mode === 'pipeline' && templates.some(template => template.kind === 'pipeline') && <label>{t('流水线模板')}
        <select name="pipeline" value={pipelineId} onChange={event => setPipelineId(event.currentTarget.value)}>
          <option value="">{t('从空房间开始')}</option>
          {templates.filter(template => template.kind === 'pipeline').map(template =>
            <option key={template.templateId} value={template.templateId}>{template.name}</option>)}
        </select>
      </label>}
      <RoomTemplateSkillPreview client={client} templates={templates} organizationId={organizationId} pipelineId={pipelineId} />
      {mode === 'roundtable' && models.length > 0 && <label>{t('摘要模型')}<select name="summary">
        <option value="">{t('未配置')}</option>
        {models.map((model, index) => <option key={JSON.stringify([model.provider, model.model])} value={index}>
          {model.provider} / {model.label ?? model.model}</option>)}
      </select></label>}
      <label>{t('房间总预算')}
        <input name="budget" type="number" min={0} step={1} defaultValue={0} required aria-describedby={budgetHelpId} />
      </label>
      <small id={budgetHelpId} className="rm-muted">{t('0 表示不限预算')}</small>
      <label>{t('超限处理')}<select name="policy"><option value="alert">{t('提醒')}</option><option value="terminate">{t('终止')}</option></select></label>
      {mode !== 'debate' && <fieldset disabled={saving}>
        <legend>{t('高级设置')}</legend>
        <RoomAdvancedSettingsFields />
      </fieldset>}
      {models.length === 0 && <p>{t('请先在 DSH 设置中配置模型渠道')}</p>}
      <button type="submit" disabled={saving || models.length === 0}>{t('创建房间')}</button>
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
    }}><label>{t('新预算')}<input name="limit" type="number" min={agentId === undefined ? 0 : Math.max(used ?? limit, limit) + 1}
      step={1} required /></label>
      {agentId === undefined && <small className="rm-muted">{t('0 表示不限预算')}</small>}
      <button type="submit">{t('保存预算')}</button></form>}
  </section>;
}

function RoomBody({ room, client, openTrajectory, embedded, renderMessage, openRoom, initialApproval }: HallNavigation & {
  room: RoomReadView; client: RoomClient; openTrajectory: (ref: RoomTrajectoryRef) => void; embedded: boolean;
  renderMessage?: RoomMessageRenderer | undefined;
}) {
  const t = useRoomText();
  const [panel, setPanel] = useState<'timeline' | 'memory' | 'drawer' | 'settings' | 'dashboard'>(initialApproval ? 'drawer' : 'timeline');
  const [approval, setApproval] = useState(initialApproval);
  const eventFilter = useRoomEventFilter();
  const [agentId, setAgentId] = useState<string>();
  const [failure, setFailure] = useState<string>();
  const [message, setMessage] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [confirmation, setConfirmation] = useState<'archiveRoom' | 'terminateAll'>();
  const [lifecycleNotice, setLifecycleNotice] = useState('');
  const lifecycle = useRoomOperation();
  const [decidingRoundtable, setDecidingRoundtable] = useState(false);
  const archived = room.status === 'archived';
  const readOnly = room.status === 'archived' || room.mode === 'debate';
  const change = (action: RoomAction) => {
    setFailure(undefined);
    return client.action(action).then(result => {
      if (action.type === 'raiseBudget' && result === false) setFailure(t('预算未更新'));
    }).catch(error => setFailure(roomErrorText(error, t)));
  };

  async function applyLifecycle(type: 'archiveRoom' | 'restoreRoom' | 'terminateAll') {
    setLifecycleNotice('');
    if (await lifecycle.perform(() => client.action({ type }))) {
      setConfirmation(undefined);
      if (type === 'terminateAll') setLifecycleNotice(t('房间运行已终止'));
    }
  }

  function navigate(next: typeof panel) {
    setConfirmation(undefined);
    setApproval(undefined);
    setPanel(next);
  }

  const decideRoundtable = (decision: 'continue' | 'finish') => {
    setDecidingRoundtable(true);
    void change({ type: 'roundtableDecision', decision }).finally(() => setDecidingRoundtable(false));
  };
  const roundtableDecision = !readOnly && room.roundtableWaiting && <div className="rm-alert">
    <p role="status">{t('已达到圆桌轮次上限，请选择继续或结束。')}</p>
    <div className="rm-actions">
      <button type="button" disabled={decidingRoundtable} onClick={() => decideRoundtable('continue')}>{t('继续讨论')}</button>
      <button type="button" disabled={decidingRoundtable} onClick={() => decideRoundtable('finish')}>{t('结束讨论')}</button>
    </div>
  </div>;

  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!room.rootAgentId || readOnly || room.roundtableWaiting || !message.trim() || submitting) return;
    const text = message.trim();
    setSubmitting(true);
    setFailure(undefined);
    try { await client.action({ type: 'chat', agentId: room.rootAgentId, text }); setMessage(''); }
    catch (error) { setFailure(roomErrorText(error, t)); }
    finally { setSubmitting(false); }
  }

  return <>
    <header className="rm-header">
      {!embedded && <h2>{room.title || t('多智能体房间')}</h2>}
      <RoomBadge room={room} showStrategy />
    </header>
    {room.status === 'archived' && <div className="rm-alert">{t('房间已归档，可只读查看。恢复后请手动继续。')}
      <button type="button" disabled={lifecycle.busy} onClick={() => void applyLifecycle('restoreRoom')}>{t('恢复房间')}</button></div>}
    {lifecycle.error && <p role="alert">{lifecycle.error}</p>}
    {lifecycleNotice && <p role="status">{lifecycleNotice}</p>}
    {room.budget.limit > 0 && (room.budgetAlertState === 'pending_ack' || room.budgetAlertState === 'terminate') ?
      <BudgetAlert label={t('房间总预算')} state={room.budgetAlertState} limit={room.budget.limit} used={totalTokens(room.tokenUsage)}
        readOnly={archived} change={change} /> : null}
    {room.members.map(member => (member.budget && (member.budgetAlertState === 'pending_ack' || member.budgetAlertState === 'terminate')) &&
      <BudgetAlert key={member.agentId} label={member.name} state={member.budgetAlertState} limit={member.budget.limit} used={totalTokens(member.tokenUsage)}
        agentId={member.agentId} readOnly={archived} change={change} />)}
    <nav className="rm-actions" aria-label={t('房间导航')}>
      <button type="button" aria-pressed={panel === 'timeline'} onClick={() => navigate('timeline')}>{t('时间线')}</button>
      <button type="button" aria-pressed={panel === 'memory'} onClick={() => navigate('memory')}>{t('房间摘要')}</button>
      <button type="button" aria-pressed={panel === 'drawer'} onClick={() => navigate('drawer')}>{t('房间详情')}</button>
      <button type="button" aria-pressed={panel === 'settings'} onClick={() => navigate('settings')}>{t('房间设置')}</button>
      {openRoom && <button type="button" aria-pressed={panel === 'dashboard'} onClick={() => navigate('dashboard')}>{t('房间大厅')}</button>}
    </nav>
    {panel === 'dashboard' && openRoom && <RoomDashboard client={client} open={(id, approvalId) => {
      if (id !== room.roomId) return openRoom(id, approvalId);
      navigate(approvalId ? 'drawer' : 'timeline');
      setApproval(approvalId);
    }} />}
    {panel !== 'dashboard' && (room.pendingApprovalCount > 0 || room.pendingRecoveryCount > 0) && <p className="rm-line-meta" aria-live="polite">
      {room.pendingApprovalCount > 0 && <span className="rm-tag">{t('待审批')} {room.pendingApprovalCount}</span>}
      {room.pendingRecoveryCount > 0 && <span className="rm-tag">{t('待恢复')} {room.pendingRecoveryCount}</span>}
    </p>}
    {failure && <p role="alert">{failure}</p>}
    {panel !== 'timeline' && panel !== 'dashboard' && roundtableDecision}
    {panel === 'timeline' && (room.mode === 'debate' && room.debate ? <DebatePanel key={room.roomId} room={room} client={client} /> : <>
      <MemberFilter room={room} readOnly={readOnly} change={change} />
      {eventFilter.controls}
      <RoomTimeline room={room} openTrajectory={openTrajectory} eventKinds={eventFilter.kinds} renderMessage={renderMessage} />
      {!readOnly && room.rootAgentId && <form className="rm-compose" onSubmit={event => void send(event)}>
        {roundtableDecision}
        <label>{t('房间消息')}<textarea rows={2} value={message} disabled={submitting || room.roundtableWaiting}
          placeholder={room.mode === 'roundtable' ? t('可输入 @成员名 点名发言') : undefined}
          onChange={event => setMessage(event.currentTarget.value)} /></label>
        <button type="submit" disabled={submitting || room.roundtableWaiting || !message.trim()}>{t('发送')}</button>
      </form>}
    </>)}
    {panel === 'memory' && <RoomMemoryPanel client={client} onClose={() => navigate('timeline')} />}
    {panel === 'drawer' && <RoomDrawer initialApproval={approval} room={room} client={client} readOnly={readOnly} openAgent={setAgentId} openTrajectory={openTrajectory} />}
    {panel === 'settings' && <>
      <ModeSettings room={room} client={client} readOnly={archived} onClose={() => navigate('timeline')} openTrajectory={openTrajectory} />
      {!archived && <section aria-label={t('房间管理')}>
        {!readOnly && <form key={room.title} onSubmit={event => {
          event.preventDefault();
          const title = String(new FormData(event.currentTarget).get('title') ?? '').trim();
          if (title && title !== room.title) change({ type: 'rename', title });
        }}><label>{t('重命名房间')}<input name="title" defaultValue={room.title} required /></label>
          <button type="submit">{t('保存名称')}</button>
        </form>}
        {confirmation === 'terminateAll' && <p>{t('会终止房间内的运行，保留已经送达的待处理消息。')}</p>}
        <div className="rm-actions">
          {confirmation ? <>
            <button type="button" disabled={lifecycle.busy} onClick={() => void applyLifecycle(confirmation)}>
              {t(confirmation === 'archiveRoom' ? '确认归档' : '确认终止全部')}</button>
            <button type="button" disabled={lifecycle.busy} onClick={() => setConfirmation(undefined)}>{t('取消')}</button>
          </> : <>
            {!readOnly && <button type="button" disabled={lifecycle.busy} onClick={() => setConfirmation('terminateAll')}>{t('终止全部')}</button>}
            <button type="button" disabled={lifecycle.busy} onClick={() => setConfirmation('archiveRoom')}>{t('归档房间')}</button>
          </>}
        </div>
      </section>}
    </>}
    {agentId && <AgentDetailDrawer key={agentId} room={room} client={client} agentId={agentId} readOnly={readOnly}
      onClose={() => setAgentId(undefined)} openTrajectory={openTrajectory} />}
  </>;
}

/** 房间界面可显示在右侧栏，也可嵌入自由圆桌的原生会话主体。 */
export function RoomView({ client, openTrajectory, nativeModel, surface = 'sidebar', renderMessage, openRoom, initialApproval }: HallNavigation & {
  client: RoomClient;
  openTrajectory: (ref: RoomTrajectoryRef) => void;
  renderMessage?: RoomMessageRenderer | undefined;
  nativeModel?: ModelReference | null | undefined;
  /** 原生圆桌页只接纳已建立的自由圆桌房间。 */
  surface?: 'sidebar' | 'roundtable';
}) {
  const t = useRoomText();
  const state = useRoomView(client);
  const room = state?.room;
  const embedded = surface === 'roundtable';
  const showRoom = room !== undefined && (!embedded || room.mode === 'roundtable');
  let inner: ReactNode = <p role="status">{t('正在读取房间')}</p>;
  if (showRoom) {
    inner = embedded
      ? <RoomChat key={client.roomId} room={room} client={client} openTrajectory={openTrajectory}
          renderMessage={renderMessage} badge={<RoomBadge room={room} showStrategy />} />
      : <RoomBody openRoom={openRoom} initialApproval={initialApproval} key={client.roomId} room={room} client={client} openTrajectory={openTrajectory} embedded={false}
          renderMessage={renderMessage} />;
  } else if (room) {
    inner = <p role="status">{t('此视图仅用于自由圆桌房间')}</p>;
  } else if (state?.error instanceof RoomClientError && state.error.code === 'room/setup-required') {
    inner = embedded ? <p role="status">{t('请在房间侧栏创建自由圆桌房间')}</p> : <RoomCreate client={client} nativeModel={nativeModel} />;
  } else if (state?.error) {
    inner = <p role="alert">{roomErrorText(state.error, t)}</p>;
  }
  return <div className={embedded ? 'rm-root rm-conversation' : 'rm-root'}
    data-testid={embedded ? 'multiagent-roundtable-view' : 'multiagent-room'} data-room-composer={embedded && showRoom ? '' : undefined}>
    <style>{styles}</style>
    {showRoom && state?.error !== undefined && <p role="status">{t('暂时无法刷新房间')} · {roomErrorText(state.error, t)}</p>}
    {inner}
  </div>;
}

const styles = `
.rm-root {box-sizing:border-box; height:100%; overflow:auto; padding:16px; color:var(--dsw-alias-label-primary); background:var(--dsw-alias-bg-layer-1); font:inherit; overflow-wrap:anywhere;}
.rm-debate article {margin-block:8px; padding:10px; border-inline-start:3px solid var(--dsw-alias-border-l1); background:var(--dsw-alias-bg-layer-2);}
.rm-debate article[data-side=con] {margin-inline-start:12px; border-inline-start-style:double;}
.rm-debate p {white-space:pre-wrap;}
.rm-debate-tree li {margin-block:8px;}
.rm-debate-tree li > div > span {display:inline-block; white-space:nowrap;}
.rm-debate [tabindex="-1"] {scroll-margin-block-start:8px;}
.rm-root .rm-debate-ref {padding:1px 4px; text-decoration:underline; text-underline-offset:2px;}
.rm-debate [tabindex="-1"]:focus {outline:2px solid currentColor; outline-offset:2px; border-radius:4px;}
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
.rm-root:not(.rm-conversation) {font-size:14px; line-height:1.5;}
.rm-root nav.rm-actions {padding:4px; gap:4px; border-radius:10px; background:var(--dsw-alias-bg-layer-2);}
.rm-root nav.rm-actions button,.rm-root .room-drawer-tabs button {flex:1 0 auto; background:transparent; border-color:transparent; color:var(--dsw-alias-label-secondary);}
.rm-root nav.rm-actions button[aria-pressed=true] {background:var(--dsw-alias-bg-layer-1); color:inherit; box-shadow:0 1px 3px #0002; font-weight:600;}
.rm-root .room-drawer-tabs {gap:2px; border-bottom:1px solid var(--dsw-alias-border-l1);}
.rm-root .room-drawer-tabs button[aria-selected=true] {border-radius:0; border-bottom:2px solid currentColor; color:inherit; font-weight:600;}
.rm-root .room-drawer-members ul {list-style:none; padding:0; margin-block:12px;}
.rm-root .room-drawer-members li > ul {margin-inline-start:10px; padding-inline-start:14px; border-inline-start:1px solid var(--dsw-alias-border-l2);}
.room-drawer-members li + li {margin-block-start:10px;}
.room-drawer-members .room-drawer-card {border:1px solid var(--dsw-alias-border-l1); border-radius:12px; padding:12px;}
.rm-root .room-drawer-members h4 {margin:0;}
.rm-root .room-drawer-members h4 button {border:0; padding:0; font-size:15px; font-weight:600;}
.rm-root .room-drawer-members h4 button:hover {text-decoration:underline;}
.rm-root .room-drawer-members h4 + p {font-size:13px; color:var(--dsw-alias-label-secondary);}
.room-drawer-members .rm-actions {margin:10px 0 0; font-size:13px;}
.rm-root .room-drawer-members .rm-actions button:not(:first-child) {border-color:transparent; color:var(--dsw-alias-label-secondary);}
.rm-root .rm-compose button[type=submit] {justify-self:end; padding-inline:18px;}
.rm-root :is(button,summary):focus-visible {outline:2px solid currentColor; outline-offset:2px;}
.rm-line-meta time {margin-inline-start:auto; white-space:nowrap;}
.rm-line-meta time,.rm-muted {color:var(--dsw-alias-label-secondary);}
.rm-root .rm-skill-options {list-style:none; padding:0; margin:0; max-block-size:15rem; overflow:auto;}
.rm-skill-options > li {padding-block:5px;}
.rm-skill-options label + .rm-muted {padding-inline-start:22px;}
.rm-skill-unavailable {color:var(--dsw-alias-state-error-primary);}
.rm-root summary {cursor:pointer;}
.rm-alert {margin-block:10px; background:var(--dsw-alias-bg-layer-2); border-inline-start:3px solid var(--dsw-alias-state-warn-primary);}
.rm-tag {padding:1px 6px; border-radius:5px; background:var(--dsw-alias-bg-layer-2);}
.rm-root .rm-timeline {list-style:none; padding:0;}
.rm-timeline>li {padding:8px 0; border-bottom:1px solid var(--dsw-alias-border-l1);}
.rm-message,.rm-root pre {white-space:pre-wrap; overflow-wrap:anywhere;} .rm-compose {margin-block:14px;}
.rm-root.rm-conversation {display:flex; flex-direction:column; flex:1; height:auto; overflow:visible; width:min(100%, calc(var(--dsh-chat-content-width, 920px) + 32px)); margin-inline:auto; background:transparent;}
.rm-conversation .rm-compose {position:sticky; bottom:0; margin-block:auto 0; padding-block:12px; background:var(--dsw-alias-bg-base);}
/* DSH 将当前视图和原生输入区放在同一滚动容器，只有实际挂载圆桌页时隐藏原生输入。 */
[data-conversation-scroll]:has(.rm-conversation[data-room-composer]) > [data-composer-seat] {display:none;}
`;
