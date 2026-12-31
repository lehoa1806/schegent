import { boundaryRefusalText } from '../boundary-refusal-text';
import { AUTHORED_PHASE_FIELDS } from '../../../../src/contracts/process-definitions';
import type { WorkflowSnapshot } from '../snapshot-types';
import type { SavePhaseRow } from '../definition-rows';
import type { MutablePhase } from './types';
import { plainClone } from '../plain-clone';

type PhaseCatalogRecord = NonNullable<WorkflowSnapshot['phaseCatalog']>['records'][number];

export type PhaseCatalogMutation =
  | { readonly kind: 'create'; readonly phaseId: string }
  | { readonly kind: 'import'; readonly phaseId: string }
  | { readonly kind: 'import-package'; readonly phaseIds: readonly string[] }
  | { readonly kind: 'edit'; readonly phaseId: string }
  | {
      readonly kind: 'duplicate';
      readonly sourcePhaseId: string;
      readonly phaseId: string;
    }
  | { readonly kind: 'remove'; readonly phaseId: string }
  | { readonly kind: 'reset' };

export function sourceRecordToMutable(record: PhaseCatalogRecord): MutablePhase {
  const definition = record.definition;
  const display = record.display;
  const displayedFields = Object.fromEntries(
    Object.entries(display).filter(([key]) => key !== 'id' && key !== 'phaseId')
  );
  const declared: Record<string, unknown> = {};
  for (const field of AUTHORED_PHASE_FIELDS) {
    if (field === 'id' || field === 'phaseId' || field === 'name' || field === 'version') continue;
    const value = (definition as Record<string, unknown> | null)?.[field];
    if (value === undefined) continue;
    declared[field] = value;
  }
  return {
    ...displayedFields,
    ...declared,
    id: definition?.phaseId ?? record.phaseId,
    name: definition?.name ?? (typeof display.name === 'string' ? display.name : 'Invalid Phase'),
    version: definition?.version ?? (typeof display.version === 'number' ? display.version : 1),
    ...(definition?.instruction === undefined && typeof display.instruction === 'string'
      ? { instruction: display.instruction }
      : {}),
    ...(definition?.skill === undefined && typeof display.skill === 'string'
      ? { skill: display.skill }
      : {}),
    sourceKey: record.key,
    sourceStatus: record.status,
    sourceErrors: record.errors,
    ...(record.modelAvailable !== undefined ? { modelAvailable: record.modelAvailable } : {}),
    persisted: true
  } as MutablePhase;
}

function targetIndex(
  rows: readonly MutablePhase[], sourceKey: string | null, phaseId: string
): number {
  const exact = rows.findIndex((row) => row.sourceKey === sourceKey);
  if (exact >= 0) return exact;
  const candidates = rows.flatMap((row, index) => (row.id === phaseId ? [index] : []));
  return candidates.length === 1 ? (candidates[0] ?? -1) : -1;
}

export function rebasePhaseMutation(
  records: readonly PhaseCatalogRecord[],
  draftRows: readonly MutablePhase[],
  mutation: PhaseCatalogMutation,
  sourceKey: string | null
): MutablePhase[] {
  const fresh = records.map(sourceRecordToMutable);
  if (mutation.kind === 'reset') return [];
  if (mutation.kind === 'import-package') return fresh;
  if (mutation.kind === 'remove') {
    const removal = targetIndex(fresh, sourceKey, mutation.phaseId);
    return removal < 0 ? fresh : fresh.filter((_, index) => index !== removal);
  }
  const draftTarget = targetIndex(draftRows, sourceKey, mutation.phaseId);
  if (draftTarget < 0) return fresh;
  const draft = draftRows[draftTarget];
  if (draft === undefined) return fresh;
  if (mutation.kind === 'create' || mutation.kind === 'duplicate') return [...fresh, draft];
  const freshTarget = targetIndex(fresh, sourceKey, mutation.phaseId);
  if (freshTarget < 0) return fresh;
  fresh[freshTarget] = draft;
  return fresh;
}

export function formatPhaseRebaseNotice(
  records: readonly PhaseCatalogRecord[],
  baselineRows: readonly MutablePhase[] | undefined,
  mutation: PhaseCatalogMutation,
  sourceKey: string | null
): string | null {
  if (mutation.kind !== 'edit' || !baselineRows) return null;
  const fresh = records.map(sourceRecordToMutable);
  const freshIdx = targetIndex(fresh, sourceKey, mutation.phaseId);
  const baseIdx = targetIndex(baselineRows, sourceKey, mutation.phaseId);
  const freshRow = freshIdx >= 0 ? fresh.at(freshIdx) : undefined;
  const baseRow = baseIdx >= 0 ? baselineRows.at(baseIdx) : undefined;
  if (!freshRow || !baseRow) return null;
  const baseDoc = authoredPhaseDocument(baseRow);
  const freshDoc = authoredPhaseDocument(freshRow);
  const allKeys = new Set([...Object.keys(baseDoc), ...Object.keys(freshDoc)]);
  const changedFields = [...allKeys].filter(
    (key) => JSON.stringify(baseDoc[key]) !== JSON.stringify(freshDoc[key])
  );
  if (changedFields.length === 0) return null;
  return `Catalog updated while you were editing "${mutation.phaseId}" (host changed: ${changedFields.join(', ')}). Your local draft was kept; saving will overwrite those host changes.`;
}

export function toSavePhaseRow(phase: MutablePhase): SavePhaseRow {
  return authoredPhaseDocument(phase) as unknown as SavePhaseRow;
}

export function authoredPhaseDocument(phase: MutablePhase): Record<string, unknown> {
  const row: Record<string, unknown> = {
    id: phase.id,
    name: phase.name,
    version: phase.version
  };
  for (const field of AUTHORED_PHASE_FIELDS) {
    if (field === 'phaseId' || field in row) continue;
    const value = (phase as Record<string, unknown>)[field];
    if (value === undefined) continue;
    if ((field === 'model' || field === 'effort') && value === '') continue;
    row[field] = typeof value === 'object' && value !== null ? plainClone(value) : value;
  }
  return row;
}

export function makeNewPhaseDraft(phases: readonly MutablePhase[]): MutablePhase {
  let id = 'new-phase';
  let suffix = 1;
  while (phases.some((phase) => phase.id === id)) {
    id = `new-phase-${suffix++}`;
  }
  return {
    id,
    name: 'New Phase',
    version: 1,
    instruction: 'Describe the Phase objective here.',
    sourceKey: `draft::${id}`,
    sourceStatus: 'effective',
    sourceErrors: [],
    persisted: false
  };
}

export function makeDuplicatePhaseDraft(
  original: MutablePhase,
  phases: readonly MutablePhase[]
): MutablePhase {
  const duplicate: MutablePhase = {
    ...plainClone(original),
    sourceErrors: original.sourceErrors.map((error) => ({ ...error }))
  };
  let id = `${original.id}-copy`;
  let suffix = 1;
  while (phases.some((phase) => phase.id === id)) id = `${original.id}-copy-${suffix++}`;
  duplicate.id = id;
  duplicate.name = `${original.name || 'Untitled Phase'} (Copy)`;
  duplicate.version = 1;
  duplicate.sourceKey = `draft::${id}`;
  duplicate.sourceStatus = 'effective';
  duplicate.sourceErrors = [];
  duplicate.persisted = false;
  return duplicate;
}

export function formatPhaseSaveRejection(reason: string, result: unknown): string {
  const details = result as {
    errors?: readonly { phaseId?: string; field?: string; code?: string; message?: string }[];
    total?: number;
  } | undefined;
  if (reason === 'phase-validation' && details?.errors?.length) {
    const visible = details.errors.slice(0, 3).map((error) => {
      const location = [error.phaseId, error.field].filter(Boolean).join('.');
      const explanation = error.message ?? error.code ?? 'invalid value';
      return `${location || 'Phase'}: ${explanation}`;
    });
    const remaining = Math.max(0, (details.total ?? details.errors.length) - visible.length);
    return `${reason} — ${visible.join('; ')}${remaining > 0 ? `; +${remaining} more` : ''}`;
  }
  if (reason === 'stale-catalog') return `${reason} — refresh the catalog, then reapply the draft`;
  return boundaryRefusalText(reason);
}
