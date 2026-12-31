// FR-R3-136 (T1525a) — TRUST CLASSIFICATION: NO PRODUCER ACT.
// Pure composable-workflow terminal settlement and recovery wiring extracted from
// `src/activation/run-safety-wiring.ts` (R2-24). All side effects execute only when
// invoked from Stage-2 producers or terminal-run callbacks after trust and primacy checks.

import * as vscode from 'vscode';
import type { BackendRunnerKind } from '../contracts/backend-kinds';
import { isWorkflowNodeTerminalStatus } from '../contracts/workflow-definitions';
import type { WorkflowLeafTarget } from '../contracts/workflow-leaf-target';
import type { SanitizedLogger } from '../lib/logger';
import type { ConnectedWorkflowRun } from '../state/connected-workflow-run';
import type { HistoryStore } from '../state/history-store';
import type { WorkflowRun } from '../state/workflow-run';
import type { ConnectedRunWriteResult, WorkspaceStateStore } from '../state/workspace-state';
import { buildAttemptUsageRecord } from '../services/workflow-execution/attempt-usage-record';
import type {
  PhaseAttemptDispatchInput,
  PhaseAttemptDispatchResult
} from '../services/workflow-execution/connected-run-coordinator';
import { parseRawControlLedger } from '../services/workflow-execution/control-ledger-store';
import type { NodeRunStartDeps } from '../services/workflow-execution/node-run-starter';
import {
  phaseDispatchResultOf,
  startPhaseAttempt
} from '../services/workflow-execution/phase-attempt-start';
import {
  getOrCreateProductionWorkflowComposition,
  getRegisteredProductionWorkflowComposition,
  type ProductionWorkflowComposition
} from '../services/workflow-execution/production-workflow-composition';
import { buildDeclaredOutputsFromRun } from '../services/workflow-execution/production-workflow-helpers';
import {
  createStoreProcessEvidencePort,
  isAttemptPendingInQueue,
  isQueueOrTaskLive,
  reactivateRecoveryPausedConnectedRunForTask
} from '../services/workflow-execution/recovery-liveness-sync';
import { readDurableAttemptEvidence } from '../services/workflow-execution/workflow-leaf-control';
import type { DurableAttemptEvidenceResult } from '../services/workflow-execution/workflow-recovery-service';
import { getSqliteCutoverCoordinator } from './sqlite-cutover-wiring';
import { createDesktopOwnershipFenceForStore } from './workflow-ownership-fence';
import { wireWaitingBlockWakeupsForComposition } from './workflow-quota-wakeup-wiring';

function isDesktopWorkflowStore(candidate: object): candidate is WorkspaceStateStore {
  return (
    'ownership' in candidate &&
    'primacyClaim' in candidate &&
    'runClaimFor' in candidate &&
    'runTenureOf' in candidate &&
    'markRunClaimLost' in candidate &&
    'getRawControlLedger' in candidate
  );
}

function resolveProductionCompositionForStore(
  store: object,
  explicit: ProductionWorkflowComposition | undefined,
  workspaceRoot: string | undefined
): ProductionWorkflowComposition {
  return (
    explicit ??
    getRegisteredProductionWorkflowComposition(store) ??
    getOrCreateProductionWorkflowComposition(store, {
      ...(workspaceRoot !== undefined ? { workspaceRoot } : {}),
      ...(isDesktopWorkflowStore(store)
        ? {
            isWorkspaceTrusted: () => vscode.workspace.isTrusted,
            ...createDesktopOwnershipFenceForStore(store),
            requireLiveFenceVerifier: true
          }
        : {})
    })
  );
}

async function resolveExecutionRootForLeafRun(
  store: object,
  run: Pick<WorkflowRun, 'id' | 'laneId' | 'laneRootRef'>,
  fallbackWorkspaceRoot: string | undefined
): Promise<string> {
  const cutover =
    'getRawControlLedger' in store
      ? getSqliteCutoverCoordinator(store as WorkspaceStateStore)
      : undefined;
  return (
    (await cutover?.getRunLaneCoordinator()?.resolveExecutionRoot({
      runId: run.id,
      laneId: run.laneId,
      laneRootRef: run.laneRootRef
    })) ??
    fallbackWorkspaceRoot ??
    ''
  );
}

function makePhaseDispatcher(deps: {
  readonly workspaceRoot?: string;
  readonly logger: SanitizedLogger;
  readonly historyStore?: Pick<HistoryStore, 'outputsFor'>;
  readonly getGuardedRun?: () => NodeRunStartDeps['guardedRun'] | undefined;
  readonly getDefaultRunnerKind?: () => BackendRunnerKind | undefined;
  readonly isQueuePaused?: (queueId: string) => boolean;
}): (phaseInput: PhaseAttemptDispatchInput) => Promise<PhaseAttemptDispatchResult> {
  return async (phaseInput) => {
    if (deps.isQueuePaused?.(phaseInput.queueId)) {
      return { outcome: 'rejected', reason: 'queue-paused' };
    }
    const guardedRun = deps.getGuardedRun?.();
    if (guardedRun === undefined || phaseInput.run.frozenClosure === undefined) {
      return { outcome: 'rejected', reason: 'launcher-unavailable' };
    }
    const defaultRunnerKind = deps.getDefaultRunnerKind?.();
    const historyStore = deps.historyStore;
    const started = await startPhaseAttempt(
      {
        guardedRun,
        ...(defaultRunnerKind !== undefined ? { defaultRunnerKind } : {}),
        ...(historyStore !== undefined
          ? { readPriorRunOutputs: (runId) => historyStore.outputsFor(runId) }
          : {}),
        logger: deps.logger
      },
      phaseInput,
      deps.workspaceRoot ?? null,
      { continuesWorkflow: true }
    );
    return phaseDispatchResultOf(started);
  };
}

export async function reconcileComposableWorkflowRuns(input: {
  readonly workspaceRoot: string;
  readonly store: {
    getConnectedRuns(): Readonly<Record<string, ConnectedWorkflowRun>>;
    getConnectedRunPresence?(connectedRunId: string): 'present' | 'unreadable-refused' | 'absent';
    getRunMap(): Readonly<Record<string, WorkflowRun | undefined>>;
    compareAndSetConnectedRun(
      next: ConnectedWorkflowRun,
      expectedRevision: number
    ): Promise<ConnectedRunWriteResult>;
    canCommitConnectedRun?(): Promise<boolean>;
    getRawControlLedger?(): unknown;
    getQueueRegistry?(): { readonly entries: readonly { readonly id: string }[] };
    getQueue?(queueId: string): {
      readonly queueLifecycle?: string;
      readonly requests: readonly {
        readonly id: string;
        readonly status: string;
        readonly workflowOccurrence?: { readonly attemptId: string };
      }[];
    };
  };
  readonly historyStore?: Pick<HistoryStore, 'list' | 'outputsFor'>;
  readonly logger: SanitizedLogger;
  readonly getGuardedRun?: () => NodeRunStartDeps['guardedRun'] | undefined;
  readonly getDefaultRunnerKind?: () => BackendRunnerKind | undefined;
  readonly wakeWorkflowQueue?: ((queueId: string) => void) | undefined;
  readonly isQueueOrTaskPresent?: (queueId: string, rootRunId: string) => boolean;
  readonly productionComposition?: ProductionWorkflowComposition;
}): Promise<void> {
  try {
    if (
      input.store.canCommitConnectedRun !== undefined &&
      !(await input.store.canCommitConnectedRun())
    ) {
      return;
    }
    const allRuns = Object.values(input.store.getConnectedRuns()).filter(
      (run) => run.invocations !== undefined
    );
    const rawLedger = input.store.getRawControlLedger?.();
    const ledgerRead = parseRawControlLedger(rawLedger);
    if (!ledgerRead.ok) {
      input.logger.warn(`run-safety-wiring: workflow recovery refused (${ledgerRead.code}). See the SQLite rollback runbook.`);
      return;
    }
    const composition = resolveProductionCompositionForStore(
      input.store,
      input.productionComposition,
      input.workspaceRoot
    );
    const phaseDispatch = makePhaseDispatcher({
      ...input,
      ...(input.store.getQueue !== undefined
        ? {
            isQueuePaused: (queueId: string) =>
              input.store.getQueue!(queueId).queueLifecycle === 'operator-paused'
          }
        : {})
    });
    wireWaitingBlockWakeupsForComposition({
      composition,
      store: input.store,
      workspaceRoot: input.workspaceRoot,
      dispatchPhase: phaseDispatch,
      ...(input.wakeWorkflowQueue !== undefined
        ? { wakeWorkflowQueue: input.wakeWorkflowQueue }
        : {})
    });
    if (allRuns.length === 0 && Object.keys(ledgerRead.ledger.roots).length === 0) return;
    const isProcessAlive = (pid: number): boolean => {
      if (!Number.isSafeInteger(pid) || pid <= 1) return false;
      try {
        process.kill(pid, 0);
        return true;
      } catch (err) {
        return (err as NodeJS.ErrnoException).code === 'EPERM';
      }
    };
    const recovery = composition.createRecoveryService({
      workspaceRoot: input.workspaceRoot,
      connectedRuns: {
        get: (id) => {
          const runs = input.store.getConnectedRuns();
          return Object.hasOwn(runs, id) ? (runs[id] ?? null) : null;
        },
        list: () =>
          Object.values(input.store.getConnectedRuns()).filter(
            (run) => run.invocations !== undefined
          ),
        getPresence: (id) => {
          if (input.store.getConnectedRunPresence !== undefined) {
            return input.store.getConnectedRunPresence(id);
          }
          const runs = input.store.getConnectedRuns();
          return Object.hasOwn(runs, id) ? 'present' : 'absent';
        },
        compareAndSetConnectedRun: (next, rev) =>
          input.store.compareAndSetConnectedRun(next, rev)
      },
      onIsolatedFailure: (failure) => {
        input.logger.warn(
          `run-safety-wiring: isolated connected-run recovery failure (runId=${failure.runId}, reason=${failure.reasonCode})`
        );
      },
      onPreservedRefusedParent: (ref) => {
        input.logger.warn(
          `run-safety-wiring: preserved control ledger root for unreadable/refused parent (ledgerRunId=${ref.ledgerRunId}, connectedRunId=${ref.connectedRunId}, queueId=${ref.queueId})`
        );
      },
      dispatchPhase: phaseDispatch,
      isQueueOrTaskPresent: (queueId, rootRunId) => {
        if (
          input.isQueueOrTaskPresent !== undefined &&
          !input.isQueueOrTaskPresent(queueId, rootRunId)
        ) {
          return false;
        }
        return isQueueOrTaskLive({
          store: input.store,
          historyStore: input.historyStore,
          queueId,
          rootRunId
        });
      },
      isAttemptPendingInQueue: (queueId, _run, _frame, attempt) =>
        isAttemptPendingInQueue({
          store: input.store,
          historyStore: input.historyStore,
          queueId,
          attempt
        }),
      processEvidencePort: createStoreProcessEvidencePort({
        store: input.store,
        historyStore: input.historyStore,
        isProcessAlive
      }),
      ...(input.store.getQueue !== undefined
        ? {
            findMatchingEnqueuedAttempt: (queueId, attempt) =>
              input.store
                .getQueue!(queueId)
                .requests.find(
                  (req) =>
                    req.status !== 'canceled' &&
                    req.workflowOccurrence?.attemptId === attempt.attemptId
                )?.id
          }
        : {}),
      checkDurableAttemptEvidence: async (
        workflowRun,
        _frame,
        attempt
      ): Promise<DurableAttemptEvidenceResult> =>
        readDurableAttemptEvidence({
          workflowRun,
          attempt,
          runMap: input.store.getRunMap(),
          ...(input.historyStore !== undefined
            ? { historyEntries: input.historyStore.list() }
            : {}),
          workspaceRoot: input.workspaceRoot,
          evaluateSettlementOutcome: (inp) => composition.evaluateSettlementOutcome(inp),
          resolveExecutionRoot: (leafRun) =>
            resolveExecutionRootForLeafRun(input.store, leafRun, input.workspaceRoot)
        })
    });
    await recovery.reconcileAllRuns(Date.now());
    const summary = recovery.getLastReconcileSummary();
    if (summary.isolatedFailureCount > 0 || summary.preservedRefusedParentCount > 0) {
      input.logger.warn(
        `run-safety-wiring: connected-workflow recovery summary (isolatedFailures=${summary.isolatedFailureCount}, preservedRefusedParents=${summary.preservedRefusedParentCount})`
      );
    }
  } catch (error) {
    const reasonCode =
      error instanceof Error && /^(?:Error|[A-Z][A-Za-z0-9]{0,39}Error)$/.test(error.name)
        ? error.name
        : 'recovery-error';
    input.logger.warn(`run-safety-wiring: connected-workflow recovery failed (reason=${reasonCode})`);
  }
}

export async function recordConnectedWorkflowTransition(
  input: {
    readonly workspaceRoot?: string;
    readonly historyStore?: Pick<HistoryStore, 'outputsFor'>;
    readonly store: {
      getConnectedRuns(): Readonly<Record<string, ConnectedWorkflowRun>>;
      getRunMap(): Readonly<Record<string, WorkflowRun | undefined>>;
      getHistory(): readonly object[];
      compareAndSetConnectedRun(
        next: ConnectedWorkflowRun,
        expectedRevision: number
      ): Promise<ConnectedRunWriteResult>;
    };
    readonly logger: SanitizedLogger;
    readonly getGuardedRun?: () => NodeRunStartDeps['guardedRun'] | undefined;
    readonly getDefaultRunnerKind?: () => BackendRunnerKind | undefined;
    readonly cancelOrphanedQueueItem?: (target: WorkflowLeafTarget) => Promise<void> | void;
    readonly productionComposition?: ProductionWorkflowComposition;
    readonly observedSpend?: {
      readonly observed: import('../services/spend-bound').RunSpendTotal;
      readonly trust: 'enforced' | 'not-trustworthy';
    };
  },
  run: WorkflowRun
): Promise<void> {
  try {
    const connected: readonly ConnectedWorkflowRun[] = Object.values(
      input.store.getConnectedRuns()
    );
    if (connected.length === 0) return;
    for (const workflowRun of connected) {
      if (workflowRun.invocations !== undefined && isWorkflowNodeTerminalStatus(run.status)) {
        for (const frame of Object.values(workflowRun.invocations)) {
          for (const attempts of Object.values(frame.attemptsByNodeId)) {
            const matchedAttempt = attempts.find(
              (candidate) =>
                candidate.queueItemId === run.featureId &&
                (candidate.status === 'in-flight' || candidate.status === 'pending' || candidate.status === 'paused')
            );
            if (matchedAttempt === undefined) continue;
            const reactivation = await reactivateRecoveryPausedConnectedRunForTask({
              store: input.store,
              taskId: run.featureId,
              logger: input.logger
            });
            if (reactivation.outcome === 'held-explicit-pause') {
              input.logger.warn(
                `run-safety-wiring: skipping terminal settlement for connected run '${workflowRun.connectedRunId}' invocation '${frame.invocationId}' node '${matchedAttempt.nodeId}' attempt '${matchedAttempt.attemptId}' held by explicit pause (${reactivation.pauseCause ?? 'unknown'}).`
              );
              return;
            }
            if (reactivation.outcome === 'stale') {
              input.logger.warn(
                `run-safety-wiring: skipping terminal settlement for connected run '${workflowRun.connectedRunId}' attempt '${matchedAttempt.attemptId}' after stale reactivation CAS.`
              );
              return;
            }
            const composition = resolveProductionCompositionForStore(
              input.store,
              input.productionComposition,
              input.workspaceRoot
            );
            const cutover =
              'getRawControlLedger' in input.store
                ? getSqliteCutoverCoordinator(input.store as WorkspaceStateStore)
                : undefined;
            const execRoot = await resolveExecutionRootForLeafRun(
              input.store,
              run,
              input.workspaceRoot
            );
            const phase =
              workflowRun.frozenClosure?.phasesById[matchedAttempt.targetDefinitionId];
            const evaluated = await composition.evaluateSettlementOutcome({
              attemptId: matchedAttempt.attemptId,
              workspaceRoot: execRoot,
              status: run.status,
              phase,
              declaredOutputs: buildDeclaredOutputsFromRun(run.runOutputs),
              evaluatedAt: run.lastTransitionAt,
              ...(run.lastError?.code !== undefined ? { failureCode: run.lastError.code } : {})
            });
            const controlService = composition.createControlService({
              ...(input.workspaceRoot !== undefined
                ? { workspaceRoot: input.workspaceRoot }
                : {}),
              connectedRuns: {
                get: (id) => {
                  const runs = input.store.getConnectedRuns();
                  return Object.hasOwn(runs, id) ? (runs[id] ?? null) : null;
                },
                compareAndSetConnectedRun: (next, rev) =>
                  input.store.compareAndSetConnectedRun(next, rev)
              },
              dispatchPhase: makePhaseDispatcher(input),
              ...(input.cancelOrphanedQueueItem !== undefined
                ? { cancelOrphanedQueueItem: input.cancelOrphanedQueueItem }
                : {})
            });
            const attemptUsageRecord =
              input.observedSpend !== undefined
                ? buildAttemptUsageRecord({
                    attemptId: matchedAttempt.attemptId,
                    backend: phase?.runner ?? run.defaultRunnerKind ?? 'claude',
                    observed: input.observedSpend.observed,
                    trust: input.observedSpend.trust
                  })
                : undefined;
            const frameWorkflow = workflowRun.frozenClosure?.workflowsById[frame.workflowId];
            const candidateExtras =
              attemptUsageRecord !== undefined &&
              frameWorkflow?.control?.kind === 'candidate-block'
                ? { usageRecord: attemptUsageRecord }
                : undefined;
            const stepResult = await controlService.completeNodeAttemptSerialized({
              runId: workflowRun.connectedRunId,
              invocationId: frame.invocationId,
              nodeId: matchedAttempt.nodeId,
              attemptIndex: matchedAttempt.attemptIndex,
              status: evaluated.status,
              completedAt: run.lastTransitionAt,
              declaredOutputs: evaluated.declaredOutputs,
              ...(evaluated.decisionResults !== undefined
                ? { decisionResults: evaluated.decisionResults }
                : {}),
              ...(evaluated.verdict !== undefined ? { verdict: evaluated.verdict } : {}),
              ...(evaluated.failureCode !== undefined
                ? { failureCode: evaluated.failureCode }
                : {}),
              ...(candidateExtras !== undefined ? { candidateExtras } : {}),
              ...(attemptUsageRecord !== undefined ? { usageRecord: attemptUsageRecord } : {})
            });
            if (
              stepResult.outcome === 'ignored-not-in-flight' ||
              stepResult.outcome === 'rejected-stale' ||
              stepResult.outcome === 'workflow-failed'
            ) {
              input.logger.warn(
                `run-safety-wiring: connected run '${workflowRun.connectedRunId}' invocation '${frame.invocationId}' node '${matchedAttempt.nodeId}' attempt '${matchedAttempt.attemptId}' terminal settlement did not advance (outcome=${stepResult.outcome}).`
              );
            }
            const refreshedWf = input.store.getConnectedRuns()[workflowRun.connectedRunId] as
              | ConnectedWorkflowRun
              | undefined;
            const rootStatus = Object.values(refreshedWf?.invocations ?? {}).find(
              (f) => f.parentInvocationId === null
            )?.status;
            if (
              rootStatus === 'completed' ||
              rootStatus === 'failed' ||
              rootStatus === 'canceled'
            ) {
              cutover?.completeRootExecutionLane({
                rootExecutionId: workflowRun.connectedRunId,
                laneId: run.laneId,
                status: rootStatus
              });
            }
            return;
          }
        }
      }
    }
  } catch (error) {
    // See the docblock: best-effort by design.
    input.logger.warn(
      `run-safety-wiring: connected-workflow routing record failed: ${
        error instanceof Error ? error.message : String(error)
      }`
    );
  }
}
