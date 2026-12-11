// FR-R7-11 (Tasks 03, 04, 06, 16) — End-to-end activation wiring tests for
// `registerSqliteBackupCommands`: immediate catalog visibility after restore,
// post-commit refresh failure reporting, authoritative connected-Workflow guard
// without relational `runs` projection rows, and dynamic legacy backup root
// placement when canonical globalStorage is WAL-ineligible.

import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const registeredCommands = vi.hoisted(() => new Map<string, (...args: unknown[]) => Promise<unknown>>());
const warningMock = vi.hoisted(() => vi.fn());
const quickPickMock = vi.hoisted(() => vi.fn());
const configInspectOverrides = vi.hoisted(() => new Map<string, unknown>());
const configListeners = vi.hoisted(() => new Set<(event: { affectsConfiguration: (section: string) => boolean }) => void>());

vi.mock('vscode', () => ({
  workspace: {
    isTrusted: true,
    getConfiguration: () => ({
      get: (_k: string, def: unknown) => def,
      inspect: (key: string) =>
        configInspectOverrides.has(key)
          ? { key, globalValue: configInspectOverrides.get(key) }
          : undefined
    }),
    onDidChangeConfiguration: (listener: (event: { affectsConfiguration: (section: string) => boolean }) => void) => {
      configListeners.add(listener);
      return { dispose: () => { configListeners.delete(listener); } };
    }
  },
  commands: {
    registerCommand: (id: string, handler: (...args: unknown[]) => Promise<unknown>) => {
      registeredCommands.set(id, handler);
      return { dispose: () => registeredCommands.delete(id) };
    }
  },
  window: {
    showWarningMessage: (...args: unknown[]) => warningMock(...args),
    showQuickPick: (...args: unknown[]) => quickPickMock(...args)
  },
  Uri: {
    file: (fsPath: string) => ({ fsPath })
  }
}));

import { registerSqliteBackupCommands } from '../../../src/activation/sqlite-backup-commands-wiring';
import { wireGlobalStorageRetentionSweeps } from '../../../src/activation/global-storage-retention-wiring';
import {
  closeSqliteCutoverCoordinatorForPurge,
  initializeOperationalStoreForActivation
} from '../../../src/activation/sqlite-cutover-helpers';
import {
  createSqliteCutoverCoordinator,
  deriveWorkspaceScopeId,
  getSqliteCutoverCoordinator,
  registerCatalogFsForStore,
  registerOperationalMementoForStore,
  resetCutoverStage2
} from '../../../src/activation/sqlite-cutover-wiring';
import {
  ACCEPTANCE_BINDINGS_KEY,
  SCANNER_ACCEPTANCE_BINDINGS_KEY
} from '../../../src/contracts/containment-qualification';
import { NodeSqliteConnection } from '../../../src/services/sqlite-store/sqlite-driver';
import { createSwitchableCatalogFsAdapter } from '../../../src/services/sqlite-store';
import { SQLITE_PURGE_INTENT_KEY } from '../../../src/state/sqlite-purge-intent';
import { KEYS } from '../../../src/state/workspace-state';
import type { AuditLogWriter } from '../../../src/audit/audit-log-writer';
import type { SchegentWorkflowController } from '../../../src/controller/workflow-controller';
import type { SanitizedLogger } from '../../../src/lib/logger';
import { SqliteApplicationStore } from '../../../src/services/sqlite-store';
import type { RecoveryEnvelopePort } from '../../../src/services/recovery-handoff';
import type { ConnectedWorkflowRun, WorkflowInvocationFrame } from '../../../src/state/connected-workflow-run';
import { createSwitchableOperationalMemento } from '../../../src/state/sqlite-operational-backing';
import { WorkspaceStateStore, type Memento } from '../../../src/state/workspace-state';
import type { Notifier } from '../../../src/ui/notifications';
import { removeTempRoot } from '../../temp-root-cleanup';

function createMemoryMemento(): Memento {
  const data = new Map<string, unknown>();
  return {
    get<T>(key: string): T | undefined {
      return data.get(key) as T | undefined;
    },
    async update(key: string, value: unknown): Promise<void> {
      if (value === undefined) data.delete(key);
      else data.set(key, value);
    }
  };
}

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  await fsp.mkdir(path.join(dir, 'globalStorage', 'schegent.schegent'), { recursive: true, mode: 0o700 });
  return dir;
}

afterEach(async () => {
  registeredCommands.clear();
  warningMock.mockReset();
  quickPickMock.mockReset();
  configInspectOverrides.clear();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await removeTempRoot(dir);
  }
});

function createSpyLogger() {
  const entries: Array<{ readonly level: string; readonly msg: string; readonly meta: unknown }> = [];
  const logger = {
    info: (msg: string, meta?: unknown) => entries.push({ level: 'info', msg, meta }),
    warn: (msg: string, meta?: unknown) => entries.push({ level: 'warn', msg, meta }),
    error: (msg: string, meta?: unknown) => entries.push({ level: 'error', msg, meta }),
    debug: (msg: string, meta?: unknown) => entries.push({ level: 'debug', msg, meta })
  } as unknown as SanitizedLogger;
  return { logger, entries };
}

function createSpyNotifier() {
  const calls: Array<{ readonly level: 'info' | 'warn' | 'error'; readonly message: string }> = [];
  const notifier = {
    info: (message: string) => calls.push({ level: 'info', message }),
    warn: (message: string) => calls.push({ level: 'warn', message }),
    error: (message: string) => calls.push({ level: 'error', message })
  } as unknown as Notifier;
  return { notifier, calls };
}

function makeConnectedRunWithStatus(
  id: string,
  status: WorkflowInvocationFrame['status']
): ConnectedWorkflowRun {
  const invId = `inv-${id}`;
  return {
    connectedRunId: id,
    workflowId: 'wf-chain',
    revision: 1,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_001_000,
    rootInvocationId: invId,
    invocations: {
      [invId]: {
        invocationId: invId,
        workflowId: 'wf-chain',
        workflowVersionId: 'v1',
        parentInvocationId: null,
        parentNodeId: null,
        parentAttemptId: null,
        status,
        resolvedInputs: {},
        nodeStates: {},
        attemptsByNodeId: {},
        pendingHandoff: null,
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_001_000
      }
    },
    pendingHandoff: null,
    nodeAttempts: {},
    decisions: []
  } as unknown as ConnectedWorkflowRun;
}

function upsertKv(
  db: SqliteApplicationStore['writerConnection'],
  scopeId: string,
  key: string,
  revision: number,
  updatedAtMs: number,
  value: unknown
): void {
  const payload = JSON.stringify(value);
  db.run(
    `INSERT OR REPLACE INTO operational_kv_documents (doc_namespace, doc_key, revision, schema_version, payload_json, payload_bytes, is_terminal, updated_at_ms)
     VALUES (?, ?, ?, 9, ?, ?, 0, ?)`,
    scopeId,
    key,
    revision,
    payload,
    Buffer.byteLength(payload, 'utf8'),
    updatedAtMs
  );
}

describe('FR-R7-11 sqlite-backup-commands-wiring regression suite', () => {
  it('Task 03: invokes refreshCatalog on restore for immediate catalog visibility and reports committed_refresh_failed accurately when refresh throws', async () => {
    const root = await makeTempDir('fr-r7-11-bkp-t03-');
    const workspaceRoot = path.join(root, 'workspace');
    await fsp.mkdir(workspaceRoot, { recursive: true });
    const globalStorage = path.join(root, 'globalStorage', 'schegent.schegent');

    const { logger } = createSpyLogger();
    const { notifier, calls: notifierCalls } = createSpyNotifier();
    const auditEvents: Array<Record<string, unknown>> = [];
    const auditWriter = {
      append: async (entry: Record<string, unknown>) => {
        auditEvents.push(entry);
      },
      write: async () => undefined,
      subscribe: () => ({ dispose: () => undefined })
    } as unknown as AuditLogWriter;

    const legacyMemento = createMemoryMemento();
    const operationalMemento = createSwitchableOperationalMemento(legacyMemento, logger);
    const store = new WorkspaceStateStore(operationalMemento, logger);
    registerOperationalMementoForStore(store, operationalMemento);
    await store.initialize();

    const coord = createSqliteCutoverCoordinator({
      context: {
        storageUri: undefined,
        globalStorageUri: { fsPath: globalStorage } as never,
        subscriptions: []
      },
      workspaceRoot,
      store,
      auditWriter,
      envelopes: { readEnvelope: () => null } as unknown as RecoveryEnvelopePort,
      pinnedRunIds: () => new Set(),
      logger,
      isWorkspaceTrusted: () => true,
      hasPrimacy: async () => true,
      disposables: []
    });

    const services = await coord.activatePrimary();
    expect(services).not.toBeNull();
    const db = services!.sqliteStore.writerConnection;
    const scopeId = coord.scopeId;

    // Seed initial catalog definition v1 in SQLite.
    upsertKv(db, scopeId, 'catalog:phase:p1', 1, 1700000000000, { id: 'p1', label: 'Backed Up v1' });

    let liveCatalogLabel = 'Backed Up v1';
    let shouldFailCatalogRefresh = false;
    let projectorKicks = 0;
    const refreshCatalog = vi.fn(async () => {
      if (shouldFailCatalogRefresh) {
        throw new Error('catalog-refresh-boom');
      }
      const row = db.get<{ payload_json: string }>(
        `SELECT payload_json FROM operational_kv_documents WHERE doc_namespace = ? AND doc_key = 'catalog:phase:p1'`,
        scopeId
      );
      liveCatalogLabel = row ? (JSON.parse(row.payload_json) as { label: string }).label : 'missing';
    });

    // Always confirm modal prompts with the approve label (3rd arg to showWarningMessage).
    warningMock.mockImplementation((_msg: unknown, _opts: unknown, approveLabel: unknown) =>
      Promise.resolve(approveLabel)
    );

    const disposables = registerSqliteBackupCommands(
      {
        isWorkspaceTrusted: () => true,
        isOwner: async () => true,
        notifier,
        logger
      } as never,
      {
        workspaceRoot,
        globalStorageRoot: globalStorage,
        store,
        controller: { liveRunCount: 0 } as unknown as SchegentWorkflowController,
        lock: { hasPrimacy: async () => true },
        auditWriter,
        notifier,
        projector: { kick: () => { projectorKicks += 1; } },
        refreshCatalog,
        logger
      }
    );

    // 1. Create backup containing v1.
    await registeredCommands.get('schegent.backupStore')!();
    const backupsDir = path.join(globalStorage, 'sqlite', scopeId, 'backups');
    const backupFile = (await fsp.readdir(backupsDir)).find((f) => f.endsWith('.db'))!;
    const backupId = backupFile.replace(/\.db$/, '');

    // 2. Mutate live DB to v2 and add an extra row.
    upsertKv(db, scopeId, 'catalog:phase:p1', 2, 1700000005000, { id: 'p1', label: 'Mutated v2' });
    await refreshCatalog();
    expect(liveCatalogLabel).toBe('Mutated v2');

    // 3. Normal restore must invoke refreshCatalog and immediately expose v1.
    refreshCatalog.mockClear();
    await registeredCommands.get('schegent.restoreStoreBackup')!(backupId);
    expect(refreshCatalog).toHaveBeenCalledTimes(1);
    expect(liveCatalogLabel).toBe('Backed Up v1');
    expect(projectorKicks).toBeGreaterThan(0);

    // 4. Mutate again to v3, inject refreshCatalog failure, and restore:
    // SQLite MUST commit v1 while command UI explicitly reports disk commit + reload guidance.
    upsertKv(db, scopeId, 'catalog:phase:p1', 3, 1700000010000, { id: 'p1', label: 'Mutated v3' });
    shouldFailCatalogRefresh = true;
    notifierCalls.length = 0;

    await registeredCommands.get('schegent.restoreStoreBackup')!(backupId);

    // Verify DB on disk committed v1.
    const postRow = db.get<{ payload_json: string }>(
      `SELECT payload_json FROM operational_kv_documents WHERE doc_namespace = ? AND doc_key = 'catalog:phase:p1'`,
      scopeId
    );
    expect((JSON.parse(postRow!.payload_json) as { label: string }).label).toBe('Backed Up v1');

    // Verify operator UI distinguishes post-commit refresh failure and NEVER says untouched.
    const errorMsg = notifierCalls.find((c) => c.level === 'error')?.message ?? '';
    expect(errorMsg).toContain('committed on disk');
    expect(errorMsg).toContain('POST_COMMIT_REFRESH_FAILED');
    expect(errorMsg.toLowerCase()).toContain('reload');
    expect(errorMsg).not.toContain('Live store was not modified');

    for (const d of disposables) d.dispose();
    coord.close();
  });

  it.each(['waiting-for-handoff', 'paused', 'in-flight'] as const)(
    'Task 04: blocks registered restore command when connected Workflow invocation frame is %s even without relational runs rows',
    async (frameStatus) => {
      const root = await makeTempDir(`fr-r7-11-bkp-t04-${frameStatus}-`);
      const workspaceRoot = path.join(root, 'workspace');
      await fsp.mkdir(workspaceRoot, { recursive: true });
      const globalStorage = path.join(root, 'globalStorage', 'schegent.schegent');

      const { logger } = createSpyLogger();
      const { notifier, calls: notifierCalls } = createSpyNotifier();
      const auditWriter = {
        append: async () => undefined,
        write: async () => undefined,
        subscribe: () => ({ dispose: () => undefined })
      } as unknown as AuditLogWriter;

      const legacyMemento = createMemoryMemento();
      const operationalMemento = createSwitchableOperationalMemento(legacyMemento, logger);
      const store = new WorkspaceStateStore(operationalMemento, logger);
      registerOperationalMementoForStore(store, operationalMemento);
      await store.initialize();

      const coord = createSqliteCutoverCoordinator({
        context: {
          storageUri: undefined,
          globalStorageUri: { fsPath: globalStorage } as never,
          subscriptions: []
        },
        workspaceRoot,
        store,
        auditWriter,
        envelopes: { readEnvelope: () => null } as unknown as RecoveryEnvelopePort,
        pinnedRunIds: () => new Set(),
        logger,
        isWorkspaceTrusted: () => true,
        hasPrimacy: async () => true,
        disposables: []
      });

      const services = await coord.activatePrimary();
      const db = services!.sqliteStore.writerConnection;
      const scopeId = coord.scopeId;

      upsertKv(db, scopeId, 'sentinel:marker', 1, 1700000000000, { value: 'before-backup' });

      warningMock.mockImplementation((_msg: unknown, _opts: unknown, approveLabel: unknown) =>
        Promise.resolve(approveLabel)
      );

      let connectedRunsMap: Readonly<Record<string, ConnectedWorkflowRun>> = {};
      const spyConnected = vi.spyOn(store, 'getConnectedRuns').mockImplementation(() => connectedRunsMap);

      const liveDisposables = registerSqliteBackupCommands(
        {
          isWorkspaceTrusted: () => true,
          isOwner: async () => true,
          notifier,
          logger
        } as never,
        {
          workspaceRoot,
          globalStorageRoot: globalStorage,
          store,
          controller: { liveRunCount: 0 } as unknown as SchegentWorkflowController,
          lock: { hasPrimacy: async () => true },
          auditWriter,
          notifier,
          projector: { kick: () => undefined },
          refreshCatalog: async () => undefined,
          logger
        }
      );

      // Backup clean state.
      await registeredCommands.get('schegent.backupStore')!();
      const backupsDir = path.join(globalStorage, 'sqlite', scopeId, 'backups');
      const backupId = (await fsp.readdir(backupsDir)).find((f) => f.endsWith('.db'))!.replace(/\.db$/, '');

      // Mutate live DB row and clear relational `runs` rows so ONLY the connected-Workflow guard can block.
      upsertKv(db, scopeId, 'sentinel:marker', 2, 1700000005000, { value: 'live-unreplaced' });
      db.run(`DELETE FROM runs`);
      connectedRunsMap = { 'crun-1': makeConnectedRunWithStatus('crun-1', frameStatus) };
      notifierCalls.length = 0;

      await registeredCommands.get('schegent.restoreStoreBackup')!(backupId);

      // Must refuse with RUN_IN_FLIGHT and leave live row untouched.
      const warnMsg = notifierCalls.find((c) => c.level === 'warn')?.message ?? '';
      expect(warnMsg).toContain('RUN_IN_FLIGHT');
      const liveRow = db.get<{ payload_json: string }>(
        `SELECT payload_json FROM operational_kv_documents WHERE doc_namespace = ? AND doc_key = 'sentinel:marker'`,
        scopeId
      );
      expect((JSON.parse(liveRow!.payload_json) as { value: string }).value).toBe('live-unreplaced');

      spyConnected.mockRestore();
      for (const d of liveDisposables) d.dispose();
      coord.close();
    }
  );

  it('Task 16: routes backup, verify, and restore to the active legacy root when canonical globalStorage is WAL-ineligible with zero writes to refused globalStorage', async () => {
    const root = await makeTempDir('fr-r7-11-bkp-t16-');
    const workspaceRoot = path.join(root, 'workspace');
    await fsp.mkdir(workspaceRoot, { recursive: true });
    const refusedGlobalStorage = path.join(root, 'nfsGlobalStorage', 'schegent.schegent');
    const legacyStorage = path.join(root, 'workspaceStorage', 'aaaa1111', 'schegent.schegent');
    const scopeId = deriveWorkspaceScopeId(workspaceRoot);

    // Seed a working local legacy DB.
    const legacyDir = path.join(legacyStorage, 'sqlite', scopeId);
    await fsp.mkdir(legacyDir, { recursive: true, mode: 0o700 });
    const legacyDbPath = path.join(legacyDir, 'schegent-state.db');
    const seeded = new SqliteApplicationStore({ databasePath: legacyDbPath, journalMode: 'wal' });
    seeded.writerConnection.run(
      `INSERT OR REPLACE INTO cutover_sentinel (scope_id, authority, stage, cutover_epoch, legacy_digest_sha256, sqlite_digest_sha256, updated_at_ms)
       VALUES (?, 'sqlite', 'publish-authority', 1, 'l', 's', 1700000001000)`,
      scopeId
    );
    upsertKv(seeded.writerConnection, scopeId, 'marker', 1, 1700000001000, { phase: 'legacy-v1' });
    seeded.close();

    const { logger } = createSpyLogger();
    const { notifier, calls: notifierCalls } = createSpyNotifier();
    const notices: string[] = [];
    const auditWriter = {
      append: async () => undefined,
      write: async () => undefined,
      subscribe: () => ({ dispose: () => undefined })
    } as unknown as AuditLogWriter;

    const legacyMemento = createMemoryMemento();
    const operationalMemento = createSwitchableOperationalMemento(legacyMemento, logger);
    const store = new WorkspaceStateStore(operationalMemento, logger);
    registerOperationalMementoForStore(store, operationalMemento);
    await store.initialize();

    const coord = createSqliteCutoverCoordinator({
      context: {
        storageUri: { fsPath: legacyStorage } as never,
        globalStorageUri: { fsPath: refusedGlobalStorage } as never,
        subscriptions: []
      },
      workspaceRoot,
      store,
      auditWriter,
      envelopes: { readEnvelope: () => null } as unknown as RecoveryEnvelopePort,
      pinnedRunIds: () => new Set(),
      logger,
      isWorkspaceTrusted: () => true,
      hasPrimacy: async () => true,
      disposables: [],
      // Real detector hook classifying refusedGlobalStorage as NFS and legacyStorage as local APFS.
      detectFilesystemType: async (targetPath: string) =>
        targetPath.startsWith(refusedGlobalStorage)
          ? { classification: 'network', filesystemType: 'nfs' }
          : { classification: 'local', filesystemType: 'apfs' },
      notifyOperator: (m) => {
        notices.push(m);
      }
    });

    warningMock.mockImplementation((_msg: unknown, _opts: unknown, approveLabel: unknown) =>
      Promise.resolve(approveLabel)
    );

    const disposables = registerSqliteBackupCommands(
      {
        isWorkspaceTrusted: () => true,
        isOwner: async () => true,
        notifier,
        logger
      } as never,
      {
        workspaceRoot,
        globalStorageRoot: refusedGlobalStorage,
        store,
        controller: { liveRunCount: 0 } as unknown as SchegentWorkflowController,
        lock: { hasPrimacy: async () => true },
        auditWriter,
        notifier,
        projector: { kick: () => undefined },
        refreshCatalog: async () => undefined,
        logger
      }
    );

    // Trigger backup BEFORE manual activatePrimary — backup command triggers ensurePrimaryStore()
    // which falls back to legacyStorage, and MUST write backup under legacyStorage (zero writes to refusedGlobalStorage).
    await registeredCommands.get('schegent.backupStore')!();

    expect(coord.storageRoot).toBe(legacyStorage);
    expect(notices.length).toBeGreaterThanOrEqual(1);
    expect(notices[0]).toContain('network_share_wal_unsupported');

    // Zero files or directories created at refusedGlobalStorage.
    await expect(fsp.lstat(refusedGlobalStorage)).rejects.toMatchObject({ code: 'ENOENT' });

    // Backup exists under legacyStorage and verifies cleanly.
    const legacyBackupsDir = path.join(legacyStorage, 'sqlite', scopeId, 'backups');
    const files = await fsp.readdir(legacyBackupsDir);
    const backupDb = files.find((f) => f.endsWith('.db'));
    expect(backupDb).toBeDefined();
    const backupId = backupDb!.replace(/\.db$/, '');

    notifierCalls.length = 0;
    await registeredCommands.get('schegent.verifyStoreBackup')!(backupId);
    expect(notifierCalls.some((c) => c.level === 'info' && c.message.includes('verified'))).toBe(true);

    for (const d of disposables) d.dispose();
    coord.close();
  });

  it('A-P2-2: schegent.verifyStoreBackup (no backupId) finds and verifies backups under legacy root on passive legacy-fallback workspace without calling activatePrimary or backupStore first', async () => {
    const root = await makeTempDir('fr-r7-11-bkp-ap2-2-');
    const workspaceRoot = path.join(root, 'workspace');
    await fsp.mkdir(workspaceRoot, { recursive: true });
    const refusedGlobalStorage = path.join(root, 'nfsGlobalStorage', 'schegent.schegent');
    const legacyStorage = path.join(root, 'workspaceStorage', 'bbbb2222', 'schegent.schegent');
    const scopeId = deriveWorkspaceScopeId(workspaceRoot);

    // Seed a legacy DB and create a valid backup directly under legacyStorage (no canonical DB present).
    const legacyDir = path.join(legacyStorage, 'sqlite', scopeId);
    await fsp.mkdir(legacyDir, { recursive: true, mode: 0o700 });
    const legacyDbPath = path.join(legacyDir, 'schegent-state.db');
    const seeded = new SqliteApplicationStore({ databasePath: legacyDbPath, journalMode: 'wal' });
    seeded.writerConnection.run(
      `INSERT OR REPLACE INTO cutover_sentinel (scope_id, authority, stage, cutover_epoch, legacy_digest_sha256, sqlite_digest_sha256, updated_at_ms)
       VALUES (?, 'sqlite', 'publish-authority', 1, 'l', 's', 1700000001000)`,
      scopeId
    );
    upsertKv(seeded.writerConnection, scopeId, 'marker', 1, 1700000001000, { phase: 'legacy-backup-v1' });
    const backupId = 'legacy-passive-bkp-001';
    await seeded.backupRestore.createOnlineBackup({
      backupId,
      scopeId,
      trustedRootDir: legacyStorage,
      relativeBackupDirSegments: ['sqlite', scopeId, 'backups']
    });
    seeded.close();

    const { logger } = createSpyLogger();
    const { notifier, calls: notifierCalls } = createSpyNotifier();
    const auditWriter = {
      append: async () => undefined,
      write: async () => undefined,
      subscribe: () => ({ dispose: () => undefined })
    } as unknown as AuditLogWriter;

    const legacyMemento = createMemoryMemento();
    const operationalMemento = createSwitchableOperationalMemento(legacyMemento, logger);
    const store = new WorkspaceStateStore(operationalMemento, logger);
    registerOperationalMementoForStore(store, operationalMemento);

    // Construct coordinator passively (do NOT call activatePrimary or backupStore!).
    const coord = createSqliteCutoverCoordinator({
      context: {
        storageUri: { fsPath: legacyStorage } as never,
        globalStorageUri: { fsPath: refusedGlobalStorage } as never,
        subscriptions: []
      },
      workspaceRoot,
      store,
      auditWriter,
      envelopes: { readEnvelope: () => null } as unknown as RecoveryEnvelopePort,
      pinnedRunIds: () => new Set(),
      logger,
      isWorkspaceTrusted: () => true,
      hasPrimacy: async () => true,
      disposables: [],
      detectFilesystemType: async (targetPath: string) =>
        targetPath.startsWith(refusedGlobalStorage)
          ? { classification: 'network', filesystemType: 'nfs' }
          : { classification: 'local', filesystemType: 'apfs' }
    });
    await coord.probePassiveSnapshots();

    expect(coord.getServices()).toBeNull();
    expect(coord.storageRoot).toBe(legacyStorage);

    const disposables = registerSqliteBackupCommands(
      {
        isWorkspaceTrusted: () => true,
        isOwner: async () => true,
        notifier,
        logger
      } as never,
      {
        workspaceRoot,
        globalStorageRoot: refusedGlobalStorage,
        store,
        controller: { liveRunCount: 0 } as unknown as SchegentWorkflowController,
        lock: { hasPrimacy: async () => true },
        auditWriter,
        notifier,
        projector: { kick: () => undefined },
        refreshCatalog: async () => undefined,
        logger
      }
    );

    quickPickMock.mockImplementation(async (items: readonly { backupId: string }[]) => items[0]);

    // Invoke verifyStoreBackup with NO backupId -> calls listBackups() on coordinator.storageRoot!
    await registeredCommands.get('schegent.verifyStoreBackup')!();

    expect(quickPickMock).toHaveBeenCalledTimes(1);
    const pickedCandidates = quickPickMock.mock.calls[0]![0] as readonly { backupId: string }[];
    expect(pickedCandidates.map((c) => c.backupId)).toContain(backupId);
    expect(notifierCalls.some((c) => c.level === 'info' && c.message.includes('verified'))).toBe(true);
    // Still zero writes to refusedGlobalStorage.
    await expect(fsp.lstat(refusedGlobalStorage)).rejects.toMatchObject({ code: 'ENOENT' });

    for (const d of disposables) d.dispose();
    coord.close();
  });

  it('FR-R9-04 — closes SQLite cleanly during purge when OTLP telemetry export is enabled and retains legacyStorageRoot across same-session retry', async () => {
    const tmp = await makeTempDir('schegent-purge-wiring-');
    const workspaceRoot = path.join(tmp, 'workspace');
    const globalStorage = path.join(tmp, 'globalStorage', 'schegent.schegent');
    const legacyStorage = path.join(tmp, 'legacyStorage');
    await fsp.mkdir(path.join(workspaceRoot, '.schegent'), { recursive: true, mode: 0o700 });
    await fsp.mkdir(legacyStorage, { recursive: true, mode: 0o700 });

    const scopeId = deriveWorkspaceScopeId(workspaceRoot);
    const legacyDbDir = path.join(legacyStorage, 'sqlite', scopeId);

    // Enable OTLP telemetry export (evaluation.kind === 'authorized') so closeForPurge must await shutdown synchronously before closing sqliteStore.
    configInspectOverrides.set('telemetry.export.enabled', true);
    configInspectOverrides.set('telemetry.export.endpoint', 'http://127.0.0.1:4318/v1/metrics');
    configInspectOverrides.set('telemetry.export.allowPlaintextLoopback', true);
    configInspectOverrides.set('telemetry.export.protocol', 'otlp-http-json');

    const { logger } = createSpyLogger();
    const { notifier, calls: notifierCalls } = createSpyNotifier();
    let failAuditOnce = true;
    const auditWriter = {
      append: vi.fn(async () => {
        if (failAuditOnce) {
          failAuditOnce = false;
          throw new Error('simulated audit failure on first attempt');
        }
        return { id: 'a-1', timestamp: '2026-12-07T00:00:00Z' };
      }),
      write: async () => undefined,
      subscribe: () => ({ dispose: () => undefined })
    } as unknown as AuditLogWriter;

    const rawMemento = createMemoryMemento();
    const operationalMemento = createSwitchableOperationalMemento(rawMemento, logger);
    const store = new WorkspaceStateStore(operationalMemento, logger);
    registerOperationalMementoForStore(store, operationalMemento);
    await store.initialize();

    const coord = createSqliteCutoverCoordinator({
      context: {
        storageUri: { fsPath: legacyStorage } as never,
        globalStorageUri: { fsPath: globalStorage } as never,
        subscriptions: []
      },
      workspaceRoot,
      store,
      auditWriter,
      envelopes: { readEnvelope: () => null } as unknown as RecoveryEnvelopePort,
      pinnedRunIds: () => new Set(),
      logger,
      isWorkspaceTrusted: () => true,
      hasPrimacy: async () => true,
      disposables: []
    });
    const services = await coord.activatePrimary();
    expect(services).not.toBeNull();
    expect(services!.telemetryHost.getStatus().evaluation.kind).toBe('authorized');

    // Seed legacy storage residue alongside the canonical store so purge must remove both roots.
    await fsp.mkdir(legacyDbDir, { recursive: true, mode: 0o700 });
    await fsp.writeFile(path.join(legacyDbDir, 'schegent-state.db'), 'legacy-residue', { mode: 0o600 });

    const disposables = registerSqliteBackupCommands(
      {
        isWorkspaceTrusted: () => true,
        isOwner: async () => true,
        notifier,
        logger
      } as never,
      {
        workspaceRoot,
        globalStorageRoot: globalStorage,
        store,
        controller: { liveRunCount: 0 } as unknown as SchegentWorkflowController,
        lock: { hasPrimacy: async () => true },
        auditWriter,
        notifier,
        projector: { kick: () => undefined },
        refreshCatalog: async () => undefined,
        logger
      }
    );

    warningMock.mockResolvedValue('Purge Workspace Store Data');

    // Attempt 1: closes SQLite cleanly even with authorized OTLP exporter (does NOT fail with handles-still-open),
    // deletes canonical + legacy DBs, then fails at release-authority because auditWriter throws once.
    await registeredCommands.get('schegent.purgeWorkspaceStoreData')!();
    expect(services!.sqliteStore.writerConnection.isClosed()).toBe(true);
    expect(notifierCalls.some((c) => c.level === 'error' && c.message.includes('partial-failure'))).toBe(true);
    expect(notifierCalls.some((c) => c.message.includes('handles-still-open'))).toBe(false);

    // Plant a new file in legacyDbDir before same-session retry (coordinator is now unregistered!).
    await fsp.mkdir(legacyDbDir, { recursive: true, mode: 0o700 });
    await fsp.writeFile(path.join(legacyDbDir, 'schegent-state.db'), 'legacy-retry-residue', { mode: 0o600 });

    // Attempt 2 (same session, no reload): remembered legacyStorageRoot MUST still be purged!
    await registeredCommands.get('schegent.purgeWorkspaceStoreData')!();
    await expect(fsp.lstat(legacyDbDir)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fsp.lstat(path.join(globalStorage, 'sqlite', scopeId))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(notifierCalls.some((c) => c.level === 'info' && c.message.includes('Purged workspace store data'))).toBe(true);

    for (const d of disposables) d.dispose();
  });

  it('FR-R9-04 — closeForPurge closes SQLite cleanly even when racing with an in-flight activatePrimary under authorized OTLP export', async () => {
    const tmp = await makeTempDir('schegent-purge-race-');
    const workspaceRoot = path.join(tmp, 'workspace');
    const globalStorage = path.join(tmp, 'globalStorage', 'schegent.schegent');
    await fsp.mkdir(path.join(workspaceRoot, '.schegent'), { recursive: true, mode: 0o700 });

    configInspectOverrides.set('telemetry.export.enabled', true);
    configInspectOverrides.set('telemetry.export.endpoint', 'http://127.0.0.1:4318/v1/metrics');
    configInspectOverrides.set('telemetry.export.allowPlaintextLoopback', true);
    configInspectOverrides.set('telemetry.export.protocol', 'otlp-http-json');

    const { logger } = createSpyLogger();
    const auditWriter = {
      append: async () => undefined,
      write: async () => undefined,
      subscribe: () => ({ dispose: () => undefined })
    } as unknown as AuditLogWriter;
    const rawMemento = createMemoryMemento();
    const operationalMemento = createSwitchableOperationalMemento(rawMemento, logger);
    const store = new WorkspaceStateStore(operationalMemento, logger);
    registerOperationalMementoForStore(store, operationalMemento);
    await store.initialize();

    const coord = createSqliteCutoverCoordinator({
      context: {
        storageUri: undefined,
        globalStorageUri: { fsPath: globalStorage } as never,
        subscriptions: []
      },
      workspaceRoot,
      store,
      auditWriter,
      envelopes: { readEnvelope: () => null } as unknown as RecoveryEnvelopePort,
      pinnedRunIds: () => new Set(),
      logger,
      isWorkspaceTrusted: () => true,
      hasPrimacy: async () => true,
      disposables: []
    });

    // Launch activatePrimary() and immediately race closeForPurge() against it.
    const activationPromise = coord.activatePrimary();
    await coord.closeForPurge();
    const activated = await activationPromise;

    expect(activated).toBeNull();
    expect(coord.getSqliteStore()).toBeNull();
    expect(operationalMemento.isSqliteAttached()).toBe(false);
  });

  it('FR-R9-04 — interrupted purge blocks passive legacy attach and legacy relocation revival on restart, then completes purge cleanly', async () => {
    const tmp = await makeTempDir('schegent-purge-restart-legacy-');
    const workspaceRoot = path.join(tmp, 'workspace');
    const globalStorage = path.join(tmp, 'globalStorage', 'schegent.schegent');
    const legacyStorage = path.join(tmp, 'workspaceStorage', 'hash-1', 'schegent.schegent');
    await fsp.mkdir(path.join(workspaceRoot, '.schegent'), { recursive: true, mode: 0o700 });
    const scopeId = deriveWorkspaceScopeId(workspaceRoot);

    // Plant a valid SQLite DB in legacyStorage while canonical globalStorage DB is absent
    // (simulating an interrupted purge that deleted canonical DB before legacy DB).
    const legacyDbDir = path.join(legacyStorage, 'sqlite', scopeId);
    await fsp.mkdir(legacyDbDir, { recursive: true, mode: 0o700 });
    const legacyStore = new SqliteApplicationStore({
      databasePath: path.join(legacyDbDir, 'schegent-state.db')
    });
    legacyStore.close();

    const { logger } = createSpyLogger();
    const { notifier } = createSpyNotifier();
    const operatorNotices: string[] = [];
    const auditWriter = {
      append: vi.fn(async () => ({ id: 'a-1', timestamp: '2026-12-07T00:00:00Z' })),
      write: async () => undefined,
      subscribe: () => ({ dispose: () => undefined })
    } as unknown as AuditLogWriter;

    const rawMemento = createMemoryMemento();
    await rawMemento.update(KEYS.gitPlanGrants, { stale: true });
    await rawMemento.update(ACCEPTANCE_BINDINGS_KEY, { staleBinding: true });
    await rawMemento.update(SCANNER_ACCEPTANCE_BINDINGS_KEY, { staleScanner: true });
    await rawMemento.update(KEYS.queue, { q1: { id: 'q1' } });
    await rawMemento.update(SQLITE_PURGE_INTENT_KEY, {
      schemaVersion: 1,
      scopeId,
      startedAtMs: 1_700_000_000_000,
      ownedRunIds: [],
      ownedLegacySpoolRelPaths: []
    });

    const operationalMemento = createSwitchableOperationalMemento(rawMemento, logger, {
      requireDurableBatch: true
    });
    const store = new WorkspaceStateStore(operationalMemento, logger);
    registerOperationalMementoForStore(store, operationalMemento);

    // 1. Activation init MUST NOT attach the remaining legacy DB snapshot and MUST defer initialize().
    const initRes = await initializeOperationalStoreForActivation({
      globalStorageRoot: globalStorage,
      legacyStorageRoot: legacyStorage,
      scopeId,
      operationalMemento,
      store,
      logger
    });
    expect(initRes.completedResetGeneration).toBeNull();
    expect(operationalMemento.isSqliteAttached()).toBe(false);
    expect(operationalMemento.isReadOnlySnapshotAttached()).toBe(false);

    // Even with KEYS.sqliteCutoverAuthority absent, activePurgeIntent() MUST fence reads and single-key/batch writes!
    expect(operationalMemento.get(KEYS.gitPlanGrants)).toBeUndefined();
    expect(operationalMemento.get(ACCEPTANCE_BINDINGS_KEY)).toBeUndefined();
    expect(operationalMemento.get(KEYS.queue)).toBeUndefined();
    expect(operationalMemento.getCutoverAuthorityStatus().mode).toBe('sqlite-unavailable-post-cutover');
    await expect(operationalMemento.update(KEYS.gitPlanGrants, { forged: true })).rejects.toThrow(/durable/i);
    await expect(operationalMemento.update(ACCEPTANCE_BINDINGS_KEY, { forged: true })).rejects.toThrow(/durable/i);
    await expect(operationalMemento.update(SCANNER_ACCEPTANCE_BINDINGS_KEY, { forged: true })).rejects.toThrow(/durable/i);
    await expect(operationalMemento.update(KEYS.queue, { forged: true })).rejects.toThrow(/durable/i);
    await expect(operationalMemento.updateBatch([{ key: KEYS.queue, value: {} }])).rejects.toThrow(/durable/i);

    // 2. Coordinator MUST NOT attach legacy snapshot (sync or async) and activatePrimary() MUST NOT relocate/revive legacy DB.
    const coord = createSqliteCutoverCoordinator({
      context: {
        storageUri: { fsPath: legacyStorage } as never,
        globalStorageUri: { fsPath: globalStorage } as never,
        subscriptions: []
      },
      workspaceRoot,
      store,
      auditWriter,
      envelopes: { readEnvelope: () => null } as unknown as RecoveryEnvelopePort,
      pinnedRunIds: () => new Set(),
      logger,
      isWorkspaceTrusted: () => true,
      hasPrimacy: async () => true,
      notifyOperator: (m) => { operatorNotices.push(m); },
      disposables: []
    });
    await coord.probePassiveSnapshots();
    expect(operationalMemento.isReadOnlySnapshotAttached()).toBe(false);

    const activated = await coord.activatePrimary();
    expect(activated).toBeNull();
    expect(coord.getSqliteStore()).toBeNull();
    await expect(fsp.lstat(path.join(globalStorage, 'sqlite', scopeId, 'schegent-state.db'))).rejects.toMatchObject({
      code: 'ENOENT'
    });
    expect(operatorNotices.some((m) => m.includes('Purge Workspace Store Data'))).toBe(true);

    // 3. Running the purge recovery command finishes removing the remaining legacy DB and clears purge intent.
    const disposables = registerSqliteBackupCommands(
      { isWorkspaceTrusted: () => true, isOwner: async () => true, notifier, logger } as never,
      {
        workspaceRoot,
        globalStorageRoot: globalStorage,
        store,
        controller: { liveRunCount: 0 } as unknown as SchegentWorkflowController,
        lock: { hasPrimacy: async () => true },
        auditWriter,
        notifier,
        projector: { kick: () => undefined },
        refreshCatalog: async () => undefined,
        logger
      }
    );
    warningMock.mockResolvedValue('Purge Workspace Store Data');
    await registeredCommands.get('schegent.purgeWorkspaceStoreData')!();
    await expect(fsp.lstat(legacyDbDir)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(rawMemento.get(SQLITE_PURGE_INTENT_KEY)).toBeUndefined();

    // 4. Stage 2 teardown (`resetCutoverStage2`) clears the post-purge session fence so reopening
    // the same folder in the same window initializes a fresh store cleanly instead of failing with workspace-store-purged.
    await expect(operationalMemento.update(KEYS.queue, {})).rejects.toThrow(/workspace-store-purged/i);
    resetCutoverStage2(store);
    const reopenInit = await initializeOperationalStoreForActivation({
      globalStorageRoot: globalStorage,
      legacyStorageRoot: legacyStorage,
      scopeId,
      operationalMemento,
      store,
      logger
    });
    expect(reopenInit.migrationEvents).toBeDefined();
    // Instantiate a fresh cutover coordinator, activate primary, and confirm the fresh DB is empty and writable.
    const reopenedCoord = createSqliteCutoverCoordinator({
      context: {
        storageUri: { fsPath: legacyStorage } as never,
        globalStorageUri: { fsPath: globalStorage } as never,
        subscriptions: []
      },
      workspaceRoot,
      store,
      auditWriter,
      envelopes: { readEnvelope: () => null } as unknown as RecoveryEnvelopePort,
      pinnedRunIds: () => new Set(),
      logger,
      isWorkspaceTrusted: () => true,
      hasPrimacy: async () => true,
      notifyOperator: () => undefined,
      disposables: []
    });
    const reopenedServices = await reopenedCoord.activatePrimary();
    expect(reopenedServices).not.toBeNull();
    expect(reopenedServices?.sqliteStore).not.toBeNull();
    await operationalMemento.updateBatch([
      { key: KEYS.watchdog, value: { lastCheckedAt: 1_765_555_000_000 } }
    ]);
    expect(operationalMemento.get(KEYS.watchdog)).toEqual({ lastCheckedAt: 1_765_555_000_000 });
    await reopenedCoord.closeForPurge();
    for (const d of disposables) d.dispose();
  });

  it('FR-R9-04 — closeForPurge ignores concurrent primacy-loss demotion and drains SQLite handles completely', async () => {
    const tmp = await makeTempDir('schegent-purge-demote-race-');
    const workspaceRoot = path.join(tmp, 'workspace');
    const globalStorage = path.join(tmp, 'globalStorage', 'schegent.schegent');
    await fsp.mkdir(path.join(workspaceRoot, '.schegent'), { recursive: true, mode: 0o700 });

    configInspectOverrides.set('telemetry.export.enabled', true);
    configInspectOverrides.set('telemetry.export.endpoint', 'http://127.0.0.1:4318/v1/metrics');
    configInspectOverrides.set('telemetry.export.allowPlaintextLoopback', true);
    configInspectOverrides.set('telemetry.export.protocol', 'otlp-http-json');

    const { logger } = createSpyLogger();
    const auditWriter = {
      append: async () => undefined,
      write: async () => undefined,
      subscribe: () => ({ dispose: () => undefined })
    } as unknown as AuditLogWriter;
    const rawMemento = createMemoryMemento();
    const operationalMemento = createSwitchableOperationalMemento(rawMemento, logger);
    const store = new WorkspaceStateStore(operationalMemento, logger);
    registerOperationalMementoForStore(store, operationalMemento);
    await store.initialize();

    let triggerPrimacyLost!: () => void;
    const coord = createSqliteCutoverCoordinator({
      context: {
        storageUri: undefined,
        globalStorageUri: { fsPath: globalStorage } as never,
        subscriptions: []
      },
      workspaceRoot,
      store,
      auditWriter,
      envelopes: { readEnvelope: () => null } as unknown as RecoveryEnvelopePort,
      pinnedRunIds: () => new Set(),
      logger,
      isWorkspaceTrusted: () => true,
      hasPrimacy: async () => true,
      subscribePrimacyLost: (listener) => {
        triggerPrimacyLost = listener;
        return { dispose: () => undefined };
      },
      disposables: []
    });

    const services = await coord.activatePrimary();
    expect(services).not.toBeNull();
    const closePromise = coord.closeForPurge();
    // Simulate lock.onFenceLost firing while closeForPurge is suspended on its initial await.
    triggerPrimacyLost();
    await closePromise;

    expect(services!.sqliteStore.writerConnection.isClosed()).toBe(true);
    expect(coord.getSqliteStore()).toBeNull();
    expect(operationalMemento.isSqliteAttached()).toBe(false);
  });

  it('FR-R9-04 — deferred WAL truncation retry enforces Workspace Trust and live primacy and retries with backoff once busy reader closes', async () => {
    const tmp = await makeTempDir('schegent-wal-retry-primacy-');
    const globalStorage = path.join(tmp, 'globalStorage', 'schegent.schegent');
    const scopeId = '9988776655443322';
    const dbDir = path.join(globalStorage, 'sqlite', scopeId);
    await fsp.mkdir(dbDir, { recursive: true, mode: 0o700 });
    const dbPath = path.join(dbDir, 'schegent-state.db');

    const sqliteStore = new SqliteApplicationStore({ databasePath: dbPath, journalMode: 'wal' });
    const now = Date.now();
    const oldMs = now - 60 * 86_400_000;
    const secretPayload = 'SECRET_WAL_RETRY_TOKEN_'.repeat(600);
    const recordJson = JSON.stringify({
      schemaVersion: 1,
      record: {
        handoffId: 'h-retry',
        connectionId: 'conn-h-retry',
        sourcePhaseId: 'plan',
        targetPhaseId: 'implement',
        currentRevision: 1,
        status: 'delivered',
        revisions: [{ revision: 1, manifestDigest: 'sha256-h-retry', serializedManifest: secretPayload, acceptedAtMs: oldMs }],
        approvals: [],
        dispatches: []
      },
      representations: {
        '1': { renderedContext: secretPayload, blocks: [{ kind: 'text', text: secretPayload }] }
      },
      observations: {},
      laneId: null
    });
    sqliteStore.writerConnection.run(
      `INSERT INTO phase_handoff_records (
        handoff_id, run_id, source_attempt_id, target_phase_id, revision, status,
        record_json, record_bytes, created_at_ms, updated_at_ms
      ) VALUES ('h-retry', 'r-done', 'att-h-retry', 'implement', 1, 'delivered', ?, ?, ?, ?)`,
      recordJson,
      Buffer.byteLength(recordJson, 'utf8'),
      oldMs,
      oldMs
    );

    // Hold an open read transaction so initial sweep leaves walCheckpointPending = true.
    const reader = new NodeSqliteConnection({ databasePath: dbPath, readOnly: true });
    reader.exec('BEGIN');
    reader.scalar('SELECT COUNT(*) FROM phase_handoff_records');

    let trusted = true;
    let primary = true;
    const hasPrimacySpy = vi.fn(async () => primary);
    const { logger, entries } = createSpyLogger();
    const realSetTimeout = globalThis.setTimeout;
    const flushRealIo = (): Promise<void> => new Promise((resolve) => { realSetTimeout(resolve, 25); });

    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'setImmediate', 'clearImmediate']
    });
    let handle: ReturnType<typeof wireGlobalStorageRetentionSweeps> | null = null;
    try {
      handle = wireGlobalStorageRetentionSweeps({
        sqliteStore,
        storageRoot: globalStorage,
        scopeId,
        isWorkspaceTrusted: () => trusted,
        hasPrimacy: hasPrimacySpy,
        getProtectedRunIds: () => new Set(),
        isClosed: () => false,
        logger
      });

      // Run initial setImmediate sweep while reader holds WAL open, and wait for real backup-dir fs I/O to settle.
      await vi.advanceTimersByTimeAsync(1);
      await flushRealIo();
      expect(entries).toEqual([]);
      const tombstonedRow = sqliteStore.writerConnection.get<{ record_json: string }>(
        `SELECT record_json FROM phase_handoff_records WHERE handoff_id = 'h-retry'`
      );
      expect(tombstonedRow?.record_json).toContain('contentTombstone');
      const walPath = `${dbPath}-wal`;
      expect((await fsp.stat(walPath)).size).toBeGreaterThan(0);

      // Retry #1 (5s): reader still open -> checks primacy and reschedules with exponential backoff (10s).
      const callsBeforeRetry1 = hasPrimacySpy.mock.calls.length;
      await vi.advanceTimersByTimeAsync(5_000);
      await flushRealIo();
      expect(hasPrimacySpy.mock.calls.length).toBeGreaterThan(callsBeforeRetry1);
      expect((await fsp.stat(walPath)).size).toBeGreaterThan(0);

      // Release reader, but revoke primacy before retry #2 (10s): retry MUST NOT truncate WAL without primacy!
      reader.exec('COMMIT');
      reader.close();
      primary = false;
      const callsBeforeRetry2 = hasPrimacySpy.mock.calls.length;
      await vi.advanceTimersByTimeAsync(10_000);
      await flushRealIo();
      expect(hasPrimacySpy.mock.calls.length).toBeGreaterThan(callsBeforeRetry2);
      expect((await fsp.stat(walPath)).size).toBeGreaterThan(0);

      // Untrusted workspace on retry tick MUST NOT wedge activeWalRetryPromise and MUST refuse WAL truncation.
      primary = true;
      trusted = false;
      await vi.advanceTimersByTimeAsync(3_600_000);
      await flushRealIo();
      expect((await fsp.stat(walPath)).size).toBeGreaterThan(0);

      // Regain trust + primacy and trigger next hourly sweep: deferred pending WAL now truncates to 0 bytes!
      trusted = true;
      await vi.advanceTimersByTimeAsync(3_600_000);
      await flushRealIo();
      expect((await fsp.stat(walPath)).size).toBe(0);

      // Verify untrusted deferred retry tick specifically does not deadlock a subsequent retry once trust returns:
      // Insert another expired row, hold reader, let sweep schedule retry #1 while untrusted, then release & trust.
      const reader2 = new NodeSqliteConnection({ databasePath: dbPath, readOnly: true });
      try {
        sqliteStore.writerConnection.run(
          `INSERT INTO phase_handoff_records (
            handoff_id, run_id, source_attempt_id, target_phase_id, revision, status,
            record_json, record_bytes, created_at_ms, updated_at_ms
          ) VALUES ('h-retry-2', 'r-done-2', 'att-h-retry-2', 'implement', 1, 'delivered', ?, ?, ?, ?)`,
          recordJson,
          Buffer.byteLength(recordJson, 'utf8'),
          oldMs,
          oldMs
        );
        reader2.exec('BEGIN');
        reader2.scalar('SELECT COUNT(*) FROM phase_handoff_records');
        await vi.advanceTimersToNextTimerAsync();
        await flushRealIo();
        expect((await fsp.stat(walPath)).size).toBeGreaterThan(0);

        // Retry tick fires while untrusted (synchronous early return in runWalTruncateRetry).
        trusted = false;
        await vi.advanceTimersByTimeAsync(5_000);
        await flushRealIo();
        expect((await fsp.stat(walPath)).size).toBeGreaterThan(0);

        // Re-arm via next exact hourly sweep while reader is still open, then close reader
        // and advance 5_000 ms: deferred retry #1 MUST run (not wedged!) and truncate WAL!
        trusted = true;
        await vi.advanceTimersToNextTimerAsync();
        await flushRealIo();
        reader2.exec('COMMIT');
        reader2.close();
        await vi.advanceTimersByTimeAsync(5_000);
        await flushRealIo();
        expect((await fsp.stat(walPath)).size).toBe(0);
      } finally {
        if (!reader2.isClosed()) {
          try { reader2.exec('ROLLBACK'); } catch { /* ignore */ }
          reader2.close();
        }
      }
    } finally {
      if (handle !== null) await handle.disposeAsync();
      if (!reader.isClosed()) {
        try { reader.exec('ROLLBACK'); } catch { /* ignore */ }
        reader.close();
      }
      sqliteStore.close();
      vi.useRealTimers();
    }
  });

  it('FR-R9-04 — pre-deletion refusal at close-handles keeps coordinator registered and recovers SQLite primary via resumeAfterAbortedPurge', async () => {
    const tmp = await makeTempDir('schegent-purge-resume-refusal-');
    const workspaceRoot = path.join(tmp, 'workspace');
    const globalStorage = path.join(tmp, 'globalStorage', 'schegent.schegent');
    await fsp.mkdir(path.join(workspaceRoot, '.schegent'), { recursive: true, mode: 0o700 });

    const { logger } = createSpyLogger();
    const { notifier } = createSpyNotifier();
    const auditWriter = {
      append: vi.fn(async () => ({ id: 'a-1', timestamp: '2026-12-07T00:00:00Z' })),
      write: async () => undefined,
      subscribe: () => ({ dispose: () => undefined })
    } as unknown as AuditLogWriter;

    const rawMemento = createMemoryMemento();
    const operationalMemento = createSwitchableOperationalMemento(rawMemento, logger);
    const store = new WorkspaceStateStore(operationalMemento, logger);
    registerOperationalMementoForStore(store, operationalMemento);
    await store.initialize();

    const primary = true;
    let primacyChecks = 0;
    const coord = createSqliteCutoverCoordinator({
      context: {
        storageUri: undefined,
        globalStorageUri: { fsPath: globalStorage } as never,
        subscriptions: []
      },
      workspaceRoot,
      store,
      auditWriter,
      envelopes: { readEnvelope: () => null } as unknown as RecoveryEnvelopePort,
      pinnedRunIds: () => new Set(),
      logger,
      isWorkspaceTrusted: () => true,
      hasPrimacy: async () => primary,
      disposables: []
    });
    const services = await coord.activatePrimary();
    expect(services).not.toBeNull();

    const disposables = registerSqliteBackupCommands(
      { isWorkspaceTrusted: () => true, isOwner: async () => true, notifier, logger } as never,
      {
        workspaceRoot,
        globalStorageRoot: globalStorage,
        store,
        controller: { liveRunCount: 0 } as unknown as SchegentWorkflowController,
        lock: {
          hasPrimacy: async () => {
            primacyChecks += 1;
            // Checks: 1=pre-modal, 2=pre-discovery, 3=post-discovery, 4=post-ro-fallback, 5=post-intent, 6=post-closeHandlesForPurge -> transiently lose primacy right after closeHandlesForPurge!
            if (primacyChecks === 6) return false;
            return primary;
          }
        },
        auditWriter,
        notifier,
        projector: { kick: () => undefined },
        refreshCatalog: async () => undefined,
        logger
      }
    );

    warningMock.mockResolvedValue('Purge Workspace Store Data');
    const res = await registeredCommands.get('schegent.purgeWorkspaceStoreData')!();
    expect(res).toEqual({ ok: false, reason: 'not-primary', failedStep: 'close-handles' });

    // Coordinator MUST remain registered and re-activated cleanly (window NOT bricked, DB untouched).
    expect(getSqliteCutoverCoordinator(store)).toBe(coord);
    expect(coord.getSqliteStore()).not.toBeNull();
    expect(operationalMemento.isSqliteAttached()).toBe(true);
    expect(rawMemento.get(SQLITE_PURGE_INTENT_KEY)).toBeUndefined();

    for (const d of disposables) d.dispose();
    coord.close();
  });

  it('FR-R9-04 — resumeAfterAbortedPurge resets passive latches and re-attaches read-only catalogFs snapshot when primacy remains lost', async () => {
    const tmp = await makeTempDir('schegent-purge-resume-passive-');
    const workspaceRoot = path.join(tmp, 'workspace');
    const globalStorage = path.join(tmp, 'globalStorage', 'schegent.schegent');
    await fsp.mkdir(path.join(workspaceRoot, '.schegent'), { recursive: true, mode: 0o700 });
    const scopeId = deriveWorkspaceScopeId(workspaceRoot);

    const legacyReadSpy = vi.fn(async () => ({ outcome: 'read' as const, contents: '{"id":"p1","from":"legacy"}' }));
    const dummyLegacyFs = {
      readFile: legacyReadSpy,
      listDirectory: async () => [],
      writeFileAtomic: async () => ({ outcome: 'ok' }),
      writeFileIfAbsent: async () => ({ outcome: 'written' }),
      removeFile: async () => ({ outcome: 'absent' }),
      checkWritability: async () => 'writable'
    } as unknown as Parameters<typeof createSwitchableCatalogFsAdapter>[0];

    // Pre-seed a post-cutover SQLite database with a catalog file so startup sets canonicalCatalogAttached = true.
    const dbDir = path.join(globalStorage, 'sqlite', scopeId);
    await fsp.mkdir(dbDir, { recursive: true, mode: 0o700 });
    const seedStore = new SqliteApplicationStore({ databasePath: path.join(dbDir, 'schegent-state.db') });
    const seedCatalog = createSwitchableCatalogFsAdapter(dummyLegacyFs);
    await seedCatalog.attachSqlite(seedStore, scopeId);
    await seedCatalog.writeFileAtomic(['phases', 'p1.json'], '{"id":"p1","from":"sqlite"}');
    seedCatalog.detachSqlite(seedStore);
    seedStore.close();

    const { logger } = createSpyLogger();
    const { notifier } = createSpyNotifier();
    const auditWriter = {
      append: vi.fn(async () => ({ id: 'a-1', timestamp: '2026-12-07T00:00:00Z' })),
      write: async () => undefined,
      subscribe: () => ({ dispose: () => undefined })
    } as unknown as AuditLogWriter;

    const rawMemento = createMemoryMemento();
    const operationalMemento = createSwitchableOperationalMemento(rawMemento, logger);
    const store = new WorkspaceStateStore(operationalMemento, logger);
    registerOperationalMementoForStore(store, operationalMemento);

    const catalogFs = createSwitchableCatalogFsAdapter(dummyLegacyFs);
    registerCatalogFsForStore(store, catalogFs);
    await store.initialize();

    let primary = true;
    let lockChecks = 0;
    const coord = createSqliteCutoverCoordinator({
      context: {
        storageUri: undefined,
        globalStorageUri: { fsPath: globalStorage } as never,
        subscriptions: []
      },
      workspaceRoot,
      store,
      auditWriter,
      envelopes: { readEnvelope: () => null } as unknown as RecoveryEnvelopePort,
      pinnedRunIds: () => new Set(),
      logger,
      isWorkspaceTrusted: () => true,
      hasPrimacy: async () => primary,
      disposables: []
    });
    const services = await coord.activatePrimary();
    expect(services).not.toBeNull();

    const disposables = registerSqliteBackupCommands(
      { isWorkspaceTrusted: () => true, isOwner: async () => true, notifier, logger } as never,
      {
        workspaceRoot,
        globalStorageRoot: globalStorage,
        store,
        controller: { liveRunCount: 0 } as unknown as SchegentWorkflowController,
        lock: {
          hasPrimacy: async () => {
            lockChecks += 1;
            // Lose primacy permanently right after closeHandlesForPurge (6th lock check).
            if (lockChecks >= 6) {
              primary = false;
              return false;
            }
            return true;
          }
        },
        auditWriter,
        notifier,
        projector: { kick: () => undefined },
        refreshCatalog: async () => undefined,
        logger
      }
    );

    warningMock.mockResolvedValue('Purge Workspace Store Data');
    const res = await registeredCommands.get('schegent.purgeWorkspaceStoreData')!();
    expect(res).toEqual({ ok: false, reason: 'not-primary', failedStep: 'close-handles' });

    // Primacy stayed false -> coordinator must re-attach read-only SQLite snapshots (NOT fall back to legacyFs!).
    expect(getSqliteCutoverCoordinator(store)).toBe(coord);
    expect(coord.getSqliteStore()).toBeNull();
    expect(operationalMemento.isReadOnlySnapshotAttached()).toBe(true);
    legacyReadSpy.mockClear();
    const readRes = await catalogFs.readFile(['phases', 'p1.json']);
    expect(readRes).toMatchObject({ outcome: 'read', contents: '{"id":"p1","from":"sqlite"}' });
    expect(legacyReadSpy).not.toHaveBeenCalled();

    for (const d of disposables) d.dispose();
    coord.close();
  });

  it('FR-R9-04 — catalogFs is fenced from legacyFs reads/writes on interrupted-purge restart and superseded coord1.closeForPurge does not detach successor coord2', async () => {
    const tmp = await makeTempDir('schegent-purge-catfence-');
    const workspaceA = path.join(tmp, 'ws-a');
    const workspaceB = path.join(tmp, 'ws-b');
    const globalStorage = path.join(tmp, 'globalStorage', 'schegent.schegent');
    await fsp.mkdir(path.join(workspaceA, '.schegent'), { recursive: true, mode: 0o700 });
    await fsp.mkdir(path.join(workspaceB, '.schegent'), { recursive: true, mode: 0o700 });
    const scopeA = deriveWorkspaceScopeId(workspaceA);

    const { logger } = createSpyLogger();
    const legacyReadSpy = vi.fn(async () => ({ outcome: 'read' as const, contents: '{"from":"legacy"}' }));
    const legacyWriteSpy = vi.fn(async () => ({ outcome: 'ok' as const }));
    const legacyListSpy = vi.fn(async () => ['p1.json']);
    const dummyLegacyFs = {
      readFile: legacyReadSpy,
      listDirectory: legacyListSpy,
      writeFileAtomic: legacyWriteSpy,
      writeFileIfAbsent: legacyWriteSpy,
      removeFile: vi.fn(async () => ({ outcome: 'removed' as const })),
      checkWritability: async () => 'writable'
    } as unknown as Parameters<typeof createSwitchableCatalogFsAdapter>[0];

    // Part 1: Interrupted-purge restart fences catalogFs immediately at registration (before CatalogSession.open()).
    const rawRestart = createMemoryMemento();
    await rawRestart.update(SQLITE_PURGE_INTENT_KEY, {
      schemaVersion: 1,
      scopeId: scopeA,
      startedAtMs: 1_700_000_000_000,
      ownedRunIds: [],
      ownedLegacySpoolRelPaths: []
    });
    const restartMemento = createSwitchableOperationalMemento(rawRestart, logger, { requireDurableBatch: true });
    const restartStore = new WorkspaceStateStore(restartMemento, logger);
    registerOperationalMementoForStore(restartStore, restartMemento);
    await initializeOperationalStoreForActivation({
      globalStorageRoot: globalStorage,
      scopeId: scopeA,
      operationalMemento: restartMemento,
      store: restartStore,
      logger
    });
    const fencedCatalogFs = createSwitchableCatalogFsAdapter(dummyLegacyFs);
    registerCatalogFsForStore(restartStore, fencedCatalogFs);

    expect(await fencedCatalogFs.readFile(['phases', 'p1.json'])).toEqual({ outcome: 'absent' });
    expect(await fencedCatalogFs.listDirectory(['phases'])).toEqual([]);
    expect(await fencedCatalogFs.writeFileAtomic(['phases', 'p1.json'], '{}')).toEqual({ outcome: 'failed', errno: 'EROFS' });
    expect(await fencedCatalogFs.checkWritability()).toBe('not-writable');
    expect(legacyReadSpy).not.toHaveBeenCalled();
    expect(legacyListSpy).not.toHaveBeenCalled();
    expect(legacyWriteSpy).not.toHaveBeenCalled();

    // Part 2: Superseded coord1.closeForPurge() racing with Stage-2 teardown + coord2 MUST NOT detach coord2's SQLite store.
    const auditWriter = {
      append: async () => undefined,
      write: async () => undefined,
      subscribe: () => ({ dispose: () => undefined })
    } as unknown as AuditLogWriter;
    const rawShared = createMemoryMemento();
    const sharedMemento = createSwitchableOperationalMemento(rawShared, logger);
    const sharedStore = new WorkspaceStateStore(sharedMemento, logger);
    registerOperationalMementoForStore(sharedStore, sharedMemento);
    await sharedStore.initialize();

    let releaseCoord1Primacy!: (v: boolean) => void;
    const coord1PrimacyGate = new Promise<boolean>((resolve) => { releaseCoord1Primacy = resolve; });
    const coord1 = createSqliteCutoverCoordinator({
      context: { storageUri: undefined, globalStorageUri: { fsPath: globalStorage } as never, subscriptions: [] },
      workspaceRoot: workspaceA,
      store: sharedStore,
      auditWriter,
      envelopes: { readEnvelope: () => null } as unknown as RecoveryEnvelopePort,
      pinnedRunIds: () => new Set(),
      logger,
      isWorkspaceTrusted: () => true,
      hasPrimacy: () => coord1PrimacyGate,
      disposables: []
    });
    // Start coord1.activatePrimary() (suspended on coord1PrimacyGate) then call coord1.closeForPurge() (awaits activatingPromise).
    const act1 = coord1.activatePrimary();
    const purgeClose1 = coord1.closeForPurge();

    // Stage 2 tears down coord1 and registers coord2 for workspaceB while purgeClose1 is suspended!
    coord1.close();
    resetCutoverStage2(sharedStore);
    sharedMemento.setActiveScope(deriveWorkspaceScopeId(workspaceB));
    const coord2 = createSqliteCutoverCoordinator({
      context: { storageUri: undefined, globalStorageUri: { fsPath: globalStorage } as never, subscriptions: [] },
      workspaceRoot: workspaceB,
      store: sharedStore,
      auditWriter,
      envelopes: { readEnvelope: () => null } as unknown as RecoveryEnvelopePort,
      pinnedRunIds: () => new Set(),
      logger,
      isWorkspaceTrusted: () => true,
      hasPrimacy: async () => true,
      disposables: []
    });
    const services2 = await coord2.activatePrimary();
    expect(services2).not.toBeNull();
    expect(sharedMemento.isSqliteAttached()).toBe(true);

    // Now unblock coord1's activatingPromise so coord1's closeForPurge resumes and finishes.
    releaseCoord1Primacy(false);
    await Promise.all([act1, purgeClose1]);

    // coord2's live SQLite attachment MUST remain completely intact!
    expect(getSqliteCutoverCoordinator(sharedStore)).toBe(coord2);
    expect(sharedMemento.isSqliteAttached()).toBe(true);
    expect(services2!.sqliteStore.writerConnection.isClosed()).toBe(false);
    coord2.close();
  });

  it('FR-R9-04 — blocks purge before modal when a legacy pipeline-node ConnectedWorkflowRun has a pending child task on a paused queue', async () => {
    const tmp = await makeTempDir('schegent-purge-legacy-node-guard-');
    const workspaceRoot = path.join(tmp, 'workspace');
    const globalStorage = path.join(tmp, 'globalStorage', 'schegent.schegent');
    await fsp.mkdir(path.join(workspaceRoot, '.schegent'), { recursive: true, mode: 0o700 });

    const { logger } = createSpyLogger();
    const { notifier } = createSpyNotifier();
    const fakeStore = {
      getRunMap: () => ({}),
      getQueueStates: () => ({
        default: {
          inFlightId: null,
          requests: [{ id: 'feat-pending-legacy', status: 'pending' }]
        }
      }),
      hasUnreadableConnectedRuns: () => false,
      getConnectedRuns: () => ({
        'conn-legacy-live': {
          connectedRunId: 'conn-legacy-live',
          workflowId: 'wf-legacy',
          startedAt: 1000,
          graph: { nodes: [] },
          pipelines: {},
          decisions: [],
          nodes: { n1: { attempts: [{ queueItemId: 'feat-pending-legacy', attemptNumber: 1 }] } }
        }
      })
    } as unknown as WorkspaceStateStore;

    const disposables = registerSqliteBackupCommands(
      { isWorkspaceTrusted: () => true, isOwner: async () => true, notifier, logger } as never,
      {
        workspaceRoot,
        globalStorageRoot: globalStorage,
        store: fakeStore,
        controller: { liveRunCount: 0 } as unknown as SchegentWorkflowController,
        lock: { hasPrimacy: async () => true },
        auditWriter: { append: vi.fn(), write: vi.fn(), subscribe: () => ({ dispose: () => undefined }) } as unknown as AuditLogWriter,
        notifier,
        projector: { kick: () => undefined },
        refreshCatalog: async () => undefined,
        logger
      }
    );

    const res = await registeredCommands.get('schegent.purgeWorkspaceStoreData')!();
    expect(res).toEqual({ ok: false, reason: 'active-or-paused-run' });
    expect(warningMock).not.toHaveBeenCalled();
    for (const d of disposables) d.dispose();
  });

  it('FR-R9-04 — superseded active coord1 finishing closeSqliteCutoverCoordinatorForPurge after coord2 attaches does not fence coord2 catalogFs', async () => {
    const tmp = await makeTempDir('schegent-purge-active-supersede-');
    const globalStorage = path.join(tmp, 'globalStorage', 'schegent.schegent');
    const scopeA = 'aaaa9999aaaa9999';
    const scopeB = 'bbbb8888bbbb8888';
    const dbDirA = path.join(globalStorage, 'sqlite', scopeA);
    const dbDirB = path.join(globalStorage, 'sqlite', scopeB);
    await fsp.mkdir(dbDirA, { recursive: true, mode: 0o700 });
    await fsp.mkdir(dbDirB, { recursive: true, mode: 0o700 });

    const store1 = new SqliteApplicationStore({ databasePath: path.join(dbDirA, 'schegent-state.db') });
    const store2 = new SqliteApplicationStore({ databasePath: path.join(dbDirB, 'schegent-state.db') });
    const dummyLegacyFs = {
      readFile: async () => ({ outcome: 'absent' as const }),
      listDirectory: async () => [],
      writeFileAtomic: async () => ({ outcome: 'ok' as const }),
      writeFileIfAbsent: async () => ({ outcome: 'written' as const }),
      removeFile: async () => ({ outcome: 'absent' as const }),
      checkWritability: async () => 'writable' as const
    } as unknown as Parameters<typeof createSwitchableCatalogFsAdapter>[0];
    const catalogFs = createSwitchableCatalogFsAdapter(dummyLegacyFs);
    await catalogFs.attachSqlite(store1, scopeA);

    let owns = true;
    let enteredDispose!: () => void;
    let releaseDispose!: () => void;
    const disposeEntered = new Promise<void>((resolve) => { enteredDispose = resolve; });
    const disposeGate = new Promise<void>((resolve) => { releaseDispose = resolve; });
    const unregisterWfSpy = vi.fn();

    let taken = false;
    const closePromise = closeSqliteCutoverCoordinatorForPurge({
      ownsRegistration: () => owns,
      activatingPromise: null,
      passiveProbePromise: null,
      getPendingDisposalPromise: () => null,
      takeActiveServices: () => {
        if (taken) return null;
        taken = true;
        return {
          sqliteStore: store1,
          disposeRetentionSweepsAsync: async () => {
            enteredDispose();
            await disposeGate;
          }
        };
      },
      catalogFs,
      unregisterWorkflowComposition: unregisterWfSpy
    });

    // Wait until coord1 is suspended inside disposeSqliteRuntimeResourcesAsync, then supersede with coord2.
    await disposeEntered;
    owns = false;
    await catalogFs.attachSqlite(store2, scopeB);
    await catalogFs.writeFileAtomic(['phases', 'p2.json'], '{"id":"p2","from":"coord2"}');

    releaseDispose();
    await closePromise;

    // coord2's catalogFs MUST remain attached and writable (NOT purge-fenced by stale coord1).
    expect(catalogFs.isSqliteAttached()).toBe(true);
    expect(await catalogFs.readFile(['phases', 'p2.json'])).toEqual({
      outcome: 'read',
      contents: '{"id":"p2","from":"coord2"}'
    });
    expect(await catalogFs.checkWritability()).toBe('writable');
    expect(unregisterWfSpy).not.toHaveBeenCalled();

    catalogFs.detachSqlite(store2);
    store2.close();
  });

  it('FR-R9-04 — onDidChangeConfiguration(schegent.storage) triggers wireGlobalStorageRetentionSweeps and prunes excess unpinned backups', async () => {
    const tmp = await makeTempDir('schegent-storage-cfg-sweep-');
    const workspaceRoot = path.join(tmp, 'workspace');
    const globalStorage = path.join(tmp, 'globalStorage', 'schegent.schegent');
    await fsp.mkdir(path.join(workspaceRoot, '.schegent'), { recursive: true, mode: 0o700 });
    const scopeId = deriveWorkspaceScopeId(workspaceRoot);
    const dbDir = path.join(globalStorage, 'sqlite', scopeId);
    await fsp.mkdir(dbDir, { recursive: true, mode: 0o700 });
    const dbPath = path.join(dbDir, 'schegent-state.db');

    let now = 1_765_000_000_000;
    const sqliteStore = new SqliteApplicationStore({ databasePath: dbPath, nowMs: () => now });
    const relSegs = ['sqlite', scopeId, 'backups'] as const;
    try {
      now = 1_765_000_000_000;
      const b1 = await sqliteStore.backupRestore.createOnlineBackup({
        backupId: 'bkp-cfg-1',
        scopeId,
        trustedRootDir: globalStorage,
        relativeBackupDirSegments: relSegs
      });
      now = 1_765_000_100_000;
      const b2 = await sqliteStore.backupRestore.createOnlineBackup({
        backupId: 'bkp-cfg-2',
        scopeId,
        trustedRootDir: globalStorage,
        relativeBackupDirSegments: relSegs
      });

      configInspectOverrides.set('storage.backupRetentionMaxCount', 10);
      configInspectOverrides.set('storage.backupRetentionMaxAgeDays', 3650);
      configInspectOverrides.set('storage.backupRetentionMaxBytes', 1024 * 1024 * 1024);

      const { logger } = createSpyLogger();
      const sub = wireGlobalStorageRetentionSweeps({
        sqliteStore,
        storageRoot: globalStorage,
        scopeId,
        workspaceRoot,
        isWorkspaceTrusted: () => true,
        hasPrimacy: async () => true,
        getProtectedRunIds: () => new Set(),
        isClosed: () => false,
        logger
      });
      // Allow the initial activation sweep (maxCount=10) to run and confirm both backups stay intact.
      await vi.waitFor(async () => {
        await expect(fsp.lstat(b1.backupDatabasePath)).resolves.toBeDefined();
        await expect(fsp.lstat(b2.backupDatabasePath)).resolves.toBeDefined();
      });

      // Lower maxCount to 1 and fire VS Code onDidChangeConfiguration('schegent.storage').
      configInspectOverrides.set('storage.backupRetentionMaxCount', 1);
      for (const listener of configListeners) {
        listener({ affectsConfiguration: (section) => section === 'schegent.storage' });
      }
      await vi.waitFor(async () => {
        await expect(fsp.lstat(b1.backupDatabasePath)).rejects.toMatchObject({ code: 'ENOENT' });
      });
      await expect(fsp.lstat(b2.backupDatabasePath)).resolves.toBeDefined();
      await sub.disposeAsync();
    } finally {
      configInspectOverrides.delete('storage.backupRetentionMaxCount');
      configInspectOverrides.delete('storage.backupRetentionMaxAgeDays');
      configInspectOverrides.delete('storage.backupRetentionMaxBytes');
      sqliteStore.close();
    }
  });

  it('FR-R9-04 — refuses schegent.purgeWorkspaceStoreData when workspace is untrusted without touching SQLite files', async () => {
    const tmp = await makeTempDir('schegent-purge-untrusted-');
    const workspaceRoot = path.join(tmp, 'workspace');
    const globalStorage = path.join(tmp, 'globalStorage', 'schegent.schegent');
    await fsp.mkdir(path.join(workspaceRoot, '.schegent'), { recursive: true, mode: 0o700 });
    const scopeId = deriveWorkspaceScopeId(workspaceRoot);
    const dbDir = path.join(globalStorage, 'sqlite', scopeId);
    await fsp.mkdir(dbDir, { recursive: true, mode: 0o700 });
    const dbPath = path.join(dbDir, 'schegent-state.db');
    const sqliteStore = new SqliteApplicationStore({ databasePath: dbPath });
    sqliteStore.close();

    const { logger } = createSpyLogger();
    const rawMemento = createMemoryMemento();
    const operationalMemento = createSwitchableOperationalMemento(rawMemento, logger);
    const store = new WorkspaceStateStore(operationalMemento, logger);
    registerOperationalMementoForStore(store, operationalMemento);

    const warns: string[] = [];
    const notifier: Notifier = {
      info: () => undefined,
      warn: (m: string) => { warns.push(m); },
      error: () => undefined
    } as unknown as Notifier;

    warningMock.mockClear();
    const disposables = registerSqliteBackupCommands(
      { isWorkspaceTrusted: () => false, isOwner: async () => true, notifier, logger } as never,
      {
        workspaceRoot,
        globalStorageRoot: globalStorage,
        store,
        controller: { liveRunCount: 0 } as unknown as SchegentWorkflowController,
        lock: { hasPrimacy: async () => true },
        auditWriter: { append: async () => undefined } as unknown as AuditLogWriter,
        notifier,
        projector: { kick: () => undefined },
        logger
      }
    );

    try {
      await registeredCommands.get('schegent.purgeWorkspaceStoreData')!();
      expect(warningMock).not.toHaveBeenCalled();
      expect(warns.some((m) => /trust/i.test(m))).toBe(true);
      await expect(fsp.lstat(dbPath)).resolves.toBeDefined();
    } finally {
      for (const d of disposables) d.dispose();
    }
  });
});
