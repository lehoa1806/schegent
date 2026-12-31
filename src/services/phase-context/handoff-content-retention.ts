/**
 * FR-R9-04 (Wave 2.1) — Configurable age and total-size retention sweep for opted-in
 * `phase_handoff_records` content payloads in SQLite.
 *
 * Strips unredacted payload content (`revisions[].serializedManifest`, `representations`,
 * `observations`) from expired or oldest over-budget non-live rows while keeping valid,
 * `parseEnvelope`-compatible metadata-only tombstones (`contentTombstone`) and leaving
 * rows belonging to active/paused Runs untouched.
 *
 * Zero `vscode` imports (host-agnostic service module).
 */

import type { NodeSqliteConnection } from '../sqlite-store/sqlite-driver';
import { isTerminalInvocationStatus } from '../workflow-execution/workflow-control-transition-table';

export const DEFAULT_HANDOFF_CONTENT_MAX_AGE_DAYS = 30;
export const DEFAULT_HANDOFF_CONTENT_MAX_BYTES = 32 * 1024 * 1024;
const MS_PER_DAY = 86_400_000;
const UNSETTLED_HANDOFF_STATUSES: ReadonlySet<string> = new Set([
  'waiting-approval',
  'ready',
  'intent',
  'uncertain'
]);

export interface HandoffContentTombstone {
  readonly purgedAtMs: number;
  readonly reason: 'age' | 'size';
  readonly originalRecordBytes: number;
}

export interface HandoffContentRetentionPolicy {
  readonly maxAgeDays: number;
  readonly maxBytes: number;
}

export interface HandoffContentSweepResult {
  readonly scannedCount: number;
  readonly expiredByAgeCount: number;
  readonly evictedBySizeCount: number;
  readonly preservedLiveCount: number;
  readonly preservedTombstoneCount: number;
  readonly skippedMalformedCount: number;
  readonly reclaimedBytes: number;
  readonly retainedContentBytes: number;
  /** `true` when tombstoning ran but WAL truncation was deferred by a concurrent reader. */
  readonly walCheckpointPending: boolean;
}

/**
 * Attempts a non-blocking `PRAGMA wal_checkpoint(TRUNCATE)` (with `busy_timeout = 0`, restored in
 * `finally`) so zeroed freelist pages reach `schegent-state.db` and old `-wal` frames are cleared.
 * Returns `true` when checkpointing completed cleanly (or is unnecessary on read-only/`:memory:`),
 * `false` when a concurrent reader held frames open so callers can schedule a retry.
 */
export function tryTruncateHandoffWal(conn: NodeSqliteConnection): boolean {
  if (conn.isClosed() || conn.isReadOnly || conn.databasePath === ':memory:') {
    return true;
  }
  const restoreMs = conn.verifiedPragmas.busyTimeoutMs;
  try {
    conn.exec('PRAGMA busy_timeout = 0');
    const row = conn.get<{ readonly busy: number; readonly log: number; readonly checkpointed: number }>(
      'PRAGMA wal_checkpoint(TRUNCATE)'
    );
    return row !== undefined && Number(row.busy) === 0 && Number(row.checkpointed) >= Number(row.log);
  } catch {
    return false;
  } finally {
    try {
      conn.exec(`PRAGMA busy_timeout = ${restoreMs}`);
    } catch {
      // Ignore busy_timeout restore failure on closed/faulted connection.
    }
  }
}

interface RawRow {
  readonly handoff_id: string;
  readonly run_id: string;
  readonly status: string;
  readonly record_json: string;
  readonly record_bytes: number;
  readonly created_at_ms: number;
  readonly updated_at_ms: number;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isLiveConnectedRunObject(
  parsed: unknown,
  activeFeatureIds?: ReadonlySet<string>
): boolean {
  if (!isPlainObject(parsed)) {
    return true;
  }
  const connected = parsed;
  if (connected.pendingHandoff !== undefined && connected.pendingHandoff !== null) {
    return true;
  }
  const invocations = connected.invocations;
  if (invocations !== undefined) {
    if (!isPlainObject(invocations)) {
      return true;
    }
    const frames = Object.values(invocations);
    if (frames.length === 0) {
      return true;
    }
    for (const rawFrame of frames) {
      if (!isPlainObject(rawFrame)) {
        return true;
      }
      if (
        typeof rawFrame.status !== 'string' ||
        !isTerminalInvocationStatus(rawFrame.status as Parameters<typeof isTerminalInvocationStatus>[0])
      ) {
        return true;
      }
      if (rawFrame.pendingHandoff !== undefined && rawFrame.pendingHandoff !== null) {
        return true;
      }
      const attemptsByNodeId = rawFrame.attemptsByNodeId;
      if (attemptsByNodeId !== undefined) {
        if (!isPlainObject(attemptsByNodeId)) {
          return true;
        }
        for (const attempts of Object.values(attemptsByNodeId)) {
          if (!Array.isArray(attempts)) return true;
          for (const attempt of attempts) {
            const st = (attempt as { readonly status?: unknown } | null)?.status;
            if (st === 'pending' || st === 'pending-dispatch' || st === 'in-flight' || st === 'paused') {
              return true;
            }
          }
        }
      }
    }
    return false;
  }

  // Composable run missing `invocations` fails closed.
  if (connected.frozenClosure !== undefined) {
    return true;
  }
  // Legacy pipeline-node ConnectedWorkflowRun (`createConnectedRunSnapshot`): validate structural
  // integrity (`nodes`, `graph`, `pipelines`, `decisions`) and treat as live only if any child
  // attempt's `queueItemId` is active.
  if (
    !isPlainObject(connected.nodes) ||
    !isPlainObject(connected.graph) ||
    !isPlainObject(connected.pipelines) ||
    !Array.isArray(connected.decisions)
  ) {
    return true;
  }
  const nodeEntries = Object.values(connected.nodes);
  if (nodeEntries.length === 0) {
    return true;
  }
  for (const node of nodeEntries) {
    if (!isPlainObject(node) || !Array.isArray(node.attempts)) {
      return true;
    }
    for (const attempt of node.attempts) {
      if (!isPlainObject(attempt) || typeof attempt.queueItemId !== 'string' || attempt.queueItemId.length === 0) {
        return true;
      }
      if (activeFeatureIds?.has(attempt.queueItemId) === true) {
        return true;
      }
    }
  }
  return false;
}

export function isLiveConnectedRunPayload(
  payloadJson: string,
  activeFeatureIds?: ReadonlySet<string>
): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(payloadJson);
  } catch {
    // Fail closed: unreadable connected-run payload is treated as live so its handoffs are spared.
    return true;
  }
  return isLiveConnectedRunObject(parsed, activeFeatureIds);
}

function querySqliteLiveAndTerminalRuns(
  conn: NodeSqliteConnection,
  candidateRunIds: readonly string[]
): {
  readonly liveRunIds: ReadonlySet<string>;
  readonly terminalRunIds: ReadonlySet<string>;
} {
  const liveRunIds = new Set<string>();
  const terminalRunIds = new Set<string>();
  if (candidateRunIds.length === 0) {
    return { liveRunIds, terminalRunIds };
  }
  const CHUNK = 500;
  const safeQueryIds = (sql: string, target: Set<string>, params: readonly string[] = []): void => {
    try {
      for (const row of conn.all<{ readonly id: string }>(sql, ...params)) {
        if (typeof row.id === 'string' && row.id.length > 0) target.add(row.id);
      }
    } catch {
      // Optional table on partial/older schemas; caller-supplied live set still applies.
    }
  };
  for (let offset = 0; offset < candidateRunIds.length; offset += CHUNK) {
    const slice = candidateRunIds.slice(offset, offset + CHUNK);
    const placeholders = slice.map(() => '?').join(', ');
    safeQueryIds(
      `SELECT run_id AS id FROM runs WHERE run_id IN (${placeholders}) AND status NOT IN ('succeeded', 'failed', 'cancelled', 'aborted')`,
      liveRunIds,
      slice
    );
    safeQueryIds(
      `SELECT run_id AS id FROM runs WHERE run_id IN (${placeholders}) AND status IN ('succeeded', 'failed', 'cancelled', 'aborted')`,
      terminalRunIds,
      slice
    );
    safeQueryIds(
      `SELECT run_id AS id FROM operational_runs WHERE run_id IN (${placeholders}) AND status NOT IN ('completed', 'failed', 'canceled')`,
      liveRunIds,
      slice
    );
    safeQueryIds(
      `SELECT run_id AS id FROM operational_runs WHERE run_id IN (${placeholders}) AND status IN ('completed', 'failed', 'canceled')`,
      terminalRunIds,
      slice
    );
  }
  let activeFeatureIds: Set<string> | undefined;
  const loadActiveFeatureIds = (): ReadonlySet<string> => {
    if (activeFeatureIds !== undefined) return activeFeatureIds;
    activeFeatureIds = new Set<string>();
    safeQueryIds(
      `SELECT feature_id AS id FROM operational_runs WHERE status NOT IN ('completed', 'failed', 'canceled')`,
      activeFeatureIds
    );
    safeQueryIds(
      `SELECT task_id AS id FROM operational_tasks WHERE status NOT IN ('completed', 'failed', 'canceled')`,
      activeFeatureIds
    );
    return activeFeatureIds;
  };
  try {
    for (let offset = 0; offset < candidateRunIds.length; offset += CHUNK) {
      const slice = candidateRunIds.slice(offset, offset + CHUNK);
      const placeholders = slice.map(() => '?').join(', ');
      const connectedRows = conn.all<{ readonly connected_run_id: string; readonly payload_json: string }>(
        `SELECT connected_run_id, payload_json FROM operational_connected_runs WHERE connected_run_id IN (${placeholders})`,
        ...slice
      );
      for (const row of connectedRows) {
        if (typeof row.connected_run_id !== 'string' || row.connected_run_id.length === 0) continue;
        if (isLiveConnectedRunPayload(row.payload_json, loadActiveFeatureIds())) {
          liveRunIds.add(row.connected_run_id);
        } else {
          terminalRunIds.add(row.connected_run_id);
        }
      }
    }
  } catch {
    // Table may be absent on pre-v10 snapshots.
  }
  return { liveRunIds, terminalRunIds };
}

function isAlreadyTombstoned(parsed: Record<string, unknown>): boolean {
  const tombstone = parsed.contentTombstone;
  return (
    typeof tombstone === 'object' &&
    tombstone !== null &&
    typeof (tombstone as Record<string, unknown>).purgedAtMs === 'number'
  );
}

function buildTombstonedEnvelopeJson(
  parsed: Record<string, unknown>,
  originalRecordBytes: number,
  nowMs: number,
  reason: 'age' | 'size'
): string | null {
  const rawRecord = parsed.record;
  if (typeof rawRecord !== 'object' || rawRecord === null || Array.isArray(rawRecord)) {
    return null;
  }
  const rec = rawRecord as Record<string, unknown>;
  const rawRevisions = Array.isArray(rec.revisions) ? rec.revisions : [];
  const strippedRevisions = rawRevisions.map((item) => {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) return item;
    const rev = item as Record<string, unknown>;
    return {
      ...rev,
      ...(typeof rev.serializedManifest === 'string' ? { serializedManifest: '' } : {}),
      ...(typeof rev.manifestJson === 'string' ? { manifestJson: '' } : {})
    };
  });
  const nextEnvelope: Record<string, unknown> = {
    schemaVersion: 1,
    record: {
      ...rec,
      revisions: strippedRevisions
    },
    representations: {},
    observations: {},
    laneId: typeof parsed.laneId === 'string' ? parsed.laneId : null,
    contentTombstone: {
      purgedAtMs: nowMs,
      reason,
      originalRecordBytes
    } satisfies HandoffContentTombstone
  };
  return JSON.stringify(nextEnvelope);
}

export function sweepHandoffContentRetention(
  conn: NodeSqliteConnection,
  options: {
    readonly policy: HandoffContentRetentionPolicy;
    readonly activeOrPausedRunIds: ReadonlySet<string>;
    readonly nowMs?: () => number;
  }
): HandoffContentSweepResult {
  if (conn.isClosed()) {
    return {
      scannedCount: 0,
      expiredByAgeCount: 0,
      evictedBySizeCount: 0,
      preservedLiveCount: 0,
      preservedTombstoneCount: 0,
      skippedMalformedCount: 0,
      reclaimedBytes: 0,
      retainedContentBytes: 0,
      walCheckpointPending: false
    };
  }

  const now = options.nowMs ? options.nowMs() : Date.now();
  const maxAgeDays =
    Number.isFinite(options.policy.maxAgeDays) && options.policy.maxAgeDays >= 1
      ? options.policy.maxAgeDays
      : DEFAULT_HANDOFF_CONTENT_MAX_AGE_DAYS;
  const maxBytes =
    Number.isFinite(options.policy.maxBytes) && options.policy.maxBytes >= 0
      ? options.policy.maxBytes
      : DEFAULT_HANDOFF_CONTENT_MAX_BYTES;
  const maxAgeMs = maxAgeDays * MS_PER_DAY;

  const rows = conn.all<RawRow>(
    `SELECT handoff_id, run_id, status, record_json, record_bytes, created_at_ms, updated_at_ms
       FROM phase_handoff_records
      ORDER BY updated_at_ms ASC, handoff_id ASC`
  );

  let expiredByAgeCount = 0;
  let evictedBySizeCount = 0;
  let preservedLiveCount = 0;
  let preservedTombstoneCount = 0;
  let skippedMalformedCount = 0;
  let reclaimedBytes = 0;

  if (rows.length === 0) {
    return {
      scannedCount: 0,
      expiredByAgeCount: 0,
      evictedBySizeCount: 0,
      preservedLiveCount: 0,
      preservedTombstoneCount: 0,
      skippedMalformedCount: 0,
      reclaimedBytes: 0,
      retainedContentBytes: 0,
      walCheckpointPending: false
    };
  }

  interface ParsedRow {
    readonly row: RawRow;
    readonly parsed: Record<string, unknown>;
  }
  const activeCandidates: ParsedRow[] = [];
  const candidateRunIdSet = new Set<string>();
  for (const row of rows) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.record_json);
    } catch {
      skippedMalformedCount += 1;
      continue;
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      skippedMalformedCount += 1;
      continue;
    }
    const obj = parsed as Record<string, unknown>;
    if (isAlreadyTombstoned(obj)) {
      preservedTombstoneCount += 1;
      continue;
    }
    activeCandidates.push({ row, parsed: obj });
    if (row.run_id.length > 0) candidateRunIdSet.add(row.run_id);
  }

  if (activeCandidates.length === 0) {
    return {
      scannedCount: rows.length,
      expiredByAgeCount: 0,
      evictedBySizeCount: 0,
      preservedLiveCount: 0,
      preservedTombstoneCount,
      skippedMalformedCount,
      reclaimedBytes: 0,
      retainedContentBytes: 0,
      walCheckpointPending: false
    };
  }

  const { liveRunIds: sqliteLiveRunIds, terminalRunIds: sqliteTerminalRunIds } =
    querySqliteLiveAndTerminalRuns(conn, [...candidateRunIdSet]);

  interface Candidate {
    readonly row: RawRow;
    readonly parsed: Record<string, unknown>;
    readonly live: boolean;
  }

  const survivingContent: Candidate[] = [];
  const pendingUpdates: Array<{ readonly handoffId: string; readonly json: string; readonly bytes: number; readonly reclaimed: number; readonly reason: 'age' | 'size' }> = [];

  for (const { row, parsed: obj } of activeCandidates) {
    const isUnsettledHandoff =
      UNSETTLED_HANDOFF_STATUSES.has(row.status) && !sqliteTerminalRunIds.has(row.run_id);
    const isLive =
      options.activeOrPausedRunIds.has(row.run_id) ||
      sqliteLiveRunIds.has(row.run_id) ||
      isUnsettledHandoff;
    if (isLive) {
      preservedLiveCount += 1;
      survivingContent.push({ row, parsed: obj, live: true });
      continue;
    }
    const referenceTs = Math.max(row.updated_at_ms, row.created_at_ms);
    if (now - referenceTs > maxAgeMs) {
      const nextJson = buildTombstonedEnvelopeJson(obj, row.record_bytes, now, 'age');
      if (nextJson === null) {
        skippedMalformedCount += 1;
        continue;
      }
      const nextBytes = Buffer.byteLength(nextJson, 'utf8');
      pendingUpdates.push({
        handoffId: row.handoff_id,
        json: nextJson,
        bytes: nextBytes,
        reclaimed: Math.max(0, row.record_bytes - nextBytes),
        reason: 'age'
      });
      continue;
    }
    survivingContent.push({ row, parsed: obj, live: false });
  }

  let totalContentBytes = survivingContent.reduce((sum, c) => sum + c.row.record_bytes, 0);
  // Oldest non-live rows first (`rows` is already sorted `updated_at_ms ASC, handoff_id ASC`).
  for (const candidate of survivingContent) {
    if (totalContentBytes <= maxBytes) break;
    if (candidate.live) continue;
    const nextJson = buildTombstonedEnvelopeJson(
      candidate.parsed,
      candidate.row.record_bytes,
      now,
      'size'
    );
    if (nextJson === null) {
      skippedMalformedCount += 1;
      continue;
    }
    const nextBytes = Buffer.byteLength(nextJson, 'utf8');
    pendingUpdates.push({
      handoffId: candidate.row.handoff_id,
      json: nextJson,
      bytes: nextBytes,
      reclaimed: Math.max(0, candidate.row.record_bytes - nextBytes),
      reason: 'size'
    });
    totalContentBytes -= candidate.row.record_bytes;
  }

  let walCheckpointPending = false;
  if (pendingUpdates.length > 0) {
    let prevSecureDelete = 0;
    try {
      prevSecureDelete = Number(conn.scalar('PRAGMA secure_delete') ?? 0);
      if (prevSecureDelete !== 1) {
        conn.exec('PRAGMA secure_delete = ON');
      }
    } catch {
      // Best-effort secure_delete enable; proceed with transactional tombstoning.
    }
    try {
      conn.exec('BEGIN IMMEDIATE');
      try {
        for (const update of pendingUpdates) {
          const res = conn.run(
            `UPDATE phase_handoff_records
                SET record_json = ?, record_bytes = ?
              WHERE handoff_id = ?`,
            update.json,
            update.bytes,
            update.handoffId
          );
          if (res.changes > 0) {
            reclaimedBytes += update.reclaimed;
            if (update.reason === 'age') expiredByAgeCount += 1;
            else evictedBySizeCount += 1;
          }
        }
        conn.exec('COMMIT');
      } catch (err) {
        try {
          conn.exec('ROLLBACK');
        } catch {
          // Ignore rollback failure after failed write.
        }
        throw err;
      }
      walCheckpointPending = !tryTruncateHandoffWal(conn);
    } finally {
      if (prevSecureDelete !== 1) {
        try {
          conn.exec(prevSecureDelete === 2 ? 'PRAGMA secure_delete = FAST' : 'PRAGMA secure_delete = OFF');
        } catch {
          // Ignore PRAGMA restore failure.
        }
      }
    }
  }

  return {
    scannedCount: rows.length,
    expiredByAgeCount,
    evictedBySizeCount,
    preservedLiveCount,
    preservedTombstoneCount,
    skippedMalformedCount,
    reclaimedBytes,
    retainedContentBytes: Math.max(0, totalContentBytes),
    walCheckpointPending
  };
}
