/**
 * Post-Wave-7 (`H38` & `S03`) — Synchronization helpers aligning `ConnectedWorkflowRun`
 * frames and leaf dispatch with accepted block-level `ControlCommandService` transitions
 * (`resume` and `release-uncertain-permit`) in `continuation-service.ts`.
 *
 * Zero `vscode` imports.
 */

import type { ControlCommandAcknowledgement } from '../../contracts/sidebar-ipc';
import {
  clearInvocationControlMarkers,
  pauseInvocationControlMarkers,
  resolveBoundQueueId,
  upsertInvocationFrame,
  type ConnectedWorkflowRun,
  type WorkflowInvocationFrame
} from '../../state/connected-workflow-run';
import { dispatchComposableNode } from './connected-run-coordinator';
import { lookupRecord } from './control-ledger-store';
import {
  buildControlProjection,
  type ControlCommandServiceDeps
} from './control-command-service';
import type { ProductionWorkflowComposition } from './production-workflow-composition';
import { createClosureAwareCandidateCostEstimator } from './attempt-cost-estimator';
import { phaseDispatchResultOf, startPhaseAttempt } from './phase-attempt-start';
import {
  collectAncestorInvocationIds,
  isTerminalInvocationStatus
} from './workflow-control-transition-table';
import type { NodeRunStartDeps } from './node-run-starter';
import type { ConnectedRunWriter } from './connected-run-writer';
import type { WorkflowLeafControlHooks } from './workflow-leaf-control';

export interface BlockControlSyncStore extends ConnectedRunWriter {
  get(connectedRunId: string): ConnectedWorkflowRun | null;
}

export interface BlockControlSyncDeps extends NodeRunStartDeps {
  readonly connectedRuns?: BlockControlSyncStore;
  readonly workflowControlHooks?: WorkflowLeafControlHooks;
  readonly wakeWorkflowQueue?: (queueId: string) => void;
}

/**
 * After an accepted `release-uncertain-permit` command leaves the `ControlLedger`
 * frame in `'paused'` (`operator-pause`), clear stale `'recovery-uncertain-effect'` /
 * `'uncertain-effect'` pause markers on `ConnectedWorkflowRun` so `WorkflowRun.svelte`
 * matches `ControlLedger`.
 */
export async function syncRunAfterUncertainPermitRelease(
  deps: BlockControlSyncDeps,
  rootRunId: string,
  invocationId: string,
  now: number
): Promise<void> {
  const runs = deps.connectedRuns;
  if (runs === undefined) return;
  let current = runs.get(rootRunId);
  if (current === null) return;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    let nextRun: ConnectedWorkflowRun = current;
    let changed = false;
    const ids = Array.from(
      new Set([invocationId, ...collectAncestorInvocationIds(current, invocationId)])
    );
    for (const invId of ids) {
      const frame = nextRun.invocations?.[invId];
      if (frame === undefined || isTerminalInvocationStatus(frame.status)) continue;
      if (frame.status === 'paused' && frame.controlMarkers?.manualPauseCause !== 'operator-pause') {
        changed = true;
        const updatedFrame: WorkflowInvocationFrame = {
          ...frame,
          controlMarkers: pauseInvocationControlMarkers(frame.controlMarkers, now, 'operator-pause')
        };
        nextRun = upsertInvocationFrame(nextRun, updatedFrame);
      }
    }
    if (!changed) return;
    const written = await runs.compareAndSetConnectedRun(nextRun, current.revision);
    if (written.outcome === 'written' || written.current === null) return;
    current = written.current;
  }
}

/**
 * After an accepted block-level `resume` command reactivates `ControlLedger`, unpause
 * the target invocation and its paused ancestors in `ConnectedWorkflowRun`, dispatch the
 * next candidate attempt through `dispatchComposableNode` when the block is `'selecting'`,
 * wake the workflow queue if a leaf Task was enqueued, and refresh `acknowledgement.projection`.
 */
export async function syncRunAfterBlockResume(input: {
  readonly deps: BlockControlSyncDeps;
  readonly composition: ProductionWorkflowComposition | undefined;
  readonly rootRunId: string;
  readonly invocationId: string;
  readonly workspaceRoot: string | null;
  readonly now: number;
  readonly acknowledgement: ControlCommandAcknowledgement;
  readonly estimateCandidateCost?: ControlCommandServiceDeps['estimateCandidateCost'];
}): Promise<ControlCommandAcknowledgement> {
  const { deps, composition, rootRunId, invocationId, workspaceRoot, now, acknowledgement } = input;
  const runs = deps.connectedRuns;
  if (runs === undefined) return acknowledgement;
  let current = runs.get(rootRunId);
  if (current === null) return acknowledgement;

  // 1. Unpause target invocation and paused ancestors in ConnectedWorkflowRun.
  let resumedRun: ConnectedWorkflowRun = current;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let nextRun: ConnectedWorkflowRun = current;
    let changed = false;
    const ids = Array.from(
      new Set([invocationId, ...collectAncestorInvocationIds(current, invocationId)])
    );
    for (const invId of ids) {
      const frame = nextRun.invocations?.[invId];
      if (frame === undefined || isTerminalInvocationStatus(frame.status)) continue;
      if (frame.status === 'paused' || frame.controlMarkers?.manualPauseAt !== null && frame.controlMarkers?.manualPauseAt !== undefined) {
        changed = true;
        const updatedFrame: WorkflowInvocationFrame = {
          ...frame,
          status: 'in-flight',
          controlMarkers: clearInvocationControlMarkers(frame.controlMarkers)
        };
        nextRun = upsertInvocationFrame(nextRun, updatedFrame);
      }
    }
    if (!changed) {
      resumedRun = current;
      break;
    }
    const written = await runs.compareAndSetConnectedRun(nextRun, current.revision);
    if (written.outcome === 'written') {
      resumedRun = written.run;
      break;
    }
    if (written.current === null) return acknowledgement;
    current = written.current;
    resumedRun = current;
  }

  // 2. When ControlLedger transitioned into 'selecting' and full dispatch deps are wired,
  //    admit and enqueue the next candidate attempt (or park in waiting-permit / waiting-availability).
  if (
    acknowledgement.projection?.state === 'selecting' &&
    composition !== undefined &&
    deps.guardedRun !== undefined
  ) {
    const targetFrame = resumedRun.invocations?.[invocationId];
    const workflow =
      targetFrame !== undefined
        ? resumedRun.frozenClosure?.workflowsById[targetFrame.workflowId]
        : undefined;
    if (targetFrame !== undefined && workflow?.control?.kind === 'candidate-block') {
      const coordinatorDeps = composition.createCoordinatorDeps({
        connectedRuns: runs,
        ...(workspaceRoot !== null ? { workspaceRoot } : {}),
        dispatchPhase: async (phaseInput) =>
          phaseDispatchResultOf(
            await startPhaseAttempt(deps, phaseInput, workspaceRoot, {
              continuesWorkflow: true
            })
          ),
        ...(deps.workflowControlHooks?.cancelOrphanedQueueItem !== undefined
          ? { cancelOrphanedQueueItem: deps.workflowControlHooks.cancelOrphanedQueueItem }
          : {})
      });
      const step = await dispatchComposableNode(coordinatorDeps, {
        run: resumedRun,
        invocationId,
        nodeId: workflow.startNodeIds[0] ?? targetFrame.entryNodeId,
        startedAt: now
      });
      if (step.outcome === 'phase-dispatched') {
        deps.wakeWorkflowQueue?.(resolveBoundQueueId(step.run));
      }

      // Refresh projection from post-dispatch ControlLedger so the caller sees
      // the live in-flight / waiting-permit / waiting-availability state immediately.
      const latest = composition.ledgerStore.read();
      if (latest.ok) {
        const ledgerRoot = lookupRecord(latest.ledger.roots, rootRunId);
        const ledgerFrame =
          ledgerRoot !== undefined
            ? Object.values(ledgerRoot.framesByKey).find((f) => f.invocationId === invocationId)
            : undefined;
        if (ledgerRoot !== undefined && ledgerFrame !== undefined) {
          const estimator =
            input.estimateCandidateCost ??
            (composition.attemptCostEstimator !== undefined
              ? createClosureAwareCandidateCostEstimator(composition.attemptCostEstimator, (id) =>
                  runs.get(id)
                )
              : undefined);
          const refreshed = buildControlProjection({
            root: ledgerRoot,
            frame: ledgerFrame,
            ledger: latest.ledger,
            nowWallMs: composition.clock.nowWallMs(),
            currentHostEpoch: composition.clock.hostEpoch ?? 'default-epoch',
            isTrusted: true,
            hasTryNowDispatcher: true,
            ...(estimator !== undefined ? { estimateCandidateCost: estimator } : {}),
            ...(composition.attemptCostEstimator?.readLiveHostCapMicrousd !== undefined
              ? { liveHostCapMicrousd: composition.attemptCostEstimator.readLiveHostCapMicrousd() }
              : {})
          });
          return Object.freeze({
            ...acknowledgement,
            generation: ledgerFrame.frameGeneration ?? acknowledgement.generation,
            projection: refreshed
          });
        }
      }
    }
  }

  return acknowledgement;
}
