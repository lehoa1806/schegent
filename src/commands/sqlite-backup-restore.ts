/**
 * FR-R7-03 (FR-003, FR-004, FR-005) — Operator command orchestration for
 * `schegent.backupStore`, `schegent.verifyStoreBackup`, and `schegent.restoreStoreBackup`.
 *
 * UI prompts (QuickPick, modal confirmation, notifications) are injected as ports so
 * every command flow, confirmation decline, precondition refusal, and validation rejection
 * code can be unit-tested deterministically without a live VS Code window.
 */

import type {
  CreateStoreBackupResult,
  GuardedRestoreResult,
  SetBackupPinnedResult,
  StoreBackupRestoreApi
} from '../headless/backup-restore-api';
import type {
  BackupBoundsOverrides,
  ListedBackupEntry,
  VerifyBackupOutcome
} from '../services/sqlite-store';

export interface BackupPickerItem {
  readonly label: string;
  readonly description: string;
  readonly detail: string;
  readonly backupId: string;
  readonly pinned?: boolean | undefined;
}

export interface BackupRestoreCommandUi {
  pickBackup(
    items: readonly BackupPickerItem[],
    title: string,
    placeHolder: string
  ): Promise<BackupPickerItem | undefined>;
  confirmModal(message: string, detail: string, approveLabel: string): Promise<boolean>;
  confirmModalChoice?(
    message: string,
    detail: string,
    choices: readonly string[]
  ): Promise<string | undefined>;
  info(message: string): unknown;
  warn(message: string): unknown;
  error(message: string): unknown;
}

export interface BackupRestoreCommandDeps {
  readonly api: StoreBackupRestoreApi;
  readonly ui: BackupRestoreCommandUi;
}

export type ToggleBackupPinCommandOutcome =
  | { readonly status: 'canceled' }
  | { readonly status: 'empty' }
  | SetBackupPinnedResult;

export type BackupCommandOutcome =
  | { readonly status: 'canceled' }
  | CreateStoreBackupResult
  | ToggleBackupPinCommandOutcome;

export type VerifyCommandOutcome =
  | { readonly status: 'canceled' }
  | { readonly status: 'empty' }
  | VerifyBackupOutcome;

export type RestoreCommandOutcome =
  | { readonly status: 'canceled' }
  | { readonly status: 'empty' }
  | GuardedRestoreResult;

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

function toPickerItems(entries: readonly ListedBackupEntry[]): BackupPickerItem[] {
  return entries.map((entry) => {
    const created =
      entry.createdAtMs !== null ? new Date(entry.createdAtMs).toISOString() : 'unknown timestamp';
    const schema = entry.schemaVersion !== null ? `schema v${entry.schemaVersion}` : 'schema unknown';
    const manifestBadge =
      entry.manifestStatus === 'valid' ? 'manifest valid' : `manifest ${entry.manifestStatus}`;
    const pinned = entry.manifest?.pinned === true;
    const pinSuffix = pinned ? ' · [Pinned]' : '';
    return {
      label: entry.backupId,
      description: `${schema} · ${formatBytes(entry.databaseBytes)}${pinSuffix}`,
      detail: `Created ${created} · ${manifestBadge}${pinned ? ' · exempt from automatic pruning' : ''}`,
      backupId: entry.backupId,
      ...(pinned ? { pinned: true } : {})
    };
  });
}

export async function runToggleStoreBackupPin(
  deps: BackupRestoreCommandDeps,
  options?: { readonly backupId?: string | undefined; readonly pinned?: boolean | undefined }
): Promise<ToggleBackupPinCommandOutcome> {
  const entries = await deps.api.listBackups();
  if (entries.length === 0) {
    deps.ui.info('Schegent: no SQLite store backups were found for this workspace.');
    return { status: 'empty' };
  }
  let targetEntry = options?.backupId
    ? entries.find((entry) => entry.backupId === options.backupId)
    : undefined;
  if (!options?.backupId) {
    const picked = await deps.api.listBackups().then((fresh) =>
      deps.ui.pickBackup(
        toPickerItems(fresh),
        'Schegent: Pin or Unpin Store Backup',
        'Select a backup to toggle automatic-pruning exemption (pinned backups survive retention sweeps)'
      )
    );
    if (!picked) {
      return { status: 'canceled' };
    }
    targetEntry = entries.find((entry) => entry.backupId === picked.backupId);
  }
  const targetBackupId = options?.backupId ?? targetEntry?.backupId;
  if (!targetBackupId) {
    return { status: 'canceled' };
  }
  const nextPinned =
    options?.pinned !== undefined ? options.pinned : targetEntry?.manifest?.pinned !== true;
  const result = await deps.api.setBackupPinned(targetBackupId, nextPinned);
  if (result.status === 'updated') {
    deps.ui.info(
      result.pinned
        ? `Schegent: backup '${result.backupId}' pinned (exempt from automatic pruning).`
        : `Schegent: backup '${result.backupId}' unpinned (subject to automatic retention pruning).`
    );
  } else if (result.status === 'refused') {
    deps.ui.warn(`Schegent: backup pin update refused (${result.reasonCode}) — ${result.message}`);
  } else {
    deps.ui.error(`Schegent: backup pin update failed (${result.errorCode}) — ${result.message}`);
  }
  return result;
}

export async function runBackupStore(
  deps: BackupRestoreCommandDeps,
  options?: BackupBoundsOverrides & {
    readonly backupId?: string | undefined;
    readonly pinned?: boolean | undefined;
  }
): Promise<BackupCommandOutcome> {
  const modalMessage = 'Back up the Schegent SQLite store?';
  const modalDetail =
    'Creates a consistent point-in-time snapshot of the workspace SQLite database and companion manifest with owner-only permissions (0600) inside extension storage. Backup files contain the same operational data as the live store. Pinned backups are exempt from automatic retention pruning.';

  let createPinned = options?.pinned === true;
  if (options?.pinned === undefined && typeof deps.ui.confirmModalChoice === 'function') {
    const chosen = await deps.ui.confirmModalChoice(modalMessage, modalDetail, [
      'Create Backup',
      'Create Pinned Backup',
      'Pin / Unpin Existing...'
    ]);
    if (chosen === 'Pin / Unpin Existing...') {
      return await runToggleStoreBackupPin(deps);
    }
    if (chosen === 'Create Pinned Backup') {
      createPinned = true;
    } else if (chosen !== 'Create Backup') {
      return { status: 'canceled' };
    }
  } else {
    const confirmed = await deps.ui.confirmModal(modalMessage, modalDetail, 'Create Backup');
    if (!confirmed) {
      return { status: 'canceled' };
    }
  }

  const result = await deps.api.createBackup({
    ...options,
    ...(createPinned ? { pinned: true } : {})
  });
  if (result.status === 'created') {
    const pinLabel = result.manifest.pinned === true ? ', pinned' : '';
    deps.ui.info(
      `Schegent: backup '${result.backupId}' created (${formatBytes(result.manifest.databaseBytes)}, schema v${result.manifest.schemaVersion}${pinLabel}) at ${result.backupDatabasePath}`
    );
  } else if (result.status === 'refused') {
    deps.ui.warn(`Schegent: backup refused (${result.reasonCode}) — ${result.message}`);
  } else {
    deps.ui.error(`Schegent: backup failed (${result.errorCode}) — ${result.message}`);
  }
  return result;
}

export async function runVerifyStoreBackup(
  deps: BackupRestoreCommandDeps,
  options?: BackupBoundsOverrides & {
    readonly backupId?: string | undefined;
    readonly maxSupportedSchemaVersion?: number | undefined;
    readonly simulateQuickCheckFailure?: boolean | undefined;
  }
): Promise<VerifyCommandOutcome> {
  let targetBackupId = options?.backupId;
  if (!targetBackupId) {
    const entries = await deps.api.listBackups();
    if (entries.length === 0) {
      deps.ui.info('Schegent: no SQLite store backups were found for this workspace.');
      return { status: 'empty' };
    }
    const picked = await deps.ui.pickBackup(
      toPickerItems(entries),
      'Schegent: Verify Store Backup',
      'Select a backup to verify (read-only; does not modify the live store)'
    );
    if (!picked) {
      return { status: 'canceled' };
    }
    targetBackupId = picked.backupId;
  }

  const outcome = await deps.api.verifyBackup(targetBackupId, options);
  if (outcome.status === 'verified') {
    deps.ui.info(
      `Schegent: backup '${outcome.backupId}' verified (schema v${outcome.schemaVersion}, ${formatBytes(outcome.databaseBytes)}, ${outcome.authoritativeTableCount} authoritative tables, ${outcome.verifiedExternalDependencies} external dependencies).`
    );
  } else {
    deps.ui.warn(
      `Schegent: backup verification failed (${outcome.reasonCode}) — ${outcome.message}. Live store was not modified.`
    );
  }
  return outcome;
}

export async function runRestoreStoreBackup(
  deps: BackupRestoreCommandDeps,
  options?: BackupBoundsOverrides & {
    readonly backupId?: string | undefined;
    readonly maxSupportedSchemaVersion?: number | undefined;
    readonly simulateQuickCheckFailure?: boolean | undefined;
    readonly beforeCommitFence?: (() => boolean | Promise<boolean>) | undefined;
  }
): Promise<RestoreCommandOutcome> {
  const entries = await deps.api.listBackups();
  let targetBackupId = options?.backupId;

  if (!targetBackupId) {
    if (entries.length === 0) {
      deps.ui.info('Schegent: no SQLite store backups were found for this workspace.');
      return { status: 'empty' };
    }
    const picked = await deps.ui.pickBackup(
      toPickerItems(entries),
      'Schegent: Restore Store Backup',
      'Select a backup to restore (replaces all authoritative workspace store state)'
    );
    if (!picked) {
      return { status: 'canceled' };
    }
    targetBackupId = picked.backupId;
  }

  const selectedEntry = entries.find((e) => e.backupId === targetBackupId);
  const createdText =
    selectedEntry?.createdAtMs !== null && selectedEntry?.createdAtMs !== undefined
      ? new Date(selectedEntry.createdAtMs).toISOString()
      : 'unknown timestamp';
  const schemaText =
    selectedEntry?.schemaVersion !== null && selectedEntry?.schemaVersion !== undefined
      ? `schema v${selectedEntry.schemaVersion}`
      : 'schema unknown';
  const sizeText =
    selectedEntry !== undefined ? formatBytes(selectedEntry.databaseBytes) : 'unknown size';

  const confirmed = await deps.ui.confirmModal(
    `Restore Schegent SQLite store from backup '${targetBackupId}'?`,
    `This will replace all authoritative store state — Runs, Tasks, queues, history, usage records, and domain tables — with backup '${targetBackupId}' (${schemaText}, created ${createdText}, ${sizeText}). Any state recorded after this backup was created will be permanently lost. Restore is refused if any Run is currently in flight.`,
    'Restore Store'
  );
  if (!confirmed) {
    return { status: 'canceled' };
  }

  const outcome = await deps.api.restoreBackup(targetBackupId, options);
  if (outcome.status === 'restored') {
    deps.ui.info(
      `Schegent: store restored from '${targetBackupId}' (${outcome.restoredTableCount} tables, ${outcome.restoredRowCount} rows, ${outcome.restoredRunCount} Runs, schema v${outcome.schemaVersion}). Caches reloaded.`
    );
  } else if (outcome.status === 'committed_refresh_failed') {
    deps.ui.error(
      `Schegent: backup '${targetBackupId}' was committed on disk (${outcome.restoredTableCount} tables, schema v${outcome.schemaVersion}), but post-commit cache/catalog refresh failed (${outcome.errorCode}). Reload the window to synchronize in-memory state.`
    );
  } else if (outcome.status === 'refused') {
    deps.ui.warn(
      `Schegent: restore refused (${outcome.reasonCode}) — ${outcome.message} Live store was not modified.`
    );
  } else if (outcome.status === 'rejected') {
    deps.ui.warn(
      `Schegent: restore rejected (${outcome.reasonCode}) — ${outcome.message}. Live store was not modified.`
    );
  } else {
    deps.ui.error(
      `Schegent: restore failed (${outcome.errorCode}) — ${outcome.message}. Live store was not modified.`
    );
  }
  return outcome;
}
