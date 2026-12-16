/** @jsxRuntime automatic */
import { useEffect, useId, useRef, useState } from 'react';
import type { FormEvent, Ref } from 'react';
import type { RoomExecutionRef, RoomRecoveryCommand, RoomRecoveryExecutionView, RoomRecoveryMessageView,
  RoomRecoveryRunView } from '../../src/contracts';
import { useRoomText } from '../room-client';
import { splitLines, useDrawerOperation } from './MembersTab';
import { executionTitle } from './NodeGraphTab';
import type { RoomDrawerProps } from './RoomDrawer';
import { ArtifactList, taskStatusLabel } from './TaskBoardTab';

const terminalRunStatuses = ['completed', 'failed', 'cancelled', 'archived'];
const modeLabel = { roundtable: '自由圆桌', supervisor: '主管-专员', pipeline: '流水线', debate: '对抗辩论' } as const;
const runStatus = { pending: '待运行', running: '运行中', waiting_approval: '等待审批', needs_review: '待核验',
  completed: '已完成', failed: '失败', cancelled: '已取消', archived: '已归档' } as const;
const deliveryStatus = { queued: '已入队', delivering: '投递中', delivered: '已送达', claimed: '已领取', completed: '已完成',
  failed: '失败', dead_letter: '无法投递', discarded: '已丢弃', suspended: '已挂起' } as const;
const reasonLabels: Record<string, string> = {
  artifact_integrity: '上游产物完整性校验失败',
  interrupted_turn_open: '中断时原回合仍未结束', interrupted: '执行中断', timeout: '执行超时', assignee_unavailable: '执行者不可用',
  budget_exhausted: '预算已用尽', session_missing: '会话缺失', missing_result: '缺少执行结果', checkpoint_lag: '检查点落后',
  tool_outcome_unknown: 'TOOL_OUTCOME_UNKNOWN', unknown: '原因未知',
};

const executionKey = (ref: RoomExecutionRef) => JSON.stringify([ref.runId, ref.subjectType, ref.subjectId, ref.attempt]);
const messageKey = (id: string) => JSON.stringify([id]);

type RecoveryProps = RoomDrawerProps & { openExecution: (ref: RoomExecutionRef, history?: boolean) => void };

export function RecoveryTab(props: RecoveryProps) {
  const { room } = props;
  const t = useRoomText();
  const [selected, setSelected] = useState<string>();
  const focusTarget = useRef<HTMLButtonElement>(null);
  const shouldFocus = useRef(false);
  const prefix = useId();
  const executions = new Set(room.recovery.flatMap(group => [...group.canContinue, ...group.needsReview].map(item => executionKey(item.execution))));
  const messages = new Map(room.recovery.flatMap(group => group.messages.map(item => [item.messageId, item] as const)));
  const names = new Map([...room.members, ...room.nodes].map(member => [member.agentId, member.name]));
  const activeRuns = room.runs.filter(run => !terminalRunStatuses.includes(run.status));

  function jump(key: string) {
    if (key === selected) { focusTarget.current?.focus(); return; }
    shouldFocus.current = true;
    setSelected(key);
  }

  useEffect(() => {
    if (!shouldFocus.current) return;
    shouldFocus.current = false;
    focusTarget.current?.focus();
  }, [selected]);

  function selectCard(key: string) {
    const id = `${prefix}-${encodeURIComponent(key)}`;
    return { id, selected: selected === key, toggle: () => setSelected(current => current === key ? undefined : key),
      ...(selected === key ? { focusTarget } : {}) };
  }

  return <section className="room-drawer-recovery">
    {room.recovery.map(group => <article key={group.runId ?? ''} className="room-drawer-run">
      <h4>{group.runId ? `${t('运行')} · ${group.runId}` : t('房间级消息')}</h4>
      <p>{t(modeLabel[group.mode])}{group.status && ` · ${t(runStatus[group.status])}`}</p>
      {(group.reviewReason ?? group.stopReason) && <p>{t('原因')} · {t(reasonLabels[group.reviewReason ?? group.stopReason ?? ''] ?? group.reviewReason ?? group.stopReason ?? '')}</p>}
      {group.lastEventSeq !== undefined && <p>{t('最后事件序号')} {group.lastEventSeq}</p>}
      <RecoveryBatch {...props} group={group} />
      {group.canContinue.length > 0 && <section>
        <h5>{t('可一键继续')}</h5>
        {group.canContinue.map(item => <RecoveryExecution key={executionKey(item.execution)} {...props} item={item} safe
          selector={selectCard(executionKey(item.execution))} messages={messages} jump={jump} />)}
      </section>}
      {group.needsReview.length > 0 && <section>
        <h5>{t('需逐条核验')}</h5>
        {group.needsReview.map(item => <RecoveryExecution key={executionKey(item.execution)} {...props} item={item} safe={false}
          selector={selectCard(executionKey(item.execution))} messages={messages} jump={jump} />)}
      </section>}
      {group.messages.length > 0 && <section>
        <h5>{t('关联消息')} · {group.messages.filter(message => message.status === 'suspended').length} {t('已挂起')}</h5>
        {group.messages.map(message => <RecoveryMessage key={message.messageId} {...props} message={message}
          runId={group.runId ?? activeRuns[0]?.runId} selector={selectCard(messageKey(message.messageId))}
          executions={executions} jump={jump} names={names} />)}
      </section>}
    </article>)}
    {room.recovery.length === 0 && <p>{t('暂无待恢复项目')}</p>}
  </section>;
}

function RecoveryBatch({ group, client, readOnly }: RecoveryProps & { group: RoomRecoveryRunView }) {
  const t = useRoomText();
  const { busy, error, perform } = useDrawerOperation();
  const [terminating, setTerminating] = useState(false);
  const { runId, status } = group;
  if (readOnly || !runId || (status && terminalRunStatuses.includes(status))) return null;
  return <div>
    {group.canContinue.length > 0 && <button type="button" disabled={busy}
      onClick={() => { void perform(() => client.action({ type: 'recover', runId, action: { type: 'continue' } })); }}>{t('一键继续')}</button>}
    {terminating ? <>
      <button type="button" disabled={busy} onClick={async () => {
        if (await perform(() => client.action({ type: 'terminateRun', runId }))) setTerminating(false);
      }}>{t('确认终止运行')}</button>
      <button type="button" disabled={busy} onClick={() => setTerminating(false)}>{t('取消')}</button>
    </> : <button type="button" disabled={busy} onClick={() => setTerminating(true)}>{t('终止运行')}</button>}
    {error && <p role="alert">{error}</p>}
  </div>;
}

type Selector = {
  id: string;
  selected: boolean;
  toggle: () => void;
  focusTarget?: Ref<HTMLButtonElement>;
};

function RecoveryExecution({ item, safe, selector, messages, jump, ...props }: RecoveryProps & {
  item: RoomRecoveryExecutionView; safe: boolean; selector: Selector;
  messages: ReadonlyMap<string, RoomRecoveryMessageView>; jump: (key: string) => void;
}) {
  const t = useRoomText();
  const unknown = item.reviewReason?.toLowerCase() === 'tool_outcome_unknown' || item.interrupts.some(row => row.outcome === 'unknown');
  const reason = item.reviewReason ? t(reasonLabels[item.reviewReason] ?? item.reviewReason) : undefined;
  const checkpoint = item.lastCheckpoint;
  return <article className="room-drawer-card">
    <h6><button type="button" ref={selector.focusTarget} onClick={selector.toggle} aria-expanded={selector.selected} aria-controls={selector.id}>
      {item.title} · {t(taskStatusLabel(item.status))}
    </button></h6>
    <p>{t(item.execution.subjectType === 'task' ? '任务' : '工序')} · {t('执行次数')} {item.execution.attempt}
      {reason && ` · ${reason}`}
      {unknown && reason !== 'TOOL_OUTCOME_UNKNOWN' && ' · TOOL_OUTCOME_UNKNOWN'}
    </p>
    <p>{t('产物')} {item.artifacts.length}
      {item.lastEventSeq !== undefined && ` · ${t('最后事件序号')} ${item.lastEventSeq}`}
      {checkpoint && ` · ${t('最后检查点')} ${new Date(checkpoint.createdAt).toLocaleString()}`}
    </p>
    <div id={selector.id} hidden={!selector.selected}>
      {selector.selected && <>
        {unknown && <p role="alert">{t('工具结果未知，请在轨迹或工作区核验副作用。')}</p>}
        {item.trajectory && <button type="button" onClick={() => props.openTrajectory(item.trajectory!)}>{t('查看原生轨迹')}</button>}
        <button type="button" onClick={() => props.openExecution(item.execution, true)}>{t('查看执行详情')}</button>
        {item.checkpoints.length > 0 && <section>
          <h6>{t('检查点')}</h6>
          <ul>{item.checkpoints.map(row => <li key={row.checkpointId}>
            {t(row.status === 'stopped' ? '已停止' : taskStatusLabel(row.status))} · {new Date(row.createdAt).toLocaleString()} · {t('事件')} {row.lastEventSeq}
            {row.summary && <p>{row.summary}</p>}
            {(row.error ?? row.stopReason) && <p>{t('原因')} · {row.error ?? row.stopReason}</p>}
          </li>)}</ul>
        </section>}
        {item.interrupts.length > 0 && <section>
          <h6>{t('工具中断证据')}</h6>
          <ul>{item.interrupts.map(row => <li key={row.interruptId}>
            <code>{row.toolCallId}</code> · {t('回合')} {row.turnSeq} · {row.outcome === 'unknown' ? 'TOOL_OUTCOME_UNKNOWN'
              : t(row.resolution === 'TOOL_NOT_STARTED' ? '工具未开始' : '结果已知')}
            {row.resolution && ` · ${row.resolution}`}
          </li>)}</ul>
        </section>}
        <ArtifactList artifacts={item.artifacts} />
        {item.messageIds.length > 0 && <div>
          <h6>{t('关联消息')}</h6>
          <ul>{item.messageIds.map(id => {
            const message = messages.get(id);
            return message && <li key={id}><button type="button" onClick={() => jump(messageKey(id))}>
              {t('查看消息')} · {message.kind} · {id}
            </button></li>;
          })}</ul>
        </div>}
        {!props.readOnly && <RecoveryActionForm item={item} safe={safe} unknown={unknown} {...props} />}
      </>}
    </div>
  </article>;
}

function RecoveryActionForm({ item, safe, unknown, client }: RecoveryProps & {
  item: RoomRecoveryExecutionView; safe: boolean; unknown: boolean;
}) {
  const t = useRoomText();
  const { busy, error, perform } = useDrawerOperation();
  const [action, setAction] = useState<'retry' | 'skip' | 'complete'>();
  const [verified, setVerified] = useState(false);
  const [artifactsConfirmed, setArtifactsConfirmed] = useState(false);
  const { runId, subjectId, attempt } = item.execution;
  const confirmStopped = item.reviewReason === 'timeout' || item.reviewReason === 'interrupted_turn_open';
  const needsVerification = unknown || (action === 'retry' && confirmStopped);
  const allow = (!needsVerification || verified) && (action !== 'complete' || artifactsConfirmed);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!action || !allow) return;
    const data = new FormData(event.currentTarget);
    const note = String(data.get('note') ?? '').trim();
    const paths = splitLines(String(data.get('artifacts') ?? ''));
    if (action === 'complete' && !note) return;
    const verification = verified ? { verified: true } : {};
    const command: RoomRecoveryCommand = action === 'retry' ? { type: action, subjectId, attempt, ...verification }
      : action === 'skip' ? { type: action, subjectId, ...verification }
      : { type: action, ...verification, input: { taskId: subjectId, attempt, completionNote: note, artifactsConfirmed,
        ...(paths.length ? { artifacts: paths.map(path => ({ path })) } : {}),
        ...(item.lastEventSeq !== undefined ? { lastEventSeq: item.lastEventSeq } : {}) } };
    if (await perform(() => client.action({ type: 'recover', runId, action: command }))) setAction(undefined);
  }

  return <div>
    {!action && <>
      {safe && !unknown && <button type="button" disabled={busy} onClick={() => {
        void perform(() => client.action({ type: 'recover', runId, action: { type: 'continue', subjectId } }));
      }}>{t('继续执行')}</button>}
      <button type="button" disabled={busy} onClick={() => { setVerified(false); setAction('retry'); }}>{t('重试')}</button>
      <button type="button" disabled={busy} onClick={() => { setVerified(false); setAction('skip'); }}>{t('跳过')}</button>
      {item.status === 'needs_review' && <button type="button" disabled={busy} onClick={() => {
        setVerified(false); setArtifactsConfirmed(false); setAction('complete');
      }}>{t('人工标记完成')}</button>}
    </>}
    {action && <form className="room-drawer-form" onSubmit={event => { void submit(event); }}>
      <fieldset disabled={busy}>
        <legend>{t(action === 'retry' ? '确认重试' : action === 'skip' ? '确认跳过' : '人工标记完成')}</legend>
        {needsVerification && <label><input type="checkbox" checked={verified} onChange={event => setVerified(event.target.checked)} />
          {t(unknown ? '已核验工具副作用' : '已确认原执行停止')}</label>}
        {action === 'complete' && <>
          <label><input type="checkbox" checked={artifactsConfirmed} onChange={event => setArtifactsConfirmed(event.target.checked)} /> {t('已确认产物有效')}</label>
          <label>{t('人工完成备注')} <textarea name="note" required /></label>
          <label>{t('产物路径（每行一项）')} <textarea name="artifacts" /></label>
        </>}
        <button type="submit" disabled={!allow}>{t('确认')}</button>
        <button type="button" onClick={() => setAction(undefined)}>{t('取消')}</button>
      </fieldset>
    </form>}
    {error && <p role="alert">{error}</p>}
  </div>;
}

function RecoveryMessage({ message, runId, selector, names, executions, jump, ...props }: RecoveryProps & {
  message: RoomRecoveryMessageView; runId: string | undefined; selector: Selector;
  names: ReadonlyMap<string, string>; executions: ReadonlySet<string>; jump: (key: string) => void;
}) {
  const t = useRoomText();
  const { busy, error, perform } = useDrawerOperation();
  const [discarding, setDiscarding] = useState(false);
  const { messageId } = message;
  const target = message.targetId ?? message.to;
  const action = (type: 'resume_message' | 'discard_message') => runId &&
    perform(() => props.client.action({ type: 'recover', runId, action: { type, messageId } }));

  return <article className="room-drawer-card">
    <h6><button type="button" ref={selector.focusTarget} onClick={selector.toggle} aria-expanded={selector.selected} aria-controls={selector.id}>
      {names.get(message.from) ?? message.from} → {names.get(target) ?? target} · {t(deliveryStatus[message.status])}
    </button></h6>
    <p>{message.kind} · {new Date(message.suspendedAt ?? message.createdAt).toLocaleString()}
      {message.suspendReason && ` · ${message.suspendReason}`}
    </p>
    <div id={selector.id} hidden={!selector.selected}>
      {selector.selected && <>
        <p>{t('消息编号')} · <code>{message.contentRef}</code></p>
        {message.taskVersion !== undefined && <p>{t('任务版本')} {message.taskVersion}</p>}
        {message.resumeCheckResult && <p>{t('核验结果')} · {message.resumeCheckResult}
          {message.resumeCheckedAt !== undefined && ` · ${new Date(message.resumeCheckedAt).toLocaleString()}`}
        </p>}
        {message.trajectory && <button type="button" onClick={() => props.openTrajectory(message.trajectory!)}>{t('查看原生轨迹')}</button>}
        {message.executions.length > 0 && <ul>{message.executions.map(ref => {
          const key = executionKey(ref);
          return <li key={key}><button type="button" onClick={() => executions.has(key) ? jump(key) : props.openExecution(ref, true)}>
            {t('查看关联执行')} · {executionTitle(props.room, ref)} · {t('执行次数')} {ref.attempt}
          </button></li>;
        })}</ul>}
        {!props.readOnly && runId && <>
          {message.canResume && <button type="button" disabled={busy || discarding} onClick={() => { void action('resume_message'); }}>{t('恢复消息')}</button>}
          {message.canDiscard && (discarding ? <>
            <button type="button" disabled={busy} onClick={async () => {
              if (await action('discard_message')) setDiscarding(false);
            }}>{t('确认丢弃消息')}</button>
            <button type="button" disabled={busy} onClick={() => setDiscarding(false)}>{t('取消')}</button>
          </> : <button type="button" disabled={busy} onClick={() => setDiscarding(true)}>{t('丢弃消息')}</button>)}
        </>}
        {error && <p role="alert">{error}</p>}
      </>}
    </div>
  </article>;
}
