// FR-R3-136 (T1525a) — TRUST CLASSIFICATION: NO PRODUCER ACT. Registers
// commands through `registerGuardedCommand`; the registrations themselves
// perform nothing, and each handler re-checks trust and ownership at the point
// of effect, the same as every other registration in `ui-wiring.ts`.
//
// FR-R7-03 (FR-004, FR-006) — SQLite store backup, verify, and restore commands,
// extracted out of `registerStage2Ui()` to respect `ui-wiring.ts`'s composition-root
// LOC budget (`tests/lint/source-loc-budget.test.ts`).

import * as path from 'node:path';
import * as vscode from 'vscode';
import type { AuditLogWriter } from '../audit/audit-log-writer';
import {
  runBackupStore,
  runRestoreStoreBackup,
  runVerifyStoreBackup,
  type BackupPickerItem,
  type BackupRestoreCommandUi
} from '../commands/sqlite-backup-restore';
import { runPurgeWorkspaceStore } from '../commands/purge-workspace-store';
import { purgeWorkspaceGlobalStorage } from '../services/global-storage-purge';
import type { SchegentWorkflowController } from '../controller/workflow-controller';
import {
  createStoreBackupRestoreApi,
  createWorkspaceExternalDependencyInspector
} from '../headless/backup-restore-api';
import type { SanitizedLogger } from '../lib/logger';
import { isLiveConnectedRunObject } from '../services/phase-context/handoff-content-retention';
import type { WorkspaceLockManager } from '../state/lock';
import { isTerminalRunStatus } from '../state/workflow-run';
import type { WorkspaceStateStore } from '../state/workspace-state';
import type { Notifier } from '../ui/notifications';
import type { StateProjector } from '../ui/sidebar/state-projector';
import { registerGuardedCommand, type GuardedCommandDeps } from './guarded-command-registration';
import {
  deriveWorkspaceScopeId,
  getOperationalMementoForStore,
  getSqliteCutoverCoordinator
} from './sqlite-cutover-wiring';

export interface SqliteBackupCommandsWiringDeps {
  readonly workspaceRoot: string;
  readonly globalStorageRoot: string;
  readonly legacyStorageRoot?: string | undefined;
  readonly store: WorkspaceStateStore;
  readonly controller: SchegentWorkflowController;
  readonly lock: Pick<WorkspaceLockManager, 'hasPrimacy'>;
  readonly auditWriter: AuditLogWriter;
  readonly notifier: Notifier;
  readonly projector: Pick<StateProjector, 'kick'>;
  readonly refreshCatalog?: (() => Promise<void>) | undefined;
  readonly logger?: Pick<SanitizedLogger, 'warn'> | undefined;
}

function createVscodeBackupRestoreUi(notifier: Notifier): BackupRestoreCommandUi {
  return {
    async pickBackup(items, title, placeHolder) {
      const picked = await vscode.window.showQuickPick<BackupPickerItem & vscode.QuickPickItem>(
        items as (BackupPickerItem & vscode.QuickPickItem)[],
        { title, placeHolder, matchOnDescription: true, matchOnDetail: true }
      );
      return picked;
    },
    async confirmModal(message, detail, approveLabel) {
      const chosen = await vscode.window.showWarningMessage(
        message,
        { modal: true, detail },
        approveLabel
      );
      return chosen === approveLabel;
    },
    async confirmModalChoice(message, detail, choices) {
      return await vscode.window.showWarningMessage(message, { modal: true, detail }, ...choices);
    },
    info: (message) => notifier.info(message),
    warn: (message) => notifier.warn(message),
    error: (message) => notifier.error(message)
  };
}

function hasAnyInFlightRun(deps: SqliteBackupCommandsWiringDeps): boolean {
  if (deps.controller.liveRunCount > 0) {
    return true;
  }
  const runMap = deps.store.getRunMap();
  if (Object.values(runMap).some((run) => !isTerminalRunStatus(run.status))) {
    return true;
  }
  const queues = deps.store.getQueueStates();
  const activeFeatureIds = new Set<string>();
  for (const q of Object.values(queues)) {
    if (q.inFlightId !== null) {
      return true;
    }
    for (const req of q.requests) {
      if (req.status !== 'completed' && req.status !== 'failed' && req.status !== 'canceled') {
        activeFeatureIds.add(req.id);
      }
    }
  }
  if (deps.store.hasUnreadableConnectedRuns()) {
    return true;
  }
  for (const connected of Object.values(deps.store.getConnectedRuns())) {
    if (isLiveConnectedRunObject(connected, activeFeatureIds)) {
      return true;
    }
  }
  const coordinator = getSqliteCutoverCoordinator(deps.store);
  if (coordinator?.hasInFlightSqliteRun()) {
    return true;
  }
  return false;
}

export function registerSqliteBackupCommands(
  guard: GuardedCommandDeps,
  deps: SqliteBackupCommandsWiringDeps
): readonly vscode.Disposable[] {
  const ui = createVscodeBackupRestoreUi(deps.notifier);
  const inspectExternalDependency = createWorkspaceExternalDependencyInspector(deps.workspaceRoot);

  const getCoordinator = () => getSqliteCutoverCoordinator(deps.store);
  const scopeId = getCoordinator()?.scopeId ?? deriveWorkspaceScopeId(deps.workspaceRoot);
  let rememberedLegacyStorageRoot = deps.legacyStorageRoot ?? getCoordinator()?.legacyStorageRoot;
  const rememberedAdditionalStorageRoots = new Set<string>();
  const recordCoordinatorRoots = (coord: ReturnType<typeof getCoordinator>): void => {
    if (!coord) return;
    if (coord.legacyStorageRoot !== undefined) rememberedLegacyStorageRoot = coord.legacyStorageRoot;
    if (coord.storageRoot) rememberedAdditionalStorageRoots.add(coord.storageRoot);
    for (const protectedPath of coord.getDatabaseProtectedPaths()) {
      if (!protectedPath.endsWith('schegent-state.db')) continue;
      const scopeDir = path.dirname(protectedPath);
      const sqliteDir = path.dirname(scopeDir);
      if (path.basename(scopeDir) === scopeId && path.basename(sqliteDir) === 'sqlite') {
        rememberedAdditionalStorageRoots.add(path.dirname(sqliteDir));
      }
    }
  };
  recordCoordinatorRoots(getCoordinator());

  const api = createStoreBackupRestoreApi({
    getSqliteStore: () => getCoordinator()?.getSqliteStore() ?? null,
    ensurePrimaryStore: async () => {
      const services = await getCoordinator()?.activatePrimary();
      return services?.sqliteStore ?? null;
    },
    trustedRootDir: () => getCoordinator()?.storageRoot ?? deps.globalStorageRoot,
    scopeId,
    hasPrimacy: () => deps.lock.hasPrimacy(),
    hasInFlightRun: () => hasAnyInFlightRun(deps),
    reloadAfterRestore: async () => {
      const errors: unknown[] = [];
      try {
        await getCoordinator()?.reloadAfterRestore();
      } catch (err) {
        errors.push(err);
      }
      try {
        await deps.refreshCatalog?.();
      } catch (err) {
        errors.push(err);
      }
      try {
        deps.projector.kick();
      } catch (err) {
        errors.push(err);
      }
      if (errors.length > 0) {
        throw errors[0];
      }
    },
    inspectExternalDependency,
    auditWriter: deps.auditWriter,
    logger: deps.logger
  });

  let purgeCommandInFlight = false;

  return [
    registerGuardedCommand(guard, 'schegent.backupStore', () => runBackupStore({ api, ui })),
    registerGuardedCommand(guard, 'schegent.verifyStoreBackup', (backupId?: unknown) =>
      runVerifyStoreBackup(
        { api, ui },
        typeof backupId === 'string' && backupId.length > 0 ? { backupId } : undefined
      )
    ),
    registerGuardedCommand(guard, 'schegent.restoreStoreBackup', (backupId?: unknown) =>
      runRestoreStoreBackup(
        { api, ui },
        typeof backupId === 'string' && backupId.length > 0 ? { backupId } : undefined
      )
    ),
    registerGuardedCommand(guard, 'schegent.purgeWorkspaceStoreData', async () => {
      if (purgeCommandInFlight) {
        ui.warn('Workspace store purge is already in progress for this workspace.');
        return { ok: false, reason: 'purge-in-progress' as const };
      }
      purgeCommandInFlight = true;
      try {
        return await runPurgeWorkspaceStore({
          ui,
          hasPrimacy: () => deps.lock.hasPrimacy(),
          hasActiveOrPausedRun: () => hasAnyInFlightRun(deps),
          executePurge: async () => {
            const memento = getOperationalMementoForStore(deps.store);
            if (memento === undefined) return { ok: false, reason: 'partial-failure' };
            const coord = getCoordinator();
            recordCoordinatorRoots(coord);
            let observedStore = coord?.getSqliteStore() ?? null;
            let handlesClosedInAttempt = false;
            const wasHandlesClosed = (): boolean => handlesClosedInAttempt;
            const readCurrentStore = () => {
              const current = coord?.getSqliteStore() ?? null;
              if (current !== null) observedStore = current;
              return current;
            };
            const res = await purgeWorkspaceGlobalStorage({
              scopeId,
              globalStorageRoot: deps.globalStorageRoot,
              legacyStorageRoot: coord?.legacyStorageRoot ?? rememberedLegacyStorageRoot,
              additionalStorageRoots: [...rememberedAdditionalStorageRoots],
              operationalMemento: memento,
              store: deps.store,
              getSqliteConnection: () => readCurrentStore()?.writerConnection ?? null,
              closeHandlesForPurge: async () => {
                handlesClosedInAttempt = true;
                readCurrentStore();
                await coord?.closeForPurge();
              },
              areHandlesClosed: () => {
                const current = readCurrentStore();
                return (
                  !memento.isSqliteAttached() &&
                  current === null &&
                  (observedStore === null || observedStore.writerConnection.isClosed())
                );
              },
              hasPrimacy: () => deps.lock.hasPrimacy(),
              hasActiveOrPausedRun: () => hasAnyInFlightRun(deps),
              auditWriter: deps.auditWriter
            });
            if (wasHandlesClosed()) {
              if (
                !res.ok &&
                res.failedStep === 'close-handles' &&
                (res.reason === 'not-primary' || res.reason === 'active-or-paused-run') &&
                memento.readPurgeIntent() === null
              ) {
                try {
                  await coord?.resumeAfterAbortedPurge(res.reason === 'active-or-paused-run');
                } catch (err) {
                  deps.logger?.warn('sqlite purge: aborted-purge resume failed', {
                    reason: err instanceof Error ? err.name : typeof err
                  });
                }
              } else {
                coord?.finalizePurgeTeardown();
              }
            }
            if (res.ok) deps.projector.kick();
            return res;
          }
        });
      } finally {
        purgeCommandInFlight = false;
      }
    })
  ];
}
