/** 四段房间提示词的名称与原生装配顺序。 */
const PLATFORM = { name: 'multiagent.l0.platform', order: -900 };
const MODE = { name: 'multiagent.l1.mode', order: 10 };
const ROLE = { name: 'multiagent.l2.role', order: 20 };
const TASK = { name: 'multiagent.l3.task', order: 100 };

export const PLATFORM_TEXT = '遵守房间工具权限与工作区边界。使用房间业务工具协作，如实记录结果和产物。';

interface PromptContribution {
  name: string;
  order: number;
  text: string | (() => string);
  interpolate?: boolean;
}

/** DSH 系统提示词服务中用于房间装配的部分。 */
export interface RuntimePrompt<Scope> {
  section(section: PromptContribution): () => void;
  context(context: PromptContribution & { required: true }): () => void;
  assemble(context: { scope: Scope }): Promise<{ sections: readonly { name: string; text: string }[] }>;
}

export async function setupPrompt<Scope>(
  prompt: RuntimePrompt<Scope>, scope: Scope, mode: string, role: () => string, task: () => string,
): Promise<void> {
  if (mode.trim() === '') throw new Error('房间缺少模式提示词');
  prompt.section({ ...PLATFORM, text: PLATFORM_TEXT, interpolate: false });
  prompt.section({ ...MODE, text: mode, interpolate: false });
  prompt.section({ ...ROLE, text: role, interpolate: false });
  prompt.context({ ...TASK, text: task, required: true, interpolate: false });

  const { sections } = await prompt.assemble({ scope });
  const names = sections.map(section => section.name);
  const platformIndex = names.indexOf(PLATFORM.name);
  const modeIndex = names.indexOf(MODE.name);
  const roleIndex = names.indexOf(ROLE.name);
  const identityIndex = names.indexOf('harness:identity');
  const personaIndex = names.indexOf('deployment:persona-prefix');
  if (
    platformIndex < 0 || modeIndex <= platformIndex
    || names.lastIndexOf(PLATFORM.name) !== platformIndex || names.lastIndexOf(MODE.name) !== modeIndex
    || sections[platformIndex]?.text !== PLATFORM_TEXT || sections[modeIndex]?.text !== mode
    || roleIndex <= modeIndex || names.lastIndexOf(ROLE.name) !== roleIndex
    || sections[roleIndex]?.text !== role()
    || (identityIndex !== -1 && identityIndex >= platformIndex)
    || (personaIndex !== -1 && (personaIndex <= platformIndex || personaIndex >= modeIndex))
  ) throw new Error('房间提示词装配无效：请核对平台、模式和角色段的作用域及顺序');
}
