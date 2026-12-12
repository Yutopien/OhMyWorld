import type { RoomTemplateKind } from '../../src/contracts';
import type { JsonObject } from '../../src/types';
import { useRoomText } from '../room-client';
import type { RoomClient } from '../room-client';
import { isJsonObject } from '../settings/PipelineSettings';
import { readSkillNames, useSkillCatalog } from '../skills';

export interface RoomCreateTemplate extends JsonObject {
  templateId: string;
  kind: RoomTemplateKind;
  name: string;
}

export function isRoomCreateTemplate(value: unknown): value is RoomCreateTemplate {
  return isJsonObject(value) && typeof value.templateId === 'string' && typeof value.name === 'string' &&
    (value.kind === 'role' || value.kind === 'organization' || value.kind === 'pipeline');
}

function templateSkillReferences(templates: readonly RoomCreateTemplate[], organizationId: string, pipelineId: string) {
  const roles = new Map(templates.filter(template => template.kind === 'role').map(template => [template.templateId, template]));
  const roleSkills = (role: RoomCreateTemplate | undefined) => isJsonObject(role?.role) ? readSkillNames(role.role.skills) ?? [] : [];
  const organization = templates.find(template => template.kind === 'organization' && template.templateId === organizationId);
  const members = Array.isArray(organization?.members) ? organization.members.filter(isJsonObject) : [];
  const organizationSkills = members.flatMap(member => {
    if (typeof member.name !== 'string' || !organization) return [];
    const role = typeof member.roleTemplateId === 'string' ? roles.get(member.roleTemplateId) : undefined;
    const skills = readSkillNames(member.skills) ?? roleSkills(role);
    return skills.length ? [{ label: `${organization.name} · ${member.name}`, skills }] : [];
  });

  const pipelineSkills: { label: string; skills: string[] }[] = [];
  const pipeline = templates.find(template => template.kind === 'pipeline' && template.templateId === pipelineId);
  if (pipeline && isJsonObject(pipeline.definition) && Array.isArray(pipeline.definition.nodes)) {
    // 预览工序引用的角色模板。Host 可能复用组织里已有的成员。
    const roleIds = new Set(pipeline.definition.nodes.filter(isJsonObject).map(node => node.role));
    for (const id of roleIds) {
      const role = typeof id === 'string' ? roles.get(id) : undefined;
      const skills = roleSkills(role);
      if (role && skills.length) pipelineSkills.push({ label: `${pipeline.name} · ${role.name}`, skills });
    }
  }
  return { organizationSkills, pipelineSkills };
}

export function RoomTemplateSkillPreview({ client, templates, organizationId, pipelineId }: {
  client: RoomClient; templates: readonly RoomCreateTemplate[]; organizationId: string; pipelineId: string;
}) {
  const t = useRoomText();
  const { organizationSkills, pipelineSkills } = templateSkillReferences(templates, organizationId, pipelineId);
  const hasReferences = organizationSkills.length > 0 || pipelineSkills.length > 0;
  const { options, error, loading, retry } = useSkillCatalog(hasReferences ? client : undefined);
  if (!hasReferences) return null;
  if (loading) return <p role="status">{t('正在核对模板技能')}</p>;
  if (error !== undefined) return <p role="status">{t('暂时无法核对模板技能，仍可继续建房。')}{' '}
    <button type="button" onClick={retry}>{t('重试')}</button>
  </p>;
  const installed = new Set(options?.filter(skill => skill.installed).map(skill => skill.name));
  const missing = (references: typeof organizationSkills) => references.map(({ label, skills }) => ({
    label, skills: [...new Set(skills)].filter(name => !installed.has(name)),
  })).filter(item => item.skills.length);
  const organizationMissing = missing(organizationSkills);
  const pipelineMissing = missing(pipelineSkills);
  if (!organizationMissing.length && !pipelineMissing.length) return null;
  return <div className="rm-alert" role="status">
    {organizationMissing.length > 0 && <>
      <p>{t('以下模板技能未安装，运行时会跳过，仍可继续建房。')}</p>
      <ul>{organizationMissing.map(({ label, skills }, index) => <li key={index}>{label} · <code>{skills.join(', ')}</code></li>)}</ul>
    </>}
    {pipelineMissing.length > 0 && <>
      <p>{t('新建工序成员时会跳过以下未安装的角色技能。复用现有成员时，沿用该成员的技能。')}</p>
      <ul>{pipelineMissing.map(({ label, skills }, index) => <li key={index}>{label} · <code>{skills.join(', ')}</code></li>)}</ul>
    </>}
  </div>;
}
