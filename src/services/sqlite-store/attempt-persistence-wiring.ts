/**
 * Feature 349 (`FR-R10-08` `S01`) — live audit-stream persistence for relational
 * `steps` and `attempts` rows.
 *
 * Mirrors `usage-accounting-wiring.ts`:
 *   - Subscribes synchronously to `auditWriter` (`phase-start`, `cli-invocation`, `phase-end`)
 *     and copies only bounded metadata onto an in-memory queue (`DEFAULT_ATTEMPT_QUEUE_BOUND`).
 *   - Drains asynchronously via `setImmediate` (and synchronously on `dispose()` so same-tick
 *     teardown never drops a `phase-end` settlement) into `AtomicTransactionUnitsService`.
 *   - Supports dual-ID composable Workflow runs: writes the canonical primary `attempts` row
 *     (carrying exact `attempt_id = AuditEntry.id` matching `acp_observation_ledger`) under the
 *     parent `ConnectedWorkflowRun.connectedRunId`, plus a leaf mirror row (`attempt_id = leaf:<id>`)
 *     under the leaf `WorkflowRun.id` so both `RunDetailTier`/`ReportingService` and
 *     `HistoryRunDetail` read real attempt records and live ACP visibility.
 *   - Reconciles orphaned non-terminal attempt rows on activation and on `onTerminalRun`.
 *
 * Never throws into the audit writer or terminal coordinator. Zero `vscode` imports.
 */

import { createHash } from 'node:crypto';
import type { AuditEntry } from '../../audit/audit-entry';
import { isFailureCause } from '../../contracts/failure-cause';
import type { IdempotencyEnvelope } from '../../contracts/sqlite-store/schema-types';
import { lookupRecord } from '../../lib/operational-value-helpers';
import { historyErrorCode } from '../history/error-code';
import { ATTEMPT_LIFECYCLE_SCOPE_KIND } from './attempt-lifecycle-units';
import type { AtomicTransactionUnitsService } from './transaction-units';

export const DEFAULT_ATTEMPT_QUEUE_BOUND = 256;
export const DEFAULT_ATTEMPT_RETENTION_MAX_AGE_DAYS = 90;
export const DEFAULT_ATTEMPT_RETENTION_MAX_ROWS = 100_000;
const MAX_CORRELATOR_ENTRIES = 512;
const LOG_MESSAGE = 'attempt-persistence: wiring failure';

export interface AttemptWiringDisposable {
  dispose(): void;
}

export interface AttemptPersistenceLogger {
  warn(message: string, context?: Record<string, unknown>): void;
}

export interface ConnectedRunAttemptContext {
  readonly connectedRunId: string;
  readonly invocationId: string;
  readonly nodeId: string;
  readonly attemptIndex: number;
}

export interface AttemptRunContext {
  readonly leafRunId: string;
  readonly laneId: string | null;
  readonly connected: ConnectedRunAttemptContext | null;
}

export interface AttemptStoreReaderLike {
  getRunMap(): Readonly<
    Record<
      string,
      {
        readonly id: string;
        readonly featureId?: string | undefined;
        readonly status?: string | undefined;
        readonly laneId?: string | undefined;
      }
    >
  >;
  getConnectedRuns(): Readonly<
    Record<
      string,
      {
        readonly connectedRunId: string;
        readonly invocations?: Readonly<
          Record<
            string,
            {
              readonly invocationId: string;
              readonly parentInvocationId: string | null;
              readonly status: string;
              readonly attemptsByNodeId: Readonly<
                Record<string, readonly { readonly queueItemId?: string | undefined }[]>
              >;
            }
          >
        >;
      }
    >
  >;
  getRequest?(id: string):
    | {
        readonly workflowOccurrence?:
          | {
              readonly rootRunId?: string | undefined;
              readonly invocationId?: string | undefined;
            }
          | null
          | undefined;
      }
    | null
    | undefined;
  getConnectedRun?(id: string):
    | ReturnType<AttemptStoreReaderLike['getConnectedRuns']>[string]
    | null
    | undefined;
}

const TERMINAL_STATUS_STRINGS = new Set(['completed', 'succeeded', 'failed', 'canceled', 'cancelled', 'aborted']);

/**
 * Pure store-backed run context resolver (zero `vscode` imports) mapping a leaf `WorkflowRun.id`
 * to its lane and optional parent `ConnectedWorkflowRun` invocation frame.
 */
export function createStoreAttemptRunContextResolver(
  store: AttemptStoreReaderLike,
  resolveLaneId?: (runId: string) => string | null
): {
  readonly resolveRunContext: (leafRunId: string) => AttemptRunContext;
  readonly isConnectedRunTerminal: (connectedRunId: string) => boolean;
  readonly collectActiveRunIds: () => readonly string[];
} {
  const resolveRunContext = (leafRunId: string): AttemptRunContext => {
    const runMap = store.getRunMap();
    const leafRun = Object.values(runMap).find((r) => r.id === leafRunId);
    const featureId = leafRun?.featureId;
    const laneId = leafRun?.laneId ?? resolveLaneId?.(leafRunId) ?? null;

    let connected: ConnectedRunAttemptContext | null = null;
    if (typeof featureId === 'string' && featureId.length > 0) {
      const findInFrame = (
        connectedRunId: string,
        frame: NonNullable<
          ReturnType<AttemptStoreReaderLike['getConnectedRuns']>[string]['invocations']
        >[string]
      ): ConnectedRunAttemptContext | null => {
        for (const [nodeId, attempts] of Object.entries(frame.attemptsByNodeId)) {
          const idx = attempts.findIndex((att) => att.queueItemId === featureId);
          if (idx >= 0) {
            return {
              connectedRunId,
              invocationId: frame.invocationId,
              nodeId,
              attemptIndex: idx
            };
          }
        }
        return null;
      };

      const occ = store.getRequest?.(featureId)?.workflowOccurrence;
      if (typeof occ?.rootRunId === 'string' && occ.rootRunId.length > 0) {
        const directRun =
          store.getConnectedRun !== undefined
            ? store.getConnectedRun(occ.rootRunId)
            : lookupRecord(store.getConnectedRuns(), occ.rootRunId);
        if (directRun?.invocations !== undefined) {
          if (typeof occ.invocationId === 'string') {
            const targetFrame = lookupRecord(directRun.invocations, occ.invocationId);
            if (targetFrame !== undefined) {
              connected = findInFrame(directRun.connectedRunId, targetFrame);
            }
          }
          if (connected === null) {
            for (const frame of Object.values(directRun.invocations)) {
              connected = findInFrame(directRun.connectedRunId, frame);
              if (connected !== null) break;
            }
          }
        }
      }

      if (connected === null) {
        const connectedRuns = store.getConnectedRuns();
        outer: for (const wfRun of Object.values(connectedRuns)) {
          if (wfRun.invocations === undefined) continue;
          for (const frame of Object.values(wfRun.invocations)) {
            const found = findInFrame(wfRun.connectedRunId, frame);
            if (found !== null) {
              connected = found;
              break outer;
            }
          }
        }
      }
    }
    return { leafRunId, laneId, connected };
  };

  const isConnectedRunTerminal = (connectedRunId: string): boolean => {
    const connectedRuns = store.getConnectedRuns();
    if (!Object.hasOwn(connectedRuns, connectedRunId)) return false;
    const wfRun = connectedRuns[connectedRunId];
    if (wfRun.invocations === undefined) return false;
    const root = Object.values(wfRun.invocations).find((f) => f.parentInvocationId === null);
    return root !== undefined && TERMINAL_STATUS_STRINGS.has(root.status);
  };

  const collectActiveRunIds = (): readonly string[] => {
    const active = new Set<string>();
    for (const run of Object.values(store.getRunMap())) {
      if (run.status === undefined || !TERMINAL_STATUS_STRINGS.has(run.status)) {
        active.add(run.id);
      }
    }
    for (const wfRun of Object.values(store.getConnectedRuns())) {
      if (wfRun.invocations === undefined) continue;
      const root = Object.values(wfRun.invocations).find((f) => f.parentInvocationId === null);
      if (root === undefined || !TERMINAL_STATUS_STRINGS.has(root.status)) {
        active.add(wfRun.connectedRunId);
      }
    }
    return [...active];
  };

  return { resolveRunContext, isConnectedRunTerminal, collectActiveRunIds };
}

/**
 * Convenience factory used by `sqlite-cutover-wiring.ts`: wires `createAttemptPersistenceWiring`
 * with store-backed run context resolution and reconciles orphaned non-terminal attempts immediately.
 */
export function wireAndReconcileStoreAttemptPersistence(input: {
  readonly scopeId: string;
  readonly store: AttemptStoreReaderLike;
  readonly transactions: AtomicTransactionUnitsService;
  readonly auditWriter: { subscribe(listener: (entry: AuditEntry) => void): AttemptWiringDisposable };
  readonly subscriptions: { push(disposable: AttemptWiringDisposable): void };
  readonly resolveLaneId?: (runId: string) => string | null;
  readonly logger: AttemptPersistenceLogger;
}): AttemptPersistenceWiring {
  const ctx = createStoreAttemptRunContextResolver(input.store, input.resolveLaneId);
  const wiring = createAttemptPersistenceWiring({
    scopeId: input.scopeId,
    transactions: input.transactions,
    auditWriter: input.auditWriter,
    subscriptions: input.subscriptions,
    resolveRunContext: ctx.resolveRunContext,
    isConnectedRunTerminal: ctx.isConnectedRunTerminal,
    logger: input.logger
  });
  wiring.reconcileOrphanedAttempts(ctx.collectActiveRunIds());
  return wiring;
}

export interface AttemptTerminalRunSummary {
  readonly runId: string;
  readonly status: string;
  readonly endedAtMs: number | null;
}

export interface AttemptPersistenceWiringInput {
  readonly scopeId: string;
  readonly transactions: AtomicTransactionUnitsService;
  readonly auditWriter: { subscribe(listener: (entry: AuditEntry) => void): AttemptWiringDisposable };
  readonly subscriptions: { push(disposable: AttemptWiringDisposable): void };
  readonly resolveRunContext: (leafRunId: string) => AttemptRunContext;
  readonly isConnectedRunTerminal?: ((connectedRunId: string) => boolean) | undefined;
  readonly logger: AttemptPersistenceLogger;
  readonly queueBound?: number | undefined;
  readonly schedule?: ((drain: () => void) => void) | undefined;
  readonly nowMs?: (() => number) | undefined;
}

export interface AttemptPersistenceWiring {
  onTerminalRun(summary: AttemptTerminalRunSummary): void;
  reconcileOrphanedAttempts(activeRunIds: readonly string[]): void;
  flush(): void;
  dispose(): void;
}

interface AttemptTarget {
  readonly runId: string;
  readonly stepId: string;
  readonly attemptId: string;
}

interface RememberedAttempt {
  readonly attemptId: string;
  readonly runId: string;
  readonly phaseId: string;
  readonly startedAtMs: number;
  readonly context: AttemptRunContext;
  readonly targets: readonly AttemptTarget[];
  backendKind: string | null;
  modelId: string | null;
  profileId: string | null;
  invocationCount: number;
}

type QueuedItem =
  | {
      readonly kind: 'start';
      readonly targets: readonly AttemptTarget[];
      readonly phaseId: string;
      readonly startedAtMs: number;
      readonly backendKind: string | null;
      readonly modelId: string | null;
      readonly profileId: string | null;
      readonly laneId: string | null;
    }
  | {
      readonly kind: 'enrich';
      readonly attemptIds: readonly string[];
      readonly backendKind: string | null;
      readonly modelId: string | null;
      readonly profileId: string | null;
      readonly laneId: string | null;
      readonly incrementInvocationCount: boolean;
      readonly seq: number;
    }
  | {
      readonly kind: 'terminal';
      readonly targets: readonly AttemptTarget[];
      readonly phaseId: string;
      readonly status: 'succeeded' | 'failed' | 'cancelled' | 'timed_out';
      readonly exitCode: number | null;
      readonly startedAtMs: number;
      readonly completedAtMs: number;
      readonly failureCause: string | null;
      readonly backendKind: string | null;
      readonly modelId: string | null;
      readonly profileId: string | null;
      readonly laneId: string | null;
    }
  | {
      readonly kind: 'reconcile-terminal-run';
      readonly targetRunIds: readonly string[];
      readonly terminalStatusOverride: 'failed' | 'cancelled';
      readonly failureCauseOverride: string;
      readonly seq: number;
    };

function boundedStr(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim().slice(0, 160) : null;
}

function parseTimestampMs(iso: unknown, fallbackMs: number): number {
  if (typeof iso === 'string' && iso.length > 0) {
    const parsed = Date.parse(iso);
    if (Number.isFinite(parsed) && parsed > 0) return Math.trunc(parsed);
  }
  return fallbackMs;
}

function readExitCode(payload: Readonly<Record<string, unknown>>): number | null {
  const direct = payload.exitCode;
  if (typeof direct === 'number' && Number.isSafeInteger(direct)) return direct;
  const metrics = payload.metrics;
  if (metrics !== null && typeof metrics === 'object' && !Array.isArray(metrics)) {
    const nested = (metrics as Record<string, unknown>).exitCode;
    if (typeof nested === 'number' && Number.isSafeInteger(nested)) return nested;
  }
  return null;
}

function mapPhaseEndStatus(outcome: unknown): 'succeeded' | 'failed' | 'cancelled' | 'timed_out' {
  switch (outcome) {
    case 'clean':
    case 'issues_remain':
      return 'succeeded';
    case 'timeout':
    case 'deadline':
      return 'timed_out';
    case 'skipped':
      return 'cancelled';
    default:
      return 'failed';
  }
}

function mapFailureCause(
  payload: Readonly<Record<string, unknown>>,
  status: 'succeeded' | 'failed' | 'cancelled' | 'timed_out'
): string | null {
  if (status === 'succeeded') return null;
  const term = boundedStr(payload.terminationReason);
  if (term !== null && isFailureCause(term)) return term;
  const cause = boundedStr(payload.cause);
  if (cause !== null && isFailureCause(cause)) return cause;
  const outcome = boundedStr(payload.outcome);
  if (outcome === 'rate_limited' || outcome === 'rate-limited') return 'rate_limit';
  if (outcome === 'timeout' || outcome === 'deadline') return 'timeout';
  if (outcome === 'skipped') return 'operator_canceled';
  if (outcome === 'paused-at-breakpoint' || outcome === 'incomplete_turn') return 'interrupted';
  if (cause === 'pre_spawn_refusal') return 'pre_spawn_refusal';
  if (cause === 'cap_exhausted') return 'cap_exhausted';
  return status === 'cancelled' ? 'operator_canceled' : status === 'timed_out' ? 'timeout' : 'other';
}

function profileIdOf(backendKind: string | null): string | null {
  return backendKind !== null ? `${backendKind}-acp` : null;
}

function idempotencyFor(scopeId: string, key: string, body: unknown): IdempotencyEnvelope {
  const requestSha256 = createHash('sha256').update(JSON.stringify(body), 'utf8').digest('hex');
  return {
    scopeKind: ATTEMPT_LIFECYCLE_SCOPE_KIND,
    scopeId,
    idempotencyKey: key,
    requestSha256
  };
}

function buildTargets(
  context: AttemptRunContext,
  phaseId: string,
  iteration: number,
  attemptId: string
): readonly AttemptTarget[] {
  const leafStepId = `${context.leafRunId}:${phaseId}:iter-${iteration}`;
  if (context.connected !== null && context.connected.connectedRunId !== context.leafRunId) {
    const rootStepId = `${context.connected.invocationId}:${context.connected.nodeId}:att-${context.connected.attemptIndex}`;
    return [
      {
        runId: context.connected.connectedRunId,
        stepId: rootStepId,
        attemptId
      },
      {
        runId: context.leafRunId,
        stepId: leafStepId,
        attemptId: `leaf:${attemptId}`
      }
    ];
  }
  return [
    {
      runId: context.leafRunId,
      stepId: leafStepId,
      attemptId
    }
  ];
}

function scheduleImmediate(drain: () => void): void {
  setImmediate(drain);
}

export function createAttemptPersistenceWiring(
  input: AttemptPersistenceWiringInput
): AttemptPersistenceWiring {
  const bound = input.queueBound ?? DEFAULT_ATTEMPT_QUEUE_BOUND;
  const schedule = input.schedule ?? scheduleImmediate;
  const nowMs = input.nowMs ?? (() => Date.now());
  const queue: QueuedItem[] = [];
  const byAttemptId = new Map<string, RememberedAttempt>();
  const byRunPhaseIter = new Map<string, string>();
  const connectedByLeafRunId = new Map<string, string>();
  let drainScheduled = false;
  let disposed = false;
  let seq = 0;

  function log(operation: string, error: unknown): void {
    try {
      input.logger.warn(LOG_MESSAGE, { operation, errorCode: historyErrorCode(error) });
    } catch {
      // Never throw into audit writer or terminal coordinator.
    }
  }

  function rememberAttempt(key: string, record: RememberedAttempt): void {
    byAttemptId.delete(record.attemptId);
    byAttemptId.set(record.attemptId, record);
    byRunPhaseIter.delete(key);
    byRunPhaseIter.set(key, record.attemptId);
    if (record.context.connected !== null) {
      connectedByLeafRunId.set(record.runId, record.context.connected.connectedRunId);
      while (connectedByLeafRunId.size > MAX_CORRELATOR_ENTRIES) {
        const oldest = connectedByLeafRunId.keys().next();
        if (oldest.done === true) break;
        connectedByLeafRunId.delete(oldest.value);
      }
    }
    while (byAttemptId.size > MAX_CORRELATOR_ENTRIES) {
      const oldest = byAttemptId.keys().next();
      if (oldest.done === true) break;
      byAttemptId.delete(oldest.value);
    }
    while (byRunPhaseIter.size > MAX_CORRELATOR_ENTRIES) {
      const oldest = byRunPhaseIter.keys().next();
      if (oldest.done === true) break;
      byRunPhaseIter.delete(oldest.value);
    }
  }

  function requestDrain(): void {
    if (drainScheduled || disposed) return;
    drainScheduled = true;
    schedule(drain);
  }

  function enqueue(item: QueuedItem): void {
    if (queue.length >= bound) {
      // Preserve terminal settlement items over non-terminal enrichment if full.
      if (item.kind === 'enrich') return;
      queue.shift();
    }
    queue.push(item);
    requestDrain();
  }

  function applyItem(item: QueuedItem): void {
    try {
      if (item.kind === 'start') {
        for (const target of item.targets) {
          const payload = {
            runId: target.runId,
            stepId: target.stepId,
            phaseId: item.phaseId,
            attemptId: target.attemptId,
            startedAtMs: item.startedAtMs,
            backendKind: item.backendKind,
            modelId: item.modelId,
            profileId: item.profileId,
            laneId: item.laneId
          };
          input.transactions.recordAttemptStart({
            ...payload,
            idempotency: idempotencyFor(
              input.scopeId,
              `attempt-start:${target.runId}:${target.attemptId}`,
              payload
            )
          });
        }
        return;
      }

      if (item.kind === 'enrich') {
        for (const attemptId of item.attemptIds) {
          const payload = {
            attemptId,
            backendKind: item.backendKind,
            modelId: item.modelId,
            profileId: item.profileId,
            laneId: item.laneId,
            incrementInvocationCount: item.incrementInvocationCount
          };
          input.transactions.enrichAttemptInvocation({
            ...payload,
            idempotency: idempotencyFor(
              input.scopeId,
              `attempt-enrich:${attemptId}:${item.seq}`,
              payload
            )
          });
        }
        return;
      }

      if (item.kind === 'terminal') {
        for (const target of item.targets) {
          const payload = {
            runId: target.runId,
            stepId: target.stepId,
            phaseId: item.phaseId,
            attemptId: target.attemptId,
            status: item.status,
            exitCode: item.exitCode,
            startedAtMs: item.startedAtMs,
            completedAtMs: item.completedAtMs,
            failureCause: item.failureCause,
            backendKind: item.backendKind,
            modelId: item.modelId,
            profileId: item.profileId,
            laneId: item.laneId
          };
          input.transactions.recordAttemptTerminal({
            ...payload,
            idempotency: idempotencyFor(
              input.scopeId,
              `attempt-terminal:${target.runId}:${target.attemptId}`,
              payload
            )
          });
        }
        return;
      }

      const payload = {
        workspaceId: input.scopeId,
        activeRunIds: [] as readonly string[],
        targetRunIds: item.targetRunIds,
        terminalStatusOverride: item.terminalStatusOverride,
        failureCauseOverride: item.failureCauseOverride
      };
      input.transactions.reconcileOrphanedAttempts({
        ...payload,
        idempotency: idempotencyFor(
          input.scopeId,
          `attempt-terminal-reconcile:${item.targetRunIds.join(',')}:${item.seq}`,
          payload
        )
      });
    } catch (error) {
      log(`apply:${item.kind}`, error);
    }
  }

  function drain(): void {
    drainScheduled = false;
    if (disposed) return;
    for (const item of queue.splice(0, queue.length)) {
      applyItem(item);
    }
  }

  function onAuditEntry(entry: AuditEntry): void {
    if (disposed) return;
    try {
      const key = `${entry.runId}\u0000${entry.phase}\u0000${entry.iteration}`;
      const payload = entry.payload;

      if (entry.eventType === 'phase-start') {
        const attemptId = boundedStr(entry.id) ?? `${entry.runId}:${entry.phase}:${entry.iteration}`;
        const startedAtMs = parseTimestampMs(entry.timestamp, nowMs());
        const context = input.resolveRunContext(entry.runId);
        const targets = buildTargets(context, entry.phase, entry.iteration, attemptId);
        const backendKind = boundedStr(payload.runner);
        const modelId = boundedStr(payload.modelId);
        const profileId = profileIdOf(backendKind);
        rememberAttempt(key, {
          attemptId,
          runId: entry.runId,
          phaseId: entry.phase,
          startedAtMs,
          context,
          targets,
          backendKind,
          modelId,
          profileId,
          invocationCount: 0
        });
        enqueue({
          kind: 'start',
          targets,
          phaseId: entry.phase,
          startedAtMs,
          backendKind,
          modelId,
          profileId,
          laneId: context.laneId
        });
        return;
      }

      if (entry.eventType === 'cli-invocation') {
        if (payload.operation !== undefined && payload.operation !== 'phase') return;
        const explicitId = boundedStr(payload.attemptId);
        const mappedId = explicitId ?? byRunPhaseIter.get(key) ?? null;
        if (mappedId === null) return;
        const remembered = byAttemptId.get(mappedId);
        const backendKind = boundedStr(payload.runner) ?? remembered?.backendKind ?? null;
        const modelId = boundedStr(payload.modelId) ?? remembered?.modelId ?? null;
        const profileId = profileIdOf(backendKind) ?? remembered?.profileId ?? null;
        const incrementInvocationCount = remembered !== undefined ? remembered.invocationCount >= 1 : false;
        if (remembered !== undefined) {
          remembered.backendKind = backendKind;
          remembered.modelId = modelId;
          remembered.profileId = profileId;
          remembered.invocationCount += 1;
        }
        seq += 1;
        enqueue({
          kind: 'enrich',
          attemptIds:
            remembered !== undefined
              ? remembered.targets.map((t) => t.attemptId)
              : [mappedId],
          backendKind,
          modelId,
          profileId,
          laneId: remembered?.context.laneId ?? null,
          incrementInvocationCount,
          seq
        });
        return;
      }

      if (entry.eventType === 'phase-end') {
        const explicitId = boundedStr(payload.attemptId);
        const mappedId = explicitId ?? byRunPhaseIter.get(key) ?? `${entry.runId}:${entry.phase}:${entry.iteration}`;
        const remembered = byAttemptId.get(mappedId);
        byRunPhaseIter.delete(key);
        if (remembered !== undefined) byAttemptId.delete(mappedId);

        const completedAtMs = parseTimestampMs(entry.timestamp, nowMs());
        const context = remembered?.context ?? input.resolveRunContext(entry.runId);
        const targets =
          remembered?.targets ?? buildTargets(context, entry.phase, entry.iteration, mappedId);
        const status = mapPhaseEndStatus(payload.outcome);
        const backendKind = boundedStr(payload.runner) ?? remembered?.backendKind ?? null;
        const modelId = boundedStr(payload.modelId) ?? remembered?.modelId ?? null;
        const profileId = profileIdOf(backendKind) ?? remembered?.profileId ?? null;
        enqueue({
          kind: 'terminal',
          targets,
          phaseId: entry.phase,
          status,
          exitCode: readExitCode(payload),
          startedAtMs: remembered?.startedAtMs ?? completedAtMs,
          completedAtMs,
          failureCause: mapFailureCause(payload, status),
          backendKind,
          modelId,
          profileId,
          laneId: context.laneId
        });
      }
    } catch (error) {
      log('onAuditEntry', error);
    }
  }

  const subscription = input.auditWriter.subscribe(onAuditEntry);

  const wiring: AttemptPersistenceWiring = {
    onTerminalRun(summary) {
      if (disposed) return;
      try {
        const isCancelled = summary.status === 'canceled' || summary.status === 'cancelled';
        const isTerminal =
          isCancelled ||
          summary.status === 'completed' ||
          summary.status === 'succeeded' ||
          summary.status === 'failed' ||
          summary.status === 'aborted';
        if (!isTerminal) return;
        const completedAtMs = nowMs();
        const terminalStatus = isCancelled ? 'cancelled' : 'failed';
        const terminalFailureCause = isCancelled ? 'operator_canceled' : 'interrupted';
        // S01: settle any in-flight remembered attempts for this leaf run across all targets
        // (including its parent connectedRunId) if the leaf terminated before emitting `phase-end`.
        for (const [attemptId, rec] of Array.from(byAttemptId.entries())) {
          if (rec.runId !== summary.runId) continue;
          byAttemptId.delete(attemptId);
          for (const [k, mapped] of Array.from(byRunPhaseIter.entries())) {
            if (mapped === attemptId) byRunPhaseIter.delete(k);
          }
          enqueue({
            kind: 'terminal',
            targets: rec.targets,
            phaseId: rec.phaseId,
            status: terminalStatus,
            exitCode: null,
            startedAtMs: rec.startedAtMs,
            completedAtMs,
            failureCause: terminalFailureCause,
            backendKind: rec.backendKind,
            modelId: rec.modelId,
            profileId: rec.profileId,
            laneId: rec.context.laneId
          });
        }
        const targets = [summary.runId];
        const parentConnected = connectedByLeafRunId.get(summary.runId);
        if (
          parentConnected !== undefined &&
          (input.isConnectedRunTerminal?.(parentConnected) ?? false)
        ) {
          targets.push(parentConnected);
        }
        seq += 1;
        enqueue({
          kind: 'reconcile-terminal-run',
          targetRunIds: targets,
          terminalStatusOverride: terminalStatus,
          failureCauseOverride: terminalFailureCause,
          seq
        });
      } catch (error) {
        log('onTerminalRun', error);
      }
    },
    reconcileOrphanedAttempts(activeRunIds) {
      if (disposed) return;
      try {
        seq += 1;
        const payload = {
          workspaceId: input.scopeId,
          activeRunIds
        };
        input.transactions.reconcileOrphanedAttempts({
          ...payload,
          idempotency: idempotencyFor(
            input.scopeId,
            `attempt-startup-reconcile:${nowMs()}:${seq}`,
            payload
          )
        });
      } catch (error) {
        log('reconcileOrphanedAttempts', error);
      }
    },
    flush() {
      drain();
    },
    dispose() {
      if (disposed) return;
      subscription.dispose();
      // Synchronously drain queued start/terminal items before marking disposed.
      drain();
      disposed = true;
      queue.length = 0;
      byAttemptId.clear();
      byRunPhaseIter.clear();
      connectedByLeafRunId.clear();
    }
  };

  input.subscriptions.push({ dispose: () => wiring.dispose() });
  return wiring;
}
