import { stableSerialize } from './snapshotCompare';

export interface FieldEdit {
  field: string;
  before: unknown;
  after: unknown;
}

export function fieldValuesEqual(left: unknown, right: unknown): boolean {
  return left === right || stableSerialize(left) === stableSerialize(right);
}

export function diffFields<T extends object>(
  before: T, after: T, read: (value: T, field: string) => unknown = (value, field) => value[field as keyof T],
): FieldEdit[] {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].flatMap(field => {
    const original = read(before, field);
    const edited = read(after, field);
    return fieldValuesEqual(original, edited) ? [] : [{ field, before: original, after: edited }];
  });
}

export function applyFieldEdits<T extends object>(current: T, fields: readonly FieldEdit[]): T {
  return { ...current, ...Object.fromEntries(fields.map(({ field, after }) => [field, after])) };
}
