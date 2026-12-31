/**
 * R-23 — Extracted candidate-block frame transition, Run-level Pause synchronization,
 * ordinary leaf dispatch accounting, and wakeup planner registration helpers from
 * `candidate-block-executor.ts`.
 *
 * Zero `vscode` imports.
 */

import type { BackendRunnerKind } from '../../contracts/backend-kinds';
import type {
  ControlClockPort,
  ControlFrame,
  ControlLedgerErrorCode,
  ExecutionFence,
  RootControlState
} from '../../contracts/control-ledger';
import { buildWakeupDescriptorsForFrame } from './candidate-block-permit-helper';
import { MONITORING_WINDOW_DURATION_MS } from './candidate-block-reducer';
import type { CandidateMemberSpec } from './candidate-block-types';
import { ControlLedgerStore, lookupRecord } from './control-ledger-store';
import type { ControlWakeupPlanner } from './control-wakeup-planner';
import type { QuotaPermitArbiter } from './quota-permit-arbiter';
import { isPermitUncertain } from './uncertain-permit-recovery';

export interface CandidateBlockRunSyncContext {
  readonly store: ControlLedgerStore;
  readonly clock: ControlClockPort;
  readonly wakeupPlanner: ControlWakeupPlanner | undefined;
  readonly permitArbiter: QuotaPermitArbiter | undefined;
  readonly onReleaseProcessCapacitySlot:
    | ((queueId: string, rootRunId: string, invocationId: string) => void)
    | undefined;
  readonly onPermitCapacityChanged: ((queueId: string) => void) | undefined;
}

/**
 * Round 10 O05 — synchronize `ControlLedger` candidate-block frames on Run-level
 * Pause so active attempts settle as canceled, permits release, and in-flight
 * candidate slots reset to `'eligible'` before a subsequent Resume runs.
 */
export async function pauseCandidateBlockFramesForRunInLedger(
  ctx: CandidateBlockRunSyncContext,
  input: {
    readonly rootRunId: string;
    readonly invocationIds: readonly string[];
    readonly pauseCause: string;
    readonly nowWallMs: number;
  }
): Promise<void> {
  if (input.invocationIds.length === 0) return;
  const invSet = new Set(input.invocationIds);
  const pausedFrames: { readonly frameKey: string; readonly invocationId: string }[] = [];
  let releasedQueueId: string | undefined;
  await ctx.store.mutate<void>(
    { targetRootId: input.rootRunId, allowSettlementReserve: true },
    ({ ledger }) => {
      const root = lookupRecord(ledger.roots, input.rootRunId);
      if (
        root === undefined ||
        root.status === 'completed' ||
        root.status === 'failed' ||
        root.status === 'canceled'
      ) {
        return { commit: true, noop: true, plan: { nextLedger: ledger, allowSettlementReserve: true, result: undefined } };
      }
      let changed = false;
      const nextFrames = { ...root.framesByKey };
      const nextAttempts = { ...root.attemptsById };
      const nextPermits = { ...ledger.permits };
      for (const [frameKey, frame] of Object.entries(nextFrames)) {
        if (
          frame.kind !== 'candidate-block' ||
          !invSet.has(frame.invocationId) ||
          frame.status === 'completed' ||
          frame.status === 'failed' ||
          frame.status === 'canceled'
        ) {
          continue;
        }
        changed = true;
        pausedFrames.push({ frameKey, invocationId: frame.invocationId });
        if (frame.activeAttemptId !== undefined) {
          const active = lookupRecord(nextAttempts, frame.activeAttemptId);
          if (active !== undefined && active.stage !== 'settled') {
            nextAttempts[active.attemptId] = Object.freeze({
              ...active,
              stage: 'settled',
              terminalStatus: 'canceled',
              settledAt: input.nowWallMs
            });
          }
          for (const [pid, permit] of Object.entries(nextPermits)) {
            if (
              permit.attemptId === frame.activeAttemptId &&
              permit.status !== 'released' &&
              permit.state !== 'released' &&
              !isPermitUncertain(permit)
            ) {
              nextPermits[pid] = Object.freeze({
                ...permit,
                status: 'released',
                state: 'released',
                releasedAt: input.nowWallMs
              });
              releasedQueueId = permit.queueId;
            }
          }
        }
        const { activeAttemptId: _cleared, ...restFrame } = frame;
        const resetSlots = frame.candidateSlots?.map((s) =>
          s.status === 'in-flight' ? Object.freeze({ ...s, status: 'eligible' as const }) : s
        );
        nextFrames[frameKey] = Object.freeze({
          ...restFrame,
          ...(resetSlots !== undefined ? { candidateSlots: Object.freeze(resetSlots) } : {}),
          status: 'paused',
          pauseCause: input.pauseCause,
          waitStateReleasedSlot: true,
          updatedAt: input.nowWallMs
        });
      }
      if (!changed) {
        return { commit: true, noop: true, plan: { nextLedger: ledger, allowSettlementReserve: true, result: undefined } };
      }
      const nextRoot: RootControlState = Object.freeze({
        ...root,
        status: 'paused',
        pauseCause: input.pauseCause,
        attemptsById: Object.freeze(nextAttempts),
        framesByKey: Object.freeze(nextFrames),
        updatedAt: input.nowWallMs
      });
      return {
        commit: true,
        plan: {
          nextLedger: Object.freeze({
            ...ledger,
            roots: Object.freeze({ ...ledger.roots, [input.rootRunId]: nextRoot }),
            permits: Object.freeze(nextPermits)
          }),
          targetRootId: input.rootRunId,
          allowSettlementReserve: true,
          result: undefined
        }
      };
    }
  );
  for (const pf of pausedFrames) {
    ctx.wakeupPlanner?.disarmFrame(input.rootRunId, pf.frameKey);
    await ctx.permitArbiter?.setWaiterPaused({
      rootRunId: input.rootRunId,
      invocationId: pf.invocationId,
      paused: true
    });
  }
  if (releasedQueueId !== undefined) {
    ctx.onPermitCapacityChanged?.(releasedQueueId);
  }
}

/**
 * Count an ordinary sibling leaf Phase dispatch outside any Candidate/Repeat/ForEach
 * block against the root's `maxPhaseAttempts` cap (`100`).
 */
export async function recordOrdinaryLeafDispatchInLedger(
  ctx: CandidateBlockRunSyncContext,
  input: {
    readonly rootRunId: string;
    readonly nodeId: string;
    readonly backend: BackendRunnerKind;
    readonly fence: ExecutionFence;
  }
): Promise<{
  readonly ok: boolean;
  readonly dispatchedAttempts?: number | undefined;
  readonly code?: string | undefined;
  readonly message?: string | undefined;
}> {
  const nowWallMs = ctx.clock.nowWallMs();
  const mutated = await ctx.store.mutate<number>(
    {
      targetRootId: input.rootRunId,
      expectedFence: input.fence
    },
    ({ ledger }) => {
      const root = lookupRecord(ledger.roots, input.rootRunId);
      if (root === undefined) {
        return {
          commit: false,
          code: 'control-root-not-found',
          message: `Control root '${input.rootRunId}' not found.`
        };
      }
      if (root.dispatchedAttempts >= root.rootBudget.maxPhaseAttempts) {
        return {
          commit: false,
          code: 'root-attempt-budget-exhausted',
          message: `Root '${input.rootRunId}' reached maxPhaseAttempts (${root.rootBudget.maxPhaseAttempts}).`
        };
      }
      const nextCount = root.dispatchedAttempts + 1;
      const nextRoot: RootControlState = Object.freeze({
        ...root,
        dispatchedAttempts: nextCount,
        updatedAt: nowWallMs
      });
      return {
        commit: true,
        plan: {
          nextLedger: {
            ...ledger,
            roots: {
              ...ledger.roots,
              [input.rootRunId]: nextRoot
            }
          },
          targetRootId: input.rootRunId,
          expectedFence: input.fence,
          result: nextCount
        }
      };
    }
  );

  if (!mutated.ok) {
    return {
      ok: false,
      code: mutated.code,
      message: mutated.message
    };
  }

  return {
    ok: true,
    dispatchedAttempts: mutated.result
  };
}

export async function mutateCandidateFrameTransition(
  ctx: CandidateBlockRunSyncContext,
  input: {
    readonly rootRunId: string;
    readonly frameKey: string;
    readonly fence: ExecutionFence;
    readonly releaseCapacitySlot: boolean;
    readonly buildUpdate: (
      frame: ControlFrame,
      root: RootControlState,
      nowWallMs: number
    ) => { readonly nextFrame: ControlFrame; readonly nextRootPatch?: Partial<RootControlState> };
  }
): Promise<{
  readonly ok: boolean;
  readonly code?: ControlLedgerErrorCode | undefined;
  readonly frame?: ControlFrame | undefined;
  readonly root?: RootControlState | undefined;
  readonly message?: string | undefined;
}> {
  const nowWallMs = ctx.clock.nowWallMs();
  const mutated = await ctx.store.mutate<{
    readonly frame: ControlFrame;
    readonly root: RootControlState;
  }>(
    {
      targetRootId: input.rootRunId,
      expectedFence: input.fence,
      allowSettlementReserve: true
    },
    ({ ledger }) => {
      const root = lookupRecord(ledger.roots, input.rootRunId);
      if (root === undefined) {
        return {
          commit: false,
          code: 'control-root-not-found',
          message: 'Root not found.'
        };
      }
      const frame = lookupRecord(root.framesByKey, input.frameKey);
      if (frame === undefined) {
        return {
          commit: false,
          code: 'attempt-not-found',
          message: 'Frame not found.'
        };
      }
      const { nextFrame, nextRootPatch } = input.buildUpdate(frame, root, nowWallMs);
      const nextRoot: RootControlState = Object.freeze({
        ...root,
        ...(nextRootPatch ?? {}),
        framesByKey: Object.freeze({
          ...root.framesByKey,
          [input.frameKey]: nextFrame
        }),
        updatedAt: nowWallMs
      });
      return {
        commit: true,
        plan: {
          nextLedger: {
            ...ledger,
            roots: {
              ...ledger.roots,
              [input.rootRunId]: nextRoot
            }
          },
          targetRootId: input.rootRunId,
          expectedFence: input.fence,
          allowSettlementReserve: true,
          result: { frame: nextFrame, root: nextRoot }
        }
      };
    }
  );

  if (mutated.ok) {
    if (input.releaseCapacitySlot) {
      ctx.onReleaseProcessCapacitySlot?.(
        mutated.result.root.queueId,
        input.rootRunId,
        mutated.result.frame.invocationId
      );
    }
    return { ok: true, ...mutated.result };
  }
  return { ok: false, code: mutated.code, message: mutated.message };
}

export async function registerCandidateFrameWithWakeupPlanner(
  ctx: CandidateBlockRunSyncContext,
  rootRunId: string,
  frameKey: string,
  frame: ControlFrame | undefined,
  candidateSpecsById?: Readonly<Record<string, CandidateMemberSpec>>
): Promise<void> {
  if (ctx.wakeupPlanner === undefined || frame === undefined) return;
  const candidates = buildWakeupDescriptorsForFrame(frame, candidateSpecsById);
  if (candidates.length === 0) return;
  const readRes = ctx.store.read();
  const waiter = readRes.ok
    ? readRes.ledger.waiters.find(
        (w) =>
          (w.rootRunId ?? w.ledgerRunId) === rootRunId &&
          w.invocationId === frame.invocationId &&
          (w.status === 'waiting' || w.status === 'paused')
      )
    : undefined;
  await ctx.wakeupPlanner.registerWaitingFrame({
    rootRunId,
    frameKey,
    sequence: waiter?.sequence ?? waiter?.waitSequence ?? 1,
    generation: frame.frameGeneration ?? 1,
    candidates
  });
}

export async function transitionCandidateFrameToWait(
  ctx: CandidateBlockRunSyncContext,
  input: {
    readonly rootRunId: string;
    readonly frameKey: string;
    readonly fence: ExecutionFence;
    readonly status: 'waiting-availability' | 'waiting-permit' | 'retry-delayed';
    readonly monitoringExpiresAt?: number | undefined;
    readonly hostEpoch: string;
  }
) {
  const nowMonoMs = ctx.clock.nowMonotonicMs();
  return mutateCandidateFrameTransition(ctx, {
    rootRunId: input.rootRunId,
    frameKey: input.frameKey,
    fence: input.fence,
    releaseCapacitySlot: true,
    buildUpdate: (frame, _root, nowWallMs) => ({
      nextFrame: Object.freeze({
        ...frame,
        status: input.status,
        waitStateReleasedSlot: true,
        ...(input.status === 'waiting-availability'
          ? {
              monitoringStartedAt: frame.monitoringStartedAt ?? nowWallMs,
              monitoringExpiresAt:
                frame.monitoringExpiresAt ??
                input.monitoringExpiresAt ??
                nowWallMs + MONITORING_WINDOW_DURATION_MS,
              monitoringRenewals: frame.monitoringRenewals ?? 0
            }
          : {}),
        lastClockWallMs: nowWallMs,
        lastClockMonotonicMs: nowMonoMs,
        lastClockHostEpoch: input.hostEpoch,
        updatedAt: nowWallMs
      })
    })
  });
}

export async function transitionCandidateFrameToPause(
  ctx: CandidateBlockRunSyncContext,
  input: {
    readonly rootRunId: string;
    readonly frameKey: string;
    readonly fence: ExecutionFence;
    readonly status: 'intervention-required' | 'monitoring-expired';
    readonly pauseCause: string;
  }
) {
  return mutateCandidateFrameTransition(ctx, {
    rootRunId: input.rootRunId,
    frameKey: input.frameKey,
    fence: input.fence,
    releaseCapacitySlot: true,
    buildUpdate: (frame, _root, nowWallMs) => ({
      nextFrame: Object.freeze({
        ...frame,
        status: input.status,
        pauseCause: input.pauseCause,
        waitStateReleasedSlot: true,
        updatedAt: nowWallMs
      }),
      nextRootPatch: {
        status: 'paused',
        pauseCause: input.pauseCause
      }
    })
  });
}

export async function transitionCandidateFrameToFailed(
  ctx: CandidateBlockRunSyncContext,
  input: {
    readonly rootRunId: string;
    readonly frameKey: string;
    readonly fence: ExecutionFence;
    readonly failureCode: string;
  }
) {
  return mutateCandidateFrameTransition(ctx, {
    rootRunId: input.rootRunId,
    frameKey: input.frameKey,
    fence: input.fence,
    releaseCapacitySlot: false,
    buildUpdate: (frame, _root, nowWallMs) => ({
      nextFrame: Object.freeze({
        ...frame,
        status: 'failed',
        failureCode: input.failureCode,
        completedAt: nowWallMs,
        updatedAt: nowWallMs
      }),
      nextRootPatch: {
        status: 'failed',
        failureCode: input.failureCode
      }
    })
  });
}
