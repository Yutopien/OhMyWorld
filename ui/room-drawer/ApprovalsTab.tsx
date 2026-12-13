/** @jsxRuntime automatic */
import { useEffect, useRef, useState } from 'react';
import type { RoomApprovalView, RoomExecutionRef, RoomPlanView } from '../../src/contracts';
import type { JsonObject } from '../../src/types';
import { useRoomText } from '../room-client';
import { jsonRecord, useDrawerOperation } from './MembersTab';
import { executionTitle } from './NodeGraphTab';
import type { RoomDrawerProps } from './RoomDrawer';
import { ArtifactList } from './TaskBoardTab';

const approvalStatuses = {
  pending: '等待审批', approved: '已批准', rejected: '已驳回', cancelled: '已取消', superseded: '已替代',
} satisfies Record<RoomApprovalView['status'], string>;

type ApprovalProps = RoomDrawerProps & { openExecution: (ref: RoomExecutionRef, history?: boolean) => void };

export function ApprovalsTab(props: ApprovalProps) {
  const t = useRoomText();
  const sorted = [...props.room.approvals].sort((a, b) => a.createdAt - b.createdAt || a.approvalId.localeCompare(b.approvalId));
  const materializing = (card: RoomApprovalView) => card.status === 'approved' && card.plan?.materializeStatus === 'running';
  const pending = sorted.filter(card => card.status === 'pending' || materializing(card));
  const failed = sorted.filter(card => card.plan?.canRetryMaterialization);
  const history = sorted.filter(card => card.status !== 'pending' && !materializing(card) && !card.plan?.canRetryMaterialization).reverse();
  const list = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!props.initialApproval) return;
    const card = Array.from(list.current?.querySelectorAll<HTMLElement>('[data-approval-id]') ?? [])
      .find(node => node.dataset.approvalId === props.initialApproval && !node.closest('details'));
    card?.focus();
  }, [props.initialApproval]);
  return <section ref={list} className="room-drawer-approvals">
    {props.initialApproval && !pending.some(item => item.approvalId === props.initialApproval) &&
      <p role="status">{t('所选审批已不在待审批队列中')}</p>}
    <h4>{t('待审批')} {props.room.pendingApprovalCount}</h4>
    {pending.length ? pending.map(card => <ApprovalCard key={card.approvalId} {...props} card={card} />) : <p>{t('暂无待审批')}</p>}
    {failed.length > 0 && <h4>{t('待重试的计划')}</h4>}
    {failed.map(card => <ApprovalCard key={card.approvalId} {...props} card={card} />)}
    {history.length > 0 && <details>
      <summary>{t('审批历史')} ({history.length})</summary>
      {history.map(card => <ApprovalCard key={card.approvalId} {...props} card={card} />)}
    </details>}
  </section>;
}

function ApprovalCard({ card, ...props }: ApprovalProps & { card: RoomApprovalView }) {
  const t = useRoomText();
  const { busy, error, perform } = useDrawerOperation();
  const [comment, setComment] = useState('');
  const allowed = !props.readOnly && card.status === 'pending';
  const isPlan = card.gateType === 'plan_approval';

  function decide(type: 'approve' | 'reject') {
    const value = comment.trim();
    if (!allowed || (type === 'reject' && !value)) return;
    void perform(() => props.client.action({ type, runId: card.runId, approvalId: card.approvalId, ...(value ? { comment: value } : {}) }));
  }

  if (card.status === 'approved' && card.plan?.materializeStatus === 'running') return <article className="room-drawer-card">
    <p role="status">{t('正在创建任务')} · {t('计划版本')} {card.plan.planVersion}</p>
  </article>;

  return <article className="room-drawer-card" tabIndex={-1} data-approval-id={card.approvalId}>
    <h5>{t(isPlan ? '计划审批' : '节点交接审批')}</h5>
    <p>{t(approvalStatuses[card.status])} · {new Date(card.createdAt).toLocaleString()}</p>
    {card.plan && <PlanContent plan={card.plan} {...props} />}
    {!isPlan && <NodeContent card={card} {...props} />}
    {card.comment && <p>{t('审批意见')} · {card.comment}</p>}
    {card.decidedAt !== undefined && <p>{t('决策时间')} · {new Date(card.decidedAt).toLocaleString()}{card.decidedBy && ` · ${card.decidedBy}`}</p>}
    {!props.readOnly && card.plan?.canRetryMaterialization && <button type="button" disabled={busy}
      onClick={() => void perform(() => props.client.action({ type: 'retryPlanMaterialization', runId: card.runId, planId: card.subjectId }))}>
      {t('重试创建任务')}
    </button>}
    {allowed && <div className="room-drawer-form">
      <label>{t('审批意见')} <textarea value={comment} onChange={event => setComment(event.target.value)} disabled={busy} /></label>
      <button type="button" disabled={busy} onClick={() => decide('approve')}>{t('批准')}</button>
      <button type="button" disabled={busy || !comment.trim()} onClick={() => decide('reject')}>{t('驳回')}</button>
    </div>}
    {error && <p role="alert">{error}</p>}
  </article>;
}

function PlanContent({ plan, room, openExecution }: ApprovalProps & { plan: RoomPlanView }) {
  const t = useRoomText();
  const assignees = new Map([...room.members, ...room.nodes].map(member => [member.agentId, member.name]));
  const published = room.runs.find(run => run.runId === plan.runId)?.tasks.filter(task => plan.publishedTaskIds.includes(task.taskId));
  const draft = Array.isArray(plan.content.tasks) ? plan.content.tasks.filter(jsonRecord) : [];
  const nodes = draft.filter((task): task is JsonObject & { title: string; localId: string } =>
    typeof task.title === 'string' && typeof task.localId === 'string');
  const ids = new Set(nodes.map(task => task.localId));
  const estimated = plan.estimatedBudget ?? plan.content.estimatedBudget ?? plan.content.estimatedTokens;

  function branch(task: typeof nodes[number]) {
    const children = nodes.filter(child => child.parentLocalId === task.localId);
    const item = published?.find(item => item.planLocalId === task.localId);
    const assignee = typeof task.assigneeId === 'string' ? assignees.get(task.assigneeId) ?? task.assigneeId
      : task.execution === 'temporary-agent' ? t('临时成员') : '—';
    const strings = (key: string) => {
      const value = task[key];
      return Array.isArray(value) ? value.filter(value => typeof value === 'string').join(' · ') : '';
    };
    return <li key={task.localId}>
      <details>
        <summary>{task.title} · {assignee}</summary>
        {typeof task.objective === 'string' && <p>{task.objective}</p>}
        <p>{t('负责人')} · {assignee}</p>
        <p>{t('可写范围')} · {strings('writeScope') || '—'}</p>
        <p>{t('验收条件')} · {strings('acceptance') || '—'}</p>
        {item && <button type="button" onClick={() => openExecution(item.executionRef)}>{t('查看任务详情')}</button>}
      </details>
      {children.length > 0 && <ul>{children.map(branch)}</ul>}
    </li>;
  }

  return <>
    <p>{t('计划版本')} {plan.planVersion} · {plan.summary}</p>
    <p>{t('预估预算')} · {typeof estimated === 'number' ? `${estimated.toLocaleString()} tokens`
      : typeof estimated === 'string' ? estimated : t('历史样本不足，暂无法估算')}</p>
    {plan.materializeStatus === 'failed' && <p role="alert">{t('任务创建失败')}{plan.materializeError && ` · ${plan.materializeError}`}</p>}
    <ul>{nodes.filter(task => typeof task.parentLocalId !== 'string' || !ids.has(task.parentLocalId)).map(branch)}</ul>
  </>;
}

function NodeContent({ card, room, openAgent, openExecution, openTrajectory }: ApprovalProps & { card: RoomApprovalView }) {
  const t = useRoomText();
  const ref = card.execution;
  const history = room.approvals.filter(other => other.approvalId !== card.approvalId && other.gateType === 'node_exit' &&
    other.runId === card.runId && other.taskId === card.taskId && other.pipelineStepId === card.pipelineStepId)
    .sort((a, b) => (b.attempt ?? 0) - (a.attempt ?? 0) || b.createdAt - a.createdAt);
  const title = card.executionTitle ?? (ref ? executionTitle(room, ref) : card.taskId ?? card.pipelineStepId);
  const run = room.runs.find(run => run.runId === card.runId);
  const downstream = card.downstreamRefs.map(id => run?.tasks.find(task => task.taskId === id)?.title ??
    run?.pipelineSteps?.find(step => step.stepRunId === id || step.nodeId === id)?.definition?.role ?? id);

  return <>
    <p>{card.agent ? <><button type="button" onClick={() => openAgent(card.agent!.agentId)}>{card.agent.name}</button>
      {' · '}{card.agent.provider}/{card.agent.model}</> : card.subjectId}</p>
    <p>{title} · {t('执行次数')} {card.attempt}</p>
    {card.outputSummary && <p style={{ whiteSpace: 'pre-wrap' }}>{card.outputSummary}</p>}
    <ArtifactList artifacts={card.artifacts ?? []} />
    {downstream.length > 0 && <p>{t('下游节点')} · {downstream.join(' · ')}</p>}
    {ref && <button type="button" onClick={() => openExecution(ref, true)}>{t('查看输出历史')}</button>}
    {card.trajectory && <button type="button" onClick={() => openTrajectory(card.trajectory!)}>{t('查看原生轨迹')}</button>}
    {history.length > 0 && <details>
      <summary>{t('历史审批')} ({history.length})</summary>
      <ol>{history.map(item => <li key={item.approvalId}>
        {t('执行次数')} {item.attempt} · {t(approvalStatuses[item.status])}{item.comment && ` · ${item.comment}`}
        {item.trajectory && <button type="button" onClick={() => openTrajectory(item.trajectory!)}>{t('查看原生轨迹')}</button>}
      </li>)}</ol>
    </details>}
  </>;
}
