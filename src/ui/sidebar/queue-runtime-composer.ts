// Feature 092 (T092, T093, T095, US4) — compose one `QueueRuntime` per queue.
// Contract: specs/092-multi-queue-concurrency/contracts/snapshot-v4-and-drill-down.md
// Shape: specs/092-multi-queue-concurrency/data-model.md §1.4
//
// Its own module rather than more lines in `snapshot-composer.ts` because it
// answers one question the composer does not: *which queue owns the Run*. Every
// run-scoped reading the composer already computes is handed in; nothing is
// recomputed here, so there is no second place a phase list or a retry count
// could be derived differently.
//
// The ownership rule is a lookup, not an inference. Feature 093 (T051) made it
// a direct one: the Run record is keyed by queue, so the key *is* the
// attribution and there is nothing left to resolve. The scan it replaces —
// "which queue holds a row whose id matches `run.featureId`" — existed only
// because the record had no key to ask; with N Runs it would also have to be run
// N times per queue. A queue that owns no Run publishes the empty projection
// FR-053 requires: never a sibling queue's Run, and never a fabricated stand-in.

import type { FeatureRequest, QueueState } from '../../queue/feature-request';
import type { WatchdogState, WorkflowRun } from '../../state/workflow-run';
import type { RunOutputRecord } from '../../contracts/run-results';
// Feature 103 — by path, not through the contracts barrel; see the note on the
// same import in `snapshot.ts`.
import type { CatalogVersionRef } from '../../contracts/catalog-version';
import type { RunOriginRef } from '../../contracts/run-origin';
import type { QueueStartFailure } from '../../services/queue-start-failure-registry';
import { countFinishedRequests, sanitizeAndCap } from './queue-projector';
import { projectCreditPolling } from './credit-polling-projection';
import type {
  ActiveFeatureSummary,
  ActivePipelineSummary,
  DelayedRetryState,
  EffectiveLimitsProjection,
  InFlightRunProjection,
  LiveActivity,
  PhaseTile,
  QueueItem,
  QueueLifecycle,
  QueueRuntime,
  QueueSummary,
  RunLivenessProjection,
  RunProgressProjection,
  WorkflowStatus
} from './snapshot';

/**
 * Feature 093 (T051) — every run-scoped reading for one queue's Run, computed
 * by the projector and handed in whole.
 *
 * One bundle per queue replaces the eight flat fields this context carried while
 * a window had one Run. They travel together because they are one Run's
 * readings: splitting them back out would let a caller pass queue A's phases
 * beside queue B's elapsed time, which is exactly the interleaving the per-queue
 * projection exists to stop.
 */
export interface QueueRunProjection {
  readonly run: WorkflowRun;
  readonly status: WorkflowStatus;
  readonly phases: readonly PhaseTile[];
  readonly activePipeline: ActivePipelineSummary | null;
  readonly liveActivity: LiveActivity;
  /**
   * FR-R3-008 (T379) — the persisted liveness stamp, and progress against the
   * frozen total. Handed in like every other reading above rather than derived
   * here: `run-planned-total.ts` owns the plan arithmetic, and a second
   * computation at this seam is precisely how a numerator and a denominator come
   * to disagree. `null` on either means unknown.
   */
  readonly liveness: RunLivenessProjection | null;
  readonly progress: RunProgressProjection | null;
  readonly elapsedMs: number | null;
  readonly delayedRetry: DelayedRetryState;
  readonly outputs: readonly RunOutputRecord[];
  readonly activeFeature: ActiveFeatureSummary | null;
  /**
   * Feature 103 (T031, FR-003) — the two provenance readings, handed in like
   * every other one above and for the same reason: this module recomputes
   * nothing. `origin` in particular needs the connected-run map, which belongs
   * to the host, not to a composer that only knows about queues.
   *
   * Both optional. Absent means not recorded and not knowable respectively, and
   * the surface states either plainly rather than filling it in.
   */
  readonly catalogVersion?: CatalogVersionRef;
  readonly origin?: RunOriginRef;
}

export interface QueueRuntimeComposerContext {
  /** The registry read the queue projector already performed, in position order. */
  readonly summaries: readonly QueueSummary[];
  /** The Run this queue owns and its readings, or `null` when it owns none. */
  readonly runOf: (queueId: string) => QueueRunProjection | null;
  readonly lifecycleOf: (queueId: string) => QueueLifecycle;
  readonly requestsOf: (queueId: string) => readonly FeatureRequest[];
  /**
   * Feature 092 (T108, FR-057) — the queue's rows already projected to the wire
   * shape, for the Queue Detail tier to list. Handed in for the same reason
   * every run-scoped reading above is: the projection belongs to the projector,
   * and a second mapping here could disagree with the one the default queue got.
   * Optional, and an absent one publishes no rows rather than a borrowed list.
   */
  readonly rowsOf?: (queueId: string) => readonly QueueItem[];
  /**
   * Feature 187 (FR-001) — this queue's outstanding failed start, already
   * projected. Handed in projected rather than raw for the same reason `rowsOf`
   * is: the sanitizer belongs to the composer that owns it, and this module has
   * none. `projectStartFailure` below is what the caller applies.
   *
   * Optional, and an absent one publishes no report rather than a fabricated
   * absence of one — the two read the same on the wire, but only one of them is
   * a claim this module is entitled to make.
   */
  readonly startFailureOf?: (queueId: string) => QueueRuntime['startFailure'];
  /**
   * FR-R3-152 (T1632, FR-005) — this queue's own scheduled-start reading.
   * Mirrors `lifecycleOf`'s shape and call pattern exactly: not optional,
   * because every `QueueRuntime` must carry the field (unlike `rowsOf`/
   * `startFailureOf`, there is no "registry not wired" case for a value that
   * already lives on `QueueState` itself).
   */
  readonly scheduledStartOf: (queueId: string) => {
    readonly at: QueueRuntime['scheduledStartAt'];
    readonly source: QueueRuntime['scheduledStartSource'];
  };
  /**
   * FR-R4-F02 (W6 G17) — the watchdog record's last poll outcome, which is window-wide: it says
   * whether the most recent `/status` could be reached, for every Run polled with it. Optional;
   * absent reads as no poll yet.
   */
  readonly lastCreditPollOutcome?: () => WatchdogState['lastPollOutcome'];
  /** FR-R4-F02 (E3 G9) — the limits this Run runs under; absent publishes none (`null`). */
  readonly effectiveLimitsOf?: ((run: WorkflowRun) => EffectiveLimitsProjection | null) | undefined;
}

/**
 * FR-R3-152 (T1632, code review) — reads both scheduled-start fields off one
 * already-fetched `QueueState`, for a `scheduledStartOf` implementation
 * (`snapshot-composer.ts`) that would otherwise call `store.getQueue(queueId)`
 * twice just to reach its two sibling fields.
 */
export function scheduledStartFromQueueState(source: {
  readonly scheduledStartAt: QueueRuntime['scheduledStartAt'];
  readonly scheduledStartSource: QueueRuntime['scheduledStartSource'];
}): { readonly at: QueueRuntime['scheduledStartAt']; readonly source: QueueRuntime['scheduledStartSource'] } {
  return { at: source.scheduledStartAt, source: source.scheduledStartSource };
}

/**
 * Round 10 M065 — per-compose memo for queue states and position-sorted task
 * lists, keeping each queue to one `getQueue(queueId)` read and one sort per
 * snapshot while preserving `getRequestsForQueue` for unknown queue ids.
 */
export function createQueueSnapshotCache(
  getQueue: (queueId: string) => QueueState,
  getRequestsForQueue: ((queueId: string) => readonly FeatureRequest[]) | undefined,
  knownQueueIds: ReadonlySet<string> | null,
  fallbackDefaultRequests: () => readonly FeatureRequest[],
  defaultQueueId: string
): {
  readonly queueOf: (queueId: string) => QueueState;
  readonly requestsOf: (queueId: string) => readonly FeatureRequest[];
} {
  const states = new Map<string, QueueState>();
  const requests = new Map<string, readonly FeatureRequest[]>();
  const queueOf = (queueId: string): QueueState => {
    const memo = states.get(queueId);
    if (memo !== undefined) return memo;
    const state = getQueue(queueId);
    states.set(queueId, state);
    return state;
  };
  const requestsOf = (queueId: string): readonly FeatureRequest[] => {
    const memo = requests.get(queueId);
    if (memo !== undefined) return memo;
    const list = knownQueueIds?.has(queueId)
      ? queueOf(queueId).requests.slice().sort((a, b) => a.position - b.position)
      : getRequestsForQueue?.(queueId) ?? (queueId === defaultQueueId ? fallbackDefaultRequests() : []);
    requests.set(queueId, list);
    return list;
  };
  return { queueOf, requestsOf };
}

/**
 * Feature 187 (FR-002) — one queue's failed start, as the sidebar reads it.
 *
 * `undefined` (no registry wired) and `null` (a registry holding no report)
 * project the same way, because the surface says the same thing about both:
 * nothing to report. The distinction matters upstream, not here.
 *
 * `summary` goes through the same `sanitizeAndCap` as `pausedReason` and
 * `lastErrorSummary`. This message is the one in the feature that comes straight
 * off a driver's `Error`, so it is the likeliest to name a path on the
 * operator's disk; there is exactly one function in the projection allowed to
 * decide what error text reaches the wire, and this is not a second one.
 *
 * Feature 195 (T015, FR-007, FR-008, FR-024) — a `kind: 'halted'` report goes
 * through the identical `sanitizeAndCap`, on `taskName` rather than `message`:
 * the failed task's name is operator-authored content on the same terms as
 * every other string this function already sanitizes.
 *
 * BUG-004 — `kind: 'stranded-run'` carries no operator-authored string at all:
 * a run id and a phase id, both host-generated. It is projected here anyway,
 * beside the other two, because this is the one function allowed to decide what
 * of a report reaches the wire — a producer that shipped its own fields around
 * this seam would be the second such decision, and the next one after it would
 * carry a message.
 */
export function projectStartFailure(
  raw: QueueStartFailure | null | undefined,
  sanitize: (value: string) => string
): QueueRuntime['startFailure'] {
  if (raw === null || raw === undefined) return null;
  if (raw.kind === 'halted') {
    return Object.freeze({
      kind: 'halted',
      taskId: raw.taskId,
      // FR-008 requires a name; falling back to the id (never sanitized away,
      // since it never came from the operator) keeps that guarantee on the
      // pathological path where sanitizing the description empties it.
      taskName: sanitizeAndCap(raw.taskName, sanitize) ?? raw.taskId,
      at: new Date(raw.at).toISOString()
    });
  }
  if (raw.kind === 'stranded-run') {
    return Object.freeze({
      kind: 'stranded-run',
      runId: raw.runId,
      phase: raw.phase,
      at: new Date(raw.at).toISOString()
    });
  }
  if (raw.kind === 'workflow-blocked') {
    return Object.freeze({
      kind: 'workflow-blocked',
      rootRunId: raw.rootRunId,
      reason: raw.reason,
      zeroMemberRows: raw.zeroMemberRows,
      at: new Date(raw.at).toISOString()
    });
  }
  return Object.freeze({
    kind: 'admission',
    admission: raw.admission,
    at: new Date(raw.at).toISOString(),
    summary: sanitizeAndCap(raw.message, sanitize)
  });
}

/**
 * The empty projection of FR-053, spelled once. A queue that owns no Run is not
 * a queue with a partially-filled Run — every run-scoped field is absent or
 * empty together, so no consumer can read one of them as live while the rest
 * say idle.
 */
function emptyRuntime(
  summary: QueueSummary,
  lifecycle: QueueLifecycle,
  pendingCount: number,
  tasks: readonly QueueItem[],
  finishedCounts: NonNullable<QueueRuntime['finishedCounts']>,
  // Feature 187 — a report survives here and nowhere else. Every other field on
  // this shape is empty because the queue owns no Run; the failed start is the
  // one fact about a queue that owns no Run *because* the start failed, so
  // emptying it with the rest would erase exactly the case FR-001 is about.
  startFailure: QueueRuntime['startFailure'],
  // FR-R3-152 (T1632) — likewise survives an empty Run projection: a queue's
  // scheduled start is a fact about the queue, not about a Run it may or may
  // not own (an idle-pending queue owns none by construction).
  scheduledStart: { readonly at: QueueRuntime['scheduledStartAt']; readonly source: QueueRuntime['scheduledStartSource'] }
): QueueRuntime {
  return Object.freeze({
    queueId: summary.id,
    name: summary.name,
    position: summary.position,
    lifecycle,
    inFlightRun: null,
    phases: Object.freeze([]) as readonly PhaseTile[],
    phaseOverrides: Object.freeze([]) as QueueRuntime['phaseOverrides'],
    manualPause: null,
    phaseBreakpoints: Object.freeze([]) as QueueRuntime['phaseBreakpoints'],
    startFailure,
    pendingCount,
    tasks,
    finishedCounts,
    scheduledStartAt: scheduledStart.at,
    scheduledStartSource: scheduledStart.source
  });
}

function projectInFlightRun(
  projection: QueueRunProjection,
  lastCreditPollOutcome: WatchdogState['lastPollOutcome'],
  effectiveLimits: EffectiveLimitsProjection | null
): InFlightRunProjection {
  return Object.freeze({
    runId: projection.run.id,
    status: projection.status,
    feature: projection.activeFeature,
    pipeline: projection.activePipeline,
    elapsedMs: projection.elapsedMs,
    liveActivity: projection.liveActivity,
    liveness: projection.liveness,
    progress: projection.progress,
    delayedRetry: projection.delayedRetry,
    resumeTargetPhaseId: projection.run.resumeTargetPhaseId ?? null,
    outputs: Object.freeze(projection.outputs.slice()),
    // Feature 103 (T031, FR-003) — spread rather than assigned, so an unknown
    // provenance is an absent key on the wire and never `undefined` as a value.
    // The webview distinguishes the two: absent renders as a stated absence.
    ...(projection.catalogVersion !== undefined
      ? { catalogVersion: projection.catalogVersion }
      : {}),
    ...(projection.origin !== undefined ? { origin: projection.origin } : {}),
    creditPolling: projectCreditPolling(projection.run, lastCreditPollOutcome),
    effectiveLimits
  });
}

function projectManualPause(run: WorkflowRun): QueueRuntime['manualPause'] {
  // The pair moves together or not at all. A cause without a timestamp was
  // representable in v3 and meant nothing; here it is unrepresentable.
  if (run.manualPauseAt === null || run.manualPauseAt === undefined) return null;
  if (run.manualPauseCause === null || run.manualPauseCause === undefined) return null;
  return Object.freeze({
    at: new Date(run.manualPauseAt).toISOString(),
    cause: run.manualPauseCause
  });
}

function projectBreakpoints(run: WorkflowRun): QueueRuntime['phaseBreakpoints'] {
  return Object.freeze(
    [...(run.phaseBreakpoints ?? [])]
      .sort((a, b) => a.setAt - b.setAt)
      .map((breakpoint) =>
        Object.freeze({
          phaseId: breakpoint.phaseId,
          setAt: new Date(breakpoint.setAt).toISOString(),
          actor: breakpoint.actor
        })
      )
  );
}

export function composeQueueRuntimes(ctx: QueueRuntimeComposerContext): readonly QueueRuntime[] {
  return Object.freeze(
    ctx.summaries.map((summary) => {
      const requests = ctx.requestsOf(summary.id);
      const pendingCount = requests.filter((request) => request.status === 'pending').length;
      const finishedCounts = Object.freeze(countFinishedRequests(requests));
      const lifecycle = ctx.lifecycleOf(summary.id);
      const tasks = Object.freeze((ctx.rowsOf?.(summary.id) ?? []).slice());
      const startFailure = ctx.startFailureOf?.(summary.id) ?? null;
      const scheduledStart = ctx.scheduledStartOf(summary.id);
      const projection = ctx.runOf(summary.id);
      if (projection === null) {
        return emptyRuntime(
          summary,
          lifecycle,
          pendingCount,
          tasks,
          finishedCounts,
          startFailure,
          scheduledStart
        );
      }
      const run = projection.run;
      return Object.freeze({
        queueId: summary.id,
        name: summary.name,
        position: summary.position,
        lifecycle,
        inFlightRun: projectInFlightRun(
          projection,
          ctx.lastCreditPollOutcome?.() ?? null,
          ctx.effectiveLimitsOf?.(run) ?? null
        ),
        phases: Object.freeze(projection.phases.map((phase) => Object.freeze(phase))),
        phaseOverrides: Object.freeze(
          (run.phaseOverrides ?? []).map((override) =>
            Object.freeze({ phaseId: override.phaseId, action: override.action })
          )
        ),
        manualPause: projectManualPause(run),
        phaseBreakpoints: projectBreakpoints(run),
        startFailure,
        scheduledStartAt: scheduledStart.at,
        scheduledStartSource: scheduledStart.source,
        pendingCount,
        tasks,
        finishedCounts
      });
    })
  );
}
