import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { commitTree, inspectTree, mergeTree, provisionTree, requireTree, validateRepository } from '../../src/domain/GitWorktrees';
import type { TreeKey } from '../../src/domain/GitWorktrees';

let root: string;
let workspace: string;
let key: TreeKey;
function git(dir: string, ...args: string[]) {
  return execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false', ...args],
    { cwd: dir, encoding: 'utf8', windowsHide: true }).trim();
}
function save(dir: string, path: string, data: string) { writeFileSync(join(dir, path), data); }
function change(dir: string, path: string, data: string) {
  save(dir, path, data);
  git(dir, 'add', '--', path);
  git(dir, 'commit', '-qm', 'user change');
}
function rejects(action: () => unknown, code: string) {
  expect(action).toThrowError(expect.objectContaining({ code: `worktree/${code}` }));
}

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'room-git-')));
  workspace = join(root, '测试 repo & data');
  mkdirSync(workspace);
  git(workspace, 'init', '-q', '-b', 'main');
  git(workspace, 'config', 'user.name', 'Room Git Test');
  git(workspace, 'config', 'user.email', 'test@example.invalid');
  change(workspace, 'baseline.txt', 'original');
  key = { workspace, roomId: '../../恶意 & echo nope', agentId: '--help;$(touch injected)' };
});
afterEach(() => {
  vi.unstubAllEnvs();
  if (root && realpathSync.native(root) === root && dirname(root) === realpathSync.native(tmpdir())) {
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
});

describe('真实 Git 独立成员工作树', { timeout: 120_000 }, () => {
  it('同一仓库存在操作锁时拒绝创建其他成员工作树，保留锁文件', () => {
    const lockDir = join(workspace, '.git', 'dsh-room-worktrees');
    mkdirSync(lockDir);
    save(lockDir, 'operation.lock', 'busy');
    rejects(() => provisionTree(key), 'busy');
    expect(readFileSync(join(lockDir, 'operation.lock'), 'utf8')).toBe('busy');
    mkdirSync(join(workspace, '.multiagent'));
    save(workspace, '.multiagent/user', 'pending');
    git(workspace, 'add', '-f', '--', '.multiagent/user');
    rejects(() => validateRepository(workspace), 'unsafe');
  });

  it('验证仓库根、首次 HEAD、附着分支和非根成员，require 不创建', () => {
    validateRepository(workspace);
    const nested = join(workspace, 'nested');
    mkdirSync(nested);
    rejects(() => validateRepository(nested), 'not-repository');
    git(nested, 'init', '-q');
    rejects(() => validateRepository(nested), 'not-repository');
    rejects(() => provisionTree({ ...key, agentId: key.roomId }), 'invalid-key');
    rejects(() => requireTree(key), 'missing');
    expect(git(workspace, 'worktree', 'list', '--porcelain').match(/^worktree /gm)).toHaveLength(1);
    git(workspace, 'switch', '--detach', '-q');
    rejects(() => validateRepository(workspace), 'detached');
  });

  it('按房间与成员复用不同的兄弟目录，拒绝跨树确认、丢失和分支替换', () => {
    const dir = provisionTree(key);
    expect(dirname(dir)).toBe(root);
    expect(requireTree(key)).toBe(dir);
    expect(provisionTree(key)).toBe(dir);
    const otherRoom = { ...key, roomId: 'room-2' };
    const otherAgent = { ...key, agentId: 'other' };
    expect(new Set([dir, provisionTree(otherRoom), provisionTree(otherAgent)]).size).toBe(3);
    const status = inspectTree(key);
    expect(status).toMatchObject({ directory: dir, target: 'main', head: git(workspace, 'rev-parse', 'HEAD'), ahead: 0 });
    expect(status.branch).toMatch(/^dsh-room\/[0-9a-f]{32}$/);
    rejects(() => commitTree(otherRoom, status.fingerprint, 'unauthorized'), 'stale');
    git(workspace, 'switch', '-qc', 'other-target');
    rejects(() => requireTree(key), 'unsafe');
    git(workspace, 'switch', '-q', 'main');
    git(dir, 'switch', '-qc', 'imposter');
    rejects(() => requireTree(key), 'unsafe');
    renameSync(dir, join(root, 'lost'));
    rejects(() => provisionTree(key), 'missing');
    expect(existsSync(dir)).toBe(false);
  });

  it('排除内部文件、禁用钩子与环境覆盖，支持快进及分叉后的连续合并', () => {
    const hooks = join(root, 'hooks');
    mkdirSync(hooks);
    for (const name of ['post-checkout', 'pre-commit', 'post-commit', 'post-merge']) {
      writeFileSync(join(hooks, name), '#!/bin/sh\ntouch HOOK_RAN\nexit 1\n', { mode: 0o755 });
    }
    git(workspace, 'config', 'core.hooksPath', hooks);
    vi.stubEnv('GIT_DIR', join(root, 'wrong'));
    vi.stubEnv('GIT_INDEX_FILE', join(root, 'bad-index'));
    vi.stubEnv('GIT_WORK_TREE', root);
    const dir = provisionTree(key);
    for (const repo of [workspace, dir]) {
      mkdirSync(join(repo, '.multiagent'));
      save(repo, '.multiagent/private', 'internal');
    }
    save(dir, '-代码 & 1.txt', 'one');
    const pending = inspectTree(key);
    expect(pending.changes).toEqual(['-代码 & 1.txt']);
    expect(pending.targetDirty).toBe(false);
    const committed = commitTree(key, pending.fingerprint, '-m $(touch injected) & echo test');
    expect(committed).toMatchObject({ changes: [], ahead: 1 });
    const merged = mergeTree(key, committed.fingerprint);
    expect(merged).toMatchObject({ ahead: 0, base: committed.head });
    expect(mergeTree(key, merged.fingerprint)).toEqual(merged);
    vi.unstubAllEnvs();
    expect(git(dir, 'ls-files', '--', '.multiagent')).toBe('');
    expect(git(dir, 'log', '-1', '--format=%s')).toBe('-m $(touch injected) & echo test');
    change(workspace, 'independent', 'main');
    const target = git(workspace, 'rev-parse', 'HEAD');
    save(dir, '-代码 & 1.txt', 'two');
    const next = commitTree(key, inspectTree(key).fingerprint, 'second');
    expect(next.conflicts).toEqual([]);
    const result = mergeTree(key, next.fingerprint);
    expect(result.ahead).toBe(0);
    expect(git(workspace, 'show', '-s', '--format=%P', 'HEAD')).toBe(`${target} ${next.head}`);
    expect(readFileSync(join(workspace, '-代码 & 1.txt'), 'utf8')).toBe('two');
    expect(readFileSync(join(workspace, 'independent'), 'utf8')).toBe('main');
    for (const repo of [workspace, dir]) {
      expect(existsSync(join(repo, 'HOOK_RAN'))).toBe(false);
      expect(existsSync(join(repo, 'injected'))).toBe(false);
    }
  });

  it('指纹覆盖未跟踪内容、暂存区、两端 HEAD，脏工作区和脏成员均拒绝合并', () => {
    const dir = provisionTree(key);
    save(dir, 'file', 'aaa');
    const preview = inspectTree(key);
    save(dir, 'file', 'bbb');
    rejects(() => commitTree(key, preview.fingerprint, 'stale'), 'stale');
    const modified = inspectTree(key);
    git(dir, 'add', '--', 'file');
    rejects(() => commitTree(key, modified.fingerprint, 'stale'), 'stale');
    const committed = commitTree(key, inspectTree(key).fingerprint, 'approved');
    change(workspace, 'user', 'work');
    rejects(() => mergeTree(key, committed.fingerprint), 'stale');
    const changed = inspectTree(key);
    change(dir, 'file', 'ccc');
    rejects(() => mergeTree(key, changed.fingerprint), 'stale');
    save(dir, 'file', 'ddd');
    rejects(() => mergeTree(key, inspectTree(key).fingerprint), 'dirty');
    save(workspace, 'untracked', 'local work');
    const dirty = commitTree(key, inspectTree(key).fingerprint, 'another');
    expect(dirty.targetDirty).toBe(true);
    rejects(() => mergeTree(key, dirty.fingerprint), 'dirty');
    expect(readFileSync(join(workspace, 'untracked'), 'utf8')).toBe('local work');
  });

  it('冲突仅做对象级预检，保留双方 HEAD、索引和文件', () => {
    const dir = provisionTree(key);
    change(workspace, 'baseline.txt', 'user');
    change(dir, 'baseline.txt', 'member');
    const before = inspectTree(key);
    expect(before.conflicts).toEqual(['baseline.txt']);
    rejects(() => mergeTree(key, before.fingerprint), 'conflict');
    expect(inspectTree(key)).toEqual(before);
    expect(git(workspace, 'status', '--porcelain')).toBe('');
    expect(existsSync(join(workspace, '.git', 'MERGE_HEAD'))).toBe(false);
    expect(readFileSync(join(workspace, 'baseline.txt'), 'utf8')).toBe('user');
  });

  it('合入路径只列预检树实际差异，拒绝覆盖目标被忽略的文件', () => {
    change(workspace, '.gitignore', 'secrets.txt\n');
    const dir = provisionTree(key);
    save(dir, 'secrets.txt', 'member');
    git(dir, 'add', '-f', '--', 'secrets.txt');
    git(dir, 'commit', '-qm', 'new file');
    save(workspace, 'secrets.txt', 'user');
    const status = inspectTree(key);
    expect(status.mergeFiles).toEqual(['secrets.txt']);
    rejects(() => mergeTree(key, status.fingerprint), 'dirty');
    expect(readFileSync(join(workspace, 'secrets.txt'), 'utf8')).toBe('user');
    expect(git(workspace, 'rev-parse', 'HEAD')).toBe(status.base);
  });

  it('拒绝伪造的目录联接、管理指针及内部文件暂存', () => {
    const dir = provisionTree(key);
    mkdirSync(join(dir, '.multiagent'));
    save(dir, '.multiagent/private', 'internal');
    git(dir, 'add', '--', '.multiagent/private');
    rejects(() => inspectTree(key), 'unsafe');
    renameSync(join(dir, '.git'), join(dir, 'saved-pointer'));
    save(dir, '.git', `gitdir: ${join(workspace, '.git')}\n`);
    rejects(() => requireTree(key), 'unsafe');
    const moved = join(root, 'moved');
    renameSync(dir, moved);
    symlinkSync(moved, dir, 'junction');
    rejects(() => provisionTree(key), 'unsafe');
    mkdirSync(join(workspace, '.multiagent'));
    change(workspace, '.multiagent/private', 'internal');
    rejects(() => validateRepository(workspace), 'unsafe');
  });
});
