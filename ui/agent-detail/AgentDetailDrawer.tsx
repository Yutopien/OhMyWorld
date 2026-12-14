import { useEffect, useRef, useState } from 'react';
import type { MemberConfigSettings, RoomAction, RoomMemberView, RoomReadView, RoomTrajectoryRef } from '../../src/contracts';
import type { AgentRecord } from '../../src/types';
import { roomErrorText, useRoomText } from '../room-client';
import type { RoomClient } from '../room-client';
import { memberStatusLabel } from '../room-drawer/MembersTab';
import { NodeExitGate } from '../room-drawer/NodeGraphTab';
import { AgentTrajectory } from './AgentTrajectory';
import { ModelSettings } from './ModelSettings';
import { PromptEditor } from './PromptEditor';
import { PromptLab, type PromptVersion } from './PromptLab';
import type { PromptLayer } from './PromptEditor';
import { ToolSettings } from './ToolSettings';

interface MemberSettings extends Pick<AgentRecord, 'provider' | 'model' | 'reasoningEffort' | 'maxTokens' | 'tools' | 'skills' | 'promptProfile' | 'budget'> {
  prompt: PromptLayer[];
  promptHistory?: PromptVersion[];
  presetId?: string;
  pluginTemplateId?: string;
}

interface AgentDetailDrawerProps {
  room: RoomReadView;
  agentId: string;
  client: RoomClient;
  readOnly: boolean;
  onClose: () => void;
  openTrajectory: (trajectory: RoomTrajectoryRef) => void;
}

export function AgentDetailDrawer({ room, agentId, client, readOnly, onClose, openTrajectory }: AgentDetailDrawerProps) {
  const t = useRoomText();
  const node = room.nodes.find(item => item.agentId === agentId);
  const member = room.members.find(item => item.agentId === agentId) ?? node ??
    room.inactiveMembers?.find(item => item.agentId === agentId);
  return <aside className="rm-agent-detail" aria-label={t('成员详情')}>
    <header className="rm-header">
      <h2>{member?.name ?? t('成员详情')}</h2>
      <button type="button" onClick={onClose}>{t('关闭成员详情')}</button>
    </header>
    {member ? <AgentDetail key={`${room.roomId}/${agentId}`} room={room} client={client}
      member={member} gate={node ?? { agentId, exitGate: member.exitGate, canSetExitGate: false }}
      readOnly={readOnly || room.status === 'archived' || room.mode === 'debate' || member.status !== 'active' || !member.inRoster}
      openTrajectory={openTrajectory} /> : <p>{t('成员不可用')}</p>}
  </aside>;
}

interface AgentDetailProps extends Pick<AgentDetailDrawerProps, 'room' | 'client' | 'readOnly' | 'openTrajectory'> {
  member: RoomMemberView;
  gate: Pick<RoomReadView['nodes'][number], 'agentId' | 'exitGate' | 'canSetExitGate'>;
}

function AgentDetail({ room, member, gate, client, readOnly, openTrajectory }: AgentDetailProps) {
  const t = useRoomText();
  const { agentId } = member;
  const [settings, setSettings] = useState<MemberSettings>();
  const [settingsError, setSettingsError] = useState('');
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const busy = useRef(false);
  const [refresh, setRefresh] = useState(0);
  const [text, setText] = useState('');
  const nativeRoot = (room.rootAgentId ?? room.roomId) === agentId;
  const used = member.tokenUsage && Object.values(member.tokenUsage).reduce((total, tokens) => total + tokens, 0);

  useEffect(() => {
    let active = true;
    void client.query({ type: 'memberSettings', agentId }).then(value => {
      if (!active) return;
      if (!value || typeof value !== 'object' || Array.isArray(value) || !Array.isArray(value.prompt)) {
        throw new Error(t('成员设置暂不可用'));
      }
      setSettings(value as unknown as MemberSettings);
      setSettingsError('');
    }).catch((reason: unknown) => {
      if (active) setSettingsError(roomErrorText(reason));
    });
    return () => { active = false; };
  }, [client, agentId, refresh, room.lastEventSeq, member.status, t]);

  async function execute(work: () => Promise<unknown>, report: (message: string) => void = setError): Promise<boolean> {
    if (readOnly || busy.current) return false;
    busy.current = true;
    setPending(true);
    setError('');
    try {
      await work();
      return true;
    } catch (reason) {
      report(roomErrorText(reason, t));
      return false;
    } finally {
      setRefresh(version => version + 1);
      busy.current = false;
      setPending(false);
    }
  }

  function apply(action: RoomAction) {
    return execute(() => client.action(action));
  }

  function save(input: MemberConfigSettings): Promise<boolean> {
    return apply({ type: 'configureMember', agentId, input });
  }

  async function send(type: 'chat' | 'steer') {
    if (text.trim() && await apply({ type, agentId, text })) setText('');
  }

  const task = room.runs.flatMap(run => [...run.tasks, ...(run.pipelineSteps ?? [])])
    .find(item => ('taskId' in item ? item.taskId : item.stepRunId) === member.currentTaskId);
  return <>
    <p>{member.role} · {t(memberStatusLabel(member))} · {member.provider} / {member.model}</p>
    {member.currentTaskId && <p>{t('当前任务')} {task ? ('title' in task ? task.title : task.nodeId) : member.currentTaskId}</p>}
    {used !== undefined && <p>{t('累计 token')} {used.toLocaleString()}</p>}
    {member.lastActivityAt !== undefined && <p>{t('最后活动')} {new Date(member.lastActivityAt).toLocaleString()}</p>}
    {settings && <dl aria-label={t('插件绑定（只读）')}>
      <dt>{t('DSH 预设')}</dt><dd>{settings.presetId ?? 'multiagent-room'}</dd>
      <dt>{t('插件模板')}</dt><dd>{settings.pluginTemplateId ?? t('未绑定')}</dd>
    </dl>}
    <AgentTrajectory trajectory={member.trajectory} openTrajectory={openTrajectory} />
    <NodeExitGate node={gate} client={client} readOnly={readOnly || pending} />
    {error && <p role="alert">{error}</p>}
    {!readOnly && <form onSubmit={event => { event.preventDefault(); void send('chat'); }}>
      <label>{t('发消息给成员')}
        <textarea rows={2} value={text} required maxLength={65536} disabled={pending} onChange={event => setText(event.target.value)} />
      </label>
      <button type="submit" disabled={!text.trim() || pending}>{t('发送到下一轮')}</button>
      {member.activity === 'running' && <button type="button" disabled={!text.trim() || pending} onClick={() => void send('steer')}>
        {t('引导当前回合')}
      </button>}
    </form>}
    {settingsError && <p role="alert">{settingsError} <button type="button" onClick={() => setRefresh(version => version + 1)}>{t('重试')}</button></p>}
    {!settings && !settingsError && <p role="status">{t('正在读取成员设置')}</p>}
    {settings && <>
      {!readOnly && room.status === 'active' && member.lifecycle === 'resident' &&
        <PromptLab agentId={agentId} client={client} execute={execute} pending={pending} disabled={pending || !!settingsError}
          provider={settings.provider} model={settings.model} history={settings.promptHistory?.length ? settings.promptHistory :
            [{ version: 1, rolePrompt: settings.promptProfile.rolePrompt ?? settings.prompt.find(item => item.layer === 'L2')?.text ?? '' }]} />}
      <PromptEditor prompt={settings.prompt} rolePrompt={settings.promptProfile.rolePrompt} version={settings.promptHistory?.at(-1)?.version ?? 1}
        readOnly={readOnly} disabled={pending || !!settingsError} save={save} />
      <ModelSettings current={settings} client={client} nativeRoot={nativeRoot} readOnly={readOnly} disabled={pending} save={save} />
      <ToolSettings client={client} tools={settings.tools} skills={settings.skills} budget={settings.budget} budgetLimit={room.budget.limit}
        isRoot={nativeRoot} idle={member.activity === 'idle'} readOnly={readOnly} disabled={pending} save={save} />
    </>}
  </>;
}
