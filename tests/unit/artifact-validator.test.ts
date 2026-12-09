import { linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ArtifactValidationError, ArtifactValidator, artifactDirectory, validateWriteScope } from '../../src/domain';
import type { ArtifactValidationErrorCode, ValidatePipelineArtifactsInput } from '../../src/domain';

const manifestPath = '.multiagent/artifacts/run-1/step-1/manifest.json';
const run = { runId: 'run-1', stepRunId: 'step-1', nodeId: 'node-1', attempt: 2, status: 'completed' } as const;
const report = { path: 'docs/结果.txt', role: 'report' };
const validator = new ArtifactValidator();
let temp: string;
let workspace: string;
let outside: string;

beforeEach(() => {
  temp = realpathSync.native(mkdtempSync(join(tmpdir(), 'dsh-artifact-')));
  workspace = join(temp, 'workspace');
  outside = join(temp, 'workspace-sibling');
  mkdirSync(workspace);
  mkdirSync(outside);
});

afterEach(() => rmSync(temp, { recursive: true, force: true }));

function put(path: string, content = '交付内容'): void {
  const target = join(workspace, path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content);
}

function putManifest(overrides: Record<string, unknown> = {}): void {
  put(manifestPath, JSON.stringify({
    ...run, summary: '生成交付产物', artifacts: [report], createdAt: 1_800_000_000_000, ...overrides,
  }));
}

function pipeline(overrides: Partial<ValidatePipelineArtifactsInput> = {}) {
  return validator.validatePipeline({ workspace, ...run, artifacts: [], ...overrides });
}

function expectCode(operation: () => unknown, code: ArtifactValidationErrorCode): void {
  expect(operation).toThrow(ArtifactValidationError);
  expect(operation).toThrow(expect.objectContaining({ code }));
}

function directoryLink(path: string, target: string): void {
  symlinkSync(target, join(workspace, path), process.platform === 'win32' ? 'junction' : 'dir');
}

describe('普通任务产物校验', () => {
  it('为任务和工序提供约定的工作区相对产物目录', () => {
    expect(artifactDirectory('run-1', 'task-1')).toBe('.multiagent/artifacts/run-1/task-1');
    expect(`${artifactDirectory(run.runId, run.stepRunId)}/manifest.json`).toBe(manifestPath);
    expectCode(() => artifactDirectory('run-1', '..'), 'node/artifact-invalid');
  });

  it('旧工序编号保留在清单身份中，同时使用跨平台目录', () => {
    const legacy = { ...run, stepRunId: `${run.runId}:${run.nodeId}` };
    const directory = artifactDirectory(legacy.runId, legacy.stepRunId, legacy.nodeId);
    expect(directory).toMatch(/^\.multiagent\/artifacts\/run-1\/legacy-[a-f0-9]{32}$/);
    const outputRef = `${directory}/manifest.json`;
    put(report.path);
    put(outputRef, JSON.stringify({ ...legacy, summary: '继续旧工序', artifacts: [report], createdAt: 1_800_000_000_000 }));
    expect(pipeline(legacy)).toEqual({ outputRef, artifacts: [report] });
    expectCode(() => artifactDirectory(legacy.runId, legacy.stepRunId, 'other'), 'node/artifact-invalid');
  });

  it('返回可读取的工作区相对路径', () => {
    put(report.path);
    const result = validator.validateTask({ workspace, artifacts: [{ ...report, path: join(workspace, report.path) }] });
    expect(result).toEqual({ artifacts: [report] });
    expect(readFileSync(join(workspace, result.artifacts[0]!.path), 'utf8')).toBe('交付内容');
    expect(validator.validateTask({ workspace, artifacts: [] })).toEqual({ artifacts: [] });
  });

  it('拒绝不存在的路径及目录', () => {
    mkdirSync(join(workspace, 'docs'));
    for (const path of ['docs', report.path]) {
      expectCode(() => validator.validateTask({ workspace, artifacts: [{ path }] }), 'node/artifact-missing');
    }
  });

  it.each(['../workspace-sibling/file', 'docs/../file', 'docs\\..\\file', 'C:report.json',
    'C:../file', 'file:stream', '\\file', 'file.', 'docs//file', 'file\0.txt', 'NUL.txt'])('拒绝无效路径或路径穿越 %j', path => {
    expectCode(() => validator.validateTask({ workspace, artifacts: [{ path }] }), 'node/artifact-outside-workspace');
  });

  it('拒绝工作区外的文件和越界链接', () => {
    const target = join(outside, 'file.txt');
    writeFileSync(target, '外部文件');
    directoryLink('external', outside);
    for (const path of [target, 'external/file.txt']) {
      expectCode(() => validator.validateTask({ workspace, artifacts: [{ path }] }), 'node/artifact-outside-workspace');
    }
  });

  it('解析工作区内链接并拒绝通过别名重复引用同一文件', () => {
    put(report.path);
    directoryLink('alias', join(workspace, 'docs'));
    const alias = { path: 'alias/结果.txt', role: 'report' };
    expect(validator.validateTask({ workspace, artifacts: [alias] })).toEqual({ artifacts: [report] });
    expectCode(() => validator.validateTask({ workspace, artifacts: [report, alias] }), 'node/artifact-invalid');
  });
});

describe('流水线工序产物校验', () => {
  it('校验约定路径上的清单并返回下游可读取的引用', () => {
    put(report.path);
    put('extra.txt');
    putManifest({ artifacts: [{ ...report, mime: 'text/plain', size: 12, sha256: 'a'.repeat(64) }, { path: 'extra.txt' }] });
    const result = pipeline({ artifacts: [{ path: join(workspace, report.path) }] });
    expect(result).toEqual({ outputRef: manifestPath, artifacts: [report, { path: 'extra.txt' }] });
    expect(JSON.parse(readFileSync(join(workspace, result.outputRef), 'utf8'))).toMatchObject(run);
    for (const { path } of result.artifacts) expect(readFileSync(join(workspace, path), 'utf8')).toBe('交付内容');
  });

  it('要求清单位于约定路径并使用合法的 UTF-8 和 JSON', () => {
    put('manifest.json', JSON.stringify(run));
    expectCode(() => pipeline(), 'node/artifact-missing');
    put(manifestPath, '{"runId":');
    expectCode(() => pipeline(), 'node/artifact-invalid');
    writeFileSync(join(workspace, manifestPath), Buffer.from([0x7b, 0xff, 0x7d]));
    expectCode(() => pipeline(), 'node/artifact-invalid');
  });

  it.each([
    { runId: 'run-2' }, { stepRunId: 'step-2' }, { nodeId: 'node-2' },
    { attempt: 1 }, { attempt: '2' }, { status: 'failed' }, { status: 'running' },
  ])('拒绝执行身份或状态不一致的清单 %j', mismatch => {
    put(report.path);
    putManifest(mismatch);
    expectCode(() => pipeline(), 'node/artifact-invalid');
  });

  it.each(['failed', 'blocked'] as const)('接受状态一致的工序清单 %s', status => {
    putManifest({ status, artifacts: [] });
    expect(pipeline({ status })).toEqual({ outputRef: manifestPath, artifacts: [] });
  });

  it.each([
    { summary: undefined }, { createdAt: -1 }, { artifacts: null }, { artifacts: ['docs/结果.txt'] },
    { artifacts: [{ ...report, role: 3 }] }, { artifacts: [{ ...report, mime: '' }] },
    { artifacts: [{ ...report, size: 0.5 }] }, { artifacts: [{ ...report, sha256: 'bad' }] },
  ])('拒绝清单字段结构错误 %j', fields => {
    put(report.path);
    putManifest(fields);
    expectCode(() => pipeline(), 'node/artifact-invalid');
  });

  it('逐一校验声明的文件并拒绝上报未声明的文件', () => {
    put(report.path);
    put('undeclared.txt');
    putManifest({ artifacts: [report, { path: 'absent.txt' }] });
    expectCode(() => pipeline({ artifacts: [report] }), 'node/artifact-missing');
    putManifest();
    expectCode(() => pipeline({ artifacts: [{ path: 'undeclared.txt' }] }), 'node/artifact-invalid');
  });

  it('拒绝重复声明、清单自引用和未声明的硬链接别名', () => {
    put(report.path);
    linkSync(join(workspace, report.path), join(workspace, 'alias.txt'));
    putManifest({ artifacts: [report, { path: 'alias.txt' }] });
    expectCode(() => pipeline(), 'node/artifact-invalid');
    putManifest({ artifacts: [{ path: manifestPath }] });
    expectCode(() => pipeline(), 'node/artifact-invalid');
    putManifest();
    expectCode(() => pipeline({ artifacts: [{ path: 'alias.txt' }] }), 'node/artifact-invalid');
  });

  it('拒绝含路径穿越的运行标识及经链接越界的产物声明', () => {
    writeFileSync(join(outside, 'payload.json'), '{}');
    directoryLink('external', outside);
    putManifest({ artifacts: [{ path: 'external/payload.json' }] });
    expectCode(() => pipeline(), 'node/artifact-outside-workspace');
    expectCode(() => pipeline({ runId: '../run-1' }), 'node/artifact-invalid');
    expectCode(() => pipeline({ stepRunId: 'other\\step-1' }), 'node/artifact-invalid');
  });

  it('拒绝将约定的清单目录链接到工作区内外的其他目录', () => {
    const manifestDir = dirname(manifestPath);
    mkdirSync(join(workspace, dirname(manifestDir)), { recursive: true });
    const content = JSON.stringify({ ...run, summary: '交付', artifacts: [], createdAt: 1 });
    writeFileSync(join(outside, 'manifest.json'), content);
    directoryLink(manifestDir, outside);
    expectCode(() => pipeline(), 'node/artifact-outside-workspace');
    rmSync(join(workspace, manifestDir));
    put('different-step/manifest.json', content);
    directoryLink(manifestDir, join(workspace, 'different-step'));
    expectCode(() => pipeline(), 'node/artifact-invalid');
  });

  const outputSchema = {
    type: 'object', properties: { count: { type: 'integer', minimum: 1 }, label: { type: 'string', minLength: 2 } },
    required: ['count', 'label'], additionalProperties: false,
  };

  it('校验内嵌数据的 Unicode 字符长度、必填字段和数值边界', () => {
    put(report.path);
    putManifest({ data: { count: 2, label: '🚀物' } });
    expect(pipeline({ outputSchema }).outputRef).toBe(manifestPath);
    for (const data of [undefined, { count: 2 }, { count: 2, label: '🚀' }, { count: 0, label: '报告' },
      { count: 1, label: '报告', extra: true }]) {
      putManifest({ data });
      expectCode(() => pipeline({ outputSchema }), 'node/artifact-invalid');
    }
  });

  it('按输出模式校验显式指定的 JSON 产物', () => {
    const selected = { path: 'result.json' };
    put(selected.path, '{"count":1,"label":"报告"}');
    put('other.json', 'null');
    putManifest({ artifacts: [{ path: 'other.json' }, selected], data: null });
    expect(pipeline({ outputSchema, outputArtifactPath: selected.path }).artifacts).toContainEqual(selected);
    expectCode(() => pipeline({ outputSchema }), 'node/artifact-invalid');
    expectCode(() => pipeline({ outputSchema, outputArtifactPath: 'other.json' }), 'node/artifact-invalid');
    put('undeclared.json', '{"count":1,"label":"报告"}');
    expectCode(() => pipeline({ outputSchema, outputArtifactPath: 'undeclared.json' }), 'node/artifact-invalid');
    put(selected.path, '{bad');
    expectCode(() => pipeline({ outputSchema, outputArtifactPath: selected.path }), 'node/artifact-invalid');
  });

  it('在省略元素模式时仍校验数组长度，并同时执行枚举与类型约束', () => {
    putManifest({ artifacts: [], data: [1] });
    expectCode(() => pipeline({ outputSchema: { type: 'array', minItems: 2 } }), 'node/artifact-invalid');
    putManifest({ artifacts: [], data: 'x' });
    expectCode(() => pipeline({ outputSchema: { type: 'string', enum: ['x'], minLength: 2 } }), 'node/artifact-invalid');
    expect(pipeline({ outputSchema: { type: 'string', enum: ['x', 2], minLength: 1 } }).outputRef).toBe(manifestPath);
  });

  it('拒绝 Zod 会静默跳过的对象属性', () => {
    putManifest({ artifacts: [], data: { ['__proto__']: 'wrong' } });
    expectCode(() => pipeline({ outputSchema: { type: 'object', additionalProperties: { type: 'integer' } } }),
      'node/artifact-invalid');
    putManifest({ artifacts: [], data: {} });
    expectCode(() => pipeline({ outputSchema: { type: 'object', properties: { ['__proto__']: { type: 'integer' } } } }),
      'node/artifact-invalid');
  });

  it('拒绝不受支持或格式错误的模式约束，包括嵌套约束', () => {
    putManifest({ artifacts: [], data: { count: 1 } });
    for (const outputSchema of [
      { type: 'object', properties: { count: { type: 'number', badKeyword: 2 } } },
      { type: 'object', if: { type: 'object' }, then: false },
      { type: 'object', properties: { count: { type: 'integer', minimum: '0' } } },
      { type: 'object', properties: { date: { type: 'string', format: 'unrecognized' } } },
      { type: 'object', properties: { trigger: { type: 'string' } }, dependentRequired: { trigger: ['target'] } },
    ]) {
      expectCode(() => pipeline({ outputSchema }), 'node/artifact-invalid');
    }
  });
});

describe('任务写范围校验', () => {
  it('允许实际工作区内已存在的路径和待创建的目标', () => {
    put(report.path);
    directoryLink('alias', join(workspace, 'docs'));
    directoryLink('future', join(workspace, 'docs', 'missing'));
    expect(() => validateWriteScope(workspace, ['.', 'docs/', report.path, 'new/deep/file',
      join(workspace, 'docs', 'future.md'), 'alias/future.md', 'future/future.md'])).not.toThrow();
    expect(() => validateWriteScope(workspace, [])).not.toThrow();
  });

  it('拒绝越界绝对路径、路径穿越、无效路径和非目录的祖先路径', () => {
    put('regular.txt');
    for (const path of [outside, join(outside, 'new.txt'), '../new.txt', 'docs/../new.txt', 'docs\\..\\new.txt',
      'C:new.txt', 'C:.', 'C:\\outside', 'new.txt:stream', '\\new.txt', 'new\0.txt', 'regular.txt/child']) {
      expectCode(() => validateWriteScope(workspace, [path]), 'task/invalid-write-scope');
    }
  });

  it('拒绝越界链接，包括指向不存在目标的链接及绕出后返回的链接', () => {
    directoryLink('external', outside);
    directoryLink('dangling', join(outside, 'missing'));
    symlinkSync(workspace, join(outside, 'return'), process.platform === 'win32' ? 'junction' : 'dir');
    directoryLink('reentry', join(outside, 'return'));
    for (const path of ['external', 'external/new/deep.txt', 'dangling', 'dangling/new/deep.txt', 'reentry/new.txt']) {
      expectCode(() => validateWriteScope(workspace, [path]), 'task/invalid-write-scope');
    }
  });
});
