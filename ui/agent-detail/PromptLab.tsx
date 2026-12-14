import { useEffect, useState } from 'react';
import { roomErrorText, useRoomText, type ExperimentResult, type RoomClient } from '../room-client';

export type PromptVersion = { version: number; rolePrompt: string; createdAt?: number; restoredFrom?: number };
type Step = { id: string; label: string; text: string };
interface LabProps {
  agentId: string;
  client: RoomClient;
  history: readonly PromptVersion[];
  provider: string;
  model: string;
  pending: boolean;
  disabled: boolean;
  execute: (work: () => Promise<unknown>, report: (message: string) => void) => Promise<boolean>;
}

const previewStyle = { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', maxHeight: '18rem', overflow: 'auto' } as const;

export function PromptLab(props: LabProps) {
  const t = useRoomText();
  const [open, setOpen] = useState(false);
  return <section>
    <button type="button" disabled={props.pending} aria-expanded={open} onClick={() => setOpen(!open)}>{t('提示词实验台')}</button>
    {open && <LabPanel {...props} />}
  </section>;
}

function LabPanel({ agentId, client, history, provider, model, disabled, execute }: LabProps) {
  const t = useRoomText();
  const current = history.at(-1)!;
  const [selected, setSelected] = useState<number>();
  const entry = history.find(item => item.version === selected) ?? current;
  const [confirmVersion, setConfirmVersion] = useState<number>();
  const [steps, setSteps] = useState<Step[]>();
  const [stepId, setStepId] = useState('');
  const step = steps?.find(item => item.id === stepId) ?? steps?.[0];
  const [refresh, setRefresh] = useState(0);
  const [loadError, setLoadError] = useState('');
  const [restoreError, setRestoreError] = useState('');
  const [error, setError] = useState('');
  const [draft, setDraft] = useState<{ version: number; a: string; b: string }>();
  const prompts = draft ?? { version: current.version, a: current.rolePrompt, b: '' };
  const stale = prompts.version !== current.version;
  const [output, setOutput] = useState<ExperimentResult>();
  const [running, setRunning] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void client.query({ type: 'experimentSteps', agentId }, signal).then(value => {
      if (signal.aborted) return;
      if (!Array.isArray(value?.steps)) throw new Error(t('无法读取实验步骤'));
      setSteps(value.steps);
    }).catch(reason => { if (!signal.aborted) setLoadError(roomErrorText(reason, t)); });
    return () => controller.abort();
  }, [agentId, client, refresh, t]);

  function edit(change: Partial<Pick<typeof prompts, 'a' | 'b'>>) {
    setDraft({ ...prompts, ...change });
    setOutput(undefined);
    setError('');
  }

  async function restore() {
    if (disabled || confirmVersion !== current.version || entry.version >= current.version) return;
    setConfirmVersion(undefined);
    setRestoreError('');
    if (await execute(() => client.action({ type: 'configureMember', agentId,
      input: { expectedPromptVersion: current.version, restorePromptVersion: entry.version } }), setRestoreError)) {
      setError('');
      setSelected(undefined);
      setOutput(undefined);
    }
  }

  const canRun = !disabled && !running && !stale && !!step && !!prompts.a.trim();
  const duplicate = !!prompts.b.trim() && prompts.a.trim() === prompts.b.trim();
  const canCompare = canRun && !!prompts.b.trim() && !duplicate;
  async function run(compare: boolean) {
    if (!canRun || !step || (compare && !canCompare)) return;
    const inputs = compare ? [prompts.a, prompts.b] : [prompts.a];
    setRunning(true);
    setOutput(undefined);
    setError('');
    await execute(async () => {
      const result = await client.action({ type: 'experiment', agentId, stepId: step.id,
        expectedPromptVersion: prompts.version, prompts: inputs });
      if (!Array.isArray(result?.results) || result.results.length !== inputs.length ||
          result.results.some(item => typeof item?.text !== 'string')) throw new Error(t('实验结果不完整'));
      setDraft(prompts);
      setOutput(result);
    }, setError);
    setRunning(false);
  }

  return <>
    <h4>{t('版本历史')}</h4>
    <p>{t('当前版本')} v{current.version}</p>
    <label>{t('历史版本')}
      <select disabled={disabled} value={entry.version} onChange={event => {
        setSelected(Number(event.target.value)); setConfirmVersion(undefined); setRestoreError('');
      }}>
        {history.slice().reverse().map(item => <option key={item.version} value={item.version}>v{item.version}
          {item.createdAt !== undefined && ` · ${new Date(item.createdAt).toLocaleString()}`}
          {item.restoredFrom !== undefined && ` · ${t('回滚自')} v${item.restoredFrom}`}
        </option>)}
      </select>
    </label>
    <pre style={previewStyle}>{entry.rolePrompt || t('空提示词')}</pre>
    {entry.version < current.version && (confirmVersion === current.version ? <div>
      <p>{t('使用 v{source} 创建 v{next}，从下一轮生效。')
        .replace('{source}', String(entry.version)).replace('{next}', String(current.version + 1))}</p>
      <button type="button" disabled={disabled} onClick={() => void restore()}>{t('确认回滚')}</button>
      <button type="button" onClick={() => setConfirmVersion(undefined)}>{t('取消')}</button>
    </div> : <button type="button" disabled={disabled} onClick={() => setConfirmVersion(current.version)}>{t('回滚到此版本')}</button>)}
    {restoreError && <p role="alert">{restoreError}</p>}
    <h4>{t('单步实验')} · {provider} / {model}</h4>
    <p>{t('使用当前模型独立运行，不调用工具。仅输入选中步骤的原始派发文本和产物引用，不读取文件。消耗计入房间总预算，结果仅在当前面板显示。')}</p>
    {loadError ? <p role="alert">{loadError}</p> : !steps ? <p role="status">{t('正在读取实验步骤')}</p> :
      !step ? <p>{t('暂无已结束的步骤')}</p> : <>
        <label>{t('实验步骤')}
          <select value={step.id} disabled={disabled} onChange={event => {
            setStepId(event.target.value); setOutput(undefined); setError('');
          }}>
            {steps.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
          </select>
        </label>
        <pre style={previewStyle} aria-label={t('输入预览')}>{step.text}</pre>
      </>}
    <button type="button" disabled={disabled || (!steps && !loadError)} onClick={() => {
      setSteps(undefined); setOutput(undefined); setLoadError(''); setRefresh(value => value + 1);
    }}>{t('刷新步骤')}</button>
    {stale && <p role="alert">{t('角色提示词已更新，请复制需要保留的草稿后再载入最新版本。')}
      <button type="button" disabled={disabled} onClick={() => {
        setDraft(undefined); setOutput(undefined); setError('');
      }}>{t('重置实验提示词')}</button>
    </p>}
    {step && <>
      <p>{t('单步重跑使用 A，对比使用 A 和 B。实验不会保存提示词。')}</p>
      <label>{t('提示词 A')}<textarea rows={4} maxLength={65536} disabled={disabled} value={prompts.a}
        onChange={event => edit({ a: event.target.value })} /></label>
      <label>{t('提示词 B')}<textarea rows={4} maxLength={65536} disabled={disabled} value={prompts.b}
        onChange={event => edit({ b: event.target.value })} /></label>
      <button type="button" disabled={disabled || stale} onClick={() => edit({ b: entry.rolePrompt })}>{t('将所选版本填入 B')}</button>
      <button type="button" disabled={!canRun} onClick={() => void run(false)}>{t('单步重跑')}</button>
      <button type="button" disabled={!canCompare} onClick={() => void run(true)}>{t('A/B 对比')}</button>
      {duplicate && <p role="status">{t('请使用两版不同的提示词进行对比。')}</p>}
    </>}
    {error && <p role="alert">{error}</p>}
    {running && <p role="status">{t('实验运行中')}</p>}
    {output && <>
      <p>{output.provider} / {output.model} · L2 v{prompts.version}</p>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 14rem), 1fr))', gap: 12 }}>
        {output.results.map((item, index) => {
          const label = index ? t('输出 B') : t('输出 A');
          return <div key={label}>
            <strong>{label}</strong>{item.tokens !== undefined && <small> · {item.tokens} token</small>}
            <pre style={previewStyle} aria-label={label}>{item.text}</pre>
          </div>;
        })}
      </div>
    </>}
  </>;
}
