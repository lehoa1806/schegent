// GuardedRunService — single guarded entry point for run-starting and
// queue-mutating command paths (FR-006/FR-007/FR-008/FR-009/FR-010).
//
// Centralizes lock checks, primary-window detection, and validation so no
// command can bypass them. Direct calls to queue.enqueue() from command
// handlers are forbidden; all paths must delegate through this service.
//
// Feature 093 follow-up — the start-immediately surface (`startNow`, its
// controller hand-off, and its CLI/scaffolding preflights) is deleted. It had
// no non-test caller, and it modelled two patterns this project bans by name:
// a Run-scoped `lock.release()` on the window-primacy lease, and a
// `controller.running` gate of the same shape as the removed drain step 4b.
// The scaffolding preflight it carried was never reachable; the gap that
// leaves is tracked in `docs/features/bugs/`
// `no-preflight-for-missing-speckit-scaffolding.md`.
//
// See `specs/007-principal-review-remediation/contracts/guarded-run-service.md`.

import { randomUUID } from 'node:crypto';
import { decideEntry } from '../state/entry-trust-decision';
import { resolvePendingInsertIndex } from '../state/pending-insert-placement';
import type { QueueManager } from '../queue/queue-manager';
import type { SchegentWorkflowController } from '../controller/workflow-controller';
import type { WorkspaceLockManager } from '../state/lock';
import { STALENESS_THRESHOLD_MS } from '../state/lock';
import { PRIMACY_RESOURCE } from '../state/ownership-registry';
import { OWNERSHIP_VERIFY_DEADLINE_MS, readOwnershipStatusWithinDeadline } from '../state/ownership-claim';
import { systemScheduler } from '../state/lock';
import type { SanitizedLogger } from '../lib/logger';
import { describeFailure } from '../lib/errors';
import { classifyEnqueueFailure } from './enqueue-failure';
import type { AuditLogWriter } from '../audit/audit-log-writer';
import type {
  FeatureRequest,
  FeatureRequestRerun,
  QueueLifecycle,
  ScheduledStartSource,
  WorkflowOccurrenceIdentity
} from '../queue/feature-request';
import { MAX_DESCRIPTION_LENGTH } from '../queue/feature-request';
import { MAX_PENDING_TASKS_PER_QUEUE } from '../contracts/queue-feature-request-helpers';
import type { ConnectedWorkflowRun } from '../state/connected-workflow-run';
import type { AtomicComposableLaunchInput } from '../state/workspace-state-connected';
import {
  QueueMutationRejected,
  type WorkspaceStateStore
} from '../state/workspace-state';
import type { FrozenRunPlan } from '../contracts/run-request';
import type { BackendRunnerKind } from '../contracts/backend-kinds';
import type { PipelineCatalog } from '../config/pipeline-config';
import { freezeCatalogPipelineSkills } from '../config/pipeline-snapshot';
import type { ScheduledStartCoordinator } from './scheduled-start-coordinator';
import type { EnqueueStartIntent } from '../contracts/sidebar-ipc';

// Feature 065 — `scheduleOrEnqueue` accepts an optional `startIntent` to
// drive the host policy table (see contracts/sidebar-ipc.diff.md).
// The horizon limit per FR-009c.
export const SCHEDULED_START_MAX_HORIZON_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Feature 065 — typed error thrown by `scheduleOrEnqueue` when a programmatic
 * caller requests `scheduledStartAt > now + 7d`. Programmatic callers can
 * pattern-match by class to surface a user-facing rejection.
 */
export class ScheduledStartHorizonError extends Error {
  public readonly requestedScheduledStartAt: number;
  public readonly callerId?: string;
  constructor(requestedScheduledStartAt: number, callerId?: string) {
    super('scheduled-start-horizon-exceeded');
    this.name = 'ScheduledStartHorizonError';
    this.requestedScheduledStartAt = requestedScheduledStartAt;
    if (callerId !== undefined) this.callerId = callerId;
  }
}

export type GuardedVia =
  | 'command-palette'
  | 'webview'
  | 'dashboard-submit'
  | 'auto-drain'
  | 'rerun-from-history'
  | 'retry-active';

export interface GuardedScheduleRequest {
  description: string;
  scheduledAt: number;
  via: GuardedVia;
  pipelineId?: string | null;
  queueId?: string | null;
  position?: number | null;
  rerun?: FeatureRequestRerun | null;
  // Feature 065 — optional start-mode intent (additive). Omission is
  // valid; the host's policy table routes it to the chooser default or
  // the warn-level automation default. See sidebar-ipc.diff.md.
  startIntent?: EnqueueStartIntent;
  // Feature 065 — `'automation'` callers without an explicit `startIntent`
  // are detected here so the warn-level `automation-enqueue-no-start-mode`
  // audit event can carry a `callerId`. Human-facing flows pass `'human'`
  // or leave this undefined.
  callerKind?: 'human' | 'automation';
  callerId?: string;
  // Feature 087 (T042, US3, FR-029/FR-030) — a composed Pipeline run arrives
  // here already validated and frozen by `validateRunRequest()`. The service
  // does not construct, inspect, or re-expand the plan; it carries it into the
  // one durable write the enqueue performs, so the item that lands in the queue
  // is the definition the operator submitted against. Omission is valid and
  // leaves every pre-existing path byte-identical.
  runPlan?: FrozenRunPlan;
  // Spec 261 FR-009 — set by the host when this row is the next node of a Workflow
  // already on this queue, which is not new work. When no explicit `position` is
  // given, it is placed ahead of other pending rows (`placement: 'pending-head'`)
  // so no unrelated queued row starts between two `auto`-connected nodes or before
  // a control-command retry/resume. It changes nothing about whether the queue may
  // start anything: a queue held for its Start stays held, and holds this row too;
  // a paused queue stays paused, with this row waiting behind the pause. No webview
  // value reaches it: only the host's Workflow dispatchers set it.
  continuesWorkflow?: true;
  // FR-R5-F08 — optional occurrence identity for workflow-dispatched Phase attempts.
  workflowOccurrence?: WorkflowOccurrenceIdentity;
}

export interface GuardedScheduleResult {
  outcome:
    | 'enqueued'
    | 'rejected-foreign-lock'
    | 'rejected-paused'
    | 'rejected-validation'
    | 'rejected-horizon-exceeded'
    // FR-R3-136 (FR-008) — a distinct outcome, not folded into
    // `rejected-validation`. The request was well-formed; the workspace was not
    // trusted, and a caller that cannot tell those apart cannot tell the
    // operator what to do about it.
    | 'rejected-untrusted'
    // FR-R4-F05 (FR-016) — the queue state could not be read or saved. The request
    // may be fine, and nothing was committed, so it is not `rejected-validation`.
    // `reason` is always `queue-state-unavailable`.
    | 'failed-storage';
  reason?: string;
  queueItemId?: string;
  // Feature 065 — `'now'` when the host coerced or routed to `running`;
  // `'idle-pending'` when the host landed the task in `idle-pending`. A silent
  // append preserves the lifecycle it found, whichever that was.
  lifecycleAfter?: QueueLifecycle;
}

export interface GuardedRunServiceDeps {
  /**
   * FR-R3-136 (FR-008) — Workspace Trust, read fresh on every admission.
   *
   * REQUIRED, AND DELIBERATELY NOT OPTIONAL. Every other trust-shaped
   * dependency in this file is optional with a benign default, and that is the
   * wrong shape here: an omitted reader would have to default to *trusted* to
   * keep existing callers working, so the one construction site that forgot it
   * would silently admit runs in an untrusted workspace — the exact defect this
   * requirement closes, reintroduced as a default. Six test call sites and one
   * production call site is a small price for a compile error instead.
   *
   * A THUNK, NOT A BOOLEAN, for the same reason `registerGuardedCommand` takes
   * one: this service outlives the moment it was built, and
   * `onDidGrantWorkspaceTrust` can fire between construction and admission.
   */
  readonly isWorkspaceTrusted: () => boolean;
  readonly lock: WorkspaceLockManager;
  readonly queue: QueueManager;
  readonly controller: Pick<SchegentWorkflowController, 'getCatalog'>;
  readonly logger: SanitizedLogger;
  readonly audit?: Pick<AuditLogWriter, 'append'> | null;
  readonly store: Pick<
    WorkspaceStateStore,
    'getLock' | 'getQueue' | 'updateQueue' | 'runCommitClaim'
  > &
    Partial<
      Pick<
        WorkspaceStateStore,
        | 'canCommitConnectedRun'
        | 'ownership'
        | 'supportsBatchWrite'
        | 'admitComposableWorkflowLaunchAtomically'
        | 'getDefaultQueueId'
        | 'queueControlCommitClaim'
      >
    >;
  readonly clock?: () => number;
  /** Optional override for tests; production reads the catalog via the controller. */
  readonly catalogProvider?: () => PipelineCatalog;
  /** FR-R9-01 — workspace root & default backend for enqueue-time skill freezing on non-composed paths. */
  readonly workspaceRoot?: string;
  readonly defaultRunnerKind?: BackendRunnerKind;
  /** Round 10 M113 — returns offending setting key when a user spend cap is non-numeric. */
  readonly checkSpendCapConfig?: () => string | null;
  // Feature 065 — coordinator that owns the in-process scheduled-start timer.
  // Optional for backward-compat; when omitted, the policy table falls back
  // to the simpler enqueue-only behavior.
  readonly scheduledStartCoordinator?: Pick<
    ScheduledStartCoordinator,
    'arm' | 'cancel' | 'change'
  >;
}

export class GuardedRunService {
  private readonly deps: GuardedRunServiceDeps;
  private readonly clock: () => number;

  constructor(deps: GuardedRunServiceDeps) {
    this.deps = deps;
    this.clock = deps.clock ?? (() => Date.now());
  }

  public async scheduleOrEnqueue(
    req: GuardedScheduleRequest
  ): Promise<GuardedScheduleResult> {
    // FR-R3-136 (FR-008) — FIRST, before validation. This service is the single
    // admission point for every run-starting and queue-mutating path, so it
    // refuses on its own account rather than trusting that a command wrapper
    // already did: the wrapper covers the palette and the sidebar covers IPC,
    // but `scheduled-work-wiring`'s timers and the drain reach this method with
    // no wrapper above them at all.
    //
    // It shares the decision function with `registerGuardedCommand` instead of
    // re-implementing the comparison, following `judgeBackendContainment` —
    // "so both the admission check and the spawn-time check read the same
    // answer instead of each implementing it".
    const trust = this.checkWorkspaceTrust();
    if (trust) {
      await this.emitRejection('schedule', 'rejected-untrusted', trust, req.via);
      return { outcome: 'rejected-untrusted', reason: trust };
    }

    const validated = this.validateDescription(req.description);
    if (validated.kind === 'invalid') {
      await this.emitRejection('schedule', 'rejected-validation', validated.reason, req.via);
      return { outcome: 'rejected-validation', reason: validated.reason };
    }

    const rerunCheck = this.validateRerunPair(req.rerun ?? null, req.pipelineId ?? null);
    if (rerunCheck.kind === 'invalid') {
      await this.emitRejection('schedule', 'rejected-validation', rerunCheck.reason, req.via);
      return { outcome: 'rejected-validation', reason: rerunCheck.reason };
    }

    const pipelineCheck = this.validatePipelineId(req.pipelineId ?? null, req.runPlan ?? null);
    if (pipelineCheck.kind === 'invalid') {
      await this.emitRejection('schedule', 'rejected-validation', pipelineCheck.reason, req.via);
      return { outcome: 'rejected-validation', reason: pipelineCheck.reason };
    }
    const invalidSpendCap = this.deps.checkSpendCapConfig?.();
    if (invalidSpendCap) {
      const reason = `invalid-spend-cap: ${invalidSpendCap}`;
      await this.emitRejection('schedule', 'rejected-validation', reason, req.via);
      return { outcome: 'rejected-validation', reason };
    }

    const foreign = await this.checkAuthoritativePrimacy();
    if (foreign) {
      await this.emitRejection('schedule', 'rejected-foreign-lock', foreign, req.via);
      return { outcome: 'rejected-foreign-lock', reason: foreign };
    }

    // Feature 092 (T060, FR-034) — addressed. A paused sibling queue must not
    // reject a schedule aimed at a different one.
    //
    // FR-R3-011 — the pause is read off `queueLifecycle`, the single persisted
    // representation. The retired `paused` mirror is absent from every record
    // written after the v13 collapse, so reading it here admitted schedules onto
    // a paused queue rather than rejecting them.
    //
    // Spec 261 FR-007 — a Workflow's next node is exempt, because that Workflow is
    // already on the queue. Three paths reach this gate during a pause: a leaf that
    // fails with a recovery connection, a leaf finished by its own Resume, and a
    // pause landing between a leaf ending and the Workflow hearing of it. A refusal
    // would fail the Workflow over a pause, so the row waits behind the pause instead.
    const lifecycleAtAdmission = this.deps.store.getQueue(req.queueId ?? 'default').queueLifecycle;
    if (lifecycleAtAdmission === 'operator-paused' && req.continuesWorkflow !== true) {
      const reason = 'queue-paused';
      await this.emitRejection('schedule', 'rejected-paused', reason, req.via);
      return { outcome: 'rejected-paused', reason };
    }

    // Feature 065 — host policy table for the optional `startIntent`. The
    // horizon and past-coercion checks MUST run BEFORE the enqueue so a
    // rejection leaves the persisted queue state untouched (per FR-009c /
    // SC-008 — "0% of attempts over the 7-day horizon land in idle-pending").
    const policy = this.resolveStartIntentPolicy(req);
    if (policy.kind === 'rejected-horizon') {
      await this.emitHorizonRejection(req, policy.requestedScheduledStartAt);
      throw new ScheduledStartHorizonError(
        policy.requestedScheduledStartAt,
        req.callerId
      );
    }

    // FR-R4-F05 (F7) — the `try` covers the commit and nothing after it. A throw here is
    // a queue rule refusing the request (a validation outcome with its own code) or a
    // storage fault; either way the answer is a fixed code, and the exception goes to
    // the log only, through `describeFailure`.
    let feature: Awaited<ReturnType<QueueManager['enqueue']>>;
    try {
      const frozenEnqueueSkills =
        req.runPlan === undefined
          ? await freezeCatalogPipelineSkills(
              this.deps.catalogProvider?.() ?? this.deps.controller.getCatalog(),
              req.pipelineId,
              this.deps.workspaceRoot,
              this.deps.defaultRunnerKind
            )
          : undefined;
      const explicitPosition = req.position ?? undefined;
      feature = await this.deps.queue.enqueue(validated.value, {
        ...(req.pipelineId ? { pipelineId: req.pipelineId } : {}),
        ...(req.queueId ? { queueId: req.queueId } : {}),
        ...(explicitPosition !== undefined ? { position: explicitPosition } : {}),
        ...(explicitPosition === undefined && req.continuesWorkflow === true
          ? { placement: 'pending-head' as const }
          : {}),
        ...(req.rerun ? { rerun: req.rerun } : {}),
        ...(req.runPlan ? { runPlan: req.runPlan } : {}),
        ...(frozenEnqueueSkills !== undefined
          ? {
              frozenSkills: frozenEnqueueSkills.frozenSkills,
              frozenSkillsDigest: frozenEnqueueSkills.frozenSkillsDigest
            }
          : {}),
        ...(req.workflowOccurrence ? { workflowOccurrence: req.workflowOccurrence } : {})
      });
    } catch (err) {
      const failure = classifyEnqueueFailure(err);
      this.deps.logger.warn('guarded-run-service: enqueue failed', {
        outcome: failure.outcome,
        error: describeFailure(err, (value) => this.deps.logger.sanitize(value))
      });
      await this.emitRejection('schedule', failure.outcome, failure.reason, req.via);
      return { outcome: failure.outcome, reason: failure.reason };
    }
    // After the commit. The task is in the queue whatever happens next, so a failure
    // here is logged and the result is still `enqueued`: reporting a rejection for a
    // task that is in the queue would invite the operator to enqueue it twice.
    try {
      const lifecycleAfter = await this.applyStartIntentPolicy(req, policy);
      return { outcome: 'enqueued', queueItemId: feature.id, lifecycleAfter };
    } catch (err) {
      this.deps.logger.warn('guarded-run-service: start-intent step failed after the commit', {
        queueItemId: feature.id,
        error: describeFailure(err, (value) => this.deps.logger.sanitize(value))
      });
      return { outcome: 'enqueued', queueItemId: feature.id };
    }
  }

  /**
   * FR-R8-01 (01-02, 01-03) — Admit a composable Workflow launch by running all
   * `GuardedRunService` trust, validation, authoritative primacy, pause, and
   * start-intent policy checks, then committing `KEYS.controlLedger`,
   * `KEYS.connectedRuns`, and `KEYS.queue` together in one SQLite batch
   * transaction (with deterministic rollback on non-batch stores and
   * idempotency on `connectedRunId` / `workflowOccurrence`).
   */
  public async admitComposableWorkflowLaunchAtomically(input: {
    readonly req: GuardedScheduleRequest;
    readonly queueItemId?: string;
    readonly connectedRun: ConnectedWorkflowRun;
    readonly rebindConnectedRun?: AtomicComposableLaunchInput['rebindConnectedRun'];
    readonly mutateControlLedger: AtomicComposableLaunchInput['mutateControlLedger'];
  }): Promise<GuardedScheduleResult> {
    if (this.deps.store.admitComposableWorkflowLaunchAtomically === undefined) {
      return { outcome: 'failed-storage', reason: 'atomic-launch-unsupported' };
    }
    const { req } = input;
    const trust = this.checkWorkspaceTrust();
    if (trust) {
      await this.emitRejection('schedule', 'rejected-untrusted', trust, req.via);
      return { outcome: 'rejected-untrusted', reason: trust };
    }
    const validated = this.validateDescription(req.description);
    if (validated.kind === 'invalid') {
      await this.emitRejection('schedule', 'rejected-validation', validated.reason, req.via);
      return { outcome: 'rejected-validation', reason: validated.reason };
    }
    const rerunCheck = this.validateRerunPair(req.rerun ?? null, req.pipelineId ?? null);
    if (rerunCheck.kind === 'invalid') {
      await this.emitRejection('schedule', 'rejected-validation', rerunCheck.reason, req.via);
      return { outcome: 'rejected-validation', reason: rerunCheck.reason };
    }
    const pipelineCheck = this.validatePipelineId(req.pipelineId ?? null, req.runPlan ?? null);
    if (pipelineCheck.kind === 'invalid') {
      await this.emitRejection('schedule', 'rejected-validation', pipelineCheck.reason, req.via);
      return { outcome: 'rejected-validation', reason: pipelineCheck.reason };
    }
    const invalidSpendCap = this.deps.checkSpendCapConfig?.();
    if (invalidSpendCap) {
      const reason = `invalid-spend-cap: ${invalidSpendCap}`;
      await this.emitRejection('schedule', 'rejected-validation', reason, req.via);
      return { outcome: 'rejected-validation', reason };
    }
    const foreign = await this.checkAuthoritativePrimacy();
    if (foreign) {
      await this.emitRejection('schedule', 'rejected-foreign-lock', foreign, req.via);
      return { outcome: 'rejected-foreign-lock', reason: foreign };
    }
    const targetQueueId = req.queueId ?? this.deps.store.getDefaultQueueId?.() ?? 'default';
    const lifecycleAtAdmission = this.deps.store.getQueue(targetQueueId).queueLifecycle;
    if (lifecycleAtAdmission === 'operator-paused' && req.continuesWorkflow !== true) {
      const reason = 'queue-paused';
      await this.emitRejection('schedule', 'rejected-paused', reason, req.via);
      return { outcome: 'rejected-paused', reason };
    }
    const policy = this.resolveStartIntentPolicy({ ...req, queueId: targetQueueId });
    if (policy.kind === 'rejected-horizon') {
      await this.emitHorizonRejection(req, policy.requestedScheduledStartAt);
      throw new ScheduledStartHorizonError(policy.requestedScheduledStartAt, req.callerId);
    }

    const now = this.clock();
    const allocatedId = input.queueItemId ?? randomUUID();
    const preCommitSnapshot = {
      queueLifecycle: this.deps.store.getQueue(targetQueueId).queueLifecycle,
      scheduledStartAt: this.deps.store.getQueue(targetQueueId).scheduledStartAt
    };
    let outcome: Awaited<ReturnType<WorkspaceStateStore['admitComposableWorkflowLaunchAtomically']>>;
    try {
      outcome = await this.deps.store.admitComposableWorkflowLaunchAtomically({
        queueId: targetQueueId,
        connectedRun: input.connectedRun,
        ...(input.rebindConnectedRun !== undefined
          ? { rebindConnectedRun: input.rebindConnectedRun }
          : {}),
        mutateControlLedger: input.mutateControlLedger,
        mutateQueue: (queue) => {
          preCommitSnapshot.queueLifecycle = queue.queueLifecycle;
          preCommitSnapshot.scheduledStartAt = queue.scheduledStartAt;
          if (req.workflowOccurrence !== undefined) {
            const occ = req.workflowOccurrence;
            const existing = queue.requests.find(
              (r) =>
                r.status !== 'canceled' &&
                r.workflowOccurrence !== undefined &&
                r.workflowOccurrence.rootRunId === occ.rootRunId &&
                r.workflowOccurrence.invocationId === occ.invocationId &&
                r.workflowOccurrence.attemptId === occ.attemptId
            );
            if (existing !== undefined) {
              return { queue, request: existing };
            }
          }
          const pendingCount = queue.requests.filter((item) => item.status === 'pending').length;
          if (pendingCount >= MAX_PENDING_TASKS_PER_QUEUE) {
            throw new QueueMutationRejected(
              'task-cap-reached',
              `Queue ${targetQueueId} already has ${MAX_PENDING_TASKS_PER_QUEUE} pending tasks`
            );
          }
          const insertAt = resolvePendingInsertIndex(queue.requests, {
            position: req.position,
            ...(req.continuesWorkflow === true ? { placement: 'pending-head' as const } : {})
          });
          if (!Number.isInteger(insertAt) || insertAt < 0 || insertAt > queue.requests.length) {
            throw new QueueMutationRejected(
              'position-out-of-range',
              `Position must be in [0, ${queue.requests.length}] (got ${String(req.position)})`
            );
          }
          const nextRequest: FeatureRequest = {
            id: allocatedId,
            description: validated.value,
            enqueuedAt: now,
            createdAt: now,
            startedAt: null,
            updatedAt: now,
            completedAt: null,
            status: 'pending',
            queueId: targetQueueId,
            position: insertAt,
            pauseCause: null,
            runId: null,
            retryCount: 0,
            lastError: null,
            pausedReason: null,
            ...(req.pipelineId ? { pipelineId: req.pipelineId } : {}),
            ...(req.rerun ? { rerun: req.rerun } : {}),
            ...(req.runPlan ? { runPlan: req.runPlan } : {}),
            ...(req.workflowOccurrence ? { workflowOccurrence: req.workflowOccurrence } : {})
          };
          const denseIndex = new Map<string, number>();
          queue.requests
            .slice()
            .sort((a, b) => a.position - b.position)
            .forEach((item, idx) => denseIndex.set(item.id, idx));
          const shifted = queue.requests.map((item) => {
            const dense = denseIndex.get(item.id) ?? item.position;
            const repositioned = dense >= insertAt ? dense + 1 : dense;
            return repositioned === item.position
              ? item
              : { ...item, position: repositioned, updatedAt: now };
          });
          let nextLifecycle = queue.queueLifecycle;
          let nextScheduledStartAt = queue.scheduledStartAt;
          let nextScheduledStartSource = queue.scheduledStartSource;
          if (policy.kind === 'now') {
            nextLifecycle = 'running';
            nextScheduledStartAt = null;
            nextScheduledStartSource = null;
          } else if (policy.kind === 'scheduled') {
            nextLifecycle = 'idle-pending';
            nextScheduledStartAt = policy.scheduledStartAt;
            nextScheduledStartSource = policy.source;
          } else if (
            (policy.kind === 'no-intent-human' || policy.kind === 'no-intent-automation') &&
            queue.queueLifecycle !== 'idle-pending'
          ) {
            nextLifecycle = 'idle-pending';
            nextScheduledStartAt = null;
            nextScheduledStartSource = null;
          }
          return {
            queue: {
              ...queue,
              queueLifecycle: nextLifecycle,
              scheduledStartAt: nextScheduledStartAt,
              scheduledStartSource: nextScheduledStartSource,
              requests: [...shifted, nextRequest],
              updatedAt: now
            },
            request: nextRequest
          };
        }
      });
    } catch (err) {
      const failure = classifyEnqueueFailure(err);
      this.deps.logger.warn('guarded-run-service: atomic composable launch failed', {
        outcome: failure.outcome,
        error: describeFailure(err, (value) => this.deps.logger.sanitize(value))
      });
      await this.emitRejection('schedule', failure.outcome, failure.reason, req.via);
      return { outcome: failure.outcome, reason: failure.reason };
    }

    if (outcome.outcome === 'rejected') {
      const mappedOutcome =
        outcome.code === 'stale-execution-fence'
          ? ('rejected-foreign-lock' as const)
          : outcome.code === 'unknown-queue-id' ||
              outcome.code === 'task-cap-reached' ||
              outcome.code === 'position-out-of-range'
            ? ('rejected-validation' as const)
            : ('failed-storage' as const);
      await this.emitRejection('schedule', mappedOutcome, outcome.code, req.via);
      return { outcome: mappedOutcome, reason: outcome.code };
    }

    if (outcome.idempotent) {
      return {
        outcome: 'enqueued',
        queueItemId: outcome.queueItemId,
        lifecycleAfter: this.deps.store.getQueue(targetQueueId).queueLifecycle
      };
    }

    try {
      const lifecycleAfter = await this.applyPostCommitStartIntentSideEffects(
        { ...req, queueId: targetQueueId },
        policy,
        preCommitSnapshot
      );
      return { outcome: 'enqueued', queueItemId: outcome.queueItemId, lifecycleAfter };
    } catch (err) {
      this.deps.logger.warn('guarded-run-service: start-intent step failed after atomic commit', {
        queueItemId: outcome.queueItemId,
        error: describeFailure(err, (value) => this.deps.logger.sanitize(value))
      });
      return { outcome: 'enqueued', queueItemId: outcome.queueItemId };
    }
  }

  /**
   * Feature 065 (T041) — operator-restart paths invoked from
   * `CMD_START_QUEUE` when the webview provides a `startIntent`. Routes
   * one of three FR-015 affordances:
   *   - `cancel-schedule` → clear scheduledStartAt/Source, emit
   *     `scheduled-start-canceled { operator-cancel }`, lifecycle stays
   *     `idle-pending` (task preserved).
   *   - `scheduled` (change) → coordinator.change() emits canceled+armed,
   *     persisted scheduledStartAt/Source updated, lifecycle stays
   *     `idle-pending`.
   *   - `now` (convert-to-now) → cancel timer if armed, clear fields,
   *     emit `idle-pending-exited { operator-start-now }`, lifecycle
   *     becomes `running`.
   *
   * No queue mutation (enqueue) — the task is already in the queue. The
   * caller (`schegent.startQueue`) is responsible for invoking the auto-drain
   * pass after the lifecycle settles.
   */
  /**
   * Feature 065 / BUG-006 — transition the queue into `idle-pending` with
   * a system-armed scheduled-restore timestamp after the retry handler
   * exhausts retries on a rate-limit-family cause. Atomic: persists
   * `{queueLifecycle: 'idle-pending', scheduledStartAt, scheduledStartSource}`,
   * arms the coordinator, and emits both `system-pause-scheduled-restore`
   * (FR-026) and `idle-pending-entered` with `transitionReason:
   * 'retry-cap-exhausted'`. Used only by the retry handler; not exposed via
   * IPC. The caller is expected to have parsed `resetsAtMs` via
   * `extractResetTimestamp` and to have validated it is in the future and
   * within the 7-day horizon. If validation fails the caller MUST fall back
   * to `system-pause-restore-unavailable` + legacy `operator-paused`.
   *
   * FR-R3-136 — NOT trust-guarded, and that is the deliberate boundary. The two
   * methods above are admission points, reachable with nothing running; this one
   * is downstream of a run that was already admitted, and its only caller is the
   * retry handler. It returns `void`, so a refusal here could not be reported —
   * it would drop a scheduled restore the retry handler believes it arranged,
   * leaving a queue paused with no deadline and no record of why. A window that
   * has a run to recover was trusted when the run started, and trust cannot be
   * revoked mid-window (spec C1), so the case a guard would catch does not
   * arise; a guard that cannot report is worse than the absent one.
   */
  public async transitionToScheduledRestore(args: {
    scheduledStartAt: number;
    scheduledStartSource: ScheduledStartSource;
    transitionReason: 'retry-cap-exhausted';
    pauseCauseCategory: 'rate-limit';
    queueId?: string;
  }): Promise<void> {
    const queueId = args.queueId ?? 'default';
    const now = this.clock();
    const current = this.deps.store.getQueue(queueId);
    const wasIdlePending = current.queueLifecycle === 'idle-pending';
    await this.deps.store.updateQueue(
      (queue) => ({
        queue: {
          ...queue,
          queueLifecycle: 'idle-pending',
          scheduledStartAt: args.scheduledStartAt,
          scheduledStartSource: args.scheduledStartSource,
          updatedAt: now
        },
        result: undefined
      }),
      queueId,
      this.deps.store.runCommitClaim(queueId)
    );
    if (this.deps.scheduledStartCoordinator) {
      await this.deps.scheduledStartCoordinator.arm(
        queueId,
        args.scheduledStartAt,
        args.scheduledStartSource
      );
    }
    // FR-023a consistent core payload: queueId, eventType, occurredAt,
    // transitionReason. `eventType` is supplied by the audit writer;
    // `occurredAt` is filled in by `appendScheduleAudit` when omitted.
    await this.appendScheduleAudit('system-pause-scheduled-restore', {
      queueId,
      transitionReason: args.transitionReason,
      scheduledStartAt: args.scheduledStartAt,
      scheduledStartSource: args.scheduledStartSource,
      pauseCauseCategory: args.pauseCauseCategory
    });
    if (!wasIdlePending) {
      await this.appendScheduleAudit('idle-pending-entered', {
        queueId,
        scheduledStartAt: args.scheduledStartAt,
        scheduledStartSource: args.scheduledStartSource,
        transitionReason: args.transitionReason
      });
    }
  }

  /**
   * Feature 065 / BUG-006 — emit the `system-pause-restore-unavailable`
   * fallback when `extractResetTimestamp` could not parse a reset timestamp
   * or the parsed value is outside the 7-day horizon. The caller is
   * responsible for the legacy `operator-paused` lifecycle transition; this
   * method is audit-only.
   */
  public async emitSystemPauseRestoreUnavailable(args: {
    pauseCauseCategory: 'rate-limit';
    fallbackReason: 'unparseable-reset' | 'past-reset' | 'over-horizon-reset';
    queueId?: string;
  }): Promise<void> {
    const queueId = args.queueId ?? 'default';
    await this.appendScheduleAudit('system-pause-restore-unavailable', {
      queueId,
      transitionReason: 'retry-cap-exhausted',
      pauseCauseCategory: args.pauseCauseCategory,
      fallbackReason: args.fallbackReason
    });
  }

  public async applyStartQueueIntent(
    intent: { startMode: 'now' | 'scheduled' | 'cancel-schedule'; scheduledStartAt?: number; source: 'operator-restart' },
    opts: { queueId?: string } = {}
  ): Promise<{ outcome: 'applied' | 'rejected-horizon' | 'rejected-untrusted' | 'noop'; lifecycleAfter?: QueueLifecycle; requestedScheduledStartAt?: number }> {
    // FR-R3-136 (FR-008) — the second admission surface. Every branch below
    // ends in `store.updateQueue`, which is a persisted workspace write, so the
    // trust check belongs here and not only on `scheduleOrEnqueue`. The
    // `cancel-schedule` branch is included even though it only clears fields:
    // clearing a persisted deadline is still writing the workspace's state.
    const untrusted = this.checkWorkspaceTrust();
    if (untrusted) {
      await this.emitRejection('schedule', 'rejected-untrusted', untrusted, 'webview');
      return { outcome: 'rejected-untrusted' };
    }

    const queueId = opts.queueId ?? 'default';
    const current = this.deps.store.getQueue(queueId);
    const now = this.clock();
    const coordinator = this.deps.scheduledStartCoordinator;

    if (intent.startMode === 'cancel-schedule') {
      // Cancel: keep task; clear scheduled-start fields; lifecycle stays
      // idle-pending. The coordinator emits `scheduled-start-canceled`
      // with `operator-cancel`.
      if (current.scheduledStartAt === null) return { outcome: 'noop' };
      if (coordinator) {
        await coordinator.cancel(queueId, 'operator-cancel');
      }
      await this.deps.store.updateQueue((queue) => ({
        queue: {
          ...queue,
          queueLifecycle: 'idle-pending',
          scheduledStartAt: null,
          scheduledStartSource: null,
          updatedAt: now
        },
        result: undefined
      }), queueId,
        this.deps.store.queueControlCommitClaim?.(queueId, now) ??
          this.deps.store.runCommitClaim(queueId)
      );
      return { outcome: 'applied', lifecycleAfter: 'idle-pending' };
    }

    if (intent.startMode === 'scheduled') {
      const requested = intent.scheduledStartAt;
      if (typeof requested !== 'number' || !Number.isFinite(requested)) {
        return { outcome: 'noop' };
      }
      if (requested <= now) {
        // Past timestamps on the restart path collapse to convert-to-now.
        return this.applyStartQueueIntent(
          { startMode: 'now', source: 'operator-restart' },
          opts
        );
      }
      if (requested > now + SCHEDULED_START_MAX_HORIZON_MS) {
        await this.emitHorizonRejection(
          { via: 'webview' as GuardedVia, queueId } as GuardedScheduleRequest,
          requested
        );
        return { outcome: 'rejected-horizon', requestedScheduledStartAt: requested };
      }
      const source: ScheduledStartSource = 'operator-restart';
      await this.deps.store.updateQueue((queue) => ({
        queue: {
          ...queue,
          queueLifecycle: 'idle-pending',
          scheduledStartAt: requested,
          scheduledStartSource: source,
          updatedAt: now
        },
        result: undefined
      }), queueId,
        this.deps.store.queueControlCommitClaim?.(queueId, now) ??
          this.deps.store.runCommitClaim(queueId)
      );
      if (coordinator) {
        if (current.scheduledStartAt !== null) {
          await coordinator.change(queueId, requested, source);
        } else {
          await coordinator.arm(queueId, requested, source);
        }
      }
      return { outcome: 'applied', lifecycleAfter: 'idle-pending' };
    }

    // startMode === 'now' (convert-to-now)
    if (current.scheduledStartAt !== null && coordinator) {
      await coordinator.cancel(queueId, 'operator-cancel');
    }
    const wasIdlePending = current.queueLifecycle === 'idle-pending';
    await this.deps.store.updateQueue((queue) => ({
      queue: {
        ...queue,
        queueLifecycle: 'running',
        scheduledStartAt: null,
        scheduledStartSource: null,
        updatedAt: now
      },
      result: undefined
    }), queueId,
      this.deps.store.queueControlCommitClaim?.(queueId, now) ??
        this.deps.store.runCommitClaim(queueId)
    );
    if (wasIdlePending) {
      await this.appendScheduleAudit('idle-pending-exited', {
        queueId,
        exitReason: 'operator-start-now',
        scheduledStartSource: 'operator-restart',
        transitionReason: 'operator-start-now'
      });
    }
    return { outcome: 'applied', lifecycleAfter: 'running' };
  }

  /**
   * Feature 065 — pre-flight evaluation of the `startIntent` against the host
   * policy table. Pure: no state mutation, no audit emission. Returns the
   * resolved policy that `applyStartIntentPolicy` consumes after the enqueue
   * succeeds, OR a `rejected-horizon` discriminator that the caller surfaces
   * before any persisted write.
   */
  private resolveStartIntentPolicy(
    req: GuardedScheduleRequest
  ):
    | { kind: 'no-intent-human' }
    | { kind: 'no-intent-automation'; callerId?: string }
    | { kind: 'append-tail-no-chooser' }
    | { kind: 'now'; source: ScheduledStartSource; coercedFromPast: boolean; originalScheduledStartAt?: number }
    | { kind: 'scheduled'; scheduledStartAt: number; source: ScheduledStartSource }
    | { kind: 'rejected-horizon'; requestedScheduledStartAt: number } {
    // Feature 065 (T033 / FR-006) — running queue silent enqueue. A
    // queue that is already `running` ignores any `startIntent` payload
    // (chooser surfaces should not be presented in this state, but
    // defense-in-depth here too). No scheduled-start-* events are
    // emitted on this path and lifecycle is preserved.
    const currentLifecycle = this.deps.store.getQueue(req.queueId ?? 'default').queueLifecycle;
    if (currentLifecycle === 'running') {
      return { kind: 'append-tail-no-chooser' };
    }
    // Spec 261 FR-009 — a Workflow's next node, on a queue nothing holds for a Start.
    // Its last leaf finished before this row was admitted, so the queue reads
    // `active-empty`, and entering the hold here would stop the Workflow after every
    // node. The two states are listed by name so that `idle-pending` falls through:
    // that hold is the operator's to release (rules 32 and 33), and this row waits
    // behind it with everything else (still placed at `pending-head` so it starts
    // first once released).
    if (
      req.continuesWorkflow === true &&
      (currentLifecycle === 'active-empty' || currentLifecycle === 'operator-paused')
    ) {
      return { kind: 'append-tail-no-chooser' };
    }
    const intent = req.startIntent;
    if (intent === undefined) {
      if (req.callerKind === 'automation') {
        const result: { kind: 'no-intent-automation'; callerId?: string } = {
          kind: 'no-intent-automation'
        };
        if (req.callerId !== undefined) result.callerId = req.callerId;
        return result;
      }
      return { kind: 'no-intent-human' };
    }
    const source = intent.source as ScheduledStartSource;
    if (intent.startMode === 'now') {
      return { kind: 'now', source, coercedFromPast: false };
    }
    const requested = intent.scheduledStartAt;
    if (typeof requested !== 'number' || !Number.isFinite(requested)) {
      // Treat malformed timestamps as the no-intent default rather than
      // throwing — the IPC validator should have rejected them before
      // they reach this layer, so this is a defense-in-depth fallback.
      return { kind: 'no-intent-human' };
    }
    const now = this.clock();
    if (requested <= now) {
      return {
        kind: 'now',
        source,
        coercedFromPast: true,
        originalScheduledStartAt: requested
      };
    }
    if (requested > now + SCHEDULED_START_MAX_HORIZON_MS) {
      return { kind: 'rejected-horizon', requestedScheduledStartAt: requested };
    }
    return { kind: 'scheduled', scheduledStartAt: requested, source };
  }

  /**
   * Feature 065 — applies the resolved policy after a successful enqueue.
   * Mutates the persisted `QueueState` (`queueLifecycle`,
   * `scheduledStartAt`, `scheduledStartSource`) and arms the scheduled-start
   * coordinator timer when relevant. Emits the required audit events.
   * Returns the lifecycle the queue lands in.
   */
  private async applyPostCommitStartIntentSideEffects(
    req: GuardedScheduleRequest,
    policy: ReturnType<GuardedRunService['resolveStartIntentPolicy']>,
    preCommit: { readonly queueLifecycle: QueueLifecycle; readonly scheduledStartAt: number | null }
  ): Promise<QueueLifecycle> {
    if (policy.kind === 'rejected-horizon') return 'active-empty';
    const now = this.clock();
    const queueId = req.queueId ?? 'default';
    if (policy.kind === 'append-tail-no-chooser') return this.deps.store.getQueue(queueId).queueLifecycle;
    const wasIdlePending = preCommit.queueLifecycle === 'idle-pending';
    if (policy.kind === 'now') {
      if (policy.coercedFromPast && policy.originalScheduledStartAt !== undefined) {
        await this.appendScheduleAudit('scheduled-start-past-timestamp-coerced-to-now', {
          queueId, requestedScheduledStartAt: policy.originalScheduledStartAt, coercedAt: now,
          scheduledStartSource: policy.source, transitionReason: 'past-timestamp'
        });
      }
      if (wasIdlePending && preCommit.scheduledStartAt !== null && this.deps.scheduledStartCoordinator) {
        await this.deps.scheduledStartCoordinator.cancel(queueId, 'operator-cancel');
      }
      if (wasIdlePending) {
        await this.appendScheduleAudit('idle-pending-exited', {
          queueId, exitReason: 'operator-start-now', scheduledStartSource: policy.source, transitionReason: 'operator-start-now'
        });
      }
      return 'running';
    }
    if (policy.kind === 'scheduled') {
      if (this.deps.scheduledStartCoordinator) await this.deps.scheduledStartCoordinator.arm(queueId, policy.scheduledStartAt, policy.source);
      if (!wasIdlePending) {
        await this.appendScheduleAudit('idle-pending-entered', {
          queueId, scheduledStartAt: policy.scheduledStartAt, scheduledStartSource: policy.source, transitionReason: policy.source
        });
      }
      return 'idle-pending';
    }
    const reason = policy.kind === 'no-intent-human' ? 'operator-no-start-mode' : 'automation-no-start-mode';
    if (!wasIdlePending) {
      await this.appendScheduleAudit('idle-pending-entered', { queueId, scheduledStartAt: null, scheduledStartSource: null, transitionReason: reason });
    }
    if (policy.kind === 'no-intent-automation') {
      const payload: Record<string, unknown> = { queueId, transitionReason: reason };
      if (policy.callerId !== undefined) payload.callerId = policy.callerId;
      await this.appendScheduleAudit('automation-enqueue-no-start-mode', payload);
    }
    return 'idle-pending';
  }

  private async applyStartIntentPolicy(
    req: GuardedScheduleRequest,
    policy: ReturnType<GuardedRunService['resolveStartIntentPolicy']>
  ): Promise<QueueLifecycle> {
    if (policy.kind === 'rejected-horizon') {
      // Unreachable: caller rejects horizon before this method runs.
      return 'active-empty';
    }
    const now = this.clock();
    const queueId = req.queueId ?? 'default';
    const current = this.deps.store.getQueue(queueId);
    if (policy.kind === 'append-tail-no-chooser') {
      // Feature 065 (FR-006) — silent enqueue. Lifecycle is preserved; no
      // scheduledStartAt fields are touched; no scheduled-start-* /
      // idle-pending-* audit events are emitted. The task was already appended
      // to the queue via `queue.enqueue`.
      return current.queueLifecycle;
    }
    if (policy.kind === 'now') {
      if (policy.coercedFromPast && policy.originalScheduledStartAt !== undefined) {
        await this.appendScheduleAudit('scheduled-start-past-timestamp-coerced-to-now', {
          queueId,
          requestedScheduledStartAt: policy.originalScheduledStartAt,
          coercedAt: now,
          scheduledStartSource: policy.source,
          transitionReason: 'past-timestamp'
        });
      }
      const wasIdlePending = current.queueLifecycle === 'idle-pending';
      if (wasIdlePending && current.scheduledStartAt !== null && this.deps.scheduledStartCoordinator) {
        await this.deps.scheduledStartCoordinator.cancel(queueId, 'operator-cancel');
      }
      await this.deps.store.updateQueue((queue) => ({
        queue: {
          ...queue,
          queueLifecycle: 'running',
          scheduledStartAt: null,
          scheduledStartSource: null,
          updatedAt: now
        },
        result: undefined
      }), queueId,
        this.deps.store.runCommitClaim(queueId)
      );
      if (wasIdlePending) {
        await this.appendScheduleAudit('idle-pending-exited', {
          queueId,
          exitReason: 'operator-start-now',
          scheduledStartSource: policy.source,
          transitionReason: 'operator-start-now'
        });
      }
      return 'running';
    }
    if (policy.kind === 'scheduled') {
      const wasIdlePending = current.queueLifecycle === 'idle-pending';
      // If the queue was previously in idle-pending with an armed timer, the
      // arm() call on the coordinator already supersedes the prior timer; we
      // emit no extra `scheduled-start-canceled` here. The
      // change-schedule-from-restart path is owned by T042.
      await this.deps.store.updateQueue((queue) => ({
        queue: {
          ...queue,
          queueLifecycle: 'idle-pending',
          scheduledStartAt: policy.scheduledStartAt,
          scheduledStartSource: policy.source,
          updatedAt: now
        },
        result: undefined
      }), queueId,
        this.deps.store.runCommitClaim(queueId)
      );
      if (this.deps.scheduledStartCoordinator) {
        await this.deps.scheduledStartCoordinator.arm(
          queueId,
          policy.scheduledStartAt,
          policy.source
        );
      }
      if (!wasIdlePending) {
        await this.appendScheduleAudit('idle-pending-entered', {
          queueId,
          scheduledStartAt: policy.scheduledStartAt,
          scheduledStartSource: policy.source,
          transitionReason: policy.source
        });
      }
      return 'idle-pending';
    }
    if (policy.kind === 'no-intent-human') {
      const wasIdlePending = current.queueLifecycle === 'idle-pending';
      if (!wasIdlePending) {
        await this.deps.store.updateQueue((queue) => ({
          queue: {
            ...queue,
            queueLifecycle: 'idle-pending',
            scheduledStartAt: null,
            scheduledStartSource: null,
            updatedAt: now
          },
          result: undefined
        }), queueId,
          this.deps.store.runCommitClaim(queueId)
        );
        await this.appendScheduleAudit('idle-pending-entered', {
          queueId,
          scheduledStartAt: null,
          scheduledStartSource: null,
          transitionReason: 'operator-no-start-mode'
        });
      }
      return 'idle-pending';
    }
    // no-intent-automation
    const wasIdlePending = current.queueLifecycle === 'idle-pending';
    if (!wasIdlePending) {
      await this.deps.store.updateQueue((queue) => ({
        queue: {
          ...queue,
          queueLifecycle: 'idle-pending',
          scheduledStartAt: null,
          scheduledStartSource: null,
          updatedAt: now
        },
        result: undefined
      }), queueId,
        this.deps.store.runCommitClaim(queueId)
      );
      await this.appendScheduleAudit('idle-pending-entered', {
        queueId,
        scheduledStartAt: null,
        scheduledStartSource: null,
        transitionReason: 'automation-no-start-mode'
      });
    }
    const payload: Record<string, unknown> = {
      queueId,
      transitionReason: 'automation-no-start-mode'
    };
    if (policy.callerId !== undefined) payload.callerId = policy.callerId;
    await this.appendScheduleAudit('automation-enqueue-no-start-mode', payload);
    return 'idle-pending';
  }

  /**
   * Feature 065 — emit the `scheduled-start-horizon-rejected` warn-level
   * event for a programmatic over-horizon attempt. Persistence is untouched
   * so SC-008 ("0% lands in idle-pending") holds.
   */
  private async emitHorizonRejection(
    req: GuardedScheduleRequest,
    requestedScheduledStartAt: number
  ): Promise<void> {
    const queueId = req.queueId ?? 'default';
    const payload: Record<string, unknown> = {
      queueId,
      requestedScheduledStartAt,
      transitionReason: 'horizon-exceeded',
      scheduledStartSource: req.startIntent?.source ?? 'programmatic-scheduled'
    };
    if (req.callerId !== undefined) payload.callerId = req.callerId;
    await this.appendScheduleAudit('scheduled-start-horizon-rejected', payload);
  }

  private async appendScheduleAudit(
    eventType:
      | 'scheduled-start-armed'
      | 'scheduled-start-fired'
      | 'scheduled-start-canceled'
      | 'scheduled-start-superseded'
      | 'scheduled-start-horizon-rejected'
      | 'scheduled-start-past-timestamp-coerced-to-now'
      | 'idle-pending-entered'
      | 'idle-pending-exited'
      | 'automation-enqueue-no-start-mode'
      // BUG-006 / FR-026 / FR-027
      | 'system-pause-scheduled-restore'
      | 'system-pause-restore-unavailable',
    payload: Record<string, unknown>
  ): Promise<void> {
    if (!this.deps.audit) return;
    try {
      const now = this.clock();
      await this.deps.audit.append({
        runId: '',
        phase: 'scheduled-start',
        iteration: 0,
        eventType,
        outcome: 'info',
        payload: { ...payload, occurredAt: payload.occurredAt ?? now }
      });
    } catch (err) {
      this.deps.logger.warn(
        `guarded-run-service: schedule audit append failed (${eventType}): ${(err as Error).message}`
      );
    }
  }

  // --- helpers --------------------------------------------------------------

  private validateDescription(
    raw: string
  ): { kind: 'ok'; value: string } | { kind: 'invalid'; reason: string } {
    if (typeof raw !== 'string') {
      return { kind: 'invalid', reason: 'description-not-string' };
    }
    const trimmed = raw.trim();
    if (trimmed.length === 0) {
      return { kind: 'invalid', reason: 'description-empty' };
    }
    // Same bound as `validateDescription()` in `queue/feature-request.ts`, read
    // from the one constant rather than restated. The two functions stay
    // separate on purpose — that one throws, this one returns a `reason` code a
    // command handler maps to a response — but a description accepted at one
    // entry point and refused at the other would be a bound in name only.
    if (trimmed.length > MAX_DESCRIPTION_LENGTH) {
      return { kind: 'invalid', reason: 'description-too-long' };
    }
    return { kind: 'ok', value: trimmed };
  }

  private validateRerunPair(
    rerun: FeatureRequestRerun | null,
    pipelineId: string | null
  ): { kind: 'ok' } | { kind: 'invalid'; reason: string } {
    if (rerun === null) return { kind: 'ok' };
    if (typeof rerun.originalRunId !== 'string' || rerun.originalRunId.length === 0) {
      return { kind: 'invalid', reason: 'rerun-original-run-id-required' };
    }
    if (typeof rerun.originalDescription !== 'string' || rerun.originalDescription.length === 0) {
      return { kind: 'invalid', reason: 'rerun-original-description-required' };
    }
    if (rerun.reason !== 'manual' && rerun.reason !== 'retry-active' && rerun.reason !== 'auto-drain') {
      return { kind: 'invalid', reason: 'rerun-reason-invalid' };
    }
    if (pipelineId === null) {
      return { kind: 'invalid', reason: 'rerun-requires-pipeline-id' };
    }
    return { kind: 'ok' };
  }

  /**
   * The catalog is the authority for an item that has none of its own.
   *
   * A composed item carries the definition it will execute: `runPlan` was frozen
   * from the effective catalog at validation, and `workflow-run-factory.ts` runs
   * it at drain without re-resolving anything. Catalog membership is therefore
   * not a precondition for enqueueing such a row, and requiring it would let
   * catalog drift reach a submission that was already validated against the
   * definition it froze — which is the drift feature 087 exists to close, and
   * which feature 088 needs closed at this gate too: a connected run's node start
   * must execute its snapshot even after the Pipeline is deleted from the catalog
   * (FR-005, SC-003), and nothing else in the enqueue path reads the catalog.
   *
   * The plan must agree with the id the row claims. A plan for some other
   * Pipeline falls through to the catalog check rather than vouching for a row
   * that names something it does not describe.
   */
  private validatePipelineId(
    pipelineId: string | null,
    plan: FrozenRunPlan | null = null
  ): { kind: 'ok' } | { kind: 'invalid'; reason: string } {
    if (pipelineId === null) return { kind: 'ok' };
    if (typeof pipelineId !== 'string' || pipelineId.length === 0) {
      return { kind: 'invalid', reason: 'pipeline-id-empty' };
    }
    if (plan !== null && plan.pipeline.id === pipelineId) return { kind: 'ok' };
    const catalog =
      this.deps.catalogProvider?.() ?? this.deps.controller.getCatalog();
    if (!catalog.pipelinesById.has(pipelineId)) {
      if (catalog.workflowsById?.has(pipelineId)) {
        return {
          kind: 'invalid',
          reason: `workflow-requires-graph-launch:${this.deps.logger.sanitize(pipelineId)}`
        };
      }
      return {
        kind: 'invalid',
        reason: `pipeline-id-unknown:${this.deps.logger.sanitize(pipelineId)}`
      };
    }
    return { kind: 'ok' };
  }

  /**
   * FR-R3-136 (FR-008) — a refusal reason when the workspace is untrusted, or
   * `null` when admission may proceed.
   *
   * Shaped as `checkForeignFreshLock` below is — reason-or-null rather than a
   * boolean — because the two are the same kind of check at the same gate, and
   * the outcome each produces has to name why it refused.
   */
  private checkWorkspaceTrust(): string | null {
    const decision = decideEntry({
      disposition: 'mutating',
      workspaceTrusted: this.deps.isWorkspaceTrusted()
    });
    return decision.allowed ? null : decision.reason;
  }

  private checkForeignFreshLock(): string | null {
    const existing = this.deps.store.getLock();
    if (!existing) return null;
    if (existing.ownerId === this.deps.lock.id) return null;
    const age = this.clock() - existing.heartbeatAt;
    if (age > STALENESS_THRESHOLD_MS) return null;
    return `foreign-fresh:${this.deps.logger.sanitize(existing.ownerId)}`;
  }

  private async checkAuthoritativePrimacy(): Promise<string | null> {
    const mementoForeign = this.checkForeignFreshLock();
    if (mementoForeign !== null) return mementoForeign;
    if (this.deps.store.canCommitConnectedRun !== undefined) {
      const canCommit = await this.deps.store.canCommitConnectedRun();
      if (!canCommit) return 'primacy-lost';
    }
    const registry = this.deps.store.ownership;
    if (registry !== undefined && typeof registry.readStatus === 'function') {
      const status = await readOwnershipStatusWithinDeadline(registry, PRIMACY_RESOURCE, OWNERSHIP_VERIFY_DEADLINE_MS, systemScheduler);
      if (status.outcome === 'unavailable') return 'ownership-unverified';
      const holder = status.outcome === 'present' ? status.record.holder : null;
      if (holder !== null && holder.ownerId !== this.deps.lock.id && this.clock() - holder.heartbeatAt <= STALENESS_THRESHOLD_MS) {
        return `foreign-fresh:${this.deps.logger.sanitize(holder.ownerId)}`;
      }
    }
    return null;
  }

  private async emitRejection(
    operation: 'schedule',
    outcomeLiteral: string,
    reason: string,
    via: GuardedScheduleRequest['via'] | undefined
  ): Promise<void> {
    const sanitizedReason = this.deps.logger.sanitize(reason);
    this.deps.logger.warn(
      `guarded-run-service: ${operation} ${outcomeLiteral} (via=${via ?? 'unknown'}): ${sanitizedReason}`
    );
    if (!this.deps.audit) return;
    try {
      await this.deps.audit.append({
        runId: 'guarded-run-service',
        phase: 'speckit-specify',
        iteration: 0,
        eventType: 'warning',
        outcome: 'failure',
        payload: {
          source: 'guarded-run-service',
          operation,
          outcome: outcomeLiteral,
          via: via ?? 'unknown',
          reason: sanitizedReason
        }
      });
    } catch (err) {
      this.deps.logger.warn(
        `guarded-run-service: audit emit failed: ${this.deps.logger.sanitize((err as Error).message ?? 'unknown')}`
      );
    }
  }
}

