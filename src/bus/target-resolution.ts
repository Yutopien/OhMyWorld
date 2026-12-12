import type { DeliveryAgent, NativeAgent } from '../runtime';
import { transitionCheckpoint, transitionRun, transitionTask } from '../state-machines';
import type { LedgerReader, LedgerTransaction } from '../storage';
import { isDeliveryEligible } from '../types';
import type { AgentRecord, MailboxRecord } from '../types';

export type DeliveryReviewReason = 'session_missing' | 'resume_failed' | 'delivery_unconfirmed';

/** 在查找原生实例之前核对房间、常驻名单或临时任务绑定。 */
export function eligibleTarget(reader: LedgerReader, roomId: string, targetId: string): AgentRecord | undefined {
  const member = reader.get('agents', targetId);
  if (member?.roomId !== roomId) return undefined;
  const task = member.lifecycle === 'temporary' && member.currentTaskId !== undefined
    ? reader.get('tasks', member.currentTaskId) : undefined;
  return isDeliveryEligible(member, task) ? member : undefined;
}

export async function resolveDeliveryTarget(
  reader: LedgerReader, message: MailboxRecord, runtime: { forDelivery(member: AgentRecord): Promise<DeliveryAgent<NativeAgent>> },
): Promise<DeliveryAgent<NativeAgent>> {
  const target = eligibleTarget(reader, message.roomId, message.targetId ?? message.to);
  if (!target) return { kind: 'unknown-target', code: 'room/unknown-target', reason: 'ineligible' };
  if (target.status === 'creating') return { kind: 'creating' };
  if (target.status === 'orphaned') return { kind: 'unknown-target', code: 'room/unknown-target', reason: 'session_missing' };
  return runtime.forDelivery(target);
}

/** 失联和送达不明只冻结相关的在途执行，已完成记录仍保留原结果。 */
export function recordDeliveryReview(
  tx: LedgerTransaction, message: MailboxRecord, reason: DeliveryReviewReason, now: number,
): void {
  const run = message.runId ? tx.get('runs', message.runId) : undefined;
  if (!run || run.roomId !== message.roomId) return;
  const status = transitionRun(run.status, { type: 'require_review' });
  if (status) {
    tx.put('runs', { ...run, status, reviewReason: reason, updatedAt: now });
    const pipelineRun = tx.get('pipeline_runs', run.runId);
    if (pipelineRun) tx.put('pipeline_runs', { ...pipelineRun, status, updatedAt: now });
  }
  if (!message.taskId) return;
  const task = tx.get('tasks', message.taskId);
  const step = tx.get('pipeline_steps', message.taskId);
  const subject = run.mode === 'pipeline' ? step : task;
  if (!subject || subject.runId !== run.runId) return;
  const expectedAttempt = message.payload?.executionAttempt;
  if ((expectedAttempt !== undefined && subject.attempt !== expectedAttempt) ||
      (task && subject === task && message.taskVersion !== undefined && task.taskVersion !== message.taskVersion)) return;
  // 这个事件只检查状态，不消费运行回合或问题字段。
  const state = subject.status === 'running' ? { status: subject.status, claimedTurn: subject.claimedTurn ?? '' }
    : subject.status === 'awaiting_reply' ? {
      status: subject.status, pendingQuestionIds: subject.pendingQuestionIds ?? [], waitingSince: subject.waitingSince ?? now,
    } : { status: subject.status };
  const transition = transitionTask(state, { type: 'review_required' });
  if (!transition) return;
  if (step && subject === step) tx.put('pipeline_steps', { ...step, status: transition.state.status, reviewReason: reason });
  if (task && subject === task) tx.put('tasks', { ...task, status: transition.state.status, reviewReason: reason, updatedAt: now });
  const subjectType = subject === step ? 'pipeline_step' : 'task';
  for (const checkpoint of tx.list('checkpoints')) {
    if (checkpoint.runId !== run.runId || checkpoint.subjectId !== message.taskId ||
        checkpoint.subjectType !== subjectType || checkpoint.attempt !== subject.attempt) continue;
    const next = transitionCheckpoint(checkpoint.status, 'needs_review');
    if (next) tx.put('checkpoints', { ...checkpoint, status: next });
  }
}
