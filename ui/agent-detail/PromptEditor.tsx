import { useState } from 'react';
import type { MemberConfigSettings } from '../../src/contracts';
import { useRoomText } from '../room-client';

const layers = [
  ['L0', '平台'], ['L1', '模式'], ['L2', '角色'], ['L3', '任务'], ['L4', '即时指令'],
] as const;

export interface PromptLayer {
  layer: typeof layers[number][0];
  order: number;
  text: string;
  estimatedTokens: number;
}

interface PromptEditorProps {
  prompt: readonly PromptLayer[];
  rolePrompt: string | undefined;
  version: number;
  disabled: boolean;
  readOnly: boolean;
  save: (input: MemberConfigSettings) => Promise<boolean>;
}

export function PromptEditor({ prompt, rolePrompt, version, disabled, readOnly, save }: PromptEditorProps) {
  const t = useRoomText();
  const currentRole = rolePrompt ?? prompt.find(item => item.layer === 'L2')?.text ?? '';
  const [draft, setDraft] = useState<{ text: string; version: number }>();
  const value = draft?.text ?? currentRole;
  const stale = draft !== undefined && draft.version !== version;
  const canSave = !disabled && !stale && !!value.trim() && value !== currentRole;
  return <section>
    <h3>{t('分层提示词')}</h3>
    {layers.map(([layer, label]) => {
      const preview = prompt.find(item => item.layer === layer);
      return <details key={layer} open={layer === 'L2' || undefined}>
        <summary>{layer} {t(label)} {preview && <small>· {t('顺序')} {preview.order} · {t('估算 token')} {preview.estimatedTokens}</small>}</summary>
        {preview?.text ? <pre className="rm-settings-text">{preview.text}</pre> : <p>{t('宿主当前未返回该层文本')}</p>}
      </details>;
    })}
    {!readOnly && <form onSubmit={async event => {
      event.preventDefault();
      if (canSave && await save({ rolePrompt: value, expectedPromptVersion: version })) setDraft(undefined);
    }}>
      <label>{t('编辑 L2 角色提示词')}
        <textarea rows={6} value={value} onChange={event => setDraft({ text: event.target.value, version: draft?.version ?? version })}
          disabled={disabled} required maxLength={65536} />
      </label>
      <p>{t('提示词修改从下一轮生效')}</p>
      {stale && <p role="alert">{t('角色提示词已更新，请复制需要保留的草稿后再载入最新版本。')}
        <button type="button" onClick={() => setDraft(undefined)}>{t('载入最新版本')}</button>
      </p>}
      <button type="submit" disabled={!canSave}>{t('保存角色提示词')}</button>
    </form>}
  </section>;
}
