/** @jsxRuntime automatic */
import { useContext, useEffect, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import type { RoomAction, RoomApprovalView, RoomArtifactView, RoomExecutionRef, RoomExecutionView, RoomPipelineStepDetailView,
  RoomReportDetailView, RoomRunDetailView, RoomTaskDetailView, RoomTaskTreeView } from '../../src/contracts';
import { RoomArtifactPreview, useRoomText } from '../room-client';
import { isActiveResident, jsonRecord, splitLines, useDrawerOperation } from './MembersTab';
import type { RoomDrawerProps } from './RoomDrawer';
import { PipelineProgress, StepInputs } from './PipelineProgress';

const statusLabels = {
  pending: '待分配', assigned: '已分配', running: '运行中', awaiting_reply: '等待回复', blocked: '受阻',
  needs_review: '待核验', completed: '已完成', failed: '失败', cancelled: '已取消', invalidated: '已失效', ready: '就绪', skipped: '已跳过',
} satisfies Record<RoomTaskDetailView['status'], string>;
const finishedRuns = ['completed', 'failed', 'cancelled', 'archived'];

type TaskBoardProps = RoomDrawerProps & { focusedExecution: { ref: RoomExecutionRef; history: boolean } | undefined };

export function taskStatusLabel(status: RoomTaskDetailView['status']): string { return statusLabels[status]; }

export function ArtifactReference({ path }: { path: string }) {
  const t = useRoomText();
  const open = useContext(RoomArtifactPreview);
  const [error, setError] = useState(false);
  if (!open) return <code>{path}</code>;
  return <>
    <button type="button" title={t('查看产物')} onClick={() => {
      try { open(path); setError(false); }
      catch { setError(true); }
    }}><code>{path}</code></button>
    {error && <small role="alert">{t('无法打开产物预览')}</small>}
  </>;
}

export function ArtifactList({ artifacts }: { artifacts: readonly RoomArtifactView[] }) {
  const t = useRoomText();
  return artifacts.length > 0 ? <ul>{artifacts.map(artifact => <li key={`${artifact.execution.attempt}:${artifact.kind}:${artifact.ref}`}>
    {artifact.kind === 'manifest' ? `${t('产物清单')} · ` : ''}<ArtifactReference path={artifact.ref} />{artifact.role ? ` · ${artifact.role}` : ''}
  </li>)}</ul> : <p>{t('暂无产物')}</p>;
}

export function TaskBoardTab(props: TaskBoardProps) {
  const { room, focusedExecution } = props;
  const t = useRoomText();
  const [status, setStatus] = useState('');
  const [assignee, setAssignee] = useState('');
  const [creating, setCreating] = useState<string>();
  const [runFilter, setRunFilter] = useState(focusedExecution?.ref.runId ?? '');
  const assignees = new Map(room.members.map(member => [member.agentId, member.name]));
  for (const run of room.runs) {
    for (const item of [...run.tasks, ...run.pipelineSteps ?? []]) {
      if (item.assignee) assignees.set(item.assignee.agentId, item.assignee.name);
    }
  }
  const matches = (item: Execution) => (!status || (status === 'waiting_approval' ? item.waitingForApproval : item.status === status)) &&
    (!assignee || item.assigneeId === assignee);
  const matchesTree = (task: RoomTaskTreeView): boolean => matches(task) || task.children.some(matchesTree);
  const runs = room.runs.filter(run => !runFilter || run.runId === runFilter);

  function branch(task: RoomTaskTreeView, run: RoomRunDetailView) {
    const children = task.children.filter(matchesTree);
    return <li key={task.taskId}>
      <ExecutionCard {...props} item={task} run={run} title={task.title}>
        <p>{task.objective}</p>
        <p>{t('验收条件')} · {task.acceptance.join(' · ') || '—'}</p>
        <p>{t('可写范围')} · {task.writeScope.join(' · ') || '—'}</p>
        {task.dependsOn.length > 0 && <p>{t('依赖')} · {task.dependsOn.map(id => run.tasks.find(item => item.taskId === id)?.title ?? id).join(' · ')}</p>}
      </ExecutionCard>
      {children.length > 0 && <ul>{children.map(child => branch(child, run))}</ul>}
    </li>;
  }

  return <section className="room-drawer-task-board">
    <div className="room-drawer-filters">
      <label>{t('筛选状态')} <select value={status} onChange={event => setStatus(event.target.value)}>
        <option value="">{t('全部状态')}</option>
        <option value="waiting_approval">{t('等待审批')}</option>
        {Object.entries(statusLabels).map(([value, label]) => <option key={value} value={value}>{t(label)}</option>)}
      </select></label>
      <label>{t('筛选负责人')} <select value={assignee} onChange={event => setAssignee(event.target.value)}>
        <option value="">{t('全部负责人')}</option>
        {[...assignees].map(([id, name]) => <option key={id} value={id}>{name}</option>)}
      </select></label>
      <label>{t('筛选运行')} <select value={runFilter} onChange={event => setRunFilter(event.target.value)}>
        <option value="">{t('全部运行')}</option>
        {room.runs.map(run => <option key={run.runId} value={run.runId}>{run.runId}</option>)}
      </select></label>
    </div>
    {runs.map(run => {
      const tasks = run.taskTree.filter(matchesTree);
      const steps = run.pipelineSteps?.filter(matches) ?? [];
      const materializing = room.approvals.find(card => card.runId === run.runId && card.plan?.materializeStatus === 'running')?.plan;
      const failed = room.approvals.some(card => card.runId === run.runId && card.plan?.canRetryMaterialization);
      const canWork = !props.readOnly && run.mode === 'supervisor' && !finishedRuns.includes(run.status);
      const planRequired = room.configSnapshot.executionMode === 'approval-required';
      const canCreate = canWork && (!planRequired || (run.currentPlanId !== undefined && run.tasks.length > 0));
      return <article key={run.runId} className="room-drawer-run">
        <h4>{t('运行')} · {run.runId}</h4>
        {materializing && <p role="status">{t('正在创建任务')} · {t('计划版本')} {materializing.planVersion}</p>}
        {failed && <p role="alert">{t('计划已批准，任务创建失败。请在审批页查看原因并重试。')}</p>}
        {canWork && planRequired && !canCreate && !materializing && !failed && <p>{t('请先批准计划并等待任务创建完成')}</p>}
        {canCreate && creating !== run.runId && <button type="button" onClick={() => setCreating(run.runId)}>{t('新建任务')}</button>}
        {canCreate && creating === run.runId && <TaskCreateForm {...props} run={run} close={() => setCreating(undefined)} />}
        {tasks.length > 0 && <ul>{tasks.map(task => branch(task, run))}</ul>}
        {steps.length > 0 && <PipelineProgress run={run} />}
        {steps.length > 0 && <ol>{steps.map(step => <li key={step.stepRunId}>
          <ExecutionCard {...props} item={step} run={run} title={step.definition ? `${step.nodeId} · ${step.definition.role}` : step.nodeId}>
            <StepInputs step={step} />
            {step.definition && <p>{t('验收条件')} · {step.definition.completionCriteria}</p>}
          </ExecutionCard>
        </li>)}</ol>}
        {!materializing && !failed && tasks.length === 0 && steps.length === 0 && <p>{t('暂无符合条件的任务或工序')}</p>}
      </article>;
    })}
    {!runs.length && <p>{t('暂无运行')}</p>}
    <Reports {...props} runFilter={runFilter} />
  </section>;
}

type Execution = RoomTaskDetailView | RoomPipelineStepDetailView;

function ExecutionCard({ item, title, run, focusedExecution, children, ...props }: TaskBoardProps & {
  item: Execution; title: string; run: RoomRunDetailView; children: ReactNode;
}) {
  const t = useRoomText();
  const { client, room, readOnly, openAgent, openTrajectory } = props;
  const [draft, setDraft] = useState<{ editing: 'edit' | 'cancel' | 'rework'; attempt: number; taskVersion: number }>();
  const editing = draft?.editing;
  const { busy, error, perform, setError } = useDrawerOperation();
  const task = 'taskId' in item ? item : undefined;
  const begin = (editing: NonNullable<typeof draft>['editing']) => {
    setError('');
    setDraft({ editing, attempt: item.attempt, taskVersion: task?.taskVersion ?? 0 });
  };
  const { runId, subjectId, subjectType } = item.executionRef;
  const selected = focusedExecution?.ref.runId === runId && focusedExecution.ref.subjectType === subjectType &&
    focusedExecution.ref.subjectId === subjectId;
  const heading = useRef<HTMLElement>(null);
  useEffect(() => { if (selected) heading.current?.focus(); }, [selected]);
  const open = !finishedRuns.includes(run.status);
  const canEdit = !readOnly && open && task !== undefined && ['pending', 'assigned'].includes(task.status);
  const canCancel = !readOnly && open && task !== undefined && ['pending', 'assigned', 'running'].includes(task.status);
  const canRework = !readOnly && !['failed', 'cancelled', 'archived'].includes(run.status) &&
    (item.status === 'completed' || (item.status === 'needs_review' && item.reviewReason === 'rework_limit'));
  const approvals = room.approvals.filter(card => item.approvalIds.includes(card.approvalId));
  const disabled = busy || (editing === 'edit' && !canEdit) || (editing === 'cancel' && !canCancel) || (editing === 'rework' && !canRework);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (disabled || !draft) return;
    const data = new FormData(event.currentTarget);
    const text = (key: string) => String(data.get(key) ?? '').trim();
    let action: RoomAction;
    if (editing === 'rework' && text('reason')) {
      action = { type: 'rework', runId, taskId: subjectId, attempt: draft.attempt, reason: text('reason') };
    } else if (task && editing === 'cancel') {
      action = { type: 'updateTask', runId, input: { taskId: task.taskId, taskVersion: draft.taskVersion, status: 'cancelled' } };
    } else if (task && editing === 'edit') {
      const assigneeId = text('assignee');
      action = { type: 'updateTask', runId, input: { taskId: task.taskId, taskVersion: draft.taskVersion,
        acceptance: splitLines(text('acceptance')), writeScope: splitLines(text('writeScope')),
        ...(assigneeId && task.status === 'pending' ? { assigneeId } : {}),
      } };
    } else return;
    if (await perform(() => client.action(action))) setDraft(undefined);
  }

  return <details className="room-drawer-card" open={selected || undefined}>
    <summary ref={heading}>{title} · {t(taskStatusLabel(item.status))}
      {item.waitingForApproval && <> · <strong>{t('等待审批')}</strong></>}
      {item.assignee && <> · {item.assignee.name}</>}
    </summary>
    {children}
    <p>{t('执行次数')} {item.attempt}{task && <> · {t('任务版本')} {task.taskVersion}</>}</p>
    {item.reviewReason && <p>{t('原因')} · {item.reviewReason}</p>}
    {item.completionNote && <p>{t('人工完成备注')} · {item.completionNote}</p>}
    {item.assignee && <button type="button" onClick={() => openAgent(item.assignee!.agentId)}>{item.assignee.name}</button>}
    {item.trajectory && <button type="button" onClick={() => openTrajectory(item.trajectory!)}>{t('查看原生轨迹')}</button>}
    <details open={selected && focusedExecution.history ? true : undefined}>
      <summary>{t('产物')} ({item.artifacts.filter(artifact => artifact.execution.attempt === item.attempt).length})</summary>
      <ArtifactList artifacts={item.artifacts.filter(artifact => artifact.execution.attempt === item.attempt)} />
    </details>
    <details open={selected && focusedExecution.history ? true : undefined}>
      <summary>{t('执行历史')}</summary>
      <ExecutionHistory item={item} approvals={approvals} openTrajectory={openTrajectory} />
    </details>
    {!editing && <div>
      {canEdit && <button type="button" onClick={() => begin('edit')}>{t('编辑任务')}</button>}
      {canCancel && <button type="button" onClick={() => begin('cancel')}>{t('取消任务')}</button>}
      {canRework && <button type="button" onClick={() => begin('rework')}>{t('发起返工')}</button>}
    </div>}
    {editing && !readOnly && <form key={editing} className="room-drawer-form" onSubmit={event => { void submit(event); }}>
      <fieldset disabled={disabled}>
        <legend>{t(editing === 'edit' ? '编辑任务' : editing === 'cancel' ? '确认取消任务' : '发起返工')}</legend>
        {task && editing === 'edit' && <>
          {task.status === 'pending' && task.execution !== 'temporary-agent' && <label>{t('负责人')} <select name="assignee" defaultValue={task.assigneeId ?? ''}>
            <option value="">{t('保持当前指派')}</option>
            {room.members.filter(isActiveResident).map(member => <option key={member.agentId} value={member.agentId}>{member.name}</option>)}
          </select></label>}
          <label>{t('验收条件')} <textarea name="acceptance" defaultValue={task.acceptance.join('\n')} /></label>
          <label>{t('可写范围')} <textarea name="writeScope" defaultValue={task.writeScope.join('\n')} /></label>
        </>}
        {editing === 'rework' && <label>{t('返工原因')} <textarea name="reason" required /></label>}
        <button type="submit">{t(editing === 'edit' ? '保存任务' : editing === 'cancel' ? '确认取消' : '提交返工')}</button>
      </fieldset>
      {error && <p role="alert">{error}</p>}
      <button disabled={busy} type="button" onClick={() => setDraft(undefined)}>{t('关闭')}</button>
    </form>}
  </details>;
}

function ExecutionHistory({ item, approvals, openTrajectory }: {
  item: RoomExecutionView & { attempt: number; retryCount: number; reworkCount: number };
  approvals: readonly RoomApprovalView[]; openTrajectory: RoomDrawerProps['openTrajectory'];
}) {
  const t = useRoomText();
  const attempts = [...new Set([item.attempt, ...item.artifacts.map(artifact => artifact.execution.attempt),
    ...approvals.flatMap(card => card.attempt === undefined ? [] : [card.attempt])])].sort((a, b) => b - a);
  return <>
    <p>{t('失败重试')} {item.retryCount} · {t('返工')} {item.reworkCount}</p>
    <ol>{attempts.map(attempt => <li key={attempt}>
      <b>{t('执行次数')} {attempt}</b>
      <ArtifactList artifacts={item.artifacts.filter(artifact => artifact.execution.attempt === attempt)} />
      {approvals.filter(card => card.attempt === attempt).map(card => <div key={card.approvalId}>
        <p>{t('审批')} · {card.approvalId} · {t(card.status === 'rejected' ? '已驳回' : card.status)}{card.comment && ` · ${card.comment}`}</p>
        {card.trajectory && <button type="button" onClick={() => openTrajectory(card.trajectory!)}>{t('查看原生轨迹')}</button>}
      </div>)}
    </li>)}</ol>
  </>;
}

function TaskCreateForm({ room, client, run, close }: RoomDrawerProps & { run: RoomRunDetailView; close: () => void }) {
  const t = useRoomText();
  const { busy, error, perform, setError } = useDrawerOperation();
  const [execution, setExecution] = useState<'existing-member' | 'temporary-agent'>('existing-member');
  const [templates, setTemplates] = useState<readonly { id: string; name: string }[]>([]);
  const [template, setTemplate] = useState('');
  const [templateError, setTemplateError] = useState('');
  useEffect(() => {
    if (execution !== 'temporary-agent') return;
    let stale = false;
    void client.query({ type: 'templates', kind: 'role' }).then(rows => {
      if (stale || !Array.isArray(rows)) return;
      setTemplates(rows.flatMap(row => jsonRecord(row) && typeof row.templateId === 'string' && typeof row.name === 'string'
        ? [{ id: row.templateId, name: row.name }] : []));
    }).catch(error => { if (!stale) setTemplateError(String(error)); });
    return () => { stale = true; };
  }, [client, execution]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const text = (key: string) => String(data.get(key) ?? '').trim();
    const title = text('title');
    const objective = text('objective');
    const parentTaskId = text('parent');
    const assigneeId = text('assignee');
    const temporaryRolePrompt = text('rolePrompt');
    if (!title || !objective || (execution === 'temporary-agent' && !template && !temporaryRolePrompt)) return;
    const dependsOn = data.getAll('dependency').map(String);
    if (room.configSnapshot.executionMode === 'approval-required' && !parentTaskId && !dependsOn.length) {
      setError(t('请选择父任务或依赖任务'));
      return;
    }
    const priority = text('priority');
    const action: RoomAction = { type: 'createTask', runId: run.runId, input: {
      title, objective, execution, acceptance: splitLines(text('acceptance')), writeScope: splitLines(text('writeScope')),
      dependsOn, priority: priority === 'low' || priority === 'high' ? priority : 'normal',
      ...(parentTaskId ? { parentTaskId } : {}),
      ...(execution === 'existing-member' && assigneeId ? { assigneeId } : {}),
      ...(execution === 'temporary-agent' && template ? { temporaryRoleTemplateId: template } : {}),
      ...(execution === 'temporary-agent' && temporaryRolePrompt ? { temporaryRolePrompt } : {}),
    } };
    if (await perform(() => client.action(action))) close();
  }

  return <form className="room-drawer-form" onSubmit={event => { void submit(event); }}>
    <fieldset disabled={busy}>
      <legend>{t('新建任务')}</legend>
      <label>{t('标题')} <input name="title" required /></label>
      <label>{t('目标')} <textarea name="objective" required /></label>
      <label>{t('验收条件')} <textarea name="acceptance" /></label>
      <label>{t('可写范围')} <textarea name="writeScope" /></label>
      <label>{t('父任务')} <select name="parent">
        <option value="">{t('无')}</option>
        {run.tasks.map(task => <option key={task.taskId} value={task.taskId}>{task.title}</option>)}
      </select></label>
      {run.tasks.length > 0 && <label>{t('依赖')} <select name="dependency" multiple>
        {run.tasks.map(task => <option key={task.taskId} value={task.taskId}>{task.title}</option>)}
      </select></label>}
      <label>{t('优先级')} <select name="priority">
        <option value="normal">{t('普通')}</option><option value="low">{t('低')}</option><option value="high">{t('高')}</option>
      </select></label>
      <label>{t('执行类型')} <select value={execution} onChange={event => setExecution(event.target.value === 'temporary-agent' ? 'temporary-agent' : 'existing-member')}>
        <option value="existing-member">{t('常驻成员')}</option><option value="temporary-agent">{t('临时成员')}</option>
      </select></label>
      {execution === 'existing-member' ? <label>{t('负责人')} <select name="assignee">
        <option value="">{t('暂不指派')}</option>
        {room.members.filter(isActiveResident).map(member => <option key={member.agentId} value={member.agentId}>{member.name}</option>)}
      </select></label> : <>
        <label>{t('角色模板')} <select value={template} onChange={event => setTemplate(event.target.value)}>
          <option value="">{t('自定义角色')}</option>
          {templates.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select></label>
        <label>{t('角色提示词')} <textarea name="rolePrompt" required={!template} /></label>
        {templateError && <p role="alert">{templateError}</p>}
      </>}
      {error && <p role="alert">{error}</p>}
      <button type="submit">{t('创建任务')}</button>
      <button type="button" onClick={close}>{t('取消')}</button>
    </fieldset>
  </form>;
}

function Reports({ room, client, readOnly, openTrajectory, runFilter }: RoomDrawerProps & { runFilter: string }) {
  const t = useRoomText();
  const { busy, error, perform } = useDrawerOperation();
  const [detail, setDetail] = useState<RoomReportDetailView>();
  const names = new Map([...room.members, ...room.nodes].map(member => [member.agentId, member.name]));
  const reports = room.reports.filter(report => !runFilter || report.runId === runFilter);
  return <section className="room-drawer-reports">
    <h4>{t('汇报')}</h4>
    {error && <p role="alert">{error}</p>}
    {detail && (!runFilter || detail.report.runId === runFilter) && <article className="room-drawer-card">
      <h5>{t('原消息')} · {detail.report.messageId}</h5>
      <p style={{ whiteSpace: 'pre-wrap' }}>{detail.content}</p>
      {detail.reworkRequest !== undefined && <><h5>{t('返工请求')}</h5><pre>{JSON.stringify(detail.reworkRequest, null, 2)}</pre></>}
      {detail.report.trajectory && <button type="button" onClick={() => openTrajectory(detail.report.trajectory!)}>{t('查看原生轨迹')}</button>}
      <button type="button" onClick={() => setDetail(undefined)}>{t('关闭汇报')}</button>
    </article>}
    {reports.length === 0 ? <p>{t('暂无汇报')}</p> : <ul>{reports.map(report => <li key={report.reportId}>
      <button disabled={busy} type="button" onClick={() => { void perform(async () => {
        const ref = { reportId: report.reportId };
        setDetail(readOnly ? await client.query({ ...ref, type: 'report' }) : await client.action({ ...ref, type: 'openReport' }));
      }); }}>{report.summary || t('打开汇报')}</button>
      {' · '}{names.get(report.fromAgentId) ?? report.fromAgentId} → {names.get(report.toAgentId) ?? report.toAgentId}
      {' · '}{t(report.readAt === undefined ? '未读' : '已读')}
      {report.hasReworkRequest && <> · {t('返工请求')}</>}
    </li>)}</ul>}
  </section>;
}
