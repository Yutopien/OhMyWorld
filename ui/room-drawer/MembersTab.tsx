/** @jsxRuntime automatic */
import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import type { MemberCreateSettings, RoomAction, RoomMemberView } from '../../src/contracts';
import type { JsonObject, JsonValue } from '../../src/types';
import { roomErrorText, useRoomText } from '../room-client';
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

export function useDrawerOperation() {
  const t = useRoomText();
  const running = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function perform(work: () => Promise<unknown>): Promise<boolean> {
    if (running.current) return false;
    running.current = true;
    setBusy(true);
    setError('');
    try {
      await work();
      return true;
    } catch (error) {
      setError(roomErrorText(error, t));
      return false;
    } finally {
      running.current = false;
      setBusy(false);
    }
  }
  return { busy, error, perform, setError };
}

export function MembersTab({ room, client, readOnly, openAgent, openTrajectory }: RoomDrawerProps) {
  const [creating, setCreating] = useState(false);
  const [removing, setRemoving] = useState<string>();
  const t = useRoomText();
  const members = room.members.filter(member => member.inRoster && member.lifecycle === 'resident');
  const ids = new Set(members.map(member => member.agentId));
  const available = members.filter(isActiveResident);
  const canRemove = (member: RoomMemberView) => member.agentId !== room.rootAgentId && member.status !== 'creating';
  const tasks = new Map(room.runs.flatMap(run => [
    ...run.tasks.map(task => [task.taskId, task.title] as const),
    ...run.pipelineSteps?.map(step => [step.stepRunId, step.definition?.role ?? step.nodeId] as const) ?? [],
  ]));

  function branch(member: RoomMemberView) {
    const children = members.filter(child => child.parentAgentId === member.agentId);
    const usage = member.tokenUsage;
    const total = usage ? usage.uncachedInputTokens + usage.cacheReadTokens + usage.cacheWriteTokens + usage.outputTokens : 0;
    const trajectory = member.trajectory ?? { agentId: member.agentId, sessionId: member.sessionId };
    return <li key={member.agentId}>
      <article className="room-drawer-card">
        <h4><button type="button" onClick={() => openAgent(member.agentId)}>{member.name}</button></h4>
        <p>{member.role} · {t(memberStatusLabel(member))} · {total.toLocaleString()} token</p>
        {member.currentTaskId && <p>{t('当前任务')} · {tasks.get(member.currentTaskId) ?? member.currentTaskId}</p>}
        {member.lastActivityAt !== undefined && <p>{t('最后活动')} · {new Date(member.lastActivityAt).toLocaleString()}</p>}
        {member.status !== 'creating' && member.status !== 'orphaned' &&
          <button type="button" onClick={() => openTrajectory(trajectory)}>{t('打开会话')}</button>}
        {!readOnly && canRemove(member) && removing !== member.agentId &&
          <button type="button" onClick={() => { setCreating(false); setRemoving(member.agentId); }}>{t('移除成员')}</button>}
        {!readOnly && canRemove(member) && removing === member.agentId && <RemoveMemberForm
          client={client} member={member} successors={available.filter(item => item.agentId !== member.agentId)}
          close={() => setRemoving(undefined)} />}
      </article>
      {children.length > 0 && <ul>{children.map(branch)}</ul>}
    </li>;
  }

  return <section className="room-drawer-members">
    {!readOnly && !creating && <button type="button" onClick={() => { setRemoving(undefined); setCreating(true); }}>{t('新建成员')}</button>}
    {!readOnly && creating && <CreateMemberForm client={client} parents={available} close={() => setCreating(false)} />}
    {members.length ? <ul>{members.filter(member => !member.parentAgentId || !ids.has(member.parentAgentId)).map(branch)}</ul>
      : <p>{t('暂无常驻成员')}</p>}
  </section>;
}

function CreateMemberForm({ client, parents, close }: {
  client: RoomDrawerProps['client']; parents: readonly RoomMemberView[]; close: () => void;
}) {
  const t = useRoomText();
  const { busy, error, perform, setError } = useDrawerOperation();
  const [catalog, setCatalog] = useState<{ models: readonly JsonObject[]; templates: readonly JsonObject[] }>();
  const [catalogError, setCatalogError] = useState('');
  const [modelIndex, setModelIndex] = useState('');
  const [template, setTemplate] = useState('');
  useEffect(() => {
    let stale = false;
    const records = (value: JsonValue) => Array.isArray(value) ? value.filter(jsonRecord) : [];
    void Promise.allSettled([client.query({ type: 'models' }), client.query({ type: 'templates', kind: 'role' })]).then(([models, templates]) => {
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
    const input: MemberCreateSettings = { name };
    if (typeof model?.provider === 'string' && typeof model.model === 'string') {
      input.provider = model.provider;
      input.model = model.model;
    }
    if (text('parent')) input.parentAgentId = text('parent');
    if (template) input.roleTemplateId = template;
    if (rolePrompt) input.rolePrompt = rolePrompt;
    if (text('budget')) input.budgetTokens = Number(text('budget'));
    if (text('tools')) input.tools = splitLines(text('tools'));
    if (text('skills')) input.skills = splitLines(text('skills'));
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
        {catalog?.templates.map(item => typeof item.templateId === 'string' && typeof item.name === 'string'
          ? <option key={item.templateId} value={item.templateId}>{item.name}</option> : null)}
      </select></label>
      <label>{t('角色提示词')} <textarea name="rolePrompt" required={!template} /></label>
      <label>{t('模型')} <select value={modelIndex} onChange={event => setModelIndex(event.target.value)}>
        <option value="">{t('使用房间模型')}</option>
        {catalog?.models.map((model, index) => typeof model.provider === 'string' && typeof model.model === 'string'
          ? <option key={index} value={index}>{typeof model.label === 'string' ? model.label : `${model.provider}/${model.model}`}</option> : null)}
      </select></label>
      <label>{t('成员预算（token）')} <input name="budget" type="number" min={1} step={1} /></label>
      <label>{t('允许的工具（每行一项）')} <textarea name="tools" /></label>
      <label>{t('技能（每行一项）')} <textarea name="skills" /></label>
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
  const { busy, error, perform } = useDrawerOperation();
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
