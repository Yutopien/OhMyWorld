import { useState } from 'react';
import type { ReportingStyle, RoomAction, RoomReadView, RoomTrajectoryRef } from '../../src/contracts';
import { AgentDetailDrawer } from '../agent-detail/AgentDetailDrawer';
import { roomErrorText, useRoomText } from '../room-client';
import type { RoomClient } from '../room-client';
import { PipelineSettings } from './PipelineSettings';
import { TemplateLibrary } from './TemplateLibrary';

const modes = { roundtable: '自由圆桌', supervisor: '主管-专员', pipeline: '顺序流水线', debate: '对抗辩论' } as const;
const reportingStyles = { milestone: '里程碑', 'fully-automatic': '全自动', 'live-stream': '实时流' } as const;

interface ModeSettingsProps {
  room: RoomReadView;
  client: RoomClient;
  readOnly: boolean;
  onClose: () => void;
  openTrajectory: (trajectory: RoomTrajectoryRef) => void;
}

export function ModeSettings({ room, client, readOnly, onClose, openTrajectory }: ModeSettingsProps) {
  const t = useRoomText();
  const locked = readOnly || room.status === 'archived' || room.mode === 'debate';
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
  const configKey = JSON.stringify([room.roomId, execution, delivery, rounds]);

  async function apply(action: RoomAction, success: string) {
    if (locked || pending) return;
    setPending(true);
    setError('');
    setNotice('');
    try {
      await client.action(action);
      setNotice(success);
    } catch (reason) {
      setError(roomErrorText(reason));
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
    {room.mode === 'debate' && <p>{t('对抗辩论目前仅供查看')}</p>}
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
      void apply({ type: 'settings', deliveryPolicy, ...(room.mode === 'roundtable' ? { maxRounds } : {}),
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
        <label>{t('任务投递策略')}
          <select name="delivery" defaultValue={delivery}>
            <option value="conservative">{t('保守投递（本轮结束后）')}</option>
            <option value="responsive">{t('即时投递')}</option>
          </select>
        </label>
        {!locked && <button type="submit">{t('保存模式设置')}</button>}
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
      {room.mode === 'roundtable' && <p>{t('摘要模型')} · {summary ? `${summary.provider} / ${summary.model}` : t('未配置')}</p>}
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
    <TemplateLibrary room={room} client={client} readOnly={locked} />
  </aside>;
}
