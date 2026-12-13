import { useState } from 'react';
import { validatePipeline } from '../../src/topology';
import { PipelineProgress, StepInputs } from '../room-drawer/PipelineProgress';
import type { RoomMemberView, RoomReadView, RoomTrajectoryRef } from '../../src/contracts';
import type { JsonObject, JsonValue, PipelineDefinition, PipelineNode, PipelineRecord } from '../../src/types';
import { AgentTrajectory } from '../agent-detail/AgentTrajectory';
import { ModelFields, modelDraft, modelFromDraft, useModelCatalog } from '../agent-detail/ModelSettings';
import type { ModelDraft } from '../agent-detail/ModelSettings';
import { ToolFields, forbiddenTool, toolDraft, toolsFromDraft } from '../agent-detail/ToolSettings';
import type { ToolDraft } from '../agent-detail/ToolSettings';
import { roomErrorText, useRoomText } from '../room-client';
import type { RoomClient } from '../room-client';
import { ArtifactReference, taskStatusLabel } from '../room-drawer/TaskBoardTab';

const runStatuses = { pending: '待启动', running: '运行中', waiting_approval: '等待审批', needs_review: '待核验',
  completed: '已完成', failed: '失败', cancelled: '已终止', archived: '已归档' } as const;

interface PipelineSettingsProps {
  room: RoomReadView;
  client: RoomClient;
  readOnly: boolean;
  openTrajectory: (trajectory: RoomTrajectoryRef) => void;
}

interface StepDraft {
  key: number;
  nodeId: string;
  role: string;
  agentId: string;
  inputContract: string;
  outputContract: string;
  outputSchema: string;
  completionCriteria: string;
  model: ModelDraft;
  useTools: boolean;
  tools: ToolDraft;
  inputs: number[];
  reworkKey: number | undefined;
  maxReworks: string;
}

type Translate = ReturnType<typeof useRoomText>;
type Catalog = ReturnType<typeof useModelCatalog>;

export function isJsonObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function readJsonObject(text: string, error: string): JsonObject {
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw new Error(error); }
  if (!isJsonObject(value)) throw new Error(error);
  return value;
}

export function jsonText(value: JsonValue): string { return JSON.stringify(value, null, 2); }

function orderedNodes(pipeline: Readonly<PipelineRecord>): PipelineNode[] {
  const byId = new Map(pipeline.nodes.map(node => [node.nodeId, node]));
  try { return validatePipeline(pipeline).map(id => byId.get(id)!); }
  catch { return [...pipeline.nodes]; } // Keep incomplete legacy records visible.
}

function chain(steps: readonly StepDraft[]) {
  return steps.every((step, index) => index === 0 ? !step.inputs.length :
    step.inputs.length === 1 && step.inputs[0] === steps[index - 1]!.key);
}

function linkInOrder(steps: readonly StepDraft[]) {
  return steps.map((step, index) => ({ ...step, inputs: index ? [steps[index - 1]!.key] : [] }));
}

function ancestors(steps: readonly StepDraft[]) {
  const inputs = new Map(steps.map(step => [step.key, step.inputs]));
  return new Map(steps.map(step => {
    const upstream = new Set(step.inputs);
    for (const id of upstream) for (const parent of inputs.get(id) ?? []) upstream.add(parent);
    return [step.key, upstream];
  }));
}

function describeSteps(steps: readonly StepDraft[]) {
  if (chain(steps)) return steps.map(step => step.nodeId || '…').join(' → ');
  const names = new Map(steps.map(step => [step.key, step.nodeId || '…']));
  return steps.flatMap(step => step.inputs.map(id => `${names.get(id)} → ${names.get(step.key)}`)).join(' · ');
}

function freshStep(key: number, nodeId: string, previous?: StepDraft): StepDraft {
  return { key, nodeId, inputs: previous ? [previous.key] : [], role: '', agentId: '', inputContract: '{}', outputContract: '{}', outputSchema: '',
    completionCriteria: '', model: modelDraft(), useTools: false, tools: toolDraft(), reworkKey: undefined, maxReworks: '' };
}

function editSteps(pipeline?: Readonly<PipelineRecord>): StepDraft[] {
  if (!pipeline) return [];
  const nodes = orderedNodes(pipeline);
  const keys = new Map(nodes.map((node, index) => [node.nodeId, index]));
  return nodes.map((node, index) => ({
    key: index, nodeId: node.nodeId, role: node.role, agentId: pipeline.agentBindings[node.nodeId] ?? '',
    inputs: pipeline.edges.filter(edge => edge.to === node.nodeId).flatMap(edge => keys.get(edge.from) ?? []).sort((a, b) => a - b),
    inputContract: jsonText(node.inputContract), outputContract: jsonText(node.outputContract),
    outputSchema: node.outputSchema ? jsonText(node.outputSchema) : '', completionCriteria: node.completionCriteria,
    model: modelDraft(node.model), useTools: node.tools !== undefined, tools: toolDraft(node.tools),
    reworkKey: node.reworkTo === undefined ? undefined : keys.get(node.reworkTo), maxReworks: node.maxReworks?.toString() ?? '',
  }));
}

function definitionFromSteps(steps: readonly StepDraft[], members: readonly RoomMemberView[], catalog: Catalog, t: Translate): PipelineDefinition {
  if (!steps.length) throw new Error(t('请添加至少一道工序'));
  const nodes: PipelineNode[] = [];
  const bindings: [string, string][] = [];
  const positions = new Map(steps.map(step => [step.key, step.nodeId.trim()]));
  const usedIds = new Set<string>();
  for (const step of steps) {
    const nodeId = step.nodeId.trim();
    const role = step.role.trim();
    const completionCriteria = step.completionCriteria.trim();
    if (!nodeId || !role || !completionCriteria) throw new Error(t('请填写工序编号、角色和完成判定'));
    const member = members.find(item => item.agentId === step.agentId);
    if (!member || member.role !== role) throw new Error(`${nodeId} · ${t('请选择角色匹配的常驻执行成员')}`);
    if (usedIds.has(nodeId)) throw new Error(`${nodeId} · ${t('工序编号必须唯一')}`);
    const reworkTo = step.reworkKey === undefined ? undefined : positions.get(step.reworkKey);
    if (step.reworkKey !== undefined && !reworkTo) throw new Error(`${nodeId} · ${t('返工目标必须是祖先工序')}`);
    const model = modelFromDraft(step.model, catalog.models);
    if (step.model.key && !model) throw new Error(`${nodeId} · ${t('模型或模型参数不可用')}`);
    const badTool = step.useTools && forbiddenTool(step.tools, false);
    if (badTool) throw new Error(`${nodeId} · ${t('房间禁止的原生工具')} ${badTool}`);
    const maxReworks = step.maxReworks === '' ? undefined : Number(step.maxReworks);
    if (maxReworks !== undefined && (!Number.isInteger(maxReworks) || maxReworks < 1 || maxReworks > 5)) {
      throw new Error(`${nodeId} · ${t('最大返工次数必须在 1–5 之间')}`);
    }
    const contractError = `${nodeId} · ${t('工序契约必须是 JSON 对象')}`;
    nodes.push({ nodeId, role, completionCriteria,
      inputContract: readJsonObject(step.inputContract, contractError), outputContract: readJsonObject(step.outputContract, contractError),
      ...(step.outputSchema.trim() ? { outputSchema: readJsonObject(step.outputSchema, contractError) } : {}),
      ...(step.useTools ? { tools: toolsFromDraft(step.tools) } : {}), ...(model ? { model } : {}),
      ...(reworkTo ? { reworkTo } : {}), ...(maxReworks === undefined ? {} : { maxReworks }) });
    usedIds.add(nodeId);
    bindings.push([nodeId, member.agentId]);
  }
  const edges = steps.flatMap(step => step.inputs.map(id => ({ from: positions.get(id)!, to: positions.get(step.key)! })));
  const definition = { nodes, edges, agentBindings: Object.fromEntries(bindings) };
  validateDraft(definition, t);
  return definition;
}

export function validateDraft(definition: Omit<Parameters<typeof validatePipeline>[0], 'pipelineId'>, t: Translate) {
  try { validatePipeline({ ...definition, pipelineId: 'preview' }); }
  catch (error) {
    throw new Error(`${t('请将所有工序连成一个无环图，返工目标必须是祖先工序。')} ${roomErrorText(error)}`);
  }
}

interface StepFieldsProps {
  value: StepDraft;
  priorSteps: readonly StepDraft[];
  members: readonly RoomMemberView[];
  catalog: Catalog;
  disabled: boolean;
  onChange: (change: Partial<StepDraft>) => void;
}

function StepFields({ value, priorSteps, members, catalog, disabled, onChange }: StepFieldsProps) {
  const t = useRoomText();
  const hasMember = members.some(member => member.agentId === value.agentId);
  const hasReworkTarget = priorSteps.some(step => step.key === value.reworkKey);
  return <>
    <label>{t('工序编号')} <input value={value.nodeId} required onChange={event => onChange({ nodeId: event.target.value })} /></label>
    <label>{t('绑定成员')}
      <select value={value.agentId} required onChange={event => {
        const agentId = event.target.value;
        const role = members.find(item => item.agentId === agentId)?.role ?? value.role;
        onChange({ agentId, role });
      }}>
        <option value="">{t('选择常驻成员')}</option>
        {members.map(member => <option key={member.agentId} value={member.agentId}>{member.name} · {member.role}</option>)}
        {value.agentId && !hasMember && <option value={value.agentId} disabled>{value.agentId} · {t('成员不可用')}</option>}
      </select>
    </label>
    <label>{t('角色')} <input value={value.role} required onChange={event => onChange({ role: event.target.value })} /></label>
    <label>{t('输入契约（JSON）')} <textarea rows={3} value={value.inputContract} required onChange={event => onChange({ inputContract: event.target.value })} /></label>
    <label>{t('输出契约（JSON）')} <textarea rows={3} value={value.outputContract} required onChange={event => onChange({ outputContract: event.target.value })} /></label>
    <label>{t('产物 Schema（JSON，可选）')} <textarea rows={3} value={value.outputSchema} onChange={event => onChange({ outputSchema: event.target.value })} /></label>
    <label>{t('完成判定')} <textarea rows={2} value={value.completionCriteria} required onChange={event => onChange({ completionCriteria: event.target.value })} /></label>
    <ModelFields catalog={catalog} value={value.model} optional disabled={disabled} onChange={model => onChange({ model })} />
    <label><input type="checkbox" checked={value.useTools} onChange={event => onChange({ useTools: event.target.checked })} /> {t('配置工序工具')}</label>
    {value.useTools && <ToolFields value={value.tools} disabled={disabled} onChange={tools => onChange({ tools })} />}
    <label>{t('返工目标')}
      <select value={value.reworkKey ?? ''} onChange={event => onChange({ reworkKey: event.target.value ? Number(event.target.value) : undefined })}>
        <option value="">{t('从当前工序返工')}</option>
        {!hasReworkTarget && value.reworkKey !== undefined && <option value={value.reworkKey} disabled>{t('返工目标必须是祖先工序')}</option>}
        {priorSteps.map(step => <option value={step.key} key={step.key}>{step.nodeId}</option>)}
      </select>
    </label>
    <label>{t('最大返工次数')} <input type="number" min={1} max={5} step={1} value={value.maxReworks}
      onChange={event => onChange({ maxReworks: event.target.value })} /></label>
  </>;
}

function PipelineEditor({ pipeline, room, client, readOnly, onSaved }: Omit<PipelineSettingsProps, 'openTrajectory'> & {
  pipeline: Readonly<PipelineRecord> | undefined;
  onSaved: (pipelineId?: string) => void;
}) {
  const t = useRoomText();
  const catalog = useModelCatalog(client);
  const [steps, setSteps] = useState(() => editSteps(pipeline));
  const [params, setParams] = useState('{}');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [pending, setPending] = useState(false);
  const members = room.members.filter(member => member.lifecycle === 'resident' && member.inRoster && member.status === 'active');
  const dirty = JSON.stringify(steps) !== JSON.stringify(editSteps(pipeline));
  const upstream = ancestors(steps);
  const linear = chain(steps);
  const targets = new Set(pipeline?.edges.map(edge => edge.to));
  const requiredNames = [...new Set(pipeline?.nodes.flatMap(node => {
    const required = node.inputContract.required;
    return targets.has(node.nodeId) || !Array.isArray(required) ? [] : required.filter((name): name is string => typeof name === 'string');
  }))];

  function move(index: number, direction: -1 | 1) {
    setSteps(current => {
      const copy = [...current];
      const other = index + direction;
      [copy[index], copy[other]] = [copy[other]!, copy[index]!];
      return chain(current) ? linkInOrder(copy) : copy;
    });
  }

  async function submit(type: 'save' | 'start') {
    if (readOnly || pending) return;
    setPending(true);
    setError('');
    setNotice('');
    try {
      if (type === 'save') {
        const definition = definitionFromSteps(steps, members, catalog, t);
        const saved = await client.action({ type: 'savePipeline', definition });
        const result = isJsonObject(saved) && isJsonObject(saved.pipeline) ? saved.pipeline : undefined;
        onSaved(typeof result?.pipelineId === 'string' ? result.pipelineId : undefined);
      } else if (pipeline && !dirty) {
        const input = readJsonObject(params, t('启动参数必须是 JSON 对象'));
        const missing = requiredNames.filter(name => !Object.hasOwn(input, name));
        if (missing.length) throw new Error(`${t('缺少启动参数')} ${missing.join(', ')}`);
        const started = await client.action({ type: 'startPipeline', pipelineId: pipeline.pipelineId, params: input });
        setNotice(`${t('已启动流水线')}${isJsonObject(started) && typeof started.runId === 'string' ? ` · ${started.runId}` : ''}`);
      }
    } catch (reason) {
      setError(roomErrorText(reason));
    } finally {
      setPending(false);
    }
  }

  return <>
    {error && <p role="alert">{error}</p>}
    {notice && <p role="status">{notice}</p>}
    {steps.length > 0 && <p aria-label={t('工序依赖')}>{describeSteps(steps)}</p>}
    {!readOnly && <p>{t('新增工序默认接在末尾。取消所有上游可设为起点，选择多个上游则等待全部输入放行。')}</p>}
    {!readOnly && steps.length > 1 && <p>{t(linear ? '单链模式下移动工序会重连上下游。' : '分支模式下移动工序只改变显示顺序。')}</p>}
    <form noValidate onSubmit={event => { event.preventDefault(); void submit('save'); }}>
      <fieldset disabled={pending || readOnly}>
        {steps.map((step, index) => <details key={step.key} open={steps.length === 1 || undefined}>
          <summary>{t('工序')} {step.nodeId || index + 1}{step.role && ` · ${step.role}`}</summary>
          {steps.length > 1 && <fieldset>
            <legend>{t('直接上游')} · {t(!step.inputs.length ? '起点' : step.inputs.length > 1 ? '合流' : '单个输入')}</legend>
            {steps.filter(row => row.key !== step.key).map(row => <label key={row.key}>
              <input type="checkbox" checked={step.inputs.includes(row.key)}
                disabled={!step.inputs.includes(row.key) && upstream.get(row.key)?.has(step.key)}
                onChange={event => {
                  const checked = event.target.checked;
                  setSteps(current => current.map(item => item.key !== step.key ? item : { ...item,
                    inputs: current.filter(other => other.key === row.key ? checked : item.inputs.includes(other.key)).map(other => other.key),
                  }));
                }} /> {t('上游工序')} {row.nodeId || '…'}
            </label>)}
          </fieldset>}
          <StepFields value={step} priorSteps={steps.filter(row => upstream.get(step.key)?.has(row.key))} disabled={pending || readOnly} members={members} catalog={catalog}
            onChange={change => setSteps(current => current.map(row => row.key === step.key ? { ...row, ...change } : row))} />
          {!readOnly && <>
            <button type="button" disabled={index === 0} onClick={() => move(index, -1)}>{t('上移工序')}</button>
            <button type="button" disabled={index === steps.length - 1} onClick={() => move(index, 1)}>{t('下移工序')}</button>
            <button type="button" onClick={() => setSteps(current => {
              const remaining = current.filter(row => row.key !== step.key).map(row => ({ ...row,
                inputs: row.inputs.filter(key => key !== step.key), reworkKey: row.reworkKey === step.key ? undefined : row.reworkKey }));
              return chain(current) ? linkInOrder(remaining) : remaining;
            })}>{t('移除工序')}</button>
          </>}
        </details>)}
        {!readOnly && <>
          <button type="button" onClick={() => setSteps(current => {
            let next = Math.max(-1, ...current.map(row => row.key)) + 1;
            while (current.some(row => row.nodeId === `step-${next + 1}`)) next++;
            return [...current, freshStep(next, `step-${next + 1}`, current.at(-1))];
          })}>{t('添加工序')}</button>
          <button type="submit" disabled={!dirty || !steps.length}>{t('保存流水线定义')}</button>
        </>}
      </fieldset>
    </form>
    {pipeline && !readOnly && <form onSubmit={event => { event.preventDefault(); void submit('start'); }}>
      <label>{t('启动参数（JSON）')} <textarea rows={4} value={params} onChange={event => setParams(event.target.value)} disabled={pending} required /></label>
      {!!requiredNames.length && <p>{t('必填参数')} {requiredNames.join(', ')}</p>}
      {dirty && <p>{t('保存工序更改后即可启动')}</p>}
      <button type="submit" disabled={pending || dirty}>{t('启动流水线')}</button>
    </form>}
  </>;
}

export function PipelineSettings({ room, client, readOnly, openTrajectory }: PipelineSettingsProps) {
  const t = useRoomText();
  const [selection, setSelection] = useState<string>();
  const [notice, setNotice] = useState('');
  const pipeline = selection === '' ? undefined : (room.pipelines.find(row => row.pipelineId === selection) ?? room.pipelines.at(-1));
  const runs = room.runs.filter(run => run.mode === 'pipeline').sort((a, b) => (b.startedAt ?? b.updatedAt) - (a.startedAt ?? a.updatedAt));
  return <section className="rm-pipeline-settings">
    <h3>{t('流水线定义')}</h3>
    <label>{t('房间流水线版本')}
      <select value={pipeline?.pipelineId ?? ''} onChange={event => setSelection(event.target.value)} disabled={!room.pipelines.length}>
        <option value="" disabled={readOnly}>{t('新建流水线定义')}</option>
        {room.pipelines.map((row, index) => <option value={row.pipelineId} key={row.pipelineId}>
          {index + 1} · {describeSteps(editSteps(row))}
        </option>)}
      </select>
    </label>
    {notice && <p role="status">{notice}</p>}
    {!pipeline && readOnly ? <p>{t('还没有流水线定义')}</p> :
      <PipelineEditor key={pipeline?.pipelineId ?? 'new'} room={room} client={client} pipeline={pipeline} readOnly={readOnly}
        onSaved={id => { setSelection(id); setNotice(t('已保存新的流水线定义')); }} />}
    <h3>{t('流水线运行历史')}</h3>
    {!runs.length && <p>{t('还没有流水线运行')}</p>}
    {runs.map(run => <details key={run.runId}>
      <summary>{t(runStatuses[run.status])} · {run.runId}{run.startedAt !== undefined && ` · ${new Date(run.startedAt).toLocaleString()}`}</summary>
      {run.pipelineRun && <>
        <p>{t('流水线定义')} <code>{run.pipelineRun.pipelineId}</code></p>
        <pre className="rm-settings-text" aria-label={t('启动参数（JSON）')}>{jsonText(run.pipelineRun.params)}</pre>
      </>}
      <PipelineProgress run={run} />
      <ol>
        {run.pipelineSteps?.map(step => <li key={step.stepRunId}>
          <StepInputs step={step} />
          <h4>{step.nodeId} · {t(taskStatusLabel(step.status))}{step.waitingForApproval && ` · ${t('等待审批')}`}</h4>
          <p>{t('执行次数')} {step.attempt} · {t('重试次数')} {step.retryCount} · {t('返工次数')} {step.reworkCount}</p>
          {step.assignee && <p>{step.assignee.name}</p>}
          {step.definition?.reworkTo && <p>{t('返工目标')} {step.definition.reworkTo}</p>}
          {step.reviewReason && <p>{step.reviewReason}</p>}
          {!!step.artifacts.length && <ul aria-label={t('工序产物')}>
            {step.artifacts.map(artifact => <li key={JSON.stringify([artifact.execution.attempt, artifact.kind, artifact.ref])}>
              {t('执行次数')} {artifact.execution.attempt} · {artifact.kind === 'manifest' ? 'manifest.json' : artifact.role ?? t('产物')}{' '}
              <ArtifactReference path={artifact.ref} />
            </li>)}
          </ul>}
          {step.trajectory && <AgentTrajectory trajectory={step.trajectory} openTrajectory={openTrajectory} />}
        </li>)}
      </ol>
    </details>)}
  </section>;
}
