import { useState } from 'react';
import type { RoomTemplateKind } from '../../src/contracts';
import type { JsonObject } from '../../src/types';
import { useRoomText } from '../room-client';
import type { RoomClient } from '../room-client';
import { isJsonObject, jsonText, readJsonObject } from './PipelineSettings';

export const kinds = { role: '角色模板', plugin: '插件模板', organization: '组织模板', pipeline: '流水线模板' } as const;
const statuses = { new: '新增', identical: '内容相同', conflict: '冲突' } as const;
type Key = { kind: RoomTemplateKind; templateId: string };
type Item = Key & { name: string; currentVersion: number | null; status: keyof typeof statuses; content: JsonObject };
export type ImportPreview = { bundle: JsonObject; fingerprint: string; items: Item[] };
type Translate = ReturnType<typeof useRoomText>;
const maxBytes = 1024 * 1024;

export async function downloadTemplates(client: RoomClient, t: Translate, selection?: Key) {
  const bundle = await client.query({ type: 'exportTemplates', ...(selection && { selection }) });
  if (!isJsonObject(bundle) || !Array.isArray(bundle.templates) || !bundle.templates.length) {
    throw new Error(t('没有可导出的用户模板'));
  }
  const file = new Blob([JSON.stringify(bundle)], { type: 'application/json;charset=utf-8' });
  if (file.size > maxBytes) throw new Error(t('模板文件不能超过 1 MiB'));
  const url = URL.createObjectURL(file);
  try {
    const link = document.createElement('a');
    link.href = url;
    link.download = selection ? `${selection.kind}-${selection.templateId.replace(/[^\p{L}\p{N}._-]/gu, '_')}.json` : 'multiagent-room.templates.json';
    link.click();
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 0);
  }
}

export async function previewFile(file: File, client: RoomClient, t: Translate): Promise<ImportPreview> {
  if (file.size > maxBytes) throw new Error(t('模板文件不能超过 1 MiB'));
  const text = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error(t('无法读取模板文件')));
    reader.readAsText(file);
  });
  const bundle = readJsonObject(text, t('模板文件必须是 JSON 对象'));
  const result = await client.query({ type: 'previewTemplateImport', bundle });
  const invalid = new Error(t('模板导入预览无效'));
  if (!isJsonObject(result) || typeof result.fingerprint !== 'string' || !result.fingerprint || !Array.isArray(result.items) ||
      !result.items.length || !Array.isArray(bundle.templates) || result.items.length !== bundle.templates.length) throw invalid;
  // 预览顺序可能与文件不同，同一标识也可用于不同类型。
  const contents = new Map<string, JsonObject>();
  for (const entry of bundle.templates) {
    if (!isJsonObject(entry)) throw invalid;
    contents.set(`${entry.kind}:${entry.templateId}`, entry);
  }
  const items = result.items.map((row): Item => {
    if (!isJsonObject(row) || typeof row.kind !== 'string' || !Object.hasOwn(kinds, row.kind) ||
        typeof row.templateId !== 'string' || typeof row.name !== 'string' ||
        !(row.currentVersion === null || typeof row.currentVersion === 'number') ||
        typeof row.status !== 'string' || !Object.hasOwn(statuses, row.status)) throw invalid;
    const key = `${row.kind}:${row.templateId}`;
    const content = contents.get(key);
    if (!content) throw invalid;
    contents.delete(key);
    return { kind: row.kind as RoomTemplateKind, templateId: row.templateId, name: row.name,
      currentVersion: row.currentVersion, status: row.status as Item['status'], content };
  });
  return { bundle, fingerprint: result.fingerprint, items };
}

export function TemplateImportPreview({ preview, pending, onConfirm, onCancel }: {
  preview: ImportPreview; pending: boolean; onConfirm: (replace: Key[]) => void; onCancel: () => void;
}) {
  const t = useRoomText();
  const [choices, setChoices] = useState<Record<number, string>>({});
  const unresolved = preview.items.some((item, index) => item.status === 'conflict' && !choices[index]);
  return <section aria-label={t('模板导入预览')}>
    <h4>{t('模板导入预览')}</h4>
    {preview.items.map(({ kind, templateId, name, currentVersion, status, content }, index) =>
      <fieldset key={`${kind}:${templateId}`} disabled={pending}>
        <legend>{t(kinds[kind])} · {name}</legend>
        <p>{t('模板标识')} <code>{templateId}</code> · {t('当前版本')} {currentVersion === null ? '—' : `v${currentVersion}`} · {t(statuses[status])}</p>
        <details><summary>{t('查看内容')}</summary><pre className="rm-settings-text">{jsonText(content)}</pre></details>
        {status === 'conflict' && <label>{t('冲突处理')}
          <select aria-label={`${t('冲突处理')} · ${kind} · ${templateId}`} value={choices[index] ?? ''}
            onChange={event => setChoices({ ...choices, [index]: event.target.value })}>
            <option value="">{t('请选择')}</option>
            <option value="keep">{t('保留当前模板')}</option>
            <option value="replace">{t('覆盖当前模板')}</option>
          </select>
        </label>}
      </fieldset>)}
    <button type="button" disabled={pending || unresolved} onClick={() => onConfirm(preview.items.flatMap(({ kind, templateId, status }, index) =>
      status === 'conflict' && choices[index] === 'replace' ? [{ kind, templateId }] : []))}>{t('确认导入')}</button>
    <button type="button" disabled={pending} onClick={onCancel}>{t('取消导入')}</button>
  </section>;
}
