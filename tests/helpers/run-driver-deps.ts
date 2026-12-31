/**
 * FR-R9-03 — Test-only helper mapping legacy flat driver-harness fixture bags into the
 * grouped `RunDriverDeps` sub-port contract required by `new RunDriver(deps)`.
 */

import {
  PhaseSequencer,
  nextOverridesAfterSkip
} from '../../src/controller/phase-sequencer';
import type {
  PhaseSequencerPort,
  RunDriverDeps,
  RunDriverResolvedDeps
} from '../../src/services/run-driver-deps';

export type FlatRunDriverDepsFixture = Omit<RunDriverResolvedDeps, 'sequencer'> & {
  readonly sequencer?: PhaseSequencerPort;
};

function createDefaultSequencerPort(): PhaseSequencerPort {
  const sequencer = new PhaseSequencer();
  return {
    decideBeforePhase: (input) => sequencer.decideBeforePhase(input),
    decideAfterPhase: (input) => sequencer.decideAfterPhase(input),
    liveRetryPolicyOf: (options) => sequencer.liveRetryPolicyOf(options),
    isVerificationPhase: (phase) => sequencer.isVerificationPhase(phase),
    decideAfterOptionalTerminalFailure: (input) => sequencer.decideAfterOptionalTerminalFailure(input),
    nextOverridesAfterSkip
  };
}

export function groupRunDriverDeps(flat: FlatRunDriverDepsFixture): RunDriverDeps {
  return {
    execution: {
      runner: flat.runner,
      sequencer: flat.sequencer ?? createDefaultSequencerPort(),
      ...(flat.backendCapabilities !== undefined
        ? { backendCapabilities: flat.backendCapabilities }
        : {}),
      monitor: flat.monitor,
      retryCoordinator: flat.retryCoordinator,
      isContinueGate: flat.isContinueGate,
      ...(flat.blockerNoticeLedger !== undefined
        ? { blockerNoticeLedger: flat.blockerNoticeLedger }
        : {})
    },
    persistence: {
      store: flat.store,
      queue: flat.queue,
      historyRecorder: flat.historyRecorder,
      ...(flat.failureRecords !== undefined ? { failureRecords: flat.failureRecords } : {}),
      ...(flat.terminalTransitions !== undefined
        ? { terminalTransitions: flat.terminalTransitions }
        : {}),
      persistTransition: flat.persistTransition
    },
    presentation: {
      statusBar: flat.statusBar,
      notifier: flat.notifier
    },
    audit: {
      appendPhaseControlAudit: flat.appendPhaseControlAudit,
      appendBreakpointAudit: flat.appendBreakpointAudit,
      appendRunnerProbeFailedAudit: flat.appendRunnerProbeFailedAudit,
      emitRunEndedBreakpointAudit: flat.emitRunEndedBreakpointAudit,
      emitTaskLifecycleAudit: flat.emitTaskLifecycleAudit,
      emitOptionalPhaseFailureContinued: flat.emitOptionalPhaseFailureContinued,
      ...(flat.emitRunSnapshotDeclined !== undefined
        ? { emitRunSnapshotDeclined: flat.emitRunSnapshotDeclined }
        : {}),
      ...(flat.emitOutputTargetRefusedAtDispatch !== undefined
        ? { emitOutputTargetRefusedAtDispatch: flat.emitOutputTargetRefusedAtDispatch }
        : {})
    },
    lifecycle: {
      scheduleAutoDrain: flat.scheduleAutoDrain,
      ...(flat.releaseExecutionLease !== undefined
        ? { releaseExecutionLease: flat.releaseExecutionLease }
        : {}),
      ...(flat.onRunTerminal !== undefined ? { onRunTerminal: flat.onRunTerminal } : {}),
      ...(flat.checkpoints !== undefined ? { checkpoints: flat.checkpoints } : {}),
      ...(flat.mutationLedger !== undefined ? { mutationLedger: flat.mutationLedger } : {})
    },
    logger: flat.logger,
    options: flat.options,
    ...(flat.lock !== undefined ? { lock: flat.lock } : {})
  };
}
