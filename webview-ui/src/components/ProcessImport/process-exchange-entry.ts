// Feature 084 T066 & Feature 326 — pure Builder exchange availability gates
// (FR-015, FR-052, FR-056, FR-057): whether top-level Import… can start,
// whether a Phase or Workflow row can be exported, and target-kind commit
// gating once preflight inspects a document.

import {
  confirmTargetBlockedReason,
  type ImportTargetGate
} from './process-import-state';

export { confirmTargetBlockedReason, type ImportTargetGate };

/**
 * Top-level Builder Import button gate (Feature 326).
 *
 * Only window primacy blocks starting an import from the Builder header:
 * untrusted primary windows still admit Model Catalog imports (FR-056), and
 * per-catalog trust / unsaved-edits checks run at Confirm once preflight
 * identifies which catalog(s) the document writes.
 */
export function topLevelImportDisabledReason(isPrimary: boolean): string | null {
  return isPrimary ? null : 'Only the primary window can import.';
}

/**
 * Why a Workflow cannot be exported, or `null` when it can.
 *
 * Unsaved drafts are not in the catalog yet; stored Workflows remain exportable
 * even with missing references so broken graphs stay portable (FR-016).
 */
export function workflowExportDisabledReason(
  row: { readonly persisted: boolean } | null
): string | null {
  return row === null || row.persisted
    ? null
    : 'Save this Workflow first. Export writes the definition the catalog holds, not an unsaved draft.';
}

/** Whatever a row can be asked about. The list rows are a superset of this. */
export interface ExportableRow {
  readonly sourceStatus: 'effective' | 'invalid';
  /** False for a draft that has never been saved. */
  readonly persisted: boolean;
}

export interface ExportAvailability {
  readonly resolves: boolean;
  /** Shown when `resolves` is false (FR-057). Always a sentence, never a code. */
  readonly disabledReason: string;
}

/**
 * Whether the row's id resolves to a definition the host can serialize.
 *
 * Mirrors the two absences `cmd-export-process-yaml` distinguishes, so a control
 * that would fail is disabled before the click rather than after it (FR-015):
 * `'does-not-resolve'` for a row carrying no valid definition, `'not-found'` for
 * an id the catalog does not hold — which is exactly an unsaved draft.
 */
export function phaseExportAvailability(row: ExportableRow): ExportAvailability {
  if (!row.persisted) {
    return {
      resolves: false,
      disabledReason: 'Save this Phase before exporting it.'
    };
  }
  if (row.sourceStatus === 'invalid') {
    return {
      resolves: false,
      disabledReason: 'This Phase has errors, so there is nothing valid to export.'
    };
  }
  return { resolves: true, disabledReason: '' };
}
