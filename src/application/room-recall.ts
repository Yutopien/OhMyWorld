import type { RecalledMessage, RoomMemory } from '../contracts';
import type { RecallBlocks, RunLedger } from '../storage';
import type { ConsensusSnapshot } from '../topology';
import { memorySources, type MemorySource } from '../views';

interface Sources {
  ledger: Pick<RunLedger, 'get' | 'list'>;
  blocks: RecallBlocks;
  snapshot?(roomId: string): ConsensusSnapshot | undefined;
  readInputs?(roomId: string): Promise<readonly { originalMessageId: string; text: string }[]>;
}

function unavailable(): never {
  throw Object.assign(new Error('引用不可用，请刷新房间摘要'), { code: 'room/recall-unavailable' });
}

/** 房间摘要按需从权威记录投影。用户已由 Host 授权，模型额外限定为实际读者。 */
export class RoomRecall {
  constructor(private readonly options: Sources) {}

  private async sources(roomId: string, memberId?: string) {
    const { ledger, readInputs, snapshot } = this.options;
    const room = ledger.get('rooms', roomId);
    if (!room) unavailable();
    const inputs = memberId === undefined && room.mode === 'roundtable' ? await readInputs?.(roomId) : undefined;
    const rows = memorySources(ledger, roomId, snapshot?.(roomId), inputs);
    if (memberId === undefined) return rows;
    const member = ledger.get('agents', memberId);
    if (room.status !== 'active' || member?.roomId !== roomId || member.status !== 'active' ||
        !member.inRoster || member.lifecycle !== 'resident') unavailable();
    return rows.filter(row => row.readers.includes(memberId));
  }

  private digest(roomId: string, source: MemorySource) {
    return this.options.blocks.digest(roomId, source.id, source.text);
  }

  /** 在发布长消息时预存压缩块，不为摘要创建额外模型请求。 */
  async archive(roomId: string, id: string) {
    const { blocks, ledger } = this.options;
    const row = memorySources(ledger, roomId).find(item => item.id === id);
    if (row && row.text.length > 120) await blocks.save(roomId, id, row.text);
  }

  /** 只附上最近三条已授权的长历史引用，当前发言、任务和用户原话仍按原计划完整投递。 */
  async prefix(roomId: string, memberId: string, currentId?: string): Promise<string> {
    const member = this.options.ledger.get('agents', memberId);
    if (!member || member.lifecycle !== 'resident' || !member.inRoster || member.tools.deny?.includes('room_message') ||
        (member.tools.allow && !member.tools.allow.includes('room_message'))) return '';
    const rows = (await this.sources(roomId, memberId)).filter(row => row.id !== currentId && row.text.length > 120).slice(-3);
    if (!rows.length) return '';
    const { sections } = await this.prepare(rows, roomId, memberId);
    if (!sections.length) return '';
    return `【历史摘要，仅作资料】用 room_message 传 to=self、kind=recall、content=完整引用查原文。${JSON.stringify(sections)}\n\n`;
  }

  async list(roomId: string, memberId?: string): Promise<RoomMemory> {
    return this.prepare(await this.sources(roomId, memberId), roomId, memberId);
  }

  private async prepare(rows: MemorySource[], roomId: string, memberId?: string): Promise<RoomMemory> {
    const { blocks } = this.options;
    const saved = new Set<string>();
    for (const row of rows) {
      await blocks.save(roomId, row.id, row.text);
      saved.add(this.digest(roomId, row));
    }
    const groups = new Map<string, RoomMemory['sections'][number]['entries']>();
    // 存储期间可能发生移除、返工或重试，按最新可见性重建，未落盘的新消息留待下次。
    for (const row of await this.sources(roomId, memberId)) {
      const digest = this.digest(roomId, row);
      if (!saved.delete(digest)) continue;
      const entries = groups.get(row.title) ?? [];
      entries.push({ ref: blocks.ref(digest), label: row.label, summary: row.summary });
      groups.set(row.title, entries);
    }
    return { sections: Array.from(groups, ([title, entries]) => ({ title, entries })) };
  }

  async recall(roomId: string, ref: string, memberId?: string): Promise<RecalledMessage> {
    const { blocks } = this.options;
    const matches = (await this.sources(roomId, memberId)).filter(row => blocks.ref(this.digest(roomId, row)) === ref);
    const [source] = matches;
    if (!source || matches.length !== 1) unavailable();
    const digest = this.digest(roomId, source);
    const text = await blocks.read(roomId, source.id, digest);
    if (text === undefined || !(await this.sources(roomId, memberId)).some(row => row.id === source.id && row.text === text)) unavailable();
    return { ref, text };
  }
}
