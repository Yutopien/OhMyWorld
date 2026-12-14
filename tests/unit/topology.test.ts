import { describe, expect, it } from 'vitest';
import { pipelineCandidates, TopologyEngine, TopologyError, validatePipeline } from '../../src/topology';
import type {
  TopologyAgent, TopologyApproval, TopologyPipeline, TopologyReport, TopologyStep, TopologyTask,
} from '../../src/topology';

function resident(agentId: string, role = '专员'): TopologyAgent {
  return { agentId, name: agentId, role, lifecycle: 'resident', inRoster: true, status: 'active' };
}

function temporary(agentId: string): TopologyAgent {
  return { agentId, name: agentId, role: '临时执行', lifecycle: 'temporary', inRoster: false, status: 'active' };
}

function task(taskId: string, overrides: Partial<TopologyTask> = {}): TopologyTask {
  return { taskId, status: 'assigned', dependsOn: [], writeScope: [], attempt: 1, ...overrides };
}

function pipeline(nodes: readonly string[], reworkTo: Readonly<Record<string, string>> = {}): TopologyPipeline {
  return {
    pipelineId: 'pipeline-1',
    nodes: nodes.map(nodeId => ({
      nodeId,
      role: '执行',
      objective: `完成 ${nodeId}`,
      completionCriteria: `${nodeId} 通过验收`,
      ...(reworkTo[nodeId] === undefined ? {} : { reworkTo: reworkTo[nodeId] }),
    })),
    edges: nodes.slice(1).map((nodeId, index) => ({ from: nodes[index] ?? '', to: nodeId })),
    agentBindings: Object.fromEntries(nodes.map(nodeId => [nodeId, `agent-${nodeId.toLowerCase()}`])),
  };
}

describe('自由圆桌策略', () => {
  it('圆桌点名乙则乙先说，之后从乙后面继续轮转，临时成员不参会', () => {
    const engine = new TopologyEngine('roundtable');
    const init = engine.init([resident('jia'), resident('yi'), resident('bing'), temporary('ding')], { maxRounds: 10 });
    expect(init.participants).toEqual(['jia', 'yi', 'bing']);

    const named = engine.selectNextSpeaker({
      round: 1,
      spokenThisRound: [],
      events: [{ eventSeq: 1, eventType: 'user_input', actor: 'user', target: 'broadcast', mentions: ['yi'] }],
    });
    expect(named).toEqual({ agentId: 'yi', reason: 'mentioned', round: 1 });

    const next = engine.selectNextSpeaker({ round: 1, spokenThisRound: ['yi'], lastSpeakerId: 'yi' });
    expect(next).toMatchObject({ agentId: 'bing', reason: 'rotation' });

    const wrap = engine.selectNextSpeaker({ round: 1, spokenThisRound: ['yi', 'bing'], lastSpeakerId: 'bing' });
    expect(wrap).toMatchObject({ agentId: 'jia', reason: 'rotation' });

    const temporaryNamed = engine.selectNextSpeaker({
      round: 1,
      spokenThisRound: [],
      events: [{ eventSeq: 2, eventType: 'user_input', actor: 'user', target: 'broadcast', mentions: ['ding'] }],
    });
    expect(temporaryNamed.agentId).toBe('jia');
  });

  it('圆桌举手者可优先安排，但已发言的人不再重复', () => {
    const engine = new TopologyEngine('roundtable');
    engine.init([resident('jia'), resident('yi'), resident('bing')]);
    const handRaise = [{ eventSeq: 1, eventType: 'notice' as const, actor: 'bing', target: 'host', handRaise: true }];

    expect(engine.selectNextSpeaker({ round: 1, spokenThisRound: [], events: handRaise }))
      .toMatchObject({ agentId: 'bing', reason: 'hand_raise' });
    expect(engine.selectNextSpeaker({ round: 1, spokenThisRound: ['bing'], events: handRaise }))
      .toMatchObject({ agentId: 'jia', reason: 'rotation' });
  });

  it('圆桌以完整名册为轮转基准，只选有待处理输入的成员', () => {
    const engine = new TopologyEngine('roundtable');
    engine.init([resident('jia'), resident('yi'), resident('bing')]);
    expect(engine.selectNextSpeaker({ lastSpeakerId: 'yi', availableSpeakerIds: ['jia', 'bing'] }))
      .toMatchObject({ agentId: 'bing', reason: 'rotation' });
    expect(engine.selectNextSpeaker({ availableSpeakerIds: ['jia', 'bing'], events: [
      { eventSeq: 1, eventType: 'notice', actor: 'jia', target: 'host', handRaise: true },
      { eventSeq: 2, eventType: 'message', actor: 'yi', replyTo: 'bing' },
    ] })).toMatchObject({ agentId: 'bing', reason: 'reply' });
    expect(engine.selectNextSpeaker({ availableSpeakerIds: [] })).toEqual({ agentId: null, reason: 'no_participants' });
    expect(engine.selectNextSpeaker({ availableSpeakerIds: [], round: 11 })).toMatchObject({ agentId: null, reason: 'round_limit' });
  });

  it('圆桌到达轮次上限时停下来等用户决定继续或结束', () => {
    const engine = new TopologyEngine('roundtable');
    const init = engine.init([resident('jia'), resident('yi')], { maxRounds: 2 });
    expect(init.maxRounds).toBe(2);
    expect(engine.selectNextSpeaker({ round: 3 })).toEqual({ agentId: null, reason: 'round_limit', round: 3 });
    expect(engine.shouldTerminate({ round: 3 })).toBe(false);
    expect(engine.shouldTerminate({ round: 3, userDecision: 'finish' })).toBe(true);
    expect(engine.selectNextSpeaker({
      round: 3,
      userDecision: 'continue',
      spokenThisRound: ['jia', 'yi'],
      lastSpeakerId: 'yi',
    }).agentId).toBe('jia');
  });

  it('圆桌每位成员收到同一份三栏快照和新增发言', () => {
    const engine = new TopologyEngine('roundtable');
    engine.init([resident('jia'), resident('yi')]);
    const snapshot = { revision: 2, settled: ['采用方案甲'], disputes: ['接口边界'], stances: { jia: '支持', yi: '保留' } };
    const facts = {
      snapshot,
      events: [
        { eventSeq: 3, eventType: 'message' as const, actor: 'yi', target: 'broadcast', contentRef: 'session:yi:3' },
        { eventSeq: 4, eventType: 'user_input' as const, actor: 'user', target: 'broadcast', contentRef: 'session:root:4' },
      ],
    };
    const jia = engine.filterContext('jia', facts);
    const yi = engine.filterContext('yi', facts);
    expect(jia.messages).toHaveLength(2);
    expect(yi.messages).toEqual(jia.messages);
    expect(yi.snapshot).toEqual(snapshot);
  });

  it('上下文只路由公开发言和属于当前成员的私信、汇报及系统通知', () => {
    const events = [
      { eventSeq: 1, eventType: 'message' as const, actor: 'yi', target: 'broadcast', contentRef: 'public' },
      { eventSeq: 2, eventType: 'message' as const, actor: 'yi', target: 'jia', contentRef: 'private' },
      { eventSeq: 3, eventType: 'report' as const, actor: 'worker', target: 'jia', contentRef: 'report' },
      { eventSeq: 4, eventType: 'system' as const, actor: 'orchestrator', target: 'jia', contentRef: 'system' },
      { eventSeq: 5, eventType: 'node_result' as const, actor: 'worker', target: 'jia', contentRef: 'internal' },
      { eventSeq: 6, eventType: 'message' as const, actor: 'worker', contentRef: 'unaddressed' },
    ];
    const refs = (mode: 'roundtable' | 'supervisor' | 'pipeline', member: string) =>
      new TopologyEngine(mode).filterContext(member, { events }).messages.map(message => message.contentRef);
    expect(refs('roundtable', 'yi')).toEqual(['public']);
    expect(refs('roundtable', 'jia')).toEqual(['public', 'private', 'report', 'system']);
    expect(refs('supervisor', 'jia')).toEqual(['private', 'report', 'system']);
    expect(refs('pipeline', 'jia')).toEqual(['private', 'report', 'system']);
  });
});

describe('主管-专员策略', () => {
  it('写同一路径的两项工作依次执行，只读任务可以并行', () => {
    const engine = new TopologyEngine('supervisor');
    engine.init([resident('sup', '主管'), resident('s1'), resident('s2'), resident('s3'), resident('s4')]);
    const tasks = [
      task('t1', { assigneeId: 's1', writeScope: ['src/a.ts'] }),
      task('t2', { assigneeId: 's2', writeScope: ['src/a.ts'] }),
      task('t3', { assigneeId: 's3', writeScope: [] }),
      task('t4', { assigneeId: 's4', writeScope: [] }),
    ];
    expect(engine.selectRunnableTasks({ tasks })).toEqual(['t1', 't3', 't4']);

    const afterFirst = [
      task('t1', { assigneeId: 's1', writeScope: ['src/a.ts'], status: 'completed' }),
      task('t2', { assigneeId: 's2', writeScope: ['src/a.ts'] }),
      task('t3', { assigneeId: 's3', writeScope: [] }),
      task('t4', { assigneeId: 's4', writeScope: [] }),
    ];
    expect(engine.selectRunnableTasks({ tasks: afterFirst })).toEqual(['t2', 't3', 't4']);
  });

  it('等待节点审批的常驻执行者暂停接新任务，另一条可运行分支仍能做', () => {
    const engine = new TopologyEngine('supervisor');
    engine.init([resident('sup', '主管'), resident('s1'), resident('s2')]);
    const tasks = [task('t1', { assigneeId: 's1' }), task('t2', { assigneeId: 's2' })];
    const approvals: TopologyApproval[] = [
      { approvalId: 'a1', gateType: 'node_exit', subjectId: 's1', status: 'pending' },
    ];

    expect(engine.selectRunnableTasks({ tasks, approvals })).toEqual(['t2']);
    expect(engine.selectNextSpeaker({ tasks, approvals })).toMatchObject({ agentId: 's2', reason: 'task', taskId: 't2' });
    const approved: TopologyApproval[] = [{ ...approvals[0]!, status: 'approved' }];
    expect(engine.selectRunnableTasks({ tasks, approvals: approved })).toEqual(['t1', 't2']);
  });

  it('主管只安排依赖已完成且未被审批阻塞的任务', () => {
    const engine = new TopologyEngine('supervisor');
    engine.init([resident('sup', '主管'), resident('s1')]);
    const tasks = [
      task('done', { assigneeId: 's1', status: 'completed' }),
      task('child', { assigneeId: 's1', dependsOn: ['done'] }),
      task('waiting', { assigneeId: 's1', dependsOn: ['child'] }),
      task('blocked', { assigneeId: 's1', blockedByApprovalIds: ['a9'] }),
    ];
    expect(engine.selectRunnableTasks({ tasks })).toEqual(['child']);
  });

  it('主管全部任务完成才结束，失败任务仍留给后续处置', () => {
    const engine = new TopologyEngine('supervisor');
    engine.init([resident('sup', '主管')]);
    expect(engine.shouldTerminate({ tasks: [task('done', { status: 'completed' }), task('skip', { status: 'skipped' })] }))
      .toBe(true);
    expect(engine.shouldTerminate({ tasks: [task('done', { status: 'completed' }), task('bad', { status: 'failed' })] }))
      .toBe(false);
  });

  it('主管-专员上下文按成员隔离，只含本任务、上游产物和自己的汇报', () => {
    const engine = new TopologyEngine('supervisor');
    engine.init([resident('sup', '主管'), resident('s1'), resident('s2')]);
    const tasks = [
      task('upstream', { assigneeId: 's0', status: 'completed', artifactRef: '.multiagent/artifacts/r1/upstream/out.md' }),
      task('work', { assigneeId: 's1', dependsOn: ['upstream'] }),
      task('other', { assigneeId: 's2' }),
    ];
    const reports: TopologyReport[] = [
      { reportId: 'r1', fromAgentId: 's1', toAgentId: 'sup', taskId: 'work', summary: '进展正常' },
      { reportId: 'r2', fromAgentId: 's2', toAgentId: 'sup', taskId: 'other', summary: '另一条分支' },
    ];
    const facts = { tasks, reports };

    const s1Plan = engine.filterContext('s1', facts);
    expect(s1Plan.task?.subjectId).toBe('work');
    expect(s1Plan.artifacts).toEqual([{ path: '.multiagent/artifacts/r1/upstream/out.md', role: 'upstream' }]);
    expect(s1Plan.reports).toEqual([]);
    expect(JSON.stringify(s1Plan)).not.toContain('other');

    const supPlan = engine.filterContext('sup', facts);
    expect(supPlan.task).toBeUndefined();
    expect(supPlan.reports?.map(report => report.reportId)).toEqual(['r1', 'r2']);
  });
});

describe('顺序流水线策略', () => {
  it('流水线沿 A→B→C 交接，B 只拿 A 的清单和文件引用及自己的目标', () => {
    const engine = new TopologyEngine('pipeline');
    const definition = pipeline(['A', 'B', 'C']);
    const init = engine.init([resident('agent-a'), resident('agent-b'), resident('agent-c')], { pipeline: definition });
    expect(init.order).toEqual(['A', 'B', 'C']);

    const steps: TopologyStep[] = [
      {
        stepRunId: 'step-a',
        nodeId: 'A',
        status: 'completed',
        attempt: 1,
        outputRef: '.multiagent/artifacts/run-1/step-a/manifest.json',
        outputFiles: [{ path: 'src/a.ts', role: 'code' }],
      },
      { stepRunId: 'step-b', nodeId: 'B', status: 'assigned', attempt: 1 },
    ];
    expect(engine.selectNextSpeaker({ steps })).toMatchObject({ agentId: 'agent-b', reason: 'task', stepRunId: 'step-b' });

    const planB = engine.filterContext('agent-b', { steps, currentStepId: 'step-b' });
    expect(planB.task?.objective).toBe('完成 B');
    expect(planB.manifest).toBe('.multiagent/artifacts/run-1/step-a/manifest.json');
    expect(planB.artifacts).toEqual([{ path: 'src/a.ts', role: 'code' }]);
    expect(JSON.stringify(planB)).not.toContain('完成 C');

    const planC = engine.filterContext('agent-c', { steps, currentStepId: 'step-b' });
    expect(planC.task).toBeUndefined();
    expect(planC.artifacts).toEqual([]);
  });

  it('流水线只在上一工序完成后推进，终点完成后结束', () => {
    const engine = new TopologyEngine('pipeline');
    const definition = pipeline(['A', 'B', 'C']);
    engine.init([resident('agent-a'), resident('agent-b'), resident('agent-c')], { pipeline: definition });

    const afterA: TopologyStep[] = [
      { stepRunId: 'step-a', nodeId: 'A', status: 'completed', attempt: 1, outputRef: 'manifest-a.json' },
    ];
    expect(engine.selectNextSpeaker({ steps: afterA }).agentId).toBe('agent-b');

    const afterB: TopologyStep[] = [
      ...afterA,
      { stepRunId: 'step-b', nodeId: 'B', status: 'completed', attempt: 1, outputRef: 'manifest-b.json' },
    ];
    expect(engine.selectNextSpeaker({ steps: afterB }).agentId).toBe('agent-c');

    const afterC: TopologyStep[] = [
      ...afterB,
      { stepRunId: 'step-c', nodeId: 'C', status: 'completed', attempt: 1, outputRef: 'manifest-c.json' },
    ];
    expect(engine.selectNextSpeaker({ steps: afterC })).toEqual({ agentId: null, reason: 'finished' });
    expect(engine.shouldTerminate({ steps: afterC })).toBe(true);
    expect(engine.onMessage({
      messageId: 'm1', kind: 'node_result', from: 'agent-b', stepRunId: 'step-b', nodeId: 'B', status: 'completed',
    })).toMatchObject({ next: 'dispatch', nextSubjectId: 'C' });
  });

  it('流水线允许分叉与汇合，拒绝非祖先返工回边', () => {
    const fork: TopologyPipeline = {
      ...pipeline(['A', 'B', 'C']),
      edges: [{ from: 'A', to: 'B' }, { from: 'A', to: 'C' }],
    };
    expect(validatePipeline(fork)).toEqual(['A', 'B', 'C']);

    const merge: TopologyPipeline = {
      ...pipeline(['A', 'B', 'C']),
      edges: [{ from: 'A', to: 'C' }, { from: 'B', to: 'C' }],
    };
    expect(validatePipeline(merge)).toEqual(['A', 'B', 'C']);

    const forwardRework = pipeline(['A', 'B', 'C'], { B: 'C' });
    expect(() => validatePipeline(forwardRework)).toThrow(TopologyError);
    const unknownRework = pipeline(['A', 'B', 'C'], { C: 'X' });
    expect(() => validatePipeline(unknownRework)).toThrow(TopologyError);

    const legalRework = pipeline(['A', 'B', 'C'], { C: 'A' });
    expect(validatePipeline(legalRework)).toEqual(['A', 'B', 'C']);
    expect(() => validatePipeline({ ...fork, nodes: pipeline(['A', 'B', 'C'], { C: 'B' }).nodes })).toThrow(TopologyError);
  });

  it('多起点多终点按稳定层序排列，拒绝环、重复、非法引用和孤立分支', () => {
    const base = pipeline(['E', 'B', 'C', 'A', 'D'], { D: 'B' });
    const edges = [{ from: 'C', to: 'D' }, { from: 'C', to: 'E' }, { from: 'A', to: 'C' }, { from: 'B', to: 'C' }];
    const graph = { ...base, edges };
    expect(validatePipeline(graph)).toEqual(['B', 'A', 'C', 'E', 'D']);
    expect(validatePipeline({ ...base, edges: [...edges].reverse() })).toEqual(validatePipeline(graph));
    for (const invalid of [
      { ...graph, edges: [...edges, { from: 'D', to: 'A' }] },
      { ...graph, edges: [...edges, edges[0]!] },
      { ...graph, edges: [...edges, { from: 'C', to: 'X' }] },
      { ...graph, edges: edges.slice(1) },
      { ...graph, nodes: [...base.nodes, base.nodes[1]!] },
      { ...graph, agentBindings: { ...base.agentBindings, unknown: 'ghost' } },
    ]) expect(() => validatePipeline(invalid)).toThrow(TopologyError);
  });

  it('可运行分支独立选人，候选保留同一成员多项，运行中的同一成员不能再次派发', () => {
    const graph = { ...pipeline(['A', 'B', 'C', 'D']), agentBindings: { A: 'a', B: 'b', C: 'b', D: 'd' },
      edges: ['B', 'C', 'D'].map(to => ({ from: 'A', to })) };
    const steps: TopologyStep[] = [
      { nodeId: 'A', stepRunId: 's-a', status: 'completed', outputRef: 'a.json', attempt: 1 },
      { nodeId: 'B', stepRunId: 's-b', status: 'ready', attempt: 1 },
      { nodeId: 'C', stepRunId: 's-c', status: 'assigned', attempt: 1 },
      { nodeId: 'D', stepRunId: 's-d', status: 'pending', attempt: 1 },
    ];
    expect(pipelineCandidates(graph, [])).toEqual([]);
    expect(pipelineCandidates(graph, steps)).toEqual(['B', 'C', 'D']);
    const engine = new TopologyEngine('pipeline');
    engine.init([resident('b'), resident('d')], { pipeline: graph });
    expect(engine.selectNextSpeaker({ steps: [steps[0]!, steps[3]!] }).stepRunId).toBe('s-d');
    expect(engine.selectNextSpeaker({ steps, availableSpeakerIds: ['d'] }).stepRunId).toBe('s-d');
    const running: TopologyStep[] = [{ ...steps[1]!, attempt: 2, status: 'running' }, ...steps];
    expect(pipelineCandidates(graph, running)).toEqual(['C', 'D']);
    expect(engine.selectNextSpeaker({ steps: running }).stepRunId).toBe('s-d');
    expect(engine.shouldTerminate({ steps: steps.map(step => ({ ...step, status: step.nodeId === 'C' ? 'running' : 'completed' })) })).toBe(false);
    expect(engine.shouldTerminate({ steps: steps.map(step => ({ ...step, status: step.nodeId === 'C' ? 'skipped' : 'completed' })) })).toBe(true);
    expect(engine.onMessage({ messageId: 'one', kind: 'node_result', from: 'd', nodeId: 'D', status: 'completed' }).next).not.toBe('finish');
  });

  it('汇合等待全部直接前驱，按拓扑序交付已完成分支，排除祖先、跳过工序和过期版本', () => {
    const graph = { ...pipeline(['A', 'B', 'C', 'D']), edges: [
      { from: 'C', to: 'D' }, { from: 'A', to: 'B' }, { from: 'B', to: 'D' }, { from: 'A', to: 'C' },
    ] };
    const engine = new TopologyEngine('pipeline');
    engine.init([resident('agent-d')], { pipeline: graph });
    const steps: TopologyStep[] = ['A', 'C', 'B'].map(nodeId => ({ nodeId, stepRunId: 'step-' + nodeId, status: 'completed',
      attempt: 1, outputRef: nodeId + '.json', outputFiles: [{ path: nodeId, role: 'code' }] }));
    steps.push({ nodeId: 'D', stepRunId: 'step-D', status: 'pending', attempt: 1 });
    const context = (rows: TopologyStep[]) => engine.filterContext('agent-d', { steps: rows, currentStepId: 'step-D' });
    expect(context(steps)).toMatchObject({ manifests: ['B.json', 'C.json'], artifacts: [{ path: 'B' }, { path: 'C' }] });
    expect(context(steps)).not.toHaveProperty('manifest');
    expect(pipelineCandidates(graph, steps)).toEqual(['D']);
    expect(engine.selectNextSpeaker({ steps }).stepRunId).toBe('step-D');
    for (const status of ['completed', 'running', 'needs_review', 'failed', 'awaiting_reply'] as const) {
      const blocked = [...steps, { nodeId: 'C', stepRunId: 'step-C', status, attempt: 2 }];
      expect(pipelineCandidates(graph, blocked)).toEqual([]);
      expect(engine.selectNextSpeaker({ steps: blocked }).agentId).toBeNull();
      expect(context(blocked).task).toBeUndefined();
      expect(context(blocked).artifacts).toEqual([]);
      expect(context(blocked).manifests).toBeUndefined();
    }
    const skipped: TopologyStep[] = [...steps, { ...steps[1]!, attempt: 2, status: 'skipped' }];
    expect(pipelineCandidates(graph, skipped)).toEqual(['D']);
    expect(context(skipped)).toMatchObject({ manifests: ['B.json'], artifacts: [{ path: 'B' }] });
    expect(context(skipped)).not.toHaveProperty('manifest');
  });
});

describe('调度入口与跨模式约束', () => {
  it('四种模式的上下文只按调用成员生成', () => {
    const roundtable = new TopologyEngine('roundtable');
    roundtable.init([resident('jia'), resident('yi')]);
    const shared = { events: [{ eventSeq: 1, eventType: 'message' as const, actor: 'jia', target: 'broadcast', contentRef: 'session:1' }] };
    const jiaPlan = roundtable.filterContext('jia', shared);
    const yiPlan = roundtable.filterContext('yi', shared);
    expect(jiaPlan.messages).toEqual(yiPlan.messages);

    const supervisor = new TopologyEngine('supervisor');
    supervisor.init([resident('sup', '主管'), resident('s1'), resident('s2')]);
    const supervisorTasks = [task('t1', { assigneeId: 's1' }), task('t2', { assigneeId: 's2' })];
    expect(supervisor.filterContext('s1', { tasks: supervisorTasks }).task?.subjectId).toBe('t1');
    expect(supervisor.filterContext('s2', { tasks: supervisorTasks }).task?.subjectId).toBe('t2');

    const pipelineEngine = new TopologyEngine('pipeline');
    pipelineEngine.init([resident('agent-b'), resident('agent-c')], { pipeline: pipeline(['A', 'B', 'C']) });
    const stepB: TopologyStep[] = [{ stepRunId: 'step-b', nodeId: 'B', status: 'running', attempt: 1 }];
    expect(pipelineEngine.filterContext('agent-b', { steps: stepB, currentStepId: 'step-b' }).task?.subjectId).toBe('step-b');
    expect(pipelineEngine.filterContext('agent-c', { steps: stepB, currentStepId: 'step-b' }).task).toBeUndefined();

    const debate = new TopologyEngine('debate');
    debate.init([resident('a'), resident('b')], { debate: { topic: '辩题', pro: 'a', con: 'b', maxRounds: 1 } });
    const facts = { debate: { version: 1, phase: 'ready' as const, inputs: [{ id: 'user' }], arguments: [] } };
    expect(debate.filterContext('a', facts).messages).toEqual([{ kind: 'user_input', contentRef: 'user' }]);
    expect(debate.filterContext('host', facts).messages).toEqual([]);
  });

  it('四种策略都能汇总完成与失败结果、产物引用', () => {
    for (const mode of ['roundtable', 'supervisor', 'pipeline', 'debate'] as const) {
      const engine = new TopologyEngine(mode);
      engine.init([resident('a'), resident('b')], { debate: { topic: '辩题', pro: 'a', con: 'b', maxRounds: 1 } });
      const summary = engine.onFinish([
        { subjectId: 'one', status: 'completed', outputRef: 'manifest-one.json', artifacts: [{ path: 'one.ts' }] },
        { subjectId: 'two', status: 'failed' },
      ]);
      expect(summary.completed).toBe(1);
      expect(summary.failed).toBe(1);
      expect(summary.artifacts).toEqual([{ path: 'one.ts' }]);
      expect(summary.outputRefs).toEqual(['manifest-one.json']);
      expect(summary.summary).toContain('共 2 项结果');
    }
  });
});
