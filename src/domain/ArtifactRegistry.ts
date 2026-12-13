import { createHash } from 'node:crypto';
import {
  closeSync, constants, copyFileSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readSync, realpathSync, renameSync, rmSync,
} from 'node:fs';
import { open } from 'node:fs/promises';
import { dirname, isAbsolute, join, posix, toNamespacedPath } from 'node:path';
import type { ArtifactRecord } from '../types';
import { ArtifactValidationError, artifactDirectory } from './ArtifactValidator';

type Integrity = 'verified' | 'missing' | 'corrupt';
const chunkSize = 64 * 1024;
const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
const invalid = (cause?: unknown) => new ArtifactValidationError('node/artifact-invalid', '产物库或历史副本校验失败', { cause });
const missing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === 'ENOENT';

/** 工作区共享内容对象，文件名仅由实际字节的 SHA-256 决定。 */
export function artifactObjectPath(sha256: string): string {
  if (!/^[0-9a-f]{64}$/.test(sha256)) throw invalid();
  return `.multiagent/registry/sha256/${sha256.slice(0, 2)}/${sha256}/blob`;
}

function paths(workspace: string, row: ArtifactRecord) {
  if (!isAbsolute(workspace) || !Number.isSafeInteger(row.size) || row.size < 0 || !Number.isSafeInteger(row.attempt) || row.attempt < 1 ||
      !['task', 'pipeline_step'].includes(row.subjectType)) throw invalid();
  const node = row.subjectType === 'pipeline_step' && row.subjectId.startsWith(`${row.runId}:`)
    ? row.subjectId.slice(row.runId.length + 1) : undefined;
  const prefix = `${artifactDirectory(row.runId, row.subjectId, node)}/history/${row.subjectType}/${row.attempt}/`;
  if (!row.historyPath.startsWith(prefix) || !/^[0-9a-f]{64}\/files\/\d+\/[^/]+$/.test(row.historyPath.slice(prefix.length))) throw invalid();
  return { root: realpathSync.native(workspace), object: artifactObjectPath(row.sha256), history: row.historyPath };
}

// 逐段检查，禁止目录链接、短路径别名、NTFS 数据流及与外部共享 inode 的文件。
function checkedPath(root: string, path: string, createParents = false) {
  const parts = path.split('/');
  let current = root;
  for (const [index, part] of parts.entries()) {
    if (!part || /[\\:\x00-\x1f]|[. ]$/.test(part) || /^(?:nul|aux|prn|con|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part)) throw invalid();
    current = join(current, part);
    const last = index === parts.length - 1;
    if (createParents && !last && !lstatSync(current, { throwIfNoEntry: false })) {
      try { mkdirSync(current); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    }
    if (createParents && last) break;
    const stat = lstatSync(current);
    if (stat.isSymbolicLink() || (last ? !stat.isFile() || stat.nlink !== 1 : !stat.isDirectory()) ||
        realpathSync.native(current) !== current) throw invalid();
  }
  return current;
}

export function fingerprintFile(path: string) {
  const hash = createHash('sha256');
  const chunk = Buffer.allocUnsafe(chunkSize);
  const fd = openSync(path, flags);
  let size = 0;
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1) throw invalid();
    for (let length = readSync(fd, chunk); length > 0; length = readSync(fd, chunk)) {
      hash.update(chunk.subarray(0, length));
      size += length;
    }
  } finally { closeSync(fd); }
  return { sha256: hash.digest('hex'), size };
}

function check(root: string, path: string, row: ArtifactRecord): Integrity {
  try {
    const actual = fingerprintFile(checkedPath(root, path));
    return actual.sha256 === row.sha256 && actual.size === row.size ? 'verified' : 'corrupt';
  } catch (error) { return missing(error) ? 'missing' : 'corrupt'; }
}

function combine(a: Integrity, b: Integrity): Integrity {
  return a === 'corrupt' || b === 'corrupt' ? 'corrupt' : a === 'missing' || b === 'missing' ? 'missing' : 'verified';
}

/** 供同步账本事务在复用既有输出前调用，严禁自动修复不一致的证据。 */
export function verifyArtifactSync(workspace: string, row: ArtifactRecord): Integrity {
  try {
    const { root, history, object } = paths(workspace, row);
    return combine(check(root, history, row), check(root, object, row));
  } catch (error) { return missing(error) ? 'missing' : 'corrupt'; }
}

/** Host 按需核验历史副本和内容库，不把整个大文件读入内存。 */
export async function verifyArtifact(workspace: string, row: ArtifactRecord): Promise<Integrity> {
  async function inspect(root: string, path: string): Promise<Integrity> {
    try {
      const file = await open(checkedPath(root, path), flags);
      try {
        const stat = await file.stat();
        if (!stat.isFile() || stat.nlink !== 1 || stat.size !== row.size) return 'corrupt';
        const hash = createHash('sha256');
        let size = 0;
        for await (const chunk of file.createReadStream({ highWaterMark: chunkSize, autoClose: false })) {
          size += chunk.length;
          hash.update(chunk);
        }
        return size === row.size && hash.digest('hex') === row.sha256 ? 'verified' : 'corrupt';
      } finally { await file.close(); }
    } catch (error) { return missing(error) ? 'missing' : 'corrupt'; }
  }
  try {
    const { root, history, object } = paths(workspace, row);
    return combine(await inspect(root, history), await inspect(root, object));
  } catch (error) { return missing(error) ? 'missing' : 'corrupt'; }
}

/** 仅从已核验的历史副本发布独立对象。已有对象只读复核，绝不覆盖。 */
export function storeArtifact(workspace: string, row: ArtifactRecord): void {
  try {
    const { root, history, object } = paths(workspace, row);
    const destination = checkedPath(root, posix.dirname(object), true);
    if (lstatSync(destination, { throwIfNoEntry: false })) {
      if (check(root, object, row) !== 'verified') throw invalid();
      return;
    }
    // 同卷发布完整目录，竞争者只能复用已验证的对象。崩溃最多留下未发布的临时目录。
    const staging = mkdtempSync(toNamespacedPath(join(dirname(destination), '.pending-')));
    try {
      const blob = join(staging, 'blob');
      copyFileSync(checkedPath(root, history), blob, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
      const actual = fingerprintFile(blob);
      if (actual.size !== row.size || actual.sha256 !== row.sha256) throw invalid();
      try { renameSync(staging, toNamespacedPath(destination)); }
      catch (cause) { if (check(root, object, row) !== 'verified') throw invalid(cause); }
    } finally { rmSync(staging, { recursive: true, force: true }); }
  } catch (error) { throw invalid(error); }
}
