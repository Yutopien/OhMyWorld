import { createHash, randomUUID } from 'node:crypto';
import type { RoomAction } from '../contracts';
import type { BudgetMonitor } from '../domain/BudgetMonitor';
import { promptVersion } from '../domain/prompt-history';
import { PLATFORM_TEXT } from '../runtime/prompt-sections';
import { generateRoomText } from '../runtime/roundtable-model';
import type { RoundtableModelRequest } from '../runtime/roundtable-model';
import type { ProviderUsageSample } from '../runtime/session-readers';
import type { RunLedger } from '../storage';
import type { AgentRecord, RoomRecord } from '../types';

export const experimentUsage = 'experiment/usage';
interface Options {
  ledger: Pick<RunLedger, 'get' | 'put'>;
  events(sessionId: string): Promise<readonly unknown[]>;
  stream(request: RoundtableModelRequest): AsyncIterable<unknown>;
  budget: Pick<BudgetMonitor, 'admitRoomRequest' | 'refreshRoom'>;
  modePrompt: Record<RoomRecord['mode'], string>;
  signal: AbortSignal;
}

function record(value: unknown) {
  return value && typeof value === 'object' ? value as Record<string, unknown> : undefined;
}

/** 只取同一已结束回合实际投递的文本。不拼接模型回答、工具结果或当前任务快照。 */
export function experimentSteps(member: AgentRecord, events: readonly unknown[]) {
  const steps: { id: string; label: string; text: string }[] = [];
  let current: { turn: string; inputs: string[] } | undefined;
  for (const raw of events) {
    const event = record(raw);
    const data = record(event?.data);
    if (event?.type === 'turn/start') {
      current = typeof data?.turn === 'number' || typeof data?.turn === 'string' ? { turn: String(data.turn), inputs: [] } : undefined;
    } else if (current && event?.type === 'user/message') {
      const source = record(data?.source);
      // DSH 也以 user/message 记录运行环境、技能清单等宿主注入，不能把它们当作用户输入。
      if (!source || !['user', 'multiagent-room', 'agent-message'].includes(String(source.kind))) continue;
      if ((source.roomId !== undefined && source.roomId !== member.roomId) || !Array.isArray(data?.content)) {
        current = undefined;
        continue;
      }
      const blocks = data.content.map(record);
      if (blocks.some(block => block?.type !== 'text' || typeof block.text !== 'string')) {
        current = undefined;
        continue;
      }
      current.inputs.push(blocks.map(block => block?.text).join('\n'));
    } else if (current && event?.type === 'turn/end') {
      const { turn, inputs } = current;
      current = undefined;
      const text = inputs.join('\n\n');
      if (String(data?.turn) !== turn || !text.trim() || text.length > 65536) continue;
      const id = createHash('sha256').update(JSON.stringify([member.roomId, member.agentId, member.sessionId, turn, inputs])).digest('hex');
      steps.push({ id, label: `回合 ${turn} · ${text.slice(0, 48).replace(/\s+/g, ' ')}`, text });
    }
  }
  return steps.reverse();
}

function conflict(): never {
  throw Object.assign(new Error('成员、版本或步骤已变化，请刷新后重试'), { code: 'room/conflict' });
}

export class PromptExperiment {
  private readonly running = new Set<string>();
  constructor(private readonly options: Options) {}

  private check(member: AgentRecord, version?: number) {
    const { ledger, signal } = this.options;
    signal.throwIfAborted();
    const room = ledger.get('rooms', member.roomId);
    const current = ledger.get('agents', member.agentId);
    if (room?.status !== 'active' || room.mode === 'debate' || current?.roomId !== member.roomId ||
        current.sessionId !== member.sessionId || current.status !== 'active' || !current.inRoster || current.lifecycle !== 'resident' ||
        current.provider !== member.provider || current.model !== member.model || current.maxTokens !== member.maxTokens ||
        current.reasoningEffort !== member.reasoningEffort ||
        (version !== undefined && promptVersion(current) !== version)) conflict();
    return room;
  }

  async steps(member: AgentRecord) {
    this.check(member);
    const events = await this.options.events(member.sessionId);
    this.check(member);
    return experimentSteps(member, events);
  }

  async run(member: AgentRecord, actorId: string, action: Extract<RoomAction, { type: 'experiment' }>) {
    const { agentId, roomId, provider, model } = member;
    const { expectedPromptVersion, stepId, prompts } = action;
    const { stream, ledger, modePrompt, budget, signal } = this.options;
    if (this.running.has(agentId)) throw Object.assign(new Error('此成员已有实验正在执行'), { code: 'room/busy' });
    this.running.add(agentId);
    try {
      const room = this.check(member, expectedPromptVersion);
      const step = (await this.steps(member)).find(item => item.id === stepId) ?? conflict();
      const experimentId = randomUUID();
      const { reasoningEffort } = member;
      const generate = (request: RoundtableModelRequest) => stream(reasoningEffort ? { ...request, reasoningEffort } : request);
      const results = [];
      for (const [index, prompt] of prompts.entries()) {
        await budget.admitRoomRequest(roomId);
        this.check(member, expectedPromptVersion);
        const system = [PLATFORM_TEXT, modePrompt[room.mode], prompt,
          '这是独立的纯文本实验。仅返回文本，不能调用工具、发送消息或读写文件。不得声称已执行这些操作。'].join('\n\n');
        let sample: ProviderUsageSample | undefined;
        const text = await generateRoomText(generate, member, system, step.text, signal, async usage => {
          sample = usage;
          await ledger.put('audit', { auditId: randomUUID(), action: experimentUsage, actorId, roomId,
            targetType: 'agent', targetId: agentId, createdAt: Date.now(),
            detail: { experimentId, index, stepId, expectedPromptVersion, provider, model, ...usage } }, 'missing');
          await budget.refreshRoom(roomId);
        }, '实验模型未正常返回文本');
        results.push({ text, ...(sample && { tokens: sample.inputTokens + sample.outputTokens }) });
      }
      return { provider, model, results };
    } finally {
      this.running.delete(agentId);
    }
  }
}
