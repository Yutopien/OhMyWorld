import { debatePaths, matchesDebateArgument } from '../domain/debate-argument';
import type { RunLedger } from '../storage';
import type { ConsensusSnapshot } from '../topology';

export interface MemorySource {
  id: string;
  title: string;
  label: string;
  summary: string;
  text: string;
  /** 仅这些成员可读。空列表保留给用户。 */
  readers: string[];
}

function excerpt(text: string, limit = 120) {
  const line = text.trim().replace(/\s+/gu, ' ');
  if (line.length <= limit) return line;
  return line.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, '') + '…';
}

function columns(snapshot: ConsensusSnapshot) {
  const list = (items: readonly string[]) => excerpt(items.join('、'), 60) || '—';
  const roles = Object.entries(snapshot.stances).map(([name, stance]) => `${name} ${stance}`);
  return `【已定案事项】${list(snapshot.settled)}【争议焦点】${list(snapshot.disputes)}【各角色最新立场】${list(roles)}`;
}

/** 只投影本房间已公开或明确授权的单条来源。快照由调用方从同一圆桌传入，不作为原文。 */
export function memorySources(ledger: Pick<RunLedger, 'list' | 'get'>, roomId: string,
  consensus?: ConsensusSnapshot, inputs?: readonly { originalMessageId: string; text: string }[]): MemorySource[] {
  const room = ledger.get('rooms', roomId);
  if (!room) return [];
  const members = new Map(ledger.list('agents').filter(agent => agent.roomId === roomId).map(agent => [agent.agentId, agent]));
  const readers = (...ids: string[]) => [...new Set(ids)].filter(id => {
    const agent = members.get(id);
    return agent?.status === 'active' && agent.lifecycle === 'resident' && agent.inRoster;
  });
  const result: MemorySource[] = [];
  if (room.mode === 'roundtable') {
    const notices = ledger.list('mailbox').filter(row => row.roomId === roomId && row.kind === 'notice' &&
      row.to === 'broadcast' && row.status === 'completed' && row.content.trim()).sort((a, b) => a.createdAt - b.createdAt);
    for (const row of notices) {
      if (!row.targetId || !members.has(row.targetId)) continue;
      result.push({ id: row.messageId, title: '圆桌公开发言', label: members.get(row.from)?.name ?? row.from,
        summary: excerpt(row.content), text: row.content, readers: readers(row.targetId) });
    }
    // 根 Session 的用户议题只供房间用户回查，不能推断当前名单成员曾收到该广播。
    const notice = result.at(-1);
    for (const { originalMessageId, text } of inputs ?? []) {
      if (originalMessageId && text.trim()) result.push({ id: JSON.stringify(['input', originalMessageId]),
        title: '圆桌议题', label: '用户广播', summary: excerpt(text), text, readers: [] });
    }
    const latest = notice ?? result.at(-1);
    if (latest && consensus) latest.summary = `${latest.summary} · ${columns(consensus)}`;
    return result;
  }

  const runs = ledger.list('runs').filter(run => run.roomId === roomId && run.mode === room.mode);
  if (room.mode === 'debate') {
    const config = room.configSnapshot.debate;
    if (!config) return [];
    for (const run of runs) {
      if (!run.debate) continue;
      const points = run.debate.arguments;
      // 同一发表编号不能对应多条路径，拒绝歧义记录，避免重复引用。
      if (new Set(points.map(point => point.id)).size !== points.length) continue;
      const paths = debatePaths(points);
      for (const point of points) {
        const row = ledger.get('mailbox', point.id);
        if (!matchesDebateArgument(run, config, point, row)) continue;
        const path = paths.get(point.id)!.map(number => `#${number}`).join(' → ');
        result.push({ id: point.id, title: '论点攻防树', label: `${path} · ${members.get(row.from)?.name ?? row.from}`,
          summary: excerpt(row.content), text: row.content, readers: readers(config.pro, config.con) });
      }
    }
    return result;
  }

  const runIds = new Set(runs.map(run => run.runId));
  if (room.mode === 'supervisor') {
    for (const report of ledger.list('reports')) {
      if (report.roomId !== roomId || !runIds.has(report.runId)) continue;
      const row = ledger.get('mailbox', report.reportId);
      const sender = members.get(report.fromAgentId);
      if (row?.kind !== 'task_report' || row.roomId !== roomId || row.runId !== report.runId || row.taskId !== report.taskId ||
          row.from !== report.fromAgentId || row.to !== report.toAgentId || row.targetId !== report.toAgentId ||
          sender?.parentAgentId !== report.toAgentId || !members.has(report.toAgentId)) continue;
      // 未提供显式摘要时，reports.summary 是正文前 160 字，不能作为结构化结果转发。
      const summary = row.payload?.summary === report.summary && report.summary.trim() ? report.summary : undefined;
      const status = report.hasReworkRequest ? '请求返工' : '已汇报';
      result.push({ id: report.reportId, title: '结构化汇报', label: [sender.name, report.taskId].filter(Boolean).join(' · '),
        summary: summary ? `${status} · ${excerpt(summary)}` : status,
        text: JSON.stringify({ taskId: report.taskId, summary, hasReworkRequest: report.hasReworkRequest }),
        readers: row.status === 'completed' ? readers(report.toAgentId) : [] });
    }
    return result;
  }

  for (const step of ledger.list('pipeline_steps')) {
    if (!runIds.has(step.runId) || step.status !== 'completed' || !step.outputRef) continue;
    const execution = ledger.get('pipeline_runs', step.runId);
    if (execution?.roomId !== roomId) continue;
    const pipeline = ledger.get('pipelines', execution.pipelineId);
    if (pipeline?.roomId !== roomId || !pipeline.nodes.some(node => node.nodeId === step.nodeId)) continue;
    const downstream = pipeline.edges.filter(edge => edge.from === step.nodeId && pipeline.nodes.some(node => node.nodeId === edge.to))
      .map(edge => pipeline.agentBindings[edge.to]).filter((id): id is string => !!id);
    result.push({ id: step.stepRunId, title: '产物清单', label: step.nodeId, summary: excerpt(step.outputRef),
      text: JSON.stringify({ outputRef: step.outputRef, outputDigest: step.outputDigest }), readers: readers(...downstream) });
  }
  return result;
}
