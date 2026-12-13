import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

export type TreeKey = { workspace: string; roomId: string; agentId: string };
export type TreeStatus = {
  branch: string; directory: string; target: string; head: string; base: string; changes: string[];
  ahead: number; mergeFiles: string[]; conflicts: string[]; targetDirty: boolean; fingerprint: string;
};

type Repository = { root: string; common: string; admin: string; head: string; branch: string };
type Binding = { id: string; branch: string; directory: string; marker: string; main: Repository };
const objectId = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const internal = /^\.multiagent(?:\/|$)/i;
const scope = ['--', '.', ':(exclude,top,icase).multiagent'];

function fail(code: string, message: string): never {
  throw Object.assign(new Error(message), { code: `worktree/${code}` });
}
function unsafe(): never { return fail('unsafe', '工作树、分支、内部文件或仓库绑定不安全，请人工核验'); }
function missing(): never { return fail('missing', '工作树或绑定记录缺失，请人工核验，未自动重建'); }

/** 不经过 shell。禁止继承调用方的 Git 定位、索引、配置和身份覆盖。 */
function run(cwd: string, args: string[], accepted = [0]) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  const result = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false',
    '-c', 'commit.gpgSign=false', '-c', 'submodule.recurse=false', '-c', 'gc.auto=0', '-c', 'maintenance.auto=false', ...args], {
    cwd, shell: false, windowsHide: true, maxBuffer: 32 * 1024 * 1024, timeout: 60_000,
    env: { ...env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', GIT_NO_REPLACE_OBJECTS: '1', LC_ALL: 'C' },
  });
  if (result.error || result.status === null || !accepted.includes(result.status)) {
    const detail = result.stderr?.toString().trim().slice(0, 600);
    fail('git', `Git ${args[0]} 执行失败${detail ? ` · ${detail}` : ''}`);
  }
  const text = result.stdout.toString('utf8');
  if (!Buffer.from(text).equals(result.stdout)) unsafe();
  return { text, status: result.status };
}
const git = (cwd: string, ...args: string[]) => run(cwd, args).text.replace(/\r?\n$/, '');
const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false });

/** 逐段检查路径，拒绝经由目录链接或联接点到达另一个仓库。 */
function directory(path: string): string {
  if (!isAbsolute(path) || /[\0\r\n]/.test(path)) unsafe();
  const absolute = resolve(path);
  for (let current = absolute; dirname(current) !== current; current = dirname(current)) {
    const info = stat(current);
    if (!info) missing();
    if (info.isSymbolicLink() || !info.isDirectory()) unsafe();
  }
  return realpathSync.native(absolute);
}
function readRegular(path: string) {
  const info = stat(path);
  if (!info) missing();
  if (!info.isFile() || info.nlink !== 1 || info.size > 64 * 1024) unsafe();
  return readFileSync(path, 'utf8').trimEnd();
}
function repository(workspace: string): Repository {
  const root = directory(workspace);
  const dot = stat(join(root, '.git'));
  if (!dot) fail('not-repository', '工作区必须是已有提交的 Git 仓库根目录');
  if (!dot.isDirectory() && !dot.isFile()) unsafe();
  const result = run(root, ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir', '--absolute-git-dir',
    'HEAD', '--symbolic-full-name', 'HEAD'], [0, 128]);
  const [top, common, admin, head, ref, extra] = result.text.trimEnd().split(/\r?\n/);
  if (result.status || !top || !common || !admin || !head || !objectId.test(head) || extra !== undefined) {
    fail('not-repository', '需要有效的 Git 根目录和已提交的 HEAD');
  }
  if (!ref?.startsWith('refs/heads/')) fail('detached', '请先切换到本地分支');
  if (directory(top) !== root) unsafe();
  const repo = { root, common: directory(common), admin: directory(admin), head, branch: ref.slice(11) };
  if (['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-apply', 'rebase-merge', 'sequencer', 'index.lock']
    .some(name => stat(join(repo.admin, name)))) fail('busy', 'Git 操作未结束，请先处理当前仓库状态');
  // --with-tree 同时覆盖已暂存的新文件和索引里已删除的既有内部路径。
  if (git(root, 'ls-files', '-z', `--with-tree=${head}`, '--', ':(icase,top).multiagent')) unsafe();
  return repo;
}

function checked<T>(action: () => T): T {
  try { return action(); } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code?.startsWith('worktree/')) throw error;
    fail('unsafe', '无法安全访问工作树或 Git 管理目录');
  }
}
export function validateRepository(workspace: string): void { checked(() => repository(workspace)); }

function binding(key: TreeKey): Binding {
  if (!key.roomId?.trim() || !key.agentId?.trim() || key.roomId === key.agentId) fail('invalid-key', '只允许为非根成员分配工作树');
  const main = repository(key.workspace);
  const id = createHash('sha256').update(JSON.stringify([main.root, key.roomId, key.agentId])).digest('hex').slice(0, 32);
  const directory = join(dirname(main.root), `.dsh-worktree-${id}`);
  if (directory === main.root || dirname(main.root) === main.root) unsafe();
  return { id, main, branch: `dsh-room/${id}`, directory, marker: join(main.common, 'dsh-room-worktrees', `${id}.json`) };
}

/** 同一 common dir 下的创建、提交、合并串行；崩溃遗留的锁由用户核验。 */
function exclusive<T>(key: TreeKey, operation: (tree: Binding) => T): T {
  return checked(() => withLock(key, operation));
}
function withLock<T>(key: TreeKey, operation: (tree: Binding) => T): T {
  const tree = binding(key);
  const parent = dirname(tree.marker);
  if (!stat(parent)) mkdirSync(parent, { recursive: true });
  if (directory(parent) !== parent) unsafe();
  const lock = join(parent, 'operation.lock');
  let fd: number;
  try { fd = openSync(lock, 'wx'); } catch { return fail('busy', '该仓库已有工作树操作或锁文件'); }
  try {
    const current = binding(key);
    if (tree.marker !== current.marker || current.main.branch !== tree.main.branch) unsafe();
    return operation(current);
  } finally { closeSync(fd); unlinkSync(lock); }
}

function member(tree: Binding): Repository {
  const { main, branch, directory: cwd } = tree;
  if (directory(cwd) !== cwd) unsafe();
  const pointer = readRegular(join(cwd, '.git'));
  if (!pointer.startsWith('gitdir: ')) unsafe();
  const admin = directory(resolve(cwd, pointer.slice(8)));
  if (dirname(admin) !== join(main.common, 'worktrees') ||
      resolve(admin, readRegular(join(admin, 'gitdir'))) !== join(cwd, '.git') ||
      directory(resolve(admin, readRegular(join(admin, 'commondir')))) !== main.common) unsafe();
  const repo = repository(cwd);
  if (repo.common !== main.common || repo.branch !== branch || repo.admin !== admin || branch === main.branch) unsafe();
  return repo;
}
function identity(tree: Binding, repo: Repository) {
  return JSON.stringify([tree.id, tree.main.root, tree.main.branch, tree.main.common, repo.admin, repo.root, repo.branch]);
}
function requireMember(tree: Binding) {
  if (directory(dirname(tree.marker)) !== dirname(tree.marker)) unsafe();
  const marker = readRegular(tree.marker);
  const repo = member(tree);
  if (marker !== identity(tree, repo)) unsafe();
  return repo;
}

export function provisionTree(key: TreeKey): string {
  return exclusive(key, tree => {
    if (stat(tree.marker)) return requireMember(tree).root;
    if (stat(tree.directory)) unsafe();
    const admins = join(tree.main.common, 'worktrees');
    if (stat(admins) && directory(admins) !== admins) unsafe();
    if (run(tree.main.root, ['show-ref', '--verify', '--quiet', `refs/heads/${tree.branch}`], [0, 1]).status === 0) missing();
    if (git(tree.main.root, 'worktree', 'list', '--porcelain', '-z').split('\0').some(field =>
      field.startsWith('worktree ') && resolve(field.slice(9)) === tree.directory)) missing();
    git(tree.main.root, 'worktree', 'add', '--no-track', '-b', tree.branch, '--', tree.directory, tree.main.head);
    const repo = member(tree);
    if (repo.head !== tree.main.head) unsafe();
    writeFileSync(tree.marker, identity(tree, repo), { flag: 'wx', flush: true });
    return repo.root;
  });
}
export function requireTree(key: TreeKey): string { return checked(() => requireMember(binding(key)).root); }

function changes(repo: Repository, hash: ReturnType<typeof createHash>) {
  const index = git(repo.root, 'ls-files', '--stage', '-z');
  if (index.split('\0').some(line => internal.test(line.slice(line.indexOf('\t') + 1)))) unsafe();
  const status = git(repo.root, 'status', '--porcelain=v1', '--no-renames', '-z', '--untracked-files=all', ...scope);
  hash.update(JSON.stringify([index, status]));
  const chunk = Buffer.allocUnsafe(64 * 1024);
  return status.split('\0').filter(Boolean).map(entry => {
    const path = entry.slice(3);
    const absolute = resolve(repo.root, path);
    const local = relative(repo.root, absolute);
    if (!local || isAbsolute(local) || local === '..' || local.startsWith(`..${sep}`) || internal.test(path)) unsafe();
    const info = stat(absolute);
    if (!info) hash.update('deleted');
    else {
      if (!info.isFile() || info.nlink !== 1 || realpathSync.native(absolute) !== absolute) unsafe();
      const content = createHash('sha256');
      const fd = openSync(absolute, 'r');
      try {
        for (let n = readSync(fd, chunk); n; n = readSync(fd, chunk)) content.update(chunk.subarray(0, n));
      } finally { closeSync(fd); }
      hash.update(`${info.mode}:${content.digest('hex')}`);
    }
    return path;
  });
}

function inspect(tree: Binding) {
  const repo = requireMember(tree);
  const { root, head: base, branch: target } = tree.main;
  const { branch, directory } = tree;
  const { head } = repo;
  const hash = createHash('sha256').update(JSON.stringify([branch, directory, target, head, base]));
  const targetDirty = changes(tree.main, hash).length > 0;
  const paths = changes(repo, hash);
  const ahead = Number(git(root, 'rev-list', '--count', `${base}..${head}`));
  let merged = '';
  let conflicts: string[] = [];
  if (ahead) {
    const result = run(root, ['merge-tree', '--write-tree', '--name-only', '-z', base, head], [0, 1]);
    const [oid, ...names] = result.text.split('\0');
    if (!oid || !objectId.test(oid)) unsafe();
    merged = oid;
    if (result.status) conflicts = names.slice(0, names.indexOf(''));
    if (result.status && !conflicts.length) fail('conflict', '合并预检发现冲突');
  }
  const mergeFiles = merged && !conflicts.length
    ? git(root, 'diff', '--no-renames', '--name-only', '-z', base, merged, '--').split('\0').filter(Boolean) : [];
  if (mergeFiles.some(path => internal.test(path))) unsafe();
  const status: TreeStatus = { branch, directory, target, head, base, changes: paths, ahead, mergeFiles, conflicts, targetDirty,
    fingerprint: hash.update(JSON.stringify([merged, conflicts, mergeFiles])).digest('hex') };
  return { status, merged };
}
export function inspectTree(key: TreeKey): TreeStatus { return checked(() => inspect(binding(key)).status); }

function expected(tree: Binding, fingerprint: string) {
  const snapshot = inspect(tree);
  if (snapshot.status.fingerprint !== fingerprint) fail('stale', '分支、索引或文件已变化，请重新预览');
  return snapshot;
}
function checkHeads(status: TreeStatus, root: string) {
  for (const [cwd, head, branch] of [[root, status.base, status.target], [status.directory, status.head, status.branch]] as const) {
    const actual = git(cwd, 'rev-parse', 'HEAD', '--symbolic-full-name', 'HEAD').split(/\r?\n/);
    if (actual[0] !== head || actual[1] !== `refs/heads/${branch}`) fail('stale', '工作树分支已变化，请重新预览');
  }
}
export function commitTree(key: TreeKey, fingerprint: string, message: string): TreeStatus {
  if (!message?.trim() || message.includes('\0')) fail('empty', '请填写有效的提交说明');
  return exclusive(key, tree => {
    const { status } = expected(tree, fingerprint);
    if (!status.changes.length) fail('empty', '成员工作树没有可提交的代码');
    checkHeads(status, tree.main.root);
    git(tree.directory, 'add', '--all', ...scope);
    git(tree.directory, 'commit', '--no-verify', '-m', message);
    return inspect(tree).status;
  });
}

export function mergeTree(key: TreeKey, fingerprint: string): TreeStatus {
  return exclusive(key, tree => {
    const { status, merged } = expected(tree, fingerprint);
    if (status.targetDirty || status.changes.length) fail('dirty', '主工作区或成员工作树有未提交更改');
    if (status.conflicts.length) fail('conflict', '存在合并冲突，请人工处理后重试');
    if (!status.ahead) return status;
    const { root } = tree.main;
    const { head, base } = status;
    // Git status 不列出忽略文件，新增路径必须逐层检查文件和目录碰撞。
    const additions = git(root, 'diff', '--no-renames', '--diff-filter=A', '--name-only', '-z', base, merged, '--');
    for (const path of additions.split('\0').filter(Boolean)) {
      const file = join(root, path);
      if (stat(file)) fail('dirty', '目标路径已有本地文件，不能覆盖');
      for (let parent = dirname(file); parent !== root; parent = dirname(parent)) {
        if (parent === dirname(parent)) unsafe();
        const existing = stat(parent);
        if (existing && !existing.isDirectory()) fail('dirty', '目标目录与本地文件冲突');
      }
    }
    // 分叉时先生成双亲提交，仅对已预检的不可变提交做快进，绝不在主目录试合并。
    const fast = run(root, ['merge-base', '--is-ancestor', base, head], [0, 1]).status === 0;
    const next = fast ? head : git(root, 'commit-tree', merged, '-p', base, '-p', head, '-m', `Merge ${tree.branch}`);
    if (!objectId.test(next)) unsafe();
    checkHeads(status, root);
    git(root, 'merge', '--ff-only', '--no-edit', '--no-autostash', '--no-overwrite-ignore', next);
    return inspect({ ...tree, main: repository(root) }).status;
  });
}
