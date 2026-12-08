import type { ConsensusSnapshot } from '../topology';

/** 三栏摘要调用：只接收上一版快照与本轮新增发言，不接触任何工具或 Skills。 */
export type ConsensusGenerator = (input: {
  readonly previous?: ConsensusSnapshot;
  readonly utterances: readonly string[];
}) => Promise<ConsensusSnapshot | string>;

export interface ConsensusNotice {
  readonly kind: 'roundtable/consensus-failed';
  readonly roomId: string;
  readonly recipients: readonly ['root'];
  readonly content: string;
}

export interface RoundtableConsensusOptions {
  generate: ConsensusGenerator;
  notify?: (notice: ConsensusNotice) => void | Promise<void>;
  now?(): number;
}

interface RoomConsensusState {
  snapshot?: ConsensusSnapshot;
  pending: string[];
  revision: number;
}

/** 把轻量模型返回的纯文本三栏解析成结构化快照。 */
export function parseConsensusText(text: string, revision: number): ConsensusSnapshot {
  const settled: string[] = [];
  const disputes: string[] = [];
  const stances: Record<string, string> = {};
  let column: 'settled' | 'disputes' | 'stances' | undefined;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (/已定案事项/.test(line)) { column = 'settled'; continue; }
    if (/争议焦点/.test(line)) { column = 'disputes'; continue; }
    if (/各角色最新立场/.test(line)) { column = 'stances'; continue; }
    const item = line.replace(/^[-*•]\s*/, '').trim();
    if (!item) continue;
    if (column === 'settled') settled.push(item);
    else if (column === 'disputes') disputes.push(item);
    else if (column === 'stances') {
      const matched = /^([^：:]+)[：:]\s*(.+)$/.exec(item);
      if (matched?.[1] && matched[2]) stances[matched[1].trim()] = matched[2].trim();
    }
  }
  return { revision, settled, disputes, stances };
}

function normalize(value: ConsensusSnapshot | string, revision: number): ConsensusSnapshot {
  if (typeof value === 'string') return parseConsensusText(value, revision);
  return {
    revision,
    settled: [...value.settled],
    disputes: [...value.disputes],
    stances: { ...value.stances },
  };
}

/**
 * 圆桌三栏共识快照：按上一版加快本轮流发言生成新版。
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
    return this.state(roomId).snapshot;
  }

  /** 用上一版快照和累积的新增发言生成新版；失败时旧快照继续用于讨论。 */
  async refresh(roomId: string): Promise<{ ok: true; snapshot: ConsensusSnapshot } | { ok: false; snapshot?: ConsensusSnapshot; error: unknown }> {
    const state = this.state(roomId);
    if (state.pending.length === 0 && state.snapshot !== undefined) return { ok: true, snapshot: state.snapshot };
    if (state.pending.length === 0 && state.snapshot === undefined) {
      return { ok: true, snapshot: { revision: 0, settled: [], disputes: [], stances: {} } };
    }
    const revision = state.snapshot === undefined ? 1 : state.snapshot.revision + 1;
    try {
      const generated = await this.options.generate({
        ...(state.snapshot === undefined ? {} : { previous: state.snapshot }),
        utterances: [...state.pending],
      });
      const snapshot = normalize(generated, revision);
      state.snapshot = snapshot;
      state.revision = revision;
      state.pending = [];
      return { ok: true, snapshot };
    } catch (error) {
      await this.options.notify?.({
        kind: 'roundtable/consensus-failed', roomId, recipients: ['root'],
        content: '本轮共识快照生成失败，讨论继续，下一轮将重试',
      });
      return { ok: false, ...(state.snapshot === undefined ? {} : { snapshot: state.snapshot }), error };
    }
  }

  private state(roomId: string): RoomConsensusState {
    let state = this.states.get(roomId);
    if (!state) {
      state = { pending: [], revision: 0 };
      this.states.set(roomId, state);
    }
    return state;
  }
}
