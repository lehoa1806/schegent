/**
 * Feature 349 (`FR-R10-08` `S01`) — unit tests for non-`runs.revision`-competing
 * relational `steps` / `attempts` persistence units on `AtomicTransactionUnitsService`.
 */

import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { SqliteApplicationStore } from '../../../src/services/sqlite-store';
import { ATTEMPT_LIFECYCLE_SCOPE_KIND } from '../../../src/services/sqlite-store/attempt-lifecycle-units';

function sha(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex');
}

function idem(scopeId: string, key: string, body: unknown) {
  return {
    scopeKind: ATTEMPT_LIFECYCLE_SCOPE_KIND,
    scopeId,
    idempotencyKey: key,
    requestSha256: sha(body)
  };
}

function seedRun(
  store: SqliteApplicationStore,
  params: {
    readonly runId: string;
    readonly workspaceId: string;
    readonly status: 'queued' | 'running' | 'paused' | 'succeeded' | 'failed' | 'cancelled';
    readonly revision?: number;
    readonly createdAtMs: number;
    readonly completedAtMs?: number | null;
  }
): void {
  store.writerConnection.run(
    `INSERT INTO runs (
       run_id, workspace_id, workflow_id, frozen_closure_id, status, revision,
       current_step_id, started_at_ms, completed_at_ms, terminal_reason, created_at_ms, updated_at_ms
     ) VALUES (?, ?, 'wf-test', NULL, ?, ?, NULL, ?, ?, NULL, ?, ?)`,
    params.runId,
    params.workspaceId,
    params.status,
    params.revision ?? 3,
    params.createdAtMs,
    params.completedAtMs ?? null,
    params.createdAtMs,
    params.completedAtMs ?? params.createdAtMs
  );
}

describe('Feature 349 (S01) — AtomicTransactionUnitsService attempt lifecycle units', () => {
  const openStores: SqliteApplicationStore[] = [];

  function openMemoryStore(now: () => number = () => 1_750_000_000_000): SqliteApplicationStore {
    const store = new SqliteApplicationStore({
      databasePath: ':memory:',
      journalMode: 'memory',
      nowMs: now
    });
    openStores.push(store);
    return store;
  }

  afterEach(() => {
    for (const store of openStores.splice(0)) {
      store.close();
    }
  });

  it('persists steps and attempts across Repeat/ForEach steps without mutating runs.revision', () => {
    const store = openMemoryStore();
    const scopeId = 'ws-s01';
    seedRun(store, { runId: 'run-1', workspaceId: scopeId, status: 'running', revision: 7, createdAtMs: 1_000 });

    const s1Body = {
      runId: 'run-1',
      stepId: 'inv-1:node-a:att-0',
      phaseId: 'plan',
      attemptId: 'att-1',
      startedAtMs: 1_100,
      backendKind: 'claude',
      modelId: 'claude-sonnet-4-6',
      profileId: 'claude-acp',
      laneId: 'lane-1'
    };
    const r1 = store.transactions.recordAttemptStart({
      ...s1Body,
      idempotency: idem(scopeId, 'start-1', s1Body)
    });
    expect(r1.status).toBe('committed');
    if (r1.status === 'committed') {
      expect(r1.value).toMatchObject({
        stepIndex: 0,
        attemptNumber: 1,
        skippedMissingRun: false
      });
    }

    // Replaying the same idempotency key returns the stored receipt cleanly.
    const r1Replay = store.transactions.recordAttemptStart({
      ...s1Body,
      idempotency: idem(scopeId, 'start-1', s1Body)
    });
    expect(r1Replay.status).toBe('committed');
    if (r1Replay.status === 'committed') {
      expect(r1Replay.replayed).toBe(true);
    }

    // Second Repeat/ForEach pass allocates monotonic step_index = 1 without UNIQUE(run_id, step_index) collision.
    const s2Body = {
      runId: 'run-1',
      stepId: 'inv-1:node-a:att-1',
      phaseId: 'plan',
      attemptId: 'att-2',
      startedAtMs: 2_100,
      backendKind: 'claude',
      modelId: 'claude-opus-4-6',
      profileId: 'claude-acp',
      laneId: 'lane-1'
    };
    const r2 = store.transactions.recordAttemptStart({
      ...s2Body,
      idempotency: idem(scopeId, 'start-2', s2Body)
    });
    expect(r2.status).toBe('committed');
    if (r2.status === 'committed') {
      expect(r2.value.stepIndex).toBe(1);
    }

    // Enrich attempt #1 with a second CLI invocation.
    const enrichBody = {
      attemptId: 'att-1',
      backendKind: 'claude',
      modelId: 'claude-opus-4-6',
      profileId: 'claude-acp',
      laneId: 'lane-1',
      incrementInvocationCount: true
    };
    const enriched = store.transactions.enrichAttemptInvocation({
      ...enrichBody,
      idempotency: idem(scopeId, 'enrich-1', enrichBody)
    });
    expect(enriched.status).toBe('committed');

    // Settle attempt #1 as succeeded.
    const termBody = {
      runId: 'run-1',
      stepId: 'inv-1:node-a:att-0',
      phaseId: 'plan',
      attemptId: 'att-1',
      status: 'succeeded' as const,
      exitCode: 0,
      startedAtMs: 1_100,
      completedAtMs: 1_900,
      failureCause: null,
      backendKind: 'claude',
      modelId: 'claude-opus-4-6',
      profileId: 'claude-acp',
      laneId: 'lane-1'
    };
    const term = store.transactions.recordAttemptTerminal({
      ...termBody,
      idempotency: idem(scopeId, 'term-1', termBody)
    });
    expect(term.status).toBe('committed');

    // Verify runs.revision remained untouched (no CAS conflict with SqliteOperationalBacking).
    const revRow = store.writerConnection.get<{ revision: number }>(
      `SELECT revision FROM runs WHERE run_id = 'run-1'`
    );
    expect(revRow?.revision).toBe(7);

    const att1 = store.writerConnection.get<{
      status: string;
      exit_code: number | null;
      invocation_count: number;
      model_id: string | null;
    }>(`SELECT status, exit_code, invocation_count, model_id FROM attempts WHERE attempt_id = 'att-1'`);
    expect(att1).toEqual({
      status: 'succeeded',
      exit_code: 0,
      invocation_count: 2,
      model_id: 'claude-opus-4-6'
    });
  });

  it('skips cleanly when parent run is absent instead of throwing a foreign-key violation', () => {
    const store = openMemoryStore();
    const body = {
      runId: 'missing-run',
      stepId: 's-1',
      phaseId: 'plan',
      attemptId: 'a-1',
      startedAtMs: 1_000
    };
    const res = store.transactions.recordAttemptStart({
      ...body,
      idempotency: idem('ws-1', 'missing-start', body)
    });
    expect(res.status).toBe('committed');
    if (res.status === 'committed') {
      expect(res.value.skippedMissingRun).toBe(true);
    }
  });

  it('reconciles orphaned running attempts on startup without touching active live runs', () => {
    const store = openMemoryStore(() => 50_000);
    const scopeId = 'ws-rec';
    seedRun(store, { runId: 'live-run', workspaceId: scopeId, status: 'running', createdAtMs: 10_000 });
    seedRun(store, { runId: 'crashed-run', workspaceId: scopeId, status: 'running', createdAtMs: 5_000 });
    seedRun(store, {
      runId: 'cancelled-run',
      workspaceId: scopeId,
      status: 'cancelled',
      createdAtMs: 4_000,
      completedAtMs: 4_500
    });

    for (const [runId, attId] of [
      ['live-run', 'att-live'],
      ['crashed-run', 'att-crashed'],
      ['cancelled-run', 'att-cancelled']
    ] as const) {
      const body = { runId, stepId: `${runId}:step-0`, phaseId: 'impl', attemptId: attId, startedAtMs: 5_000 };
      store.transactions.recordAttemptStart({ ...body, idempotency: idem(scopeId, `s:${attId}`, body) });
    }

    const recBody = { workspaceId: scopeId, activeRunIds: ['live-run'] };
    const rec = store.transactions.reconcileOrphanedAttempts({
      ...recBody,
      idempotency: idem(scopeId, 'rec-1', recBody)
    });
    expect(rec.status).toBe('committed');
    if (rec.status === 'committed') {
      expect(rec.value).toEqual({ reconciledAttempts: 2, reconciledSteps: 2 });
    }

    const rows = store.writerConnection.all<{
      attempt_id: string;
      status: string;
      failure_cause: string | null;
      completed_at_ms: number | null;
    }>(`SELECT attempt_id, status, failure_cause, completed_at_ms FROM attempts ORDER BY attempt_id ASC`);
    expect(rows).toEqual([
      { attempt_id: 'att-cancelled', status: 'cancelled', failure_cause: 'operator_canceled', completed_at_ms: 4_500 },
      { attempt_id: 'att-crashed', status: 'failed', failure_cause: 'interrupted', completed_at_ms: 50_000 },
      { attempt_id: 'att-live', status: 'running', failure_cause: null, completed_at_ms: null }
    ]);
  });

  it('prunes expired and over-cap terminal attempts while protecting active and exporting runs', () => {
    const store = openMemoryStore(() => 100_000);
    const scopeId = 'ws-prune';
    seedRun(store, { runId: 'old-unprotected', workspaceId: scopeId, status: 'succeeded', createdAtMs: 1_000, completedAtMs: 2_000 });
    seedRun(store, { runId: 'old-export-protected', workspaceId: scopeId, status: 'succeeded', createdAtMs: 1_000, completedAtMs: 2_500 });
    seedRun(store, { runId: 'recent-unprotected-1', workspaceId: scopeId, status: 'failed', createdAtMs: 80_000, completedAtMs: 85_000 });
    seedRun(store, { runId: 'recent-unprotected-2', workspaceId: scopeId, status: 'succeeded', createdAtMs: 90_000, completedAtMs: 95_000 });
    seedRun(store, { runId: 'active-run', workspaceId: scopeId, status: 'running', createdAtMs: 1_000 });

    for (const runId of ['old-unprotected', 'old-export-protected', 'recent-unprotected-1', 'recent-unprotected-2', 'active-run']) {
      const body = { runId, stepId: `${runId}:s0`, phaseId: 'p1', attemptId: `att:${runId}`, startedAtMs: 1_500 };
      store.transactions.recordAttemptStart({ ...body, idempotency: idem(scopeId, `st:${runId}`, body) });
    }

    const pruneBody = {
      workspaceId: scopeId,
      cutoffTimestampMs: 50_000,
      maxAttempts: 3,
      protectedRunIds: ['old-export-protected']
    };
    const pruned = store.transactions.pruneExpiredAttemptRows({
      ...pruneBody,
      idempotency: idem(scopeId, 'prune-1', pruneBody)
    });
    expect(pruned.status).toBe('committed');
    if (pruned.status === 'committed') {
      // old-unprotected pruned by age, recent-unprotected-1 pruned by row cap (5 -> 4 -> 3)
      expect(pruned.value).toEqual({ prunedSteps: 2, prunedAttempts: 2 });
    }

    const survivors = store.writerConnection
      .all<{ run_id: string }>(`SELECT run_id FROM attempts ORDER BY run_id ASC`)
      .map((r) => r.run_id);
    expect(survivors).toEqual(['active-run', 'old-export-protected', 'recent-unprotected-2']);
  });
});
