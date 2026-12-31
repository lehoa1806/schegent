/**
 * R-23 — Extracted D4 crash-window reconciliation for control roots from
 * `control-attempt-admission.ts`.
 *
 * Reconciles prepared/orphaned roots, live running attempts, durable terminal
 * evidence, pre-spawn crashes, and uncertain side-effecting attempts without
 * automatic blind replay.
 *
 * Zero `vscode` imports.
 */

import type {
  ControlAttemptRecord,
  ControlClockPort,
  ControlFrame,
  ControlLedger,
  ControlLedgerErrorCode,
  ExecutionFence,
  ExecutionPermitRecord,
  ProcessEvidencePort,
  RootControlState
} from '../../contracts/control-ledger';
import type { ConnectedWorkflowRun } from '../../state/connected-workflow-run';
import { syncRollupAfterReconcile } from './control-attempt-admission-helpers';
import { ControlLedgerStore, lookupRecord } from './control-ledger-store';

export type ReconcileControlRootDisposition =
  | 'noop'
  | 'cleaned-prepared-root'
  | 'activated-prepared-root'
  | 'missing-ledger-root'
  | 'reattached-running-attempt'
  | 'settled-from-evidence'
  | 'failed-pre-spawn-attempt'
  | 'paused-uncertain-effect';

export interface ReconcileControlRootInput {
  readonly ledgerRunId: string;
  readonly connectedRun: ConnectedWorkflowRun | null;
  readonly newFence: ExecutionFence;
  readonly processEvidencePort?: ProcessEvidencePort | undefined;
}

export interface ReconcileControlRootResult {
  readonly ok: boolean;
  readonly disposition: ReconcileControlRootDisposition;
  readonly ledger?: ControlLedger;
  readonly root?: RootControlState;
  readonly affectedAttemptIds: readonly string[];
  readonly pauseCause?: string;
  readonly errorCode?: ControlLedgerErrorCode;
  readonly message?: string;
}

export interface ReconcileControlRootDeps {
  readonly store: ControlLedgerStore;
  readonly clock: ControlClockPort;
  readonly defaultProcessEvidencePort: ProcessEvidencePort | undefined;
  readonly checkFence: (
    fence: ExecutionFence,
    ledgerRunId: string,
    queueId: string
  ) => Promise<boolean>;
}

/**
 * Reconcile a control root across all five D4 crash windows during recovery.
 */
export async function executeReconcileControlRoot(
  deps: ReconcileControlRootDeps,
  input: ReconcileControlRootInput
): Promise<ReconcileControlRootResult> {
  const readResult = deps.store.read();
  if (!readResult.ok) {
    return {
      ok: false,
      disposition: 'noop',
      affectedAttemptIds: [],
      errorCode: readResult.code,
      message: readResult.message
    };
  }

  const existingRoot = lookupRecord(readResult.ledger.roots, input.ledgerRunId);
  const runHasMatchingLink =
    input.connectedRun?.controlState?.ledgerRunId === input.ledgerRunId &&
    (existingRoot === undefined ||
      existingRoot.connectedRunId === input.connectedRun.connectedRunId);

  // Missing root when ConnectedWorkflowRun claims a link.
  if (existingRoot === undefined) {
    if (runHasMatchingLink) {
      return {
        ok: false, disposition: 'missing-ledger-root', affectedAttemptIds: [],
        pauseCause: 'recovery-uncertain-effect', errorCode: 'control-root-not-found',
        message: `ConnectedWorkflowRun references missing control ledger root '${input.ledgerRunId}'.`
      };
    }
    return { ok: true, disposition: 'noop', ledger: readResult.ledger, affectedAttemptIds: [] };
  }

  const fenceOk = await deps.checkFence(input.newFence, input.ledgerRunId, existingRoot.queueId);
  if (!fenceOk) {
    return {
      ok: false, disposition: 'noop', affectedAttemptIds: [], errorCode: 'stale-execution-fence',
      message: `Cannot reconcile control root '${input.ledgerRunId}' with a stale or invalid fence.`
    };
  }

  // Crash point 1: root prepared in ledger, but ConnectedWorkflowRun never linked it.
  if (!runHasMatchingLink && existingRoot.linkState === 'prepared') {
    const cleaned = await deps.store.mutate<void>(
      { targetRootId: input.ledgerRunId, allowSettlementReserve: true },
      ({ ledger }) => {
        const current = lookupRecord(ledger.roots, input.ledgerRunId);
        if (current === undefined || current.linkState !== 'prepared' || current.connectedRunId !== existingRoot.connectedRunId) {
          return { commit: false, code: 'stale-ledger-revision', message: 'Prepared control root changed before cleanup.' };
        }
        const roots = { ...ledger.roots };
        delete roots[input.ledgerRunId];
        return { commit: true, plan: { nextLedger: { ...ledger, roots }, allowSettlementReserve: true, result: undefined } };
      }
    );
    if (!cleaned.ok) {
      return { ok: false, disposition: 'noop', affectedAttemptIds: [], errorCode: cleaned.code, message: cleaned.message };
    }
    return { ok: true, disposition: 'cleaned-prepared-root', ledger: cleaned.ledger, affectedAttemptIds: [] };
  }

  const nonSettledAttempts = Object.values(existingRoot.attemptsById).filter(
    (a) => a.stage !== 'settled'
  );
  const evidenceByAttemptId = new Map<
    string,
    Awaited<ReturnType<ProcessEvidencePort['inspectAttempt']>>
  >();
  const evidencePort = input.processEvidencePort ?? deps.defaultProcessEvidencePort;
  if (evidencePort !== undefined) {
    for (const attempt of nonSettledAttempts) {
      const snap = await evidencePort.inspectAttempt({
        ledgerRunId: attempt.ledgerRunId,
        connectedRunId: attempt.connectedRunId,
        invocationId: attempt.invocationId,
        nodeId: attempt.nodeId,
        attemptId: attempt.attemptId,
        ...(attempt.queueItemId !== undefined
          ? { queueItemId: attempt.queueItemId }
          : {}),
        ...(attempt.pid !== undefined ? { pid: attempt.pid } : {})
      });
      evidenceByAttemptId.set(attempt.attemptId, snap);
    }
  }

  const mutated = await deps.store.mutate<{
    readonly root: RootControlState;
    readonly disposition: ReconcileControlRootDisposition;
    readonly affectedAttemptIds: readonly string[];
    readonly pauseCause?: string;
  }>(
    {
      targetRootId: input.ledgerRunId,
      allowSettlementReserve: true
    },
    ({ ledger }) => {
      const root = lookupRecord(ledger.roots, input.ledgerRunId);
      if (root === undefined) {
        return {
          commit: false,
          code: 'control-root-not-found',
          message: `Control root '${input.ledgerRunId}' disappeared during reconciliation.`
        };
      }
      if (input.newFence.rootGeneration < root.fence.rootGeneration) {
        return {
          commit: false,
          code: 'stale-execution-fence',
          message: `Reconciliation fence generation (${input.newFence.rootGeneration}) is older than root generation (${root.fence.rootGeneration}).`
        };
      }

      const now = deps.clock.nowWallMs();
      let disposition: ReconcileControlRootDisposition =
        root.linkState === 'prepared' && runHasMatchingLink
          ? 'activated-prepared-root'
          : 'noop';
      const affectedAttemptIds: string[] = [];
      let pauseCause: string | undefined;

      const attemptsById: Record<string, ControlAttemptRecord> = {
        ...root.attemptsById
      };
      const framesByKey: Record<string, ControlFrame> = { ...root.framesByKey };
      const permits: Record<string, ExecutionPermitRecord> = {
        ...ledger.permits
      };
      let reservedMicrousd = root.reservedMicrousd;
      let settledMicrousd = root.settledMicrousd;
      let dispatchedAttempts = root.dispatchedAttempts;
      let uncertainAdded = 0;
      let rootStatus = root.status;

      for (const attempt of Object.values(root.attemptsById)) {
        if (attempt.stage === 'settled') continue;
        affectedAttemptIds.push(attempt.attemptId);
        const evidence = evidenceByAttemptId.get(attempt.attemptId) ?? {
          processState: 'not-found' as const
        };

        if (evidence.processState === 'running') {
          attemptsById[attempt.attemptId] = Object.freeze({
            ...attempt,
            stage: 'started',
            startedAt: attempt.startedAt ?? now,
            fence: input.newFence
          });
          disposition = 'reattached-running-attempt';
          continue;
        }

        if (evidence.durableTerminalStatus !== undefined) {
          const attemptSettledUsd = evidence.settledMicrousd ?? 0;
          attemptsById[attempt.attemptId] = Object.freeze({
            ...attempt,
            stage: 'settled',
            terminalStatus: evidence.durableTerminalStatus,
            settledMicrousd: attemptSettledUsd,
            settledAt: now,
            ...(evidence.durableFailureCode !== undefined
              ? { failureCode: evidence.durableFailureCode }
              : {}),
            ...(evidence.decisionResults !== undefined
              ? { decisionResults: evidence.decisionResults }
              : {})
          });
          reservedMicrousd = Math.max(0, reservedMicrousd - attempt.reservedMicrousd);
          settledMicrousd += attemptSettledUsd;
          if (attempt.permitId !== undefined) {
            const p = lookupRecord(permits, attempt.permitId);
            if (p !== undefined) {
              permits[attempt.permitId] = Object.freeze({
                ...p,
                status: 'released',
                state: 'released',
                releasedAt: now
              });
            }
          }
          disposition = 'settled-from-evidence';
          continue;
        }

        // Crash point 3: committed in `pending-dispatch` (before `recordSpawnIntent`).
        if (attempt.stage === 'pending-dispatch' && !evidence.queueItemPresent) {
          attemptsById[attempt.attemptId] = Object.freeze({
            ...attempt,
            stage: 'settled',
            terminalStatus: 'failed',
            settledMicrousd: 0,
            settledAt: now,
            failureCode: 'crash-before-spawn-intent'
          });
          reservedMicrousd = Math.max(0, reservedMicrousd - attempt.reservedMicrousd);
          if (attempt.permitId !== undefined) {
            const p = lookupRecord(permits, attempt.permitId);
            if (p !== undefined) {
              permits[attempt.permitId] = Object.freeze({
                ...p,
                status: 'released',
                state: 'released',
                releasedAt: now
              });
            }
          }
          const frame = lookupRecord(framesByKey, attempt.frameKey);
          if (frame !== undefined) {
            const { activeAttemptId: _cleared, ...restFrame } = frame;
            let nextCandidateSlots = frame.candidateSlots;
            let nextDispatchedCount = frame.dispatchedCount;
            if (frame.candidateSlots !== undefined && attempt.candidateId !== undefined) {
              const resetCandidateSlot = frame.candidateSlots.some(
                (slot) => slot.candidateId === attempt.candidateId && slot.status === 'in-flight'
              );
              if (resetCandidateSlot) {
                nextCandidateSlots = Object.freeze(
                  frame.candidateSlots.map((slot) => {
                    if (slot.candidateId === attempt.candidateId && slot.status === 'in-flight') {
                      return Object.freeze({
                        ...slot,
                        status: 'eligible' as const,
                        dispatchedAttempts: Math.max(0, slot.dispatchedAttempts - 1)
                      });
                    }
                    return slot;
                  })
                );
                nextDispatchedCount = Math.max(0, frame.dispatchedCount - 1);
                dispatchedAttempts = Math.max(0, dispatchedAttempts - 1);
              }
            }
            framesByKey[attempt.frameKey] = Object.freeze({
              ...restFrame,
              ...(nextCandidateSlots !== undefined ? { candidateSlots: nextCandidateSlots } : {}),
              dispatchedCount: nextDispatchedCount,
              status: 'paused',
              pauseCause: 'crash-before-spawn-intent',
              updatedAt: now
            });
          }
          rootStatus = 'paused';
          pauseCause = 'crash-before-spawn-intent';
          disposition = 'failed-pre-spawn-attempt';
          continue;
        }

        // BUG-001 (FR-008): pending-dispatch attempt whose backing queue item is still live
        // stays pending-dispatch with its fence refreshed rather than pausing as uncertain-effect.
        if (attempt.stage === 'pending-dispatch' && evidence.queueItemPresent === true) {
          attemptsById[attempt.attemptId] = Object.freeze({
            ...attempt,
            fence: input.newFence
          });
          continue;
        }

        // Crash points 4 & 5: `spawn-intent` or `started` with no running process and no durable terminal evidence.
        pauseCause = 'recovery-uncertain-effect';
        rootStatus = 'paused';
        disposition = 'paused-uncertain-effect';
        uncertainAdded += 1;
        if (attempt.permitId !== undefined) {
          const p = lookupRecord(permits, attempt.permitId);
          if (p !== undefined) {
            permits[attempt.permitId] = Object.freeze({
              ...p,
              status: 'held-uncertain',
              state: 'uncertain',
              uncertainReason: 'recovery-uncertain-effect'
            });
          }
        }
        const frame = lookupRecord(framesByKey, attempt.frameKey);
        if (frame !== undefined) {
          framesByKey[attempt.frameKey] = Object.freeze({
            ...frame,
            status: 'paused',
            pauseCause: 'recovery-uncertain-effect',
            updatedAt: now
          });
        }
      }

      const rollupSync = syncRollupAfterReconcile(
        root,
        reservedMicrousd,
        settledMicrousd,
        uncertainAdded
      );
      const nextRoot: RootControlState = Object.freeze({
        ...root,
        linkState:
          root.linkState === 'prepared' && runHasMatchingLink
            ? 'active'
            : root.linkState,
        status: rootStatus,
        fence: Object.freeze({ ...input.newFence }),
        dispatchedAttempts,
        reservedMicrousd,
        settledMicrousd,
        ...rollupSync,
        framesByKey,
        attemptsById,
        ...(pauseCause !== undefined ? { pauseCause } : {}),
        updatedAt: now
      });

      return {
        commit: true,
        plan: {
          nextLedger: {
            ...ledger,
            roots: {
              ...ledger.roots,
              [input.ledgerRunId]: nextRoot
            },
            permits
          },
          targetRootId: input.ledgerRunId,
          allowSettlementReserve: true,
          result: {
            root: nextRoot,
            disposition,
            affectedAttemptIds: Object.freeze(affectedAttemptIds),
            ...(pauseCause !== undefined ? { pauseCause } : {})
          }
        }
      };
    }
  );

  if (!mutated.ok) {
    return { ok: false, disposition: 'noop', affectedAttemptIds: [], errorCode: mutated.code, message: mutated.message };
  }
  return {
    ok: true, disposition: mutated.result.disposition, ledger: mutated.ledger,
    root: mutated.result.root, affectedAttemptIds: mutated.result.affectedAttemptIds,
    ...(mutated.result.pauseCause !== undefined ? { pauseCause: mutated.result.pauseCause } : {})
  };
}
