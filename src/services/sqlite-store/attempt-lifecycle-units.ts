/**
 * Feature 349 (`FR-R10-08` `S01`) — pure SQL transaction bodies for durable
 * relational `steps` and `attempts` persistence, startup orphan reconciliation,
 * and bounded retention pruning.
 *
 * Executed inside `AtomicTransactionUnitsService.runAtomicUnit(..., fence: null)`
 * without mutating `runs.revision`, so live operational writes through
 * `SqliteOperationalBacking.updateBatch()` never conflict on CAS revisions
 * (docs/hard-rules.md rule 58).
 *
 * Zero `vscode` imports (docs/hard-rules.md rule 13).
 */

import type {
  AttemptInvocationEnrichRequest,
  AttemptInvocationEnrichResult,
  AttemptRetentionPruneRequest,
  AttemptRetentionPruneResult,
  AttemptStartRecordRequest,
  AttemptStartRecordResult,
  AttemptTerminalRecordRequest,
  AttemptTerminalRecordResult,
  OrphanedAttemptReconcileRequest,
  OrphanedAttemptReconcileResult
} from '../../contracts/sqlite-store/schema-types';
import type { NodeSqliteConnection } from './sqlite-driver';

export const ATTEMPT_LIFECYCLE_SCOPE_KIND = 'attempt-lifecycle' as const;

type StepTerminalStatus = 'succeeded' | 'failed' | 'cancelled';

function mapAttemptStatusToStepStatus(
  status: AttemptTerminalRecordRequest['status']
): StepTerminalStatus {
  if (status === 'succeeded') return 'succeeded';
  if (status === 'cancelled') return 'cancelled';
  return 'failed';
}

function runExists(conn: NodeSqliteConnection, runId: string): boolean {
  const row = conn.get<{ readonly ok: number }>(`SELECT 1 AS ok FROM runs WHERE run_id = ?`, runId);
  return row !== undefined;
}

function upsertStepRow(
  conn: NodeSqliteConnection,
  params: {
    readonly runId: string;
    readonly stepId: string;
    readonly phaseId: string;
    readonly status: 'running' | StepTerminalStatus;
    readonly currentAttemptId: string;
    readonly now: number;
  }
): { readonly stepIndex: number; readonly revision: number } {
  const existing = conn.get<{ readonly step_index: number; readonly revision: number }>(
    `SELECT step_index, revision FROM steps WHERE step_id = ?`,
    params.stepId
  );
  if (existing !== undefined) {
    const nextRevision = existing.revision + 1;
    conn.run(
      `UPDATE steps
       SET status = ?, current_attempt_id = ?, revision = ?, updated_at_ms = ?
       WHERE step_id = ?`,
      params.status,
      params.currentAttemptId,
      nextRevision,
      params.now,
      params.stepId
    );
    return { stepIndex: existing.step_index, revision: nextRevision };
  }
  const maxRow = conn.get<{ readonly max_idx: number | null }>(
    `SELECT MAX(step_index) AS max_idx FROM steps WHERE run_id = ?`,
    params.runId
  );
  const stepIndex = maxRow !== undefined && maxRow.max_idx !== null ? maxRow.max_idx + 1 : 0;
  conn.run(
    `INSERT INTO steps (step_id, run_id, step_index, phase_id, status, revision, current_attempt_id, updated_at_ms)
     VALUES (?, ?, ?, ?, ?, 1, ?, ?)`,
    params.stepId,
    params.runId,
    stepIndex,
    params.phaseId,
    params.status,
    params.currentAttemptId,
    params.now
  );
  return { stepIndex, revision: 1 };
}

export function executeAttemptStartInTx(
  conn: NodeSqliteConnection,
  request: AttemptStartRecordRequest,
  now: number
): { readonly ok: true; readonly revision: number; readonly value: AttemptStartRecordResult } {
  if (!runExists(conn, request.runId)) {
    return {
      ok: true,
      revision: 1,
      value: {
        runId: request.runId,
        stepId: request.stepId,
        stepIndex: -1,
        attemptId: request.attemptId,
        attemptNumber: 0,
        skippedMissingRun: true
      }
    };
  }

  const step = upsertStepRow(conn, {
    runId: request.runId,
    stepId: request.stepId,
    phaseId: request.phaseId,
    status: 'running',
    currentAttemptId: request.attemptId,
    now
  });

  const existingAttempt = conn.get<{ readonly attempt_number: number }>(
    `SELECT attempt_number FROM attempts WHERE attempt_id = ?`,
    request.attemptId
  );
  if (existingAttempt !== undefined) {
    conn.run(
      `UPDATE attempts
       SET backend_kind = COALESCE(?, backend_kind),
           model_id = COALESCE(?, model_id),
           profile_id = COALESCE(?, profile_id),
           lane_id = COALESCE(?, lane_id)
       WHERE attempt_id = ?`,
      request.backendKind ?? null,
      request.modelId ?? null,
      request.profileId ?? null,
      request.laneId ?? null,
      request.attemptId
    );
    return {
      ok: true,
      revision: step.revision,
      value: {
        runId: request.runId,
        stepId: request.stepId,
        stepIndex: step.stepIndex,
        attemptId: request.attemptId,
        attemptNumber: existingAttempt.attempt_number,
        skippedMissingRun: false
      }
    };
  }

  const maxAttempt = conn.get<{ readonly max_num: number | null }>(
    `SELECT MAX(attempt_number) AS max_num FROM attempts WHERE step_id = ?`,
    request.stepId
  );
  const attemptNumber =
    maxAttempt !== undefined && maxAttempt.max_num !== null ? maxAttempt.max_num + 1 : 1;

  conn.run(
    `INSERT INTO attempts (
       attempt_id, run_id, step_id, attempt_number, status, exit_code,
       started_at_ms, completed_at_ms, backend_kind, model_id, profile_id,
       lane_id, failure_cause, invocation_count
     ) VALUES (?, ?, ?, ?, 'running', NULL, ?, NULL, ?, ?, ?, ?, NULL, 1)`,
    request.attemptId,
    request.runId,
    request.stepId,
    attemptNumber,
    request.startedAtMs,
    request.backendKind ?? null,
    request.modelId ?? null,
    request.profileId ?? null,
    request.laneId ?? null
  );

  return {
    ok: true,
    revision: step.revision,
    value: {
      runId: request.runId,
      stepId: request.stepId,
      stepIndex: step.stepIndex,
      attemptId: request.attemptId,
      attemptNumber,
      skippedMissingRun: false
    }
  };
}

export function executeAttemptInvocationEnrichInTx(
  conn: NodeSqliteConnection,
  request: AttemptInvocationEnrichRequest
): { readonly ok: true; readonly revision: number; readonly value: AttemptInvocationEnrichResult } {
  const existing = conn.get<{ readonly invocation_count: number }>(
    `SELECT invocation_count FROM attempts WHERE attempt_id = ?`,
    request.attemptId
  );
  if (existing === undefined) {
    return {
      ok: true,
      revision: 1,
      value: { attemptId: request.attemptId, updated: false }
    };
  }
  const nextCount =
    request.incrementInvocationCount === true
      ? existing.invocation_count + 1
      : existing.invocation_count;
  conn.run(
    `UPDATE attempts
     SET backend_kind = COALESCE(?, backend_kind),
         model_id = COALESCE(?, model_id),
         profile_id = COALESCE(?, profile_id),
         lane_id = COALESCE(?, lane_id),
         invocation_count = ?
     WHERE attempt_id = ?`,
    request.backendKind ?? null,
    request.modelId ?? null,
    request.profileId ?? null,
    request.laneId ?? null,
    nextCount,
    request.attemptId
  );
  return {
    ok: true,
    revision: nextCount,
    value: { attemptId: request.attemptId, updated: true }
  };
}

export function executeAttemptTerminalInTx(
  conn: NodeSqliteConnection,
  request: AttemptTerminalRecordRequest,
  now: number
): { readonly ok: true; readonly revision: number; readonly value: AttemptTerminalRecordResult } {
  if (!runExists(conn, request.runId)) {
    return {
      ok: true,
      revision: 1,
      value: {
        runId: request.runId,
        stepId: request.stepId,
        attemptId: request.attemptId,
        status: request.status,
        skippedMissingRun: true
      }
    };
  }

  const stepStatus = mapAttemptStatusToStepStatus(request.status);
  const step = upsertStepRow(conn, {
    runId: request.runId,
    stepId: request.stepId,
    phaseId: request.phaseId,
    status: stepStatus,
    currentAttemptId: request.attemptId,
    now
  });

  const existingAttempt = conn.get<{ readonly attempt_id: string }>(
    `SELECT attempt_id FROM attempts WHERE attempt_id = ?`,
    request.attemptId
  );
  if (existingAttempt !== undefined) {
    conn.run(
      `UPDATE attempts
       SET status = ?,
           exit_code = COALESCE(?, exit_code),
           completed_at_ms = ?,
           failure_cause = COALESCE(?, failure_cause),
           backend_kind = COALESCE(?, backend_kind),
           model_id = COALESCE(?, model_id),
           profile_id = COALESCE(?, profile_id),
           lane_id = COALESCE(?, lane_id)
       WHERE attempt_id = ?`,
      request.status,
      request.exitCode,
      request.completedAtMs,
      request.failureCause,
      request.backendKind ?? null,
      request.modelId ?? null,
      request.profileId ?? null,
      request.laneId ?? null,
      request.attemptId
    );
  } else {
    const maxAttempt = conn.get<{ readonly max_num: number | null }>(
      `SELECT MAX(attempt_number) AS max_num FROM attempts WHERE step_id = ?`,
      request.stepId
    );
    const attemptNumber =
      maxAttempt !== undefined && maxAttempt.max_num !== null ? maxAttempt.max_num + 1 : 1;
    conn.run(
      `INSERT INTO attempts (
         attempt_id, run_id, step_id, attempt_number, status, exit_code,
         started_at_ms, completed_at_ms, backend_kind, model_id, profile_id,
         lane_id, failure_cause, invocation_count
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
      request.attemptId,
      request.runId,
      request.stepId,
      attemptNumber,
      request.status,
      request.exitCode,
      request.startedAtMs,
      request.completedAtMs,
      request.backendKind ?? null,
      request.modelId ?? null,
      request.profileId ?? null,
      request.laneId ?? null,
      request.failureCause
    );
  }

  return {
    ok: true,
    revision: step.revision,
    value: {
      runId: request.runId,
      stepId: request.stepId,
      attemptId: request.attemptId,
      status: request.status,
      skippedMissingRun: false
    }
  };
}

interface RunningAttemptRow {
  readonly attempt_id: string;
  readonly run_id: string;
  readonly step_id: string;
  readonly run_status: string;
  readonly run_completed_at_ms: number | null;
}

const TERMINAL_RUN_STATUSES = new Set(['succeeded', 'failed', 'cancelled', 'aborted']);

export function executeOrphanedAttemptReconcileInTx(
  conn: NodeSqliteConnection,
  request: OrphanedAttemptReconcileRequest,
  now: number
): {
  readonly ok: true;
  readonly revision: number;
  readonly value: OrphanedAttemptReconcileResult;
} {
  const activeRunSet = new Set(request.activeRunIds);
  const targetRunSet =
    request.targetRunIds !== undefined ? new Set(request.targetRunIds) : null;

  const runningRows = conn.all<RunningAttemptRow>(
    `SELECT a.attempt_id, a.run_id, a.step_id, r.status AS run_status, r.completed_at_ms AS run_completed_at_ms
     FROM attempts a
     JOIN runs r ON r.run_id = a.run_id
     WHERE r.workspace_id = ? AND a.status = 'running'`,
    request.workspaceId
  );

  let reconciledAttempts = 0;
  let reconciledSteps = 0;
  const touchedSteps = new Set<string>();

  for (const row of runningRows) {
    if (targetRunSet !== null) {
      if (!targetRunSet.has(row.run_id)) continue;
    } else if (activeRunSet.has(row.run_id) && !TERMINAL_RUN_STATUSES.has(row.run_status)) {
      continue;
    }

    const nextAttemptStatus: 'failed' | 'cancelled' =
      request.terminalStatusOverride ??
      (row.run_status === 'cancelled' ? 'cancelled' : 'failed');
    const nextStepStatus: 'failed' | 'cancelled' = nextAttemptStatus;
    const nextCause =
      request.failureCauseOverride ??
      (nextAttemptStatus === 'cancelled' ? 'operator_canceled' : 'interrupted');
    const completedAt = row.run_completed_at_ms ?? now;

    const attRes = conn.run(
      `UPDATE attempts
       SET status = ?,
           completed_at_ms = COALESCE(completed_at_ms, ?),
           failure_cause = COALESCE(failure_cause, ?)
       WHERE attempt_id = ? AND status = 'running'`,
      nextAttemptStatus,
      completedAt,
      nextCause,
      row.attempt_id
    );
    reconciledAttempts += attRes.changes;

    if (!touchedSteps.has(row.step_id)) {
      touchedSteps.add(row.step_id);
      const stepRes = conn.run(
        `UPDATE steps
         SET status = ?, revision = revision + 1, updated_at_ms = ?
         WHERE step_id = ? AND status IN ('pending', 'running', 'waiting_gate')`,
        nextStepStatus,
        now,
        row.step_id
      );
      reconciledSteps += stepRes.changes;
    }
  }

  return {
    ok: true,
    revision: 1,
    value: { reconciledAttempts, reconciledSteps }
  };
}

interface TerminalPruneCandidateRow {
  readonly run_id: string;
  readonly completed_ts: number;
  readonly attempt_count: number;
  readonly step_count: number;
}

export function executeAttemptRetentionPruneInTx(
  conn: NodeSqliteConnection,
  request: AttemptRetentionPruneRequest
): {
  readonly ok: true;
  readonly revision: number;
  readonly value: AttemptRetentionPruneResult;
} {
  const protectedSet = new Set(request.protectedRunIds);
  const candidates = conn.all<TerminalPruneCandidateRow>(
    `SELECT r.run_id,
            COALESCE(r.completed_at_ms, r.updated_at_ms) AS completed_ts,
            COUNT(a.attempt_id) AS attempt_count,
            COUNT(DISTINCT s.step_id) AS step_count
     FROM runs r
     JOIN steps s ON s.run_id = r.run_id
     LEFT JOIN attempts a ON a.step_id = s.step_id
     WHERE r.workspace_id = ?
       AND r.status IN ('succeeded', 'failed', 'cancelled', 'aborted')
     GROUP BY r.run_id
     ORDER BY completed_ts ASC, r.run_id ASC`,
    request.workspaceId
  );

  const totalRow = conn.get<{ readonly total: number }>(
    `SELECT COUNT(*) AS total
     FROM attempts a
     JOIN runs r ON r.run_id = a.run_id
     WHERE r.workspace_id = ?`,
    request.workspaceId
  );
  let remainingAttempts = totalRow?.total ?? 0;
  let prunedSteps = 0;
  let prunedAttempts = 0;

  for (const candidate of candidates) {
    if (protectedSet.has(candidate.run_id)) continue;
    const expiredByAge = candidate.completed_ts <= request.cutoffTimestampMs;
    const overRowCap = remainingAttempts > request.maxAttempts;
    if (!expiredByAge && !overRowCap) break;

    const deleted = conn.run(`DELETE FROM steps WHERE run_id = ?`, candidate.run_id);
    if (deleted.changes > 0) {
      prunedSteps += deleted.changes;
      prunedAttempts += candidate.attempt_count;
      remainingAttempts = Math.max(0, remainingAttempts - candidate.attempt_count);
    }
  }

  // Keep attempt-lifecycle idempotency receipts and outbox rows bounded under the same cutoff.
  conn.run(
    `DELETE FROM operation_receipts
     WHERE scope_kind = ? AND committed_at_ms <= ?`,
    ATTEMPT_LIFECYCLE_SCOPE_KIND,
    request.cutoffTimestampMs
  );
  conn.run(
    `DELETE FROM state_change_outbox
     WHERE scope_kind = ? AND created_at_ms <= ?`,
    ATTEMPT_LIFECYCLE_SCOPE_KIND,
    request.cutoffTimestampMs
  );

  return {
    ok: true,
    revision: 1,
    value: { prunedSteps, prunedAttempts }
  };
}
