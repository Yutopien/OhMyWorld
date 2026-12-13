// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RoomAction, RoomHostRequest, RoomQuery, RoomReadView } from '../../src/contracts';
import { RoomClient } from '../../ui/room-client';
import { TemplateLibrary } from '../../ui/settings/TemplateLibrary';

const role = { kind: 'role', templateId: 'editor', name: '编辑', version: 2, source: 'workspace', role: { role: '编辑', rolePrompt: '审核文档' } };
const plugin = { kind: 'plugin', templateId: 'editor', name: '写作插件', version: 1, source: 'workspace', presetId: 'writer' };
const builtin = { ...role, templateId: 'test', name: '测试', source: 'builtin' };
const fresh = { ...role, name: '作者', templateId: 'author' };
const same = { ...role, name: '读者', templateId: 'reader' };
const bundle = { format: 'multiagent-room.templates', version: 1, templates: [role, plugin, fresh, same] };
const preview = { fingerprint: 'current-workspace', items: [
  { ...plugin, status: 'conflict', currentVersion: 4 }, { ...role, status: 'conflict', currentVersion: 3 },
  { ...same, status: 'identical', currentVersion: 2 }, { ...fresh, status: 'new', currentVersion: null },
].map(({ kind, templateId, name, currentVersion, status }) => ({ kind, templateId, name, currentVersion, status })) };
const room: RoomReadView = { roomId: 'root', rootAgentId: 'root', title: '编辑部', mode: 'roundtable', status: 'active',
  configSnapshot: { configVersion: 1 }, budget: { limit: 0, policy: 'alert' }, createdAt: 1, updatedAt: 1, lastEventSeq: 0,
  members: [], nodes: [], edges: [], timeline: [], runs: [], pipelines: [], recovery: [], approvals: [],
  reports: [], pendingApprovalCount: 0, pendingRecoveryCount: 0, suspendedMessageCount: 0 };
const ok = (value: unknown) => new Response(JSON.stringify({ ok: true, value }));
const failure = () => new Response(JSON.stringify({ ok: false, error: { code: 'template/stale', message: '请重新预览' } }));

async function setup(readOnly = false) {
  const queries: RoomQuery[] = [];
  const actions: RoomAction[] = [];
  const list = vi.fn(() => ok(actions.length ? [role, fresh] : [builtin, role, plugin]));
  const inspect = vi.fn<() => Response | Promise<Response>>(() => ok(preview));
  const apply = vi.fn(() => ok({ written: 2, skipped: 2 }));
  const client = new RoomClient('root', async (_path, init) => {
    const request = JSON.parse(String(init?.body)) as RoomHostRequest;
    if (request.operation === 'action') { actions.push(request.action); return apply(); }
    if (request.operation !== 'query') throw new Error('unexpected request');
    const { query } = request;
    queries.push(query);
    if (query.type === 'templates') return list();
    if (query.type === 'exportTemplates') return ok(query.selection ? { ...bundle, templates: [role] } : bundle);
    if (query.type === 'previewTemplateImport') return inspect();
    throw new Error(query.type);
  });
  const library = (locked: boolean) => <TemplateLibrary client={client} room={room} readOnly={locked} />;
  const { rerender } = render(library(readOnly));
  await screen.findByText(/编辑 · 工作区模板/);
  return { queries, actions, list, inspect, apply, setReadOnly: (locked: boolean) => rerender(library(locked)) };
}

function upload(text = JSON.stringify(bundle)) {
  const file = new File([text], 'templates.json', { type: 'application/json' });
  fireEvent.change(screen.getByLabelText('导入模板 JSON'), { target: { files: [file] } });
}
function choose(kind: string, value: string) {
  fireEvent.change(screen.getByLabelText(`冲突处理 · ${kind} · editor`), { target: { value } });
}
const confirm = () => screen.getByRole<HTMLButtonElement>('button', { name: '确认导入' });

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('2.6 模板迁移', () => {
  it('只读时可下载单条工作区模板和全部用户模板，内置模板无下载入口', async () => {
    const { queries, actions } = await setup(true);
    const files: string[] = [];
    const create = vi.fn((_file: Blob) => 'blob:download');
    const revoke = vi.fn();
    vi.stubGlobal('URL', class extends URL { static createObjectURL = create; static revokeObjectURL = revoke; });
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) { files.push(this.download); });
    expect(screen.queryByLabelText('导入模板 JSON')).toBeNull();
    expect(screen.getAllByText('导出模板 JSON')).toHaveLength(1);
    fireEvent.click(screen.getByText('导出模板 JSON'));
    await waitFor(() => expect(files).toEqual(['role-editor.json']));
    fireEvent.click(screen.getByText('导出全部用户模板 JSON'));
    await waitFor(() => expect(revoke).toHaveBeenCalledTimes(2));
    expect(files[1]).toBe('multiagent-room.templates.json');
    expect(queries.slice(1)).toEqual([{ type: 'exportTemplates', selection: { kind: 'role', templateId: 'editor' } }, { type: 'exportTemplates' }]);
    expect(create.mock.calls[1]![0].size).toBe(new TextEncoder().encode(JSON.stringify(bundle)).length);
    expect(actions).toEqual([]);
  });

  it('按类型与标识匹配预览内容，逐项选择后仅覆盖指定冲突，成功刷新', async () => {
    const { queries, actions } = await setup();
    upload();
    const scope = within(await screen.findByRole('region', { name: '模板导入预览' }));
    expect(queries[1]).toEqual({ type: 'previewTemplateImport', bundle });
    expect(scope.getAllByText('查看内容')).toHaveLength(4);
    const item = within(scope.getByRole('group', { name: '插件模板 · 写作插件' }));
    expect(item.getByText(/当前版本 v4 · 冲突/)).toBeTruthy();
    fireEvent.click(item.getByText('查看内容'));
    expect(item.getByText(/"presetId": "writer"/)).toBeTruthy();
    expect(scope.getByText(/当前版本 — · 新增/)).toBeTruthy();
    expect(scope.getByText(/当前版本 v2 · 内容相同/)).toBeTruthy();
    expect(confirm().disabled).toBe(true);
    choose('role', 'replace');
    expect(confirm().disabled).toBe(true);
    choose('plugin', 'keep');
    expect(actions).toEqual([]);
    fireEvent.click(confirm());
    await screen.findByText('已写入 2 · 已跳过 2');
    await screen.findByText(/作者 · 工作区模板/);
    expect(actions).toEqual([{ type: 'importTemplates', confirmed: true, bundle, fingerprint: preview.fingerprint,
      replace: [{ kind: 'role', templateId: 'editor' }] }]);
    expect(screen.queryByText('确认导入')).toBeNull();
  });

  it('取消刷新且不写入，同文件重选清空决策，提交失败显示错误', async () => {
    const { actions, apply, list } = await setup();
    upload();
    await screen.findByText('取消导入');
    choose('role', 'replace');
    fireEvent.click(screen.getByText('取消导入'));
    await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
    expect(actions).toEqual([]);
    upload();
    await screen.findByText('确认导入');
    choose('plugin', 'keep');
    expect(confirm().disabled).toBe(true);
    choose('role', 'keep');
    apply.mockImplementationOnce(failure);
    fireEvent.click(confirm());
    await screen.findByText('请重新预览');
    expect(actions[0]).toMatchObject({ replace: [] });
    expect(screen.getByText('取消导入')).toBeTruthy();
  });

  it('预览请求中切到只读会丢弃迟到的预览，下载仍可用', async () => {
    const { setReadOnly, actions, inspect } = await setup();
    let respond!: (response: Response) => void;
    const response = new Promise<Response>(resolve => { respond = resolve; });
    inspect.mockReturnValueOnce(response);
    upload();
    await waitFor(() => expect(inspect).toHaveBeenCalledTimes(1));
    setReadOnly(true);
    await act(async () => { respond(ok(preview)); });
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '导出全部用户模板 JSON' }).disabled).toBe(false);
    setReadOnly(false);
    expect(screen.queryByText('确认导入')).toBeNull();
    expect(actions).toEqual([]);
  });

  it('超限与无效 JSON 不发请求，恰好 1 MiB 交由 Host 预览并反馈失败', async () => {
    const { actions, inspect } = await setup();
    upload('a'.repeat(1024 * 1024 + 1));
    await screen.findByText('模板文件不能超过 1 MiB');
    upload('[');
    await screen.findByText('模板文件必须是 JSON 对象');
    expect(inspect).not.toHaveBeenCalled();
    inspect.mockImplementationOnce(failure);
    upload('{}'.padEnd(1024 * 1024));
    await screen.findByText('请重新预览');
    expect(inspect).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('确认导入')).toBeNull();
    expect(actions).toEqual([]);
  });
});
