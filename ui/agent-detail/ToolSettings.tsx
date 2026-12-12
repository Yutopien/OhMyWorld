import { useState } from 'react';
import type { MemberConfigSettings } from '../../src/contracts';
import type { AgentRecord, BudgetConfig } from '../../src/types';
import { useRoomText } from '../room-client';
import type { RoomClient } from '../room-client';
import { SkillPicker } from '../skills';

export interface ToolDraft { restrict: boolean; allow: string; deny: string; temporaryOverride: boolean }

function names(text: string): string[] {
  return [...new Set(text.split(/[\n,]/u).map(item => item.trim()).filter(Boolean))];
}

export function toolDraft(config?: AgentRecord['tools']): ToolDraft {
  return { restrict: config?.allow !== undefined, allow: config?.allow?.join('\n') ?? '',
    deny: config?.deny?.join('\n') ?? '', temporaryOverride: config?.allowTemporaryOverride ?? false };
}

export function toolsFromDraft(value: ToolDraft): AgentRecord['tools'] {
  const deny = names(value.deny);
  return { ...(value.restrict ? { allow: names(value.allow) } : {}), ...(deny.length ? { deny } : {}),
    allowTemporaryOverride: value.temporaryOverride };
}

const forbidden = ['send_message', 'subagent', 'wait_agent', 'interrupt_agent'];
export function forbiddenTool(value: ToolDraft, isRoot: boolean): string | undefined {
  return value.restrict ? names(value.allow).find(tool => forbidden.includes(tool) || (!isRoot && tool === 'ask_user_question')) : undefined;
}

interface ToolFieldsProps {
  value: ToolDraft;
  onChange: (value: ToolDraft) => void;
  disabled: boolean;
}

export function ToolFields({ value, onChange, disabled }: ToolFieldsProps) {
  const t = useRoomText();
  return <>
    <label><input type="checkbox" checked={value.restrict} disabled={disabled}
      onChange={event => onChange({ ...value, restrict: event.target.checked })} /> {t('启用工具白名单')}</label>
    <label>{t('工具白名单（每行一项）')}
      <textarea rows={3} value={value.allow} onChange={event => onChange({ ...value, allow: event.target.value })} disabled={disabled || !value.restrict} />
    </label>
    <label>{t('工具黑名单（每行一项）')}
      <textarea rows={3} value={value.deny} onChange={event => onChange({ ...value, deny: event.target.value })} disabled={disabled} />
    </label>
    <label><input type="checkbox" checked={value.temporaryOverride} disabled={disabled}
      onChange={event => onChange({ ...value, temporaryOverride: event.target.checked })} /> {t('允许单次临时越权')}</label>
  </>;
}

interface BudgetDraft { limit: string; policy: BudgetConfig['policy']; reminder: string }

function budgetDraft(budget?: BudgetConfig): BudgetDraft {
  return { limit: budget?.limit.toString() ?? '', policy: budget?.policy ?? 'alert', reminder: budget?.reminderMinutes?.toString() ?? '' };
}

interface ToolSettingsProps {
  client?: RoomClient;
  tools: AgentRecord['tools'];
  skills: readonly string[];
  budget: BudgetConfig | undefined;
  budgetLimit: number;
  isRoot: boolean;
  idle: boolean;
  readOnly: boolean;
  disabled: boolean;
  save: (input: MemberConfigSettings) => Promise<boolean>;
}

export function ToolSettings({ client, tools, skills, budget, budgetLimit, isRoot, idle, readOnly, disabled, save }: ToolSettingsProps) {
  const t = useRoomText();
  const [toolsDraft, setToolsDraft] = useState<ToolDraft>();
  const [skillsDraft, setSkillsDraft] = useState<string[]>();
  const [budgetInput, setBudgetInput] = useState<BudgetDraft>();
  const currentTools = toolDraft(tools);
  const currentBudget = budgetDraft(budget);
  const access = toolsDraft ?? currentTools;
  const selectedSkills = skillsDraft ?? skills;
  const budgetValue = budgetInput ?? currentBudget;
  const changedTools = JSON.stringify(access) !== JSON.stringify(currentTools);
  const changedSkills = selectedSkills.length !== skills.length || selectedSkills.some((name, index) => name !== skills[index]);
  const invalidTool = forbiddenTool(access, isRoot);
  const limit = Number(budgetValue.limit);
  const reminder = budgetValue.policy === 'alert' && budgetValue.reminder !== '' ? Number(budgetValue.reminder) : undefined;
  const validBudget = budgetValue.limit === '' || (Number.isSafeInteger(limit) && limit > 0 && (budgetLimit === 0 || limit <= budgetLimit) &&
    (reminder === undefined || (Number.isSafeInteger(reminder) && reminder >= 1 && reminder <= 60)));
  const changedBudget = JSON.stringify(budgetValue) !== JSON.stringify(currentBudget);

  return <>
    <section>
      <h3>{t('工具和技能')}</h3>
      <form onSubmit={async event => {
        event.preventDefault();
        if (readOnly || disabled || !idle || invalidTool || !(changedSkills || changedTools)) return;
        if (await save({ ...(changedTools ? { tools: toolsFromDraft(access) } : {}), ...(changedSkills ? { skills: [...selectedSkills] } : {}) })) {
          setToolsDraft(undefined);
          setSkillsDraft(undefined);
        }
      }}>
        <fieldset disabled={readOnly || disabled || !idle}>
          <ToolFields value={access} onChange={setToolsDraft} disabled={readOnly || disabled || !idle} />
        </fieldset>
        <SkillPicker client={client} value={selectedSkills} onChange={setSkillsDraft} disabled={readOnly || disabled || !idle} />
        {!readOnly && <button type="submit" disabled={disabled || !idle || !(changedTools || changedSkills) || !!invalidTool}>
          {t('保存工具和技能')}
        </button>}
        {invalidTool && <p role="alert">{t('房间禁止的原生工具')} <code>{invalidTool}</code></p>}
        {!readOnly && <p>{t(idle ? '能力清单更改在空闲时重建成员，并保留原会话。' : '请在成员空闲时修改能力清单。')}</p>}
      </form>
    </section>
    <section>
      <h3>{t('成员预算')}</h3>
      <form onSubmit={async event => {
        event.preventDefault();
        if (readOnly || disabled || !validBudget || !changedBudget) return;
        if (await save({ budget: budgetValue.limit === '' ? null : { limit, policy: budgetValue.policy,
          ...(reminder === undefined ? {} : { reminderMinutes: reminder }) } })) setBudgetInput(undefined);
      }}>
        <fieldset disabled={readOnly || disabled}>
          <label>{t('子预算 token（留空则不设上限）')}
            <input type="number" min={1} max={budgetLimit || undefined} step={1} value={budgetValue.limit}
              onChange={event => setBudgetInput({ ...budgetValue, limit: event.target.value })} />
          </label>
          <label>{t('超限处理')}
            <select value={budgetValue.policy} disabled={budgetValue.limit === ''}
              onChange={event => setBudgetInput({ ...budgetValue, policy: event.target.value === 'terminate' ? 'terminate' : 'alert' })}>
              <option value="alert">{t('提醒')}</option><option value="terminate">{t('终止')}</option>
            </select>
          </label>
          {budgetValue.policy === 'alert' && <label>{t('提醒间隔（分钟）')}
            <input type="number" min={1} max={60} step={1} placeholder="10" value={budgetValue.reminder} disabled={budgetValue.limit === ''}
              onChange={event => setBudgetInput({ ...budgetValue, reminder: event.target.value })} />
          </label>}
          {!readOnly && <button type="submit" disabled={!validBudget || !changedBudget}>{t('保存成员预算')}</button>}
        </fieldset>
        {!readOnly && <p>{t('预算修改从下一轮生效')}</p>}
      </form>
    </section>
  </>;
}
