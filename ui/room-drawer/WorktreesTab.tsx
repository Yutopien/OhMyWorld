/** @jsxRuntime automatic */
import { useEffect, useState } from 'react';
import type { TreeStatus } from '../../src/domain/GitWorktrees';
import { roomErrorText, useRoomText } from '../room-client';
import type { RoomDrawerProps } from './RoomDrawer';

type Props = Pick<RoomDrawerProps, 'client' | 'readOnly'>;
export function WorktreesTab({ client, readOnly }: Props) {
  const t = useRoomText();
  const [members, setMembers] = useState<{ name: string; agentId: string }[]>();
  const [selection, select] = useState('');
  const [error, setError] = useState<string>();
  const [revision, reload] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    client.query({ type: 'treeMembers' }, controller.signal).then(rows => {
      if (!controller.signal.aborted) { setMembers(rows); setError(undefined); }
    }, e => { if (!controller.signal.aborted) setError(roomErrorText(e, t)); });
    return () => controller.abort();
  }, [client, revision, t]);
  const agentId = members?.find(m => m.agentId === selection)?.agentId ?? members?.[0]?.agentId;
  return <section>
    <p>{t('每个成员保留自己的分支。提交和合并只在本机执行。')}</p>
    <label>{t('成员')}<select name="treeMember" value={agentId ?? ''} onChange={e => select(e.currentTarget.value)}>
      {members?.map(m => <option key={m.agentId} value={m.agentId}>{m.name} · {m.agentId}</option>)}
    </select></label>
    <button type="button" onClick={() => reload(v => v + 1)}>{t('刷新成员列表')}</button>
    {error && <p role="alert">{error}</p>}
    {members?.length === 0 && <p>{t('添加成员后可查看独立工作树')}</p>}
    {agentId && <TreePanel key={agentId} agentId={agentId} client={client} readOnly={readOnly} />}
  </section>;
}

function TreePanel({ agentId, client, readOnly }: Props & { agentId: string }) {
  const t = useRoomText();
  const [tree, setTree] = useState<TreeStatus>();
  const [message, setMessage] = useState('');
  const [pending, confirm] = useState<'commitTree' | 'mergeTree'>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  async function run(operation?: typeof pending) {
    if (busy || (operation && (!tree || readOnly))) return;
    setBusy(true); setError(undefined); setNotice(undefined); confirm(undefined);
    try {
      if (tree && operation) {
        const args = { agentId, fingerprint: tree.fingerprint, confirm: true } as const;
        await client.action(operation === 'commitTree' ? { ...args, type: operation, message: message.trim() } : { ...args, type: operation });
        setMessage(''); setNotice(t(operation === 'commitTree' ? '已提交成员改动' : '已合并到主工作区'));
      }
      setTree(await client.query({ type: 'inspectTree', agentId }));
    } catch (e) { setTree(undefined); setError(roomErrorText(e, t)); }
    finally { setBusy(false); }
  }
  return <article style={{ overflowWrap: 'anywhere' }}>
    <button type="button" disabled={busy} onClick={() => void run()}>{t('刷新工作树')}</button>
    {busy && <p role="status">{t('正在检查 Git 状态')}</p>}
    {notice && <p role="status">{notice}</p>}
    {error && <p role="alert">{error}</p>}
    {tree && <>
      <p data-testid="tree-directory">{tree.directory}</p>
      <p><code>{tree.branch} @ {tree.head.slice(0, 10)}</code> → <code>{tree.target} @ {tree.base.slice(0, 10)}</code></p>
      <details open={tree.changes.length > 0}><summary>{t('未提交文件')} ({tree.changes.length})</summary>
        <ul>{tree.changes.map(path => <li key={path}>{path}</li>)}</ul></details>
      <p>{t('待合入提交数')} {tree.ahead}</p>
      {tree.mergeFiles.length > 0 && <details open><summary>{t('将合入的文件')} ({tree.mergeFiles.length})</summary>
        <ul>{tree.mergeFiles.map(path => <li key={path}>{path}</li>)}</ul></details>}
      {tree.targetDirty && <p role="alert">{t('主工作区有未提交改动，请先处理再合并。')}</p>}
      {tree.conflicts.length > 0 && <div role="alert">{t('存在冲突。请在成员工作树中合入目标分支并解决冲突，再刷新。')}
        <ul>{tree.conflicts.map(path => <li key={path}>{path}</li>)}</ul></div>}
      {!readOnly && !pending && <fieldset disabled={busy}>
        {tree.changes.length > 0 && <><label>{t('提交说明')}<input name="treeMessage" maxLength={500} value={message}
          onChange={e => setMessage(e.currentTarget.value)} /></label>
          <button type="button" disabled={!message.trim()} onClick={() => confirm('commitTree')}>{t('提交成员改动')}</button></>}
        <button type="button" disabled={!!tree.changes.length || !!tree.conflicts.length || tree.targetDirty || !tree.ahead}
          onClick={() => confirm('mergeTree')}>{t('合并到主工作区')}</button>
      </fieldset>}
      {!readOnly && pending && <fieldset disabled={busy}>
        <p>{pending === 'commitTree' ? t('将提交上列全部成员改动，包括未跟踪文件。请检查是否包含敏感信息。') : t('将更新目标分支和主工作区文件。请核对分支与文件列表。')}</p>
        {pending === 'commitTree' && <p>{message}</p>}
        <button type="button" onClick={() => void run(pending)}>{t(pending === 'commitTree' ? '确认提交' : '确认合并')}</button>
        <button type="button" onClick={() => confirm(undefined)}>{t('取消')}</button>
      </fieldset>}
    </>}
  </article>;
}
