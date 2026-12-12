import { z } from 'zod';
import type { ConsensusSnapshot } from '../topology';

const columns = ['已定案事项', '争议焦点', '各角色最新立场'] as const;
const consensusFields = z.object({
  settled: z.array(z.string()), disputes: z.array(z.string()), stances: z.record(z.string(), z.string()),
});

/** 三栏摘要调用：只接收上一版快照与本轮新增发言，不接触任何工具或 Skills。 */
export type ConsensusGenerator = (input: {
  readonly previous?: ConsensusSnapshot;
  readonly utterances: readonly string[];
}, roomId: string, signal: AbortSignal) => Promise<ConsensusSnapshot | string>;

export interface ConsensusNotice {
  readonly kind: 'roundtable/consensus-failed';
  readonly roomId: string;
  readonly recipients: readonly ['root'];
  readonly content: string;
}

export interface RoundtableConsensusOptions {
  generate: ConsensusGenerator;
  notify?: (notice: ConsensusNotice) => void | Promise<void>;
  onError?: (error: unknown) => void;
}

type RefreshResult = { ok: true; snapshot: ConsensusSnapshot } | { ok: false; snapshot?: ConsensusSnapshot; error: unknown };

interface RoomConsensusState {
  snapshot?: ConsensusSnapshot;
  pending: string[];
  flight?: { controller: AbortController; result: Promise<RefreshResult> };
}

/** 把当前三栏快照渲染成成员共用的 L3 前缀。 */
export function formatConsensusPrompt(consensus: ConsensusSnapshot | undefined): string {
  return consensus ? JSON.stringify({ roundtable: { consensus } }) : '';
}

/** 把轻量模型返回的纯文本三栏解析成结构化快照。 */
export function parseConsensusText(text: string, revision: number): ConsensusSnapshot {
  const settled: string[] = [];
  const disputes: string[] = [];
  const stances = new Map<string, string>();
  const seen = new Set<number>();
  let column = -1;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const heading = line.replace(/^#+\s*|[【】*：:]/g, '').trim();
    const section = columns.findIndex(name => name === heading);
    if (section !== -1) { column = section; seen.add(section); continue; }
    const item = line.replace(/^[-*•]\s*/, '').trim();
    if (!item) continue;
    if (column === 0) settled.push(item);
    else if (column === 1) disputes.push(item);
    else if (column === 2) {
      const matched = /^([^：:]+)[：:]\s*(.+)$/.exec(item);
      if (matched?.[1] && matched[2]) stances.set(matched[1].trim(), matched[2].trim());
    }
  }
  if (seen.size !== columns.length) throw new Error('摘要模型未返回完整三栏');
  return { revision, settled, disputes, stances: Object.fromEntries(stances) };
}

function normalize(value: ConsensusSnapshot | string, revision: number): ConsensusSnapshot {
  if (typeof value !== 'string') return { revision, ...consensusFields.parse(value) };
  const text = value.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, '$1');
  if (text.startsWith('{')) return { revision, ...consensusFields.parse(JSON.parse(text)) };
  return parseConsensusText(text, revision);
}

/**
 * 圆桌三栏共识快照：用上一版快照和本轮新发言生成新版。
 * 摘要失败时保留旧快照并提醒主持人，待办发言累积到下一轮重试。
 */
export class RoundtableConsensus {
  private readonly states = new Map<string, RoomConsensusState>();

  constructor(private readonly options: RoundtableConsensusOptions) {}

  /** 记录本轮新增发言，供下一次 refresh 使用。 */
  record(roomId: string, utterances: readonly string[]): void {
    const state = this.state(roomId);
    state.pending.push(...utterances.filter(text => text.trim().length > 0));
  }

  /** 读取当前快照；没有成功生成过时返回 undefined。 */
  snapshot(roomId: string): ConsensusSnapshot | undefined {
    return this.states.get(roomId)?.snapshot;
  }

  /** 输入有新的一轮时触发刷新。同房间的并发调用共享一次生成。 */
  refresh(roomId: string): Promise<RefreshResult> {
    const state = this.state(roomId);
    if (state.flight) return state.flight.result;
    if (state.pending.length === 0) {
      return Promise.resolve({ ok: true, snapshot: state.snapshot ?? { revision: 0, settled: [], disputes: [], stances: {} } });
    }
    const controller = new AbortController();
    const utterances = state.pending.splice(0);
    const result = Promise.resolve().then(() => this.generate(roomId, state, utterances, controller.signal)).finally(() => {
      delete state.flight;
    });
    state.flight = { controller, result };
    return result;
  }

  /** 停止正在生成的摘要并清掉未处理发言，保留最近成功的快照。 */
  stop(roomId: string): void {
    const state = this.states.get(roomId);
    if (!state) return;
    state.pending.length = 0;
    state.flight?.controller.abort();
  }

  private async generate(roomId: string, state: RoomConsensusState, utterances: string[], signal: AbortSignal): Promise<RefreshResult> {
    try {
      signal.throwIfAborted();
      const previous = state.snapshot;
      const generated = await this.options.generate({ ...(previous === undefined ? {} : { previous }), utterances }, roomId, signal);
      signal.throwIfAborted();
      const snapshot = normalize(generated, (previous?.revision ?? 0) + 1);
      state.snapshot = snapshot;
      return { ok: true, snapshot };
    } catch (error) {
      if (!signal.aborted) {
        state.pending = [...utterances, ...state.pending];
        this.options.onError?.(error);
        try {
          await this.options.notify?.({ kind: 'roundtable/consensus-failed', roomId, recipients: ['root'],
            content: '本轮共识快照生成失败，讨论继续，下一轮将重试。' });
        } catch (noticeError) {
          this.options.onError?.(noticeError);
        }
      }
      return { ok: false, ...(state.snapshot === undefined ? {} : { snapshot: state.snapshot }), error };
    }
  }

  private state(roomId: string): RoomConsensusState {
    let state = this.states.get(roomId);
    if (!state) {
      state = { pending: [] };
      this.states.set(roomId, state);
    }
    return state;
  }
}
