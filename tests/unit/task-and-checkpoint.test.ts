import { describe, expect, it } from 'vitest';
import {
  CHECKPOINT_STATUSES, TASK_STATUSES, canUpdateTask, initialTaskState, transitionCheckpoint, transitionTask,
} from '../../src/state-machines';
import type { TaskEvent, TaskState } from '../../src/state-machines';

const hour = 60 * 60 * 1000;
const running = { status: 'running', claimedTurn: '执行轮' } satisfies TaskState;
const turnEnded = {
  type: 'turn_ended', turnId: '执行轮', outcome: 'completed', hasNodeResult: false, questions: [], now: hour,
} satisfies TaskEvent;
const awaiting = {
  status: 'awaiting_reply', pendingQuestionIds: ['问题一', '问题二'], waitingSince: hour,
} satisfies TaskState;

it('固定任务与工序的十二态和检查点的七态', () => {
  expect(TASK_STATUSES).toEqual([
    'pending', 'assigned', 'running', 'awaiting_reply', 'blocked', 'needs_review',
    'completed', 'failed', 'cancelled', 'invalidated', 'ready', 'skipped',
  ]);
  expect(CHECKPOINT_STATUSES).toEqual(['running', 'awaiting_reply', 'completed', 'stopped', 'failed', 'needs_review', 'skipped']);
});

// 两种执行对象沿相同入口处理相同的事件与检查点证据。
describe.each(['普通任务', '流水线工序'])('%s', () => {
  it('未指派先等待，排队与送达均不开工，领取才建立检查点', () => {
    const pending = initialTaskState(false);
    const assigned = initialTaskState(true);
    expect(pending).toEqual({ status: 'pending' });
    expect(assigned).toEqual({ status: 'assigned' });
    expect(transitionTask(pending, { type: 'assign' })).toEqual({ state: assigned });
    expect(transitionTask(pending, { type: 'claim', turnId: '执行轮' })).toBeUndefined();
    expect(transitionTask(assigned, { type: 'assignment_receipt', status: 'queued' })).toBeUndefined();
    expect(transitionTask(assigned, { type: 'assignment_receipt', status: 'delivered' })).toBeUndefined();
    const started = transitionTask(assigned, { type: 'claim', turnId: '执行轮' });
    expect(started).toEqual({ state: running, checkpoint: 'running' });
    expect(transitionCheckpoint(undefined, 'running')).toBe(started?.checkpoint);
    expect(transitionTask(running, { type: 'claim', turnId: '迟到的轮' })).toBeUndefined();
  });

  it.each(['completed', 'failed', 'blocked'] as const)('只接受运行中的同轮结果 %s', result => {
    expect(transitionTask(running, { type: 'node_result', turnId: '旧轮', result })).toBeUndefined();
    expect(transitionTask(initialTaskState(true), { type: 'node_result', turnId: '执行轮', result })).toBeUndefined();
    const checkpoint = result === 'blocked' ? 'stopped' : result;
    expect(transitionTask(running, { type: 'node_result', turnId: '执行轮', result }))
      .toEqual({ state: { status: result }, checkpoint });
    expect(transitionCheckpoint('running', checkpoint)).toBe(checkpoint);
  });

  it('同轮正常结束且没有结果时，只登记已送达或已领取的提问', () => {
    const questions = [
      { id: '仍在排队', status: 'queued' },
      { id: '正在投递', status: 'delivering' },
      { id: '问题一', status: 'delivered' },
      { id: '问题一', status: 'claimed' },
      { id: '问题二', status: 'claimed' },
      { id: '已回答', status: 'completed' },
    ] as const;
    const event = { ...turnEnded, questions };
    expect(transitionTask(running, { ...event, turnId: '旧轮' })).toBeUndefined();
    expect(transitionTask(running, { ...event, hasNodeResult: true })).toBeUndefined();
    for (const outcome of ['aborted', 'error', 'max-tokens', 'interrupted'] as const) {
      expect(transitionTask(running, { ...event, outcome })).toBeUndefined();
    }
    expect(transitionTask(running, turnEnded)).toBeUndefined();
    expect(transitionTask(running, { ...event, questions: questions.slice(0, 2) })).toBeUndefined();
    expect(transitionTask(running, event)).toEqual({ state: awaiting, checkpoint: 'awaiting_reply' });
    expect(transitionCheckpoint('running', 'awaiting_reply')).toBe('awaiting_reply');
  });

  it('回复到齐后恢复开工，陌生和重复回复不会解除等待', () => {
    expect(transitionTask(awaiting, { type: 'reply_claimed', questionId: '别的问题', turnId: '下一轮' })).toBeUndefined();
    const firstReply = { type: 'reply_claimed', questionId: '问题一', turnId: '回复轮一' } satisfies TaskEvent;
    const partiallyAnswered = { ...awaiting, pendingQuestionIds: ['问题二'] };
    expect(transitionTask(awaiting, firstReply)).toEqual({ state: partiallyAnswered });
    expect(transitionTask(partiallyAnswered, firstReply)).toBeUndefined();
    expect(transitionTask(partiallyAnswered, { type: 'reply_claimed', questionId: '问题二', turnId: '回复轮二' }))
      .toEqual({ state: { status: 'running', claimedTurn: '回复轮二' }, checkpoint: 'running' });
    expect(transitionCheckpoint('awaiting_reply', 'running')).toBe('running');
    expect(awaiting.pendingQuestionIds).toEqual(['问题一', '问题二']);
  });

  it('等待满二十四小时只提醒，保留问题和原等待时间', () => {
    expect(transitionTask(awaiting, { type: 'check_reply_wait', now: 25 * hour - 1 })).toBeUndefined();
    expect(transitionTask(awaiting, { type: 'check_reply_wait', now: 25 * hour })).toEqual({ state: awaiting, remind: true });
    expect(transitionTask(awaiting, { type: 'check_reply_wait', now: 72 * hour })).toEqual({ state: awaiting, remind: true });
    expect(transitionTask(running, { type: 'check_reply_wait', now: 72 * hour })).toBeUndefined();
  });

  it('人工完成限用户核验中的执行对象，且确认产物并写备注', () => {
    const review = { status: 'needs_review' } satisfies TaskState;
    const manual = { type: 'manual_complete', actor: 'user', note: '已确认产物', artifactsConfirmed: true } satisfies TaskEvent;
    expect(transitionTask(running, { type: 'review_required' })).toEqual({ state: review, checkpoint: 'needs_review' });
    expect(transitionTask(running, manual)).toBeUndefined();
    expect(transitionTask(awaiting, manual)).toBeUndefined();
    expect(transitionTask(review, { ...manual, actor: 'model' })).toBeUndefined();
    expect(transitionTask(review, { ...manual, note: '  ' })).toBeUndefined();
    expect(transitionTask(review, { ...manual, artifactsConfirmed: false })).toBeUndefined();
    expect(transitionTask(review, manual)).toEqual({ state: { status: 'completed' }, checkpoint: 'completed' });
    expect(transitionCheckpoint('needs_review', 'completed')).toBe('completed');
  });

  it('依赖和审批全部满足后才就绪，返工走新的执行次数', () => {
    const blocked = { status: 'blocked' } satisfies TaskState;
    const readiness = { type: 'readiness_checked', dependenciesSatisfied: true, approvalsSatisfied: true } satisfies TaskEvent;
    expect(transitionTask(blocked, { ...readiness, dependenciesSatisfied: false })).toEqual({ state: blocked });
    expect(transitionTask(blocked, { ...readiness, approvalsSatisfied: false })).toEqual({ state: blocked });
    expect(transitionTask(blocked, readiness)).toEqual({ state: { status: 'ready' } });
    const attempt = { type: 'start_new_attempt', previousAttempt: 1, attempt: 2 } satisfies TaskEvent;
    expect(transitionTask({ status: 'failed' }, { ...attempt, attempt: 1 })).toBeUndefined();
    expect(transitionTask({ status: 'failed' }, { ...attempt, attempt: 3 })).toBeUndefined();
    expect(transitionTask({ status: 'failed' }, attempt)).toEqual({ state: { status: 'ready' } });
    expect(transitionTask(running, attempt)).toBeUndefined();
  });

  it('只把已完成结果标为失效，输入匹配才能复用，终止保留失效状态', () => {
    const completed = { status: 'completed' } satisfies TaskState;
    const invalidated = { status: 'invalidated' } satisfies TaskState;
    expect(transitionTask(running, { type: 'invalidate' })).toBeUndefined();
    expect(transitionTask(completed, { type: 'invalidate' })).toEqual({ state: invalidated });
    expect(transitionTask(invalidated, { type: 'restore_result', inputsMatch: false })).toBeUndefined();
    expect(transitionTask(invalidated, { type: 'restore_result', inputsMatch: true })).toEqual({ state: completed });
    const readiness = { type: 'readiness_checked', dependenciesSatisfied: true, approvalsSatisfied: false } as const;
    expect(transitionTask(invalidated, readiness)).toBeUndefined();
    expect(transitionTask(invalidated, { ...readiness, approvalsSatisfied: true })).toEqual({ state: { status: 'ready' } });
    expect(transitionTask(invalidated, { type: 'terminate', actor: 'user' })).toBeUndefined();
  });

  it('用户可跳过等待回复的节点，终止时记录停止检查点', () => {
    expect(transitionTask(awaiting, { type: 'skip', actor: 'model' })).toBeUndefined();
    expect(transitionTask(awaiting, { type: 'skip', actor: 'user' }))
      .toEqual({ state: { status: 'skipped' }, checkpoint: 'skipped' });
    expect(transitionTask(awaiting, { type: 'terminate', actor: 'user' }))
      .toEqual({ state: { status: 'cancelled' }, checkpoint: 'stopped' });
    expect(transitionCheckpoint('awaiting_reply', 'skipped')).toBe('skipped');
    expect(transitionCheckpoint('awaiting_reply', 'stopped')).toBe('stopped');
  });
});

it.each(TASK_STATUSES)('对 %s 应用任务合同修改和取消边界', status => {
  expect(canUpdateTask(status, false)).toBe(status === 'pending' || status === 'assigned');
  expect(canUpdateTask(status, true)).toBe(status === 'pending');
  const state = status === 'running' ? running : status === 'awaiting_reply' ? awaiting : { status };
  if (status === 'running') {
    expect(transitionTask(state, { type: 'cancel' })).toEqual({ state: { status: 'cancelled' }, checkpoint: 'stopped' });
  } else if (status === 'pending' || status === 'assigned') {
    expect(transitionTask(state, { type: 'cancel' })).toEqual({ state: { status: 'cancelled' } });
  } else {
    expect(transitionTask(state, { type: 'cancel' })).toBeUndefined();
  }
});

it('检查点保留已完成和已跳过的执行历史', () => {
  for (const state of ['completed', 'skipped'] as const) {
    for (const next of CHECKPOINT_STATUSES) expect(transitionCheckpoint(state, next)).toBeUndefined();
  }
  expect(transitionCheckpoint(undefined, 'awaiting_reply')).toBeUndefined();
  expect(transitionCheckpoint('failed', 'running')).toBeUndefined();
  expect(transitionCheckpoint('failed', 'needs_review')).toBe('needs_review');
  expect(transitionCheckpoint('stopped', 'running')).toBe('running');
});
