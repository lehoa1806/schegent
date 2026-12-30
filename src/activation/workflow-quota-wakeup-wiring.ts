// FR-R3-136 (T1525a) — TRUST CLASSIFICATION: DEFERRED.
// Feature 351 (FR-R10-08 S03 — M070 & L187): wiring `WaitingBlockWakeupCoordinator`
// and reconciling waiting candidate-block wakeups are deferred to `stage2-producers.ts`
// via `runSafety.reconcileComposableWorkflowRuns`, gated on `isWorkspaceTrusted()` and
// `lock.hasPrimacy()`. Actual wakeups execute only on trusted primary timer / capacity
// events and never auto-promote paused or `idle-pending` queues (Hard Rules 32 and 33).

import * as vscode from 'vscode';
import type { ConnectedWorkflowRun } from '../state/connected-workflow-run';
import type { ConnectedRunWriteResult } from '../state/workspace-state';
import type {
  PhaseAttemptDispatchInput,
  PhaseAttemptDispatchResult
} from '../services/workflow-execution/connected-run-coordinator';
import type { ProductionWorkflowComposition } from '../services/workflow-execution/production-workflow-composition';
import { WaitingBlockWakeupCoordinator } from '../services/workflow-execution/waiting-block-wakeup-coordinator';

export interface DesktopQuotaWakeupStore {
  getConnectedRuns(): Readonly<Record<string, ConnectedWorkflowRun>>;
  compareAndSetConnectedRun(
    next: ConnectedWorkflowRun,
    expectedRevision: number
  ): Promise<ConnectedRunWriteResult>;
  getQueue?(queueId: string): { readonly queueLifecycle?: string } | undefined;
  canCommitConnectedRun?(): boolean | Promise<boolean>;
}

/**
 * Binds a `WaitingBlockWakeupCoordinator` to `composition` so `ControlWakeupPlanner`
 * `frame-due` callbacks and `QuotaPermitArbiter` / `ControlCommandService` permit
 * releases dispatch eligible waiting candidate-block Runs in strict ascending FIFO
 * `sequence` order while respecting workspace trust, explicit `operator-pause`, and
 * paused / `idle-pending` queue lifecycles (Hard Rules 32 & 33).
 */
export function wireWaitingBlockWakeupsForComposition(input: {
  readonly composition: ProductionWorkflowComposition;
  readonly store: DesktopQuotaWakeupStore;
  readonly workspaceRoot?: string | undefined;
  readonly dispatchPhase: (
    phaseInput: PhaseAttemptDispatchInput
  ) => Promise<PhaseAttemptDispatchResult>;
  readonly wakeWorkflowQueue?: ((queueId: string) => void) | undefined;
  readonly isWorkspaceTrusted?: (() => boolean) | undefined;
}): WaitingBlockWakeupCoordinator {
  const coordinator = new WaitingBlockWakeupCoordinator({
    ledgerStore: input.composition.ledgerStore,
    connectedRuns: {
      get: (id) => {
        const runs = input.store.getConnectedRuns();
        return Object.hasOwn(runs, id) ? runs[id]! : null;
      },
      compareAndSetConnectedRun: (next, rev) =>
        input.store.compareAndSetConnectedRun(next, rev)
    },
    createCoordinatorDeps: () =>
      input.composition.createCoordinatorDeps({
        connectedRuns: {
          compareAndSetConnectedRun: (next, rev) =>
            input.store.compareAndSetConnectedRun(next, rev)
        },
        dispatchPhase: input.dispatchPhase,
        ...(input.workspaceRoot !== undefined ? { workspaceRoot: input.workspaceRoot } : {})
      }),
    isWorkspaceTrusted: input.isWorkspaceTrusted ?? (() => vscode.workspace.isTrusted),
    canCommit: async () =>
      input.store.canCommitConnectedRun === undefined
        ? true
        : (await input.store.canCommitConnectedRun()) === true,
    onPrimacyLost: () => {
      input.composition.wakeupPlanner.dispose();
    },
    isQueueAutoWakeAllowed: (queueId) => {
      const lifecycle = input.store.getQueue?.(queueId)?.queueLifecycle;
      // Hard Rules 32 & 33: never auto-promote operator-paused or idle-pending queues.
      return (
        lifecycle !== 'operator-paused' &&
        lifecycle !== 'paused' &&
        lifecycle !== 'idle-pending'
      );
    },
    wakeWorkflowQueue: input.wakeWorkflowQueue
  });
  input.composition.bindWakeupCoordinator(coordinator);
  return coordinator;
}
