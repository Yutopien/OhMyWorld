import { expect, it } from 'vitest';
import { APPROVAL_STATUSES, transitionApproval } from '../../src/state-machines';
import type { ApprovalEvent } from '../../src/state-machines';

const approve = { type: 'approve', actor: 'user' } satisfies ApprovalEvent;
const reject = { type: 'reject', actor: 'user', comment: '请补齐校验结果' } satisfies ApprovalEvent;

it('固定计划和节点共用的五种审批状态', () => {
  expect(APPROVAL_STATUSES).toEqual(['pending', 'approved', 'rejected', 'cancelled', 'superseded']);
});

it('用户可批准或填写意见驳回，模型和系统不能代替用户决定', () => {
  expect(transitionApproval('pending', approve)).toBe('approved');
  expect(transitionApproval('pending', reject)).toBe('rejected');
  expect(transitionApproval('pending', { ...reject, comment: ' \n ' })).toBeUndefined();
  for (const actor of ['model', 'system']) {
    expect(transitionApproval('pending', { ...approve, actor })).toBeUndefined();
    expect(transitionApproval('pending', { ...reject, actor })).toBeUndefined();
  }
});

it('只可取消或替换未决项', () => {
  expect(transitionApproval('pending', { type: 'cancel' })).toBe('cancelled');
  expect(transitionApproval('pending', { type: 'supersede' })).toBe('superseded');
});

it.each(['approved', 'rejected', 'cancelled', 'superseded'] as const)('审批进入 %s 后保留原决策', status => {
  const events = [approve, reject, { type: 'cancel' }, { type: 'supersede' }] satisfies ApprovalEvent[];
  for (const event of events) expect(transitionApproval(status, event)).toBeUndefined();
});
