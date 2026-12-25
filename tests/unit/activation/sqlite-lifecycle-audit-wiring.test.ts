/**
 * Round 10 M123 — Production wiring test for `createLifecycleAuditSink` in
 * `createSqliteCutoverCoordinator`:
 *  - Every accepted artifact-lifecycle mutation appends a metadata-only
 *    `artifact-lifecycle-mutation` event with counts to `AuditLogWriter` (valid chain).
 *  - If `AuditLogWriter.append` rejects, the host audit-health latch trips so every
 *    subsequent lifecycle mutation refuses with `audit-unhealthy`.
 */

import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AuditLogWriter } from '../../../src/audit/audit-log-writer';
import { verifyAuditChainAt } from '../../../src/audit/audit-chain';
import { SanitizedLogger } from '../../../src/lib/logger';
import {
  createSqliteCutoverCoordinator,
  disposeCutoverStore,
  registerOperationalMementoForStore,
  registerWorkspaceLockForStore
} from '../../../src/activation/sqlite-cutover-wiring';
import type { RecoveryEnvelopePort } from '../../../src/services/recovery-handoff';
import { createSwitchableOperationalMemento } from '../../../src/state/sqlite-operational-backing';
import { WorkspaceLockManager } from '../../../src/state/lock';
import { WorkspaceStateStore, type Memento } from '../../../src/state/workspace-state';

function makeMemoryMemento(): Memento {
  const map = new Map<string, unknown>();
  return {
    get<T>(key: string): T | undefined {
      return map.get(key) as T | undefined;
    },
    async update(key: string, value: unknown): Promise<void> {
      if (value === undefined) map.delete(key);
      else map.set(key, value);
    }
  };
}

describe('Round 10 M123 — lifecycle audit sink production wiring', () => {
  const dirs: string[] = [];
  const stores: WorkspaceStateStore[] = [];

  afterEach(async () => {
    for (const store of stores.splice(0)) {
      disposeCutoverStore(store);
    }
    for (const dir of dirs.splice(0)) {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  it('appends one chained artifact-lifecycle-mutation event with counts and refuses later mutations after append failure', async () => {
    const tmpBase = await fsp.mkdtemp(path.join(os.tmpdir(), 'schegent-m123-audit-'));
    dirs.push(tmpBase);
    const workspaceRoot = path.join(tmpBase, 'workspace');
    const globalStorage = path.join(tmpBase, 'global-storage');
    await fsp.mkdir(path.join(workspaceRoot, '.schegent'), { recursive: true, mode: 0o700 });
    await fsp.mkdir(globalStorage, { recursive: true, mode: 0o700 });

    const logger = new SanitizedLogger();
    const auditWriter = new AuditLogWriter({ workspaceRoot }, logger);
    const opMemento = createSwitchableOperationalMemento(makeMemoryMemento(), logger);
    const store = new WorkspaceStateStore(opMemento);
    stores.push(store);
    const lock = new WorkspaceLockManager(store, 'win-m123');
    registerOperationalMementoForStore(store, opMemento, { strictOrder: true });
    registerWorkspaceLockForStore(store, lock, [], { strictOrder: true, allowMissingCatalogFs: true });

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
    const lifecycle = services!.artifactLifecycle;

    const policy1 = {
      schemaVersion: 1 as const,
      terminalDetailMaxAgeMs: 90 * 24 * 60 * 60 * 1000,
      archivalHotListBound: 100,
      archivalMaxAgeMs: 90 * 24 * 60 * 60 * 1000
    };
    const preview1 = lifecycle.previewRetentionPolicy(policy1);
    expect(preview1.ok).toBe(true);
    if (!preview1.ok) return;

    const adopted1 = lifecycle.adoptRetentionPolicy({
      policy: policy1,
      previewId: preview1.value.previewId,
      confirmation: 'confirmed',
      authority: { trusted: true, primary: true, auditHealthy: true }
    });
    expect(adopted1).toEqual({ ok: true, value: { policyRevision: 1 } });

    // Wait for the async audit append to settle on disk and verify the hash chain.
    const auditLogPath = path.join(workspaceRoot, '.schegent', 'audit.log');
    await vi.waitFor(
      async () => {
        const raw = await fsp.readFile(auditLogPath, 'utf8');
        expect(raw.trim().split('\n').length).toBeGreaterThanOrEqual(1);
      },
      { timeout: 3_000 }
    );
    const lines = (await fsp.readFile(auditLogPath, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { eventType?: string; payload?: Record<string, unknown> });
    const lifecycleEntries = lines.filter((e) => e.eventType === 'artifact-lifecycle-mutation');
    expect(lifecycleEntries).toHaveLength(1);
    expect(lifecycleEntries[0]?.payload).toMatchObject({
      operationKind: 'policy-adoption',
      result: 'completed',
      counts: { policyRevision: 1, affectedCount: 0 }
    });
    const chainCheck = verifyAuditChainAt(path.join(workspaceRoot, '.schegent'));
    expect(chainCheck?.verdict.ok).toBe(true);

    // Inject an audit append failure on the second mutation -> onAppendFailed trips the latch.
    const appendSpy = vi.spyOn(auditWriter, 'append').mockRejectedValueOnce(new Error('EACCES: audit log read-only'));
    const policy2 = { ...policy1, terminalDetailMaxAgeMs: 60 * 24 * 60 * 60 * 1000 };
    const preview2 = lifecycle.previewRetentionPolicy(policy2);
    expect(preview2.ok).toBe(true);
    if (!preview2.ok) return;

    const adopted2 = lifecycle.adoptRetentionPolicy({
      policy: policy2,
      previewId: preview2.value.previewId,
      confirmation: 'confirmed',
      authority: { trusted: true, primary: true, auditHealthy: true }
    });
    expect(adopted2).toEqual({ ok: true, value: { policyRevision: 2 } });
    expect(appendSpy).toHaveBeenCalledTimes(1);
    // Allow the rejected append promise's `.catch()` handler to flip `lifecycleAuditHealthy = false`.
    await Promise.resolve();
    await Promise.resolve();

    // Third mutation MUST refuse fail-closed with `audit-unhealthy` even when caller passes auditHealthy: true.
    const policy3 = { ...policy1, terminalDetailMaxAgeMs: 30 * 24 * 60 * 60 * 1000 };
    const preview3 = lifecycle.previewRetentionPolicy(policy3);
    expect(preview3.ok).toBe(true);
    if (!preview3.ok) return;

    const refused3 = lifecycle.adoptRetentionPolicy({
      policy: policy3,
      previewId: preview3.value.previewId,
      confirmation: 'confirmed',
      authority: { trusted: true, primary: true, auditHealthy: true }
    });
    expect(refused3).toMatchObject({ ok: false, refusal: { code: 'audit-unhealthy' } });
  });
});
