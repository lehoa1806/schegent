// Round 10 L176 — shared single-batch Run + Task cancellation helper used by
// `src/commands/cancel.ts` and `src/controller/workflow-leaf-end.ts`.
// Builds the canceled Run directly from `canceledRunPatch(now)` so both callers
// share one cancel projection instead of maintaining two 50-line copies.

import { finishTaskRowIfEligible, terminalCapture } from '../queue/terminal-capture';
import {
  canceledRunPatch,
  LIVE_RUN_STATUSES,
  type WorkflowRun
} from '../state/workflow-run';
import {
  isRunRaceRefusal,
  type WorkspaceStateStore
} from '../state/workspace-state';

export interface AtomicRunCancelOutcome {
  readonly run: WorkflowRun;
  readonly claimedRun: true;
  readonly queueResult: { readonly ok: boolean; readonly reason?: string };
}

export async function cancelRunAndTaskAtomically(
  store: Partial<WorkspaceStateStore> & Pick<WorkspaceStateStore, 'runCommitClaim'>,
  queue: object,
  queueId: string,
  run: WorkflowRun
): Promise<AtomicRunCancelOutcome | null> {
  if (
    store.supportsBatchWrite !== true ||
    typeof store.projectTerminalTransitionAtomically !== 'function' ||
    Object.hasOwn(queue, 'finish')
  ) {
    return null;
  }
  const now = Date.now();
  const patch = canceledRunPatch(now);
  const { failureCause: _dropFailureCause, ...baseRun } = run;
  const nextRun: WorkflowRun = {
    ...baseRun,
    status: 'canceled',
    lastTransitionAt: now,
    pendingRetryAt: null,
    pendingRetryCause: null,
    manualPauseAt: null,
    manualPauseCause: null,
    resumeTargetPhaseId: null,
    creditPause: null
  };
  try {
    const projected = await store.projectTerminalTransitionAtomically({
      mode: 'live',
      run: nextRun,
      queueId,
      runPatch: patch,
      allowedLiveStatuses: LIVE_RUN_STATUSES,
      claim: store.runCommitClaim(queueId),
      finishTaskRow: finishTaskRowIfEligible,
      captured: terminalCapture(nextRun),
      historyEntry: null,
      clearIntent: false
    });
    return {
      run: projected.run,
      claimedRun: true,
      queueResult:
        projected.queueRefusedReason !== undefined
          ? { ok: false, reason: projected.queueRefusedReason }
          : { ok: true }
    };
  } catch (error) {
    if (isRunRaceRefusal(error)) return null;
    throw error;
  }
}
