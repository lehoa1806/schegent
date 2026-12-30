/**
 * FR-R8-01 (01-01, 01-03) — Pure ledger mutation helpers for terminalizing and
 * releasing unstarted control roots, factored out of `control-attempt-admission.ts`
 * to keep that module within its LOC budget. Zero `vscode` imports.
 */

import type {
  ControlLedger,
  ExecutionFence,
  ExecutionPermitRecord,
  RootControlState
} from '../../contracts/control-ledger';
import { lookupRecord, type ControlLedgerStore } from './control-ledger-store';

export function listControlRootRefs(
  store: ControlLedgerStore
): readonly {
  readonly ledgerRunId: string;
  readonly connectedRunId: string;
  readonly queueId: string;
  readonly rootGeneration: number;
}[] {
  const read = store.read();
  if (!read.ok) return [];
  return Object.values(read.ledger.roots).map((r) => ({
    ledgerRunId: r.ledgerRunId,
    connectedRunId: r.connectedRunId,
    queueId: r.queueId,
    rootGeneration: r.fence.rootGeneration
  }));
}

export type ControlRootParentPresence = 'present' | 'unreadable-refused' | 'absent';

export async function reconcileOrphanedControlLedgerRoots(input: {
  readonly controlAdmission: Pick<
    import('../../contracts/control-ledger').ControlAdmissionPort,
    'listRootRunIds' | 'releaseUnstartedRootLink'
  > & {
    reconcileControlRoot(args: {
      readonly ledgerRunId: string;
      readonly connectedRun: null;
      readonly newFence: ExecutionFence;
      readonly processEvidencePort?: import('../../contracts/control-ledger').ProcessEvidencePort | undefined;
    }): Promise<unknown>;
  };
  readonly knownRunIds: ReadonlySet<string>;
  /**
   * Explicit tri-state parent presence lookup. When provided, only `'absent'` parents are
   * eligible for orphan cleanup/reconciliation; `'present'` and `'unreadable-refused'` parents
   * preserve their linked control ledger state, permits, and waiters.
   */
  readonly lookupParentPresence?: (connectedRunId: string) => ControlRootParentPresence;
  readonly onPreservedRefusedParent?: (ref: {
    readonly ledgerRunId: string;
    readonly connectedRunId: string;
    readonly queueId: string;
  }) => void;
  readonly onIsolatedOrphanFailure?: (ref: {
    readonly ledgerRunId: string;
    readonly connectedRunId: string;
    readonly error: unknown;
  }) => void;
  readonly resolveOrphanFence?: (ref: {
    readonly ledgerRunId: string;
    readonly connectedRunId: string;
    readonly queueId: string;
    readonly rootGeneration?: number | undefined;
  }) => ExecutionFence;
  readonly processEvidencePort?: import('../../contracts/control-ledger').ProcessEvidencePort | undefined;
}): Promise<void> {
  if (input.controlAdmission.listRootRunIds === undefined) return;
  let rootRefs: ReturnType<NonNullable<typeof input.controlAdmission.listRootRunIds>>;
  try {
    rootRefs = input.controlAdmission.listRootRunIds();
  } catch (error) {
    input.onIsolatedOrphanFailure?.({
      ledgerRunId: '<list-roots>',
      connectedRunId: '<list-roots>',
      error
    });
    return;
  }
  for (const rootRef of rootRefs) {
    try {
      const presence: ControlRootParentPresence =
        input.lookupParentPresence !== undefined
          ? input.lookupParentPresence(rootRef.connectedRunId)
          : input.knownRunIds.has(rootRef.connectedRunId)
            ? 'present'
            : 'absent';
      if (presence !== 'absent') {
        if (presence === 'unreadable-refused') {
          input.onPreservedRefusedParent?.({
            ledgerRunId: rootRef.ledgerRunId,
            connectedRunId: rootRef.connectedRunId,
            queueId: rootRef.queueId
          });
        }
        continue;
      }
      // Deliberately not `createDefaultExecutionFence` (Round 10 M071): orphan reconciliation
      // must preserve `Math.max(1, rootRef.rootGeneration ?? 1)` rather than resetting generation to 1.
      const newFence: ExecutionFence =
        input.resolveOrphanFence !== undefined
          ? input.resolveOrphanFence(rootRef)
          : {
              primacyClaim: `primacy:${rootRef.connectedRunId}`,
              queueClaim: `queue:${rootRef.queueId}`,
              rootGeneration: Math.max(1, rootRef.rootGeneration ?? 1)
            };
      const released = await input.controlAdmission.releaseUnstartedRootLink?.({
        ledgerRunId: rootRef.ledgerRunId,
        connectedRunId: rootRef.connectedRunId,
        fence: newFence,
        allowRecoveryTakeover: true
      });
      if (released === true) continue;
      await input.controlAdmission.reconcileControlRoot({
        ledgerRunId: rootRef.ledgerRunId,
        connectedRun: null,
        newFence,
        ...(input.processEvidencePort !== undefined
          ? { processEvidencePort: input.processEvidencePort }
          : {})
      });
    } catch (error) {
      input.onIsolatedOrphanFailure?.({
        ledgerRunId: rootRef.ledgerRunId,
        connectedRunId: rootRef.connectedRunId,
        error
      });
    }
  }
}

export async function markControlRootTerminal(
  store: ControlLedgerStore,
  input: {
    readonly ledgerRunId: string;
    readonly connectedRunId: string;
    readonly status: 'completed' | 'failed' | 'canceled';
    readonly completedAt: number;
    readonly expectedFence?: ExecutionFence | undefined;
    readonly checkFence?: (
      fence: ExecutionFence,
      ledgerRunId: string,
      queueId: string
    ) => Promise<boolean>;
  }
): Promise<boolean> {
  const existing = store.getRoot(input.ledgerRunId);
  if (existing === null || existing.connectedRunId !== input.connectedRunId) return false;
  const effectiveFence = input.expectedFence ?? existing.fence;
  if (input.checkFence !== undefined && !(await input.checkFence(effectiveFence, input.ledgerRunId, existing.queueId))) {
    return false;
  }
  const mutated = await store.mutate<boolean>(
    {
      targetRootId: input.ledgerRunId,
      expectedFence: effectiveFence,
      allowSettlementReserve: true
    },
    ({ ledger }) => {
      const root = lookupRecord(ledger.roots, input.ledgerRunId);
      if (root === undefined || root.connectedRunId !== input.connectedRunId) {
        return {
          commit: false,
          code: 'control-root-not-found',
          message: 'Control root not found.'
        };
      }
      const permits: Record<string, ExecutionPermitRecord> = { ...ledger.permits };
      for (const [permitId, permit] of Object.entries(permits)) {
        if (permit.ledgerRunId === input.ledgerRunId && permit.status === 'active') {
          permits[permitId] = Object.freeze({
            ...permit,
            status: 'released',
            state: 'released',
            releasedAt: input.completedAt
          });
        }
      }
      const settledAttempts: Record<string, RootControlState['attemptsById'][string]> = {
        ...root.attemptsById
      };
      for (const [attId, att] of Object.entries(settledAttempts)) {
        if (att.stage !== 'settled') {
          settledAttempts[attId] = Object.freeze({
            ...att,
            stage: 'settled',
            terminalStatus: input.status,
            settledAt: input.completedAt
          });
        }
      }
      // Round 10 O04: close plain root/child workflow frames left in-flight when root ends.
      const closedFrames: Record<string, RootControlState['framesByKey'][string]> = {
        ...root.framesByKey
      };
      for (const [frameKey, frame] of Object.entries(closedFrames)) {
        if (
          (frame.kind === 'root-workflow' || frame.kind === 'child-workflow') &&
          frame.status !== 'completed' &&
          frame.status !== 'failed' &&
          frame.status !== 'canceled'
        ) {
          closedFrames[frameKey] = Object.freeze({
            ...frame,
            status: input.status,
            completedAt: frame.completedAt ?? input.completedAt,
            updatedAt: input.completedAt
          });
        }
      }
      const nextRoot: RootControlState = Object.freeze({
        ...root,
        linkState: 'terminal',
        status: input.status,
        reservedMicrousd: 0,
        attemptsById: Object.freeze(settledAttempts),
        framesByKey: Object.freeze(closedFrames),
        completedAt: root.completedAt ?? input.completedAt,
        updatedAt: input.completedAt
      });
      const waiters = ledger.waiters.filter(
        (w) => (w.rootRunId ?? w.ledgerRunId) !== input.ledgerRunId
      );
      return {
        commit: true,
        plan: {
          nextLedger: {
            ...ledger,
            roots: { ...ledger.roots, [input.ledgerRunId]: nextRoot },
            permits,
            waiters
          },
          targetRootId: input.ledgerRunId,
          allowSettlementReserve: true,
          result: true
        }
      };
    }
  );
  return mutated.ok;
}

export async function releaseUnstartedControlRootLink(
  store: ControlLedgerStore,
  input: {
    readonly ledgerRunId: string;
    readonly connectedRunId: string;
    readonly expectedFence?: ExecutionFence | undefined;
    readonly allowRecoveryTakeover?: boolean | undefined;
    readonly checkFence?: (
      fence: ExecutionFence,
      ledgerRunId: string,
      queueId: string
    ) => Promise<boolean>;
  }
): Promise<boolean> {
  const existing = store.getRoot(input.ledgerRunId);
  if (existing === null || existing.connectedRunId !== input.connectedRunId) return false;
  const effectiveFence = input.expectedFence ?? existing.fence;
  if (input.checkFence !== undefined && !(await input.checkFence(effectiveFence, input.ledgerRunId, existing.queueId))) {
    return false;
  }
  const takeover = input.allowRecoveryTakeover === true && input.expectedFence !== undefined;
  const mutated = await store.mutate<boolean>(
    {
      targetRootId: input.ledgerRunId,
      ...(takeover ? {} : { expectedFence: effectiveFence }),
      allowSettlementReserve: true
    },
    ({ ledger }) => {
      const root = lookupRecord(ledger.roots, input.ledgerRunId);
      if (root === undefined || root.connectedRunId !== input.connectedRunId) {
        return {
          commit: true,
          plan: { nextLedger: ledger, allowSettlementReserve: true, result: false }
        };
      }
      const hasSpawned = Object.values(root.attemptsById).some(
        (a) => a.stage === 'spawn-intent' || a.stage === 'started'
      );
      if (hasSpawned) {
        return {
          commit: false,
          code: 'invalid-attempt-stage',
          message: 'Cannot release root with spawned attempts.'
        };
      }
      const roots: Record<string, RootControlState> = { ...ledger.roots };
      delete roots[input.ledgerRunId];
      const permits: Record<string, ExecutionPermitRecord> = {};
      for (const [permitId, permit] of Object.entries(ledger.permits)) {
        if (permit.ledgerRunId !== input.ledgerRunId) permits[permitId] = permit;
      }
      const waiters = ledger.waiters.filter(
        (w) => (w.rootRunId ?? w.ledgerRunId) !== input.ledgerRunId
      );
      const nextLedger: ControlLedger = { ...ledger, roots, permits, waiters };
      return {
        commit: true,
        plan: { nextLedger, allowSettlementReserve: true, result: true }
      };
    }
  );
  return mutated.ok && mutated.result;
}

/**
 * 267 BUG-002 (`FR-005`, `FR-010`, `SC-008`) — shared fenced helper that
 * reactivates a paused `ControlLedger` root and its paused `framesByKey` back
 * to `'in-flight'` with paired `pauseCause` markers cleared.
 */
export async function reactivatePausedControlRoot(
  store: ControlLedgerStore,
  input: {
    readonly ledgerRunId: string;
    readonly connectedRunId: string;
    readonly resumedAt: number;
    readonly onlyRecoveryUncertainEffect?: boolean | undefined;
    readonly expectedFence?: ExecutionFence | undefined;
    readonly checkFence?: (
      fence: ExecutionFence,
      ledgerRunId: string,
      queueId: string
    ) => Promise<boolean>;
  }
): Promise<boolean> {
  const onlyRecovery = input.onlyRecoveryUncertainEffect === true;
  const hasMatchingPause = (root: RootControlState): boolean =>
    (root.status === 'paused' && (!onlyRecovery || root.pauseCause === 'recovery-uncertain-effect')) ||
    Object.values(root.framesByKey).some(
      (f) => f.status === 'paused' && (!onlyRecovery || f.pauseCause === 'recovery-uncertain-effect')
    );
  const existing = store.getRoot(input.ledgerRunId);
  if (
    existing === null ||
    existing.connectedRunId !== input.connectedRunId ||
    existing.linkState !== 'active' ||
    !hasMatchingPause(existing)
  ) {
    return false;
  }
  const effectiveFence = input.expectedFence ?? existing.fence;
  if (
    input.checkFence !== undefined &&
    !(await input.checkFence(effectiveFence, input.ledgerRunId, existing.queueId))
  ) {
    return false;
  }
  const mutated = await store.mutate<boolean>(
    {
      targetRootId: input.ledgerRunId,
      expectedFence: effectiveFence,
      allowSettlementReserve: true
    },
    ({ ledger }) => {
      const liveRoot = lookupRecord(ledger.roots, input.ledgerRunId);
      if (
        liveRoot === undefined ||
        liveRoot.connectedRunId !== input.connectedRunId ||
        liveRoot.linkState !== 'active' ||
        !hasMatchingPause(liveRoot)
      ) {
        return {
          commit: false,
          code: 'stale-ledger-revision',
          message: onlyRecovery
            ? 'Root no longer recovery-paused.'
            : 'Control root is no longer paused.'
        };
      }
      const nextFrames = { ...liveRoot.framesByKey };
      for (const [key, frame] of Object.entries(nextFrames)) {
        if (
          frame.status === 'paused' &&
          (!onlyRecovery || frame.pauseCause === 'recovery-uncertain-effect')
        ) {
          const { pauseCause: _clearedFrameCause, ...restFrame } = frame;
          nextFrames[key] = Object.freeze({
            ...restFrame,
            status: frame.kind === 'candidate-block' ? 'selecting' : 'in-flight',
            updatedAt: input.resumedAt
          });
        }
      }
      const clearRootPause =
        liveRoot.status === 'paused' &&
        (!onlyRecovery || liveRoot.pauseCause === 'recovery-uncertain-effect');
      const { pauseCause: _clearedRootCause, ...restRoot } = liveRoot;
      const nextRoot: RootControlState = Object.freeze({
        ...(clearRootPause ? restRoot : liveRoot),
        status: clearRootPause ? 'in-flight' : liveRoot.status,
        framesByKey: Object.freeze(nextFrames),
        updatedAt: input.resumedAt
      });
      const nextWaiters = ledger.waiters.map((w) =>
        (w.rootRunId ?? w.ledgerRunId) === input.ledgerRunId && w.status === 'paused'
          ? Object.freeze({ ...w, status: 'waiting' as const, updatedAt: input.resumedAt })
          : w
      );
      return {
        commit: true,
        plan: {
          nextLedger: {
            ...ledger,
            roots: { ...ledger.roots, [input.ledgerRunId]: nextRoot },
            waiters: Object.freeze(nextWaiters)
          },
          targetRootId: input.ledgerRunId,
          expectedFence: liveRoot.fence,
          allowSettlementReserve: true,
          result: true
        }
      };
    }
  );
  return mutated.ok && mutated.result;
}
