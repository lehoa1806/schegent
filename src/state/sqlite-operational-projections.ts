/**
 * Pure relational projections and connected-run pruning helpers extracted from
 * `sqlite-operational-backing.ts` so every module under `src/state/` stays well
 * under the 1,100-line ceiling (`tests/lint/layer-dependency-direction.test.ts`).
 *
 * Zero `vscode` imports (state-no-runtime-vscode.test.ts).
 * Zero raw `node:fs` write primitives (docs/hard-rules.md rule 69).
 */

import { isBackendRunnerKind } from '../contracts/backend-kinds';
import { ACCEPTANCE_BINDINGS_KEY } from '../contracts/containment-qualification';
import type { RunStatus } from '../contracts/sqlite-store/schema-types';
import type { SanitizedLogger } from '../lib/logger';
import {
  isDeepEqualJsonValue,
  isPlainRecord,
  setOwnProp,
  toSafeIntOrDefault,
  toStringOrNull
} from '../lib/operational-value-helpers';
import {
  classifyConnectedRunEntry,
  connectedRunLastUpdatedMs,
  isConnectedRunTerminal,
  migrateConnectedRuns,
  selectPreservedRefusedEntries,
  serializedConnectedRunBytes
} from './connected-run-migrator';
import type { ConnectedWorkflowRun } from './connected-workflow-run';
import type { SqliteConnectionPort } from './sqlite-operational-port';
import { isOperationalRunMap } from './sqlite-operational-rows';
import { isTerminalRunStatus, type WorkflowRun } from './workflow-run';
import { KEYS } from './workspace-state-types';

/** F03 authority bound for `finding-persisted-connected-runs-map` (`target-sqlite-run-step-attempt-history`). */
export const CONNECTED_RUNS_CACHE_MAX = 512;
export const CONNECTED_RUNS_TERMINAL_RETENTION_MS = 90 * 24 * 60 * 60 * 1_000;
export const CONNECTED_RUNS_MAX_TOTAL_BYTES = 256 * 1024 * 1024;

export interface SqliteStatusProjectors {
  readonly mapWorkflowStatus: (status: string | undefined) => RunStatus;
  readonly resolveConnectedRunStatus: (wfRun: ConnectedWorkflowRun, isTerm: boolean) => RunStatus;
}

export function mapWorkflowStatusToSqlite(status: string | undefined): RunStatus {
  switch (status) {
    case 'running':
      return 'running';
    case 'paused':
      return 'paused';
    case 'completed':
      return 'succeeded';
    case 'failed':
      return 'failed';
    case 'canceled':
      return 'cancelled';
    default:
      return 'queued';
  }
}

function hasExecutingPhaseAttempt(wfRun: ConnectedWorkflowRun): boolean {
  if (wfRun.invocations === undefined) return false;
  for (const frame of Object.values(wfRun.invocations)) {
    for (const attempts of Object.values(frame.attemptsByNodeId)) {
      if (attempts.some((att) => att.nodeKind === 'phase' && att.status === 'in-flight')) {
        return true;
      }
    }
  }
  return false;
}

function hasInvocationFrames(wfRun: ConnectedWorkflowRun): boolean {
  return isPlainRecord(wfRun.invocations) && Object.keys(wfRun.invocations).length > 0;
}

/**
 * Round 10 (L189): count started node attempts across every invocation frame (including
 * Repeat and ForEach passes), falling back to legacy `nodes[*].attempts` when frames are absent.
 */
function countConnectedRunStartedAttempts(wfRun: ConnectedWorkflowRun): number {
  if (hasInvocationFrames(wfRun) && wfRun.invocations !== undefined) {
    let count = 0;
    for (const frame of Object.values(wfRun.invocations)) {
      for (const attempts of Object.values(frame.attemptsByNodeId)) {
        for (const attempt of attempts) {
          if (attempt.status !== 'pending-dispatch' && attempt.status !== 'pending') {
            count += 1;
          }
        }
      }
    }
    return count;
  }
  if (isPlainRecord(wfRun.nodes)) {
    let count = 0;
    for (const node of Object.values(wfRun.nodes)) {
      if (Array.isArray(node.attempts)) count += node.attempts.length;
    }
    return count;
  }
  return 0;
}

function mapTaskStatusToSqlite(status: string | undefined): RunStatus | undefined {
  switch (status) {
    case 'in-flight':
    case 'running':
      return 'running';
    case 'queued':
      return 'queued';
    case 'paused':
      return 'paused';
    case 'completed':
      return 'succeeded';
    case 'failed':
      return 'failed';
    case 'canceled':
      return 'cancelled';
    default:
      return undefined;
  }
}

interface ChildStatusEntry {
  readonly status: RunStatus;
  readonly updatedAtMs: number;
}

function readChildStatusesForScopeInTx(
  conn: SqliteConnectionPort,
  scopeId: string
): ReadonlyMap<string, ChildStatusEntry> {
  const byFeatureId = new Map<string, ChildStatusEntry>();

  const historyRows = conn.all<{
    readonly feature_id: string | null;
    readonly terminal_status: string | null;
    readonly updated_at_ms: number;
  }>(
    `SELECT feature_id, terminal_status, updated_at_ms
     FROM operational_history_entries
     WHERE scope_id = ? AND feature_id IS NOT NULL
     ORDER BY updated_at_ms ASC, position ASC`,
    scopeId
  );
  for (const row of historyRows) {
    if (typeof row.feature_id !== 'string' || row.feature_id.length === 0) continue;
    const mapped = mapTaskStatusToSqlite(row.terminal_status ?? undefined);
    if (mapped !== undefined) {
      byFeatureId.set(row.feature_id, {
        status: mapped,
        updatedAtMs: toSafeIntOrDefault(row.updated_at_ms, 0)
      });
    }
  }

  const taskRows = conn.all<{
    readonly task_id: string;
    readonly status: string;
    readonly updated_at_ms: number;
  }>(
    `SELECT task_id, status, updated_at_ms
     FROM operational_tasks
     WHERE scope_id = ?`,
    scopeId
  );
  for (const row of taskRows) {
    const mapped = mapTaskStatusToSqlite(row.status);
    if (mapped !== undefined) {
      byFeatureId.set(row.task_id, {
        status: mapped,
        updatedAtMs: toSafeIntOrDefault(row.updated_at_ms, 0)
      });
    }
  }

  const runRows = conn.all<{
    readonly feature_id: string;
    readonly status: string;
    readonly last_transition_at_ms: number;
  }>(
    `SELECT feature_id, status, last_transition_at_ms
     FROM operational_runs
     WHERE scope_id = ?`,
    scopeId
  );
  for (const row of runRows) {
    if (row.feature_id.length === 0) continue;
    byFeatureId.set(row.feature_id, {
      status: mapWorkflowStatusToSqlite(row.status),
      updatedAtMs: toSafeIntOrDefault(row.last_transition_at_ms, 0)
    });
  }

  const kvRunRow = conn.get<{ readonly payload_json: string }>(
    `SELECT payload_json FROM operational_kv_documents WHERE doc_namespace = ? AND doc_key = ?`,
    scopeId,
    KEYS.run
  );
  if (kvRunRow !== undefined) {
    try {
      const parsed: unknown = JSON.parse(kvRunRow.payload_json);
      if (isPlainRecord(parsed)) {
        const recordRun = (entry: unknown): void => {
          if (!isPlainRecord(entry)) return;
          if (typeof entry.featureId !== 'string' || entry.featureId.length === 0) return;
          if (typeof entry.status !== 'string') return;
          byFeatureId.set(entry.featureId, {
            status: mapWorkflowStatusToSqlite(entry.status),
            updatedAtMs: toSafeIntOrDefault(entry.lastTransitionAt, 0)
          });
        };
        if (typeof parsed.id === 'string' && typeof parsed.status === 'string') {
          recordRun(parsed);
        } else {
          for (const val of Object.values(parsed)) recordRun(val);
        }
      }
    } catch {
      // Ignore corrupt legacy KV document during child status lookup.
    }
  }

  return byFeatureId;
}

interface LegacyConnectedRunDerivedStatus {
  readonly status: RunStatus;
  readonly isTerm: boolean;
  readonly updatedAtMs: number;
}

function deriveLegacyConnectedRunProjection(
  wfRun: ConnectedWorkflowRun,
  childStatuses: ReadonlyMap<string, ChildStatusEntry>,
  fallbackUpdatedAtMs: number
): LegacyConnectedRunDerivedStatus {
  const allAttemptIds: string[] = [];
  const latestAttemptIds: string[] = [];
  let maxUpdatedAtMs = fallbackUpdatedAtMs;

  if (isPlainRecord(wfRun.nodes)) {
    for (const node of Object.values(wfRun.nodes)) {
      if (!isPlainRecord(node) || !Array.isArray(node.attempts) || node.attempts.length === 0) {
        continue;
      }
      for (const attempt of node.attempts) {
        if (isPlainRecord(attempt) && typeof attempt.queueItemId === 'string') {
          allAttemptIds.push(attempt.queueItemId);
          const child = childStatuses.get(attempt.queueItemId);
          if (child !== undefined && child.updatedAtMs > maxUpdatedAtMs) {
            maxUpdatedAtMs = child.updatedAtMs;
          }
        }
      }
      const latest = node.attempts.at(-1);
      if (isPlainRecord(latest) && typeof latest.queueItemId === 'string') {
        latestAttemptIds.push(latest.queueItemId);
      }
    }
  }

  let hasQueued = false;
  let hasPaused = false;
  for (const id of allAttemptIds) {
    const st = childStatuses.get(id)?.status;
    if (st === 'running') return { status: 'running', isTerm: false, updatedAtMs: maxUpdatedAtMs };
    if (st === 'paused') hasPaused = true;
    else if (st === 'queued') hasQueued = true;
  }
  if (hasPaused) return { status: 'paused', isTerm: false, updatedAtMs: maxUpdatedAtMs };
  if (hasQueued) return { status: 'queued', isTerm: false, updatedAtMs: maxUpdatedAtMs };

  if (wfRun.pendingHandoff !== undefined && wfRun.pendingHandoff !== null) {
    return { status: 'running', isTerm: false, updatedAtMs: maxUpdatedAtMs };
  }
  if (latestAttemptIds.length === 0) {
    return { status: 'queued', isTerm: false, updatedAtMs: maxUpdatedAtMs };
  }

  let anyFailed = false;
  let anyCancelled = false;
  let allSucceeded = true;
  for (const id of latestAttemptIds) {
    const st = childStatuses.get(id)?.status;
    if (st === 'failed') {
      anyFailed = true;
      allSucceeded = false;
    } else if (st === 'cancelled' || st === 'aborted') {
      anyCancelled = true;
      allSucceeded = false;
    } else if (st !== 'succeeded') {
      allSucceeded = false;
    }
  }
  if (anyFailed) return { status: 'failed', isTerm: true, updatedAtMs: maxUpdatedAtMs };
  if (anyCancelled) return { status: 'cancelled', isTerm: true, updatedAtMs: maxUpdatedAtMs };
  if (allSucceeded) return { status: 'succeeded', isTerm: true, updatedAtMs: maxUpdatedAtMs };
  return { status: 'running', isTerm: false, updatedAtMs: maxUpdatedAtMs };
}

export function resolveConnectedRunSqliteStatus(wfRun: ConnectedWorkflowRun, isTerm: boolean): RunStatus {
  let wfStatus: RunStatus = isTerm ? 'succeeded' : 'running';
  if (wfRun.invocations !== undefined) {
    const rootFrame = Object.values(wfRun.invocations).find((f) => f.parentInvocationId === null);
    if (rootFrame !== undefined) {
      if (rootFrame.status === 'failed') wfStatus = 'failed';
      else if (rootFrame.status === 'canceled') wfStatus = 'cancelled';
      else if (rootFrame.status === 'paused' || rootFrame.status === 'waiting-for-handoff') wfStatus = 'paused';
      else if (rootFrame.status === 'completed') wfStatus = 'succeeded';
      else wfStatus = hasExecutingPhaseAttempt(wfRun) ? 'running' : 'queued';
    }
  }
  return wfStatus;
}

export const SQLITE_STATUS_PROJECTORS: SqliteStatusProjectors = Object.freeze({
  mapWorkflowStatus: mapWorkflowStatusToSqlite,
  resolveConnectedRunStatus: resolveConnectedRunSqliteStatus
});

function collectActiveFeatureIds(
  liveRunMap: Readonly<Record<string, WorkflowRun | undefined>> | unknown
): ReadonlySet<string> {
  const activeFeatureIds = new Set<string>();
  if (liveRunMap === null || typeof liveRunMap !== 'object' || Array.isArray(liveRunMap)) {
    return activeFeatureIds;
  }
  const rec = liveRunMap as Record<string, unknown>;
  if (
    Object.hasOwn(rec, 'id') &&
    typeof rec.id === 'string' &&
    typeof rec.status === 'string' &&
    typeof rec.featureId === 'string'
  ) {
    if (!isTerminalRunStatus(rec.status as WorkflowRun['status'])) activeFeatureIds.add(rec.featureId);
    return activeFeatureIds;
  }
  for (const live of Object.values(rec)) {
    if (live === null || typeof live !== 'object' || Array.isArray(live)) continue;
    const entry = live as Record<string, unknown>;
    if (
      typeof entry.featureId === 'string' &&
      typeof entry.status === 'string' &&
      !isTerminalRunStatus(entry.status as WorkflowRun['status'])
    ) {
      activeFeatureIds.add(entry.featureId);
    }
  }
  return activeFeatureIds;
}

export function pruneConnectedRunsMap(
  rawValue: unknown,
  liveRunMap: Readonly<Record<string, WorkflowRun | undefined>>,
  nowMs: number,
  logger?: SanitizedLogger
): Record<string, unknown> | unknown {
  if (!isPlainRecord(rawValue) || Object.keys(rawValue).length === 0) return rawValue;

  const migrated = migrateConnectedRuns(rawValue);
  const activeFeatureIds = collectActiveFeatureIds(liveRunMap);
  const nonTerminal: Array<readonly [string, ConnectedWorkflowRun, number]> = [];
  const terminal: Array<{
    readonly id: string;
    readonly run: ConnectedWorkflowRun;
    readonly updatedAtMs: number;
    readonly bytes: number;
  }> = [];

  for (const [id, run] of Object.entries(migrated.runs)) {
    const bytes = serializedConnectedRunBytes(run);
    if (!isConnectedRunTerminal(run, activeFeatureIds)) {
      nonTerminal.push([id, run, bytes]);
      continue;
    }
    const updatedAtMs = connectedRunLastUpdatedMs(run);
    if (updatedAtMs > 0 && nowMs - updatedAtMs > CONNECTED_RUNS_TERMINAL_RETENTION_MS) continue;
    terminal.push({ id, run, updatedAtMs, bytes });
  }

  terminal.sort((a, b) => b.updatedAtMs - a.updatedAtMs || b.id.localeCompare(a.id));

  const maxTerminalCount = Math.max(0, CONNECTED_RUNS_CACHE_MAX - nonTerminal.length);
  let totalBytes = nonTerminal.reduce((acc, item) => acc + item[2], 0);
  const kept: Record<string, unknown> = {};
  const refusedSelection = selectPreservedRefusedEntries(
    migrated.refused,
    Math.max(0, CONNECTED_RUNS_MAX_TOTAL_BYTES - totalBytes)
  );
  for (const [id, rawRefused] of refusedSelection.entries) setOwnProp(kept, id, rawRefused);
  totalBytes += refusedSelection.totalBytes;
  if (refusedSelection.quarantinedUnsafeCount + refusedSelection.quarantinedBudgetCount > 0) {
    logger?.warn('quarantined refused connectedRuns entries during prune', {
      unsafeCount: refusedSelection.quarantinedUnsafeCount,
      budgetCount: refusedSelection.quarantinedBudgetCount,
      keys: refusedSelection.quarantinedKeys
    });
  }
  for (const [id, run] of nonTerminal) setOwnProp(kept, id, run);

  let keptTerminal = 0;
  for (const candidate of terminal) {
    if (keptTerminal >= maxTerminalCount) break;
    if (totalBytes + candidate.bytes > CONNECTED_RUNS_MAX_TOTAL_BYTES) continue;
    setOwnProp(kept, candidate.id, candidate.run);
    totalBytes += candidate.bytes;
    keptTerminal += 1;
  }

  return kept;
}

export function projectRunEntriesInTx(
  conn: SqliteConnectionPort,
  scopeId: string,
  entries: readonly (readonly [string, Record<string, unknown>])[],
  now: number,
  mapWorkflowStatus: (status: string | undefined) => RunStatus
): void {
  for (const [queueId, rawCandidate] of entries) {
    const candidate = rawCandidate as unknown as WorkflowRun | undefined;
    if (!candidate || typeof candidate.id !== 'string') continue;
    const sqlStatus = mapWorkflowStatus(candidate.status);
    const workflowId = toStringOrNull(candidate.pipeline?.id) ?? 'default-pipeline';
    const createdAt = toSafeIntOrDefault(candidate.startedAt, now);
    const updatedAt = toSafeIntOrDefault(candidate.lastTransitionAt, now);
    const completedAt = isTerminalRunStatus(candidate.status) ? updatedAt : null;
    const invocationCount = Array.isArray(candidate.phasesCompleted) ? candidate.phasesCompleted.length : 0;

    conn.run(
      `INSERT INTO runs (
        run_id, workspace_id, workflow_id, frozen_closure_id, status, revision,
        current_step_id, started_at_ms, completed_at_ms, terminal_reason, created_at_ms, updated_at_ms,
        queue_id, invocation_count
      ) VALUES (?, ?, ?, NULL, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(run_id) DO UPDATE SET
        status = excluded.status,
        revision = runs.revision + 1,
        current_step_id = excluded.current_step_id,
        completed_at_ms = excluded.completed_at_ms,
        terminal_reason = excluded.terminal_reason,
        updated_at_ms = excluded.updated_at_ms,
        queue_id = excluded.queue_id,
        invocation_count = excluded.invocation_count`,
      candidate.id,
      scopeId,
      workflowId,
      sqlStatus,
      toStringOrNull(candidate.currentPhase),
      createdAt,
      completedAt,
      toStringOrNull(candidate.failureCause),
      createdAt,
      updatedAt,
      queueId,
      invocationCount
    );
  }
}

export function projectRelationalStateInTx(
  conn: SqliteConnectionPort,
  scopeId: string,
  key: string,
  value: unknown,
  previousValue: unknown,
  now: number,
  statusProjectors: SqliteStatusProjectors,
  cachedConnectedRuns?: KnownConnectedRunsSnapshot
): void {
  if (key === KEYS.run && value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const rec = value as Record<string, unknown>;
    if (
      Object.hasOwn(rec, 'id') &&
      Object.hasOwn(rec, 'status') &&
      Object.hasOwn(rec, 'currentPhase') &&
      typeof rec.id === 'string' &&
      typeof rec.status === 'string' &&
      typeof rec.currentPhase === 'string'
    ) {
      projectRunEntriesInTx(conn, scopeId, [['default', rec]], now, statusProjectors.mapWorkflowStatus);
    } else if (isOperationalRunMap(value)) {
      const entries = Object.entries(value).filter(
        (pair): pair is [string, Record<string, unknown>] => (pair[1] as unknown) !== undefined
      );
      projectRunEntriesInTx(conn, scopeId, entries, now, statusProjectors.mapWorkflowStatus);
    }
    refreshLegacyConnectedRunsInTx(conn, scopeId, now, cachedConnectedRuns);
  } else if (key === KEYS.history) {
    refreshLegacyConnectedRunsInTx(conn, scopeId, now, cachedConnectedRuns);
  } else if (
    key === KEYS.connectedRuns &&
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value)
  ) {
    const prevMap =
      previousValue !== null && typeof previousValue === 'object' && !Array.isArray(previousValue)
        ? (previousValue as Record<string, unknown>)
        : undefined;
    const emptyActive = new Set<string>();
    let cachedChildStatuses: ReadonlyMap<string, ChildStatusEntry> | undefined;
    for (const [id, rawWfRun] of Object.entries(value as Record<string, unknown>)) {
      const prevEntry = prevMap && Object.hasOwn(prevMap, id) ? prevMap[id] : undefined;
      if (
        prevEntry !== undefined &&
        (prevEntry === rawWfRun || isDeepEqualJsonValue(prevEntry, rawWfRun))
      ) {
        continue;
      }
      const classified = classifyConnectedRunEntry(id, rawWfRun);
      if (!classified.ok) continue;
      const wfRun = classified.run;
      const createdAt = toSafeIntOrDefault(wfRun.startedAt, now);
      let updatedAt = Math.max(createdAt, connectedRunLastUpdatedMs(wfRun));
      let isTerm: boolean;
      let wfStatus: RunStatus;
      if (hasInvocationFrames(wfRun)) {
        isTerm = isConnectedRunTerminal(wfRun, emptyActive);
        wfStatus = statusProjectors.resolveConnectedRunStatus(wfRun, isTerm);
      } else {
        cachedChildStatuses ??= readChildStatusesForScopeInTx(conn, scopeId);
        const derived = deriveLegacyConnectedRunProjection(wfRun, cachedChildStatuses, updatedAt);
        isTerm = derived.isTerm;
        wfStatus = derived.status;
        updatedAt = derived.updatedAtMs;
      }
      const invocationCount = countConnectedRunStartedAttempts(wfRun);
      conn.run(
        `INSERT INTO runs (
          run_id, workspace_id, workflow_id, frozen_closure_id, status, revision,
          current_step_id, started_at_ms, completed_at_ms, terminal_reason, created_at_ms, updated_at_ms,
          queue_id, invocation_count
        ) VALUES (?, ?, ?, NULL, ?, ?, NULL, ?, ?, NULL, ?, ?, ?, ?)
        ON CONFLICT(run_id) DO UPDATE SET
          status = excluded.status,
          revision = MAX(runs.revision, excluded.revision),
          completed_at_ms = excluded.completed_at_ms,
          updated_at_ms = excluded.updated_at_ms,
          queue_id = COALESCE(excluded.queue_id, runs.queue_id),
          invocation_count = excluded.invocation_count`,
        wfRun.connectedRunId,
        scopeId,
        toStringOrNull(wfRun.workflowId) ?? 'default-workflow',
        wfStatus,
        Math.max(1, toSafeIntOrDefault(wfRun.revision, 1)),
        createdAt,
        isTerm ? updatedAt : null,
        createdAt,
        updatedAt,
        toStringOrNull(wfRun.queueId),
        invocationCount
      );
    }
    if (prevMap !== undefined) {
      cancelRemovedConnectedRunRowsInTx(conn, scopeId, prevMap, value as Record<string, unknown>, now);
    }
  } else if (
    key === ACCEPTANCE_BINDINGS_KEY &&
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value)
  ) {
    const record = value as { bindings?: Record<string, unknown> };
    if (record.bindings && typeof record.bindings === 'object') {
      for (const [backendKind, entry] of Object.entries(record.bindings)) {
        if (!isBackendRunnerKind(backendKind)) continue;
        if (!entry || typeof entry !== 'object') continue;
        const typed = entry as {
          boundAt?: string;
          origin?: string;
          fingerprint?: { digest?: string };
        };
        const digest = typed.fingerprint?.digest;
        if (typeof digest !== 'string' || digest.length !== 64) continue;
        const origin = typed.origin === 'legacy-first-use' ? 'legacy-first-use' : 'consent';
        conn.run(
          `INSERT INTO containment_acceptance_bindings (
            backend_kind, fingerprint_sha256, origin, fingerprint_json, bound_at_utc, updated_at_ms
          ) VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT(backend_kind) DO UPDATE SET
            fingerprint_sha256 = excluded.fingerprint_sha256,
            origin = excluded.origin,
            fingerprint_json = excluded.fingerprint_json,
            bound_at_utc = excluded.bound_at_utc,
            updated_at_ms = excluded.updated_at_ms`,
          backendKind,
          digest,
          origin,
          JSON.stringify(typed.fingerprint),
          typeof typed.boundAt === 'string' ? typed.boundAt : new Date(now).toISOString(),
          now
        );
      }
    }
  }
}

/**
 * 303 BUG-003 (`FR-002a`, `SC-015`) — transition non-terminal relational `runs` rows
 * for keys removed from `KEYS.connectedRuns` to `'cancelled'` inside the same SQLite
 * transaction without cascading child-table deletes or mutating terminal pruned rows.
 */
export function cancelRemovedConnectedRunRowsInTx(
  conn: SqliteConnectionPort,
  scopeId: string,
  prevValue: unknown,
  nextMap: Readonly<Record<string, unknown>>,
  now: number
): number {
  if (prevValue === null || typeof prevValue !== 'object' || Array.isArray(prevValue)) {
    return 0;
  }
  const prevMap = prevValue as Record<string, unknown>;
  let updated = 0;
  for (const [id, rawPrev] of Object.entries(prevMap)) {
    if (Object.hasOwn(nextMap, id)) continue;
    const classified = classifyConnectedRunEntry(id, rawPrev);
    const runId = classified.ok ? classified.run.connectedRunId : id;
    const res = conn.run(
      `UPDATE runs
       SET status = 'cancelled',
           completed_at_ms = COALESCE(completed_at_ms, ?),
           terminal_reason = COALESCE(terminal_reason, 'connected-run-deleted'),
           updated_at_ms = ?
       WHERE workspace_id = ?
         AND run_id = ?
         AND status NOT IN ('succeeded', 'failed', 'cancelled', 'aborted')
         AND NOT EXISTS (
           SELECT 1 FROM operational_runs op
           WHERE op.scope_id = runs.workspace_id AND op.run_id = runs.run_id
         )`,
      now,
      now,
      scopeId,
      runId
    );
    updated += Number(res.changes);
  }
  return updated;
}

function collectKnownConnectedRunIds(rawMap: unknown): ReadonlySet<string> {
  const ids = new Set<string>();
  if (rawMap === null || typeof rawMap !== 'object' || Array.isArray(rawMap)) return ids;
  for (const [id, rawEntry] of Object.entries(rawMap as Record<string, unknown>)) {
    ids.add(id);
    const classified = classifyConnectedRunEntry(id, rawEntry);
    if (classified.ok) ids.add(classified.run.connectedRunId);
  }
  return ids;
}

function collectLiveWorkflowRunIds(rawRunMap: unknown): ReadonlySet<string> {
  const ids = new Set<string>();
  if (rawRunMap === null || typeof rawRunMap !== 'object' || Array.isArray(rawRunMap)) return ids;
  const rec = rawRunMap as Record<string, unknown>;
  if (typeof rec.id === 'string' && typeof rec.status === 'string') {
    if (!isTerminalRunStatus(rec.status as WorkflowRun['status'])) ids.add(rec.id);
    return ids;
  }
  for (const entry of Object.values(rec)) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const candidate = entry as Record<string, unknown>;
    if (
      typeof candidate.id === 'string' &&
      typeof candidate.status === 'string' &&
      !isTerminalRunStatus(candidate.status as WorkflowRun['status'])
    ) {
      ids.add(candidate.id);
    }
  }
  return ids;
}

/**
 * 303 BUG-003 (`FR-002a`, `SC-015`) — idempotently cancel pre-existing orphaned
 * non-terminal `runs` rows (`frozen_closure_id IS NULL`) absent from both
 * `KEYS.connectedRuns` and `operational_runs` (or live `KEYS.run` entries).
 * Performs zero writes when no orphaned row exists.
 */
export function reconcileOrphanedConnectedRunRows(
  conn: SqliteConnectionPort,
  scopeId: string,
  connectedRunsValue: unknown,
  liveRunMapValue: unknown,
  now: number
): number {
  const candidates = conn.all<{ readonly run_id: string }>(
    `SELECT run_id FROM runs
     WHERE workspace_id = ?
       AND frozen_closure_id IS NULL
       AND status NOT IN ('succeeded', 'failed', 'cancelled', 'aborted')
       AND NOT EXISTS (
         SELECT 1 FROM operational_runs op
         WHERE op.scope_id = runs.workspace_id AND op.run_id = runs.run_id
       )`,
    scopeId
  );
  if (candidates.length === 0) return 0;
  const knownConnected = collectKnownConnectedRunIds(connectedRunsValue);
  const liveLeafRuns = collectLiveWorkflowRunIds(liveRunMapValue);
  const orphanIds = candidates
    .map((row) => row.run_id)
    .filter((runId) => !knownConnected.has(runId) && !liveLeafRuns.has(runId));
  if (orphanIds.length === 0) return 0;

  let updated = 0;
  conn.exec('BEGIN IMMEDIATE');
  try {
    for (const runId of orphanIds) {
      const res = conn.run(
        `UPDATE runs
         SET status = 'cancelled',
             completed_at_ms = COALESCE(completed_at_ms, ?),
             terminal_reason = COALESCE(terminal_reason, 'connected-run-deleted'),
             updated_at_ms = ?
         WHERE workspace_id = ?
           AND run_id = ?
           AND frozen_closure_id IS NULL
           AND status NOT IN ('succeeded', 'failed', 'cancelled', 'aborted')
           AND NOT EXISTS (
             SELECT 1 FROM operational_runs op
             WHERE op.scope_id = runs.workspace_id AND op.run_id = runs.run_id
           )`,
        now,
        now,
        scopeId,
        runId
      );
      updated += Number(res.changes);
    }
    conn.exec('COMMIT');
  } catch (error) {
    try {
      conn.exec('ROLLBACK');
    } catch {
      // Ignore rollback failure.
    }
    throw error;
  }
  return updated;
}

interface LegacyConnectedRunUpdatePlan {
  readonly runId: string;
  readonly workflowId: string;
  readonly revision: number;
  readonly queueId: string | null;
  readonly createdAt: number;
  readonly status: RunStatus;
  readonly completedAt: number | null;
  readonly updatedAt: number;
  readonly existsInRuns: boolean;
}

function collectLegacyConnectedRunUpdates(
  conn: SqliteConnectionPort,
  scopeId: string,
  now: number
): readonly LegacyConnectedRunUpdatePlan[] {
  const legacyRows = conn.all<{
    readonly connected_run_id: string;
    readonly payload_json: string;
  }>(
    `SELECT connected_run_id, payload_json
     FROM operational_connected_runs
     WHERE scope_id = ?
       AND (instr(payload_json, '"invocations"') = 0 OR instr(payload_json, '"invocations":{}') > 0)`,
    scopeId
  );
  if (legacyRows.length === 0) return [];

  const childStatuses = readChildStatusesForScopeInTx(conn, scopeId);
  const plans: LegacyConnectedRunUpdatePlan[] = [];
  for (const row of legacyRows) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.payload_json);
    } catch {
      continue;
    }
    const classified = classifyConnectedRunEntry(row.connected_run_id, parsed);
    if (!classified.ok || hasInvocationFrames(classified.run)) continue;
    const wfRun = classified.run;
    const createdAt = toSafeIntOrDefault(wfRun.startedAt, now);
    const baseUpdatedAt = Math.max(createdAt, connectedRunLastUpdatedMs(wfRun));
    const derived = deriveLegacyConnectedRunProjection(wfRun, childStatuses, baseUpdatedAt);
    const completedAt = derived.isTerm ? derived.updatedAtMs : null;

    const existing = conn.get<{
      readonly status: string;
      readonly completed_at_ms: number | null;
    }>(
      `SELECT status, completed_at_ms FROM runs WHERE workspace_id = ? AND run_id = ?`,
      scopeId,
      wfRun.connectedRunId
    );
    const needsUpdate =
      existing === undefined ||
      existing.status !== derived.status ||
      (completedAt === null ? existing.completed_at_ms !== null : existing.completed_at_ms === null);
    if (!needsUpdate) continue;

    plans.push({
      runId: wfRun.connectedRunId,
      workflowId: toStringOrNull(wfRun.workflowId) ?? 'default-workflow',
      revision: Math.max(1, toSafeIntOrDefault(wfRun.revision, 1)),
      queueId: toStringOrNull(wfRun.queueId),
      createdAt,
      status: derived.status,
      completedAt,
      updatedAt: derived.updatedAtMs,
      existsInRuns: existing !== undefined
    });
  }
  return plans;
}

function applyLegacyConnectedRunPlansInTx(
  conn: SqliteConnectionPort,
  scopeId: string,
  plans: readonly LegacyConnectedRunUpdatePlan[]
): number {
  let updated = 0;
  for (const plan of plans) {
    if (plan.existsInRuns) {
      const res = conn.run(
        `UPDATE runs
         SET status = ?,
             completed_at_ms = ?,
             updated_at_ms = MAX(updated_at_ms, ?)
         WHERE workspace_id = ? AND run_id = ?`,
        plan.status,
        plan.completedAt,
        plan.updatedAt,
        scopeId,
        plan.runId
      );
      updated += Number(res.changes);
    } else {
      conn.run(
        `INSERT INTO runs (
          run_id, workspace_id, workflow_id, frozen_closure_id, status, revision,
          current_step_id, started_at_ms, completed_at_ms, terminal_reason, created_at_ms, updated_at_ms,
          queue_id
        ) VALUES (?, ?, ?, NULL, ?, ?, NULL, ?, ?, NULL, ?, ?, ?)`,
        plan.runId,
        scopeId,
        plan.workflowId,
        plan.status,
        plan.revision,
        plan.createdAt,
        plan.completedAt,
        plan.createdAt,
        plan.updatedAt,
        plan.queueId
      );
      updated += 1;
    }
  }
  return updated;
}

export interface KnownConnectedRunsSnapshot {
  readonly known: true;
  readonly value: unknown;
}

function mayContainLegacyConnectedRun(cached: KnownConnectedRunsSnapshot): boolean {
  const raw = cached.value;
  if (!isPlainRecord(raw)) return false;
  for (const key of Object.keys(raw)) {
    const entry = raw[key];
    if (!isPlainRecord(entry)) continue;
    const inv = entry.invocations;
    if (!isPlainRecord(inv) || Object.keys(inv).length === 0) {
      return true;
    }
  }
  return false;
}

/**
 * Round 10 M121 — re-project relational `runs` rows for any legacy Pipeline-node
 * `ConnectedWorkflowRun` (no `invocations` frames) inside the caller's open SQLite
 * transaction whenever child Runs, Tasks, or History change.
 */
export function refreshLegacyConnectedRunsInTx(
  conn: SqliteConnectionPort,
  scopeId: string,
  now: number,
  cachedConnectedRuns?: KnownConnectedRunsSnapshot
): number {
  if (cachedConnectedRuns !== undefined && !mayContainLegacyConnectedRun(cachedConnectedRuns)) {
    return 0;
  }
  const plans = collectLegacyConnectedRunUpdates(conn, scopeId, now);
  if (plans.length === 0) return 0;
  return applyLegacyConnectedRunPlansInTx(conn, scopeId, plans);
}

/**
 * Round 10 M121 — startup reconciliation correcting pre-existing frame-less legacy
 * Pipeline-node Workflow `runs` rows whose stored status disagrees with their child
 * Runs/Tasks/History. Performs zero writes when every row already matches.
 */
export function reconcileLegacyConnectedRunRows(
  conn: SqliteConnectionPort,
  scopeId: string,
  now: number
): number {
  const plans = collectLegacyConnectedRunUpdates(conn, scopeId, now);
  if (plans.length === 0) return 0;

  conn.exec('BEGIN IMMEDIATE');
  try {
    const updated = applyLegacyConnectedRunPlansInTx(conn, scopeId, plans);
    conn.exec('COMMIT');
    return updated;
  } catch (error) {
    try {
      conn.exec('ROLLBACK');
    } catch {
      // Ignore rollback failure.
    }
    throw error;
  }
}
