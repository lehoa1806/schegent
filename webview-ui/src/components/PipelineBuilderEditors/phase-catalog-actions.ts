// Feature 101 (T002, Phase 1) — the Phase tab's row mutations, moved off
// `PipelineBuilder.svelte`.
//
// This is a pure extraction: every function below is the body that stood in the
// component, with the state it read taken as a parameter and the state it wrote
// returned. Nothing about what the Phase tab does changed here, and nothing
// should — the Builder's lifecycle chrome lands on top of this file, and the
// component was six lines under a 500-line ceiling that has no allowlist and no
// per-file override (`tests/lint/svelte-component-loc-budget.test.ts`).
//
// The one shape decision worth recording: these return a *result* rather than
// taking a store. `workflow-catalog-actions.ts` builds a request and lets the
// caller send it, and `model-catalog-state.ts` returns the next catalog and lets
// the caller assign it; both keep the rune declarations in the component that
// renders them, so there is one place to read what the Phase tab's state is. A
// class store — the shape `pipeline-catalog-store.svelte.ts` uses — would move
// six `$state` declarations out with the logic, which is a larger change than
// "make room" and not one this phase is allowed to make.
//
// A `null` return means the edit was refused and the caller changes nothing.

import { AUTHORED_PHASE_FIELDS } from '../../../../src/contracts/process-definitions';
import {
  authoredPhaseDocument,
  makeDuplicatePhaseDraft,
  makeNewPhaseDraft,
  sourceRecordToMutable,
  type PhaseCatalogMutation
} from './phase-catalog-state';
import type { PhaseCatalogSourceRecord } from '../../lib/snapshot-types';
import type { MutablePhase, PhaseEditState } from './types';

/** The rows and pending-mutation state an edit leaves behind. */
export interface PhaseMutationEdit {
  readonly phases: MutablePhase[];
  readonly mutation: PhaseCatalogMutation | null;
  readonly mutationSourceKey: string | null;
}

/** A `PhaseMutationEdit` that also moves the selected row. */
export interface PhaseRowsEdit extends PhaseMutationEdit {
  readonly selectedIndex: number | null;
}

/** The undo/redo stack after recording one step. */
export interface PhaseHistoryEdit {
  readonly history: MutablePhase[][];
  readonly index: number;
}

// FR-R5-F10 (NF-14): the history bound lives in a module with no imports, so the host's
// Node16 type-check can load it from tests/perf without pulling in the Builder's graph.
import {
  boundHistorySnapshots,
  MAX_BUILDER_HISTORY_BYTES,
  MAX_BUILDER_HISTORY_ENTRIES
} from '../../lib/builder-history-bound';

export { boundHistorySnapshots, MAX_BUILDER_HISTORY_BYTES, MAX_BUILDER_HISTORY_ENTRIES };

/**
 * The edit-state record with `id`'s raw-JSON mode flipped, seeding an entry for
 * a row that has never been touched. The seed and the flip were two functions
 * in the component (`ensureEditState`, `toggleRawJson`) because the seed had a
 * second caller; it no longer does.
 */
export function withRawJsonToggled(
  editStateById: Record<string, PhaseEditState>,
  id: string
): Record<string, PhaseEditState> {
  return { ...editStateById, [id]: { rawJsonMode: !(editStateById[id]?.rawJsonMode ?? false) } };
}

/**
 * Carry an open Phase's edit state (such as raw-JSON mode) across a draft `sourceKey`
 * change when an unpersisted Phase's ID is edited (O17).
 */
export function migrateEditStateKey(
  editStateById: Record<string, PhaseEditState>,
  fromKey: string | undefined,
  toKey: string | undefined
): Record<string, PhaseEditState> {
  if (!fromKey || !toKey || fromKey === toKey || !Object.hasOwn(editStateById, fromKey)) {
    return editStateById;
  }
  const moved = editStateById[fromKey];
  if (moved === undefined) return editStateById;
  const next: Record<string, PhaseEditState> = {};
  for (const [key, value] of Object.entries(editStateById)) {
    if (key !== fromKey) next[key] = value;
  }
  next[toKey] = moved;
  return next;
}

/**
 * Treat a saved raw-JSON Phase document as the complete authored document: every
 * authored field absent from `document` (except `phaseId`) is explicitly cleared to
 * `undefined` so `updatePhaseRow` drops fields the operator removed (H05).
 */
export function phaseDocumentPatch(
  document: Readonly<Record<string, unknown>>
): Partial<MutablePhase> {
  const patch: Record<string, unknown> = { ...document };
  for (const field of AUTHORED_PHASE_FIELDS) {
    if (field === 'phaseId') continue;
    if (!Object.hasOwn(document, field)) patch[field] = undefined;
  }
  return patch as Partial<MutablePhase>;
}

/** A new draft row appended and selected. */
export function addPhaseRow(phases: readonly MutablePhase[]): PhaseRowsEdit {
  const draft = makeNewPhaseDraft(phases);
  return {
    phases: [...phases, draft],
    selectedIndex: phases.length,
    mutation: { kind: 'create', phaseId: draft.id },
    mutationSourceKey: draft.sourceKey
  };
}

/** A copy of the row at `index`, inserted directly below it and selected. */
export function duplicatePhaseRow(
  phases: readonly MutablePhase[],
  index: number
): PhaseRowsEdit | null {
  const original = phases[index];
  if (!original) return null;
  const duplicate = makeDuplicatePhaseDraft(original, phases);
  const next = [...phases];
  next.splice(index + 1, 0, duplicate);
  return {
    phases: next,
    selectedIndex: index + 1,
    mutation: { kind: 'duplicate', sourcePhaseId: original.id, phaseId: duplicate.id },
    mutationSourceKey: duplicate.sourceKey
  };
}

/**
 * The row at `index` returned to what the catalog holds, or dropped when the
 * catalog holds nothing for it — a draft that was never saved has no stored
 * state to return to, so discarding the edit discards the row.
 */
export function resetPhaseRow(
  phases: readonly MutablePhase[],
  index: number,
  records: readonly PhaseCatalogSourceRecord[] | undefined
): PhaseRowsEdit {
  const sourceKey = phases[index]?.sourceKey;
  const original = records?.find((record) => record.key === sourceKey);
  return {
    phases: original
      ? phases.map((phase, rowIndex) => (rowIndex === index ? sourceRecordToMutable(original) : phase))
      : phases.filter((_, rowIndex) => rowIndex !== index),
    selectedIndex: null,
    mutation: null,
    mutationSourceKey: null
  };
}

/**
 * The rows with `patch` applied at `index`.
 *
 * Refuses when another row already owns the pending mutation: one edit is in
 * flight at a time, and the source key is what says which row it belongs to. A
 * row that is not yet persisted takes a `draft::` source key, because its id is
 * still being typed and the key has to survive the rename.
 */
export type MutablePhasePatch = {
  [K in keyof MutablePhase]?: MutablePhase[K] | undefined;
};

function applyPhasePatch(phase: MutablePhase, patch: MutablePhasePatch): MutablePhase {
  const merged: MutablePhase = { ...phase };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) {
      delete merged[key];
    } else {
      merged[key] = value;
    }
  }
  return merged;
}

export function updatePhaseRow(
  phases: readonly MutablePhase[],
  index: number,
  patch: MutablePhasePatch,
  mutation: PhaseCatalogMutation | null,
  mutationSourceKey: string | null
): PhaseMutationEdit | null {
  const current = phases[index];
  if (!current || (mutationSourceKey && current.sourceKey !== mutationSourceKey)) return null;
  const next = phases.map((phase, i) => (i === index ? applyPhasePatch(phase, patch) : phase));
  const updated = next[index];
  if (updated === undefined) return null;
  if (updated.persisted) {
    return {
      phases: next,
      mutation: { kind: 'edit', phaseId: current.id },
      mutationSourceKey: updated.sourceKey
    };
  }
  updated.sourceKey = `draft::${updated.id}`;
  let nextMutation = mutation;
  if (mutation?.kind === 'create' && typeof patch.id === 'string') {
    nextMutation = { kind: 'create', phaseId: patch.id };
  } else if (mutation?.kind === 'duplicate' && typeof patch.id === 'string') {
    nextMutation = { ...mutation, phaseId: patch.id };
  }
  return { phases: next, mutation: nextMutation, mutationSourceKey: updated.sourceKey };
}

/** Whether the row carries a retry condition at all; `''` counts as carrying one. */
export function isRetryEnabled(phase: MutablePhase): boolean {
  return typeof phase.retryCondition === 'string';
}

/**
 * The patch that flips a row's retry condition on or off. Enabling seeds `''`
 * rather than a sample expression so the editor appears with nothing in it —
 * the operator authors the expression, and a seeded one would be a condition
 * nobody wrote becoming a condition that runs.
 */
export function retryConditionToggle(phase: MutablePhase): MutablePhasePatch {
  return { retryCondition: isRetryEnabled(phase) ? undefined : '' };
}

/**
 * The undo stack with the current rows recorded as a new step, or `null` when
 * they are identical to the step already on top. Redo steps above the cursor
 * are dropped, which is what makes an edit after an undo a new branch.
 *
 * Takes the rows already serialized because the caller is a `$effect` and the
 * `JSON.stringify(phases)` that produces this string is also what registers the
 * effect's dependency on the rows. Serializing in here instead would move that
 * read behind this call, and the caller skips the call on an undo — so the
 * effect would stop tracking `phases` the first time one was performed.
 */
export function withPhaseHistoryEntry(
  history: readonly MutablePhase[][],
  index: number,
  serializedPhases: string,
  maxEntries = MAX_BUILDER_HISTORY_ENTRIES,
  maxBytes = MAX_BUILDER_HISTORY_BYTES
): PhaseHistoryEdit | null {
  const top = index >= 0 && index < history.length ? JSON.stringify(history[index]) : null;
  if (serializedPhases === top) return null;
  const head = history.slice(0, index + 1);
  const bounded = boundHistorySnapshots(
    [...head, JSON.parse(serializedPhases) as MutablePhase[]],
    maxEntries,
    maxBytes
  );
  return {
    history: bounded,
    index: bounded.length - 1
  };
}

/**
 * The undo stack for rows adopted from the catalog: one step, a copy of them.
 *
 * A step from before an adoption holds rows the catalog has moved on from, and
 * stepping back to one leaves no pending edit for Save to write. So Undo starts
 * afresh at every adoption, as the Workflow editor's does once a save lands.
 */
export function phaseHistoryFrom(phases: readonly MutablePhase[]): PhaseHistoryEdit {
  return { history: [JSON.parse(JSON.stringify(phases)) as MutablePhase[]], index: 0 };
}

/**
 * A deep copy of the rows at `step`. Copied rather than handed out by
 * reference: the stack holds the rows the editor is about to bind to, and a
 * shared reference would let the next keystroke edit the history entry it came
 * from.
 */
export function phasesAtHistoryStep(
  history: readonly MutablePhase[][],
  step: number
): MutablePhase[] {
  return JSON.parse(JSON.stringify(history[step]));
}

function differsFromCatalogRecord(
  row: MutablePhase,
  records: readonly PhaseCatalogSourceRecord[] | undefined
): boolean {
  if (!row.persisted) return true;
  const record = records?.find((candidate) => candidate.key === row.sourceKey);
  if (!record) return true;
  return (
    JSON.stringify(authoredPhaseDocument(row)) !==
    JSON.stringify(authoredPhaseDocument(sourceRecordToMutable(record)))
  );
}

function differsFromCurrentRows(
  row: MutablePhase,
  currentPhases: readonly MutablePhase[]
): boolean {
  const previous = currentPhases.find((candidate) => candidate.sourceKey === row.sourceKey);
  if (!previous) return true;
  return (
    JSON.stringify(authoredPhaseDocument(row)) !==
    JSON.stringify(authoredPhaseDocument(previous))
  );
}

/**
 * Step the Phase undo/redo history and reconcile the pending mutation and open selection
 * against the restored rows (H26).
 */
export function phaseEditAtHistoryStep(
  current: PhaseRowsEdit,
  history: readonly MutablePhase[][],
  step: number,
  records: readonly PhaseCatalogSourceRecord[] | undefined
): PhaseRowsEdit {
  const rows = phasesAtHistoryStep(history, step);
  const edited =
    rows.find((row) => !row.persisted) ??
    (current.mutationSourceKey !== null
      ? rows.find(
          (row) => row.sourceKey === current.mutationSourceKey && differsFromCatalogRecord(row, records)
        )
      : undefined) ??
    rows.find(
      (row) => differsFromCurrentRows(row, current.phases) && differsFromCatalogRecord(row, records)
    );

  if (edited) {
    const editedIndex = rows.findIndex((row) => row.sourceKey === edited.sourceKey);
    return {
      phases: rows,
      mutation: edited.persisted
        ? { kind: 'edit', phaseId: edited.id }
        : { kind: 'create', phaseId: edited.id },
      mutationSourceKey: edited.sourceKey,
      selectedIndex: editedIndex >= 0 ? editedIndex : null
    };
  }

  const openKey =
    current.selectedIndex !== null ? current.phases.at(current.selectedIndex)?.sourceKey : undefined;
  const keptIndex = openKey !== undefined ? rows.findIndex((row) => row.sourceKey === openKey) : -1;
  return {
    phases: rows,
    mutation: null,
    mutationSourceKey: null,
    selectedIndex: keptIndex >= 0 ? keptIndex : null
  };
}
