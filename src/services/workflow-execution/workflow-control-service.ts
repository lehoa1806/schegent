// FR-R5-F03 (T002, T003, T004, T005, T007) — Authoritative nested Workflow
// control service.
//
// Centralizes pause, resume, root/child cancel, retry-phase, retry-invocation,
// and continue-handoff inside a per-queue serialized mutation boundary with:
//   - monotonic `expectedRevision` compare-and-set,
//   - bounded `commandId` idempotency receipts (`MAX_COMMAND_RECEIPTS = 64`),
//   - paired pause/retry marker enforcement (Rule 28),
//   - single-queue lease tenure and fence-loss isolation (Rule 4).
//
// Zero `vscode` imports: shared by both host and headless runtime entry points.

import type { RunRequest } from '../../contracts/run-request';
import type { ControlAdmissionPort, ControlUsageRecord, ExecutionFence } from '../../contracts/control-ledger';
import type { DecisionFieldValue } from '../../contracts/decision-results';
import type { WorkflowLeafTarget } from '../../contracts/workflow-leaf-target';
import type { WorkflowNodeTerminalStatus } from '../../contracts/workflow-definitions';
import {
  appendCommandReceipt,
  assertConnectedRunInvariants,
  attemptsForNode,
  clearInvocationControlMarkers,
  pauseInvocationControlMarkers,
  recordNodeAttempt,
  resolveBoundQueueId,
  resolveRootInvocationId,
  setPendingHandoff,
  upsertInvocationFrame,
  type CommittedCommandReceipt,
  type ConnectedWorkflowRun,
  type NodeAttemptRecord,
  type WorkflowControlOperation,
  type WorkflowInvocationFrame,
  type WorkflowPauseCause
} from '../../state/connected-workflow-run';
import {
  completeComposableNodeAttempt,
  dispatchComposableNode,
  type ComposableWorkflowCoordinatorDeps,
  type ComposableWorkflowStepResult,
  type PhaseAttemptDispatchInput,
  type PhaseAttemptDispatchResult
} from './connected-run-coordinator';
import type { ForEachExecutor } from './foreach-executor';
import type { RepeatExecutor } from './repeat-executor';
import {
  buildWorkflowRunControlProjection,
  type WorkflowRunControlProjection
} from './workflow-control-projector';
import {
  collectAncestorInvocationIds,
  collectSubtreeInvocationIds,
  evaluateControlTransition,
  findLatestLeafPhaseAttempt,
  isTerminalInvocationStatus,
  type WorkflowControlRefusalCode
} from './workflow-control-transition-table';
import { createRunStagingWriter } from './production-workflow-helpers';
import type { DurableAttemptEvidence } from './workflow-recovery-service';
import type { ConnectedRunWriter } from './connected-run-writer';
import type { ControlCommandAcknowledgement } from '../../contracts/sidebar-ipc/workflow-run';
import type { PhaseHandoffCoordinator } from '../phase-context/phase-handoff-coordinator';
import { commitCandidateRetryReceipt } from './candidate-retry-receipt';
import { validateAndApproveContinueHandoff } from './phase-handoff-execution-bridge';
import type { CandidateBlockExecutor } from './candidate-block-executor';
import type {
  CandidateSettlementExtras,
  CandidateSpecResolver
} from './candidate-block-coordinator';
import type { ControlCommandService } from './control-command-service';
import type { AttemptCostEstimator } from './attempt-cost-estimator';
import type { ControlLedgerStore } from './control-ledger-store';
import type { ControlNotificationService } from './control-notification-service';
import type { ControlUsageAccountingService } from './control-usage-accounting';
import { serializeOnWorkflowQueue } from './queue-serialization';
import { buildLockedTryNowRuntimeHooks } from './try-now-dispatch';

export interface ActiveLeafAbortInput {
  readonly runId: string;
  readonly queueId: string;
  readonly invocationId: string;
  readonly nodeId: string;
  readonly attemptId: string;
  readonly queueItemId?: string;
  /** When true, only abort this window's local child process/timer without mutating shared Run/Queue/Audit. */
  readonly localOnly?: boolean;
}

export interface WorkflowControlStore extends ConnectedRunWriter {
  get(connectedRunId: string): ConnectedWorkflowRun | null;
}

export interface WorkflowControlServiceDeps {
  readonly connectedRuns: WorkflowControlStore;
  readonly dispatchPhase: (
    input: PhaseAttemptDispatchInput
  ) => Promise<PhaseAttemptDispatchResult>;
  readonly abortActiveLeaf?: (input: ActiveLeafAbortInput) => Promise<void> | void;
  readonly cancelRetryTimer?: (
    queueId: string,
    runId: string,
    invocationId: string
  ) => void;
  readonly releaseQueueLease?: (
    queueId: string,
    runId: string
  ) => Promise<void> | void;
  readonly verifyLeaseFence?: (queueId: string, runId: string) => boolean | Promise<boolean>;
  readonly isQueuePresent?: (queueId: string) => boolean;
  /**
   * FR-R5-F08 — optional evidence probe used during `resume` on a paused leaf Phase
   * attempt (including `recovery-uncertain-effect`) so an attempt that already
   * settled on disk is recorded as completed rather than re-dispatched.
   */
  readonly checkDurableAttemptEvidence?: (
    runId: string,
    invocationId: string,
    attempt: NodeAttemptRecord
  ) => Promise<DurableAttemptEvidence | null> | DurableAttemptEvidence | null;
  /**
   * FR-R5-F08 — optional queue/task presence check used during `resume` so a paused
   * leaf Phase attempt whose original queue item is still live on the bound queue
   * is reactivated in place rather than duplicated.
   */
  readonly isQueueOrTaskPresent?: (queueId: string, queueItemId?: string) => boolean;
  readonly cancelOrphanedQueueItem?: (
    target: WorkflowLeafTarget
  ) => Promise<void> | void;
  /**
   * FR-R5-F31 — optional candidate-block control command service used to redirect
   * generic `retry-phase` commands on block-owned leaves through the shared
   * candidate control authority so they cannot spawn separately or restore
   * exhausted candidate/block attempt counters.
   */
  readonly controlCommandService?: ControlCommandService;
  readonly controlAdmission?: ControlAdmissionPort | undefined;
  readonly repeatExecutor?: RepeatExecutor | undefined;
  readonly forEachExecutor?: ForEachExecutor | undefined;
  readonly candidateBlockExecutor?: CandidateBlockExecutor | undefined;
  readonly resolveCandidateSpec?: CandidateSpecResolver | undefined;
  readonly ledgerStore?: ControlLedgerStore | undefined;
  readonly usageAccounting?: ControlUsageAccountingService | undefined;
  readonly notificationService?: ControlNotificationService | undefined;
  readonly attemptCostEstimator?: AttemptCostEstimator | undefined;
  readonly wakeWorkflowQueue?: ((queueId: string) => void) | undefined;
  readonly phaseHandoffCoordinator?: PhaseHandoffCoordinator | undefined;
  readonly workspaceRoot?: string | undefined;
  readonly resolveExecutionFence?: (run: ConnectedWorkflowRun, queueId: string) => ExecutionFence;
}

export interface WorkflowControlCommandRequest {
  readonly runId: string;
  readonly commandId: string;
  readonly expectedRevision: number;
  readonly operation: WorkflowControlOperation;
  readonly targetInvocationId?: string;
  readonly targetNodeId?: string;
  readonly pauseCause?: WorkflowPauseCause;
  readonly reason?: string;
  readonly continuationRequest?: RunRequest;
  /** FR-R6-F15 (FR-012) — expected phase-context handoff revision being approved on `continue-handoff`. */
  readonly expectedHandoffRevision?: number;
  readonly now: number;
}

export type WorkflowControlCommandOutcome =
  | {
      readonly accepted: true;
      readonly idempotentReplay: boolean;
      readonly run: ConnectedWorkflowRun;
      readonly receipt: CommittedCommandReceipt;
      readonly projection: WorkflowRunControlProjection;
    }
  | {
      readonly accepted: false;
      readonly refusalCode: WorkflowControlRefusalCode;
      readonly reason: string;
      readonly currentRevision: number | null;
      readonly run: ConnectedWorkflowRun | null;
      readonly projection: WorkflowRunControlProjection | null;
    };

interface StagingBuffer {
  readonly writer: ConnectedRunWriter;
  readonly dispatchedQueueItemIds: string[];
  readonly current: () => ConnectedWorkflowRun;
  readonly set: (run: ConnectedWorkflowRun) => void;
}

/**
 * What a dispatching control step reports back to `executeCommandLocked`.
 *
 * `undispatched` is set when the step needed a Phase attempt to start and the
 * coordinator answered with anything other than `phase-dispatched` (the queue
 * refused the item, a binding no longer resolves, the closure is invalid). The
 * command is then refused instead of committed: no attempt is spent against
 * `maxPhaseAttempts`, and no frame is left claiming an attempt that never started.
 */
interface DispatchStepOutcome {
  readonly spawnedInvocationId?: string;
  readonly spawnedAttemptId?: string;
  readonly undispatched?: ComposableWorkflowStepResult;
}

/**
 * Name why a control step could not start a Phase attempt.
 *
 * A failed dispatch cascades up the call chain, so the step result carries the
 * outermost frame's `unhandled-node-failure`. The cause lives on the deepest
 * frame the step failed: it is the one frame the staged run changed that is now
 * `failed`, so frames that were already failed before the command are skipped.
 */
function describeUndispatchedStep(
  before: ConnectedWorkflowRun,
  staged: ConnectedWorkflowRun,
  step: ComposableWorkflowStepResult
): string {
  const beforeFrames = new Map(Object.entries(before.invocations ?? {}));
  let deepest: WorkflowInvocationFrame | undefined;
  for (const frame of Object.values(staged.invocations ?? {})) {
    if (frame.status !== 'failed' || frame.failureCode === undefined) continue;
    if (beforeFrames.get(frame.invocationId) === frame) continue;
    if (deepest === undefined || frame.depth > deepest.depth) deepest = frame;
  }
  if (deepest?.failureCode !== undefined) return deepest.failureCode;
  return step.outcome === 'workflow-failed' ? step.failureCode : step.outcome;
}

const stagedDispatchedByWriter = new WeakMap<ConnectedRunWriter, string[]>();

function createStagingWriter(initial: ConnectedWorkflowRun): StagingBuffer {
  const staging = createRunStagingWriter(initial);
  const dispatchedQueueItemIds: string[] = [];
  stagedDispatchedByWriter.set(staging.writer, dispatchedQueueItemIds);
  return {
    ...staging,
    dispatchedQueueItemIds
  };
}

function cancelNonTerminalFrame(
  frame: WorkflowInvocationFrame,
  now: number
): WorkflowInvocationFrame {
  let updated: WorkflowInvocationFrame = {
    ...frame, activeNodeId: null, status: 'canceled', completedAt: now, pendingHandoff: null,
    controlMarkers: clearInvocationControlMarkers(frame.controlMarkers)
  };
  for (const attempts of Object.values(updated.attemptsByNodeId)) {
    const last = attempts[attempts.length - 1];
    if (
      last !== undefined &&
      (last.status === 'in-flight' || last.status === 'pending' || last.status === 'paused' || last.status === 'pending-dispatch')
    ) {
      updated = recordNodeAttempt(updated, { ...last, status: 'canceled', completedAt: now });
    }
  }
  return updated;
}

function findInFlightLeafAttempts(
  run: ConnectedWorkflowRun,
  invocationIds: readonly string[]
): readonly { frame: WorkflowInvocationFrame; attempt: NodeAttemptRecord }[] {
  const results: { frame: WorkflowInvocationFrame; attempt: NodeAttemptRecord }[] = [];
  const invocations = run.invocations ?? {};
  for (const id of invocationIds) {
    const frame = Object.hasOwn(invocations, id) ? invocations[id] : undefined;
    if (frame === undefined) continue;
    for (const attempts of Object.values(frame.attemptsByNodeId)) {
      for (const attempt of attempts) {
        if ((attempt.status === 'in-flight' || attempt.status === 'pending') && attempt.nodeKind === 'phase') {
          results.push({ frame, attempt });
        }
      }
    }
  }
  return results;
}

function findNewChildInvocationId(
  before: ConnectedWorkflowRun,
  after: ConnectedWorkflowRun
): string | undefined {
  const beforeIds = new Set(Object.keys(before.invocations ?? {}));
  for (const id of Object.keys(after.invocations ?? {})) {
    if (!beforeIds.has(id)) return id;
  }
  return undefined;
}

function reactivateFrame(
  frame: WorkflowInvocationFrame,
  resetOutputs: boolean
): WorkflowInvocationFrame {
  const {
    completedAt: _completedAt,
    failureCode: _failureCode,
    failureMessage: _failureMessage,
    ...rest
  } = frame;
  return {
    ...rest,
    status: 'in-flight',
    ...(resetOutputs ? { resolvedOutputs: Object.freeze({}) } : {}),
    controlMarkers: clearInvocationControlMarkers(frame.controlMarkers)
  };
}

export class WorkflowControlService {
  constructor(private readonly deps: WorkflowControlServiceDeps) {}

  private coordinatorDeps(writer: ConnectedRunWriter): ComposableWorkflowCoordinatorDeps {
    const {
      controlAdmission,
      repeatExecutor,
      forEachExecutor,
      candidateBlockExecutor,
      resolveCandidateSpec,
      ledgerStore,
      usageAccounting,
      notificationService,
      attemptCostEstimator,
      phaseHandoffCoordinator,
      workspaceRoot,
      resolveExecutionFence,
      cancelOrphanedQueueItem
    } = this.deps;
    const stagedDispatched = stagedDispatchedByWriter.get(writer);
    const isStaged = writer !== this.deps.connectedRuns;
    const effectiveControlAdmission: ControlAdmissionPort | undefined =
      controlAdmission === undefined || !isStaged
        ? controlAdmission
        : {
            prepareAttempt: (inp) => controlAdmission.prepareAttempt(inp),
            commitAttempt: (tok) => controlAdmission.commitAttempt(tok),
            ...(controlAdmission.settleAttempt !== undefined ? { settleAttempt: (inp) => controlAdmission.settleAttempt!(inp) } : {}),
            ...(controlAdmission.rollbackUnspawnedAttempt !== undefined ? { rollbackUnspawnedAttempt: (inp) => controlAdmission.rollbackUnspawnedAttempt!(inp) } : {}),
            ...(controlAdmission.releaseUnstartedRootLink !== undefined ? { releaseUnstartedRootLink: (inp) => controlAdmission.releaseUnstartedRootLink!(inp) } : {}),
            ...(controlAdmission.listRootRunIds !== undefined ? { listRootRunIds: () => controlAdmission.listRootRunIds!() } : {})
          };
    return {
      connectedRuns: writer,
      dispatchPhase:
        stagedDispatched === undefined
          ? this.deps.dispatchPhase
          : async (input) => {
              const res = await this.deps.dispatchPhase(input);
              if (res.outcome === 'dispatched') stagedDispatched.push(res.queueItemId);
              return res;
            },
      deferTerminalPinRelease: isStaged,
      ...(effectiveControlAdmission !== undefined ? { controlAdmission: effectiveControlAdmission } : {}),
      ...(repeatExecutor !== undefined ? { repeatExecutor } : {}),
      ...(forEachExecutor !== undefined ? { forEachExecutor } : {}),
      ...(candidateBlockExecutor !== undefined ? { candidateBlockExecutor } : {}),
      ...(resolveCandidateSpec !== undefined ? { resolveCandidateSpec } : {}),
      ...(ledgerStore !== undefined ? { ledgerStore } : {}),
      ...(usageAccounting !== undefined ? { usageAccounting } : {}),
      ...(notificationService !== undefined ? { notificationService } : {}),
      ...(attemptCostEstimator !== undefined ? { attemptCostEstimator } : {}),
      ...(phaseHandoffCoordinator !== undefined ? { phaseHandoffCoordinator } : {}),
      ...(workspaceRoot !== undefined ? { workspaceRoot } : {}),
      ...(resolveExecutionFence !== undefined ? { resolveExecutionFence } : {}),
      ...(cancelOrphanedQueueItem !== undefined ? { cancelOrphanedQueueItem } : {})
    };
  }

  /**
   * Serialize an async operation on `queueId` in strict FIFO order.
   */
  public serializeOnQueue<T>(queueId: string, fn: () => Promise<T>): Promise<T> {
    return serializeOnWorkflowQueue(queueId, fn);
  }

  /**
   * Execute a candidate-block `ControlCommandEnvelope` (`version: 1`) directly
   * through the configured `ControlCommandService`.
   */
  public async executeCandidateControlCommand(
    rawCommand: unknown
  ): Promise<ControlCommandAcknowledgement> {
    if (this.deps.controlCommandService === undefined) {
      return Object.freeze({
        version: 1,
        commandId: '00000000-0000-0000-0000-000000000000',
        outcome: 'refused',
        generation: 0,
        reason: 'unknown-target'
      });
    }
    return this.deps.controlCommandService.executeControlCommand(rawCommand);
  }

  /**
   * Execute a control command (`pause`, `resume`, `cancel`, `retry-phase`,
   * `retry-invocation`, `continue-handoff`) inside the per-queue serialized
   * mutation boundary.
   */
  public async executeCommand(
    request: WorkflowControlCommandRequest
  ): Promise<WorkflowControlCommandOutcome> {
    const initialLookup = this.deps.connectedRuns.get(request.runId);
    const lockKey =
      initialLookup !== null ? resolveBoundQueueId(initialLookup) : `run:${request.runId}`;
    return this.serializeOnQueue(lockKey, () => this.executeCommandLocked(request));
  }

  /**
   * Complete an in-flight node attempt inside the same per-queue serialization
   * boundary so completion/control races settle deterministically.
   */
  public async completeNodeAttemptSerialized(input: {
    readonly runId: string;
    readonly invocationId: string;
    readonly nodeId: string;
    readonly attemptIndex?: number;
    readonly status: WorkflowNodeTerminalStatus;
    readonly completedAt: number;
    readonly declaredOutputs?: NodeAttemptRecord['declaredOutputs'];
    readonly decisionResults?: Readonly<Record<string, DecisionFieldValue>>;
    readonly verdict?: 'pass' | 'fail' | null;
    readonly failureCode?: string;
    readonly candidateExtras?: CandidateSettlementExtras;
    readonly usageRecord?: ControlUsageRecord;
  }): Promise<
    | ComposableWorkflowStepResult
    | { readonly outcome: 'ignored-not-in-flight'; readonly run: ConnectedWorkflowRun }
  > {
    const initialLookup = this.deps.connectedRuns.get(input.runId);
    const lockKey =
      initialLookup !== null ? resolveBoundQueueId(initialLookup) : `run:${input.runId}`;

    return this.serializeOnQueue(lockKey, async () => {
      const currentRun = this.deps.connectedRuns.get(input.runId);
      if (currentRun === null) {
        return { outcome: 'rejected-stale', current: null };
      }
      const frame =
        currentRun.invocations !== undefined &&
        Object.hasOwn(currentRun.invocations, input.invocationId)
          ? currentRun.invocations[input.invocationId]
          : undefined;
      if (frame === undefined || frame.status !== 'in-flight') {
        return { outcome: 'ignored-not-in-flight', run: currentRun };
      }
      const attempts = attemptsForNode(frame, input.nodeId);
      const targetAttempt =
        input.attemptIndex === undefined
          ? attempts[attempts.length - 1]
          : attempts.find((a) => a.attemptIndex === input.attemptIndex);
      if (targetAttempt === undefined || (targetAttempt.status !== 'in-flight' && targetAttempt.status !== 'pending')) {
        return { outcome: 'ignored-not-in-flight', run: currentRun };
      }

      const result = await completeComposableNodeAttempt(
        this.coordinatorDeps(this.deps.connectedRuns),
        {
          run: currentRun,
          invocationId: input.invocationId,
          nodeId: input.nodeId,
          ...(input.attemptIndex !== undefined ? { attemptIndex: input.attemptIndex } : {}),
          status: input.status,
          completedAt: input.completedAt,
          ...(input.declaredOutputs !== undefined
            ? { declaredOutputs: input.declaredOutputs }
            : {}),
          ...(input.decisionResults !== undefined
            ? { decisionResults: input.decisionResults }
            : {}),
          ...(input.verdict !== undefined ? { verdict: input.verdict } : {}),
          ...(input.failureCode !== undefined ? { failureCode: input.failureCode } : {}),
          ...(input.candidateExtras !== undefined ? { candidateExtras: input.candidateExtras } : {}),
          ...(input.usageRecord !== undefined ? { usageRecord: input.usageRecord } : {})
        }
      );

      if (
        (result.outcome === 'workflow-completed' ||
          result.outcome === 'workflow-failed' ||
          result.outcome === 'workflow-canceled') &&
        this.deps.releaseQueueLease !== undefined
      ) {
        const rootId = resolveRootInvocationId(result.run);
        const rootFrame = result.run.invocations?.[rootId];
        if (rootFrame !== undefined && isTerminalInvocationStatus(rootFrame.status)) {
          await this.deps.releaseQueueLease(
            resolveBoundQueueId(result.run),
            result.run.connectedRunId
          );
        }
      }
      return result;
    });
  }

  private async executeCommandLocked(
    request: WorkflowControlCommandRequest
  ): Promise<WorkflowControlCommandOutcome> {
    const run = this.deps.connectedRuns.get(request.runId);
    if (run === null) {
      return {
        accepted: false,
        refusalCode: 'run-not-found',
        reason: `Run '${request.runId}' was not found.`,
        currentRevision: null,
        run: null,
        projection: null
      };
    }

    const queueId = resolveBoundQueueId(run);

    // 1. Check idempotency ledger first (survives post-commit pre-ack retries).
    const existingReceipt = (run.commandReceipts ?? []).find(
      (entry) => entry.commandId === request.commandId
    );
    if (existingReceipt !== undefined) {
      const requestedInv = request.targetInvocationId ?? resolveRootInvocationId(run);
      const matches = existingReceipt.operation === request.operation && existingReceipt.targetInvocationId === requestedInv &&
        (request.targetNodeId === undefined || existingReceipt.targetNodeId === undefined || existingReceipt.targetNodeId === request.targetNodeId);
      if (!matches) {
        return { accepted: false, refusalCode: 'invalid-state-for-operation', reason: `Command id '${request.commandId}' already committed for another target.`, currentRevision: run.revision, run, projection: buildWorkflowRunControlProjection(run) };
      }
      return { accepted: true, idempotentReplay: true, run, receipt: existingReceipt, projection: buildWorkflowRunControlProjection(run) };
    }

    // 2. Check window primacy / lease fence before mutating or touching runner.
    if (this.deps.verifyLeaseFence !== undefined && !(await this.deps.verifyLeaseFence(queueId, run.connectedRunId))) {
      const allIds = collectSubtreeInvocationIds(run, resolveRootInvocationId(run));
      for (const { frame, attempt } of findInFlightLeafAttempts(run, allIds)) {
        await this.deps.abortActiveLeaf?.({
          runId: run.connectedRunId, queueId, invocationId: frame.invocationId,
          nodeId: attempt.nodeId, attemptId: attempt.attemptId, localOnly: true,
          ...(attempt.queueItemId !== undefined ? { queueItemId: attempt.queueItemId } : {})
        });
      }
      return {
        accepted: false, refusalCode: 'fence-lost', reason: `Window lost lease primacy for queue '${queueId}'.`,
        currentRevision: run.revision, run, projection: buildWorkflowRunControlProjection(run)
      };
    }

    // 3. Check bound queue presence.
    if (this.deps.isQueuePresent !== undefined && !this.deps.isQueuePresent(queueId)) {
      return {
        accepted: false,
        refusalCode: 'queue-deleted',
        reason: `Bound queue '${queueId}' no longer exists.`,
        currentRevision: run.revision,
        run,
        projection: buildWorkflowRunControlProjection(run)
      };
    }

    // 4. Verify expectedRevision compare-and-set token.
    if (run.revision !== request.expectedRevision) {
      return {
        accepted: false,
        refusalCode: 'stale-revision',
        reason: `Expected revision ${request.expectedRevision}, but run is at revision ${run.revision}.`,
        currentRevision: run.revision,
        run,
        projection: buildWorkflowRunControlProjection(run)
      };
    }

    // 5. Redirect generic `retry-phase` targeting a candidate-block-owned invocation
    //    through `ControlCommandService` (FR-R5-F31-T05) so it cannot spawn separately
    //    or bypass exhausted candidate/block counters.
    const candidateTargetFrameId = request.targetInvocationId ?? resolveRootInvocationId(run);
    const candidateLedgerRunId = run.controlState?.ledgerRunId ?? run.connectedRunId;
    if (
      request.operation === 'retry-phase' &&
      this.deps.controlCommandService !== undefined &&
      this.deps.controlCommandService.hasCandidateFrame(candidateLedgerRunId, candidateTargetFrameId)
    ) {
      const redirected = await this.deps.controlCommandService.redirectLegacyRetryPhase(
        { commandId: request.commandId, rootRunId: candidateLedgerRunId, queueId, invocationId: candidateTargetFrameId, ...(request.targetNodeId !== undefined ? { candidateId: request.targetNodeId } : {}) },
        buildLockedTryNowRuntimeHooks({ ...this.deps, readLiveHostCapMicrousd: () => this.deps.attemptCostEstimator?.readLiveHostCapMicrousd?.() })
      );
      if (redirected.outcome === 'refused') {
        const mappedRefusal: WorkflowControlRefusalCode =
          redirected.reason === 'spend-limit-reached' || redirected.reason === 'spend-unverifiable' ? 'spend-bound-exceeded'
            : redirected.reason === 'candidate-ineligible' ? 'retry-bound-exceeded'
              : redirected.reason === 'stale-generation' ? 'stale-revision' : 'invalid-state-for-operation';
        return { accepted: false, refusalCode: mappedRefusal, reason: `Candidate-block retry refused (${redirected.reason ?? 'illegal-state'}).`, currentRevision: run.revision, run, projection: buildWorkflowRunControlProjection(run) };
      }
      return commitCandidateRetryReceipt({ run: this.deps.connectedRuns.get(run.connectedRunId) ?? run, request, candidateTargetFrameId, writer: this.deps.connectedRuns });
    }

    // 6. Evaluate control transition table.
    const decision = evaluateControlTransition({
      run,
      operation: request.operation,
      ...(request.targetInvocationId !== undefined
        ? { targetInvocationId: request.targetInvocationId }
        : {}),
      ...(request.targetNodeId !== undefined ? { targetNodeId: request.targetNodeId } : {})
    });
    if (!decision.allowed) {
      return {
        accepted: false,
        refusalCode: decision.refusalCode,
        reason: decision.reason,
        currentRevision: run.revision,
        run,
        projection: buildWorkflowRunControlProjection(run)
      };
    }

    const staging = createStagingWriter(run);
    let spawnedInvocationId: string | undefined;
    let spawnedAttemptId: string | undefined;
    let undispatched: ComposableWorkflowStepResult | undefined;

    switch (request.operation) {
      case 'pause': {
        await this.applyPause(
          staging,
          run,
          queueId,
          decision.targetInvocationId,
          decision.affectedInvocationIds,
          request.pauseCause ?? 'operator-pause',
          request.now
        );
        break;
      }
      case 'resume': {
        const out = await this.applyResume(
          staging,
          run,
          decision.targetInvocationId,
          decision.affectedInvocationIds,
          request.now
        );
        spawnedAttemptId = out.spawnedAttemptId;
        undispatched = out.undispatched;
        break;
      }
      case 'cancel': {
        await this.applyCancel(
          staging,
          run,
          queueId,
          decision.targetInvocationId,
          decision.affectedInvocationIds,
          decision.isRootTarget,
          request.now
        );
        break;
      }
      case 'retry-phase': {
        const out = await this.applyRetryPhase(
          staging,
          run,
          decision.targetInvocationId,
          decision.targetNodeId ?? '',
          request.now
        );
        spawnedAttemptId = out.spawnedAttemptId;
        undispatched = out.undispatched;
        break;
      }
      case 'retry-invocation': {
        const out = await this.applyRetryInvocation(
          staging,
          run,
          decision.targetInvocationId,
          decision.affectedInvocationIds,
          request.now
        );
        spawnedInvocationId = out.spawnedInvocationId;
        spawnedAttemptId = out.spawnedAttemptId;
        undispatched = out.undispatched;
        break;
      }
      case 'continue-handoff': {
        const out = await this.applyContinueHandoff(
          staging,
          run,
          decision.targetInvocationId,
          decision.targetNodeId ?? '',
          request.continuationRequest,
          request.commandId,
          request.now,
          request.expectedHandoffRevision
        );
        if (!out.accepted) {
          return {
            accepted: false,
            refusalCode: out.refusalCode ?? 'handoff-not-pending',
            reason: out.reason ?? 'Pending handoff could not be accepted for the target node.',
            currentRevision: run.revision,
            run,
            projection: buildWorkflowRunControlProjection(run)
          };
        }
        spawnedAttemptId = out.spawnedAttemptId;
        undispatched = out.undispatched;
        break;
      }
    }

    // A control that exists to start a Phase attempt and could not start one is a
    // refusal, not an accepted command: the staged frames are dropped, so the run,
    // its attempt counts and its pending handoff stay exactly as the operator saw them.
    if (undispatched !== undefined) {
      for (const taskId of staging.dispatchedQueueItemIds) {
        await this.deps.cancelOrphanedQueueItem?.({ queueId, taskId });
      }
      return {
        accepted: false,
        refusalCode: 'invalid-state-for-operation',
        reason: `Operation '${request.operation}' did not start a Phase attempt (${describeUndispatchedStep(run, staging.current(), undispatched)}); the run is unchanged.`,
        currentRevision: run.revision,
        run,
        projection: buildWorkflowRunControlProjection(run)
      };
    }

    const afterMutation = staging.current();
    const rootId = resolveRootInvocationId(afterMutation);
    const rootStatus = afterMutation.invocations?.[rootId]?.status ?? 'in-flight';
    const targetStatus =
      afterMutation.invocations?.[decision.targetInvocationId]?.status ?? rootStatus;

    const receipt: CommittedCommandReceipt = Object.freeze({
      commandId: request.commandId,
      operation: request.operation,
      targetInvocationId: decision.targetInvocationId,
      ...(decision.targetNodeId !== null ? { targetNodeId: decision.targetNodeId } : {}),
      committedRevision: run.revision + 1,
      committedAt: request.now,
      resultingRunStatus: rootStatus,
      resultingInvocationStatus: targetStatus,
      ...(spawnedInvocationId !== undefined ? { spawnedInvocationId } : {}),
      ...(spawnedAttemptId !== undefined ? { spawnedAttemptId } : {})
    });

    const withReceipt = appendCommandReceipt(
      { ...afterMutation, revision: run.revision },
      receipt
    );
    assertConnectedRunInvariants(withReceipt);

    const written = await this.deps.connectedRuns.compareAndSetConnectedRun(
      withReceipt,
      run.revision
    );
    if (written.outcome === 'stale') {
      for (const taskId of staging.dispatchedQueueItemIds) {
        await this.deps.cancelOrphanedQueueItem?.({ queueId, taskId });
      }
      const refusalCode: WorkflowControlRefusalCode =
        written.reason === 'ownership-lost'
          ? 'fence-lost'
          : written.reason === 'immutability-violation'
            ? 'invalid-state-for-operation'
            : 'stale-revision';
      const reason =
        written.reason === 'ownership-lost'
          ? 'Window lost workspace primacy or queue lease during command commit.'
          : written.reason === 'immutability-violation'
            ? 'Command commit refused by connected-run immutability guard.'
            : 'Concurrent modification detected during command commit.';
      return {
        accepted: false,
        refusalCode,
        reason,
        currentRevision: written.current?.revision ?? null,
        run: written.current,
        projection: written.current !== null ? buildWorkflowRunControlProjection(written.current) : null
      };
    }

    const finalRootFrame = written.run.invocations?.[rootId];
    if (finalRootFrame !== undefined && (finalRootFrame.status === 'completed' || finalRootFrame.status === 'failed' || finalRootFrame.status === 'canceled')) {
      if (written.run.controlState !== undefined) {
        await this.deps.controlAdmission?.markRootTerminal?.({ ledgerRunId: written.run.controlState.ledgerRunId, connectedRunId: written.run.connectedRunId, status: finalRootFrame.status, completedAt: request.now });
      }
      this.deps.phaseHandoffCoordinator?.releaseTerminalRunPins(written.run.connectedRunId);
      await this.deps.releaseQueueLease?.(queueId, written.run.connectedRunId);
    } else if (request.operation === 'resume' && finalRootFrame?.status === 'in-flight') {
      await this.deps.controlAdmission?.reactivatePausedRoot?.({ ledgerRunId: written.run.controlState?.ledgerRunId ?? written.run.connectedRunId, connectedRunId: written.run.connectedRunId, resumedAt: request.now });
    }

    return {
      accepted: true,
      idempotentReplay: false,
      run: written.run,
      receipt,
      projection: buildWorkflowRunControlProjection(written.run)
    };
  }

  private async applyPause(
    staging: StagingBuffer,
    run: ConnectedWorkflowRun,
    queueId: string,
    targetInvocationId: string,
    affectedInvocationIds: readonly string[],
    pauseCause: WorkflowPauseCause,
    now: number
  ): Promise<void> {
    const ancestorIds = collectAncestorInvocationIds(run, targetInvocationId);
    const allPausedIds = Array.from(new Set([...affectedInvocationIds, ...ancestorIds]));
    await this.deps.candidateBlockExecutor?.pauseCandidateBlockFramesForRun({
      rootRunId: run.controlState?.ledgerRunId ?? run.connectedRunId,
      invocationIds: allPausedIds,
      pauseCause,
      nowWallMs: now
    });

    for (const { frame, attempt } of findInFlightLeafAttempts(run, affectedInvocationIds)) {
      await this.deps.abortActiveLeaf?.({
        runId: run.connectedRunId,
        queueId,
        invocationId: frame.invocationId,
        nodeId: attempt.nodeId,
        attemptId: attempt.attemptId,
        ...(attempt.queueItemId !== undefined ? { queueItemId: attempt.queueItemId } : {})
      });
    }

    let nextRun = staging.current();
    for (const invId of allPausedIds) {
      const frame = nextRun.invocations?.[invId];
      if (frame === undefined || isTerminalInvocationStatus(frame.status)) continue;

      this.deps.cancelRetryTimer?.(queueId, run.connectedRunId, invId);

      let updatedFrame: WorkflowInvocationFrame = {
        ...frame,
        status: 'paused',
        controlMarkers: pauseInvocationControlMarkers(frame.controlMarkers, now, pauseCause)
      };

      for (const attempts of Object.values(updatedFrame.attemptsByNodeId)) {
        const last = attempts[attempts.length - 1];
        if (
          last !== undefined &&
          (last.status === 'in-flight' || last.status === 'pending' || last.status === 'pending-dispatch') &&
          last.nodeKind === 'phase'
        ) {
          updatedFrame = recordNodeAttempt(updatedFrame, {
            ...last,
            status: 'paused',
            completedAt: now
          });
        }
      }

      nextRun = upsertInvocationFrame(nextRun, updatedFrame);
    }

    staging.set(nextRun);
  }

  private async applyResume(
    staging: StagingBuffer,
    run: ConnectedWorkflowRun,
    targetInvocationId: string,
    affectedInvocationIds: readonly string[],
    now: number
  ): Promise<DispatchStepOutcome> {
    const ancestorIds = collectAncestorInvocationIds(run, targetInvocationId);
    const allToUnpause = Array.from(new Set([...affectedInvocationIds, ...ancestorIds]));

    let nextRun = staging.current();
    let deepestLeafFrame: WorkflowInvocationFrame | undefined;

    for (const invId of allToUnpause) {
      const frame = nextRun.invocations?.[invId];
      if (frame === undefined || frame.status !== 'paused') continue;

      const restoredStatus =
        frame.pendingHandoff !== undefined &&
        frame.pendingHandoff !== null &&
        frame.pendingHandoff.acceptedEnvelope === undefined
          ? 'waiting-for-handoff'
          : 'in-flight';

      const unpausedFrame: WorkflowInvocationFrame = {
        ...frame,
        status: restoredStatus,
        controlMarkers: clearInvocationControlMarkers(frame.controlMarkers)
      };
      nextRun = upsertInvocationFrame(nextRun, unpausedFrame);

      if (
        affectedInvocationIds.includes(invId) &&
        (deepestLeafFrame === undefined || unpausedFrame.depth >= deepestLeafFrame.depth)
      ) {
        deepestLeafFrame = unpausedFrame;
      }
    }

    staging.set(nextRun);

    if (deepestLeafFrame !== undefined && deepestLeafFrame.status === 'in-flight') {
      const leafAttempt = findLatestLeafPhaseAttempt(deepestLeafFrame);
      const nodeToDispatch =
        leafAttempt?.nodeId ?? deepestLeafFrame.activeNodeId ?? deepestLeafFrame.entryNodeId;
      if (leafAttempt !== undefined && leafAttempt.status === 'paused') {
        const evidence =
          (await this.deps.checkDurableAttemptEvidence?.(
            run.connectedRunId,
            deepestLeafFrame.invocationId,
            leafAttempt
          )) ?? null;
        // A canceled child is the pause's own effect, not an outcome: Resume starts a new attempt.
        if (
          evidence !== null &&
          (evidence.settled === true || evidence.completed === true) &&
          evidence.status !== undefined &&
          evidence.status !== 'canceled'
        ) {
          const settled = await completeComposableNodeAttempt(
            this.coordinatorDeps(staging.writer),
            {
              run: staging.current(),
              invocationId: deepestLeafFrame.invocationId,
              nodeId: leafAttempt.nodeId,
              attemptIndex: leafAttempt.attemptIndex,
              status: evidence.status,
              completedAt: evidence.completedAt ?? now,
              ...(evidence.declaredOutputs !== undefined
                ? { declaredOutputs: evidence.declaredOutputs }
                : {}),
              ...(evidence.decisionResults !== undefined
                ? { decisionResults: evidence.decisionResults }
                : {}),
              ...(evidence.verdict !== undefined ? { verdict: evidence.verdict } : {}),
              ...(evidence.failureCode !== undefined ? { failureCode: evidence.failureCode } : {})
            }
          );
          if (settled.outcome === 'phase-dispatched') {
            return { spawnedAttemptId: settled.attemptId };
          }
          if (
            settled.outcome === 'workflow-completed' ||
            settled.outcome === 'waiting-for-handoff' ||
            settled.outcome === 'workflow-failed' ||
            settled.outcome === 'workflow-canceled'
          ) {
            return {};
          }
          return { undispatched: settled };
        }

        const boundQueueId = resolveBoundQueueId(run);
        if (
          leafAttempt.queueItemId !== undefined &&
          this.deps.isQueueOrTaskPresent?.(boundQueueId, leafAttempt.queueItemId) === true
        ) {
          const { completedAt: _completedAt, ...activeAttemptRest } = leafAttempt;
          const reactivatedAttempt: NodeAttemptRecord = Object.freeze({
            ...activeAttemptRest,
            status: 'in-flight'
          });
          const frameWithReactivated = recordNodeAttempt(deepestLeafFrame, reactivatedAttempt);
          staging.set(upsertInvocationFrame(staging.current(), frameWithReactivated));
          return {};
        }
      }
      const deepestWorkflow =
        staging.current().frozenClosure?.workflowsById[deepestLeafFrame.workflowId];
      const isCandidateBlockFrame = deepestWorkflow?.control?.kind === 'candidate-block';
      if (
        leafAttempt === undefined ||
        leafAttempt.status === 'paused' ||
        (isCandidateBlockFrame && leafAttempt.status !== 'in-flight')
      ) {
        if (isCandidateBlockFrame) {
          await this.deps.controlAdmission?.reactivatePausedRoot?.({
            ledgerRunId: run.controlState?.ledgerRunId ?? run.connectedRunId,
            connectedRunId: run.connectedRunId,
            resumedAt: now
          });
        }
        const dispatched = await dispatchComposableNode(
          this.coordinatorDeps(staging.writer),
          {
            run: staging.current(),
            invocationId: deepestLeafFrame.invocationId,
            nodeId: nodeToDispatch,
            startedAt: now
          }
        );
        return dispatched.outcome === 'phase-dispatched'
          ? { spawnedAttemptId: dispatched.attemptId }
          : { undispatched: dispatched };
      }
    }

    return {};
  }

  private async applyCancel(
    staging: StagingBuffer,
    run: ConnectedWorkflowRun,
    queueId: string,
    targetInvocationId: string,
    affectedInvocationIds: readonly string[],
    isRootTarget: boolean,
    now: number
  ): Promise<void> {
    for (const { frame, attempt } of findInFlightLeafAttempts(run, affectedInvocationIds)) {
      await this.deps.abortActiveLeaf?.({
        runId: run.connectedRunId,
        queueId,
        invocationId: frame.invocationId,
        nodeId: attempt.nodeId,
        attemptId: attempt.attemptId,
        ...(attempt.queueItemId !== undefined ? { queueItemId: attempt.queueItemId } : {})
      });
    }

    let nextRun = staging.current();
    for (const invId of affectedInvocationIds) {
      const frame = nextRun.invocations?.[invId];
      if (frame === undefined || isTerminalInvocationStatus(frame.status)) continue;
      this.deps.cancelRetryTimer?.(queueId, run.connectedRunId, invId);
      nextRun = upsertInvocationFrame(nextRun, cancelNonTerminalFrame(frame, now));
    }

    if (isRootTarget) {
      if (nextRun.pendingHandoff !== undefined && nextRun.pendingHandoff !== null) {
        nextRun = setPendingHandoff(nextRun, null);
      }
      staging.set(nextRun);
      return;
    }

    const targetFrame = nextRun.invocations?.[targetInvocationId];
    if (
      targetFrame !== undefined &&
      targetFrame.parentInvocationId !== null &&
      targetFrame.parentCallNodeId !== null
    ) {
      let parentFrame = nextRun.invocations?.[targetFrame.parentInvocationId];
      if (parentFrame !== undefined) {
        if (parentFrame.status === 'paused') {
          parentFrame = {
            ...parentFrame,
            status: 'in-flight',
            controlMarkers: clearInvocationControlMarkers(parentFrame.controlMarkers)
          };
          nextRun = upsertInvocationFrame(nextRun, parentFrame);
        }
        const parentAttempts = attemptsForNode(parentFrame, targetFrame.parentCallNodeId);
        const parentAttempt = parentAttempts.find(
          (a) => a.childInvocationId === targetInvocationId
        );
        staging.set(nextRun);
        if (parentAttempt !== undefined) {
          await completeComposableNodeAttempt(
            this.coordinatorDeps(staging.writer),
            {
              run: staging.current(),
              invocationId: parentFrame.invocationId,
              nodeId: parentAttempt.nodeId,
              attemptIndex: parentAttempt.attemptIndex,
              status: 'canceled',
              completedAt: now
            }
          );
          return;
        }
      }
    }

    staging.set(nextRun);
  }

  private async applyRetryPhase(
    staging: StagingBuffer,
    run: ConnectedWorkflowRun,
    targetInvocationId: string,
    targetNodeId: string,
    now: number
  ): Promise<DispatchStepOutcome> {
    const ancestorIds = collectAncestorInvocationIds(run, targetInvocationId);
    const chainIds = [targetInvocationId, ...ancestorIds];
    let nextRun = staging.current();

    for (const invId of chainIds) {
      const frame = nextRun.invocations?.[invId];
      if (frame === undefined) continue;
      nextRun = upsertInvocationFrame(nextRun, reactivateFrame(frame, false));
    }

    staging.set(nextRun);

    const dispatched = await dispatchComposableNode(
      this.coordinatorDeps(staging.writer),
      {
        run: staging.current(),
        invocationId: targetInvocationId,
        nodeId: targetNodeId,
        startedAt: now
      }
    );

    return dispatched.outcome === 'phase-dispatched'
      ? { spawnedAttemptId: dispatched.attemptId }
      : { undispatched: dispatched };
  }

  private async applyRetryInvocation(
    staging: StagingBuffer,
    run: ConnectedWorkflowRun,
    targetInvocationId: string,
    affectedInvocationIds: readonly string[],
    now: number
  ): Promise<DispatchStepOutcome> {
    const targetFrame = run.invocations?.[targetInvocationId];
    if (targetFrame === undefined) {
      return {};
    }

    let nextRun = staging.current();
    const isChildTarget =
      targetFrame.parentInvocationId !== null && targetFrame.parentCallNodeId !== null;
    // Round 10 M104: cancel every non-terminal descendant (and a paused child target itself)
    // before restarting so Pause/Resume and restart recovery never resume superseded steps.
    for (const invId of affectedInvocationIds) {
      if (!isChildTarget && invId === targetInvocationId) continue;
      const candidate = nextRun.invocations?.[invId];
      if (candidate === undefined || isTerminalInvocationStatus(candidate.status)) continue;
      nextRun = upsertInvocationFrame(nextRun, cancelNonTerminalFrame(candidate, now));
    }

    if (isChildTarget) {
      const ancestorIds = collectAncestorInvocationIds(nextRun, targetInvocationId);
      for (const ancId of ancestorIds) {
        const ancFrame = nextRun.invocations?.[ancId];
        if (ancFrame === undefined) continue;
        nextRun = upsertInvocationFrame(nextRun, reactivateFrame(ancFrame, true));
      }

      staging.set(nextRun);

      const beforeDispatch = staging.current();
      const dispatched = await dispatchComposableNode(
        this.coordinatorDeps(staging.writer),
        {
          run: beforeDispatch,
          invocationId: targetFrame.parentInvocationId,
          nodeId: targetFrame.parentCallNodeId,
          startedAt: now
        }
      );

      if (dispatched.outcome !== 'phase-dispatched') {
        return { undispatched: dispatched };
      }

      const spawnedInvocationId = findNewChildInvocationId(beforeDispatch, staging.current());
      return {
        spawnedAttemptId: dispatched.attemptId,
        ...(spawnedInvocationId !== undefined ? { spawnedInvocationId } : {})
      };
    }

    if (nextRun.pendingHandoff !== undefined && nextRun.pendingHandoff !== null) {
      nextRun = setPendingHandoff(nextRun, null);
    }
    nextRun = upsertInvocationFrame(nextRun, reactivateFrame(targetFrame, true));
    staging.set(nextRun);

    const dispatched = await dispatchComposableNode(
      this.coordinatorDeps(staging.writer),
      {
        run: staging.current(),
        invocationId: targetInvocationId,
        nodeId: targetFrame.entryNodeId,
        startedAt: now
      }
    );

    return dispatched.outcome === 'phase-dispatched'
      ? { spawnedAttemptId: dispatched.attemptId }
      : { undispatched: dispatched };
  }

  private async applyContinueHandoff(
    staging: StagingBuffer,
    run: ConnectedWorkflowRun,
    targetInvocationId: string,
    targetNodeId: string,
    continuationRequest: RunRequest | undefined,
    commandId: string,
    now: number,
    expectedHandoffRevision?: number
  ): Promise<
    DispatchStepOutcome & {
      readonly accepted: boolean;
      readonly refusalCode?: WorkflowControlRefusalCode;
      readonly reason?: string;
    }
  > {
    const validated = await validateAndApproveContinueHandoff({
      stagingWriter: staging.writer,
      stagedRun: staging.current(),
      readLiveRun: () => this.deps.connectedRuns.get(run.connectedRunId),
      coordinator: this.deps.phaseHandoffCoordinator,
      run,
      targetInvocationId,
      targetNodeId,
      continuationRequest,
      commandId,
      now,
      expectedHandoffRevision
    });
    if (!validated.accepted) return validated;

    const dispatched = await dispatchComposableNode(
      this.coordinatorDeps(staging.writer),
      {
        run: staging.current(),
        invocationId: targetInvocationId,
        nodeId: targetNodeId,
        startedAt: now
      }
    );
    return dispatched.outcome === 'phase-dispatched'
      ? { accepted: true, spawnedAttemptId: dispatched.attemptId }
      : { accepted: true, undispatched: dispatched };
  }
}
