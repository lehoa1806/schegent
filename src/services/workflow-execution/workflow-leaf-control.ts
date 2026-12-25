// The hooks a Workflow control needs from the window that runs it.
//
// `WorkflowControlService` is shared with the headless entrypoint and imports no controller, so
// what can only be answered here (stop this leaf, whose claim is this queue) reaches it as optional
// hooks. The controller is taken through a structural port for the same reason: this module stays
// free of `vscode`, like the rest of the directory.

import { errorMessage } from '../../lib/errors';
import type { SanitizedLogger } from '../../lib/logger';
import type { WorkflowLeafTarget } from '../../contracts/workflow-leaf-target';
import { isWorkflowNodeTerminalStatus } from '../../contracts/workflow-definitions';
import {
  connectedRunOwnsQueueItem,
  type ConnectedWorkflowRun,
  type NodeAttemptRecord
} from '../../state/connected-workflow-run';
import { hasStartedActiveRootWorkflowOnQueue } from '../../state/active-workflow-queue-priority';
import { hasHeldQueueClaim, releaseLeaseLogged } from '../../state/execution-lease';
import { isTerminalRunStatus, type WorkflowRun } from '../../state/workflow-run';
import type { WorkspaceStateStore } from '../../state/workspace-state';
import type { ExecutionLeasePort } from '../auto-drain-coordinator';
import {
  isQueueOwnershipLostOnDisk,
  type AuthoritativeOwnershipStorePort
} from '../execution-lease-release';
import {
  buildDeclaredOutputsFromRun,
  type SettlementEvaluationInput,
  type SettlementEvaluationResult
} from './production-workflow-helpers';
import type { DurableAttemptEvidenceResult } from './workflow-recovery-service';
import type { WorkflowControlServiceDeps } from './workflow-control-service';

export interface WorkflowLeafControlPort {
  cancelActive?(queueId: string): void;
  cancelPendingRetry(queueId: string): void;
  isDriving(queueId: string): boolean;
  drainQueuedWork(queueId: string): Promise<void>;
}

export interface DurableHistoryEvidenceEntry {
  readonly featureId?: string;
  readonly terminalStatus?: string;
  readonly completedAt?: string;
  readonly runOutputs?: WorkflowRun['runOutputs'];
}

export interface ReadDurableAttemptEvidenceInput {
  readonly workflowRun: ConnectedWorkflowRun | null;
  readonly attempt: NodeAttemptRecord;
  readonly runMap?: Readonly<Record<string, WorkflowRun | undefined>>;
  readonly historyEntries?: readonly DurableHistoryEvidenceEntry[];
  readonly workspaceRoot?: string;
  readonly evaluateSettlementOutcome?: (
    input: SettlementEvaluationInput
  ) => Promise<SettlementEvaluationResult>;
  readonly resolveExecutionRoot?: (
    run: Pick<WorkflowRun, 'id' | 'laneId' | 'laneRootRef'>
  ) => Promise<string | undefined>;
}

/**
 * Round 10 M103 / L103 — shared awaited durable-attempt evidence reader used by
 * both Resume (`workflow-leaf-control.ts`) and startup recovery (`run-safety-wiring.ts`).
 * Evaluates terminal live/history Runs through `ResultOperator` when available.
 */
export async function readDurableAttemptEvidence(
  input: ReadDurableAttemptEvidenceInput
): Promise<DurableAttemptEvidenceResult> {
  const { workflowRun, attempt } = input;
  if (attempt.queueItemId === undefined) return { completed: false };
  const phase = workflowRun?.frozenClosure?.phasesById[attempt.targetDefinitionId];

  if (input.runMap !== undefined) {
    const liveMatch = Object.values(input.runMap).find(
      (candidate) => candidate !== undefined && candidate.featureId === attempt.queueItemId
    );
    if (liveMatch !== undefined && isWorkflowNodeTerminalStatus(liveMatch.status)) {
      const declaredOutputs = buildDeclaredOutputsFromRun(liveMatch.runOutputs);
      if (input.evaluateSettlementOutcome !== undefined) {
        const execRoot =
          (await input.resolveExecutionRoot?.(liveMatch)) ?? input.workspaceRoot ?? '';
        const evaluated = await input.evaluateSettlementOutcome({
          attemptId: attempt.attemptId,
          workspaceRoot: execRoot,
          status: liveMatch.status,
          phase,
          declaredOutputs,
          evaluatedAt: liveMatch.lastTransitionAt,
          ...(liveMatch.lastError?.code !== undefined
            ? { failureCode: liveMatch.lastError.code }
            : {})
        });
        return {
          completed: true,
          status: evaluated.status,
          declaredOutputs: evaluated.declaredOutputs,
          ...(evaluated.decisionResults !== undefined
            ? { decisionResults: evaluated.decisionResults }
            : {}),
          ...(evaluated.verdict !== undefined ? { verdict: evaluated.verdict } : {}),
          ...(evaluated.failureCode !== undefined ? { failureCode: evaluated.failureCode } : {}),
          completedAt: liveMatch.lastTransitionAt
        };
      }
      return {
        completed: true,
        status: liveMatch.status,
        declaredOutputs,
        completedAt: liveMatch.lastTransitionAt
      };
    }
  }

  if (input.historyEntries !== undefined) {
    const historyMatch = input.historyEntries.find(
      (entry) => entry.featureId === attempt.queueItemId
    );
    if (
      historyMatch !== undefined &&
      isWorkflowNodeTerminalStatus(historyMatch.terminalStatus)
    ) {
      const parsedCompletedAt =
        typeof historyMatch.completedAt === 'string'
          ? Date.parse(historyMatch.completedAt)
          : Number.NaN;
      const completedAt = Number.isFinite(parsedCompletedAt) ? parsedCompletedAt : Date.now();
      const declaredOutputs = buildDeclaredOutputsFromRun(historyMatch.runOutputs);
      if (input.evaluateSettlementOutcome !== undefined) {
        const evaluated = await input.evaluateSettlementOutcome({
          attemptId: attempt.attemptId,
          workspaceRoot: input.workspaceRoot ?? '',
          status: historyMatch.terminalStatus,
          phase,
          declaredOutputs,
          evaluatedAt: completedAt
        });
        return {
          completed: true,
          status: evaluated.status,
          declaredOutputs: evaluated.declaredOutputs,
          ...(evaluated.decisionResults !== undefined
            ? { decisionResults: evaluated.decisionResults }
            : {}),
          ...(evaluated.verdict !== undefined ? { verdict: evaluated.verdict } : {}),
          ...(evaluated.failureCode !== undefined ? { failureCode: evaluated.failureCode } : {}),
          completedAt
        };
      }
      return {
        completed: true,
        status: historyMatch.terminalStatus,
        declaredOutputs,
        completedAt
      };
    }
  }

  return { completed: false };
}

export interface WorkflowLeafControlDeps {
  readonly controller: WorkflowLeafControlPort;
  /** Stops one leaf and settles what is under it; `workflow-leaf-end.ts` holds the ordering. */
  readonly endLeaf: (target: WorkflowLeafTarget) => Promise<void>;
  readonly executionLease: Pick<ExecutionLeasePort, 'tenureOf' | 'isForeignLeaseHeld'> &
    Partial<Pick<ExecutionLeasePort, 'release'>>;
  readonly logger: Pick<SanitizedLogger, 'warn'>;
  readonly store: Pick<WorkspaceStateStore, 'getRun' | 'getConnectedRun' | 'getQueueRegistry'> &
    Partial<Pick<WorkspaceStateStore, 'getQueue' | 'getRunMap' | 'getHistory' | 'getConnectedRuns'>> &
    AuthoritativeOwnershipStorePort;
  readonly workspaceRoot?: string;
  readonly evaluateSettlementOutcome?: (
    input: SettlementEvaluationInput
  ) => Promise<SettlementEvaluationResult>;
  readonly resolveExecutionRoot?: (
    run: Pick<WorkflowRun, 'id' | 'laneId' | 'laneRootRef'>
  ) => Promise<string | undefined>;
}

export type WorkflowLeafControlHooks = Required<
  Pick<
    WorkflowControlServiceDeps,
    | 'abortActiveLeaf'
    | 'cancelRetryTimer'
    | 'releaseQueueLease'
    | 'verifyLeaseFence'
    | 'isQueuePresent'
  >
> &
  Pick<
    WorkflowControlServiceDeps,
    'cancelOrphanedQueueItem' | 'isQueueOrTaskPresent' | 'checkDurableAttemptEvidence'
  >;

/**
 * Offer a queue its work, once. The drain is edge-triggered, so a command that frees a queue or
 * queues a leaf with no driver on the stack owes it this. A driver still on its way out schedules a
 * drain of its own, after its release, so it is left to do so. What the drain then does with the
 * offer is its own decision: a queue held for a Start stays held.
 */
export function createWorkflowQueueWake(
  deps: Pick<WorkflowLeafControlDeps, 'controller' | 'logger'>
): (queueId: string) => void {
  const { controller, logger } = deps;
  return (queueId) => {
    if (controller.isDriving(queueId)) return;
    void controller.drainQueuedWork(queueId).catch((error: unknown) => {
      logger.warn(`workflow-leaf-control: drain of a Workflow's queue failed: ${errorMessage(error)}`);
    });
  };
}

export function createWorkflowLeafControlHooks(
  deps: WorkflowLeafControlDeps
): WorkflowLeafControlHooks {
  const { controller, endLeaf, executionLease, store } = deps;
  const stopLocalOnly = (queueId: string, taskId: string): void => {
    const current = store.getRun(queueId);
    if (current?.featureId === taskId) {
      controller.cancelActive?.(queueId);
      controller.cancelPendingRetry(queueId);
    }
  };
  return {
    abortActiveLeaf: async (leaf) => {
      if (leaf.queueItemId === undefined) return;
      if (leaf.localOnly === true) {
        stopLocalOnly(leaf.queueId, leaf.queueItemId);
        return;
      }
      await endLeaf({ queueId: leaf.queueId, taskId: leaf.queueItemId });
    },

    // Asked once per frame, and the timer belongs to the queue's Run rather than to a frame, so it
    // is canceled only when that Run is a leaf of this Workflow. An unrelated Task's countdown stays.
    cancelRetryTimer: (queueId, runId) => {
      const current = store.getRun(queueId);
      const owner = store.getConnectedRun(runId);
      if (current === null || owner === null) return;
      if (connectedRunOwnsQueueItem(owner, current.featureId)) {
        controller.cancelPendingRetry(queueId);
      }
    },

    // "Not lost to a rival", never "held": a queue between two leaves holds no lease at all.
    // Also verify authoritative workspace primacy and `.schegent/ownership/` queue state before
    // any pre-CAS leaf cancellation can touch a rival window's Run or queue row.
    verifyLeaseFence: async (queueId) =>
      !(await isQueueOwnershipLostOnDisk({ executionLease, store }, queueId)),

    isQueuePresent: (queueId) =>
      store.getQueueRegistry().entries.some((entry) => entry.id === queueId),

    cancelOrphanedQueueItem: async (target) => {
      if (await isQueueOwnershipLostOnDisk({ executionLease, store }, target.queueId)) {
        stopLocalOnly(target.queueId, target.taskId);
        return;
      }
      await endLeaf(target);
    },

    isQueueOrTaskPresent: (queueId, taskId) => {
      if (!store.getQueueRegistry().entries.some((entry) => entry.id === queueId)) {
        return false;
      }
      const currentRun = store.getRun(queueId);
      if (
        currentRun !== null &&
        currentRun.featureId === taskId &&
        !isWorkflowNodeTerminalStatus(currentRun.status)
      ) {
        return true;
      }
      if (store.getQueue !== undefined) {
        return store
          .getQueue(queueId)
          .requests.some(
            (req) =>
              req.id === taskId &&
              req.status !== 'canceled' &&
              req.status !== 'completed' &&
              req.status !== 'failed'
          );
      }
      return false;
    },

    checkDurableAttemptEvidence: async (workflowRunId, _frameId, attempt) =>
      readDurableAttemptEvidence({
        workflowRun: store.getConnectedRun(workflowRunId),
        attempt,
        ...(store.getRunMap !== undefined ? { runMap: store.getRunMap() } : {}),
        ...(store.getHistory !== undefined
          ? { historyEntries: store.getHistory() as readonly DurableHistoryEvidenceEntry[] }
          : {}),
        ...(deps.workspaceRoot !== undefined ? { workspaceRoot: deps.workspaceRoot } : {}),
        ...(deps.evaluateSettlementOutcome !== undefined
          ? { evaluateSettlementOutcome: deps.evaluateSettlementOutcome }
          : {}),
        ...(deps.resolveExecutionRoot !== undefined
          ? { resolveExecutionRoot: deps.resolveExecutionRoot }
          : {})
      }),

    // 261 BUG-003 (Hard Rule 4): when a root Workflow ends outside an active
    // driver loop (cancel from `waiting-for-handoff`/paused/backoff or recovery
    // `orphaned-canceled`), release its retained bound-slot lease once if held
    // and no active driver, non-terminal leaf Run, or other started root still
    // owns the queue — then wake the queue so waiting work can drain.
    releaseQueueLease: async (queueId: string) => {
      if (controller.isDriving(queueId)) return;
      const occupant = store.getRun(queueId);
      const hasLiveOccupant = occupant !== null && !isTerminalRunStatus(occupant.status);
      const requests = store.getQueue !== undefined ? store.getQueue(queueId).requests : [];
      const hasOtherActiveRoot = hasStartedActiveRootWorkflowOnQueue(
        queueId,
        requests,
        store.getConnectedRuns?.()
      );
      if (
        !hasLiveOccupant &&
        !hasOtherActiveRoot &&
        executionLease.release !== undefined &&
        hasHeldQueueClaim(executionLease, queueId)
      ) {
        await releaseLeaseLogged(
          { release: (id) => executionLease.release!(id) },
          queueId,
          deps.logger
        );
      }
      createWorkflowQueueWake(deps)(queueId);
    }
  };
}
