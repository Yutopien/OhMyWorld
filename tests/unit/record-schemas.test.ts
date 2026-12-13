import { describe, expect, expectTypeOf, it } from 'vitest';
import type { AgentActivity, RoomEventView, RoomMemberView, RoomView } from '../../src/contracts';
import { CHECKPOINT_STATUSES, RUN_STATUSES, TASK_STATUSES } from '../../src/state-machines';
import type { RunStatus, TaskStatus } from '../../src/state-machines';
import { MESSAGE_KINDS, tableSchemas } from '../../src/types';
import type { TableRecords } from '../../src/types';

const now = 1_800_000_000_000;
const roomId = 'session-root';
const runId = 'run-1';
const taskId = 'task-1';
const agentId = 'agent-1';
const model = { provider: 'channel', model: 'model-id', reasoningEffort: 'medium', maxTokens: 1024 };
const budget = { limit: 200_000, policy: 'alert', reminderMinutes: 10 } as const;
const fixtures = {
  rooms: {
    roomId, mode: 'supervisor', title: '交付房间', status: 'active', budget, lastEventSeq: 14,
    deliveryPolicy: 'conservative', createdAt: now, updatedAt: now,
    configSnapshot: {
      configVersion: 1, model, executionMode: 'approval-required', workingDirectory: 'C:/room',
      memberVisibility: { [agentId]: false },
      members: [{ localId: 'member', name: '专员', role: '交付', model, skills: ['review'] }],
    },
  },
  agents: {
    agentId, roomId, sessionId: 'session-worker', name: '专员', role: '交付', parentAgentId: 'agent-root',
    lifecycle: 'resident', inRoster: true, status: 'active', promptProfile: { rolePrompt: '整理交付文件' },
    ...model, tools: { allow: ['read'] }, skills: ['review'], exitGate: 'user', currentTaskId: taskId,
    tokenUsage: { uncachedInputTokens: 10, cacheReadTokens: 4, cacheWriteTokens: 1, outputTokens: 2 },
  },
  plans: {
    planId: 'plan-1', runId, planVersion: 3, status: 'approved', materializeStatus: 'completed',
    summary: '交付文件', content: { tasks: [{ localId: 'one', objective: '生成验收单' }] },
    digest: 'plan-digest', submittedBy: agentId, createdAt: now, submittedAt: now, decidedAt: now,
  },
  tasks: {
    taskId, roomId, runId, title: '验收单', objective: '生成验收单', status: 'awaiting_reply',
    taskVersion: 5, attempt: 2, retryCount: 1, reworkCount: 0, createdBy: 'user', assigneeId: agentId,
    acceptance: ['有验收结果'], writeScope: ['docs/'], dependsOn: [], priority: 'high',
    planId: 'plan-1', planVersion: 3, planLocalId: 'one',
    claimedTurn: 'turn-2', pendingQuestionIds: ['message-question'], waitingSince: now,
    createdAt: now, updatedAt: now,
  },
  pipelines: {
    pipelineId: 'pipeline-1', roomId, templateVersion: 1,
    nodes: [{
      nodeId: 'node-1', role: '交付', inputContract: { files: [] }, outputContract: { manifest: 'manifest.json' },
      completionCriteria: '生成验收单', model, outputSchema: { type: 'object' },
    }],
    edges: [], agentBindings: { 'node-1': agentId },
  },
  pipeline_runs: {
    runId, roomId, pipelineId: 'pipeline-1', status: 'running', currentStepId: 'step-1',
    params: { draft: false }, startedAt: now, updatedAt: now,
  },
  pipeline_steps: {
    stepRunId: 'step-1', runId, nodeId: 'node-1', status: 'awaiting_reply', attempt: 2,
    retryCount: 0, reworkCount: 1, lastEventSeq: 14, pendingQuestionIds: ['message-question'],
    waitingSince: now, claimedTurn: 'turn-3', inputRef: 'inputs.json',
    outputRef: '.multiagent/artifacts/run-1/step-1/manifest.json', blockedByApprovalIds: ['approval-1'],
  },
  checkpoints: {
    checkpointId: 'checkpoint-1', runId, subjectType: 'task', subjectId: taskId, status: 'awaiting_reply',
    attempt: 2, inputRef: 'inputs.json', inputDigest: 'input-digest', lastEventSeq: 14, createdAt: now,
  },
  runs: {
    runId, roomId, mode: 'pipeline', status: 'running', configVersion: 1, planVersion: 3,
    activeGateCount: 1, currentPlanId: 'plan-1', startedAt: now, updatedAt: now,
  },
  approvals: {
    approvalId: 'approval-1', roomId, runId, gateType: 'node_exit', subjectType: 'agent', subjectId: agentId,
    taskId, attempt: 2, outputDigest: 'artifact-digest', downstreamRefs: ['task-2'], status: 'pending',
    requestedBy: agentId, createdAt: now,
  },
  audit: {
    auditId: 'audit-1', roomId, actorId: 'user', action: 'remove', targetType: 'agent', targetId: agentId,
    detail: { note: '调整成员', retained: true }, createdAt: now,
  },
  mailbox: {
    messageId: 'message-report', roomId, runId, from: agentId, to: 'agent-root', kind: 'task_report', taskId,
    content: '交付说明', payload: { reworkRequest: { reason: '补充验收证据' } }, status: 'queued',
    senderSessionId: 'session-worker', senderTurn: 'turn-2', targetId: 'agent-root', sequenceNo: 4,
    deliveryIntent: 'progress', deliveryMode: 'immediate', idempotencyKey: 'report-key', attempt: 1,
    createdAt: now,
  },
  reports: {
    reportId: 'message-report', roomId, runId, fromAgentId: agentId, toAgentId: 'agent-root',
    taskId, summary: '交付', hasReworkRequest: true, createdAt: now, readBy: 'user', readAt: now + 1,
  },
  artifacts: {
    artifactId: 'artifact-1', roomId, runId, subjectType: 'pipeline_step', subjectId: 'step-1', attempt: 1,
    source: '成果/输出 1.txt', historyPath: '.multiagent/history/输出.txt', sha256: 'ab'.repeat(32), size: 0,
    role: '交付物', mime: 'text/plain', createdAt: now,
  },
  interrupts: {
    interruptId: 'interrupt-1', roomId, agentId, turnSeq: 4, toolCallId: 'tool-1', outcome: 'unknown',
    resolution: '等待核验', createdAt: now,
  },
} satisfies TableRecords;

const tableCases = [
  ['rooms', 'roomId', 'budget'], ['agents', 'agentId', 'sessionId'], ['plans', 'planId', 'planVersion'],
  ['tasks', 'taskId', 'runId'], ['pipelines', 'pipelineId', 'nodes'], ['pipeline_runs', 'runId', 'pipelineId'],
  ['pipeline_steps', 'stepRunId', 'nodeId'], ['checkpoints', 'checkpointId', 'subjectId'],
  ['runs', 'runId', 'planVersion'], ['approvals', 'approvalId', 'outputDigest'], ['audit', 'auditId', 'actorId'],
  ['mailbox', 'messageId', 'idempotencyKey'], ['reports', 'reportId', 'hasReworkRequest'],
  ['interrupts', 'interruptId', 'toolCallId'], ['artifacts', 'artifactId', 'historyPath'],
] as const;

function omitField<T, Key extends keyof T>(value: T, key: Key): Omit<T, Key> {
  const { [key]: omitted, ...record } = value;
  return record;
}

function roundTrip(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value));
}

describe('核心表记录', () => {
  it('对来源和历史副本强制使用安全、规范的工作区相对路径', () => {
    for (const field of ['source', 'historyPath']) {
      for (const path of ['', ' ', '/output', '../x', 'dir/../x', 'dir/./x', 'dir//x', 'dir/', 'C:/x', 'C:x',
        '\\\\host\\share', 'dir\\..\\x', 'dir/file:stream', 'x\0y', 'aux.txt', 'COM1', 'dir./x', 'dir /x']) {
        expect(tableSchemas.artifacts.is({ ...fixtures.artifacts, [field]: path }), `${field}=${path}`).toBe(false);
      }
    }
  });

  it('拒绝无效的摘要、归属类型、版本、大小与空元数据', () => {
    for (const invalid of [{ sha256: 'x'.repeat(64) }, { sha256: 'a'.repeat(63) }, { sha256: '0'.repeat(65) },
      { subjectType: 'plan' }, { attempt: 0 }, { attempt: 1.5 }, { size: -1 }, { size: Number.MAX_SAFE_INTEGER + 1 },
      { role: '' }, { mime: ' ' }, { createdAt: -1 }]) {
      expect(tableSchemas.artifacts.is({ ...fixtures.artifacts, ...invalid })).toBe(false);
    }
  });

  it('公开十五张核心表，流水线扩展与运行主账共用主键名', () => {
    expect(Object.keys(tableSchemas).sort()).toEqual(tableCases.map(([name]) => name).sort());
    expect(tableSchemas.pipeline_runs.primaryKey).toBe(tableSchemas.runs.primaryKey);
  });

  describe.each(tableCases)('%s 表', (name, key, requiredField) => {
    const schema = tableSchemas[name];
    const row: Record<string, unknown> = fixtures[name];

    it('声明正确的主键并接受完整记录及其 JSON 往返结果', () => {
      expect(schema.primaryKey).toBe(key);
      expect(schema.is(row)).toBe(true);
      expect(schema.is(roundTrip(row))).toBe(true);
    });

    it('拒绝缺少必填字段或没有有效主键的记录', () => {
      expect(schema.is(omitField(row, requiredField))).toBe(false);
      expect(schema.is(omitField(row, key))).toBe(false);
      expect(schema.is({ ...row, [key]: ' ' })).toBe(false);
    });
  });
});

describe('运行、任务与工序', () => {
  it('任务与工序接收同一组十二态及回合证据', () => {
    expectTypeOf<TableRecords['tasks']['status']>().toEqualTypeOf<TaskStatus>();
    expectTypeOf<TableRecords['pipeline_steps']['status']>().toEqualTypeOf<TaskStatus>();
    for (const status of TASK_STATUSES) {
      expect(tableSchemas.tasks.is({ ...fixtures.tasks, status })).toBe(true);
      expect(tableSchemas.pipeline_steps.is({ ...fixtures.pipeline_steps, status })).toBe(true);
    }
    expect(tableSchemas.tasks.is({ ...fixtures.tasks, status: 'waiting_approval' })).toBe(false);
    expect(tableSchemas.pipeline_steps.is({ ...fixtures.pipeline_steps, pendingQuestionIds: [1] })).toBe(false);
    expect(tableSchemas.pipeline_steps.is({ ...fixtures.pipeline_steps, claimedTurn: 3 })).toBe(false);
  });

  it('扩展账沿用主账的八态，待回复属于任务和工序', () => {
    expectTypeOf<TableRecords['pipeline_runs']['status']>().toEqualTypeOf<RunStatus>();
    for (const status of RUN_STATUSES) {
      expect(tableSchemas.runs.is({ ...fixtures.runs, status })).toBe(true);
      expect(tableSchemas.pipeline_runs.is({ ...fixtures.pipeline_runs, status })).toBe(true);
    }
    expect(tableSchemas.runs.is({ ...fixtures.runs, status: 'awaiting_reply' })).toBe(false);
    expect(tableSchemas.pipeline_runs.is({ ...fixtures.pipeline_runs, status: 'awaiting_reply' })).toBe(false);
  });

  it.each(['task', 'pipeline_step'] as const)('检查点可用同一结构关联 %s', subjectType => {
    const subjectId = subjectType === 'task' ? taskId : fixtures.pipeline_steps.stepRunId;
    for (const status of CHECKPOINT_STATUSES) {
      expect(tableSchemas.checkpoints.is({ ...fixtures.checkpoints, subjectType, subjectId, status })).toBe(true);
    }
  });

  it('拒绝错误的检查点关联类型、状态及执行次数，并接受输入输出证据', () => {
    const row = fixtures.checkpoints;
    expect(tableSchemas.checkpoints.is({ ...row, subjectType: 'agent' })).toBe(false);
    expect(tableSchemas.checkpoints.is({ ...row, status: 'ready' })).toBe(false);
    expect(tableSchemas.checkpoints.is({ ...row, attempt: 0 })).toBe(false);
    expect(tableSchemas.checkpoints.is({ ...row, status: 'completed', artifactRef: 'result.json', outputDigest: 'out' })).toBe(true);
    expect(tableSchemas.checkpoints.is({ ...row, status: 'stopped', error: '回合中断', stopReason: 'user_stop' })).toBe(true);
  });

  it('分别保存计划版本、任务版本和执行次数，运行可从尚无计划开始', () => {
    const plan = roundTrip(fixtures.plans);
    const task = roundTrip(fixtures.tasks);
    const run = roundTrip(fixtures.runs);
    if (!tableSchemas.plans.is(plan) || !tableSchemas.tasks.is(task) || !tableSchemas.runs.is(run)) {
      throw new Error('版本数据无法通过往返校验');
    }
    expect([plan.planVersion, task.planVersion, run.planVersion]).toEqual([3, 3, 3]);
    expect([task.taskVersion, task.attempt, task.retryCount, task.reworkCount]).toEqual([5, 2, 1, 0]);
    expect(tableSchemas.runs.is({ ...omitField(run, 'currentPlanId'), planVersion: 0 })).toBe(true);
    expect(tableSchemas.plans.is({ ...plan, planVersion: 0 })).toBe(false);
    expect(tableSchemas.tasks.is({ ...task, taskVersion: 1.5 })).toBe(false);
    expect(tableSchemas.tasks.is({ ...task, attempt: 0 })).toBe(false);
    expect(tableSchemas.tasks.is({ ...task, reworkCount: -1 })).toBe(false);
  });

  it.each(['tasks', 'pipeline_steps'] as const)('%s 的人工完成需要保留备注', name => {
    const manual = { ...fixtures[name], status: 'completed', completionSource: 'manual' };
    expect(tableSchemas[name].is(manual)).toBe(false);
    expect(tableSchemas[name].is({ ...manual, completionNote: ' ' })).toBe(false);
    expect(tableSchemas[name].is({ ...manual, completionNote: '用户已核验产物' })).toBe(true);
  });
});

describe('配置、消息及界面边界', () => {
  it('房间快照接受模型目录引用、团队配置和本地流水线副本', () => {
    const room = fixtures.rooms;
    const { nodes, edges, agentBindings, templateVersion } = fixtures.pipelines;
    expect(tableSchemas.rooms.is({
      ...room, configSnapshot: { ...room.configSnapshot, pipeline: { nodes, edges, agentBindings, templateVersion } },
    })).toBe(true);
  });

  it('房间快照拒绝未声明字段及成员模型里的渠道凭据', () => {
    const room = fixtures.rooms;
    const config = room.configSnapshot;
    for (const [key, value] of [['apiKey', 'test-key'], ['baseURL', 'https://model.invalid'], ['extra', true]] as const) {
      expect(tableSchemas.rooms.is({ ...room, configSnapshot: { ...config, [key]: value } })).toBe(false);
      const unsafeModel = { ...model, [key]: value };
      expect(tableSchemas.rooms.is({ ...room, configSnapshot: { ...config, model: unsafeModel } })).toBe(false);
      expect(tableSchemas.rooms.is({
        ...room, configSnapshot: {
          ...config, members: [{ localId: 'worker', name: '专员', role: '测试', model: unsafeModel }],
        },
      })).toBe(false);
    }
    expect(tableSchemas.rooms.is({ ...room, configSnapshot: { ...config, model: { model: 'no-channel' } } })).toBe(false);
    expect(tableSchemas.rooms.is({ ...room, budget: { ...budget, reminderMinutes: 61 } })).toBe(false);
  });

  it('只允许房间总预算使用零限额', () => {
    const room = fixtures.rooms;
    const unlimited = { ...budget, limit: 0 };
    expect(tableSchemas.rooms.is({ ...room, budget: unlimited })).toBe(true);
    expect(tableSchemas.agents.is({ ...fixtures.agents, budget: unlimited })).toBe(false);
    expect(tableSchemas.rooms.is({ ...room, configSnapshot: { ...room.configSnapshot, members: [
      { localId: 'worker', name: '专员', role: '测试', budget: unlimited },
    ] } })).toBe(false);
    for (const limit of [-1, 0.5, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      expect(tableSchemas.rooms.is({ ...room, budget: { ...budget, limit } })).toBe(false);
    }
  });

  it('阻止非 JSON 数据进入开放字段，包括循环引用、稀疏数组和非有限数', () => {
    const cyclic: Record<string, unknown> = {};
    cyclic['self'] = cyclic;
    const sparse: unknown[] = Array(2);
    for (const invalid of [cyclic, sparse, NaN, Infinity, new Date(now), { value: undefined }, new Map()]) {
      expect(tableSchemas.audit.is({ ...fixtures.audit, detail: { invalid } })).toBe(false);
    }
    const nested = { status: 'ok' };
    expect(tableSchemas.audit.is({ ...fixtures.audit, detail: { first: nested, second: nested } })).toBe(true);
  });

  it('成员档案禁止把活动、释放动作或模型凭据当成持久状态字段', () => {
    const row = fixtures.agents;
    expect(tableSchemas.agents.is({ ...row, status: 'released' })).toBe(false);
    expect(tableSchemas.agents.is({ ...row, status: 'running' })).toBe(false);
    expect(tableSchemas.agents.is({ ...row, activity: 'running' })).toBe(false);
    expect(tableSchemas.agents.is({ ...row, apiKey: 'test-key' })).toBe(false);
    expect(tableSchemas.agents.is({ ...row, lifecycle: 'temporary', inRoster: true })).toBe(false);
    expect(tableSchemas.agents.is({ ...row, lifecycle: 'temporary', inRoster: false })).toBe(true);
    expectTypeOf<RoomMemberView['activity']>().toEqualTypeOf<AgentActivity | undefined>();
    expectTypeOf<'released'>().not.toExtend<RoomMemberView['status']>();
  });

  it('八种消息类别依落点区分，派活版本和投递序号可独立校验', () => {
    expect(MESSAGE_KINDS).toEqual([
      'user_input', 'control', 'system_notice', 'question', 'notice', 'task_assign', 'task_report', 'node_result',
    ]);
    const row = fixtures.mailbox;
    for (const kind of ['user_input', 'control']) {
      expect(tableSchemas.mailbox.is({ ...row, kind })).toBe(false);
    }
    const assignment = { ...row, kind: 'task_assign', taskVersion: 5, payload: { isUpdate: true } };
    expect(tableSchemas.mailbox.is(assignment)).toBe(true);
    expect(tableSchemas.mailbox.is(omitField(assignment, 'taskVersion'))).toBe(false);
    expect(tableSchemas.mailbox.is(omitField(assignment, 'sequenceNo'))).toBe(false);
    expect(tableSchemas.mailbox.is({ ...assignment, sequenceNo: -1 })).toBe(false);
    const { messageId, roomId, from, content, status, idempotencyKey, attempt, createdAt } = row;
    const result = { messageId, roomId, from, content, status, idempotencyKey, attempt, createdAt, kind: 'node_result' };
    expect(tableSchemas.mailbox.is({ ...result, to: 'orchestrator' })).toBe(true);
    expect(tableSchemas.mailbox.is({ ...result, to: 'agent-root' })).toBe(false);
  });

  it('汇报索引引用原消息，已读状态成对保存，正文和返工请求留在消息中', () => {
    const report = fixtures.reports;
    expect(report.reportId).toBe(fixtures.mailbox.messageId);
    expect(tableSchemas.reports.is(omitField(report, 'readAt'))).toBe(false);
    expect(tableSchemas.reports.is({ ...report, content: '复制正文' })).toBe(false);
    expect(tableSchemas.reports.is({ ...report, reworkRequest: { reason: '复制请求' } })).toBe(false);
  });

  it('节点审批关联一项执行证据，计划审批可凭计划摘要单独记录', () => {
    const row = fixtures.approvals;
    const step = { ...omitField(row, 'taskId'), pipelineStepId: 'step-1' };
    expect(tableSchemas.approvals.is(step)).toBe(true);
    expect(tableSchemas.approvals.is({ ...row, pipelineStepId: 'step-1' })).toBe(false);
    expect(tableSchemas.approvals.is(omitField(row, 'attempt'))).toBe(false);
    expect(tableSchemas.approvals.is({ ...row, status: 'rejected' })).toBe(false);
    expect(tableSchemas.approvals.is({ ...row, status: 'rejected', comment: '需要补充证据' })).toBe(true);
    const plan = { ...omitField(omitField(row, 'attempt'), 'taskId'), gateType: 'plan_approval', subjectType: 'plan' };
    expect(tableSchemas.approvals.is(plan)).toBe(true);
    expect(tableSchemas.approvals.is({ ...plan, subjectType: 'agent' })).toBe(false);
  });

  it('房间、成员、运行及时间线视图可经 JSON 原样往返', () => {
    const view: RoomView = {
      roomId, mode: 'supervisor', status: 'active', title: '交付房间', lastEventSeq: 14,
      members: [{
        agentId, sessionId: 'session-worker', name: '专员', role: '交付', lifecycle: 'resident', inRoster: true,
        status: 'active', activity: 'waiting_input', provider: model.provider, model: model.model, exitGate: 'none',
      }],
      runs: [{
        runId, mode: 'supervisor', status: 'running', activeGateCount: 1,
        tasks: [{
          taskId, title: '验收单', status: 'awaiting_reply', attempt: 2, taskVersion: 5,
          pendingQuestionIds: ['message-question'], blockedByApprovalIds: ['approval-1'],
        }],
      }],
    };
    const event: RoomEventView = {
      eventSeq: 14, eventType: 'user_input', actor: 'user', sourceTable: 'session', sourceId: 'session-event',
      timestamp: now, originalMessageId: 'original', contentRef: 'original',
    };
    expect(roundTrip(view)).toEqual(view);
    expect(roundTrip(event)).toEqual(event);
  });
});
