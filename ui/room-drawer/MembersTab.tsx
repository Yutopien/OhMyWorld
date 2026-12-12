/** @jsxRuntime automatic */
import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import type { MemberCreateSettings, RoomAction, RoomMemberView } from '../../src/contracts';
import type { JsonObject, JsonValue } from '../../src/types';
import { useRoomOperation, useRoomText } from '../room-client';
import { SkillPicker, readSkillNames } from '../skills';
import type { RoomDrawerProps } from './RoomDrawer';

export function memberStatusLabel(member: Pick<RoomMemberView, 'status' | 'activity'>): string {
  switch (member.status) {
    case 'creating': return '创建中';
    case 'archived': return '已归档';
    case 'orphaned': return '异常（会话缺失）';
    case 'active': return member.activity === 'running' ? '运行中' : member.activity === 'waiting_input' ? '等待输入' : '空闲';
  }
}

export function isActiveResident(member: RoomMemberView): boolean {
  return member.inRoster && member.lifecycle === 'resident' && member.status === 'active';
}

export function jsonRecord(value: JsonValue): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function splitLines(value: string): string[] {
  return value.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
}

export { useRoomOperation as useDrawerOperation } from '../room-client';

const memberConfirmations = {
  clearQueue: { action: '清空队列', confirm: '确认清空队列', detail: '会停止该成员并清除其收件箱中待处理的输入。' },
  archiveMember: { action: '归档成员', confirm: '确认归档成员', detail: '成员会移出名单，停止运行并清空队列。会话历史和产物仍可查看。' },
  restoreMember: { action: '恢复成员', confirm: '确认恢复成员', detail: '恢复成员可重新打开会话，成员仍在常驻名单之外。' },
} as const;
type MemberConfirmation = keyof typeof memberConfirmations;

export function MembersTab({ room, client, readOnly, openAgent, openTrajectory }: RoomDrawerProps) {
  const [creating, setCreating] = useState(false);
  const [removing, setRemoving] = useState<string>();
  const [confirmation, setConfirmation] = useState<{ agentId: string; type: MemberConfirmation }>();
  const [notice, setNotice] = useState('');
  const { busy, error, perform, setError } = useRoomOperation();
  const t = useRoomText();
  const members = room.members.filter(member => member.inRoster && member.lifecycle === 'resident' && member.status !== 'archived');
  const archived = room.inactiveMembers?.filter(member => member.status === 'archived') ?? [];
  const outsideRoster = room.inactiveMembers?.filter(member => member.status !== 'archived') ?? [];
  const ids = new Set(members.map(member => member.agentId));
  const available = members.filter(isActiveResident);
  const tasks = new Map(room.runs.flatMap(run => [
    ...run.tasks.map(task => [task.taskId, task.title] as const),
    ...run.pipelineSteps?.map(step => [step.stepRunId, step.definition?.role ?? step.nodeId] as const) ?? [],
  ]));

  function ask(agentId: string, type: MemberConfirmation) {
    setCreating(false);
    setRemoving(undefined);
    setNotice('');
    setError('');
    setConfirmation({ agentId, type });
  }

  async function apply(agentId: string, type: MemberConfirmation) {
    if (await perform(() => client.action({ type, agentId }))) {
      setConfirmation(undefined);
      if (type === 'clearQueue') setNotice(t('成员队列已清空'));
    }
  }

  function card(member: RoomMemberView, listed: boolean) {
    const { agentId, status } = member;
    const isRoot = agentId === (room.rootAgentId ?? room.roomId) || member.sessionId === room.roomId;
    const canManage = !readOnly && listed && !isRoot && status !== 'creating';
    const canClear = !readOnly && listed && isActiveResident(member);
    const canRestore = !readOnly && !isRoot && status === 'archived';
    const allowed = { clearQueue: canClear, archiveMember: canManage, restoreMember: canRestore };
    const action = confirmation?.agentId === agentId && allowed[confirmation.type] ? confirmation.type : undefined;
    const pending = action && memberConfirmations[action];
    const usage = member.tokenUsage;
    const total = usage ? usage.uncachedInputTokens + usage.cacheReadTokens + usage.cacheWriteTokens + usage.outputTokens : 0;
    const trajectory = member.trajectory ?? { agentId, sessionId: member.sessionId };
    return <article className="room-drawer-card">
      <h4><button type="button" onClick={() => openAgent(agentId)}>{member.name}</button></h4>
      <p>{member.role} · {t(memberStatusLabel(member))} · {total.toLocaleString()} token</p>
      {member.currentTaskId && <p>{t('当前任务')} · {tasks.get(member.currentTaskId) ?? member.currentTaskId}</p>}
      {member.lastActivityAt !== undefined && <p>{t('最后活动')} · {new Date(member.lastActivityAt).toLocaleString()}</p>}
      <div className="rm-actions">
        {status !== 'creating' && status !== 'orphaned' &&
          <button type="button" onClick={() => openTrajectory(trajectory)}>{t('打开会话')}</button>}
        {!pending && canClear && <button type="button" disabled={busy} onClick={() => ask(agentId, 'clearQueue')}>
          {t(memberConfirmations.clearQueue.action)}</button>}
        {!pending && canManage && <button type="button" disabled={busy} onClick={() => ask(agentId, 'archiveMember')}>
          {t(memberConfirmations.archiveMember.action)}</button>}
        {!pending && canRestore && <button type="button" disabled={busy} onClick={() => ask(agentId, 'restoreMember')}>
          {t(memberConfirmations.restoreMember.action)}</button>}
        {!pending && canManage && removing !== agentId && <button type="button" disabled={busy} onClick={() => {
          setCreating(false); setConfirmation(undefined); setRemoving(agentId);
        }}>{t('移除成员')}</button>}
      </div>
      {pending && action && <>
        <p>{t(pending.detail)}</p>
        <div className="rm-actions">
          <button type="button" disabled={busy} onClick={() => void apply(agentId, action)}>{t(pending.confirm)}</button>
          <button type="button" disabled={busy} onClick={() => setConfirmation(undefined)}>{t('取消')}</button>
        </div>
      </>}
      {canManage && removing === agentId && <RemoveMemberForm client={client} member={member}
        successors={available.filter(item => item.agentId !== agentId)} close={() => setRemoving(undefined)} />}
    </article>;
  }

  function branch(member: RoomMemberView) {
    const children = members.filter(child => child.parentAgentId === member.agentId);
    return <li key={member.agentId}>
      {card(member, true)}
      {children.length > 0 && <ul>{children.map(branch)}</ul>}
    </li>;
  }

  return <section className="room-drawer-members">
    {!readOnly && !creating && <button type="button" disabled={busy} onClick={() => {
      setRemoving(undefined); setConfirmation(undefined); setCreating(true);
    }}>{t('新建成员')}</button>}
    {!readOnly && creating && <CreateMemberForm client={client} parents={available} close={() => setCreating(false)} />}
    {error && <p role="alert">{error}</p>}
    {notice && <p role="status">{notice}</p>}
    {members.length ? <ul>{members.filter(member => !member.parentAgentId || !ids.has(member.parentAgentId)).map(branch)}</ul>
      : <p>{t('暂无常驻成员')}</p>}
    {archived.length > 0 && <section aria-label={t('已归档成员')}>
      <h3>{t('已归档成员')}</h3>
      <ul>{archived.map(member => <li key={member.agentId}>{card(member, false)}</li>)}</ul>
    </section>}
    {outsideRoster.length > 0 && <section aria-label={t('名单外成员')}>
      <h3>{t('名单外成员')}</h3>
      <ul>{outsideRoster.map(member => <li key={member.agentId}>{card(member, false)}</li>)}</ul>
    </section>}
  </section>;
}

function CreateMemberForm({ client, parents, close }: {
  client: RoomDrawerProps['client']; parents: readonly RoomMemberView[]; close: () => void;
}) {
  const t = useRoomText();
  const { busy, error, perform, setError } = useRoomOperation();
  const [catalog, setCatalog] = useState<{ models: readonly JsonObject[]; templates: readonly JsonObject[] }>();
  const [catalogError, setCatalogError] = useState('');
  const [modelIndex, setModelIndex] = useState('');
  const [template, setTemplate] = useState('');
  const [pluginTemplateId, setPluginTemplateId] = useState('');
  const [skillOverride, setSkillOverride] = useState<string[]>();
  const [toolOverride, setToolOverride] = useState<string>();
  const roles = catalog?.templates.filter(item => item.kind === 'role');
  const plugins = catalog?.templates.filter(item => item.kind === 'plugin' && item.source === 'workspace');
  const role = roles?.find(item => item.templateId === template)?.role;
  const defaults = role && jsonRecord(role) ? role : undefined;
  const plugin = plugins?.find(item => item.templateId === pluginTemplateId);
  const skills = skillOverride ?? readSkillNames(plugin?.skills ?? defaults?.skills) ?? [];
  const tools = plugin?.tools ?? defaults?.tools;
  const inherited = tools && jsonRecord(tools) ? tools : undefined;
  const allowed = Array.isArray(inherited?.allow) ? inherited.allow.join('\n') : '';
  const denied = Array.isArray(inherited?.deny) ? inherited.deny.join('、') : '';
  useEffect(() => {
    let stale = false;
    const records = (value: JsonValue) => Array.isArray(value) ? value.filter(jsonRecord) : [];
    void Promise.allSettled([client.query({ type: 'models' }), client.query({ type: 'templates' })]).then(([models, templates]) => {
      if (stale) return;
      setCatalog({ models: models.status === 'fulfilled' ? records(models.value) : [],
        templates: templates.status === 'fulfilled' ? records(templates.value) : [] });
      const failure = [models, templates].find(result => result.status === 'rejected');
      if (failure?.status === 'rejected') setCatalogError(String(failure.reason));
    });
    return () => { stale = true; };
  }, [client]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!catalog) return;
    const fields = new FormData(event.currentTarget);
    const text = (name: string) => String(fields.get(name) ?? '').trim();
    const name = text('name');
    const rolePrompt = text('rolePrompt');
    if (!name || (!rolePrompt && !template)) {
      setError(t('请填写名称并选择角色模板或填写角色提示词'));
      return;
    }
    const model = modelIndex === '' ? undefined : catalog.models[Number(modelIndex)];
    const input: MemberCreateSettings = { name, skills };
    if (typeof model?.provider === 'string' && typeof model.model === 'string') {
      input.provider = model.provider;
      input.model = model.model;
    }
    if (text('parent')) input.parentAgentId = text('parent');
    if (template) input.roleTemplateId = template;
    if (rolePrompt) input.rolePrompt = rolePrompt;
    if (text('budget')) input.budgetTokens = Number(text('budget'));
    if (pluginTemplateId) input.pluginTemplateId = pluginTemplateId;
    // 不回传继承的白名单，以便 Host 保留完整的 deny 和临时越权设置。
    if (toolOverride !== undefined) input.tools = splitLines(toolOverride);
    if (await perform(() => client.action({ type: 'createMember', input }))) close();
  }

  return <form className="room-drawer-form" onSubmit={event => { void submit(event); }}>
    <fieldset disabled={busy}>
      <legend>{t('新建成员')}</legend>
      <label>{t('名称')} <input name="name" required /></label>
      <label>{t('上级成员')} <select name="parent">
        <option value="">{t('主控')}</option>
        {parents.map(member => <option key={member.agentId} value={member.agentId}>{member.name}</option>)}
      </select></label>
      <label>{t('角色模板')} <select value={template} onChange={event => setTemplate(event.target.value)}>
        <option value="">{t('自定义角色')}</option>
        {roles?.map(item => typeof item.templateId === 'string' && typeof item.name === 'string'
          ? <option key={item.templateId} value={item.templateId}>{item.name}</option> : null)}
      </select></label>
      <label>{t('角色提示词')} <textarea name="rolePrompt" required={!template} /></label>
      <label>{t('模型')} <select value={modelIndex} onChange={event => setModelIndex(event.target.value)}>
        <option value="">{t('使用房间模型')}</option>
        {catalog?.models.map((model, index) => typeof model.provider === 'string' && typeof model.model === 'string'
          ? <option key={index} value={index}>{typeof model.label === 'string' ? model.label : `${model.provider}/${model.model}`}</option> : null)}
      </select></label>
      <label>{t('成员预算（token）')} <input name="budget" type="number" min={1} step={1} /></label>
      <label>{t('插件模板')} <select value={pluginTemplateId} onChange={event => setPluginTemplateId(event.target.value)}>
        <option value="">{t('不绑定插件模板')}</option>
        {plugins?.map(item => typeof item.templateId === 'string' && typeof item.name === 'string'
          ? <option key={item.templateId} value={item.templateId}>{item.name}</option> : null)}
      </select></label>
      <p className="rm-muted">{t('DSH 预设')} · {typeof plugin?.presetId === 'string' ? plugin.presetId : 'multiagent-room'}</p>
      <p className="rm-muted">{t('工具和技能优先使用手动配置，其次采用插件模板，最后沿用角色模板。')}</p>
      <label>{t('允许的工具（每行一项）')} <textarea name="tools" value={toolOverride ?? allowed}
        onChange={event => setToolOverride(event.target.value)} /></label>
      {toolOverride === undefined && denied && <p className="rm-muted">{t('模板禁用的工具')} · {denied}</p>}
      {toolOverride !== undefined && <button type="button" onClick={() => setToolOverride(undefined)}>{t('恢复默认工具')}</button>}
      <SkillPicker client={client} value={skills} onChange={setSkillOverride} />
      {skillOverride !== undefined && <button type="button" onClick={() => setSkillOverride(undefined)}>{t('恢复默认技能')}</button>}
      {catalogError && <p role="alert">{catalogError}</p>}
      {error && <p role="alert">{error}</p>}
      <button type="submit" disabled={!catalog}>{t('创建成员')}</button>
      <button type="button" onClick={close}>{t('取消')}</button>
    </fieldset>
  </form>;
}

function RemoveMemberForm({ client, member, successors, close }: {
  client: RoomDrawerProps['client']; member: RoomMemberView; successors: readonly RoomMemberView[]; close: () => void;
}) {
  const t = useRoomText();
  const { busy, error, perform } = useRoomOperation();
  const [mode, setMode] = useState<'terminate' | 'reassign'>('terminate');
  const [successor, setSuccessor] = useState('');
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (mode === 'reassign' && !successors.some(item => item.agentId === successor)) return;
    const target = { type: 'removeMember', agentId: member.agentId } as const;
    const action: RoomAction = mode === 'terminate' ? { ...target, mode } : { ...target, mode, reassignToAgentId: successor };
    if (await perform(() => client.action(action))) close();
  }

  return <form className="room-drawer-form" onSubmit={event => { void submit(event); }}>
    <fieldset disabled={busy}>
      <legend>{t('确认移除成员')} · {member.name}</legend>
      <label>{t('剩余任务处置')} <select value={mode} onChange={event => setMode(event.target.value === 'reassign' ? 'reassign' : 'terminate')}>
        <option value="terminate">{t('终止任务')}</option>
        <option value="reassign" disabled={!successors.length}>{t('移交任务')}</option>
      </select></label>
      {mode === 'reassign' && <label>{t('接手成员')} <select required value={successor} onChange={event => setSuccessor(event.target.value)}>
        <option value="">{t('请选择')}</option>
        {successors.map(item => <option key={item.agentId} value={item.agentId}>{item.name}</option>)}
      </select></label>}
      {error && <p role="alert">{error}</p>}
      <button type="submit">{t('确认移除')}</button>
      <button type="button" onClick={close}>{t('取消')}</button>
    </fieldset>
  </form>;
}
