/**
 * A tiny shape checker for the app contract test: describe the fields a
 * client reads, then list every place a reply differs. Extra fields are fine
 * (the app ignores them); missing, renamed or retyped ones are reported.
 *
 * `arr` needs at least one element, so the element shape is really checked;
 * `arr0` allows an empty list.
 */

export type Shape =
  | { kind: 'string' | 'number' | 'boolean' }
  | { kind: 'literal'; values: readonly (string | number | boolean)[] }
  | { kind: 'optional'; inner: Shape }
  | { kind: 'nullable'; inner: Shape }
  | { kind: 'array'; inner: Shape; nonEmpty: boolean }
  | { kind: 'record'; inner: Shape }
  | { kind: 'object'; fields: Record<string, Shape> };

export const str: Shape = { kind: 'string' };
export const num: Shape = { kind: 'number' };
export const bool: Shape = { kind: 'boolean' };
export const lit = (...values: (string | number | boolean)[]): Shape => ({ kind: 'literal', values });
/** May be missing (undefined); null is not accepted unless wrapped in nul() too */
export const opt = (inner: Shape): Shape => ({ kind: 'optional', inner });
export const nul = (inner: Shape): Shape => ({ kind: 'nullable', inner });
export const arr = (inner: Shape): Shape => ({ kind: 'array', inner, nonEmpty: true });
export const arr0 = (inner: Shape): Shape => ({ kind: 'array', inner, nonEmpty: false });
export const rec = (inner: Shape): Shape => ({ kind: 'record', inner });
export const obj = (fields: Record<string, Shape>): Shape => ({ kind: 'object', fields });

const describe = (v: unknown) =>
  v === null ? 'null' : Array.isArray(v) ? 'array' : v === undefined ? 'missing' : `${typeof v} ${JSON.stringify(v).slice(0, 40)}`;

/** Every mismatch between `value` and `shape`, as "path: expected …, got …" */
export function check(value: unknown, shape: Shape, path = '$'): string[] {
  switch (shape.kind) {
    case 'optional':
      return value === undefined ? [] : check(value, shape.inner, path);
    case 'nullable':
      return value === null ? [] : check(value, shape.inner, path);
    case 'string':
    case 'number':
    case 'boolean':
      return typeof value === shape.kind ? [] : [`${path}: expected ${shape.kind}, got ${describe(value)}`];
    case 'literal':
      return shape.values.includes(value as never)
        ? []
        : [`${path}: expected one of ${shape.values.map((v) => JSON.stringify(v)).join(' | ')}, got ${describe(value)}`];
    case 'array': {
      if (!Array.isArray(value)) return [`${path}: expected array, got ${describe(value)}`];
      if (shape.nonEmpty && value.length === 0) return [`${path}: expected at least one item to check (empty list)`];
      return value.flatMap((item, i) => check(item, shape.inner, `${path}[${i}]`));
    }
    case 'record': {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return [`${path}: expected object, got ${describe(value)}`];
      return Object.entries(value).flatMap(([key, v]) => check(v, shape.inner, `${path}.${key}`));
    }
    case 'object': {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return [`${path}: expected object, got ${describe(value)}`];
      const o = value as Record<string, unknown>;
      return Object.entries(shape.fields).flatMap(([key, s]) => check(o[key], s, `${path}.${key}`));
    }
  }
}
