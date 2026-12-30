/**
 * Feature 351 (`FR-R10-08` `S03` — `M070` & `L187`) — Serialized wakeup coordinator
 * for waiting candidate-block frames (`waiting-availability`, `waiting-permit`,
 * `retry-delayed`).
 *
 * Responsibilities:
 * - React to `ControlWakeupPlanner` `frame-due` callbacks and permit/capacity
 *   release `capacity-changed` events.
 * - Order contending waiting Runs/frames in strict ascending durable `waiter.sequence`
 *   FIFO order across queues.
 * - Never override explicit `operator-pause` (`ControlLedger` frame status `'paused'`,
 *   `'intervention-required'`, or `'monitoring-expired'`).
 * - Never auto-promote `idle-pending` or operator-paused queues (Hard Rules 32/33).
 * - Serialize dispatch per `queueId` via `serializeOnWorkflowQueue` and wake the
 *   bound queue only after a real leaf attempt is enqueued.
 *
 * Zero `vscode` imports.
 */

import type { ControlFrame, ControlFrameStatus, ControlLedger } from '../../contracts/control-ledger';
import {
  clearInvocationControlMarkers,
  resolveBoundQueueId,
  upsertInvocationFrame,
  type ConnectedWorkflowRun,
  type WorkflowInvocationFrame
} from '../../state/connected-workflow-run';
import {
  dispatchComposableNode,
  type ComposableWorkflowCoordinatorDeps
} from './connected-run-coordinator';
import { lookupRecord, type ControlLedgerStore } from './control-ledger-store';
import type { ControlWakeupEvent } from './control-wakeup-planner';
import { serializeOnWorkflowQueue } from './queue-serialization';
import type { ConnectedRunWriter } from './connected-run-writer';

const AUTO_WAKEABLE_FRAME_STATES: ReadonlySet<ControlFrameStatus> = new Set([
  'waiting-availability',
  'waiting-permit',
  'retry-delayed'
]);

export interface WaitingBlockWakeupRunStore extends ConnectedRunWriter {
  get(connectedRunId: string): ConnectedWorkflowRun | null;
}

export interface WaitingBlockWakeupCoordinatorDeps {
  readonly ledgerStore: ControlLedgerStore;
  readonly connectedRuns: WaitingBlockWakeupRunStore;
  readonly createCoordinatorDeps: () => ComposableWorkflowCoordinatorDeps;
  readonly isWorkspaceTrusted?: (() => boolean) | undefined;
  readonly canCommit?: (() => boolean | Promise<boolean>) | undefined;
  readonly onPrimacyLost?: (() => void) | undefined;
  readonly isQueueAutoWakeAllowed?: ((queueId: string) => boolean) | undefined;
  readonly wakeWorkflowQueue?: ((queueId: string) => void) | undefined;
  readonly now?: (() => number) | undefined;
}

export interface WakeupDispatchSummary {
  readonly attemptedRootRunIds: readonly string[];
  readonly dispatchedRootRunIds: readonly string[];
  readonly skippedQueuePaused: readonly string[];
}

interface CandidateWakeupTarget {
  readonly rootRunId: string;
  readonly connectedRunId: string;
  readonly queueId: string;
  readonly frameKey: string;
  readonly invocationId: string;
  readonly sequence: number;
  readonly updatedAt: number;
}

function unparkWaitPausedRun(
  run: ConnectedWorkflowRun,
  invocationId: string
): ConnectedWorkflowRun {
  const frame = run.invocations?.[invocationId];
  if (frame === undefined || frame.status !== 'paused') {
    return run;
  }
  let nextRun = run;
  let cursor: WorkflowInvocationFrame | undefined = frame;
  while (cursor !== undefined) {
    if (cursor.status === 'paused') {
      const resumed: WorkflowInvocationFrame = Object.freeze({
        ...cursor,
        status: 'in-flight',
        controlMarkers: clearInvocationControlMarkers(cursor.controlMarkers)
      });
      nextRun = upsertInvocationFrame(nextRun, resumed);
    }
    cursor =
      cursor.parentInvocationId !== null
        ? nextRun.invocations?.[cursor.parentInvocationId]
        : undefined;
  }
  return nextRun;
}

function collectWakeableTargets(
  ledger: ControlLedger,
  filter?: {
    readonly rootRunId?: string | undefined;
    readonly frameKey?: string | undefined;
  }
): readonly CandidateWakeupTarget[] {
  const waiterSeqByKey = new Map<string, number>();
  for (const w of ledger.waiters) {
    if (w.status !== 'waiting') continue;
    const rId = w.rootRunId ?? w.ledgerRunId;
    const fKey = w.frameKey.trim().length > 0 ? w.frameKey : w.invocationId;
    const key = `${rId}::${fKey}`;
    const seq = w.sequence ?? w.waitSequence;
    const prev = waiterSeqByKey.get(key);
    if (prev === undefined || seq < prev) {
      waiterSeqByKey.set(key, seq);
    }
  }

  const targets: CandidateWakeupTarget[] = [];
  for (const root of Object.values(ledger.roots)) {
    if (root.linkState !== 'active' || root.status !== 'in-flight') continue;
    if (filter?.rootRunId !== undefined && root.ledgerRunId !== filter.rootRunId) continue;
    for (const [frameKey, frame] of Object.entries(root.framesByKey)) {
      if (filter?.frameKey !== undefined && frameKey !== filter.frameKey) continue;
      if (!isWakeableFrame(frame)) continue;
      const key = `${root.ledgerRunId}::${frameKey}`;
      const seq = waiterSeqByKey.get(key) ?? Number.MAX_SAFE_INTEGER;
      targets.push({
        rootRunId: root.ledgerRunId,
        connectedRunId: root.connectedRunId,
        queueId: root.queueId,
        frameKey,
        invocationId: frame.invocationId,
        sequence: seq,
        updatedAt: frame.updatedAt
      });
    }
  }

  targets.sort((a, b) => {
    if (a.sequence !== b.sequence) return a.sequence - b.sequence;
    if (a.updatedAt !== b.updatedAt) return a.updatedAt - b.updatedAt;
    return a.rootRunId.localeCompare(b.rootRunId);
  });
  return Object.freeze(targets);
}

function isWakeableFrame(frame: ControlFrame): boolean {
  return (
    frame.kind === 'candidate-block' &&
    frame.activeAttemptId === undefined &&
    frame.returnCommitId === undefined &&
    AUTO_WAKEABLE_FRAME_STATES.has(frame.status)
  );
}

export class WaitingBlockWakeupCoordinator {
  private readonly now: () => number;
  private capacityDrainPromise: Promise<WakeupDispatchSummary> | null = null;
  private capacityDrainPending = false;
  private dispatchingSelf = false;

  public constructor(private readonly deps: WaitingBlockWakeupCoordinatorDeps) {
    this.now = deps.now ?? (() => Date.now());
  }

  private async hasCommitAuthority(): Promise<boolean> {
    if (this.deps.isWorkspaceTrusted !== undefined && !this.deps.isWorkspaceTrusted()) {
      return false;
    }
    if (this.deps.canCommit !== undefined) {
      let ok = false;
      try {
        ok = (await this.deps.canCommit()) === true;
      } catch {
        ok = false;
      }
      if (!ok) {
        this.deps.onPrimacyLost?.();
        return false;
      }
    }
    return true;
  }

  public async handleFrameWakeupDue(
    event: ControlWakeupEvent
  ): Promise<WakeupDispatchSummary> {
    if (!(await this.hasCommitAuthority())) {
      return Object.freeze({
        attemptedRootRunIds: Object.freeze([]),
        dispatchedRootRunIds: Object.freeze([]),
        skippedQueuePaused: Object.freeze([])
      });
    }
    const readRes = this.deps.ledgerStore.read();
    if (!readRes.ok) {
      return Object.freeze({
        attemptedRootRunIds: Object.freeze([]),
        dispatchedRootRunIds: Object.freeze([]),
        skippedQueuePaused: Object.freeze([])
      });
    }
    const targets = collectWakeableTargets(readRes.ledger, {
      rootRunId: event.rootRunId,
      frameKey: event.frameKey
    });
    return this.dispatchTargetsInOrder(targets);
  }

  private hasPendingDrain(): boolean {
    return this.capacityDrainPending;
  }

  public async handleCapacityChanged(
    _releasedQueueId?: string
  ): Promise<WakeupDispatchSummary> {
    if (this.capacityDrainPromise !== null) {
      // Ignore re-entrant waiter-registration callbacks emitted by our own dispatch pass.
      if (!this.dispatchingSelf) {
        this.capacityDrainPending = true;
      }
      return this.capacityDrainPromise;
    }
    const runDrain = async (): Promise<WakeupDispatchSummary> => {
      const attempted = new Set<string>();
      const dispatched = new Set<string>();
      const skipped = new Set<string>();
      try {
        let passes = 0;
        do {
          this.capacityDrainPending = false;
          passes += 1;
          if (!(await this.hasCommitAuthority())) {
            break;
          }
          const readRes = this.deps.ledgerStore.read();
          if (!readRes.ok) break;
          const targets = collectWakeableTargets(readRes.ledger);
          this.dispatchingSelf = true;
          const pass = await this.dispatchTargetsInOrder(targets).finally(() => {
            this.dispatchingSelf = false;
          });
          for (const id of pass.attemptedRootRunIds) attempted.add(id);
          for (const id of pass.dispatchedRootRunIds) dispatched.add(id);
          for (const id of pass.skippedQueuePaused) skipped.add(id);
          if (pass.dispatchedRootRunIds.length === 0) break;
        } while (this.hasPendingDrain() && passes < 8);
      } finally {
        this.dispatchingSelf = false;
        this.capacityDrainPromise = null;
      }
      return Object.freeze({
        attemptedRootRunIds: Object.freeze([...attempted]),
        dispatchedRootRunIds: Object.freeze([...dispatched]),
        skippedQueuePaused: Object.freeze([...skipped])
      });
    };
    this.capacityDrainPromise = runDrain();
    return this.capacityDrainPromise;
  }

  private async dispatchTargetsInOrder(
    targets: readonly CandidateWakeupTarget[]
  ): Promise<WakeupDispatchSummary> {
    const attemptedRootRunIds: string[] = [];
    const dispatchedRootRunIds: string[] = [];
    const skippedQueuePaused: string[] = [];

    for (const target of targets) {
      const outcome = await serializeOnWorkflowQueue(target.queueId, async () => {
        if (!(await this.hasCommitAuthority())) {
          return 'skipped' as const;
        }
        if (
          this.deps.isQueueAutoWakeAllowed !== undefined &&
          !this.deps.isQueueAutoWakeAllowed(target.queueId)
        ) {
          return 'queue-paused' as const;
        }
        // Re-read authoritative ControlLedger inside queue lock so an explicit
        // operator-pause / cancel / intervention is never overridden.
        const latestRead = this.deps.ledgerStore.read();
        if (!latestRead.ok) return 'skipped' as const;
        const root = lookupRecord(latestRead.ledger.roots, target.rootRunId);
        const ledgerFrame =
          root !== undefined ? lookupRecord(root.framesByKey, target.frameKey) : undefined;
        if (
          root === undefined ||
          root.linkState !== 'active' ||
          root.status !== 'in-flight' ||
          ledgerFrame === undefined ||
          !isWakeableFrame(ledgerFrame)
        ) {
          return 'skipped' as const;
        }

        const run = this.deps.connectedRuns.get(target.connectedRunId);
        if (run === null) return 'skipped' as const;
        const runFrame = run.invocations?.[target.invocationId];
        if (
          runFrame === undefined ||
          runFrame.status === 'completed' ||
          runFrame.status === 'failed' ||
          runFrame.status === 'canceled'
        ) {
          return 'skipped' as const;
        }
        const workflow = run.frozenClosure?.workflowsById[runFrame.workflowId];
        if (workflow?.control?.kind !== 'candidate-block') return 'skipped' as const;

        let workingRun = run;
        if (runFrame.status === 'paused') {
          const unparked = unparkWaitPausedRun(run, target.invocationId);
          const written = await this.deps.connectedRuns.compareAndSetConnectedRun(
            unparked,
            run.revision
          );
          if (written.outcome !== 'written') return 'skipped' as const;
          workingRun = written.run;
        }

        const stepRes = await dispatchComposableNode(this.deps.createCoordinatorDeps(), {
          run: workingRun,
          invocationId: target.invocationId,
          nodeId: workflow.startNodeIds[0] ?? runFrame.entryNodeId,
          startedAt: this.now()
        });
        if (stepRes.outcome === 'phase-dispatched') {
          this.deps.wakeWorkflowQueue?.(resolveBoundQueueId(stepRes.run));
          return 'dispatched' as const;
        }
        return 'attempted' as const;
      });

      if (outcome === 'queue-paused') {
        skippedQueuePaused.push(target.rootRunId);
      } else if (outcome === 'dispatched') {
        attemptedRootRunIds.push(target.rootRunId);
        dispatchedRootRunIds.push(target.rootRunId);
      } else if (outcome === 'attempted') {
        attemptedRootRunIds.push(target.rootRunId);
      }
    }

    return Object.freeze({
      attemptedRootRunIds: Object.freeze(attemptedRootRunIds),
      dispatchedRootRunIds: Object.freeze(dispatchedRootRunIds),
      skippedQueuePaused: Object.freeze(skippedQueuePaused)
    });
  }
}
