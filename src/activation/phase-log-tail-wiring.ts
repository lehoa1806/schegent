// FR-R3-136 (T1525a) — TRUST CLASSIFICATION: GATED HERE.
// The tail itself is a read and stays available untrusted. The
// `phase-log-tail-started` / `-stopped` audit appends are writes, on a message
// the IPC gate deliberately does not cover; the gate is inside `appendAudit`
// below, which carries the whole argument.

import type { AuditLogWriter } from '../audit/audit-log-writer';
import type { SanitizedLogger } from '../lib/logger';
import type { QueueManager } from '../queue/queue-manager';
import {
  findQueueInFlightRow,
  PhaseLogTailRegistry,
  type PhaseLogTailSubscriptionToken,
  type PhaseLogTailRegistryAuditEvent
} from '../services/phase-log';
import type {
  AckPhaseLogTailRequest,
  AckPhaseLogTailResponse,
  PhaseLogBatchPushMessage,
  StartPhaseLogTailRequest,
  StartPhaseLogTailResponse,
  StopPhaseLogTailRequest,
  StopPhaseLogTailResponse
} from '../contracts/sidebar-ipc';
import { findQueueRuntime, type WorkflowSnapshot } from '../ui/sidebar/snapshot';
import type { StateProjector } from '../ui/sidebar/state-projector';

import { errorMessage } from '../lib/errors';

/**
 * The half of the tail wiring the sidebar router consumes, shaped to
 * `RouterDeps.phaseLogTailService` so extraction did not widen that contract.
 */
export interface PhaseLogTailService {
  start(req: StartPhaseLogTailRequest): Promise<StartPhaseLogTailResponse>;
  ack(req: AckPhaseLogTailRequest): Promise<AckPhaseLogTailResponse>;
  stop(req: StopPhaseLogTailRequest): Promise<StopPhaseLogTailResponse>;
  releaseConsumer?(consumerId?: string): Promise<boolean>;
}

export interface PhaseLogTailWiring {
  readonly phaseLogTailService: PhaseLogTailService;
  /**
   * Closes the forward reference described below. Called once, after
   * `registerStage2Ui` returns; a dashboard start before it is refused
   * `consumer-unavailable`.
   */
  bindDashboardBridge(bridge: DashboardBridgeSink): void;
  dispose(): void;
}

type DashboardBridgeSink = {
  /** FR-R6-F07 — `false` when nothing was posted (closed or hidden). */
  postPhaseLogBatch(message: PhaseLogBatchPushMessage): boolean;
  setOnPanelDispose?(onPanelDispose: (() => void) | undefined): void;
  setOnVisibilityChange?(onVisibilityChange: ((visible: boolean) => void) | undefined): void;
};

/**
 * Feature 020 — phase-log tail wiring (T049).
 *
 * The PhaseLogTailRegistry owns one tail per consumer slot (FR-R6-F07: the
 * dashboard and the sidebar) and the watcher mechanism (fs.watch vs polling)
 * chosen at start time. A tail ends
 * with one of three reasons, by five paths:
 *   1. webview-stop      — explicit CMD_STOP_PHASE_LOG_TAIL (handled in router),
 *                          or the next start on the same slot replacing it
 *   2. webview-dispose   — the dashboard panel closing, through the
 *                          `setOnPanelDispose` hook `bindDashboardBridge` sets
 *                          (`releaseConsumer('dashboard')`), or extension
 *                          teardown through the returned `dispose()`
 *   3. phase-complete    — the in-flight task transitioned out
 *
 * Path (3) is derived from a projector subscription that keeps one cursor
 * per queue, on the Run id of that queue's in-flight row, and fires every
 * registered listener exactly once with the Run id that left. BUG-002
 * (FR-006): the cursor watched the default queue's row and held its Task
 * id, so a tail on any other queue was never torn down, and the default
 * queue's never matched the Run id the registry keys a tail by.
 *
 * Extracted from `extension.ts` rather than left inline because the whole block
 * has exactly two outward references — the service the router reads and the
 * bridge binding — and its registry, task-leave listener set and per-queue
 * cursors are otherwise private to it. Keeping them in the activation function
 * put three mutable locals in scope for the 300 lines that follow, where
 * nothing may touch them.
 */
export function createPhaseLogTailWiring(input: {
  readonly workspaceRoot: string;
  readonly projector: Pick<StateProjector, 'getCurrentSnapshot' | 'subscribe'>;
  readonly queue: Pick<QueueManager, 'findById'>;
  readonly auditWriter: Pick<AuditLogWriter, 'append'>;
  /**
   * FR-R3-136 (FR-005, FR-011) — read on every append, never captured. See the
   * gate inside `appendAudit` for why a tail needs this at all.
   */
  readonly isWorkspaceTrusted: () => boolean;
  readonly logger: SanitizedLogger;
}): PhaseLogTailWiring {
  const { workspaceRoot, projector, queue, auditWriter, isWorkspaceTrusted, logger } = input;

  // Queue id → the Run id of that queue's in-flight row. The Run id, because
  // the registry keys a tail by the Run id `start` below resolves.
  const inFlightRunIds = (snapshot: WorkflowSnapshot): ReadonlyMap<string, string> => {
    const next = new Map<string, string>();
    for (const runtime of snapshot.queues) {
      const row = findQueueInFlightRow(runtime.tasks);
      if (row !== null) next.set(runtime.queueId, queue.findById(row.id)?.runId ?? row.id);
    }
    return next;
  };
  let previousInFlightRunIds = inFlightRunIds(projector.getCurrentSnapshot());
  const taskLeaveListeners = new Set<(runId: string) => void>();
  const notifyTaskLeave = (leavingRunId: string): void => {
    for (const listener of taskLeaveListeners) {
      try {
        listener(leavingRunId);
      } catch (err) {
        logger.debug(
          `phase-log-tail: task-leave listener threw: ${errorMessage(err)}`
        );
      }
    }
  };
  const taskLeaveProjectorSub = projector.subscribe((snapshot) => {
    const next = inFlightRunIds(snapshot);
    for (const [queueId, leavingRunId] of previousInFlightRunIds) {
      if (next.get(queueId) !== leavingRunId) notifyTaskLeave(leavingRunId);
    }
    previousInFlightRunIds = next;
  });

  // Forward reference: the registry posts through `dashboardBridge`, which is
  // constructed AFTER the router. `bindDashboardBridge` binds the dashboard
  // slot's sink once it exists; until then that slot has no sink.
  const phaseLogTailRegistry = new PhaseLogTailRegistry({
    sanitize: (s) => logger.sanitize(s),
    appendAudit: async (event: PhaseLogTailRegistryAuditEvent) => {
      // FR-R3-136 (FR-011) — THE TAIL IS A READ; RECORDING IT IS NOT.
      //
      // Found by T1525a's classification pass, not by the task list, and it is
      // the one producer act neither Phase A nor Phase B could have caught.
      // `CMD_START_PHASE_LOG_TAIL` was deliberately absent from
      // `MUTATING_COMMAND_TYPES`, so the router's trust gate never saw it. But
      // `PhaseLogTailRegistry.start()` appends `phase-log-tail-started` here, and
      // that append writes `.schegent/audit.log`. So the message stayed admitted
      // and the write did not happen.
      //
      // FR-R4-F05 (FR-003) — the router gates the three phase-log commands now,
      // because each appends an audit row, so an untrusted window is refused at
      // the router before it reaches this registry. This check stays: it is the
      // second line.
      //
      // Reachable without this window having started anything, which is the part
      // worth spelling out: `start()` demands that the requested phase be in
      // flight, and "in flight" is a projection of PERSISTED state. A
      // `.schegent/` that arrives with the checkout — or a primary window
      // mid-drive right now — satisfies it in a window that has elected nothing
      // and spawned nothing.
      //
      // Losing the record costs little. No Run can start here, so the events are
      // "someone opened a log", and the append was already best-effort — the
      // catch below warns and continues. The info line keeps it observable.
      if (!isWorkspaceTrusted()) {
        logger.info(
          `phase-log-tail: audit append skipped, workspace is not trusted (${event.type})`
        );
        return;
      }
      const p = event.payload;
      const auditPayload: Record<string, unknown> = {
        sessionId: p.sessionId,
        queueId: p.queueId,
        taskId: p.taskId,
        pipelineId: p.pipelineId,
        phaseId: p.phaseId,
        iterationN: p.iterationN,
        outcome: p.outcome
      };
      if (p.mechanism !== undefined) auditPayload.mechanism = p.mechanism;
      if (p.reason !== undefined) auditPayload.reason = p.reason;
      // FR-R6-F07 (FR-013) — six integer counters; never text from the log.
      if (p.counters !== undefined) Object.assign(auditPayload, p.counters);
      const auditRunId =
        p.runId === undefined ? p.taskId : (p.runId ?? `task:${p.taskId}`);
      try {
        await auditWriter.append({
          runId: auditRunId,
          phase: p.phaseId,
          iteration: typeof p.iterationN === 'number' ? p.iterationN : 0,
          eventType: event.type,
          payload: auditPayload,
          outcome: p.outcome === 'success' ? 'success' : 'failure'
        });
      } catch (err) {
        logger.warn(
          `phase-log-tail: audit append failed: ${errorMessage(err)}`
        );
      }
    },
    onTaskNoLongerInFlight: (cb): PhaseLogTailSubscriptionToken => {
      taskLeaveListeners.add(cb);
      return {
        dispose: () => {
          taskLeaveListeners.delete(cb);
        }
      };
    },
    caps: { perFieldBytes: 65536 }
  });

  return {
    // Adapter: validate the selection against the current snapshot before
    // delegating to the registry. The "not-in-flight" failure surfaces a
    // typed wire-format reason so the webview can show the right empty
    // state instead of a generic internal-error.
    phaseLogTailService: {
      start: async (
        req: StartPhaseLogTailRequest
      ): Promise<StartPhaseLogTailResponse> => {
        // BUG-002 (FR-022) — the in-flight row of the queue the selection
        // names. Reading the default queue's refused a tail on any other.
        const runtime = findQueueRuntime(projector.getCurrentSnapshot(), req.selection.queueId);
        const inFlight = runtime === null ? null : findQueueInFlightRow(runtime.tasks);
        if (inFlight === null || inFlight.id !== req.selection.taskId) {
          return { outcome: 'failure', reason: 'not-in-flight' };
        }
        if (inFlight.currentPhase !== req.selection.phaseId) {
          return { outcome: 'failure', reason: 'not-in-flight' };
        }
        const resolvedRunId = queue.findById(req.selection.taskId)?.runId ?? null;
        return phaseLogTailRegistry.start({
          workspaceRoot,
          selection: {
            queueId: req.selection.queueId,
            // Feature 020 BUG-001 — same runId resolution as the read
            // path. The tail registry resolves filesystem paths from
            // taskId, so we substitute the actual session directory UUID.
            taskId: resolvedRunId ?? req.selection.taskId,
            pipelineId: req.selection.pipelineId,
            phaseId: req.selection.phaseId,
            iterationN: req.selection.iterationN
          },
          // Feature 020 BUG-008 — keep caller's Task UUID and resolved Run UUID
          // separate from the session-directory key for audit attribution.
          auditIdentity: {
            taskId: req.selection.taskId,
            runId: resolvedRunId
          },
          ...(req.consumer === undefined ? {} : { consumer: req.consumer }),
          ...(req.fromCursor === undefined ? {} : { fromCursor: req.fromCursor })
        });
      },
      ack: async (req: AckPhaseLogTailRequest): Promise<AckPhaseLogTailResponse> =>
        phaseLogTailRegistry.ack(req.sessionId, {
          batchSeq: req.batchSeq,
          ...(req.resync === undefined ? {} : { resync: req.resync }),
          ...(req.duplicate === undefined ? {} : { duplicate: req.duplicate })
        }),
      stop: async (
        req: StopPhaseLogTailRequest
      ): Promise<StopPhaseLogTailResponse> =>
        phaseLogTailRegistry.stop(req.sessionId, 'webview-stop'),
      releaseConsumer: async (consumerId = 'dashboard'): Promise<boolean> =>
        phaseLogTailRegistry.releaseConsumer(consumerId, 'webview-dispose')
    },
    bindDashboardBridge: (bridge) => {
      phaseLogTailRegistry.bindSink('dashboard', (message) => bridge.postPhaseLogBatch(message));
      bridge.setOnPanelDispose?.(() => {
        void phaseLogTailRegistry.releaseConsumer('dashboard', 'webview-dispose');
      });
      // FR-R6-F07 (FR-005) — a hidden dashboard suspends its tail; a reveal resumes it.
      bridge.setOnVisibilityChange?.((visible) => {
        phaseLogTailRegistry.setConsumerVisible('dashboard', visible);
      });
    },
    dispose: () => {
      taskLeaveProjectorSub.dispose();
      void phaseLogTailRegistry.disposeAll('webview-dispose');
    }
  };
}
