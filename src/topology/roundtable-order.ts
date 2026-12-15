import { TopologyError } from './TopologyEngine';

/** 仅传递本轮候选、按答复者 agentId 索引的模型原文和经典顺序。 */
export interface RoundtableOrderInput {
  readonly candidates: readonly string[];
  readonly responses: Readonly<Record<string, string>>;
  readonly fallback: readonly string[];
}

/** 可信 Host 代码提供的同步纯函数，只能通过返回 agentId 指定优先顺序。 */
export type TopologyProvider = (input: RoundtableOrderInput) => readonly string[];

/** 稳定排序保留经典策略的平票顺序。无效分数排在有效的 0 分之后。 */
function rank(fallback: readonly string[], scores: Map<string, number>): string[] {
  return [...fallback].sort((a, b) => (scores.get(b) ?? -1) - (scores.get(a) ?? -1));
}

/** 黑板缺口贡献度与竞价使用相同的十进制评分协议。 */
const byScore: TopologyProvider = ({ fallback, responses }) => {
  const scores = new Map<string, number>();
  for (const id of fallback) {
    const raw = responses[id]?.trim();
    if (!raw || !/^\d+(?:\.\d+)?$/.test(raw)) continue;
    const score = Number(raw);
    if (score <= 100) scores.set(id, score);
  }
  return rank(fallback, scores);
};

const jury: TopologyProvider = ({ candidates, fallback, responses }) => {
  const votes = new Map(candidates.map(id => [id, 0]));
  for (const voter of candidates) {
    const target = responses[voter]?.trim();
    if (target && votes.has(target)) votes.set(target, votes.get(target)! + 1);
  }
  return rank(fallback, votes);
};

// 接力只接收上一位成员的一条答复，答复者自身可能已不在本轮候选中。
const swarm: TopologyProvider = ({ responses }) => {
  const replies = Object.values(responses);
  return replies.length === 1 ? [replies[0]!.trim()] : [];
};

const providers = new Map<string, TopologyProvider>([
  ['classic', input => input.fallback],
  ['bidding', byScore],
  ['blackboard', byScore],
  ['swarm', swarm],
  // 经典顺序的末位固定承担融合，前面的提案者保持原顺序。
  ['moa', input => input.fallback],
  ['jury', jury],
]);

export function hasTopology(id: string): boolean {
  return providers.has(id);
}

/** 禁止替换内置或已注册策略。注销只作用于本次注册，可重复调用。 */
export function registerTopology(id: string, provider: TopologyProvider): () => void {
  if (typeof id !== 'string' || !/^[a-z][a-z0-9_-]{0,63}$/.test(id) || typeof provider !== 'function') {
    throw new TopologyError('topology/invalid-config', '圆桌策略编号或排序函数无效');
  }
  if (hasTopology(id)) throw new TopologyError('topology/invalid-config', `圆桌策略已注册：${id}`);
  providers.set(id, provider);
  let active = true;
  return () => {
    if (active) providers.delete(id);
    active = false;
  };
}

/** 候选集合是权限边界。忽略越界和重复项，依次用经典顺序和候选原序补齐。 */
function completeOrder(candidates: readonly string[], preferred: readonly string[]): string[] {
  const remaining = new Set(candidates);
  const order: string[] = [];
  for (const id of preferred) {
    if (remaining.delete(id)) order.push(id);
  }
  return order.concat([...remaining]);
}

export function selectRoundtableOrder(id: string, input: RoundtableOrderInput): string[] {
  const candidates = [...new Set(input.candidates)];
  const fallback = completeOrder(candidates, input.fallback);
  const provider = providers.get(id);
  if (!provider || !candidates.length) return fallback;
  try {
    // 逐字段复制并冻结，避免把调用方的额外字段或可变引用交给扩展。
    const order = provider(Object.freeze({
      candidates: Object.freeze(candidates),
      responses: Object.freeze(Object.assign(Object.create(null), input.responses)),
      fallback: Object.freeze(fallback),
    }));
    if (Array.isArray(order)) return completeOrder(fallback, order);
  } catch {
    // 扩展异常或返回值不可读时仍允许经典调度继续。
  }
  return [...fallback];
}
