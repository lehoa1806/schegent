/**
 * Feature 350 (`FR-R10-08` `S02`) — cohesive admission helpers factored out of
 * `control-attempt-admission.ts` (zero `vscode` imports):
 *   - Bounded command-receipt append with `receiptHighWaterGeneration` tracking
 *     for atomic `Try now` receipt + attempt commits (`H32`).
 *   - `ControlRootUsageRollup` synchronization (`reservedMicrousd` &
 *     `uncertainReservationCount`) across multi-attempt commits, recovery, and
 *     unspawned rollbacks.
 *   - Fenced pre-enqueue rollback of never-spawned `pending-dispatch` attempts.
 */

import {
  MAX_CONTROL_COMMAND_RECEIPTS_PER_ROOT,
  type ControlClockPort,
  type ControlCommandReceiptRecord,
  type ControlFrame,
  type ControlLedger,
  type ControlLedgerErrorCode,
  type ControlRootUsageRollup,
  type ExecutionFence,
  type ExecutionPermitRecord,
  type RootControlState
} from '../../contracts/control-ledger';
import { ControlLedgerStore, lookupRecord } from './control-ledger-store';

export function appendBoundedCommandReceipt(
  root: RootControlState,
  receipt: ControlCommandReceiptRecord
): {
  readonly commandReceipts: readonly ControlCommandReceiptRecord[];
  readonly receiptHighWaterGeneration?: number | undefined;
} {
  let receipts = [...(root.commandReceipts ?? []), receipt];
  let highWater = root.receiptHighWaterGeneration;
  if (receipts.length > MAX_CONTROL_COMMAND_RECEIPTS_PER_ROOT) {
    const overflow = receipts.length - MAX_CONTROL_COMMAND_RECEIPTS_PER_ROOT;
    const evicted = receipts.slice(0, overflow);
    receipts = receipts.slice(overflow);
    for (const ev of evicted) {
      highWater =
        highWater !== undefined ? Math.max(highWater, ev.generation) : ev.generation;
    }
  }
  return {
    commandReceipts: Object.freeze(receipts),
    ...(highWater !== undefined ? { receiptHighWaterGeneration: highWater } : {})
  };
}

export function syncRollupReservationDelta(
  root: RootControlState,
  deltaMicrousd: number
): ControlRootUsageRollup | undefined {
  if (root.usageRollup === undefined || deltaMicrousd === 0) {
    return root.usageRollup;
  }
  return Object.freeze({
    ...root.usageRollup,
    reservedMicrousd: Math.max(0, root.usageRollup.reservedMicrousd + deltaMicrousd)
  });
}

export function syncRollupAfterReconcile(
  root: RootControlState,
  reservedMicrousd: number,
  settledMicrousd: number,
  uncertainAdded: number
): {
  readonly usageRollup?: ControlRootUsageRollup | undefined;
  readonly uncertainSpendCount?: number | undefined;
} {
  const nextUncertainCount =
    uncertainAdded > 0
      ? (root.uncertainSpendCount ?? 0) + uncertainAdded
      : root.uncertainSpendCount;
  if (root.usageRollup === undefined) {
    return {
      ...(nextUncertainCount !== undefined
        ? { uncertainSpendCount: nextUncertainCount }
        : {})
    };
  }
  const nextRollup: ControlRootUsageRollup = Object.freeze({
    ...root.usageRollup,
    verifiedMicrousd: Math.max(root.usageRollup.verifiedMicrousd, settledMicrousd),
    reservedMicrousd: Math.max(0, reservedMicrousd),
    uncertainReservationCount:
      root.usageRollup.uncertainReservationCount + uncertainAdded
  });
  return {
    usageRollup: nextRollup,
    ...(nextUncertainCount !== undefined
      ? { uncertainSpendCount: nextUncertainCount }
      : {})
  };
}

export interface RollbackUnspawnedAttemptInput {
  readonly ledgerRunId: string;
  readonly attemptId: string;
  readonly fence: ExecutionFence;
  readonly restoreFrameStatus?: ControlFrame['status'] | undefined;
}

export type RollbackUnspawnedAttemptOutcome =
  | { readonly ok: true; readonly ledger: ControlLedger; readonly root: RootControlState }
  | { readonly ok: false; readonly code: ControlLedgerErrorCode; readonly message: string };

/**
 * Roll back an attempt that was committed in `pending-dispatch` but failed before
 * any child process or queue item was enqueued. Refuses any attempt that has already
 * reached `spawn-intent`, `started`, `settled`, or `uncertain`.
 */
export async function executeRollbackUnspawnedAttempt(
  store: ControlLedgerStore,
  input: RollbackUnspawnedAttemptInput,
  clock: ControlClockPort,
  checkFence: (
    fence: ExecutionFence,
    ledgerRunId: string,
    queueId: string
  ) => Promise<boolean>
): Promise<RollbackUnspawnedAttemptOutcome> {
  const currentRoot = store.getRoot(input.ledgerRunId);
  if (currentRoot === null) {
    return {
      ok: false,
      code: 'control-root-not-found',
      message: `Control root '${input.ledgerRunId}' not found.`
    };
  }
  const fenceOk = await checkFence(input.fence, input.ledgerRunId, currentRoot.queueId);
  if (!fenceOk) {
    return {
      ok: false,
      code: 'stale-execution-fence',
      message: `Live fence verification failed before rollbackUnspawnedAttempt for '${input.attemptId}'.`
    };
  }

  const mutated = await store.mutate<RootControlState>(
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
          message: `Control root '${input.ledgerRunId}' not found.`
        };
      }
      if (
        root.fence.primacyClaim !== input.fence.primacyClaim ||
        root.fence.queueClaim !== input.fence.queueClaim
      ) {
        return {
          commit: false,
          code: 'stale-execution-fence',
          message: `Stale ownership claim on rollbackUnspawnedAttempt for '${input.attemptId}'.`
        };
      }
      const attempt = lookupRecord(root.attemptsById, input.attemptId);
      if (attempt === undefined) {
        return {
          commit: false,
          code: 'attempt-not-found',
          message: `Attempt '${input.attemptId}' not found in root '${input.ledgerRunId}'.`
        };
      }
      if (attempt.stage !== 'pending-dispatch') {
        return {
          commit: false,
          code: 'invalid-attempt-stage',
          message: `Cannot roll back attempt '${input.attemptId}' from stage '${attempt.stage}'; only 'pending-dispatch' may roll back.`
        };
      }

      const now = clock.nowWallMs();
      const nextAttempts = { ...root.attemptsById };
      delete nextAttempts[input.attemptId];

      const nextReserved = Math.max(0, root.reservedMicrousd - attempt.reservedMicrousd);
      const nextRollup = syncRollupReservationDelta(root, -attempt.reservedMicrousd);

      const existingFrame = lookupRecord(root.framesByKey, attempt.frameKey);
      let nextFrames = root.framesByKey;
      if (existingFrame !== undefined) {
        const { activeAttemptId: prevActive, ...restFrame } = existingFrame;
        const nextSlots = existingFrame.candidateSlots?.map((slot) =>
          slot.candidateId === attempt.candidateId && slot.status === 'in-flight'
            ? Object.freeze({
                ...slot,
                status: 'eligible' as const,
                dispatchedAttempts: Math.max(0, slot.dispatchedAttempts - 1)
              })
            : slot
        );
        const restoredStatus =
          input.restoreFrameStatus ??
          (existingFrame.kind === 'candidate-block' ? 'selecting' : existingFrame.status);
        const nextFrame: ControlFrame = Object.freeze({
          ...restFrame,
          ...(prevActive !== undefined && prevActive !== input.attemptId
            ? { activeAttemptId: prevActive }
            : {}),
          ...(nextSlots !== undefined ? { candidateSlots: Object.freeze(nextSlots) } : {}),
          dispatchedCount: Math.max(0, existingFrame.dispatchedCount - 1),
          status: restoredStatus,
          updatedAt: now
        });
        nextFrames = Object.freeze({
          ...root.framesByKey,
          [attempt.frameKey]: nextFrame
        });
      }

      let nextPermits = ledger.permits;
      if (attempt.permitId !== undefined) {
        const existingPermit = lookupRecord(ledger.permits, attempt.permitId);
        if (existingPermit !== undefined && existingPermit.status !== 'released') {
          const releasedPermit: ExecutionPermitRecord = Object.freeze({
            ...existingPermit,
            status: 'released',
            state: 'released',
            releasedAt: now
          });
          nextPermits = Object.freeze({
            ...ledger.permits,
            [existingPermit.permitId]: releasedPermit
          });
        }
      }

      const nextRoot: RootControlState = Object.freeze({
        ...root,
        dispatchedAttempts: Math.max(0, root.dispatchedAttempts - 1),
        reservedMicrousd: nextReserved,
        ...(nextRollup !== undefined ? { usageRollup: nextRollup } : {}),
        framesByKey: nextFrames,
        attemptsById: Object.freeze(nextAttempts),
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
            permits: nextPermits
          },
          targetRootId: input.ledgerRunId,
          allowSettlementReserve: true,
          result: nextRoot
        }
      };
    }
  );

  if (!mutated.ok) {
    return { ok: false, code: mutated.code, message: mutated.message };
  }
  return { ok: true, ledger: mutated.ledger, root: mutated.result };
}
