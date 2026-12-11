/**
 * FR-R9-04 (Wave 2.2) — Command handler for `Schegent: Purge Workspace Store Data`
 * (`schegent.purgeWorkspaceStoreData`).
 *
 * Refuses closed when not primary or while any Run is active/paused (before displaying the
 * modal), requires explicit non-suppressible modal confirmation, delegates to
 * `purgeWorkspaceGlobalStorage`, and displays metadata-only counts (never raw paths).
 */

import type { PurgeWorkspaceGlobalStorageResult } from '../services/global-storage-purge';

export interface PurgeWorkspaceStoreUi {
  confirmModal(message: string, detail: string, approveLabel: string): Promise<boolean>;
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export interface RunPurgeWorkspaceStoreDeps {
  readonly ui: PurgeWorkspaceStoreUi;
  readonly hasPrimacy: () => Promise<boolean>;
  readonly hasActiveOrPausedRun: () => boolean;
  readonly executePurge: () => Promise<PurgeWorkspaceGlobalStorageResult>;
}

const APPROVE_LABEL = 'Purge Workspace Store Data';

export async function runPurgeWorkspaceStore(
  deps: RunPurgeWorkspaceStoreDeps
): Promise<PurgeWorkspaceGlobalStorageResult | { readonly ok: false; readonly reason: 'cancelled' }> {
  if (!(await deps.hasPrimacy())) {
    deps.ui.warn(
      'Cannot purge workspace store data: this window does not hold primary ownership of the workspace.'
    );
    return { ok: false, reason: 'not-primary' };
  }
  if (deps.hasActiveOrPausedRun()) {
    deps.ui.warn(
      'Cannot purge workspace store data while a Run is active or paused. Complete, pause-cancel, or wait for all Runs to settle first.'
    );
    return { ok: false, reason: 'active-or-paused-run' };
  }

  const confirmed = await deps.ui.confirmModal(
    'Permanently purge Schegent store data for this workspace?',
    'This closes the workspace SQLite database and deletes its out-of-workspace database files, ' +
      'all SQLite backups for this workspace (including pinned backups), provably owned recovery ' +
      'checkpoints, and provably owned telemetry spool files. Workspace source files, ' +
      '.schegent/audit.log, other workspaces’ data, and files with unknown ownership are kept. ' +
      'Reload the window afterward to open a fresh empty store.',
    APPROVE_LABEL
  );
  if (!confirmed) {
    return { ok: false, reason: 'cancelled' };
  }

  const result = await deps.executePurge();
  if (!result.ok) {
    if (result.reason === 'active-or-paused-run') {
      deps.ui.warn('Purge refused: a Run became active or paused before deletion began.');
    } else if (result.reason === 'not-primary') {
      deps.ui.warn('Purge refused: window lost primary ownership before deletion began.');
    } else if (result.reason === 'purge-in-progress') {
      deps.ui.warn('Workspace store purge is already in progress for this workspace.');
    } else if (result.reason === 'foreign-purge-intent-pending') {
      deps.ui.warn(
        'Cannot purge this workspace folder yet: another folder in this window has an interrupted store purge pending. Reopen that folder and finish its purge first.'
      );
    } else {
      deps.ui.error(
        `Workspace store purge did not complete (${result.reason}). ` +
          'Operational writes remain fenced; retry "Schegent: Purge Workspace Store Data" to finish cleanup.'
      );
    }
    return result;
  }

  const s = result.summary;
  deps.ui.info(
    `Purged workspace store data (databases: ${s.removedDatabaseDirs}, backups: ${s.removedBackupCount}, ` +
      `checkpoints: ${s.removedCheckpointDirs}, spool files: ${s.removedSpoolFiles}, ` +
      `preserved non-owned/unknown: ${s.preservedUnknownCount}). Reopen or reload to start a fresh empty store.`
  );
  return result;
}
