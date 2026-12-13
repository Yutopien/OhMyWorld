import { toTopologyPipeline, validatePipeline } from '../topology';
import type { PipelineRecord, PipelineStepRecord } from '../types';

/** 派发正文和成员提示词使用相同的拓扑顺序。跳过的工序不传递旧清单。 */
export function pipelineInputs(pipeline: PipelineRecord, steps: readonly PipelineStepRecord[], nodeId: string) {
  const incoming = new Set(pipeline.edges.filter(edge => edge.to === nodeId).map(edge => edge.from));
  const refs = validatePipeline(toTopologyPipeline(pipeline)).filter(id => incoming.has(id)).flatMap(id => {
    const step = steps.find(item => item.nodeId === id);
    return step?.status === 'completed' && step.outputRef ? [step.outputRef] : [];
  });
  return { multiple: incoming.size > 1, refs };
}
