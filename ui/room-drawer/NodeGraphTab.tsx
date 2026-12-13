/** @jsxRuntime automatic */
import { useState } from 'react';
import type { RoomExecutionRef, RoomNodeView, RoomReadView } from '../../src/contracts';
import { useRoomText } from '../room-client';
import { memberStatusLabel, useDrawerOperation } from './MembersTab';
import type { RoomDrawerProps } from './RoomDrawer';
import { PipelineProgress, StepInputs } from './PipelineProgress';

export function NodeExitGate({ node, client, readOnly }: {
  node: Pick<RoomNodeView, 'agentId' | 'exitGate' | 'canSetExitGate'>;
  client: RoomDrawerProps['client'];
  readOnly: boolean;
}) {
  const t = useRoomText();
  const { busy, error, perform } = useDrawerOperation();
  const unavailable = readOnly || !node.canSetExitGate;
  return <div>
    <label title={!node.canSetExitGate ? t('仅有下游的活动节点可设置审批') : undefined}>
      <input type="checkbox" checked={node.exitGate === 'user'} disabled={unavailable || busy} onChange={event => {
        if (unavailable) return;
        const exitGate = event.currentTarget.checked ? 'user' : 'none';
        void perform(() => client.action({ type: 'exitGate', agentId: node.agentId, exitGate }));
      }} /> {t('节点交接审批')}
    </label>
    {error && <p role="alert">{error}</p>}
  </div>;
}

export function executionTitle(room: RoomReadView, ref: Pick<RoomExecutionRef, 'runId' | 'subjectType' | 'subjectId'>): string {
  const run = room.runs.find(item => item.runId === ref.runId);
  if (ref.subjectType === 'task') return run?.tasks.find(task => task.taskId === ref.subjectId)?.title ?? ref.subjectId;
  const step = run?.pipelineSteps?.find(item => item.stepRunId === ref.subjectId);
  return step?.definition?.role ?? step?.nodeId ?? ref.subjectId;
}

type NodeGraphProps = RoomDrawerProps & { openExecution: (ref: RoomExecutionRef, history?: boolean) => void };

export function NodeGraphTab(props: NodeGraphProps) {
  const { room } = props;
  const t = useRoomText();
  const [showSteps, setShowSteps] = useState(false);
  const names = new Map(room.nodes.map(node => [node.agentId, node.name]));
  return <section className="room-drawer-node-graph">
    {room.pendingApprovalCount > 0 && <p role="status" className="room-drawer-pending">{t('待审批')} {room.pendingApprovalCount}</p>}
    {room.mode === 'pipeline' && <div role="group" aria-label={t('节点图视图')}>
      <button type="button" aria-pressed={!showSteps} onClick={() => setShowSteps(false)}>{t('Agent 视图')}</button>
      <button type="button" aria-pressed={showSteps} onClick={() => setShowSteps(true)}>{t('工序视图')}</button>
    </div>}
    {room.mode === 'pipeline' && showSteps ? <PipelineGraph {...props} /> : <>
      {!!room.nodes.length && <ul aria-label={t('Agent 节点')}>
        {room.nodes.map(node => <AgentNode key={node.agentId} node={node} {...props} />)}
      </ul>}
      {!!room.edges.length && <ul aria-label={t('节点连线')}>
        {room.edges.map((edge, index) => <li key={`${edge.from}:${edge.to}:${edge.kind}:${index}`}>
          <Edge kind={edge.kind} from={names.get(edge.from) ?? edge.from} to={names.get(edge.to) ?? edge.to} />
          {edge.kind !== 'parent' && <button type="button" onClick={() => props.openExecution(edge.target)}>{edge.label}</button>}
        </li>)}
      </ul>}
      {!room.nodes.length && <p>{t('暂无节点')}</p>}
    </>}
  </section>;
}

function Edge({ from, to, kind }: { from: string; to: string; kind: 'parent' | 'dependency' | 'pipeline' }) {
  const t = useRoomText();
  const labels = { parent: '创建关系', dependency: '任务依赖', pipeline: '工序依赖' } as const;
  return <span className={`room-drawer-edge room-drawer-edge-${kind}`}>
    {from}{' '}
    <span aria-hidden="true" style={{ display: 'inline-block', width: '1.5em', borderTop: `1px ${kind === 'parent' ? 'solid' : 'dashed'}`, verticalAlign: 'middle' }} />
    <span aria-hidden="true">▸ </span>{to} · {t(labels[kind])}
  </span>;
}

function AgentNode({ node, room, client, readOnly, openAgent, openExecution }: NodeGraphProps & { node: RoomNodeView }) {
  const t = useRoomText();
  const { busy, error, perform } = useDrawerOperation();
  const [contextOpen, setContextOpen] = useState(false);
  const lastExecution = node.currentExecution ?? node.executions.at(-1);
  return <li onContextMenu={event => { event.preventDefault(); setContextOpen(true); }}>
    <article className="room-drawer-card" data-waiting-approval={node.waitingForApproval || undefined}>
      <h4><button type="button" onClick={() => openAgent(node.agentId)}>{node.name}</button></h4>
      <p>{node.role} · {node.provider}/{node.model} · {t(node.lifecycle === 'resident' ? '常驻' : '一次性')}</p>
      <p>{t(memberStatusLabel(node))}
        {node.waitingForApproval && <> · <strong style={{ color: 'var(--dsw-alias-state-warn-primary)' }}>{t('等待审批')}</strong></>}
        {node.failed && <> · {t('失败')}</>}
        {node.needsReview && <> · {t('待核验')}</>}
      </p>
      {node.currentExecution && <button type="button" onClick={() => openExecution(node.currentExecution!)}>
        {t('当前任务')} · {executionTitle(room, node.currentExecution)}
      </button>}
      <NodeExitGate node={node} client={client} readOnly={readOnly} />
      <details open={contextOpen} onToggle={event => setContextOpen(event.currentTarget.open)}>
        <summary>{t('节点操作')}</summary>
        <button type="button" onClick={() => openAgent(node.agentId)}>{t('打开详情')}</button>
        {lastExecution && <button type="button" onClick={() => openExecution(lastExecution, true)}>{t('查看输出历史')}</button>}
        {!readOnly && node.status === 'active' && <button type="button" disabled={busy}
          onClick={() => { void perform(() => client.action({ type: 'stopMember', agentId: node.agentId })); }}>{t('停止成员')}</button>}
        {error && <p role="alert">{error}</p>}
      </details>
    </article>
  </li>;
}

function PipelineGraph({ room, client, readOnly, openAgent, openExecution }: NodeGraphProps) {
  const t = useRoomText();
  const agents = new Map(room.nodes.map(node => [node.agentId, node]));
  return <>
    {room.pipelines.map(pipeline => {
      const names = new Map(pipeline.nodes.map(node => [node.nodeId, `${node.nodeId} · ${node.role}`]));
      return <article key={pipeline.pipelineId} className="room-drawer-card">
        <h4>{t('流水线')} · {pipeline.pipelineId}</h4>
        <ul>{pipeline.nodes.map(definition => {
          const id = pipeline.agentBindings[definition.nodeId];
          const agent = id ? agents.get(id) : undefined;
          return <li key={definition.nodeId}>
            {definition.role}{' '}
            {agent ? <><button type="button" onClick={() => openAgent(agent.agentId)}>{agent.name}</button>
              {' '}{agent.provider}/{agent.model}<NodeExitGate node={agent} client={client}
                readOnly={readOnly || !pipeline.edges.some(edge => edge.from === definition.nodeId)} /></> : t('未绑定成员')}
          </li>;
        })}</ul>
        <ul>{pipeline.edges.map(edge => <li key={JSON.stringify([edge.from, edge.to])}>
          <Edge kind="pipeline" from={names.get(edge.from) ?? edge.from} to={names.get(edge.to) ?? edge.to} />
        </li>)}</ul>
      </article>;
    })}
    {room.runs.filter(run => run.pipelineSteps?.length).map(run => <article key={run.runId} className="room-drawer-card">
      <h4>{t('运行')} · {run.runId}</h4>
      <PipelineProgress run={run} />
      <ul>{run.pipelineSteps?.map(step => <li key={step.stepRunId}>
        <button type="button" onClick={() => openExecution(step.executionRef)}>{step.nodeId}{step.definition && ` · ${step.definition.role}`}</button>
        <StepInputs step={step} />
        {' · '}{t(step.status === 'awaiting_reply' ? '等待回复' : step.status)}
        {step.waitingForApproval && <> · <strong style={{ color: 'var(--dsw-alias-state-warn-primary)' }}>{t('等待审批')}</strong></>}
        {step.assignee && <> · {step.assignee.name} · {step.assignee.provider}/{step.assignee.model}</>}
        {step.artifacts.length > 0 && <button type="button" onClick={() => openExecution(step.executionRef, true)}>{t('查看产物')}</button>}
      </li>)}</ul>
    </article>)}
    {!room.pipelines.length && !room.runs.some(run => run.pipelineSteps?.length) && <p>{t('暂无工序')}</p>}
  </>;
}
