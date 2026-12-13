// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { RoomArtifactPreview, RoomClient } from '../../ui/room-client';
import { ArtifactsTab } from '../../ui/room-drawer/ArtifactsTab';

const version = { artifactId: 'first', roomId: 'room', runId: 'flow', subjectType: 'task', subjectId: 'draft',
  attempt: 1, source: 'draft.txt', historyPath: 'history/first/draft.txt', sha256: 'a'.repeat(64), size: 6, createdAt: 1 };
const rows = [{ ...version, attempt: 2, artifactId: 'second', historyPath: 'history/second/draft.txt' }, version,
  { ...version, artifactId: 'third', source: 'review.txt', sha256: 'b'.repeat(64) }];
afterEach(cleanup);

it('按执行版本检索重复内容，校验成功后预览对应历史副本，复核损坏后收起预览', async () => {
  const open = vi.fn();
  const preview = vi.fn();
  const checks = ['verified', 'corrupt', 'missing'];
  const queries: unknown[] = [];
  const client = new RoomClient('room', async (_, init) => {
    const { query } = JSON.parse(String(init?.body));
    queries.push(query);
    return new Response(JSON.stringify({ ok: true, value: query.type === 'artifacts' ? rows : checks.shift() }));
  });
  render(<RoomArtifactPreview.Provider value={preview}><ArtifactsTab client={client} openExecution={open} /></RoomArtifactPreview.Provider>);
  expect(await screen.findAllByRole('article')).toHaveLength(3);
  fireEvent.click(screen.getByRole('checkbox'));
  expect(screen.getAllByRole('article')).toHaveLength(2);
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'review.txt' } });
  expect(screen.getByRole('status').textContent).toBe('无匹配的产物');
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'AAAAAA' } });
  const card = within(screen.getAllByRole('article')[0]!);
  const check = () => fireEvent.click(card.getByRole('button', { name: '校验完整性' }));
  check();
  fireEvent.click(await card.findByRole('button', { name: 'history/second/draft.txt' }));
  expect(preview).toHaveBeenCalledWith(rows[0]!.historyPath);
  expect(queries[1]).toEqual({ type: 'verifyArtifact', artifactId: 'second' });
  fireEvent.click(card.getByRole('button', { name: '查看执行详情' }));
  expect(open).toHaveBeenCalledWith({ runId: 'flow', subjectType: 'task', subjectId: 'draft', attempt: 2 }, true);
  check();
  await card.findByText('内容或历史副本校验失败');
  expect(card.queryByText('history/second/draft.txt')).toBeNull();
  check();
  await card.findByText('内容或历史副本缺失');
  fireEvent.click(screen.getByRole('button', { name: '刷新产物' }));
  await screen.findAllByRole('article');
  expect(screen.queryByRole('alert')).toBeNull();
});
