import { describe, expect, it } from 'vitest';
import { readRoomAdvancedSettings } from '../../ui/settings';

function form(overrides: Record<string, string> = {}): FormData {
  const data = new FormData();
  for (const [name, value] of Object.entries({
    maxDepth: '2', maxMembers: '', retryLimit: '3', reworkLimit: '2', timeoutMinutes: '30', ...overrides,
  })) data.set(name, value);
  return data;
}

describe('房间高级设置表单', () => {
  it('旧房间和建房表单采用现有默认值，默认提交不写任何字段', () => {
    expect(readRoomAdvancedSettings(form())).toEqual({});
  });

  it('接受上下界和大于 5 的正整数成员数、超时分钟数', () => {
    expect(readRoomAdvancedSettings(form({ maxDepth: '1', maxMembers: '25', retryLimit: '5', reworkLimit: '1',
      timeoutMinutes: '60',
    }))).toEqual({ maxDepth: 1, maxMembers: 25, retryLimit: 5, reworkLimit: 1, timeoutMinutes: 60 });
  });

  it('保留未改字段，清空人数上限时明确发出恢复不限的更新', () => {
    const current = { maxDepth: 2, maxMembers: 3, retryLimit: 3, reworkLimit: 2, timeoutMinutes: 50 };
    expect(readRoomAdvancedSettings(form({ maxMembers: '3', timeoutMinutes: '50' }), current)).toEqual({});
    expect(readRoomAdvancedSettings(form({ timeoutMinutes: '30' }), current)).toEqual({ maxMembers: null, timeoutMinutes: 30 });
  });

  it.each([['maxDepth', '6'], ['maxMembers', '0'], ['retryLimit', '1.5'], ['retryLimit', '0'],
    ['reworkLimit', '6'], ['timeoutMinutes', '-1'], ['timeoutMinutes', ''], ['timeoutMinutes', '9007199254740992'],
  ])('拒绝越界或非法的 %s 值 %s', (name, value) => {
    expect(readRoomAdvancedSettings(form({ [name]: value }))).toBeUndefined();
  });
});
