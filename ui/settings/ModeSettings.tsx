import { useId, useState } from 'react';
import type { ReportingStyle, RoomAction, RoomReadView, RoomTrajectoryRef } from '../../src/contracts';
import { ModelFields, modelDraft, modelFromDraft, useModelCatalog } from '../agent-detail';
import { AgentDetailDrawer } from '../agent-detail/AgentDetailDrawer';
import { roomErrorText, useRoomText } from '../room-client';
import type { RoomClient } from '../room-client';
import { PipelineSettings } from './PipelineSettings';
import { RoomAdvancedSettingsFields, readRoomAdvancedSettings } from './RoomAdvancedSettingsFields';
import { TemplateLibrary } from './TemplateLibrary';

const modes = { roundtable: '自由圆桌', supervisor: '主管-专员', pipeline: '流水线', debate: '对抗辩论' } as const;
const reportingStyles = { milestone: '里程碑', 'fully-automatic': '全自动', 'live-stream': '实时流' } as const;

type SummaryModel = NonNullable<RoomReadView['configSnapshot']['summarizationModel']>;

function SummaryModelForm({ client, current, disabled, save }: {
  client: RoomClient;
  current: SummaryModel | undefined;
  disabled: boolean;
  save: (model: SummaryModel | null) => void;
}) {
  const t = useRoomText();
  const catalog = useModelCatalog(client);
  const initialKey = modelDraft(current).key;
  const [key, setKey] = useState(initialKey);
  const value = { ...modelDraft(), key };
  const selected = key === '' ? null : modelFromDraft(value, catalog.models);
  const canSave = !disabled && !catalog.loading && key !== initialKey && selected !== undefined;

  return <form onSubmit={event => {
    event.preventDefault();
    if (canSave) save(selected);
  }}>
    <ModelFields catalog={catalog} value={value} onChange={draft => setKey(draft.key)} disabled={disabled}
      optional label="摘要模型" emptyLabel="使用房间模型" showParameters={false} />
    <button type="submit" disabled={!canSave}>{t('保存摘要模型')}</button>
  </form>;
}

interface ModeSettingsProps {
  room: RoomReadView;
  client: RoomClient;
  readOnly: boolean;
  onClose: () => void;
  openTrajectory: (trajectory: RoomTrajectoryRef) => void;
}

export function ModeSettings({ room, client, readOnly, onClose, openTrajectory }: ModeSettingsProps) {
  const t = useRoomText();
  const budgetLocked = readOnly || room.status === 'archived';
  const locked = budgetLocked || room.mode === 'debate';
  const [agentId, setAgentId] = useState<string>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [reportingStyle, setReportingStyle] = useState<ReportingStyle>('milestone');
  const rootId = room.rootAgentId ?? room.roomId;
  const root = room.members.find(member => member.agentId === rootId);
  const rootModel = root ?? room.configSnapshot.model;
  const rootTrajectory = root?.trajectory;
  const summary = room.configSnapshot.summarizationModel;
  const execution = room.configSnapshot.executionMode ?? 'approval-required';
  const delivery = room.deliveryPolicy ?? 'conservative';
  const rounds = room.configSnapshot.maxRounds ?? 10;
  const hostParticipates = room.configSnapshot.hostParticipates === true;
  const configKey = JSON.stringify([room.roomId, execution, delivery, rounds, hostParticipates]);

  const budgetLimit = room.budget.limit;
  const budgetHelpId = useId();
  const [budgetDraft, setBudgetDraft] = useState<{ previousLimit: number; value: string }>();
  const budgetInput = budgetDraft?.previousLimit === budgetLimit ? budgetDraft.value : String(budgetLimit);
  const newBudgetLimit = Number(budgetInput);
  const canSaveBudget = budgetInput !== '' && Number.isSafeInteger(newBudgetLimit) && newBudgetLimit >= 0 &&
    newBudgetLimit !== budgetLimit && (newBudgetLimit === 0 || newBudgetLimit > budgetLimit);

  async function apply(action: RoomAction, success: string) {
    if ((action.type === 'raiseBudget' ? budgetLocked : locked) || pending) return;
    setPending(true);
    setError('');
    setNotice('');
    try {
      const result = await client.action(action);
      if (action.type === 'raiseBudget' && result === false) setError(t('预算未更新'));
      else setNotice(success);
    } catch (reason) {
      setError(roomErrorText(reason, t));
    } finally {
      setPending(false);
    }
  }

  return <aside className="rm-settings" aria-label={t('房间设置')}>
    <header className="rm-header">
      <h2>{t('房间设置')}</h2>
      <button type="button" onClick={onClose}>{t('关闭设置')}</button>
    </header>
    <p>{t('协作模式')} · {t(modes[room.mode])}</p>
    {!room.debate && <>
    <form key={configKey} onSubmit={event => {
      event.preventDefault();
      const data = new FormData(event.currentTarget);
      const maxRounds = Number(data.get('rounds'));
      if (room.mode === 'roundtable' && (!Number.isSafeInteger(maxRounds) || maxRounds < 1)) {
        setError(t('轮次上限必须是正整数'));
        return;
      }
      const executionMode = data.get('execution') === 'autonomous' ? 'autonomous' : 'approval-required';
      const deliveryPolicy = data.get('delivery') === 'responsive' ? 'responsive' : 'conservative';
      const hostParticipates = data.get('hostParticipates') === 'on';
      void apply({ type: 'settings', deliveryPolicy,
        ...(room.mode === 'roundtable' ? { maxRounds, hostParticipates } : {}),
        ...(room.mode === 'supervisor' ? { executionMode } : {}) }, t('已保存模式设置'));
    }}>
      <fieldset disabled={locked || pending}>
        <legend>{t('模式设置')}</legend>
        {room.mode === 'supervisor' && <label>{t('执行模式')}
          <select name="execution" defaultValue={execution}>
            <option value="approval-required">{t('审批后执行')}</option>
            <option value="autonomous">{t('自主执行')}</option>
          </select>
        </label>}
        {room.mode === 'roundtable' && <label>{t('轮次上限')}
          <input name="rounds" type="number" min={1} step={1} defaultValue={rounds} required />
        </label>}
        {room.mode === 'roundtable' && <label>
          <input name="hostParticipates" type="checkbox" defaultChecked={hostParticipates} />
          {t('主持人参与讨论')}
        </label>}
        {room.mode === 'roundtable' && <small className="rm-muted">
          {t('默认由程序调度点名和轮转，主持人只负责开题与收轮，不参与轮流发言。')}
        </small>}
        <label>{t('任务投递策略')}
          <select name="delivery" defaultValue={delivery}>
            <option value="conservative">{t('保守投递（本轮结束后）')}</option>
            <option value="responsive">{t('即时投递')}</option>
          </select>
        </label>
        {!locked && <button type="submit">{t('保存模式设置')}</button>}
      </fieldset>
    </form>
    <form onSubmit={event => {
      event.preventDefault();
      if (locked || pending) return;
      const patch = readRoomAdvancedSettings(new FormData(event.currentTarget), room.configSnapshot);
      if (!patch) {
        setNotice('');
        setError(t('高级设置超出允许范围，请检查输入'));
        return;
      }
      if (Object.keys(patch).length > 0) void apply({ type: 'settings', ...patch }, t('已保存高级设置'));
    }}>
      <fieldset disabled={locked || pending}>
        <legend>{t('高级设置')}</legend>
        <RoomAdvancedSettingsFields settings={room.configSnapshot} />
        {!locked && <button type="submit">{t('保存高级设置')}</button>}
      </fieldset>
    </form>
    </>}
    <form onSubmit={event => {
      event.preventDefault();
      if (canSaveBudget) void apply({ type: 'raiseBudget', limit: newBudgetLimit }, t('已保存预算'));
    }}>
      <fieldset disabled={budgetLocked || pending}>
        <label>{t('房间总预算')}
          <input type="number" min={0} step={1} required value={budgetInput} aria-describedby={budgetHelpId}
            onChange={event => setBudgetDraft({ previousLimit: budgetLimit, value: event.target.value })} />
        </label>
        <small id={budgetHelpId} className="rm-muted">{t('0 表示不限预算')}</small>
        {!budgetLocked && <button type="submit" disabled={!canSaveBudget}>{t('保存预算')}</button>}
      </fieldset>
    </form>
    {room.mode === 'supervisor' && !locked && <form onSubmit={event => {
      event.preventDefault();
      void apply({ type: 'reselectTemplates', selection: { reportingStyle } }, t('已更新主管的角色提示词'));
    }}>
      <label>{t('主管汇报样板')}
        <select value={reportingStyle} disabled={pending} onChange={event => setReportingStyle(event.target.value as ReportingStyle)}>
          {Object.entries(reportingStyles).map(([value, label]) => <option key={value} value={value}>{t(label)}</option>)}
        </select>
      </label>
      <button type="submit" disabled={pending}>{t('应用汇报样板')}</button>
    </form>}
    {error && <p role="alert">{error}</p>}
    {notice && <p role="status">{notice}</p>}
    <section>
      <h3>{t('模型设置')}</h3>
      {rootModel && <p>{t('主控模型')} · {rootModel.provider} / {rootModel.model}</p>}
      {room.mode === 'roundtable' && (locked
        ? <p>{t('摘要模型')} · {summary ? `${summary.provider} / ${summary.model}` : t('使用房间模型')}</p>
        : <SummaryModelForm key={JSON.stringify([room.roomId, modelDraft(summary).key])} client={client}
          current={summary} disabled={pending} save={summarizationModel =>
            void apply({ type: 'settings', summarizationModel }, t('已保存摘要模型'))} />)}
      {rootTrajectory && <button type="button" onClick={() => openTrajectory(rootTrajectory)}>{t('打开主控原生会话')}</button>}
      {room.members.length > 0 && <label>{t('查看成员模型设置')}
        <select value={agentId ?? ''} onChange={event => setAgentId(event.target.value || undefined)}>
          <option value="">{t('选择成员')}</option>
          {room.members.map(member => <option key={member.agentId} value={member.agentId}>{member.name}</option>)}
        </select>
      </label>}
    </section>
    {agentId && <AgentDetailDrawer room={room} agentId={agentId} client={client} readOnly={locked}
      onClose={() => setAgentId(undefined)} openTrajectory={openTrajectory} />}
    {room.mode === 'pipeline' && <PipelineSettings room={room} client={client} readOnly={locked} openTrajectory={openTrajectory} />}
    {room.mode !== 'debate' && <TemplateLibrary room={room} client={client} readOnly={locked} />}
  </aside>;
}
