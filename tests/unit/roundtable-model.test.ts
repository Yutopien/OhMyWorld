import { describe, expect, it, vi } from 'vitest';
import { RoundtableConsensus } from '../../src/application';
import { generateRoundtableSummary } from '../../src/runtime';
import type { RoundtableModelRequest } from '../../src/runtime';

const headings = '【已定案事项】\n- 方案 A\n【争议焦点】\n【各角色最新立场】\n- 测试：先核对性能';
const route = { provider: 'lightweight-provider', model: 'lightweight-model', maxTokens: 512 };
const usage = { inputTokens: 5, cacheReadTokens: 101, cacheWriteTokens: 17, outputTokens: 9 };

function modelStream(finish: string) {
  return vi.fn(async function* (_request: RoundtableModelRequest) {
    yield { type: 'usage', usage: { ...usage, outputTokens: 1 } };
    yield { type: 'block-end', block: { type: 'reasoning', text: '私有推理' } };
    yield { type: 'block-end', block: { type: 'text', text: headings } };
    yield { type: 'usage', usage };
    yield { type: 'finish', reason: { kind: finish } };
  });
}

describe('v0.2.1 圆桌单次摘要模型', () => {
  it('使用指定模型和上一版快照发起纯文本请求，只结算最后一个供应商用量快照', async () => {
    const stream = modelStream('stop');
    const settle = vi.fn(async () => {});
    const previous = { revision: 1, settled: ['沿用'], disputes: [], stances: {} };
    const input = { previous, utterances: ['测试：先核对性能'] };
    await expect(generateRoundtableSummary(stream, route, input, new AbortController().signal, settle)).resolves.toBe(headings);
    expect(stream).toHaveBeenCalledOnce();
    const request = stream.mock.calls[0]?.[0];
    expect(request).toEqual({ ...route, system: expect.stringContaining('争议焦点'), signal: expect.any(AbortSignal),
      messages: [{ role: 'user', content: [{ type: 'text', text: JSON.stringify(input) }] }],
    });
    expect(settle).toHaveBeenCalledExactlyOnceWith(usage);
  });

  it.each(['error', 'aborted', 'max-tokens', 'tool-calls'])('收轮为 %s 时拒绝快照并保留已发生用量', async finish => {
    const stream = modelStream(finish);
    const settle = vi.fn(async () => {});
    await expect(generateRoundtableSummary(stream, route, { utterances: ['样本'] }, new AbortController().signal, settle)).rejects.toThrow();
    expect(settle).toHaveBeenCalledExactlyOnceWith(usage);
  });

  it('解析 JSON 和旧三栏格式，坏数据不覆盖已有快照', async () => {
    const generate = vi.fn(async () => headings);
    const notify = vi.fn();
    const consensus = new RoundtableConsensus({ generate, notify });
    consensus.record('room', ['第一轮']);
    await expect(consensus.refresh('room')).resolves.toMatchObject({ ok: true, snapshot: {
      revision: 1, settled: ['方案 A'], disputes: [], stances: { 测试: '先核对性能' },
    } });
    consensus.record('room', ['第二轮']);
    generate.mockResolvedValueOnce('{"settled": ["缺列"]}');
    await expect(consensus.refresh('room')).resolves.toMatchObject({ ok: false, snapshot: { revision: 1 } });
    expect(notify).toHaveBeenCalledOnce();
    generate.mockResolvedValueOnce('```json\n{"settled":[],"disputes":[],"stances":{}}\n```');
    consensus.record('room', ['第三轮']);
    await expect(consensus.refresh('room')).resolves.toMatchObject({ ok: true, snapshot: { revision: 2, settled: [], disputes: [], stances: {} } });
  });
});
