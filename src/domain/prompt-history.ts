import type { AgentRecord, JsonObject } from '../types';

type History = NonNullable<AgentRecord['promptHistory']>;

/** 旧档和未编辑的成员隐含 v1。只在首次编辑时持久化原文，不推测创建时间。 */
export function promptHistory(member: AgentRecord): History {
  return member.promptHistory?.map(entry => ({ ...entry })) ??
    [{ version: 1, rolePrompt: member.promptProfile.rolePrompt ?? '' }];
}

export function promptVersion(member: AgentRecord): number {
  return member.promptHistory?.length ?? 1;
}

/** 仅记录 L2 正文；恢复也是一次向前写入，不回退角色绑定或其他成员配置。 */
export function revisePrompt(
  member: AgentRecord, promptProfile: AgentRecord['promptProfile'], createdAt: number, restoredFrom?: number,
): AgentRecord {
  const rolePrompt = promptProfile.rolePrompt ?? '';
  if (restoredFrom === undefined && rolePrompt === (member.promptProfile.rolePrompt ?? '')) {
    return { ...member, promptProfile };
  }
  const history = promptHistory(member);
  history.push({ version: history.length + 1, rolePrompt, createdAt,
    ...(restoredFrom === undefined ? {} : { restoredFrom }) });
  return { ...member, promptProfile, promptHistory: history };
}

export function promptAuditDetail(previous: AgentRecord, updated: AgentRecord): JsonObject {
  const previousPromptVersion = promptVersion(previous);
  if (previousPromptVersion === promptVersion(updated)) return {};
  const restoredFrom = updated.promptHistory?.at(-1)?.restoredFrom;
  return { previousPromptVersion, promptVersion: promptVersion(updated),
    ...(restoredFrom === undefined ? {} : { restoredFrom }) };
}
