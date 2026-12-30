/**
 * Feature 349 (`FR-R10-08` `S01`) — end-to-end integration test verifying that live
 * audit-stream execution persists real relational `steps` and `attempts` rows and
 * unbreaks Reporting (`attempt-detail`, `drillDown`, `acpAttributions`) AND
 * Execution Visibility (`readAttemptVisibility`, live `acp.runtimeState`,
 * `dataQuality: 'authoritative'`, invocation scoping, and dual-ID composable Workflows).
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AuditLogWriter } from '../../src/audit/audit-log-writer';
import { createExecutionVisibilityApi } from '../../src/headless/execution-visibility-api';
import { createPhaseContextApi } from '../../src/headless/phase-context-api';
import { SanitizedLogger } from '../../src/lib/logger';
import { createSqliteAcpDurableRuntimeStore } from '../../src/services/acp-runtime/acp-durable-runtime-store';
import { createReportingService } from '../../src/services/reporting';
import {
  ATTEMPTS_NOT_RECORDED_OMISSION,
  captureRunSnapshot
} from '../../src/services/reporting/snapshot-capture';
import {
  createAttemptPersistenceWiring,
  createStoreAttemptRunContextResolver,
  SqliteApplicationStore,
  type AttemptStoreReaderLike
} from '../../src/services/sqlite-store';

function seedRunRow(
  store: SqliteApplicationStore,
  params: {
    readonly runId: string;
    readonly workspaceId: string;
    readonly workflowId: string;
    readonly status: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';
    readonly createdAtMs: number;
    readonly completedAtMs?: number | null;
    readonly invocationCount?: number;
  }
): void {
  store.writerConnection.run(
    `INSERT INTO runs (
       run_id, workspace_id, workflow_id, frozen_closure_id, status, revision,
       current_step_id, started_at_ms, completed_at_ms, terminal_reason,
       created_at_ms, updated_at_ms, invocation_count
     ) VALUES (?, ?, ?, NULL, ?, 1, NULL, ?, ?, NULL, ?, ?, ?)`,
    params.runId,
    params.workspaceId,
    params.workflowId,
    params.status,
    params.createdAtMs,
    params.completedAtMs ?? null,
    params.createdAtMs,
    params.completedAtMs ?? params.createdAtMs,
    params.invocationCount ?? 1
  );
}

describe('Feature 349 (S01) — durable steps & attempts end-to-end persistence', () => {
  const cleanups: (() => Promise<void> | void)[] = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn();
    }
  });

  async function createHarness() {
    const workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'schegent-s01-e2e-'));
    const scopeId = 'scope-s01-e2e';
    const logger = new SanitizedLogger();
    const auditWriter = new AuditLogWriter({ workspaceRoot }, logger);
    const sqliteStore = new SqliteApplicationStore({
      databasePath: ':memory:',
      journalMode: 'memory'
    });
    const acpRuntimeStore = createSqliteAcpDurableRuntimeStore(
      sqliteStore.writerConnection,
      scopeId
    );
    const disposables: { dispose(): void }[] = [];

    const runsByQueue: Record<
      string,
      { readonly id: string; readonly featureId?: string; readonly status?: string; readonly laneId?: string }
    > = {};
    const connectedRuns: Record<
      string,
      {
        readonly connectedRunId: string;
        readonly invocations: Record<
          string,
          {
            readonly invocationId: string;
            readonly parentInvocationId: string | null;
            readonly status: string;
            readonly attemptsByNodeId: Record<string, readonly { readonly queueItemId?: string }[]>;
          }
        >;
      }
    > = {};

    const storeReader: AttemptStoreReaderLike = {
      getRunMap: () => runsByQueue,
      getConnectedRuns: () => connectedRuns
    };
    const resolver = createStoreAttemptRunContextResolver(storeReader);
    const wiring = createAttemptPersistenceWiring({
      scopeId,
      transactions: sqliteStore.transactions,
      auditWriter,
      subscriptions: disposables,
      resolveRunContext: resolver.resolveRunContext,
      isConnectedRunTerminal: resolver.isConnectedRunTerminal,
      logger,
      schedule: (drain) => drain()
    });

    const reportingService = createReportingService({
      conn: sqliteStore.writerConnection,
      readPool: sqliteStore.readPool,
      workspaceId: scopeId,
      workspaceRoot,
      nowMs: () => Date.now(),
      monotonicMs: () => 0,
      hostTimezone: 'UTC',
      accounting: null,
      useSnapshotWorker: false
    });

    const visibilityApi = createExecutionVisibilityApi({
      scopeId,
      getSqliteStore: () => sqliteStore,
      getPhaseContextApi: () => createPhaseContextApi(() => null),
      getTelemetryHost: () => null,
      isLanesEnabled: () => false,
      getLiveLaneCap: () => 1
    });

    cleanups.push(async () => {
      wiring.dispose();
      await reportingService.close?.();
      sqliteStore.close();
      await fs.rm(workspaceRoot, { recursive: true, force: true });
    });

    return {
      scopeId,
      workspaceRoot,
      auditWriter,
      sqliteStore,
      acpRuntimeStore,
      runsByQueue,
      connectedRuns,
      wiring,
      reportingService,
      visibilityApi
    };
  }

  it('populates attempts, live ACP visibility, attempt-detail, drill-down, and acpAttributions for standalone and composable Workflow runs', async () => {
    const h = await createHarness();
    const t0 = Date.now() - 5_000;

    // 1. Composable Workflow root + leaf run (two Repeat passes under inv-root)
    seedRunRow(h.sqliteStore, {
      runId: 'wf-root-1',
      workspaceId: h.scopeId,
      workflowId: 'wf-ship',
      status: 'running',
      createdAtMs: t0,
      invocationCount: 2
    });
    seedRunRow(h.sqliteStore, {
      runId: 'leaf-run-1',
      workspaceId: h.scopeId,
      workflowId: 'phase-plan',
      status: 'running',
      createdAtMs: t0 + 10,
      invocationCount: 1
    });
    h.runsByQueue['default'] = {
      id: 'leaf-run-1',
      featureId: 'qi-leaf-1',
      status: 'running',
      laneId: 'lane-alpha'
    };
    h.connectedRuns['wf-root-1'] = {
      connectedRunId: 'wf-root-1',
      invocations: {
        'inv-root': {
          invocationId: 'inv-root',
          parentInvocationId: null,
          status: 'running',
          attemptsByNodeId: {
            'node-plan': [{ queueItemId: 'qi-leaf-1' }]
          }
        }
      }
    };

    const startEntry = await h.auditWriter.append({
      runId: 'leaf-run-1',
      phase: 'phase-plan',
      iteration: 1,
      eventType: 'phase-start',
      outcome: 'info',
      payload: { runner: 'claude', modelId: 'claude-sonnet-4-6' }
    });
    const attemptId = startEntry.id;

    await h.auditWriter.append({
      runId: 'leaf-run-1',
      phase: 'phase-plan',
      iteration: 1,
      eventType: 'cli-invocation',
      outcome: 'info',
      payload: {
        runner: 'claude',
        operation: 'phase',
        permissionMode: 'workspace-write',
        attemptId,
        continued: false,
        sessionReused: false,
        modelId: 'claude-opus-4-6',
        diagnosticsEnabled: false
      }
    });

    // Record a live ACP observation keyed by the phase-start AuditEntry.id.
    h.acpRuntimeStore.recordObservation(
      {
        profileId: 'claude-acp',
        attemptId,
        observation: {
          kind: 'turn-started',
          requestId: 1,
          generation: 1,
          hostReceiveSeq: 1,
          observedAtUtc: new Date(t0 + 100).toISOString(),
          origin: 'live',
          acpSessionId: 'sess-live-1',
          turnId: 'turn-1',
          attemptId,
          binding: null
        }
      },
      t0 + 100
    );

    // While running: BOTH root Workflow visibility AND leaf visibility see live ACP runtimeState='connected'!
    const liveRootVis = h.visibilityApi.readAttemptVisibility({
      rootExecutionId: 'wf-root-1',
      invocationId: 'inv-root'
    });
    expect(liveRootVis.hierarchy.attemptCount).toBe(1);
    expect(liveRootVis.hierarchy.dataQuality).toBe('authoritative');
    expect(liveRootVis.acp.runtimeState).toBe('connected');
    expect(liveRootVis.acp.liveObservations).toBe(1);
    expect(liveRootVis.acp.modelId).toBe('claude-opus-4-6');
    expect(liveRootVis.hierarchy.attempts[0]?.laneId).toBe('lane-alpha');

    const liveLeafVis = h.visibilityApi.readAttemptVisibility({ rootExecutionId: 'leaf-run-1' });
    expect(liveLeafVis.hierarchy.attemptCount).toBe(1);
    expect(liveLeafVis.acp.runtimeState).toBe('connected');
    expect(liveLeafVis.acp.liveObservations).toBe(1);

    // Complete phase cleanly.
    await h.auditWriter.append({
      runId: 'leaf-run-1',
      phase: 'phase-plan',
      iteration: 1,
      eventType: 'phase-end',
      outcome: 'success',
      payload: {
        attemptId,
        outcome: 'clean',
        exitCode: 0,
        metrics: { durationMs: 420 }
      }
    });

    h.sqliteStore.writerConnection.run(
      `UPDATE runs SET status = 'succeeded', completed_at_ms = ? WHERE run_id IN ('wf-root-1', 'leaf-run-1')`,
      t0 + 500
    );

    // Reporting attempt-detail returns real rows with zero ATTEMPTS_NOT_RECORDED_OMISSION!
    const report = await h.reportingService.runReport({
      view: 'attempt-detail',
      range: { startMs: t0 - 1_000, endMs: Date.now() + 10_000 }
    });
    expect(report.ok).toBe(true);
    if (report.ok) {
      expect(report.value.rows.length).toBeGreaterThanOrEqual(2);
      expect(report.value.omissions).not.toContainEqual(ATTEMPTS_NOT_RECORDED_OMISSION);

      // Drill-down on wf-root-1 lists the real attempt and zero not-recorded omission!
      const drill = h.reportingService.drillDown({
        reportId: report.value.reportId,
        rootId: 'wf-root-1'
      });
      expect(drill.ok).toBe(true);
      if (drill.ok) {
        expect(drill.value.attempts).toHaveLength(1);
        expect(drill.value.attempts[0]?.attemptId).toBe(attemptId);
        expect(drill.value.attempts[0]?.status).toBe('succeeded');
        expect(drill.value.omissions).not.toContainEqual(ATTEMPTS_NOT_RECORDED_OMISSION);
      }
    }

    // Snapshot capture populates acpAttributions directly from attempts JOIN acp_observation_ledger!
    const snap = captureRunSnapshot(h.sqliteStore.writerConnection, {
      workspaceId: h.scopeId,
      range: { startMs: t0 - 1_000, endMs: Date.now() + 10_000 },
      cutoffMs: Date.now() + 10_000,
      filters: { rootId: ['wf-root-1'] },
      cap: 100
    });
    expect(snap.ok).toBe(true);
    if (snap.ok) {
      expect(snap.value.attempts).toHaveLength(1);
      expect(snap.value.acpAttributions).toEqual([
        expect.objectContaining({
          attemptId,
          rootId: 'wf-root-1',
          backendKind: 'claude',
          modelId: 'claude-opus-4-6',
          liveObservations: 1
        })
      ]);
      expect(snap.value.omissions ?? []).not.toContainEqual(ATTEMPTS_NOT_RECORDED_OMISSION);
    }

    // Post-completion visibility shows disconnected ACP state with completed timestamp.
    const doneVis = h.visibilityApi.readAttemptVisibility({ rootExecutionId: 'wf-root-1' });
    expect(doneVis.acp.runtimeState).toBe('disconnected');
    expect(doneVis.hierarchy.attempts[0]?.status).toBe('succeeded');
    expect(doneVis.hierarchy.attempts[0]?.exitCode).toBe(0);
  });

  it('preserves honest partial/not-recorded degradation for pre-S01 historical runs with 0 recorded attempts', async () => {
    const h = await createHarness();
    const t0 = Date.now() - 2_000;
    seedRunRow(h.sqliteStore, {
      runId: 'legacy-pre-s01-run',
      workspaceId: h.scopeId,
      workflowId: 'legacy-wf',
      status: 'succeeded',
      createdAtMs: t0,
      completedAtMs: t0 + 100,
      invocationCount: 1
    });

    const vis = h.visibilityApi.readAttemptVisibility({ rootExecutionId: 'legacy-pre-s01-run' });
    expect(vis.hierarchy.attemptCount).toBe(0);
    expect(vis.hierarchy.dataQuality).toBe('partial');

    const snap = captureRunSnapshot(h.sqliteStore.writerConnection, {
      workspaceId: h.scopeId,
      range: { startMs: t0 - 500, endMs: Date.now() + 1_000 },
      cutoffMs: Date.now() + 1_000,
      filters: { rootId: ['legacy-pre-s01-run'] },
      cap: 100
    });
    expect(snap.ok).toBe(true);
    if (snap.ok) {
      expect(snap.value.omissions).toContainEqual(ATTEMPTS_NOT_RECORDED_OMISSION);
    }
  });

  it('H35: omits ATTEMPTS_NOT_RECORDED_OMISSION for queued-only roots and emits it on mixed pre-S01 + recorded populations', async () => {
    const h = await createHarness();
    const t0 = Date.now() - 2_000;
    seedRunRow(h.sqliteStore, {
      runId: 'queued-only-run',
      workspaceId: h.scopeId,
      workflowId: 'wf-queued',
      status: 'queued',
      createdAtMs: t0,
      completedAtMs: null,
      invocationCount: 0
    });

    const queuedSnap = captureRunSnapshot(h.sqliteStore.writerConnection, {
      workspaceId: h.scopeId,
      range: { startMs: t0 - 500, endMs: Date.now() + 1_000 },
      cutoffMs: Date.now() + 1_000,
      filters: { rootId: ['queued-only-run'] },
      cap: 100
    });
    expect(queuedSnap.ok).toBe(true);
    if (queuedSnap.ok) {
      expect(queuedSnap.value.omissions ?? []).not.toContainEqual(ATTEMPTS_NOT_RECORDED_OMISSION);
    }

    const queuedRep = await h.reportingService.runReport({
      view: 'execution-summary',
      range: { startMs: t0 - 500, endMs: Date.now() + 1_000 },
      filters: { rootId: ['queued-only-run'] }
    });
    expect(queuedRep.ok).toBe(true);
    if (queuedRep.ok) {
      const drill = h.reportingService.drillDown({
        reportId: queuedRep.value.reportId,
        rootId: 'queued-only-run'
      });
      expect(drill.ok).toBe(true);
      if (drill.ok) {
        expect(drill.value.omissions).not.toContainEqual(ATTEMPTS_NOT_RECORDED_OMISSION);
      }
    }

    // Mixed population: one succeeded run with 0 attempts + one succeeded run with 1 recorded attempt -> omission emitted.
    seedRunRow(h.sqliteStore, {
      runId: 'mixed-legacy-0',
      workspaceId: h.scopeId,
      workflowId: 'wf-mixed',
      status: 'succeeded',
      createdAtMs: t0 + 10,
      completedAtMs: t0 + 50,
      invocationCount: 1
    });
    seedRunRow(h.sqliteStore, {
      runId: 'mixed-recorded-1',
      workspaceId: h.scopeId,
      workflowId: 'wf-mixed',
      status: 'succeeded',
      createdAtMs: t0 + 20,
      completedAtMs: t0 + 100,
      invocationCount: 1
    });
    await h.auditWriter.append({
      runId: 'mixed-recorded-1',
      phase: 'speckit-plan',
      iteration: 1,
      eventType: 'phase-start',
      payload: { runner: 'claude', modelId: 'claude-sonnet-4-6' },
      outcome: 'info'
    });
    await h.auditWriter.append({
      runId: 'mixed-recorded-1',
      phase: 'speckit-plan',
      iteration: 1,
      eventType: 'phase-end',
      payload: { outcome: 'clean', exitCode: 0, runner: 'claude' },
      outcome: 'success'
    });

    const mixedSnap = captureRunSnapshot(h.sqliteStore.writerConnection, {
      workspaceId: h.scopeId,
      range: { startMs: t0 - 500, endMs: Date.now() + 1_000 },
      cutoffMs: Date.now() + 1_000,
      filters: { rootId: ['mixed-legacy-0', 'mixed-recorded-1'] },
      cap: 100
    });
    expect(mixedSnap.ok).toBe(true);
    if (mixedSnap.ok) {
      expect(mixedSnap.value.attempts).toHaveLength(1);
      expect(mixedSnap.value.omissions).toContainEqual(ATTEMPTS_NOT_RECORDED_OMISSION);
    }
  });

  it('S01: onTerminalRun settles remembered in-flight leaf and connectedRunId attempts when leaf terminates before phase-end', async () => {
    const h = await createHarness();
    const t0 = Date.now() - 1_000;
    const connectedRunId = 'wf-root-pre-end';
    const leafRunId = 'leaf-run-pre-end';
    seedRunRow(h.sqliteStore, {
      runId: connectedRunId,
      workspaceId: h.scopeId,
      workflowId: 'wf-pre-end',
      status: 'running',
      createdAtMs: t0,
      completedAtMs: null,
      invocationCount: 1
    });
    seedRunRow(h.sqliteStore, {
      runId: leafRunId,
      workspaceId: h.scopeId,
      workflowId: 'wf-pre-end',
      status: 'running',
      createdAtMs: t0,
      completedAtMs: null,
      invocationCount: 1
    });
    h.connectedRuns[connectedRunId] = {
      connectedRunId,
      invocations: {
        'inv-root': {
          invocationId: 'inv-root',
          parentInvocationId: null,
          status: 'running',
          attemptsByNodeId: {
            n1: [{ queueItemId: 'task-pre-end' }]
          }
        }
      }
    };
    h.runsByQueue['default'] = { id: leafRunId, featureId: 'task-pre-end', status: 'running' };

    await h.auditWriter.append({
      runId: leafRunId,
      phase: 'speckit-implement',
      iteration: 1,
      eventType: 'phase-start',
      payload: { runner: 'claude' },
      outcome: 'info'
    });

    const inFlightBefore = h.sqliteStore.writerConnection.all<{ run_id: string; status: string }>(
      `SELECT run_id, status FROM attempts WHERE run_id IN (?, ?)`,
      connectedRunId,
      leafRunId
    );
    expect(inFlightBefore).toHaveLength(2);
    expect(inFlightBefore.every((row) => row.status === 'running')).toBe(true);

    // Leaf terminates without emitting `phase-end` while parent connectedRunId is still running.
    h.wiring.onTerminalRun({ runId: leafRunId, status: 'failed', endedAtMs: Date.now() });

    const settledAfter = h.sqliteStore.writerConnection.all<{
      run_id: string;
      status: string;
      failure_cause: string | null;
    }>(
      `SELECT run_id, status, failure_cause FROM attempts WHERE run_id IN (?, ?)`,
      connectedRunId,
      leafRunId
    );
    expect(settledAfter).toHaveLength(2);
    for (const row of settledAfter) {
      expect(row.status).toBe('failed');
      expect(row.failure_cause).toBe('interrupted');
    }
  });
});
