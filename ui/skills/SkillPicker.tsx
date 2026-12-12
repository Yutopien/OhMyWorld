import { useId, useState } from 'react';
import { useRoomText } from '../room-client';
import type { RoomClient } from '../room-client';
import { useSkillCatalog } from './skill-catalog';

interface SkillPickerProps {
  client?: RoomClient | undefined;
  value: readonly string[];
  onChange: (skills: string[]) => void;
  disabled?: boolean;
}

export function SkillPicker({ client, value, onChange, disabled = false }: SkillPickerProps) {
  const t = useRoomText();
  const id = useId();
  const [search, setSearch] = useState('');
  const { options, error, loading, retry } = useSkillCatalog(client);
  const installed = (options ?? []).filter(skill => skill.installed);
  const available = new Set(installed.map(skill => skill.name));
  const selected = new Set(value);
  const unlisted = [...selected].filter(name => !available.has(name));
  const term = search.trim().toLowerCase();
  const visible = installed.filter(skill => [skill.name, skill.description, skill.whenToUse]
    .some(text => text?.toLowerCase().includes(term)));

  function remove(name: string) {
    onChange(value.filter(skill => skill !== name));
  }

  return <fieldset>
    <legend>{t('技能')}</legend>
    {loading && <p role="status">{t('正在读取技能目录')}</p>}
    {error !== undefined && <p role="alert">{t('技能目录暂不可用')} · {error}{' '}
      <button type="button" onClick={retry}>{t('重试')}</button>
    </p>}
    {options && <label>{t('搜索技能')}
      <input type="search" value={search} onChange={event => setSearch(event.target.value)}
        onKeyDown={event => { if (event.key === 'Enter') event.preventDefault(); }} />
    </label>}
    <div className="rm-actions">
      <button type="button" disabled={disabled || !installed.some(skill => !selected.has(skill.name))}
        onClick={() => onChange([...new Set([...value, ...available])])}>{t('全选可用技能')}</button>
      <button type="button" disabled={disabled || !value.length} onClick={() => onChange([])}>{t('清空技能')}</button>
      {options && <button type="button" onClick={retry}>{t('刷新技能目录')}</button>}
    </div>
    {options && (visible.length ? <ul className="rm-skill-options">{visible.map((skill, index) => {
      const details = `${id}-${index}`;
      return <li key={skill.name}>
        <label><input type="checkbox" checked={selected.has(skill.name)} disabled={disabled} aria-describedby={details}
          onChange={event => event.target.checked ? onChange([...value, skill.name]) : remove(skill.name)} />{skill.name}</label>
        <div id={details} className="rm-muted">
          {skill.description && <div>{skill.description}</div>}
          {skill.whenToUse && <div>{skill.whenToUse}</div>}
          {!skill.modelInvocable && <div>{t('模型不可调用')}</div>}
        </div>
      </li>;
    })}</ul> : <p>{t(term ? '没有匹配的技能' : '没有可用技能')}</p>)}
    {options && unlisted.length > 0 && <p>{t('已失效的技能会在运行时跳过。')}</p>}
    {unlisted.length > 0 && <ul className="rm-skill-options" aria-label={t(options ? '已失效的技能' : '已选技能')}>
      {unlisted.map(name => <li key={name}>
        <span>{name}</span>{options && <strong className="rm-skill-unavailable"> · {t('已失效')}</strong>}{' '}
        <button type="button" disabled={disabled} aria-label={`${t('移除技能')} ${name}`} onClick={() => remove(name)}>{t('移除技能')}</button>
      </li>)}
    </ul>}
  </fieldset>;
}
