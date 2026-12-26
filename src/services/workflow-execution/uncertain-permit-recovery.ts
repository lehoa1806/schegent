/**
 * Feature 351 (`FR-R10-08` `S03` — `L187` Gap 2) — Pure helpers for inspecting
 * held-uncertain permits, verifying child-process stop status fail-closed, and
 * computing per-candidate FIFO permit wait positions.
 *
 * Zero `vscode` imports.
 */

import type { ControlLedger, ExecutionPermitRecord } from '../../contracts/control-ledger';
import type { ControlUncertainPermitProjection } from '../../contracts/sidebar-ipc/workflow-run';
import { lookupRecord } from './control-ledger-store';

export type VerifyAttemptProcessStoppedFn = (input: {
  readonly rootRunId: string;
  readonly attemptId: string;
  readonly permitId: string;
  readonly pid?: number | undefined;
}) => Promise<boolean> | boolean;

export function isProcessAliveByPid(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export function isPermitUncertain(permit: ExecutionPermitRecord): boolean {
  return permit.state === 'uncertain' || permit.status === 'held-uncertain';
}

export function findUncertainPermitsForRoot(
  ledger: ControlLedger,
  rootRunId: string
): readonly ExecutionPermitRecord[] {
  return Object.freeze(
    Object.values(ledger.permits)
      .filter(
        (p) =>
          (p.rootRunId ?? p.ledgerRunId) === rootRunId &&
          p.status !== 'released' &&
          p.state !== 'released' &&
          isPermitUncertain(p)
      )
      .sort((a, b) => a.permitId.localeCompare(b.permitId))
  );
}

export function projectUncertainPermitsForRoot(
  ledger: ControlLedger,
  rootRunId: string
): readonly ControlUncertainPermitProjection[] {
  const permits = findUncertainPermitsForRoot(ledger, rootRunId);
  return Object.freeze(
    permits.map((p) =>
      Object.freeze({
        permitId: p.permitId,
        attemptId: p.attemptId,
        quotaIds: Object.freeze([...(p.quotaIds ?? p.quotaKeys)]),
        ...(p.uncertainReason !== undefined ? { uncertainReason: p.uncertainReason } : {})
      })
    )
  );
}

/**
 * Computes the 1-based FIFO position of `(rootRunId, invocationId)` among active
 * waiters sharing at least one quota ID with `quotaIds`.
 */
export function computePermitWaitPosition(
  ledger: ControlLedger,
  rootRunId: string,
  invocationId: string,
  quotaIds: readonly string[] | undefined
): number | undefined {
  if (quotaIds === undefined || quotaIds.length === 0) return undefined;
  const targetQuotas = new Set(quotaIds);
  const matchingWaiters = ledger.waiters
    .filter((w) => {
      if (w.status !== 'waiting' && w.status !== 'paused') return false;
      const wQuotas = w.quotaIds ?? w.quotaKeys;
      return wQuotas.some((q) => targetQuotas.has(q));
    })
    .sort((a, b) => (a.sequence ?? a.waitSequence) - (b.sequence ?? b.waitSequence));

  const idx = matchingWaiters.findIndex(
    (w) => (w.rootRunId ?? w.ledgerRunId) === rootRunId && w.invocationId === invocationId
  );
  return idx >= 0 ? idx + 1 : undefined;
}

/**
 * Verifies every target uncertain permit's backing attempt process is stopped.
 * Fails closed (`false`) whenever the verifier reports alive, throws, or a recorded
 * PID still responds to `process.kill(pid, 0)`.
 */
export async function verifyUncertainPermitsStopped(input: {
  readonly ledger: ControlLedger;
  readonly rootRunId: string;
  readonly targetPermits: readonly ExecutionPermitRecord[];
  readonly verifyAttemptProcessStopped?: VerifyAttemptProcessStoppedFn | undefined;
}): Promise<boolean> {
  const root = lookupRecord(input.ledger.roots, input.rootRunId);
  if (root === undefined || input.targetPermits.length === 0) return false;

  for (const permit of input.targetPermits) {
    const attempt = lookupRecord(root.attemptsById, permit.attemptId);
    const pid = attempt?.pid;
    if (input.verifyAttemptProcessStopped !== undefined) {
      try {
        const stopped = await input.verifyAttemptProcessStopped({
          rootRunId: input.rootRunId,
          attemptId: permit.attemptId,
          permitId: permit.permitId,
          pid
        });
        if (stopped !== true) return false;
      } catch {
        return false;
      }
      continue;
    }
    if (pid !== undefined && isProcessAliveByPid(pid)) {
      return false;
    }
  }
  return true;
}
