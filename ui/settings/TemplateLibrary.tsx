import { useEffect, useRef, useState } from 'react';
import type { RoomAction, RoomReadView, RoomTemplateKind } from '../../src/contracts';
import type { AgentRecord, JsonObject, JsonValue } from '../../src/types';
import { ToolFields, forbiddenTool, toolDraft, toolsFromDraft } from '../agent-detail/ToolSettings';
import { roomErrorText, useRoomText } from '../room-client';
import type { RoomClient } from '../room-client';
import { SkillPicker, readSkillNames } from '../skills';
import { isJsonObject, jsonText, readJsonObject, validateDraft } from './PipelineSettings';
import { downloadTemplates, kinds, previewFile, TemplateImportPreview } from './TemplateTransfer';
import type { ImportPreview } from './TemplateTransfer';

type Preset = { id: string; name: string };
type PluginConfig = { presetId: string; tools?: AgentRecord['tools']; skills?: string[] };

interface TemplateEntry extends JsonObject {
  kind: RoomTemplateKind;
  templateId: string;
  name: string;
  version: number;
  source: 'builtin' | 'workspace';
}

interface TemplateLibraryProps { client: RoomClient; room: RoomReadView; readOnly: boolean }
interface Draft { kind: RoomTemplateKind; templateId: string; name: string; body: string; version?: number }
type Confirmation = { action: RoomAction; prompt: string; preview?: JsonObject };

function isTemplate(value: JsonValue): value is TemplateEntry {
  return isJsonObject(value) && typeof value.templateId === 'string' && typeof value.name === 'string' &&
    typeof value.version === 'number' && (value.source === 'builtin' || value.source === 'workspace') &&
    (value.kind === 'role' || value.kind === 'organization' || value.kind === 'pipeline' ||
      (value.kind === 'plugin' && value.source === 'workspace' && typeof value.presetId === 'string'));
}

function templateBody(entry: TemplateEntry): JsonObject {
  const { kind: _kind, templateId: _id, name: _name, source: _source, version: _version, ...body } = entry;
  return body;
}

function newDraft(kind: RoomTemplateKind): Draft {
  if (kind === 'plugin') return { kind, templateId: '', name: '', body: jsonText({ presetId: '' }) };
  const body = kind === 'role' ? { role: { role: '', rolePrompt: '' } } : kind === 'organization'
    ? { members: [{ localId: 'root', name: '', roleTemplateId: '' }] }
    : { definition: { nodes: [{ nodeId: 'step-1', role: '', inputContract: {}, outputContract: {}, completionCriteria: '' }], edges: [] } };
  return { kind, templateId: '', name: '', body: jsonText(body) };
}

function editableRoleSkills(draft: Draft | undefined) {
  if (draft?.kind !== 'role') return;
  try {
    const body = readJsonObject(draft.body, '');
    if (!isJsonObject(body.role)) return;
    const skills = body.role.skills === undefined ? [] : readSkillNames(body.role.skills);
    if (skills) return { body, role: body.role, skills };
  } catch {
    // 保留尚未写完的 JSON，由保存时的校验反馈具体错误。
  }
}

function pipelineNodes(definition: JsonValue | undefined): { nodeId: string; role: string; reworkTo?: string }[] {
  return isJsonObject(definition) && Array.isArray(definition.nodes) ? definition.nodes.flatMap(node => {
    if (!isJsonObject(node) || typeof node.nodeId !== 'string' || typeof node.role !== 'string') return [];
    return [{ nodeId: node.nodeId, role: node.role, ...(typeof node.reworkTo === 'string' ? { reworkTo: node.reworkTo } : {}) }];
  }) : [];
}

function templateGraph(definition: JsonValue | undefined) {
  const nodes = pipelineNodes(definition);
  if (!isJsonObject(definition) || !Array.isArray(definition.nodes) || !Array.isArray(definition.edges) ||
      !nodes.length || definition.nodes.length !== nodes.length || definition.nodes.some(node => !isJsonObject(node) ||
        (node.reworkTo !== undefined && typeof node.reworkTo !== 'string'))) return;
  const edges: { from: string; to: string }[] = [];
  for (const edge of definition.edges) {
    if (!isJsonObject(edge) || typeof edge.from !== 'string' || typeof edge.to !== 'string') return;
    edges.push({ from: edge.from, to: edge.to });
  }
  return { nodes, edges, agentBindings: Object.fromEntries(nodes.map(node => [node.nodeId, node.role])) };
}

function TemplateGraphPreview({ body }: { body: string }) {
  const t = useRoomText();
  let graph;
  try { graph = templateGraph(readJsonObject(body, '').definition); } catch { return null; }
  if (!graph) return null;
  return <ul aria-label={t('工序依赖')}>{graph.nodes.map((node, index) => {
    const inputs = graph.edges.filter(edge => edge.to === node.nodeId).map(edge => edge.from);
    return <li key={index}>{inputs.length ? `${inputs.join(' + ')} → ` : `${t('起点')} · `}{node.nodeId}
      {node.reworkTo && ` · ${t('返工目标')} ${node.reworkTo}`}</li>;
  })}</ul>;
}

export function TemplateLibrary({ client, room, readOnly }: TemplateLibraryProps) {
  const t = useRoomText();
  const [entries, setEntries] = useState<TemplateEntry[]>();
  const [queryError, setQueryError] = useState('');
  const [version, setVersion] = useState(0);
  const [kind, setKind] = useState<RoomTemplateKind>('role');
  const [draft, setDraft] = useState<Draft>();
  const [snapshot, setSnapshot] = useState<{ templateId: string; name: string }>();
  const [reselection, setReselection] = useState<{ entry: TemplateEntry; bindings: Record<string, string> }>();
  const [confirmation, setConfirmation] = useState<Confirmation>();
  const [preview, setPreview] = useState<ImportPreview>();
  const [pending, setPending] = useState(false);
  const locked = pending || !!confirmation || !!preview;
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');
  const roleSkills = editableRoleSkills(draft);
  const [presets, setPresets] = useState<Preset[]>();
  const [presetError, setPresetError] = useState('');
  const [retry, setRetry] = useState(0);
  const [presetId, setPresetId] = useState('');
  const [pluginTools, setPluginTools] = useState<ReturnType<typeof toolDraft>>();
  const [pluginSkills, setPluginSkills] = useState<string[]>();
  const hasPreset = presets?.some(item => item.id === presetId);

  useEffect(() => {
    if (draft?.kind !== 'plugin' || readOnly) return;
    let active = true;
    setPresetError('');
    setPresets(undefined);
    void client.query({ type: 'presets' }).then(value => {
      if (!active) return;
      if (!Array.isArray(value)) throw new Error(t('预设目录暂不可用'));
      setPresets(value.flatMap(item => isJsonObject(item) && typeof item.id === 'string' && typeof item.name === 'string'
        ? [{ id: item.id, name: item.name }] : []));
    }).catch((reason: unknown) => {
      if (active) setPresetError(roomErrorText(reason));
    });
    return () => { active = false; };
  }, [client, draft?.kind, readOnly, retry, t]);

  useEffect(() => {
    let active = true;
    void client.query({ type: 'templates' }).then(value => {
      if (!active) return;
      if (!Array.isArray(value)) throw new Error(t('模板目录暂不可用'));
      setEntries(value.filter(isTemplate));
      setQueryError('');
    }).catch((reason: unknown) => {
      if (active) setQueryError(roomErrorText(reason));
    });
    return () => { active = false; };
  }, [client, version, t]);

  function openEditor(value?: Draft) {
    if (value?.kind === 'plugin') {
      const config = JSON.parse(value.body) as PluginConfig;
      setPresetId(config.presetId);
      setPluginTools(config.tools === undefined ? undefined : toolDraft(config.tools));
      setPluginSkills(config.skills);
    }
    setDraft(value);
    setSnapshot(undefined);
    setReselection(undefined);
    setConfirmation(undefined);
    setError('');
    setStatus('');
  }

  const previewGeneration = useRef(0);
  useEffect(() => {
    previewGeneration.current++;
    setPreview(undefined);
  }, [client, readOnly]);

  async function transfer(work: () => Promise<void>) {
    if (pending) return;
    setError('');
    setStatus('');
    setPending(true);
    try {
      await work();
    } catch (reason) {
      setError(roomErrorText(reason, t));
    } finally {
      setPending(false);
    }
  }

  function closePreview() {
    setPreview(undefined);
    setError('');
    setVersion(current => current + 1);
  }

  async function apply(action: RoomAction) {
    if (pending || readOnly) return;
    setPending(true);
    setError('');
    try {
      await client.action(action);
      openEditor();
      setVersion(current => current + 1);
      setStatus(t('已更新模板设置'));
    } catch (reason) {
      setError(roomErrorText(reason));
    } finally {
      setPending(false);
    }
  }

  function saveDraft() {
    if (!draft || readOnly || pending) return;
    try {
      const metadata = { templateId: draft.templateId.trim(), name: draft.name.trim(), kind: draft.kind };
      if (!metadata.templateId || !metadata.name) throw new Error(t('请填写模板标识和名称'));
      const body = draft.kind === 'plugin' ? {} as JsonObject : readJsonObject(draft.body, t('模板配置必须是 JSON 对象'));
      if (draft.kind === 'plugin') {
        if (!hasPreset) throw new Error(t('请选择可用的 DSH 预设'));
        body.presetId = presetId;
        if (pluginTools) {
          const forbidden = forbiddenTool(pluginTools, false);
          if (forbidden) throw new Error(`${t('成员不可使用此工具')} · ${forbidden}`);
          body.tools = toolsFromDraft(pluginTools);
        }
        if (pluginSkills !== undefined) body.skills = pluginSkills;
      }
      if (draft.kind === 'role') {
        if (!isJsonObject(body.role)) throw new Error(t('角色模板必须包含 role 对象'));
        if (body.role.skills !== undefined && !readSkillNames(body.role.skills)) {
          throw new Error(t('role.skills 必须是非空技能名组成的数组'));
        }
      }
      const input: JsonObject = { ...body, ...metadata };
      const editVersion = draft.version === undefined ? {} : { expectedVersion: draft.version };
      if (draft.kind === 'pipeline') {
        const graph = templateGraph(input.definition);
        if (!graph) throw new Error(t('请检查流水线节点和连线格式。'));
        validateDraft(graph, t);
        setConfirmation({ action: { type: 'confirmTemplate', input, confirmed: true, ...editVersion },
          prompt: t('确认保存流水线模板草案'), preview: input });
        setError('');
      } else {
        void apply({ type: 'saveTemplate', input, ...editVersion });
      }
    } catch (reason) {
      setError(roomErrorText(reason));
    }
  }

  function prepareSnapshot() {
    if (!snapshot || readOnly) return;
    const templateId = snapshot.templateId.trim();
    const name = snapshot.name.trim();
    if (!templateId || !name) return;
    const existing = entries?.find(entry => entry.kind === 'organization' && entry.templateId === templateId);
    if (existing?.source === 'builtin') {
      setError(t('内置模板为只读资源'));
      return;
    }
    setConfirmation({ action: { type: 'saveOrganization', templateId, name, ...(existing ? { expectedVersion: existing.version } : {}) },
      prompt: existing ? t('确认用当前房间更新此组织模板') : t('确认保存当前房间组织快照'), preview: { templateId, name } });
    setError('');
  }

  function prepareReselection() {
    if (!reselection || readOnly) return;
    const { entry, bindings } = reselection;
    const selection = entry.kind === 'pipeline'
      ? { pipelineTemplateId: entry.templateId, ...(Object.keys(bindings).length ? { agentBindings: bindings } : {}) }
      : { organizationTemplateId: entry.templateId };
    setConfirmation({ action: { type: 'reselectTemplates', selection }, prompt: t('确认复制此模板到房间快照'),
      preview: { name: entry.name, version: entry.version, ...selection } });
    setError('');
  }

  return <section className="rm-template-library">
    <h3>{t('模板库')}</h3>
    <label>{t('模板类型')}
      <select value={kind} onChange={event => { setKind(event.target.value as RoomTemplateKind); openEditor(); }} disabled={locked}>
        {Object.entries(kinds).map(([value, label]) => <option key={value} value={value}>{t(label)}</option>)}
      </select>
    </label>
    {!readOnly && <button type="button" disabled={locked} onClick={() => openEditor(newDraft(kind))}>{t('新建用户模板')}</button>}
    {!readOnly && kind === 'organization' && <button type="button" disabled={locked} onClick={() => {
      openEditor(); setSnapshot({ templateId: '', name: room.title });
    }}>{t('保存当前房间组织快照')}</button>}
    <button type="button" disabled={locked || !entries?.some(entry => entry.source === 'workspace')}
      onClick={() => void transfer(() => downloadTemplates(client, t))}>{t('导出全部用户模板 JSON')}</button>
    {!readOnly && <label>{t('导入模板 JSON')}
      <input type="file" accept=".json,application/json" disabled={locked || !!draft || !!snapshot || !!reselection}
        onChange={event => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = '';
          if (!file) return;
          const generation = previewGeneration.current;
          void transfer(async () => {
            const result = await previewFile(file, client, t);
            if (generation === previewGeneration.current) setPreview(result);
          });
        }} />
    </label>}
    {!readOnly && preview && <TemplateImportPreview preview={preview} pending={pending} onCancel={closePreview}
      onConfirm={replace => void transfer(async () => {
        const result = await client.action({ type: 'importTemplates', bundle: preview.bundle,
          fingerprint: preview.fingerprint, confirmed: true, replace });
        closePreview();
        if (!isJsonObject(result) || typeof result.written !== 'number' || typeof result.skipped !== 'number') {
          throw new Error(t('无法读取模板导入结果'));
        }
        setStatus(`${t('已写入')} ${result.written} · ${t('已跳过')} ${result.skipped}`);
      })} />}
    {!entries && !queryError && <p role="status">{t('正在读取模板库')}</p>}
    {queryError && <p role="alert">{queryError} <button type="button" onClick={() => setVersion(current => current + 1)}>{t('重试')}</button></p>}
    {error && <p role="alert">{error}</p>}
    {status && <p role="status">{status}</p>}
    {entries?.filter(entry => entry.kind === kind).map(entry => <details key={entry.templateId}>
      <summary>{entry.name} · {t(entry.source === 'builtin' ? '内置只读' : '工作区模板')} · v{entry.version}</summary>
      <p><code>{entry.templateId}</code></p>
      <pre className="rm-settings-text">{jsonText(templateBody(entry))}</pre>
      {entry.source === 'workspace' && <button type="button" disabled={locked}
        onClick={() => void transfer(() => downloadTemplates(client, t, { kind, templateId: entry.templateId }))}>
        {t('导出模板 JSON')}
      </button>}
      {!readOnly && entry.source === 'workspace' && <>
        <button type="button" disabled={locked} onClick={() => openEditor({
          kind, templateId: entry.templateId, name: entry.name, version: entry.version, body: jsonText(templateBody(entry)),
        })}>{t('编辑模板')}</button>
        <button type="button" disabled={locked} onClick={() => {
          openEditor();
          setConfirmation({ action: { type: 'deleteTemplate', kind, templateId: entry.templateId, expectedVersion: entry.version },
            prompt: t('确认删除用户模板'), preview: { name: entry.name, version: entry.version } });
        }}>{t('删除模板')}</button>
      </>}
      {!readOnly && (kind === 'organization' || (kind === 'pipeline' && room.mode === 'pipeline')) &&
        <button type="button" disabled={locked} onClick={() => { openEditor(); setReselection({ entry, bindings: {} }); }}>
          {t('重选模板')}
        </button>}
    </details>)}
    {!readOnly && draft && <form onSubmit={event => { event.preventDefault(); saveDraft(); }}>
      <fieldset disabled={locked}>
        <legend>{t(draft.version === undefined ? '新建用户模板' : '编辑模板')}</legend>
        <label>{t('模板标识')}
          <input required readOnly={draft.version !== undefined} value={draft.templateId} onChange={event => setDraft({ ...draft, templateId: event.target.value })} />
        </label>
        <label>{t('模板名称')} <input required value={draft.name} onChange={event => setDraft({ ...draft, name: event.target.value })} /></label>
        {draft.kind === 'plugin' ? <>
          <label>{t('DSH 预设')} <select required value={presetId} disabled={!presets?.length}
            onChange={event => setPresetId(event.target.value)}>
            <option value="">{t('请选择预设')}</option>
            {presetId && !hasPreset && <option disabled value={presetId}>{presetId} · {t('不可用')}</option>}
            {presets?.map(item => <option key={item.id} value={item.id}>{item.name} · {item.id}</option>)}
          </select></label>
          {presetError || presets?.length === 0 ? <p role="alert">{presetError || t('没有可用的 DSH 预设')}
            <button type="button" onClick={() => setRetry(current => current + 1)}>{t('重试')}</button>
          </p> : !presets ? <p role="status">{t('正在读取预设')}</p>
            : presetId && !hasPreset && <p role="alert">{t('原预设已不可用，请重新选择。')}</p>}
          <p className="rm-muted">{t('未覆盖的项目沿用角色模板。覆盖后保留空技能列表可禁用全部技能。')}</p>
          <label><input type="checkbox" checked={!!pluginTools}
            onChange={event => setPluginTools(event.target.checked ? toolDraft() : undefined)} />{t('覆盖角色工具')}</label>
          {pluginTools && <ToolFields value={pluginTools} onChange={setPluginTools} disabled={pending} />}
          <label><input type="checkbox" checked={pluginSkills !== undefined}
            onChange={event => setPluginSkills(event.target.checked ? [] : undefined)} />{t('覆盖角色技能')}</label>
          {pluginSkills && <SkillPicker client={client} value={pluginSkills} onChange={setPluginSkills} />}
        </> : <label>{t('模板配置（JSON）')} <textarea required rows={8} value={draft.body} onChange={event => setDraft({ ...draft, body: event.target.value })} /></label>}
        {roleSkills && <SkillPicker client={client} value={roleSkills.skills} onChange={skills => {
          setDraft({ ...draft, body: jsonText({ ...roleSkills.body, role: { ...roleSkills.role, skills } }) });
        }} />}
        {draft.kind === 'pipeline' && <>
          <p>{t('可粘贴与 Agent 讨论得到的草案，工序角色填写角色模板标识。')}</p>
          <p>{t('同一 from 可分叉，同一 to 可合流。合流会等待所有直接上游。')}</p>
          <TemplateGraphPreview body={draft.body} />
        </>}
        <button type="submit" disabled={draft.kind === 'plugin' && !hasPreset}>{t(draft.kind === 'pipeline' ? '预览模板草案' : '保存用户模板')}</button>
        <button type="button" onClick={() => openEditor()}>{t('取消')}</button>
      </fieldset>
    </form>}
    {!readOnly && snapshot && <form onSubmit={event => { event.preventDefault(); prepareSnapshot(); }}>
      <fieldset disabled={locked}>
        <legend>{t('保存当前房间组织快照')}</legend>
        <label>{t('模板标识')} <input required value={snapshot.templateId} onChange={event => setSnapshot({ ...snapshot, templateId: event.target.value })} /></label>
        <label>{t('模板名称')} <input required value={snapshot.name} onChange={event => setSnapshot({ ...snapshot, name: event.target.value })} /></label>
        <button type="submit">{t('预览快照保存')}</button> <button type="button" onClick={() => openEditor()}>{t('取消')}</button>
      </fieldset>
    </form>}
    {!readOnly && reselection && <form onSubmit={event => { event.preventDefault(); prepareReselection(); }}>
      <fieldset disabled={locked}>
        <legend>{t('重选模板')} · {reselection.entry.name}</legend>
        {reselection.entry.kind === 'pipeline' && pipelineNodes(reselection.entry.definition).map(node => {
          const roleTemplate = entries?.find(entry => entry.kind === 'role' && entry.templateId === node.role);
          const role = isJsonObject(roleTemplate?.role) ? roleTemplate.role.role : undefined;
          const members = room.members.filter(member => member.inRoster && member.status === 'active' &&
            (typeof role !== 'string' || member.role === role));
          return <label key={node.nodeId}>{node.nodeId} · {t('绑定成员')}
            <select value={Object.hasOwn(reselection.bindings, node.nodeId) ? reselection.bindings[node.nodeId] : ''} onChange={event => {
              const bindings = { ...reselection.bindings, [node.nodeId]: event.target.value };
              if (!event.target.value) delete bindings[node.nodeId];
              setReselection({ ...reselection, bindings });
            }}>
              <option value="">{t('自动绑定匹配的成员')}</option>
              {members.map(member => <option key={member.agentId} value={member.agentId}>{member.name}</option>)}
            </select>
          </label>;
        })}
        <button type="submit">{t('预览模板重选')}</button> <button type="button" onClick={() => openEditor()}>{t('取消')}</button>
      </fieldset>
    </form>}
    {!readOnly && confirmation && <section aria-label={confirmation.prompt}>
      <h4>{confirmation.prompt}</h4>
      {confirmation.preview && <pre className="rm-settings-text">{jsonText(confirmation.preview)}</pre>}
      <button type="button" disabled={pending} onClick={() => void apply(confirmation.action)}>{t('确认')}</button>
      <button type="button" disabled={pending} onClick={() => { setConfirmation(undefined); setError(''); }}>{t('取消')}</button>
    </section>}
    <details>
      <summary>{t('当前房间快照')} · v{room.configSnapshot.configVersion}</summary>
      <pre className="rm-settings-text">{jsonText(room.configSnapshot)}</pre>
    </details>
  </section>;
}
