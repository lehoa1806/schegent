/**
 * FR-R9-02 — Single-batch atomic terminal projection (`projectTerminalTransitionAtomically`).
 *
 * Commits Run + Task + History + terminal-intent clearance in **one** serialized
 * `serializeAcrossKeys([KEYS.run, KEYS.queue, KEYS.history, KEYS.terminalTransitionIntent])`
 * + `writeBatch` (`BEGIN IMMEDIATE ... COMMIT` on SQLite) transaction, with best-effort
 * compensating rollback on pre-cutover Mementos lacking `updateBatch`.
 *
 * Enforces:
 * - Ownership claim / commit fence verification (`refuseIfClaimLost` + `checkCommitFence`).
 * - Monotonic `taskRevision` supersession check (falling back to `row.updatedAt > createdAt`
 *   only for pre-feature legacy intents without `taskRevision`).
 * - Feature 226 FR-001..FR-004 missing-row (`__unattributed__` history) and already-settled
 *   semantics.
 * - Cross-partition `(runId, terminalStatus)` history deduplication, per-queue cap
 *   (`HISTORY_CAP_PER_QUEUE = 50`), and deleted-queue partition trimming.
 *
 * Zero `vscode` imports (docs/hard-rules.md rule 13); zero `src/services/` imports.
 */

import { HISTORY_UNATTRIBUTED_QUEUE_ID } from '../contracts/queue-identity';
import { withRefreshedLifecycle } from '../contracts/queue-lifecycle-refresh';
import { findQueue } from '../contracts/queue-registry';
import type {
  DegradedPhaseEntry,
  TaskPhaseProgressProjection
} from '../contracts/snapshot-projections';
import type {
  FeatureRequest,
  FeatureRequestFailure,
  QueueState,
  TerminalRequestStatus
} from '../queue/feature-request';
import { setOwnProp } from '../lib/operational-value-helpers';
import type { MementoBatchEntry } from './memento-write-gate';
import { checkCommitFence, isFencedClaim, type RunCommitClaim } from './ownership-claim';
import type { QueueStateMap } from './queue-state-migrator';
import {
  buildPreservedTerminalJournalDocument,
  decodeTerminalTransitionJournal
} from './terminal-transition-journal';
import {
  LIVE_RUN_STATUSES,
  isTerminalRunStatus,
  type RunPatch,
  type TerminalTransitionIntent,
  type WorkflowRun,
  type WorkflowRunStatus
} from './workflow-run';
import { readHistoryMap } from './workspace-state-history';
import { assertRunStatusTransition, readRunMap, validateRunInvariants } from './workspace-state-runs';
import {
  HISTORY_CAP_PER_QUEUE,
  KEYS,
  QueueMutationRejected,
  type PersistedHistoryEntry,
  type PersistedHistoryMap,
  type StoreChangeKey,
  type WorkspaceStateFamilyContext
} from './workspace-state-types';

const DEFAULT_LIVE_STATUSES: readonly WorkflowRunStatus[] = LIVE_RUN_STATUSES;

export type TerminalProjectionDropReason = 'resumed' | 'other-run' | 'other-status' | 'refused';

export interface AtomicTerminalTaskCapture {
  readonly phaseProgress?: TaskPhaseProgressProjection;
  readonly degradedPhases?: readonly DegradedPhaseEntry[];
}

export type TaskFinishEligibility =
  | { readonly eligible: true; readonly request: FeatureRequest }
  | { readonly eligible: false; readonly reason: string };

export interface AtomicTerminalProjectionInput {
  readonly mode: 'live' | 'recovery';
  readonly run: WorkflowRun;
  readonly queueId?: string | null | undefined;
  readonly runPatch?: RunPatch | undefined;
  readonly allowedLiveStatuses?: readonly WorkflowRunStatus[] | undefined;
  readonly claim?: RunCommitClaim | undefined;
  readonly resolveRecoveryClaim?: ((queueId: string) => RunCommitClaim) | undefined;
  readonly finishTaskRow: (
    row: FeatureRequest,
    targetStatus: TerminalRequestStatus,
    now: number,
    queueError: FeatureRequestFailure | string | null | undefined,
    captured: AtomicTerminalTaskCapture | undefined
  ) => TaskFinishEligibility;
  readonly queueError?: FeatureRequestFailure | string | null | undefined;
  readonly captured?: AtomicTerminalTaskCapture | undefined;
  readonly historyEntry?: {
    readonly queueId: string;
    readonly entry: PersistedHistoryEntry;
  } | null | undefined;
  readonly clearIntent?: boolean | undefined;
  readonly now?: number | undefined;
}

export interface AtomicTerminalProjectionOutcome {
  readonly outcome: 'projected' | 'dropped' | 'pending-history';
  readonly run: WorkflowRun;
  readonly dropReason?: TerminalProjectionDropReason | undefined;
  readonly rowGone?: boolean | undefined;
  readonly queueRefusedReason?: string | undefined;
  readonly evictedHistory: readonly PersistedHistoryEntry[];
  readonly wroteKeys: readonly StoreChangeKey[];
}

function findTaskOwnerInMap(
  queueMap: Readonly<QueueStateMap>,
  taskId: string
): { readonly queueId: string; readonly queue: QueueState; readonly request: FeatureRequest } | null {
  for (const [queueId, state] of Object.entries(queueMap)) {
    const request = state.requests.find((r) => r.id === taskId);
    if (request !== undefined) return { queueId, queue: state, request };
  }
  return null;
}

export function isTerminalIntentSupersededByTask(
  row: Pick<FeatureRequest, 'taskRevision' | 'updatedAt'>,
  intent: Pick<TerminalTransitionIntent, 'taskRevision' | 'createdAt'> | undefined
): boolean {
  if (intent === undefined) return false;
  if (intent.taskRevision !== undefined) {
    return (row.taskRevision ?? 0) > intent.taskRevision;
  }
  return row.updatedAt > intent.createdAt;
}

function replaceFinishedTaskInQueue(
  ctx: WorkspaceStateFamilyContext,
  queue: QueueState,
  featureId: string,
  finishedRequest: FeatureRequest,
  now: number
): QueueState {
  const updatedRequests = queue.requests.map((r) => (r.id === featureId ? finishedRequest : r));
  return ctx.ensureExtendedQueueShape(
    withRefreshedLifecycle({
      ...queue,
      requests: ctx.compactRequestPositions(updatedRequests),
      inFlightId: queue.inFlightId === featureId ? null : queue.inFlightId,
      updatedAt: now
    })
  );
}

function prepareHistoryAppend(
  ctx: WorkspaceStateFamilyContext,
  runId: string,
  terminalStatus: TerminalRequestStatus,
  targetQueueId: string,
  entry: PersistedHistoryEntry
): { readonly nextMap: PersistedHistoryMap; readonly evicted: readonly PersistedHistoryEntry[] } | null {
  const map = readHistoryMap(ctx);
  const alreadyHeld = Object.values(map).some((partition) =>
    partition.some((candidate) => {
      const rec = candidate as { runId?: unknown; terminalStatus?: unknown };
      return rec.runId === runId && rec.terminalStatus === terminalStatus;
    })
  );
  if (alreadyHeld) return null;
  const existing = Object.hasOwn(map, targetQueueId) ? (map[targetQueueId] ?? []) : [];
  const combined = [...existing, entry];
  const overflow = combined.length - HISTORY_CAP_PER_QUEUE;
  const trimmed = overflow > 0 ? combined.slice(overflow) : combined;
  const evicted = overflow > 0 ? combined.slice(0, overflow) : [];
  const updatedMap: PersistedHistoryMap = { ...map };
  setOwnProp(updatedMap, targetQueueId, trimmed);
  const prunedMap = ctx.pruneExcessDeletedHistoryPartitions(updatedMap) ?? updatedMap;
  return { nextMap: prunedMap, evicted };
}

async function commitEntriesWithFallback(
  ctx: WorkspaceStateFamilyContext,
  entries: readonly MementoBatchEntry[]
): Promise<void> {
  if (entries.length === 0) return;
  if (ctx.supportsBatchWrite) {
    await ctx.writeGate.writeBatch(entries);
    return;
  }
  const applied: Array<{ readonly key: string; readonly previous: unknown }> = [];
  for (const entry of entries) {
    const previous = ctx.memento.get<unknown>(entry.key);
    try {
      await ctx.memento.update(entry.key, entry.value);
      applied.push({ key: entry.key, previous });
    } catch (error) {
      for (let i = applied.length - 1; i >= 0; i -= 1) {
        const prior = applied.at(i);
        if (!prior) continue;
        try {
          await ctx.memento.update(prior.key, prior.previous);
        } catch {
          // Best-effort compensating rollback on legacy Memento without batch transactions.
        }
      }
      throw error;
    }
  }
}

export async function projectTerminalTransitionAtomically(
  ctx: WorkspaceStateFamilyContext,
  input: AtomicTerminalProjectionInput
): Promise<AtomicTerminalProjectionOutcome> {
  if (!isTerminalRunStatus(input.run.status)) {
    throw new Error(`projectTerminalTransitionAtomically requires terminal status (got '${input.run.status}')`);
  }
  const terminalStatus = input.run.status as TerminalRequestStatus;
  let outcome: AtomicTerminalProjectionOutcome = {
    outcome: 'projected',
    run: input.run,
    evictedHistory: [],
    wroteKeys: []
  };

  await ctx.serializeAcrossKeys(
    [KEYS.run, KEYS.queue, KEYS.history, KEYS.terminalTransitionIntent],
    async () => {
      const now = input.now ?? Date.now();
      const shouldClearIntent = input.clearIntent !== false;
      const decodedJournal = decodeTerminalTransitionJournal(
        ctx.memento.get<unknown>(KEYS.terminalTransitionIntent)
      );
      if (shouldClearIntent && decodedJournal.status === 'unreadable-envelope') {
        throw new QueueMutationRejected(
          'terminal-journal-corrupt',
          `Refused terminal transition journal write: stored journal envelope is unreadable (${decodedJournal.reason}) and preserved in place.`
        );
      }
      const readableIntents: Readonly<Partial<Record<string, TerminalTransitionIntent>>> =
        decodedJournal.readable;
      const journalled = Object.hasOwn(readableIntents, input.run.id)
        ? readableIntents[input.run.id]
        : undefined;

      const buildClearIntentEntry = (runId: string): MementoBatchEntry | null => {
        if (decodedJournal.status !== 'ok') return null;
        if (!Object.hasOwn(decodedJournal.readable, runId)) return null;
        if (Object.hasOwn(decodedJournal.preservedOpaque, runId)) {
          throw new QueueMutationRejected(
            'terminal-journal-corrupt',
            `Refused terminal transition journal write for '${runId.slice(0, 64)}': an unreadable or unsupported entry is preserved in place.`
          );
        }
        const nextReadable: Record<string, TerminalTransitionIntent> = { ...decodedJournal.readable };
        delete nextReadable[runId];
        return {
          key: KEYS.terminalTransitionIntent,
          value: buildPreservedTerminalJournalDocument(decodedJournal, nextReadable)
        };
      };

      const rawQueueMap = ctx.readQueueMap();
      const normalizedQueueMap: QueueStateMap = {};
      for (const [qId, state] of Object.entries(rawQueueMap)) {
        setOwnProp(normalizedQueueMap, qId, ctx.ensureExtendedQueueShape(state));
      }
      const taskOwner = findTaskOwnerInMap(normalizedQueueMap, input.run.featureId);
      const runMap = readRunMap(ctx);
      const entries: MementoBatchEntry[] = [];
      const wroteKeys: StoreChangeKey[] = [];
      const pushEntry = (key: StoreChangeKey, value: unknown): void => {
        entries.push({ key, value });
        wroteKeys.push(key);
      };
      const verifyQueueClaimForCommit = async (
        qId: string,
        claim: RunCommitClaim,
        label: 'Run' | 'Queue'
      ): Promise<void> => {
        ctx.refuseIfClaimLost(qId);
        if (isFencedClaim(claim)) {
          const failure = await checkCommitFence(
            ctx.getOwnershipRegistry(),
            claim,
            qId,
            label,
            ctx.scheduler
          );
          if (failure !== null) ctx.refuseCommit(failure, claim, qId);
        }
      };

      let writtenRun = input.run;
      let evictedHistory: readonly PersistedHistoryEntry[] = [];
      let queueRefusedReason: string | undefined;

      if (input.mode === 'live') {
        const targetQueueId = input.queueId ?? null;
        if (targetQueueId !== null) {
          const runMapPartial: Readonly<Partial<Record<string, WorkflowRun>>> = runMap;
          const currentRun = Object.hasOwn(runMapPartial, targetQueueId)
            ? runMapPartial[targetQueueId]
            : undefined;
          if (currentRun === undefined || currentRun.id !== input.run.id) {
            throw new QueueMutationRejected(
              'stale-run-id',
              `Run update 'driver-transition' refused: queue ${targetQueueId} no longer holds run ${input.run.id.slice(0, 8)}`
            );
          }
          const allowed = input.allowedLiveStatuses ?? DEFAULT_LIVE_STATUSES;
          if (!allowed.includes(currentRun.status)) {
            throw new QueueMutationRejected(
              'run-status-precondition',
              `Run update 'driver-transition' refused: the run is ${currentRun.status}`
            );
          }
          const liveClaim = input.claim ?? ctx.runCommitClaim(targetQueueId);
          await verifyQueueClaimForCommit(targetQueueId, liveClaim, 'Run');
          if (taskOwner !== null && taskOwner.queueId !== targetQueueId) {
            await verifyQueueClaimForCommit(
              taskOwner.queueId,
              ctx.runCommitClaim(taskOwner.queueId),
              'Queue'
            );
          }
          const patch = input.runPatch;
          const merged = patch !== undefined ? ({ ...currentRun, ...patch } as WorkflowRun) : input.run;
          if (patch !== undefined) {
            for (const key of Object.keys(patch) as Array<keyof WorkflowRun>) {
              if (patch[key] === undefined) delete merged[key];
            }
          }
          assertRunStatusTransition(currentRun, merged.status, 'driver');
          validateRunInvariants(merged, currentRun);
          // Reject superseded or cross-run task states BEFORE pushing KEYS.run so zero partial commit lands (FR-007).
          if (taskOwner !== null) {
            const liveRow = taskOwner.request;
            if (liveRow.status === 'in-flight' && liveRow.runId !== input.run.id) {
              throw new QueueMutationRejected(
                'run-status-precondition',
                `Run update 'driver-transition' refused: task ${input.run.featureId} is now in-flight for run ${String(liveRow.runId).slice(0, 8)}`
              );
            }
            if (
              liveRow.status !== terminalStatus &&
              isTerminalIntentSupersededByTask(liveRow, journalled)
            ) {
              throw new QueueMutationRejected(
                'run-status-precondition',
                `Run update 'driver-transition' refused: task ${input.run.featureId} revision superseded terminal intent`
              );
            }
          }
          writtenRun = isFencedClaim(liveClaim)
            ? { ...merged, writtenAtFence: liveClaim.fence }
            : merged;
          const nextRunMap = { ...runMap };
          setOwnProp(nextRunMap, targetQueueId, writtenRun);
          pushEntry(KEYS.run, nextRunMap);
        } else if (taskOwner !== null) {
          const taskClaim = input.claim ?? ctx.runCommitClaim(taskOwner.queueId);
          await verifyQueueClaimForCommit(taskOwner.queueId, taskClaim, 'Queue');
        }

        if (taskOwner !== null) {
          const row = taskOwner.request;
          if (row.status === 'in-flight' && row.runId !== writtenRun.id) {
            queueRefusedReason = 'in-flight-ownership-conflict';
          } else if (row.status === terminalStatus) {
            // Task row is already settled in the terminal status.
          } else if (isTerminalIntentSupersededByTask(row, journalled)) {
            queueRefusedReason = 'superseded-task-revision';
          } else {
            const decision = input.finishTaskRow(
              row,
              terminalStatus,
              now,
              input.queueError,
              input.captured
            );
            if (decision.eligible) {
              const nextQueue = replaceFinishedTaskInQueue(
                ctx,
                taskOwner.queue,
                writtenRun.featureId,
                decision.request,
                now
              );
              const nextQueueMap = { ...rawQueueMap };
              setOwnProp(nextQueueMap, taskOwner.queueId, nextQueue);
              pushEntry(KEYS.queue, nextQueueMap);
            } else {
              queueRefusedReason = decision.reason;
            }
          }
        }

        if (input.historyEntry !== null && input.historyEntry !== undefined) {
          const histQueueId = taskOwner?.queueId ?? input.historyEntry.queueId;
          const appended = prepareHistoryAppend(
            ctx,
            writtenRun.id,
            terminalStatus,
            histQueueId,
            input.historyEntry.entry
          );
          if (appended !== null) {
            evictedHistory = appended.evicted;
            pushEntry(KEYS.history, appended.nextMap);
          }
        }

        if (shouldClearIntent) {
          const clearEntry = buildClearIntentEntry(writtenRun.id);
          if (clearEntry !== null) pushEntry(KEYS.terminalTransitionIntent, clearEntry.value);
        }

        if (targetQueueId === null && entries.length > 0) {
          await ctx.verifyPrimacyForCommit('TerminalTransition');
        }
        await commitEntriesWithFallback(ctx, entries);
        outcome = {
          outcome: shouldClearIntent ? 'projected' : 'pending-history',
          run: writtenRun,
          ...(taskOwner === null ? { rowGone: true } : {}),
          ...(queueRefusedReason !== undefined ? { queueRefusedReason } : {}),
          evictedHistory,
          wroteKeys
        };
        return;
      }

      // Recovery / replay mode (Feature 226 FR-001..FR-004).
      const dropWith = async (dropReason: TerminalProjectionDropReason): Promise<void> => {
        const clearEntry = buildClearIntentEntry(input.run.id);
        if (clearEntry !== null) {
          await ctx.verifyPrimacyForCommit('TerminalTransition');
          pushEntry(KEYS.terminalTransitionIntent, clearEntry.value);
          await commitEntriesWithFallback(ctx, entries);
        }
        outcome = {
          outcome: 'dropped',
          run: input.run,
          dropReason,
          evictedHistory: [],
          wroteKeys
        };
      };

      if (taskOwner === null) {
        if (input.historyEntry !== null && input.historyEntry !== undefined) {
          const appended = prepareHistoryAppend(
            ctx,
            input.run.id,
            terminalStatus,
            HISTORY_UNATTRIBUTED_QUEUE_ID,
            input.historyEntry.entry
          );
          if (appended !== null) {
            evictedHistory = appended.evicted;
            pushEntry(KEYS.history, appended.nextMap);
          }
        }
        if (shouldClearIntent) {
          const clearEntry = buildClearIntentEntry(input.run.id);
          if (clearEntry !== null) pushEntry(KEYS.terminalTransitionIntent, clearEntry.value);
        }
        if (entries.length > 0) {
          await ctx.verifyPrimacyForCommit('TerminalTransition');
        }
        await commitEntriesWithFallback(ctx, entries);
        outcome = {
          outcome: shouldClearIntent ? 'projected' : 'pending-history',
          run: input.run,
          rowGone: true,
          evictedHistory,
          wroteKeys
        };
        return;
      }

      const row = taskOwner.request;
      if (row.status === 'in-flight' && row.runId !== input.run.id) {
        await dropWith('other-run');
        return;
      }
      if (row.status === terminalStatus) {
        if (input.historyEntry !== null && input.historyEntry !== undefined) {
          const appended = prepareHistoryAppend(
            ctx,
            input.run.id,
            terminalStatus,
            taskOwner.queueId,
            input.historyEntry.entry
          );
          if (appended !== null) {
            evictedHistory = appended.evicted;
            pushEntry(KEYS.history, appended.nextMap);
          }
        }
        if (shouldClearIntent) {
          const clearEntry = buildClearIntentEntry(input.run.id);
          if (clearEntry !== null) pushEntry(KEYS.terminalTransitionIntent, clearEntry.value);
        }
        if (entries.length > 0) {
          await ctx.verifyPrimacyForCommit('TerminalTransition');
        }
        await commitEntriesWithFallback(ctx, entries);
        outcome = {
          outcome: shouldClearIntent ? 'projected' : 'pending-history',
          run: input.run,
          evictedHistory,
          wroteKeys
        };
        return;
      }
      if (isTerminalIntentSupersededByTask(row, journalled)) {
        await dropWith(row.status === 'in-flight' ? 'resumed' : 'other-status');
        return;
      }

      const decision = input.finishTaskRow(
        row,
        terminalStatus,
        now,
        input.queueError,
        input.captured
      );
      if (!decision.eligible) {
        await dropWith('refused');
        return;
      }

      let activeRunEntry: { readonly queueId: string; readonly run: WorkflowRun } | null = null;
      for (const [qId, r] of Object.entries(runMap)) {
        if (r.featureId === input.run.featureId) {
          activeRunEntry = { queueId: qId, run: r };
          break;
        }
      }
      let verifiedRunQueueId: string | null = null;
      if (activeRunEntry !== null && activeRunEntry.run.id === input.run.id) {
        if (!findQueue(ctx.getQueueRegistry(), activeRunEntry.queueId)) {
          throw new QueueMutationRejected(
            'unknown-queue-id',
            `Unknown queue id: ${activeRunEntry.queueId}`
          );
        }
        assertRunStatusTransition(activeRunEntry.run, input.run.status, 'recovery');
        validateRunInvariants(input.run, activeRunEntry.run);
        const recoveryClaim =
          input.claim ??
          input.resolveRecoveryClaim?.(activeRunEntry.queueId) ??
          ctx.runCommitClaim(activeRunEntry.queueId);
        await verifyQueueClaimForCommit(activeRunEntry.queueId, recoveryClaim, 'Run');
        verifiedRunQueueId = activeRunEntry.queueId;
        writtenRun = isFencedClaim(recoveryClaim)
          ? { ...input.run, writtenAtFence: recoveryClaim.fence }
          : input.run;
        const nextRunMap = { ...runMap };
        setOwnProp(nextRunMap, activeRunEntry.queueId, writtenRun);
        pushEntry(KEYS.run, nextRunMap);
      }

      if (verifiedRunQueueId !== taskOwner.queueId) {
        const taskClaim =
          input.claim ??
          input.resolveRecoveryClaim?.(taskOwner.queueId) ??
          ctx.runCommitClaim(taskOwner.queueId);
        await verifyQueueClaimForCommit(taskOwner.queueId, taskClaim, 'Queue');
      }
      await ctx.verifyPrimacyForCommit('TerminalTransition');

      const nextQueue = replaceFinishedTaskInQueue(
        ctx,
        taskOwner.queue,
        input.run.featureId,
        decision.request,
        now
      );
      const nextQueueMap = { ...rawQueueMap };
      setOwnProp(nextQueueMap, taskOwner.queueId, nextQueue);
      pushEntry(KEYS.queue, nextQueueMap);

      if (input.historyEntry !== null && input.historyEntry !== undefined) {
        const appended = prepareHistoryAppend(
          ctx,
          writtenRun.id,
          terminalStatus,
          taskOwner.queueId,
          input.historyEntry.entry
        );
        if (appended !== null) {
          evictedHistory = appended.evicted;
          pushEntry(KEYS.history, appended.nextMap);
        }
      }
      if (shouldClearIntent) {
        const clearEntry = buildClearIntentEntry(writtenRun.id);
        if (clearEntry !== null) pushEntry(KEYS.terminalTransitionIntent, clearEntry.value);
      }

      await commitEntriesWithFallback(ctx, entries);
      outcome = {
        outcome: shouldClearIntent ? 'projected' : 'pending-history',
        run: writtenRun,
        evictedHistory,
        wroteKeys
      };
    }
  );

  for (const key of outcome.wroteKeys) {
    ctx.notify(key);
  }
  return outcome;
}
