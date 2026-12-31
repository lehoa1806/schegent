// Feature 013 — Wave 7 (US7 / T092): audit-tail projection extracted from
// state-projector.ts. Pure functions only; the orchestrator owns the
// ring buffer mutation and calls `projectAuditEntry` to convert from
// the persisted audit entry shape to the tail-entry shape rendered in
// the sidebar.
//
// Feature 068 — additive extraction of `taskId`, `phaseId`, and `outcome`.
// Audit schema v3 deliberately excludes executable paths and argv; the host
// produces a metadata-only summary for CLI invocation rows.

import type { AuditEntry, AuditEventType, AuditOutcome } from '../../audit/audit-entry';
import { classifyAuditEvent } from '../../contracts/audit-events';
import { truncateLabel } from './queue-projector';
import { phaseNameOrNull } from './phase-projector';
import type { AuditCategory, AuditTailEntry } from './snapshot';

export function projectAuditEntry(entry: AuditEntry): AuditTailEntry {
  const taskId = extractTaskId(entry.payload);
  const phaseId = extractPhaseId(entry);
  const outcome = normalizeOutcome(entry.outcome);
  const runner = entry.eventType === 'phase-start' ? extractRunner(entry.payload) : undefined;
  return Object.freeze({
    id: entry.id,
    timestamp: entry.timestamp,
    phase: phaseNameOrNull(entry.phase),
    category: categorize(entry.eventType, entry.outcome),
    summary: summarize(entry),
    runId: entry.runId,
    scope: classifyAuditEvent(entry.eventType),
    ...(taskId !== undefined ? { taskId } : {}),
    ...(phaseId !== undefined ? { phaseId } : {}),
    ...(outcome !== undefined ? { outcome } : {}),
    ...(runner !== undefined ? { runner } : {})
  });
}

/**
 * Round 10 M095 — whether a projected audit-tail entry is read by any sidebar
 * or dashboard view:
 *   - System tab (`SystemAuditLog.svelte`): `scope === 'system' || category === 'cli-invocation'`
 *   - Activity Feed runner attribution (`PhaseLogFeed.svelte`): `phase-start` rows
 *
 * Undisplayed task-scoped rows stay intact in `.schegent/audit.log` on disk
 * and are filtered before the 50-row sidebar ring-buffer cap so they cannot
 * evict system events.
 */
export function isDisplayableAuditTailEntry(entry: AuditTailEntry): boolean {
  return (
    entry.scope === 'system' ||
    entry.category === 'cli-invocation' ||
    (entry.category === 'phase-transition' && entry.summary.startsWith('phase-start'))
  );
}

function extractRunner(payload: Record<string, unknown>): string | undefined {
  const value = payload.runner;
  if (typeof value === 'string' && value.length > 0) return value;
  return undefined;
}

function extractTaskId(payload: Record<string, unknown>): string | undefined {
  for (const key of ['taskId', 'taskID', 'queueItemId']) {
    const value = payload[key];
    if (typeof value === 'string' && value.length > 0) return value;
  }
  return undefined;
}

function extractPhaseId(entry: AuditEntry): string | undefined {
  const payloadPhaseId = entry.payload.phaseId;
  if (typeof payloadPhaseId === 'string' && payloadPhaseId.length > 0) return payloadPhaseId;
  const payloadPhase = entry.payload.phase;
  if (typeof payloadPhase === 'string' && payloadPhase.length > 0) return payloadPhase;
  if (typeof entry.phase === 'string') {
    return phaseNameOrNull(entry.phase) ?? undefined;
  }
  return undefined;
}

function normalizeOutcome(outcome: AuditOutcome): 'success' | 'error' | 'pending' | undefined {
  if (outcome === 'success') return 'success';
  if (outcome === 'failure') return 'error';
  return undefined;
}


function categorize(eventType: AuditEventType, outcome: AuditOutcome): AuditCategory {
  if (eventType === 'error' || outcome === 'failure') return 'error';
  if (eventType === 'warning') return 'warning';
  // Feature 211 — mapped explicitly rather than inherited. The approach record
  // carries `outcome: 'info'` because it is not a failure, and `'info'` does not
  // categorize on its own: without this line it reaches the `'system'` default
  // below and renders as housekeeping, which is the one thing the notice before
  // a wall-clock kill must not look like.
  if (eventType === 'monitor-deadline-approaching') return 'warning';
  if (eventType === 'cli-invocation') return 'cli-invocation';
  if (eventType === 'file-write') return 'file-write';
  if (eventType === 'phase-start' || eventType === 'phase-end' || eventType === 'loop-iteration') {
    return 'phase-transition';
  }
  return 'system';
}

function summarize(entry: AuditEntry): string {
  const base = `${entry.eventType} ${entry.phase}#${entry.iteration}`;
  if (entry.eventType === 'cli-invocation') {
    const runner = typeof entry.payload.runner === 'string' ? entry.payload.runner : 'backend';
    const operation = typeof entry.payload.operation === 'string'
      ? entry.payload.operation
      : 'phase';
    const permission = typeof entry.payload.permissionMode === 'string'
      ? ` · ${entry.payload.permissionMode}`
      : '';
    return truncateLabel(`${base}: ${runner} ${operation}${permission}`);
  }
  const note = typeof entry.payload?.summary === 'string' ? `: ${entry.payload.summary as string}` : '';
  return truncateLabel(`${base}${note}`);
}
