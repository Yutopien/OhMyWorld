import { modelReference, tools } from './configuration';
import { defineTable, dictionary, integerBetween, jsonObject, listOf, nonblank, positiveInteger, shape } from './schema';
import type { Infer } from './schema';

const pipelineNode = shape({
  nodeId: nonblank,
  role: nonblank,
  inputContract: jsonObject,
  outputContract: jsonObject,
  completionCriteria: nonblank,
}, {
  tools,
  model: modelReference,
  outputSchema: jsonObject,
  reworkTo: nonblank,
  maxReworks: integerBetween(1, 5),
});
export type PipelineNode = Infer<typeof pipelineNode>;

// 节点引用关系、弱连通 DAG 与返工祖先规则由上层校验，这里只检查持久化的数据形状。
const pipelineDefinitionFields = {
  nodes: listOf(pipelineNode),
  edges: listOf(shape({ from: nonblank, to: nonblank })),
  agentBindings: dictionary(nonblank),
};
const pipelineTemplateFields = { templateVersion: positiveInteger };
export const pipelineDefinition = shape(pipelineDefinitionFields, pipelineTemplateFields);
export type PipelineDefinition = Infer<typeof pipelineDefinition>;

/** 保存房间自己的流水线定义，自定义流水线可省略模板版本。 */
export const pipelineSchema = defineTable('pipelineId', shape({
  pipelineId: nonblank,
  roomId: nonblank,
  ...pipelineDefinitionFields,
}, pipelineTemplateFields));

export type PipelineRecord = Infer<typeof pipelineSchema.is>;
