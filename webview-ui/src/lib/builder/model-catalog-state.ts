import { SUPPORTED_BACKENDS } from '../generated/backend-descriptors';
import { boundaryRefusalText } from '../boundary-refusal-text';
import type { WorkflowSnapshot } from '../snapshot-types';

const EDITABLE_BACKENDS: readonly string[] = SUPPORTED_BACKENDS;

function isSafeBackendKey(key: string): boolean {
  return key !== '__proto__' && key !== 'constructor' && key !== 'prototype';
}

function ownModelsFor(
  map: Readonly<Record<string, readonly string[] | undefined>> | undefined,
  key: string
): readonly string[] {
  if (!map || !isSafeBackendKey(key) || !Object.hasOwn(map, key)) return [];
  return map[key] ?? [];
}

export function initialModels(
  configured: WorkflowSnapshot['configuredModels']
): Record<string, string[]> {
  const models: Record<string, string[]> = {};
  const source = configured as Readonly<Record<string, readonly string[] | undefined>> | undefined;
  for (const kind of new Set([...EDITABLE_BACKENDS, ...Object.keys(source ?? {})])) {
    if (!isSafeBackendKey(kind)) continue;
    models[kind] = [...ownModelsFor(source, kind)];
  }
  return models;
}

export function areModelsEqual(
  left: Readonly<Record<string, readonly string[]>>,
  right: Readonly<Record<string, readonly string[]>>
): boolean {
  const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
  for (const key of keys) {
    if (!isSafeBackendKey(key)) continue;
    const a = ownModelsFor(left, key);
    const b = ownModelsFor(right, key);
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (a[i] !== b[i]) return false;
    }
  }
  return true;
}

export function mergeDetectedModels(
  current: readonly string[],
  detected: readonly string[]
): string[] {
  const merged = [...current];
  const seen = new Set(current);
  for (const model of detected) {
    if (model.length === 0 || seen.has(model)) continue;
    seen.add(model);
    merged.push(model);
  }
  return merged;
}

export function withModelAdded(
  models: Record<string, string[]>,
  backend: string,
  value: string
): Record<string, string[]> | null {
  if (!isSafeBackendKey(backend)) return null;
  const trimmed = value.trim();
  const current = ownModelsFor(models, backend);
  if (trimmed.length === 0 || current.includes(trimmed)) return null;
  return { ...models, [backend]: [...current, trimmed] };
}

export function withModelRemoved(
  models: Record<string, string[]>,
  backend: string,
  index: number
): Record<string, string[]> {
  if (!isSafeBackendKey(backend) || !Object.hasOwn(models, backend)) return models;
  const current = models[backend];
  if (current === undefined) return models;
  return { ...models, [backend]: current.filter((_, position) => position !== index) };
}

export function withModelReplaced(
  models: Record<string, string[]>,
  backend: string,
  index: number,
  value: string
): Record<string, string[]> {
  if (!isSafeBackendKey(backend) || !Object.hasOwn(models, backend)) return models;
  const current = models[backend];
  if (current === undefined) return models;
  const next = [...current];
  next[index] = value;
  return { ...models, [backend]: next };
}

export type ModelEntryError = 'blank' | 'duplicate';

export function validateModelEntry(
  entries: readonly string[],
  index: number
): ModelEntryError | null {
  const raw = entries.at(index);
  if (raw === undefined) return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return 'blank';
  const duplicated = entries.some(
    (other, otherIndex) => otherIndex !== index && other.trim() === trimmed
  );
  return duplicated ? 'duplicate' : null;
}

export function hasInvalidModelEntries(
  models: Readonly<Record<string, readonly string[]>>
): boolean {
  for (const key of Object.keys(models)) {
    if (!isSafeBackendKey(key)) continue;
    const entries = ownModelsFor(models, key);
    for (let i = 0; i < entries.length; i += 1) {
      if (validateModelEntry(entries, i) !== null) return true;
    }
  }
  return false;
}

export function withModelsDetected(
  models: Record<string, string[]>,
  backend: string,
  detected: readonly string[]
): Record<string, string[]> {
  if (!isSafeBackendKey(backend)) return models;
  return { ...models, [backend]: mergeDetectedModels(ownModelsFor(models, backend), detected) };
}

export function formatModelCatalogSaveRejection(reason: string, mutation: 'manual-edit' | 'import-package'): string {
  if (reason === 'stale-catalog') {
    return mutation === 'import-package'
      ? `${reason} — the catalog changed since this document was inspected. Open the import and inspect it again.`
      : `${reason} — the catalog changed. Revert the draft and reapply your edits.`;
  }
  return boundaryRefusalText(reason);
}
