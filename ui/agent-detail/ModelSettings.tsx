import { useEffect, useState } from 'react';
import type { MemberConfigSettings } from '../../src/contracts';
import type { JsonValue, ModelReference } from '../../src/types';
import { useRoomText } from '../room-client';
import type { RoomClient } from '../room-client';

interface CatalogModel { provider: string; model: string; label?: string }
interface ModelCatalog { models: readonly CatalogModel[]; loading: boolean; error?: string }
export interface ModelDraft { key: string; reasoningEffort: string; maxTokens: string }

function modelKey(ref: Pick<ModelReference, 'provider' | 'model'>): string {
  return JSON.stringify([ref.provider, ref.model]);
}

export function modelDraft(ref?: ModelReference): ModelDraft {
  return { key: ref ? modelKey(ref) : '', reasoningEffort: ref?.reasoningEffort ?? '', maxTokens: ref?.maxTokens?.toString() ?? '' };
}

export function modelFromDraft(value: ModelDraft, models: ModelCatalog['models']): ModelReference | undefined {
  const selected = models.find(model => modelKey(model) === value.key);
  const maxTokens = value.maxTokens === '' ? undefined : Number(value.maxTokens);
  if (!selected || (maxTokens !== undefined && (!Number.isSafeInteger(maxTokens) || maxTokens <= 0))) return undefined;
  const reasoningEffort = value.reasoningEffort.trim();
  return { provider: selected.provider, model: selected.model,
    ...(reasoningEffort ? { reasoningEffort } : {}), ...(maxTokens === undefined ? {} : { maxTokens }) };
}

function isCatalogModel(value: JsonValue): value is CatalogModel & JsonValue {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    typeof value.provider === 'string' && typeof value.model === 'string' &&
    (value.label === undefined || typeof value.label === 'string');
}

export function useModelCatalog(client: RoomClient): ModelCatalog {
  const [state, setState] = useState<ModelCatalog>({ models: [], loading: true });
  useEffect(() => {
    let active = true;
    setState({ models: [], loading: true });
    void client.query({ type: 'models' }).then(value => {
      if (active) setState({ models: Array.isArray(value) ? value.filter(isCatalogModel) : [], loading: false });
    }).catch((error: unknown) => {
      if (active) setState({ models: [], loading: false, error: error instanceof Error ? error.message : String(error) });
    });
    return () => { active = false; };
  }, [client]);
  return state;
}

interface ModelFieldsProps {
  catalog: ModelCatalog;
  value: ModelDraft;
  onChange: (value: ModelDraft) => void;
  optional?: boolean;
  disabled: boolean;
  label?: string;
  emptyLabel?: string;
  showParameters?: boolean;
}

export function ModelFields({ catalog, value, onChange, optional = false, disabled, label = 'DSH 模型',
  emptyLabel = optional ? '使用绑定成员的模型' : '选择模型', showParameters = true }: ModelFieldsProps) {
  const t = useRoomText();
  const unavailable = !!value.key && !catalog.models.some(model => modelKey(model) === value.key);
  const reference = unavailable ? (JSON.parse(value.key) as [string, string]).join(' / ') : '';
  return <>
    <label>{t(label)}
      <select value={value.key} onChange={event => onChange({ ...value, key: event.target.value })}
        disabled={disabled || catalog.loading} required={!optional}>
        <option value="">{t(emptyLabel)}</option>
        {unavailable && <option value={value.key} disabled>{reference}</option>}
        {catalog.models.map(model => <option key={modelKey(model)} value={modelKey(model)}>
          {model.provider} / {model.model}{model.label && model.label !== model.model ? ` · ${model.label}` : ''}
        </option>)}
      </select>
    </label>
    {catalog.error && <p role="alert">{catalog.error}</p>}
    {catalog.loading && <p role="status">{t('正在读取 DSH 模型目录')}</p>}
    {!catalog.loading && !disabled && (unavailable || !catalog.models.length) && <p>{t('模型或渠道不可用，请检查 DSH 的提供商设置。')}</p>}
    {showParameters && value.key && <>
      <label>{t('推理强度')}
        <input value={value.reasoningEffort} onChange={event => onChange({ ...value, reasoningEffort: event.target.value })} disabled={disabled} />
      </label>
      <label>{t('最大输出 token')}
        <input type="number" min={1} step={1} value={value.maxTokens} onChange={event => onChange({ ...value, maxTokens: event.target.value })} disabled={disabled} />
      </label>
    </>}
  </>;
}

interface ModelSettingsProps {
  client: RoomClient;
  current: ModelReference;
  nativeRoot: boolean;
  disabled: boolean;
  readOnly: boolean;
  save: (input: MemberConfigSettings) => Promise<boolean>;
}

export function ModelSettings({ client, current, nativeRoot, disabled, readOnly, save }: ModelSettingsProps) {
  const t = useRoomText();
  const catalog = useModelCatalog(client);
  const [draft, setDraft] = useState<ModelDraft>();
  const value = draft ?? modelDraft(current);
  const selected = modelFromDraft(value, catalog.models);
  const dirty = JSON.stringify(value) !== JSON.stringify(modelDraft(current));
  return <section>
    <h3>{t('模型设置')}</h3>
    {nativeRoot ? <>
      <p>{current.provider} / {current.model}</p>
      {current.reasoningEffort && <p>{t('推理强度')} {current.reasoningEffort}</p>}
      {current.maxTokens && <p>{t('最大输出 token')} {current.maxTokens}</p>}
      {!readOnly && <p>{t('主控模型在 DSH 原生会话中设置。')}</p>}
    </> : <form onSubmit={async event => {
      event.preventDefault();
      if (selected && dirty && !disabled && !readOnly && await save({ model: selected })) setDraft(undefined);
    }}>
      <ModelFields catalog={catalog} value={value} onChange={setDraft} disabled={disabled || readOnly} />
      {!readOnly && <>
        <p>{t('模型修改从下一轮生效')}</p>
        <button type="submit" disabled={disabled || !selected || !dirty}>{t('保存模型')}</button>
      </>}
    </form>}
  </section>;
}
