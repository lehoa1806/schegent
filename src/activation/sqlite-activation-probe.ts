// FR-R3-136 (T1525a) — TRUST CLASSIFICATION: NO PRODUCER ACT.
// Startup read-only SQLite snapshot probing and activation-time store initialization
// extracted from `sqlite-cutover-helpers.ts`.

import * as path from 'node:path';

import type { SanitizedLogger } from '../lib/logger';
import {
  probeHostSqliteEngineSupport,
  SqliteUnsupportedEngineError,
  type SqliteHostEngineSupportProbe
} from '../services/sqlite-store';
import {
  PostCutoverMementoWriteForbiddenError,
  type SwitchableOperationalMemento
} from '../state/sqlite-operational-backing';
import type { InitializeResult, WorkspaceStateStore } from '../state/workspace-state';
import { completeInterruptedResetOnActivation } from '../commands/reset-wiring';

export function createEmptyInitializeResult(): InitializeResult {
  return {
    migrated: false,
    v6MigrationEvents: [],
    v7MigrationEvents: [],
    v10MigrationEvents: [],
    v11MigrationEvents: [],
    v12MigrationEvents: [],
    v13MigrationEvents: [],
    v14MigrationEvents: [],
    orphanedRunEvents: [],
    runRepairEvents: []
  };
}

async function probeOperationalMementoSnapshotPathBeforeInitialize(input: {
  readonly globalStorageRoot: string;
  readonly legacyStorageRoot?: string | undefined;
  readonly scopeId: string;
  readonly operationalMemento: SwitchableOperationalMemento | undefined;
  readonly logger: SanitizedLogger;
  readonly probeSqliteEngineSupport?: (() => SqliteHostEngineSupportProbe) | undefined;
}): Promise<{ readonly attached: boolean; readonly attachedPath: string | null }> {
  const { globalStorageRoot, legacyStorageRoot, scopeId, operationalMemento, logger } = input;
  if (operationalMemento === undefined) return { attached: false, attachedPath: null };
  operationalMemento.setActiveScope(scopeId);
  if (operationalMemento.readPurgeIntent()?.scopeId === scopeId) {
    operationalMemento.setDurableBatchUnavailableReason('sqlite-unavailable-post-cutover');
    logger.warn('sqlite cutover: interrupted workspace store purge detected at startup; refusing snapshot attach', { scopeId });
    return { attached: false, attachedPath: null };
  }
  if (operationalMemento.isSqliteAttached()) return { attached: true, attachedPath: null };

  try {
    (input.probeSqliteEngineSupport ?? probeHostSqliteEngineSupport)();
  } catch (error) {
    if (error instanceof SqliteUnsupportedEngineError) {
      operationalMemento.setDurableBatchUnavailableReason('sqlite-engine-unsupported');
      logger.warn('sqlite cutover: host SQLite runtime below required floor during startup snapshot probe', {
        reason: error.name,
        code: error.code,
        actualVersion: error.actualVersion,
        minimumVersion: error.minimumVersion,
        missingTransactionApi: error.missingTransactionApi
      });
      return { attached: false, attachedPath: null };
    }
    throw error;
  }

  const relSegments = ['sqlite', scopeId] as const;
  const canonicalPath = path.join(globalStorageRoot, 'sqlite', scopeId, 'schegent-state.db');
  const canonicalContainment = {
    rootDir: globalStorageRoot,
    relativeDirSegments: relSegments,
    dbFileName: 'schegent-state.db'
  };
  const safeAsync = async (fn: () => Promise<boolean>): Promise<boolean> => {
    try {
      return await fn();
    } catch {
      return false;
    }
  };

  let attachedPath: string | null = null;
  let attached = operationalMemento.attachReadOnlySnapshotIfPresent(
    canonicalPath,
    scopeId,
    canonicalContainment
  );
  if (attached) attachedPath = canonicalPath;
  if (!attached && operationalMemento.lastSyncReadOnlyProbeNeededAsync()) {
    attached = await safeAsync(() =>
      operationalMemento.attachReadOnlySnapshotIfPresentAsync(
        globalStorageRoot,
        relSegments,
        'schegent-state.db',
        scopeId
      )
    );
    if (attached) attachedPath = canonicalPath;
  }
  if (
    !attached &&
    legacyStorageRoot !== undefined &&
    path.resolve(legacyStorageRoot) !== path.resolve(globalStorageRoot)
  ) {
    const legacyPath = path.join(legacyStorageRoot, 'sqlite', scopeId, 'schegent-state.db');
    attached = operationalMemento.attachReadOnlySnapshotIfPresent(legacyPath, scopeId, {
      rootDir: legacyStorageRoot,
      relativeDirSegments: relSegments,
      dbFileName: 'schegent-state.db'
    });
    if (attached) attachedPath = legacyPath;
    if (!attached && operationalMemento.lastSyncReadOnlyProbeNeededAsync()) {
      attached = await safeAsync(() =>
        operationalMemento.attachReadOnlySnapshotIfPresentAsync(
          legacyStorageRoot,
          relSegments,
          'schegent-state.db',
          scopeId
        )
      );
      if (attached) attachedPath = legacyPath;
    }
  }
  if (!attached && operationalMemento.hasCutoverAuthorityForScope(scopeId)) {
    operationalMemento.setDurableBatchUnavailableReason('sqlite-unavailable-post-cutover');
    logger.warn(
      'sqlite cutover: authoritative database is missing or unreadable at startup; refusing legacy memento fallback',
      { scopeId }
    );
  }
  return { attached, attachedPath };
}

export async function probeOperationalMementoSnapshotBeforeInitialize(input: {
  readonly globalStorageRoot: string;
  readonly legacyStorageRoot?: string | undefined;
  readonly scopeId: string;
  readonly operationalMemento: SwitchableOperationalMemento | undefined;
  readonly logger: SanitizedLogger;
  readonly probeSqliteEngineSupport?: (() => SqliteHostEngineSupportProbe) | undefined;
}): Promise<boolean> {
  const probed = await probeOperationalMementoSnapshotPathBeforeInitialize(input);
  return probed.attached;
}

export async function initializeOperationalStoreForActivation(input: {
  readonly globalStorageRoot: string;
  readonly legacyStorageRoot?: string | undefined;
  readonly scopeId: string;
  readonly operationalMemento: SwitchableOperationalMemento | undefined;
  readonly store: WorkspaceStateStore;
  readonly logger: SanitizedLogger;
}): Promise<{
  readonly completedResetGeneration: number | null;
  readonly migrationEvents: InitializeResult;
  readonly initializedDatabasePath: string | null;
}> {
  const { attached, attachedPath } = await probeOperationalMementoSnapshotPathBeforeInitialize(input);
  if (!attached && input.operationalMemento?.readPurgeIntent()?.scopeId === input.scopeId) {
    input.logger.warn(
      'sqlite cutover: interrupted workspace store purge detected; deferring store initialization so purge recovery can resume',
      { scopeId: input.scopeId }
    );
    return {
      completedResetGeneration: null,
      migrationEvents: createEmptyInitializeResult(),
      initializedDatabasePath: null
    };
  }
  const completedResetGeneration = await completeInterruptedResetOnActivation(input.store, input.logger);
  try {
    const migrationEvents = await input.store.initialize();
    return { completedResetGeneration, migrationEvents, initializedDatabasePath: attachedPath };
  } catch (err) {
    if (
      err instanceof PostCutoverMementoWriteForbiddenError &&
      input.operationalMemento?.isReadOnlySnapshotAttached() === true
    ) {
      input.logger.info('deferred load-time state repairs until primary SQLite attach', {
        scopeId: input.scopeId
      });
      return {
        completedResetGeneration,
        migrationEvents: createEmptyInitializeResult(),
        initializedDatabasePath: null
      };
    }
    throw err;
  }
}
