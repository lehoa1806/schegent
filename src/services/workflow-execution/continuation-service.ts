// Feature 089 T005 — continuing a run, below the host seam.
//
// Everything `cmd-continue-workflow.ts` did apart from resolving the workspace
// root and acknowledging the answer now lives here, so the headless entrypoint
// reaches the same gates through the same code rather than through a second
// implementation of them (FR-003, FR-004). Gates 2-7 were already in
// `workflow-launcher.ts` and are untouched; what moved is gate 1, the
// launcher-result to wire-result mapping, and the projection both refusal arms
// carry.
//
// Gate 1 moved rather than staying in the adapter (an amendment to T006's
// wording, recorded in `tasks.md`): `run-not-found` is an outcome the parity
// suite compares, and a gate implemented once per adapter is exactly the second
// implementation FR-003 exists to prevent.
//
// Like its launch sibling, a continuation reads NO catalog. Everything resolves
// from the run's own frozen snapshot (FR-003, FR-004 of feature 088), so a
// Pipeline edited, reordered, or deleted since the launch cannot reach a run
// already underway — there is nothing here to resolve it against.
//
// This module imports no `vscode` and holds no host API. The workspace root and
// the clock arrive as input, as `workflow-launcher.ts` already requires them to,
// and the projector arrives by reference — see `ContinuationDeps`.

import type {
  ConnectedRunProjection,
  ContinueWorkflowPayload,
  ContinueWorkflowResult
} from '../../contracts/sidebar-ipc';
import {
  pauseInvocationControlMarkers,
  recordNodeAttempt,
  resolveBoundQueueId,
  resolveRootInvocationId,
  upsertInvocationFrame,
  type ConnectedWorkflowRun,
  type WorkflowInvocationFrame
} from '../../state/connected-workflow-run';
import {
  collectAncestorInvocationIds,
  collectSubtreeInvocationIds,
  isTerminalInvocationStatus
} from './workflow-control-transition-table';
import type { ChildRunStateReader } from '../../ui/sidebar/connected-run-projector';
import {
  continueWaitingHandoff,
  type ContinueWaitingHandoffDeps,
  type ContinueWaitingHandoffInput,
  type ContinueWaitingHandoffResult
} from './continuation-composer';
import type { NodeRunStartDeps } from './node-run-starter';
import { phaseDispatchResultOf, startPhaseAttempt } from './phase-attempt-start';
import {
  ControlCommandService,
  type ControlCommandServiceDeps
} from './control-command-service';
import {
  getOrCreateProductionWorkflowComposition,
  type ProductionWorkflowComposition
} from './production-workflow-composition';
import { createTryNowDispatcher } from './try-now-dispatch';
import { createClosureAwareCandidateCostEstimator } from './attempt-cost-estimator';
import {
  syncRunAfterBlockResume,
  syncRunAfterUncertainPermitRelease
} from './block-control-sync';
import type { WorkflowLeafControlHooks } from './workflow-leaf-control';
import type { ConnectedRunWriter } from './connected-run-writer';

export {
  continueWaitingHandoff,
  type ContinueWaitingHandoffDeps,
  type ContinueWaitingHandoffInput,
  type ContinueWaitingHandoffResult
};

/**
 * The connected-run store, as a continuation needs it: read one run, read a
 * child's state, and write with a compare-and-set (FR-046).
 *
 * `ConnectedRunPort` in `ui/sidebar/commands/router-types.ts` satisfies this
 * structurally, so the sidebar wires nothing new.
 */
export interface ConnectedRunStore extends ConnectedRunWriter {
  get(connectedRunId: string): ConnectedWorkflowRun | null;
  readonly readChildState: ChildRunStateReader;
}

export interface ContinuationDeps extends NodeRunStartDeps {
  /**
   * Optional on the same terms it is on `RouterDeps`: a window with no launcher
   * wired is a legitimate state, answered as a queue refusal below rather than
   * as a crash.
   */
  readonly connectedRuns?: ConnectedRunStore;
  /**
   * What a Pause or Cancel needs from the window that runs it: stopping the leaf, its countdown,
   * and the fence. Optional because a caller with no controller, the headless entrypoint, has no
   * leaf of its own to stop.
   */
  readonly workflowControlHooks?: WorkflowLeafControlHooks;
  /**
   * Offers a queue its work once a command has queued a leaf on it. The drain is edge-triggered and
   * a command has no driver on the stack, so nothing else would. Optional for the same reason as the
   * hooks above: the headless entrypoint has no drain to offer it to.
   */
  readonly wakeWorkflowQueue?: (queueId: string) => void;
  /**
   * Takes the failed rows a Workflow's Retry answers off the queue. Optional like the hooks above: a
   * headless caller that omits it leaves the new attempt waiting behind the failed row, and on a
   * `halt-on-failure` queue that row reports the halt.
   */
  readonly retireWorkflowFailures?: (run: ConnectedWorkflowRun) => Promise<void>;
  /**
   * The projector's two functions, passed **by reference** rather than as
   * closures over the reader.
   *
   * Injected for the reason `workflow-launcher.ts` already injects eligibility:
   * the fold over recorded decisions belongs to `connected-run-projector.ts`,
   * and deriving it a second time is how the host and the view come to disagree.
   * By reference rather than pre-bound because binding `readChildState` is this
   * service's job — an adapter that had to write the closure itself would be
   * writing the one line that could differ between the two adapters.
   *
   * A value import would be the first `services/` → `ui/` runtime dependency in
   * the repo; every existing one is type-only, and `ChildRunStateReader` above
   * keeps it that way.
   */
  readonly projectRun: (
    run: ConnectedWorkflowRun,
    readChildState: ChildRunStateReader
  ) => ConnectedRunProjection;
  readonly isNodeStartable: (
    run: ConnectedWorkflowRun,
    nodeId: string,
    readChildState: ChildRunStateReader
  ) => boolean;
  /**
   * FR-R5-F31 — optional candidate-block control command service (or deps)
   * shared between the editor `CMD_CONTINUE_WORKFLOW` handler and the headless
   * workflow-run adapter.
   */
  readonly controlCommandService?: ControlCommandService;
  readonly controlCommandServiceDeps?: ControlCommandServiceDeps;
  readonly productionComposition?: ProductionWorkflowComposition;
}

export interface ContinuationInput {
  readonly payload: ContinueWorkflowPayload;
  /** Resolved by the caller; `null` means no folder is open. */
  readonly workspaceRoot: string | null;
  readonly startedAt: number;
}

/** A window with nothing to continue against. */
const LAUNCHER_UNAVAILABLE: ContinueWorkflowResult = {
  outcome: 'rejected-queue',
  reason: 'queue-refused',
  detail: 'launcher-unavailable'
};

/**
 * The projection a refusal carries, or the run-not-found arm when there is nothing
 * left to project.
 *
 * `rejected-stale` reports the *authoritative* record — the one the store holds
 * now, not the one the caller addressed — because the whole point of the arm is to
 * tell a view built on a superseded snapshot what is actually true. A run that has
 * disappeared between gate 1 and gate 2 has no authoritative record, so it is
 * reported as `run-not-found`: the same answer gate 1 would have given a moment
 * earlier, rather than a projection of a run the operator can no longer act on.
 */
function staleResult(
  deps: ContinuationDeps,
  runs: ConnectedRunStore,
  current: ConnectedWorkflowRun | null
): ContinueWorkflowResult {
  if (current === null) return { outcome: 'rejected-run', reason: 'run-not-found' };
  return { outcome: 'rejected-stale', projection: deps.projectRun(current, runs.readChildState) };
}

/**
 * Gate 1, the launcher call, and the mapping of its answer onto the wire.
 *
 * Every arm the wire declares is produced here, which is what lets the Phase 5
 * parity suite compare the two adapters outcome-for-outcome.
 */
async function syncRunAfterBlockPauseOrCancel(
  deps: ContinuationDeps,
  rootRunId: string,
  invocationId: string,
  kind: 'pause' | 'cancel',
  now: number
): Promise<void> {
  const runs = deps.connectedRuns;
  if (runs === undefined) return;
  let current = runs.get(rootRunId);
  if (current === null) return;
  const queueId = resolveBoundQueueId(current);
  const rootInvId = resolveRootInvocationId(current);

  for (let attempt = 0; attempt < 2; attempt += 1) {
    let nextRun: ConnectedWorkflowRun = current;
    const ids =
      kind === 'pause'
        ? Array.from(
            new Set([
              ...collectSubtreeInvocationIds(current, invocationId),
              ...collectAncestorInvocationIds(current, invocationId)
            ])
          )
        : Array.from(
            new Set([
              ...collectSubtreeInvocationIds(current, invocationId),
              ...(invocationId === rootInvId ? [rootInvId] : collectAncestorInvocationIds(current, invocationId))
            ])
          );
    for (const invId of ids) {
      const frame = nextRun.invocations?.[invId];
      if (frame === undefined || isTerminalInvocationStatus(frame.status)) continue;
      deps.workflowControlHooks?.cancelRetryTimer(queueId, rootRunId, invId);
      let updatedFrame: WorkflowInvocationFrame =
        kind === 'pause'
          ? {
              ...frame,
              status: 'paused',
              controlMarkers: pauseInvocationControlMarkers(frame.controlMarkers, now, 'operator-pause')
            }
          : {
              ...frame,
              status: 'canceled',
              completedAt: now,
              activeNodeId: null
            };
      for (const list of Object.values(updatedFrame.attemptsByNodeId)) {
        const last = list.at(-1);
        if (
          last !== undefined &&
          last.nodeKind === 'phase' &&
          (last.status === 'in-flight' || last.status === 'pending' || last.status === 'pending-dispatch')
        ) {
          updatedFrame = recordNodeAttempt(updatedFrame, {
            ...last,
            status: kind === 'pause' ? 'paused' : 'canceled',
            completedAt: now
          });
        }
      }
      nextRun = upsertInvocationFrame(nextRun, updatedFrame);
    }
    const written = await runs.compareAndSetConnectedRun(nextRun, current.revision);
    if (written.outcome === 'written') {
      if (kind === 'cancel') {
        await deps.workflowControlHooks?.releaseQueueLease(queueId, rootRunId);
        deps.productionComposition?.phaseHandoffCoordinator?.releaseTerminalRunPins(rootRunId);
      }
      return;
    }
    if (written.current === null) return;
    current = written.current;
  }
}

export async function continueConnectedRun(
  deps: ContinuationDeps,
  input: ContinuationInput
): Promise<ContinueWorkflowResult> {
  const commandService =
    deps.controlCommandService ??
    deps.productionComposition?.controlCommandService ??
    (deps.controlCommandServiceDeps !== undefined
      ? new ControlCommandService(deps.controlCommandServiceDeps)
      : undefined);

  if (input.payload.controlCommand !== undefined) {
    if (commandService === undefined) return LAUNCHER_UNAVAILABLE;
    const cmd = input.payload.controlCommand;
    const composition = deps.productionComposition;
    const onDispatchTryNow =
      deps.connectedRuns !== undefined && deps.guardedRun !== undefined && composition !== undefined
        ? createTryNowDispatcher({
            connectedRuns: deps.connectedRuns,
            ledgerStore: composition.ledgerStore,
            candidateBlockExecutor: composition.candidateBlockExecutor,
            controlAdmission: composition.controlAdmission,
            dispatchPhase: async (phaseInput) =>
              phaseDispatchResultOf(
                await startPhaseAttempt(deps, phaseInput, input.workspaceRoot, {
                  continuesWorkflow: true
                })
              ),
            resolveExecutionFence: composition.resolveExecutionFence,
            resolveCandidateSpec: composition.effectiveResolveCandidateSpec,
            readLiveHostCapMicrousd: () =>
              composition.attemptCostEstimator?.readLiveHostCapMicrousd?.(),
            phaseHandoffCoordinator: composition.phaseHandoffCoordinator,
            cancelOrphanedQueueItem: deps.workflowControlHooks?.cancelOrphanedQueueItem,
            wakeWorkflowQueue: deps.wakeWorkflowQueue
          })
        : undefined;
    const estimateCandidateCost =
      composition?.attemptCostEstimator !== undefined && deps.connectedRuns !== undefined
        ? createClosureAwareCandidateCostEstimator(composition.attemptCostEstimator, (id) =>
            deps.connectedRuns!.get(id)
          )
        : undefined;
    const acknowledgement = await commandService.executeControlCommand(cmd, {
      ...(estimateCandidateCost !== undefined ? { estimateCandidateCost } : {}),
      ...(onDispatchTryNow !== undefined ? { onDispatchTryNow } : {}),
      ...(deps.workflowControlHooks !== undefined && deps.connectedRuns !== undefined
        ? {
            onTeardownActiveAttempt: async (teardown) => {
              const liveRun = deps.connectedRuns?.get(teardown.rootRunId);
              const inv = liveRun?.invocations?.[teardown.invocationId];
              if (liveRun === null || liveRun === undefined || inv === undefined) return;
              const qId = resolveBoundQueueId(liveRun);
              const targetAttempt = Object.values(inv.attemptsByNodeId)
                .flat()
                .find((a) => a.attemptId === teardown.attemptId)
                ?? Object.values(inv.attemptsByNodeId)
                  .map((list) => list.at(-1))
                  .find(
                    (a) =>
                      a !== undefined &&
                      a.nodeKind === 'phase' &&
                      (a.status === 'in-flight' || a.status === 'pending' || a.status === 'pending-dispatch')
                  );
              if (targetAttempt !== undefined) {
                await deps.workflowControlHooks?.abortActiveLeaf({
                  runId: teardown.rootRunId,
                  queueId: qId,
                  invocationId: teardown.invocationId,
                  nodeId: targetAttempt.nodeId,
                  attemptId: targetAttempt.attemptId,
                  ...(targetAttempt.queueItemId !== undefined
                    ? { queueItemId: targetAttempt.queueItemId }
                    : {})
                });
              }
            }
          }
        : {})
    });
    let finalAcknowledgement = acknowledgement;
    if (acknowledgement.outcome === 'accepted' && deps.connectedRuns !== undefined) {
      if (cmd.action.kind === 'pause' || cmd.action.kind === 'cancel') {
        await syncRunAfterBlockPauseOrCancel(
          deps,
          cmd.rootRunId,
          cmd.invocationId,
          cmd.action.kind,
          input.startedAt
        );
      } else if (cmd.action.kind === 'release-uncertain-permit') {
        if (acknowledgement.projection?.state === 'paused') {
          await syncRunAfterUncertainPermitRelease(
            deps,
            cmd.rootRunId,
            cmd.invocationId,
            input.startedAt
          );
        }
      } else if (cmd.action.kind === 'resume') {
        finalAcknowledgement = await syncRunAfterBlockResume({
          deps,
          composition,
          rootRunId: cmd.rootRunId,
          invocationId: cmd.invocationId,
          workspaceRoot: input.workspaceRoot,
          now: input.startedAt,
          acknowledgement,
          ...(estimateCandidateCost !== undefined ? { estimateCandidateCost } : {})
        });
      }
    }
    return {
      outcome: 'control-acknowledged',
      acknowledgement: finalAcknowledgement
    };
  }

  const runs = deps.connectedRuns;
  if (runs === undefined) return LAUNCHER_UNAVAILABLE;

  // Gate 1.
  const run = runs.get(input.payload.connectedRunId);
  if (run === null) return { outcome: 'rejected-run', reason: 'run-not-found' };

  if (input.payload.operation !== undefined) {
    const composition =
      deps.productionComposition ??
      getOrCreateProductionWorkflowComposition(runs, {
        ...(input.workspaceRoot !== null ? { workspaceRoot: input.workspaceRoot } : {})
      });
    const serviceToRun = composition.createControlService({
      connectedRuns: runs,
      ...(input.workspaceRoot !== null ? { workspaceRoot: input.workspaceRoot } : {}),
      dispatchPhase: async (phaseInput) => {
        if (run.frozenClosure === undefined) {
          return { outcome: 'rejected', reason: 'missing-closure' };
        }
        return phaseDispatchResultOf(
          await startPhaseAttempt(deps, phaseInput, input.workspaceRoot, {
            continuesWorkflow: true
          })
        );
      },
      ...(commandService !== undefined ? { controlCommandService: commandService } : {}),
      ...deps.workflowControlHooks
    });
    const outcome = await serviceToRun.executeCommand({
      runId: run.connectedRunId,
      commandId:
        input.payload.commandId ??
        `${run.connectedRunId}:${input.payload.operation}:${input.payload.expectedRevision}`,
      expectedRevision: input.payload.expectedRevision,
      operation: input.payload.operation,
      ...(input.payload.invocationId !== undefined
        ? { targetInvocationId: input.payload.invocationId }
        : {}),
      targetNodeId: input.payload.nodeId,
      continuationRequest: input.payload.request,
      now: input.startedAt
    });
    if (outcome.accepted) {
      // After the commit, because a refused Retry leaves its failed row standing, and before the wake,
      // because the drain reads that row. Not on a replay: a failure that came after the first delivery
      // is not one this Retry answered.
      const answersFailures =
        input.payload.operation === 'retry-phase' || input.payload.operation === 'retry-invocation';
      if (answersFailures && !outcome.idempotentReplay) {
        await deps.retireWorkflowFailures?.(outcome.run);
      }
      if (outcome.receipt.spawnedAttemptId !== undefined) {
        deps.wakeWorkflowQueue?.(resolveBoundQueueId(outcome.run));
      }
      return {
        outcome: 'started',
        revision: outcome.run.revision,
        queueItemId: outcome.receipt.spawnedAttemptId ?? outcome.receipt.targetInvocationId
      };
    }
    if (outcome.refusalCode === 'run-not-found') {
      return { outcome: 'rejected-run', reason: 'run-not-found' };
    }
    if (outcome.refusalCode === 'stale-revision') {
      return staleResult(deps, runs, outcome.run);
    }
    return {
      outcome: 'rejected-state',
      reason:
        outcome.refusalCode === 'active-descendant-blocks-retry'
          ? 'child-not-terminal'
          : 'node-not-eligible',
      projection: deps.projectRun(outcome.run ?? run, runs.readChildState)
    };
  }

  // Feature 348 (`FR-R10-08` `S05`) — legacy Pipeline-node Workflow continuations
  // are retired. Composable Workflow runs use `controlCommand` or `operation` above.
  // Preserve staleness ordering so stale callers still refresh cleanly, then refuse
  // frame-less legacy continuations without enqueueing work.
  if (run.revision !== input.payload.expectedRevision) {
    return staleResult(deps, runs, run);
  }
  deps.logger.warn(
    `continuation-service: refused legacy Pipeline-node continuation for ${run.connectedRunId} (legacy Pipeline execution retired in S05)`
  );
  return {
    outcome: 'rejected-state',
    reason: 'node-not-eligible',
    projection: deps.projectRun(run, runs.readChildState)
  };
}
