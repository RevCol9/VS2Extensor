import { createHash } from 'node:crypto';

export function commandHash(
  operation: string,
  input: Readonly<Record<string, unknown>>
): string {
  return createHash('sha256')
    .update(JSON.stringify([operation, input], stableObjectKeys))
    .digest('hex');
}

export function resultRef(value: readonly unknown[]): string {
  return JSON.stringify(value);
}

function stableObjectKeys(_key: string, value: unknown): unknown {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return value;
  }
  return Object.fromEntries(
    Object.entries(value).sort(([left], [right]) => left.localeCompare(right))
  );
}
