type Guard<T> = (value: unknown) => value is T;
type Fields = Readonly<Record<string, Guard<unknown>>>;

export type Infer<Validator> = Validator extends Guard<infer T> ? T : never;

/** 可原样写入 JSON 的普通值和对象。 */
export type JsonValue = null | boolean | number | string | JsonValue[] | JsonObject;
export type JsonObject = { [key: string]: JsonValue };

export const text = (value: unknown): value is string => typeof value === 'string';
export const nonblank = (value: unknown): value is string => text(value) && value.trim().length > 0;
export const boolean = (value: unknown): value is boolean => typeof value === 'boolean';
export const nonnegativeInteger = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
export const positiveInteger = (value: unknown): value is number => nonnegativeInteger(value) && value > 0;
export const timestamp = nonnegativeInteger; // 写入时间统一用 Unix 毫秒。

export function integerBetween(min: number, max: number): Guard<number> {
  return (value): value is number => typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}

export function oneOf<const T extends string>(values: readonly T[]): Guard<T> {
  return (value): value is T => values.some(item => item === value);
}

function isDataField(object: object, key: string): boolean {
  const field = Object.getOwnPropertyDescriptor(object, key);
  return field?.enumerable === true && Object.hasOwn(field, 'value');
}

export function listOf<T>(item: Guard<T>): Guard<T[]> {
  return (value): value is T[] => {
    if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) return false;
    const keys = Reflect.ownKeys(value);
    return keys.length === value.length + 1 && keys.every((key, index) =>
      key === 'length' || (key === String(index) && isDataField(value, key) && item(value[index])));
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return (prototype === Object.prototype || prototype === null) &&
    Reflect.ownKeys(value).every(key => typeof key === 'string' && isDataField(value, key));
}

function isJsonValue(value: unknown, ancestors: Set<object>): value is JsonValue {
  if (value === null || text(value) || boolean(value)) return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (!(Array.isArray(value) || isPlainObject(value)) || ancestors.has(value)) return false;
  ancestors.add(value);
  const isEntry = (entry: unknown): entry is JsonValue => isJsonValue(entry, ancestors);
  const valid = Array.isArray(value) ? listOf(isEntry)(value) : Object.values(value).every(isEntry);
  ancestors.delete(value);
  return valid;
}

export const jsonObject = (value: unknown): value is JsonObject =>
  isPlainObject(value) && isJsonValue(value, new Set());

export function dictionary<T>(entry: Guard<T>): Guard<Record<string, T>> {
  return (value): value is Record<string, T> => isPlainObject(value) &&
    Object.entries(value).every(([key, item]) => nonblank(key) && entry(item));
}

type Shape<Required extends Fields, Optional extends Fields> =
  { [Key in keyof Required]: Infer<Required[Key]> } & { [Key in keyof Optional]?: Infer<Optional[Key]> };

/** 只允许声明过的字段，选填字段无值时应省略。 */
export function shape<Required extends Fields, Optional extends Fields = Record<never, never>>(
  required: Required,
  optional?: Optional,
): Guard<Shape<Required, Optional>> {
  return (value): value is Shape<Required, Optional> => {
    if (!isPlainObject(value)) return false;
    for (const [key, validate] of Object.entries(required)) {
      if (!Object.hasOwn(value, key) || !validate(value[key])) return false;
    }
    return Object.keys(value).every(key => Object.hasOwn(required, key) ||
      (optional !== undefined && Object.hasOwn(optional, key) && optional[key]?.(value[key]) === true));
  };
}

/** 写入账本前，用主键与类型守卫核对整条记录。 */
export interface TableSchema<Row, Key extends keyof Row & string> {
  readonly primaryKey: Key;
  readonly is: Guard<Row>;
}

export function defineTable<const Key extends string, Row extends Record<Key, string>>(
  primaryKey: Key,
  is: Guard<Row>,
  check?: (record: NoInfer<Row>) => boolean,
): TableSchema<Row, Key> {
  return { primaryKey, is: (value): value is Row => is(value) && (check?.(value) ?? true) };
}
