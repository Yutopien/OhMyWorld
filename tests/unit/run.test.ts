import { describe, expect, it } from 'vitest';
import { RUN_STATUSES, transitionRun } from '../../src/state-machines';

it('固定运行与流水线运行共用的八态', () => {
  expect(RUN_STATUSES).toEqual(['pending', 'running', 'waiting_approval', 'needs_review', 'completed', 'failed', 'cancelled', 'archived']);
});

describe.each(['普通运行', '流水线运行'])('%s', () => {
  it('有分支可工作时保持运行，整场只能等审批时才停等', () => {
    expect(transitionRun('pending', { type: 'branch_progress', hasRunnableWork: true, waitingOnlyForApprovals: false }))
      .toBe('running');
    expect(transitionRun('running', { type: 'branch_progress', hasRunnableWork: true, waitingOnlyForApprovals: true }))
      .toBe('running');
    const onlyApproval = { type: 'branch_progress', hasRunnableWork: false, waitingOnlyForApprovals: true } as const;
    expect(transitionRun('pending', onlyApproval)).toBe('waiting_approval');
    expect(transitionRun('running', onlyApproval)).toBe('waiting_approval');
    expect(transitionRun('waiting_approval', { ...onlyApproval, hasRunnableWork: true })).toBe('running');
  });

  it('等待回复仍由任务体现，审批处理后可退出审批等待', () => {
    const waitingOnOtherFacts = { type: 'branch_progress', hasRunnableWork: false, waitingOnlyForApprovals: false } as const;
    expect(transitionRun('pending', waitingOnOtherFacts)).toBe('pending');
    expect(transitionRun('running', waitingOnOtherFacts)).toBe('running');
    expect(transitionRun('waiting_approval', waitingOnOtherFacts)).toBe('running');
  });

  it('待核验时普通进度信号不会擅自继续，显式继续按分支情况决定', () => {
    expect(transitionRun('running', { type: 'require_review' })).toBe('needs_review');
    expect(transitionRun('needs_review', { type: 'branch_progress', hasRunnableWork: true, waitingOnlyForApprovals: false }))
      .toBeUndefined();
    expect(transitionRun('needs_review', { type: 'continue', hasRunnableWork: false, waitingOnlyForApprovals: true }))
      .toBe('waiting_approval');
    expect(transitionRun('needs_review', { type: 'continue', hasRunnableWork: true, waitingOnlyForApprovals: false }))
      .toBe('running');
  });

  it('正常结项、失败和终止有独立入口，终态拒绝进度回退', () => {
    expect(transitionRun('running', { type: 'finish', result: 'completed' })).toBe('completed');
    expect(transitionRun('running', { type: 'finish', result: 'failed' })).toBe('failed');
    expect(transitionRun('waiting_approval', { type: 'finish', result: 'completed' })).toBeUndefined();
    expect(transitionRun('waiting_approval', { type: 'terminate' })).toBe('cancelled');
    expect(transitionRun('completed', { type: 'terminate' })).toBeUndefined();
    expect(transitionRun('cancelled', { type: 'branch_progress', hasRunnableWork: true, waitingOnlyForApprovals: false }))
      .toBeUndefined();
  });

  it('恢复归档时仍活动的运行需核验，已完成的保持已完成', () => {
    expect(transitionRun('running', { type: 'archive' })).toBe('archived');
    expect(transitionRun('archived', { type: 'restore_archive', previousStatus: 'running' })).toBe('needs_review');
    expect(transitionRun('archived', { type: 'restore_archive', previousStatus: 'completed' })).toBe('completed');
    expect(transitionRun('running', { type: 'restore_archive', previousStatus: 'completed' })).toBeUndefined();
  });
});
