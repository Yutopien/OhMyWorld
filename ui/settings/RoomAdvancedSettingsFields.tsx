import type { RoomAdvancedSettings, RoomAdvancedSettingsPatch } from '../../src/contracts';
import { ROOM_ADVANCED_DEFAULTS } from '../../src/types';
import { useRoomText } from '../room-client';

const fields = [
  { name: 'maxDepth', label: '成员层级上限', max: 5, initial: ROOM_ADVANCED_DEFAULTS.maxDepth },
  { name: 'maxMembers', label: '常驻成员上限（含主控，留空不限）', max: Number.MAX_SAFE_INTEGER, initial: undefined },
  { name: 'retryLimit', label: '失败重试上限', max: 5, initial: ROOM_ADVANCED_DEFAULTS.retryLimit },
  { name: 'reworkLimit', label: '返工上限', max: 5, initial: ROOM_ADVANCED_DEFAULTS.reworkLimit },
  { name: 'timeoutMinutes', label: '节点超时（分钟）', max: Number.MAX_SAFE_INTEGER, initial: ROOM_ADVANCED_DEFAULTS.timeoutMinutes },
] as const;

/** 建房和房间设置共用的五项高级配置表单字段。 */
export function RoomAdvancedSettingsFields({ settings = {} }: { settings?: RoomAdvancedSettings }) {
  const t = useRoomText();
  return fields.map(({ name, label, max, initial }) => {
    const value = settings[name] ?? initial;
    return <label key={name}>{t(label)}
      <input key={value} name={name} type="number" min={1} max={max} step={1} defaultValue={value ?? ''} required={initial !== undefined} />
    </label>;
  });
}

/** 校验数值并提取变动项，无效输入返回 undefined。 */
export function readRoomAdvancedSettings(data: FormData, settings: RoomAdvancedSettings = {}): RoomAdvancedSettingsPatch | undefined {
  const patch: RoomAdvancedSettingsPatch = {};
  for (const { name, max, initial } of fields) {
    const input = data.get(name);
    if (name === 'maxMembers' && input === '') {
      if (settings.maxMembers !== undefined) patch.maxMembers = null;
      continue;
    }
    const value = Number(input);
    if (!Number.isSafeInteger(value) || value < 1 || value > max) return undefined;
    if (value !== (settings[name] ?? initial)) patch[name] = value;
  }
  return patch;
}
