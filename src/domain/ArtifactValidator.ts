import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import type { TaskStatus } from '../state-machines';
import type { JsonObject, MailboxRecord } from '../types';
import { jsonObject, listOf, nonblank, nonnegativeInteger, oneOf, positiveInteger, shape, timestamp } from '../types/schema';

const resultStatuses = ['completed', 'failed', 'blocked'] as const satisfies readonly TaskStatus[];
export type NodeResultStatus = (typeof resultStatuses)[number];
export type ArtifactReference = NonNullable<MailboxRecord['artifacts']>[number];
export type ArtifactValidationErrorCode = 'node/artifact-missing' | 'node/artifact-outside-workspace' |
  'node/artifact-invalid' | 'task/invalid-write-scope';

export class ArtifactValidationError extends Error {
  constructor(readonly code: ArtifactValidationErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ArtifactValidationError';
  }
}

export interface ValidateTaskArtifactsInput {
  readonly workspace: string;
  readonly artifacts: readonly ArtifactReference[];
}

export interface ValidatePipelineArtifactsInput extends ValidateTaskArtifactsInput {
  readonly runId: string;
  readonly stepRunId: string;
  readonly nodeId: string;
  readonly attempt: number;
  readonly status: NodeResultStatus;
  /** 支持结构、值域及组合约束，未支持的 JSON Schema 关键字会返回校验错误。 */
  readonly outputSchema?: JsonObject;
  /** 工作区相对或绝对路径，由节点输出合同显式指定，且须出现在清单中。 */
  readonly outputArtifactPath?: string;
}

export interface TaskArtifactValidation {
  readonly artifacts: readonly ArtifactReference[];
}

export interface PipelineArtifactValidation extends TaskArtifactValidation {
  /** 相对于房间工作区，使用 `/`。 */
  readonly outputRef: string;
}

const artifactReferences = listOf(shape({ path: nonblank }, { role: nonblank }));
const manifestArtifact = shape({ path: nonblank }, {
  role: nonblank,
  mime: nonblank,
  size: nonnegativeInteger,
  sha256: (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{64}$/i.test(value),
});
const isManifest = shape({
  runId: nonblank,
  stepRunId: nonblank,
  nodeId: nonblank,
  attempt: positiveInteger,
  status: oneOf(resultStatuses),
  summary: nonblank,
  artifacts: listOf(manifestArtifact),
  createdAt: timestamp,
}, { data: (value: unknown): value is unknown => z.json().safeParse(value).success });

const windows = process.platform === 'win32';
const absolutePath = windows ? /^(?:[a-z]:\/|\/\/[^/?.][^/]*\/[^/]+(?:\/|$))/i : /^\/(?!\/)/;
const windowsDevice = /^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])(?: *\.|$)/i;
const invalidSegment = /[<>:"|?*\u0000-\u001f\ud800-\udfff]|[ .]$/u;
const badPath = (path: string) => new ArtifactValidationError('node/artifact-outside-workspace', `路径无效或超出房间工作区：${path}`);
const invalidArtifact = (message: string, cause?: unknown) => new ArtifactValidationError('node/artifact-invalid', message, { cause });

interface Workspace {
  readonly configured: string;
  readonly real: string;
}

interface ResolvedArtifact {
  readonly requested: string;
  readonly actualPath: string;
  readonly identity: string;
  readonly reference: ArtifactReference;
}

function withinRelative(root: string, destination: string): string | undefined {
  const suffix = relative(root, destination);
  if (!isAbsolute(suffix) && suffix !== '..' && !suffix.startsWith(`..${sep}`)) return suffix;
  return undefined;
}

function workspacePaths(workspace: string): Workspace {
  try {
    if (!absolutePath.test(windows ? workspace.replaceAll('\\', '/') : workspace)) throw badPath(workspace);
    const configured = resolve(workspace);
    const real = realpathSync.native(configured);
    if (!statSync(real).isDirectory()) throw badPath(workspace);
    return { configured, real };
  } catch (cause) {
    throw new ArtifactValidationError('node/artifact-outside-workspace', `无法访问房间工作区：${workspace}`, { cause });
  }
}

function validSegment(segment: string): boolean {
  return nonblank(segment) && !/[\\/]/u.test(segment) && !invalidSegment.test(segment) &&
    !windowsDevice.test(segment);
}

function relativeRequest(workspace: Workspace, path: string, write: boolean): string {
  if (!nonblank(path)) throw badPath(path);
  const portable = path.replaceAll('\\', '/');
  const absolute = absolutePath.test(windows ? portable : path);
  if (!absolute && /^(?:\/|[a-z]:)/i.test(portable)) throw badPath(path);

  const native = portable.replaceAll('/', sep);
  const root = absolute ? parse(native).root : '';
  let suffix = native.slice(root.length);
  if (write && suffix.endsWith(sep)) suffix = suffix.slice(0, -1);
  if (write && (suffix === '.' || (absolute && suffix === ''))) suffix = '';
  else if (!suffix.split(sep).every(validSegment)) throw badPath(path);

  if (!absolute) return suffix;
  const destination = resolve(root, suffix);
  const requested = withinRelative(workspace.configured, destination) ?? withinRelative(workspace.real, destination);
  if (requested === undefined) throw badPath(path);
  // Windows 的词法比较忽略大小写，实际工作区可能包含区分大小写的目录。
  const anchor = requested === '' ? destination : resolve(destination.slice(0, -requested.length));
  if (realpathSync.native(anchor) !== workspace.real) throw badPath(path);
  return requested;
}

function resolveWorkspacePath(workspace: Workspace, requested: string, displayPath: string, write: boolean): string {
  let current = workspace.real;
  const boundary = workspace.real.endsWith(sep) ? workspace.real : `${workspace.real}${sep}`;
  const pending = requested === '' ? [] : requested.split(sep).reverse();
  let links = 0;
  while (pending.length > 0) {
    const part = pending.pop()!;
    if (part === '..') {
      if (current === workspace.real) throw badPath(displayPath);
      current = dirname(current);
      continue;
    }
    if (part === '.') continue;
    const candidate = join(current, part);
    const entry = lstatSync(candidate, { throwIfNoEntry: false });
    if (entry === undefined) {
      if (write && !pending.includes('..')) return candidate;
      throw new ArtifactValidationError('node/artifact-missing', `产物不存在：${displayPath}`);
    }
    if (entry.isSymbolicLink()) {
      if (++links > 40) throw badPath(displayPath);
      const target = readlinkSync(candidate);
      const absolute = isAbsolute(target);
      const suffix = absolute ? relativeRequest(workspace, target, true) : target;
      const parts = suffix.split(windows ? /[\\/]/ : '/').filter(Boolean);
      if (parts.some(segment => segment !== '.' && segment !== '..' && !validSegment(segment))) throw badPath(displayPath);
      if (absolute) current = workspace.real;
      pending.push(...parts.reverse());
      continue;
    }
    if (pending.length > 0 && !entry.isDirectory()) throw badPath(displayPath);
    // realpath 提供实际大小写并还原 Windows 短文件名。
    current = realpathSync.native(candidate);
    if (current !== workspace.real && !current.startsWith(boundary)) throw badPath(displayPath);
  }
  return current;
}

/** 同步验证写范围，可在任务合同事务内使用。 */
export function validateWriteScope(workspace: string, writeScope: readonly string[]): void {
  if (writeScope.length === 0) return;
  try {
    const paths = workspacePaths(workspace);
    for (const path of writeScope) resolveWorkspacePath(paths, relativeRequest(paths, path, true), path, true);
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : '无法验证任务写范围';
    throw new ArtifactValidationError('task/invalid-write-scope', detail, { cause });
  }
}

function resolveArtifact(workspace: Workspace, artifact: ArtifactReference): ResolvedArtifact {
  const { path, role } = artifact;
  try {
    const requested = relativeRequest(workspace, path, false);
    const actualPath = resolveWorkspacePath(workspace, requested, path, false);
    const info = statSync(actualPath, { bigint: true });
    if (!info.isFile()) throw new ArtifactValidationError('node/artifact-missing', `产物不是普通文件：${path}`);
    const parts = relative(workspace.real, actualPath).split(sep);
    if (!parts.every(validSegment)) throw badPath(path);
    return {
      requested,
      actualPath,
      identity: info.ino === 0n ? actualPath : `${info.dev}:${info.ino}`,
      reference: { path: parts.join('/'), ...(role === undefined ? {} : { role }) },
    };
  } catch (cause) {
    if (cause instanceof ArtifactValidationError) throw cause;
    throw new ArtifactValidationError('node/artifact-missing', `无法读取产物：${path}`, { cause });
  }
}

function resolveArtifacts(workspace: Workspace, artifacts: readonly ArtifactReference[]): ResolvedArtifact[] {
  if (!artifactReferences(artifacts)) throw invalidArtifact('产物引用格式无效');
  const seen = new Set<string>();
  return artifacts.map(artifact => {
    const result = resolveArtifact(workspace, artifact);
    if (seen.has(result.identity)) throw invalidArtifact(`同一文件被重复引用：${artifact.path}`);
    seen.add(result.identity);
    return result;
  });
}

function readJson(artifact: ResolvedArtifact): unknown {
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(artifact.actualPath));
    const value: unknown = JSON.parse(text);
    return value;
  } catch (cause) {
    throw invalidArtifact(`无法读取 JSON 产物：${artifact.reference.path}`, cause);
  }
}

const primitive = z.union([z.string(), z.number(), z.boolean(), z.null()]);
const schemaType = z.enum(['string', 'number', 'integer', 'boolean', 'null', 'object', 'array']);
const nonnegative = z.int().nonnegative();
const schemaKeywords = z.strictObject({
  $schema: z.literal('https://json-schema.org/draft/2020-12/schema').optional(),
  title: z.string().optional(), description: z.string().optional(), $comment: z.string().optional(),
  default: z.json().optional(), examples: z.array(z.json()).optional(),
  type: z.union([schemaType, z.array(schemaType).nonempty()]).optional(),
  const: primitive.optional(), enum: z.array(primitive).nonempty().optional(),
  allOf: z.array(z.unknown()).nonempty().optional(), anyOf: z.array(z.unknown()).nonempty().optional(),
  oneOf: z.array(z.unknown()).nonempty().optional(),
  properties: z.record(z.string(), z.unknown()).optional(), required: z.array(z.string()).optional(),
  additionalProperties: z.unknown().optional(), minProperties: nonnegative.optional(), maxProperties: nonnegative.optional(),
  items: z.unknown().optional(), minItems: nonnegative.optional(), maxItems: nonnegative.optional(),
  uniqueItems: z.boolean().optional(),
  minLength: nonnegative.optional(), maxLength: nonnegative.optional(), pattern: z.string().optional(),
  minimum: z.number().optional(), maximum: z.number().optional(), multipleOf: z.number().positive().optional(),
  exclusiveMinimum: z.number().optional(), exclusiveMaximum: z.number().optional(),
});

type ConvertedSchema = Parameters<typeof z.fromJSONSchema>[0];

// Zod 的反向转换会丢弃部分关键字或关键字组合。只转换已验证的子集，并补齐转换所需的结构。
function prepareOutputSchema(value: unknown): ConvertedSchema {
  if (typeof value === 'boolean') return value;
  const schema = schemaKeywords.parse(value);
  const types = new Set(typeof schema.type === 'string' ? [schema.type] : schema.type);
  const requireType = (present: boolean, compatible: boolean, type: string): void => {
    if (present && !compatible) throw new Error(`outputSchema 约束需声明适用的 ${type} 类型`);
  };
  requireType(schema.properties !== undefined || schema.required !== undefined || schema.additionalProperties !== undefined ||
    schema.minProperties !== undefined || schema.maxProperties !== undefined, types.has('object'), 'object');
  requireType(schema.items !== undefined || schema.minItems !== undefined || schema.maxItems !== undefined ||
    schema.uniqueItems !== undefined, types.has('array'), 'array');
  requireType(schema.pattern !== undefined || schema.minLength !== undefined || schema.maxLength !== undefined,
    types.has('string'), 'string');
  requireType(schema.minimum !== undefined || schema.maximum !== undefined || schema.multipleOf !== undefined ||
    schema.exclusiveMinimum !== undefined || schema.exclusiveMaximum !== undefined,
  types.has('number') || types.has('integer'), 'number / integer');

  // 默认值是 JSON Schema 注解，不能用来补齐缺失的产物数据。
  const { type, const: literal, enum: choices, allOf, anyOf, oneOf, properties, required, additionalProperties,
    items, minLength, maxLength, pattern, minItems, maxItems, uniqueItems, minProperties, maxProperties,
    minimum, maximum, multipleOf, exclusiveMinimum, exclusiveMaximum } = schema;
  const constraints = {
    type, required, pattern, minItems, maxItems, uniqueItems, minProperties, maxProperties, minimum, maximum,
    multipleOf, exclusiveMinimum, exclusiveMaximum,
  };
  const normalized: Exclude<ConvertedSchema, boolean> = Object.fromEntries(
    Object.entries(constraints).filter(([, entry]) => entry !== undefined),
  );
  const definitions = Object.entries(properties ?? {});
  if (required?.some(name => !Object.hasOwn(properties ?? {}, name))) {
    throw new Error('outputSchema 的 required 属性须在 properties 中显式定义');
  }
  if (properties !== undefined) {
    normalized.properties = Object.fromEntries(definitions.map(([name, entry]) => [name, prepareOutputSchema(entry)]));
  }
  if (additionalProperties !== undefined) normalized.additionalProperties = prepareOutputSchema(additionalProperties);
  if (types.has('array')) normalized.items = items === undefined ? true : prepareOutputSchema(items);

  const combined = (allOf ?? []).map(prepareOutputSchema);
  if (literal !== undefined) combined.push({ const: literal });
  if (choices !== undefined) combined.push({ enum: choices });
  if (minLength !== undefined || maxLength !== undefined) {
    // JSON Schema 按 Unicode 码点计数，Zod 普通字符串长度按 UTF-16 单元计数。
    const codePoint = String.raw`(?:[\uD800-\uDBFF][\uDC00-\uDFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]|[^\uD800-\uDFFF])`;
    const minimumLength = minLength ?? 0;
    const lengthPattern = maxLength !== undefined && maxLength < minimumLength
      ? '(?!)' : `^${codePoint}{${minimumLength},${maxLength ?? ''}}(?![\\s\\S])`;
    const lengthCheck = { type: 'string', pattern: lengthPattern } as const;
    combined.push(types.size === 1 ? lengthCheck : { anyOf: [lengthCheck, { type: [...types].filter(item => item !== 'string') }] });
  }
  // Zod 的 JSONSchema 类型把组合子项限制为对象。布尔子项用等价对象表达。
  const asObject = (entry: ConvertedSchema): Exclude<ConvertedSchema, boolean> =>
    entry === true ? {} : entry === false ? { not: {} } : entry;
  if (anyOf !== undefined) combined.push({ anyOf: anyOf.map(entry => asObject(prepareOutputSchema(entry))) });
  if (oneOf !== undefined) combined.push({ oneOf: oneOf.map(entry => asObject(prepareOutputSchema(entry))) });
  if (combined.length > 0) normalized.allOf = combined.map(asObject);
  return normalized;
}

function hasPrototypeKey(value: unknown): boolean {
  return typeof value === 'object' && value !== null &&
    (Object.hasOwn(value, '__proto__') || Object.values(value).some(hasPrototypeKey));
}

function validateOutput(schema: JsonObject, data: unknown): void {
  try {
    // Zod 会跳过 __proto__ 属性，含该键时无法可靠执行属性约束。
    if (!jsonObject(schema) || hasPrototypeKey(schema)) throw new Error('outputSchema 含不支持的 JSON 键或值');
    const validator = z.fromJSONSchema(prepareOutputSchema(schema), { registry: z.registry() });
    if (!hasPrototypeKey(data) && z.json().safeParse(data).success && validator.safeParse(data).success) return;
  } catch (cause) {
    throw invalidArtifact('outputSchema 无效或包含不支持的约束', cause);
  }
  throw invalidArtifact('产物数据不符合 outputSchema');
}

function sameDeclaration(declaration: ResolvedArtifact, reference: ResolvedArtifact): boolean {
  return declaration.identity === reference.identity && relative(declaration.requested, reference.requested) === '';
}

/** 返回任务或工序约定的工作区相对产物目录，执行对象编号可用 taskId 或 stepRunId。 */
export function artifactDirectory(runId: string, subjectId: string, nodeId?: string): string {
  // 已保存的工序仍使用原 ID；早期复合 ID 只在映射目录时编码，清单中的编号保持原样。
  const segment = nodeId !== undefined && subjectId === `${runId}:${nodeId}`
    ? `legacy-${createHash('sha256').update(subjectId).digest('hex').slice(0, 32)}` : subjectId;
  if (!validSegment(runId) || !validSegment(segment)) throw invalidArtifact('运行或执行对象标识不能作为产物目录');
  return `.multiagent/artifacts/${runId}/${segment}`;
}

/** 校验普通任务和流水线工序的提交证据，返回可写入账本或传给下游的引用。 */
export class ArtifactValidator {
  validateTask(input: ValidateTaskArtifactsInput): TaskArtifactValidation {
    if (input.artifacts.length === 0) return { artifacts: [] };
    return { artifacts: resolveArtifacts(workspacePaths(input.workspace), input.artifacts).map(file => file.reference) };
  }

  /** 读取账本引用的已完成工序清单，沿用工作区边界和清单身份校验。 */
  readPipelineOutput(input: Pick<ValidatePipelineArtifactsInput, 'workspace' | 'runId' | 'stepRunId' | 'nodeId' | 'attempt'>,
    outputRef: string): PipelineArtifactValidation {
    const { declared } = this.readManifest({ ...input, status: 'completed' }, outputRef, workspacePaths(input.workspace));
    return { outputRef, artifacts: declared.map(file => file.reference) };
  }

  private readManifest(input: Pick<ValidatePipelineArtifactsInput, 'runId' | 'stepRunId' | 'nodeId' | 'attempt' | 'status'>,
    outputRef: string, workspace: Workspace) {
    const manifestFile = resolveArtifact(workspace, { path: outputRef });
    if (manifestFile.reference.path !== outputRef) throw invalidArtifact('工序清单须位于本次执行的约定路径');
    const manifest = readJson(manifestFile);
    if (!isManifest(manifest)) throw invalidArtifact('工序清单格式无效');
    if (manifest.runId !== input.runId || manifest.stepRunId !== input.stepRunId || manifest.nodeId !== input.nodeId ||
      manifest.attempt !== input.attempt || manifest.status !== input.status) {
      throw invalidArtifact('工序清单与本次执行的身份或状态不一致');
    }
    const declared = resolveArtifacts(workspace, manifest.artifacts.map(({ path, role }) => ({ path, ...(role === undefined ? {} : { role }) })));
    if (declared.some(file => file.identity === manifestFile.identity)) throw invalidArtifact('工序清单不能声明自身为产物');
    return { manifest, declared };
  }

  validatePipeline(input: ValidatePipelineArtifactsInput): PipelineArtifactValidation {
    const outputRef = `${artifactDirectory(input.runId, input.stepRunId, input.nodeId)}/manifest.json`;
    const workspace = workspacePaths(input.workspace);
    const { manifest, declared } = this.readManifest(input, outputRef, workspace);
    for (const reported of resolveArtifacts(workspace, input.artifacts)) {
      if (!declared.some(file => sameDeclaration(file, reported))) {
        throw invalidArtifact(`上报产物未在工序清单中声明：${reported.reference.path}`);
      }
    }
    let data = manifest.data;
    if (input.outputArtifactPath !== undefined) {
      const designated = resolveArtifact(workspace, { path: input.outputArtifactPath });
      if (!declared.some(file => sameDeclaration(file, designated))) throw invalidArtifact('指定的 JSON 产物未在工序清单中声明');
      data = readJson(designated);
    }
    if (input.outputSchema !== undefined) validateOutput(input.outputSchema, data);
    return { outputRef, artifacts: declared.map(file => file.reference) };
  }
}
