import { defineTable, nonblank, nonnegativeInteger, oneOf, positiveInteger, shape, timestamp } from './schema';
import type { Infer } from './schema';

const windowsDevice = /^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])(?: *\.|$)/i;
const invalidSegment = /[\\<>:"|?*\u0000-\u001f\ud800-\udfff]|[ .]$/u;

// 账本只接受以 / 分隔的相对路径。实际文件及符号链接边界在文件操作时核验。
function relativePath(value: unknown): value is string {
  return nonblank(value) && value.split('/').every(segment =>
    nonblank(segment) && !invalidSegment.test(segment) && !windowsDevice.test(segment));
}

/** 同一任务或工序按执行次数区分产物版本，账本只记录索引和内容摘要。 */
export const artifactSchema = defineTable('artifactId', shape({
  artifactId: nonblank,
  roomId: nonblank,
  runId: nonblank,
  subjectType: oneOf(['task', 'pipeline_step']),
  subjectId: nonblank,
  attempt: positiveInteger,
  source: relativePath,
  historyPath: relativePath,
  sha256: (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{64}$/i.test(value),
  size: nonnegativeInteger,
  createdAt: timestamp,
}, { role: nonblank, mime: nonblank }));

export type ArtifactRecord = Infer<typeof artifactSchema.is>;
