// Round 10 M077 — Single authoritative YAML node -> plain JS value converter
// shared by `package-reader.ts` and `phase-yaml-validator.ts`. Every mapping is
// prototype-less (`Object.create(null)`) so an untrusted `__proto__` key becomes
// a harmless own property instead of mutating the object's prototype chain.

import type { YamlNode, YamlScalarNode } from './types';

const INTEGER_PATTERN = /^[+-]?\d+$/;

function hasOwn(obj: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

/**
 * Scalar typing for the closed process-YAML subset:
 * - quoted scalars stay strings;
 * - unquoted safe integers and exact round-tripping decimals become numbers;
 * - unquoted `true` / `false` become booleans;
 * - everything else stays a string.
 */
export function scalarValue(node: YamlScalarNode): string | number | boolean {
  if (node.quoted) return node.value;
  if (INTEGER_PATTERN.test(node.value)) {
    const parsed = Number(node.value);
    if (Number.isSafeInteger(parsed)) return parsed;
  }
  const numeric = Number(node.value);
  if (Number.isFinite(numeric) && String(numeric) === node.value) return numeric;
  if (node.value === 'true') return true;
  if (node.value === 'false') return false;
  return node.value;
}

/**
 * Convert a parsed YAML node to a plain JS value with prototype-less mappings
 * (`Object.create(null)`). First entry wins on duplicate keys.
 */
export function plainValue(node: YamlNode): unknown {
  if (node.kind === 'scalar') return scalarValue(node);
  if (node.kind === 'sequence') return node.items.map(plainValue);
  const mapping = Object.create(null) as Record<string, unknown>;
  for (const entry of node.entries) {
    if (hasOwn(mapping, entry.key)) continue;
    mapping[entry.key] = plainValue(entry.value);
  }
  return mapping;
}
