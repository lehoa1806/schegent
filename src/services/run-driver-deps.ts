/**
 * FR-R9-03 — Coherent grouped sub-ports for `RunDriver` (`src/services/run-driver.ts`).
 *
 * Replaces the 30-member flat dependency bag with 5 focused sub-ports (`execution`,
 * `persistence`, `presentation`, `audit`, `lifecycle`) plus `logger`, `options`, and
 * optional unused legacy `lock`, keeping every call site self-documenting without
 * duplicating runtime orchestration branches inside `RunDriver.drive()`.
 */

import type {
  OptionalPhaseFailureContinuedPayload,
  OutputTargetRefusedAtDispatchPayload,
  RunSnapshotDeclinedPayload
} from '../contracts/audit-events';
import type { BackendRunnerKind } from '../contracts/backend-kinds';
import type { IsContinueGate } from '../controller/is-continue-gate';
import type { PhaseRunner } from '../controller/phase-runner';
import type {
  PhaseSequencer,
  nextOverridesAfterSkip
} from '../controller/phase-sequencer';

export type PhaseSequencerPort = Pick<
  PhaseSequencer,
  | 'decideBeforePhase'
  | 'decideAfterPhase'
  | 'liveRetryPolicyOf'
  | 'isVerificationPhase'
  | 'decideAfterOptionalTerminalFailure'
> & {
  readonly nextOverridesAfterSkip: typeof nextOverridesAfterSkip;
};
import type { SanitizedLogger } from '../lib/logger';
import type { ClaudeCliMonitor } from '../monitor/claude-cli-monitor';
import type { QueueManager } from '../queue/queue-manager';
import type { WorkspaceLockManager } from '../state/lock';
import type { WorkflowRun } from '../state/workflow-run';
import type { WorkspaceStateStore } from '../state/workspace-state';
import type { Notifier } from '../ui/notifications';
import type { SchegentStatusBar } from '../ui/status-bar';
import type { AuditLossFacts } from '../contracts/audit-integrity-condition';
import type { BackendAvailabilityProbe } from './backend-capability-service';
import type { BlockerNoticeLedger } from './blocker-notice';
import type { FailureRecorder } from './failure-record/failed-phase-notice';
import type { HistoryRecorder } from './history-recorder';
import type { RetryCoordinator } from './retry-coordinator';
import type { RunCheckpointService } from './run-checkpoint-service';
import type { RunMutationLedger } from './run-mutation-ledger';
import type { TerminalTransitionCoordinator } from './terminal-transition-coordinator';

export interface RunDriverOptions {
  readonly cliPath: string;
  readonly cwd: string;
  readonly resolveRunCwd?: (run: WorkflowRun) => Promise<string>;
  readonly iterationCap: number;
  readonly timeoutMs: number;
  /** FR-R3-075 — absolute per-invocation wall-clock bound (no per-phase form). */
  readonly maxDurationMs?: number;
  readonly inheritProcessEnv?: boolean;
  readonly processEnvAllowlist?: readonly string[];
  readonly cliPathResolver?: (runnerKind: BackendRunnerKind) => string;
  readonly defaultRunnerKind?: BackendRunnerKind;
  readonly skipProbing?: boolean;
  readonly requireProbe?: boolean;
  readonly isAuditEvidenceAvailable?: () => boolean;
  readonly getAuditLossFacts?: () => AuditLossFacts;
  readonly getForceContinueOnRetryCap?: () => boolean;
  readonly getMaxUnchangedComparisons?: () => number;
}

export type PhaseControlEventType =
  | 'phase-paused'
  | 'phase-skipped'
  | 'phase-disabled'
  | 'phase-removed';

export interface PersistTransitionOptions {
  readonly description?: string | undefined;
  readonly skipHistory?: boolean | undefined;
}

export interface RunDriverExecutionPort {
  readonly runner: PhaseRunner;
  readonly sequencer: PhaseSequencerPort;
  readonly backendCapabilities?: BackendAvailabilityProbe | undefined;
  readonly monitor: Pick<ClaudeCliMonitor, 'onStart'> | null;
  readonly retryCoordinator: RetryCoordinator;
  readonly isContinueGate: IsContinueGate;
  readonly blockerNoticeLedger?: BlockerNoticeLedger | undefined;
}

export interface RunDriverPersistencePort {
  readonly store: WorkspaceStateStore;
  readonly queue: QueueManager;
  readonly historyRecorder: HistoryRecorder;
  readonly failureRecords?: FailureRecorder | undefined;
  readonly terminalTransitions?: Pick<TerminalTransitionCoordinator, 'complete'> | undefined;
  readonly persistTransition: (
    prev: WorkflowRun,
    next: WorkflowRun,
    options?: PersistTransitionOptions
  ) => Promise<WorkflowRun>;
}

export interface RunDriverPresentationPort {
  readonly statusBar: SchegentStatusBar;
  readonly notifier: Notifier;
}

export interface RunDriverAuditPort {
  readonly appendPhaseControlAudit: (
    eventType: PhaseControlEventType,
    run: WorkflowRun,
    payload: Record<string, unknown>
  ) => Promise<void>;
  readonly appendBreakpointAudit: (
    eventType: 'phase-breakpoint-cleared',
    run: WorkflowRun,
    payload: Record<string, unknown>
  ) => Promise<void>;
  readonly appendRunnerProbeFailedAudit: (
    run: WorkflowRun,
    payload: Record<string, unknown>
  ) => Promise<void>;
  readonly emitRunEndedBreakpointAudit: (run: WorkflowRun) => Promise<void>;
  readonly emitTaskLifecycleAudit: (
    eventType: 'task-execution-started' | 'task-execution-ended' | 'task-execution-paused',
    run: WorkflowRun,
    payload: Record<string, unknown>
  ) => Promise<void>;
  readonly emitOptionalPhaseFailureContinued: (
    run: WorkflowRun,
    payload: OptionalPhaseFailureContinuedPayload
  ) => Promise<void>;
  readonly emitRunSnapshotDeclined?: (
    run: WorkflowRun,
    payload: RunSnapshotDeclinedPayload
  ) => Promise<void>;
  readonly emitOutputTargetRefusedAtDispatch?: (
    run: WorkflowRun,
    payload: OutputTargetRefusedAtDispatchPayload
  ) => Promise<void>;
}

export interface RunDriverLifecyclePort {
  readonly scheduleAutoDrain: () => void;
  readonly releaseExecutionLease?: ((run: WorkflowRun) => Promise<void>) | undefined;
  readonly onRunTerminal?: ((run: WorkflowRun) => Promise<void>) | undefined;
  readonly checkpoints?: Pick<RunCheckpointService, 'checkpoint'> | undefined;
  readonly mutationLedger?: Pick<RunMutationLedger, 'observeBeforePhase' | 'observeAfterPhase'> | undefined;
}

/** Narrowed, grouped dependency contract for `new RunDriver(deps)` (8 top-level keys). */
export interface RunDriverDeps {
  readonly execution: RunDriverExecutionPort;
  readonly persistence: RunDriverPersistencePort;
  readonly presentation: RunDriverPresentationPort;
  readonly audit: RunDriverAuditPort;
  readonly lifecycle: RunDriverLifecyclePort;
  readonly logger: SanitizedLogger;
  readonly options: RunDriverOptions;
  /** Feature 092 (T136, FR-032a) — no longer read by `drive()`; kept optional for wiring traceability. */
  readonly lock?: WorkspaceLockManager;
}

/** Internal flat view resolved once inside `RunDriver`'s constructor. */
export interface RunDriverResolvedDeps
  extends RunDriverExecutionPort,
    RunDriverPersistencePort,
    RunDriverPresentationPort,
    RunDriverAuditPort,
    RunDriverLifecyclePort {
  readonly logger: SanitizedLogger;
  readonly options: RunDriverOptions;
  readonly lock?: WorkspaceLockManager;
}

export function resolveRunDriverDeps(deps: RunDriverDeps): RunDriverResolvedDeps {
  return {
    ...deps.execution,
    ...deps.persistence,
    ...deps.presentation,
    ...deps.audit,
    ...deps.lifecycle,
    logger: deps.logger,
    options: deps.options,
    ...(deps.lock !== undefined ? { lock: deps.lock } : {})
  };
}
