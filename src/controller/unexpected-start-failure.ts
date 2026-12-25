// FR-R3-119 — the composition the controller does when a run start throws, moved
// out of `workflow-controller.ts` under the LOC gate that names this shape:
// "split new responsibilities into focused modules before adding more behavior".
//
// It is one cohesive span with one question — *a start failed; what does the
// workspace owe back?* — and the module boundary was already half-drawn: the
// classification half moved to `start-failure-classification.ts` under
// FR-R3-146, leaving the acting half as the largest private region in the
// controller. What moves here is that acting half, unchanged: the same order,
// the same three independently-caught failures, the same two things a terminal
// Run owes back (its execution lease, its session) before the drain.
//
// The dependency list is thirteen wide and that width is the honest measure of
// what the function touches — it is a composition, not a calculation. Naming
// each collaborator by the methods it actually needs is what keeps it readable
// and what lets a test drive the whole path with plain objects.

import type { SanitizedLogger } from '../lib/logger';
import type { WorkspaceStateStore } from '../state/workspace-state';
import type { QueueManager } from '../queue/queue-manager';
import type { SchegentStatusBar } from '../ui/status-bar';
import type { Notifier } from '../ui/notifications';
import type { HistoryRecorder } from '../services/history-recorder';
import type { FailureRecorder } from '../services/failure-record/failure-record-service';
import type { RunSessionRegistry } from './run-session';
import type { WorkflowLifecycleAuditor } from './workflow-lifecycle-auditor';
import type { TerminalTransitionCoordinator } from '../services/terminal-transition-coordinator';
import type { SanitizedError, WorkflowRun } from '../state/workflow-run';
import type { FeatureRequest } from '../queue/feature-request';
import { classifyStartFailure } from './start-failure-classification';
import {
  atomicProjectedQueueRefusalOf,
  isAtomicallyProjectedTerminalRun,
  isSuppressedTerminalRefusal
} from '../services/terminal-transition-refusal';

const MAX_TERMINAL_PERSIST_ATTEMPTS = 3;

export interface UnexpectedStartFailureDeps {
  readonly logger: Pick<SanitizedLogger, 'sanitize' | 'warn' | 'error'>;
  readonly store: Pick<WorkspaceStateStore, 'getRun'>;
  readonly queue: Pick<QueueManager, 'queueIdForTask' | 'finish'>;
  readonly statusBar: Pick<SchegentStatusBar, 'update'>;
  readonly notifier: Pick<Notifier, 'warn'>;
  readonly historyRecorder: Pick<HistoryRecorder, 'record'>;
  /**
   * FR-R4-F15 (C6.3, C6.4) — keeps a record of the Run this handler fails. Optional, so a harness that
   * builds the handler without one behaves exactly as before.
   */
  readonly failureRecords?: FailureRecorder | undefined;
  readonly lifecycleAuditor: Pick<
    WorkflowLifecycleAuditor,
    'emitRunEndedBreakpoints' | 'emitTaskExecutionEnded'
  >;
  /**
   * `| undefined` explicitly, not merely optional. The controller holds this
   * collaborator as `TerminalTransitionCoordinator | undefined` and passes it
   * positionally, so under `exactOptionalPropertyTypes` an absent key and an
   * explicit `undefined` are different types and only the first would type. The
   * distinction buys nothing here — the single call site is
   * `deps.terminalTransitions?.complete(...)`, which reads both the same way —
   * so the declaration says what the caller actually passes rather than forcing
   * a conditional spread to preserve a difference no reader can observe.
   */
  readonly terminalTransitions?:
    | Pick<TerminalTransitionCoordinator, 'begin' | 'complete'>
    | undefined;
  readonly sessions: Pick<RunSessionRegistry, 'disposeIfEnded'>;
  /** The controller's own write funnel — it resolves the queue from the Run. */
  readonly persist: (
    prev: WorkflowRun,
    next: WorkflowRun,
    options?: { readonly description?: string | undefined; readonly skipHistory?: boolean | undefined }
  ) => Promise<WorkflowRun>;
  /** Feature 092 (T132, FR-033a) — ends a terminal Run's execution lease. */
  readonly releaseExecutionLeaseForRun: (run: WorkflowRun) => Promise<void>;
  readonly scheduleAutoDrain: () => void;
}

export interface UnexpectedStartFailure {
  readonly feature: FeatureRequest;
  readonly startedRun: WorkflowRun | null;
  readonly description: string;
  readonly err: unknown;
}

function sanitizeUnexpectedError(
  logger: Pick<SanitizedLogger, 'sanitize'>,
  err: unknown
): string {
  const raw = err instanceof Error ? err.message : String(err);
  return logger.sanitize(raw.length > 0 ? raw : 'unknown workflow error');
}

export async function reportUnexpectedStartFailure(
  deps: UnexpectedStartFailureDeps,
  input: UnexpectedStartFailure
): Promise<void> {
  const { feature, startedRun, description, err } = input;

  // FR-R3-146 (FR-005) — what kind of event this is, decided once.
  //
  // The code, the message, the log level and its wording, the status-bar detail
  // and the operator notification were five separate ternaries over one question.
  // They are now one answer, in `start-failure-classification.ts`, which is also
  // where the reasoning for each shape lives.
  const report = classifyStartFailure(err, feature.id, (raw) => deps.logger.sanitize(raw));

  // Feature 093 (T023) — pattern B, the failing Task names its own queue.
  //
  // The id comparison **survives** the conversion, and is not the one-slot
  // artifact T040 sweeps out. It answers "did the Run we started get as far as
  // being persisted?", which stays a real question once the read is
  // queue-addressed: `startNew` assigns `run` before it writes it, so a
  // `setRun` that itself threw leaves `startedRun` set while the queue still
  // holds whatever preceded it. Without the comparison that predecessor would
  // be failed and history-recorded in place of the Run that actually failed.
  const latestRun = deps.store.getRun(deps.queue.queueIdForTask(feature.id));
  const activeRun = startedRun && latestRun?.id === startedRun.id ? latestRun : startedRun;
  const lastError: SanitizedError = {
    code: report.code,
    message: report.message,
    phase: activeRun?.currentPhase ?? null,
    iteration: activeRun?.currentIteration ?? null,
    at: Date.now()
  };

  deps.logger[report.level](report.logLine);

  let terminalRun: WorkflowRun | null = null;
  let suppressedByTakeover = false;
  if (activeRun && (activeRun.status === 'running' || activeRun.status === 'paused')) {
    const failed: WorkflowRun = {
      ...activeRun,
      status: 'failed',
      lastTransitionAt: Date.now(),
      lastError,
      pendingRetryAt: null,
      pendingRetryCause: null,
      creditPause: null,
      manualPauseAt: null,
      manualPauseCause: null,
      resumeTargetPhaseId: null,
      // FR-R4-F14 (W3, D3, P3) — the closed cause, in the write that fails the Run, for every
      // classification: a start that threw before or outside the drive is `start_failed`, `lock-held`
      // included, because a Run that ended has a reason. The announcement and status detail below stay
      // the classification's own (research R10).
      failureCause: 'start_failed'
    };
    // Round 10 M098 — retry transient terminal persist failures a bounded number
    // of times; if every attempt still fails, leave a retryable journal record so
    // periodic replay can finish settling the Run and releasing its lease.
    let lastPersistErr: unknown = null;
    for (let attempt = 1; attempt <= MAX_TERMINAL_PERSIST_ATTEMPTS; attempt++) {
      try {
        terminalRun = await deps.persist(activeRun, failed, {
          description,
          skipHistory: report.kind === 'lock-held'
        });
        lastPersistErr = null;
        break;
      } catch (persistErr) {
        lastPersistErr = persistErr;
      }
    }
    if (terminalRun !== null) {
      // Round 10 L019 — another window took ownership of this Run; suppress
      // history, end audit, queue mutation, and toast while disposing local session.
      if (isSuppressedTerminalRefusal(terminalRun)) {
        suppressedByTakeover = true;
      } else {
        try {
          // FR-R4-F15 (C6.3) — only for the Run this write failed: an already-failed Run was recorded by
          // whoever failed it, and with no Run there is no id to name. No phase result exists here.
          await deps.failureRecords?.record({ run: terminalRun, cause: 'start_failed', result: null });
        } catch (recErr) {
          deps.logger.warn(
            `failed to record failure artifact after unexpected workflow error: ${sanitizeUnexpectedError(deps.logger, recErr)}`
          );
        }
        try {
          await deps.lifecycleAuditor.emitRunEndedBreakpoints(terminalRun);
        } catch (bpErr) {
          deps.logger.warn(
            `failed to emit breakpoint end audit after unexpected workflow error: ${sanitizeUnexpectedError(deps.logger, bpErr)}`
          );
        }
      }
    } else if (lastPersistErr !== null) {
      deps.logger.error(
        `failed to persist unexpected workflow failure: ${sanitizeUnexpectedError(deps.logger, lastPersistErr)}`
      );
      try {
        await deps.terminalTransitions?.begin(failed, description);
      } catch (journalErr) {
        deps.logger.warn(
          `failed to record retryable terminal transition intent: ${sanitizeUnexpectedError(deps.logger, journalErr)}`
        );
      }
    }
  } else if (activeRun && activeRun.status === 'failed') {
    // FR-R4-F14 (P4) — an already-failed Run is not written again, so it keeps the cause it already
    // carries, and the terminal event below carries that cause rather than `start_failed`.
    terminalRun = activeRun;
  }

  if (suppressedByTakeover) {
    deps.sessions.disposeIfEnded(deps.queue.queueIdForTask(feature.id));
    return;
  }

  try {
    deps.statusBar.update(terminalRun?.id ?? startedRun?.id ?? feature.id, {
      kind: 'failed',
      ...(lastError.phase ? { phase: lastError.phase } : {}),
      detail: report.statusDetail
    });
    deps.notifier.warn(report.announcement);

    const projectedAtomically = terminalRun !== null && isAtomicallyProjectedTerminalRun(terminalRun);
    if (terminalRun !== null && projectedAtomically) {
      const refused = atomicProjectedQueueRefusalOf(terminalRun);
      if (refused !== undefined) {
        deps.logger.error(`queue.finish refused (FR-R3-153): ${refused}`);
      }
    } else {
      try {
        const finished = await deps.queue.finish(feature.id, 'failed', {
          code: lastError.code,
          message: lastError.message,
          ...(lastError.phase ? { phase: lastError.phase } : {}),
          correlationId: terminalRun?.id ?? startedRun?.id ?? feature.id
        });
        if (finished.ok === false) {
          deps.logger.error(`queue.finish refused (FR-R3-153): ${finished.reason}`);
        }
      } catch (queueErr) {
        deps.logger.error(
          `failed to mark queue item failed after unexpected workflow error: ${sanitizeUnexpectedError(deps.logger, queueErr)}`
        );
      }
    }

    if (terminalRun && report.kind !== 'lock-held') {
      if (!projectedAtomically) {
        try {
          await deps.historyRecorder.record(terminalRun, description, 'failed');
        } catch (historyErr) {
          deps.logger.warn(
            `failed to record unexpected workflow failure in history: ${sanitizeUnexpectedError(deps.logger, historyErr)}`
          );
        }
      }
      // Round 10 DC-06 — guard post-journal completion and audit emission so a
      // failure here cannot skip execution-lease release and queue drain below.
      try {
        await deps.terminalTransitions?.complete(terminalRun, description);
      } catch (completeErr) {
        deps.logger.warn(
          `failed to complete terminal transition journal after unexpected workflow error: ${sanitizeUnexpectedError(deps.logger, completeErr)}`
        );
      }
      try {
        await deps.lifecycleAuditor.emitTaskExecutionEnded(terminalRun, 'failed', lastError.message);
      } catch (auditErr) {
        deps.logger.warn(
          `failed to emit task-execution-ended audit after unexpected workflow error: ${sanitizeUnexpectedError(deps.logger, auditErr)}`
        );
      }
    }
  } finally {
    // Feature 092 (T132, FR-033a) / Round 10 M098 / DC-06 — always release the
    // terminal Run's execution lease, dispose local session, and trigger drain.
    if (terminalRun) {
      try {
        await deps.releaseExecutionLeaseForRun(terminalRun);
      } catch (leaseErr) {
        deps.logger.warn(
          `failed to release execution lease after unexpected workflow error: ${sanitizeUnexpectedError(deps.logger, leaseErr)}`
        );
      }
    }
    deps.sessions.disposeIfEnded(deps.queue.queueIdForTask(feature.id));
    deps.scheduleAutoDrain();
  }
}
