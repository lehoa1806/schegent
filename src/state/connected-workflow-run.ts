// Feature 088 (T001, T002, T004) — the connected-run aggregate.
//
// One record per connected Workflow run, stored under its own memento key
// (`KEYS.connectedRuns`). It is deliberately NOT a field on `WorkflowRun`:
// `WorkflowRun` describes one Pipeline execution and stays exactly what it was
// (FR-001), while this describes the graph above a set of such executions.
//
// The organizing rule is one sentence, and every field below obeys it:
// **a connected run stores decisions and references; it stores no lifecycle and
// no projection.** There is no `status`, no current phase, no log, and no output
// copy — those are readings of the child runs, and a stored copy would go stale
// the moment a child transitions (FR-002).
//
// No `vscode` import: this module is loaded by the headless evaluator, the
// migrator, and the sidebar projector alike.

import type {
  FrozenWorkflowClosure,
  ResolvedPortValue
} from '../contracts/run-request';
import type { ConnectedRunControlLink } from '../contracts/control-ledger';
import type { WorkflowDefinition } from '../contracts/workflow-definitions';
import type { ExecutionDecisionObservation } from '../contracts/execution-decision-observation';
import { DEFAULT_QUEUE_ID } from '../contracts/queue-identity';
import { setOwnProp } from '../lib/operational-value-helpers';
import type { WorkflowRunPipeline } from './workflow-run';
import {
  COMPARED_MAX_LENGTH,
  ConnectedRunInvariantError,
  MAX_DECISION_OBSERVATIONS,
  assertConnectedRunStructure,
  assertInvocationControlMarkers,
  type ConnectedRunInvariantOptions
} from './connected-run-invariants';
import type {
  ChildRunRef,
  CommittedCommandReceipt,
  ConnectedNodeRecord,
  ConnectedRunLaunchContext,
  ConnectedWorkflowRun,
  ConnectionOutcome,
  InvocationControlMarkers,
  InvocationInputEnvelope,
  InvocationInputSource,
  NodeAttemptRecord,
  NodeAttemptStatus,
  OperandResolution,
  PendingHandoffRecord,
  RecoveryDispositionRecord,
  RecoveryDispositionStatus,
  RoutingDecision,
  WorkflowControlOperation,
  WorkflowDelayedRetryCause,
  WorkflowInvocationFrame,
  WorkflowInvocationStatus,
  WorkflowPauseCause
} from './connected-workflow-run-types';

export { MAX_DECISION_OBSERVATIONS };
export type {
  ChildRunRef,
  CommittedCommandReceipt,
  ConnectedNodeRecord,
  ConnectedRunLaunchContext,
  ConnectedWorkflowRun,
  ConnectionOutcome,
  InvocationControlMarkers,
  InvocationInputEnvelope,
  InvocationInputSource,
  NodeAttemptRecord,
  NodeAttemptStatus,
  OperandResolution,
  PendingHandoffRecord,
  RecoveryDispositionRecord,
  RecoveryDispositionStatus,
  RoutingDecision,
  WorkflowControlOperation,
  WorkflowDelayedRetryCause,
  WorkflowInvocationFrame,
  WorkflowInvocationStatus,
  WorkflowPauseCause
};

export const MAX_COMMAND_RECEIPTS = 64;

export function assertConnectedRunInvariants(
  run: ConnectedWorkflowRun,
  options: ConnectedRunInvariantOptions = {}
): void {
  assertConnectedRunStructure(run, {
    ...options,
    requireFrozen: true,
    maxCommandReceipts: MAX_COMMAND_RECEIPTS
  });
}

export {
  COMPARED_MAX_LENGTH,
  ConnectedRunInvariantError,
  assertInvocationControlMarkers,
  type ConnectedRunInvariantOptions
};

export const DEFAULT_MAX_PHASE_ATTEMPTS = 5;

export const DEFAULT_INVOCATION_CONTROL_MARKERS: InvocationControlMarkers = Object.freeze({
  manualPauseAt: null,
  manualPauseCause: null,
  pendingRetryAt: null,
  pendingRetryCause: null,
  delayedRetryCount: 0,
  spendUsd: 0
});

export function pauseInvocationControlMarkers(
  markers: InvocationControlMarkers | undefined,
  pausedAt: number,
  pauseCause: WorkflowPauseCause
): InvocationControlMarkers {
  return Object.freeze({
    ...(markers ?? DEFAULT_INVOCATION_CONTROL_MARKERS),
    manualPauseAt: pausedAt,
    manualPauseCause: pauseCause,
    pendingRetryAt: null,
    pendingRetryCause: null
  });
}

export function clearInvocationControlMarkers(
  markers: InvocationControlMarkers | undefined
): InvocationControlMarkers {
  return Object.freeze({
    ...(markers ?? DEFAULT_INVOCATION_CONTROL_MARKERS),
    manualPauseAt: null,
    manualPauseCause: null,
    pendingRetryAt: null,
    pendingRetryCause: null
  });
}

/**
 * Freeze in place, depth-first. Applied to the graph and Pipeline snapshots at
 * creation so a stray write is a `TypeError` at the moment it happens rather
 * than a run that quietly changed shape mid-flight (FR-005).
 */
function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const nested of Object.values(value as Record<string, unknown>)) deepFreeze(nested);
  return value;
}

/**
 * Copy structurally, dropping nothing and aliasing nothing. `structuredClone`
 * would refuse a frozen source's prototype-less corners in some hosts; a plain
 * recursive copy over JSON-shaped data is enough, and these are JSON-shaped by
 * construction — they are what the memento persists.
 */
function deepCopy<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(deepCopy) as unknown as T;
  const copy: Record<string, unknown> = {};
  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    setOwnProp(copy, key, deepCopy(nested));
  }
  return copy as T;
}

/**
 * The short rendering of a compared value (FR-066).
 *
 * Anything that is not a comparison literal renders as nothing: the record says
 * the operand resolved without saying what to, which is the correct answer for
 * a value the record is not allowed to hold.
 */
export function renderCompared(value: unknown): string | undefined {
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (typeof value !== 'string') return undefined;
  return value.length <= COMPARED_MAX_LENGTH ? value : undefined;
}

/**
 * Feature 092 (T079, FR-046) — the queue this run's children enqueue into.
 *
 * The default is applied HERE, on read, and nowhere else. A migration entry
 * would have to write a queue id into every pre-092 record, and the id it wrote
 * would be a guess: the reserved default is where those runs' children already
 * are, so reading it back is exact where writing it would be an assumption
 * persisted as fact (plan D7).
 */
export function resolveBoundQueueId(run: ConnectedWorkflowRun): string {
  return run.queueId ?? DEFAULT_QUEUE_ID;
}

export interface CreateConnectedRunInput {
  readonly connectedRunId: string;
  readonly workflowId: string;
  readonly graph: WorkflowDefinition;
  readonly pipelines: Readonly<Record<string, WorkflowRunPipeline>>;
  readonly startedAt: number;
  /**
   * Feature 092 (T078, FR-041) — supplied at start or not at all. There is no
   * rebind: the only constructor that sets it is this one, and every subsequent
   * update spreads the existing record, so the binding a run opens with is the
   * binding it keeps.
   */
  readonly queueId?: string;
  readonly frozenClosure?: FrozenWorkflowClosure;
  readonly launchContext?: ConnectedRunLaunchContext;
  readonly invocations?: Readonly<Record<string, WorkflowInvocationFrame>>;
  readonly inputEnvelopes?: readonly InvocationInputEnvelope[];
  readonly commandReceipts?: readonly CommittedCommandReceipt[];
  readonly recoveryDisposition?: RecoveryDispositionRecord | null;
  readonly controlState?: ConnectedRunControlLink;
}

/** Freeze the snapshot and open the aggregate at revision 1. */
export function createConnectedRun(input: CreateConnectedRunInput): ConnectedWorkflowRun {
  const run: ConnectedWorkflowRun = {
    connectedRunId: input.connectedRunId,
    workflowId: input.workflowId,
    graph: deepFreeze(deepCopy(input.graph)),
    pipelines: deepFreeze(deepCopy(input.pipelines)),
    nodes: Object.freeze({}),
    decisions: Object.freeze([]),
    revision: 1,
    startedAt: input.startedAt,
    ...(input.queueId !== undefined ? { queueId: input.queueId } : {}),
    ...(input.frozenClosure !== undefined
      ? { frozenClosure: deepFreeze(deepCopy(input.frozenClosure)) }
      : {}),
    ...(input.launchContext !== undefined
      ? { launchContext: deepFreeze(deepCopy(input.launchContext)) }
      : {}),
    ...(input.invocations !== undefined
      ? { invocations: deepFreeze(deepCopy(input.invocations)) }
      : {}),
    ...(input.inputEnvelopes !== undefined
      ? { inputEnvelopes: deepFreeze(deepCopy(input.inputEnvelopes)) }
      : {}),
    ...(input.commandReceipts !== undefined
      ? { commandReceipts: deepFreeze(deepCopy(input.commandReceipts)) }
      : {}),
    ...(input.recoveryDisposition !== undefined
      ? { recoveryDisposition: deepFreeze(deepCopy(input.recoveryDisposition)) }
      : {}),
    ...(input.controlState !== undefined
      ? { controlState: deepFreeze(deepCopy(input.controlState)) }
      : {})
  };
  assertConnectedRunInvariants(run);
  return Object.freeze(run);
}

/** Append one attempt to a node, creating its record on the first. */
export function appendAttempt(
  run: ConnectedWorkflowRun,
  nodeId: string,
  attempt: ChildRunRef
): ConnectedWorkflowRun {
  const existing = Object.hasOwn(run.nodes, nodeId) ? run.nodes[nodeId] : undefined;
  const record: ConnectedNodeRecord = Object.freeze({
    nodeId,
    attempts: Object.freeze([...(existing?.attempts ?? []), Object.freeze({ ...attempt })])
  });
  const next: ConnectedWorkflowRun = {
    ...run,
    nodes: Object.freeze({ ...run.nodes, [nodeId]: record }),
    revision: run.revision + 1
  };
  assertConnectedRunInvariants(next);
  return Object.freeze(next);
}

function appendBoundedDecisionObservation(
  existing: readonly ExecutionDecisionObservation[] | undefined,
  observation: ExecutionDecisionObservation
): readonly ExecutionDecisionObservation[] {
  const frozenObs = deepFreeze(deepCopy(observation));
  const list = existing ?? [];
  const trimmed =
    list.length >= MAX_DECISION_OBSERVATIONS
      ? list.slice(list.length - (MAX_DECISION_OBSERVATIONS - 1))
      : list;
  return Object.freeze([...trimmed, frozenObs]);
}

/** Append one routing decision (and optional `ExecutionDecisionObservation`). Decisions are chronological and never rewritten. */
export function appendDecision(
  run: ConnectedWorkflowRun,
  decision: RoutingDecision,
  observation?: ExecutionDecisionObservation
): ConnectedWorkflowRun {
  const frozen = deepFreeze(deepCopy(decision));
  const next: ConnectedWorkflowRun = {
    ...run,
    decisions: Object.freeze([...run.decisions, frozen]),
    ...(observation !== undefined
      ? { decisionObservations: appendBoundedDecisionObservation(run.decisionObservations, observation) }
      : {}),
    revision: run.revision + 1
  };
  assertConnectedRunInvariants(next);
  return Object.freeze(next);
}

/** Append one `ExecutionDecisionObservation` record to `run.decisionObservations`. */
export function appendDecisionObservation(
  run: ConnectedWorkflowRun,
  observation: ExecutionDecisionObservation
): ConnectedWorkflowRun {
  const next: ConnectedWorkflowRun = {
    ...run,
    decisionObservations: appendBoundedDecisionObservation(run.decisionObservations, observation),
    revision: run.revision + 1
  };
  assertConnectedRunInvariants(next);
  return Object.freeze(next);
}

/**
 * FR-R5-F02 — derive the hierarchical occurrence `nodePath` (`/<nodeId>` for root
 * steps and `/<parentCallNodeId>/<childNodeId>` for nested child invocations).
 */
export function deriveNodePath(parentNodePath: string, nodeId: string): string {
  const trimmed = parentNodePath.trim();
  if (trimmed === '' || trimmed === '/') {
    return `/${nodeId}`;
  }
  const normalized = trimmed.endsWith('/') ? trimmed.slice(0, -1) : trimmed;
  return `${normalized}/${nodeId}`;
}

export interface CreateInvocationFrameInput {
  readonly invocationId: string;
  readonly rootRunId: string;
  readonly parentInvocationId: string | null;
  readonly parentCallNodeId: string | null;
  readonly parentAttemptId: string | null;
  readonly workflowId: string;
  readonly depth: number;
  readonly nodePath: string;
  readonly entryNodeId: string;
  readonly boundInputs: Readonly<Record<string, ResolvedPortValue>>;
  readonly startedAt: number;
  readonly controlMarkers?: InvocationControlMarkers;
}

export function createInvocationFrame(input: CreateInvocationFrameInput): WorkflowInvocationFrame {
  const controlMarkers: InvocationControlMarkers =
    input.controlMarkers ?? DEFAULT_INVOCATION_CONTROL_MARKERS;
  return deepFreeze(
    deepCopy({
      invocationId: input.invocationId,
      rootRunId: input.rootRunId,
      parentInvocationId: input.parentInvocationId,
      parentCallNodeId: input.parentCallNodeId,
      parentAttemptId: input.parentAttemptId,
      workflowId: input.workflowId,
      depth: input.depth,
      nodePath: input.nodePath,
      entryNodeId: input.entryNodeId,
      activeNodeId: input.entryNodeId,
      status: 'in-flight',
      boundInputs: input.boundInputs,
      resolvedOutputs: {},
      attemptsByNodeId: {},
      decisions: [],
      pendingHandoff: null,
      controlMarkers,
      startedAt: input.startedAt
    })
  );
}

/**
 * The attempts recorded for one node of an invocation frame, oldest first; empty for a node
 * that has not been entered, or for no frame at all.
 *
 * An own-property read, not `frame.attemptsByNodeId[nodeId] ?? []`. The record is keyed by an
 * author-chosen node id, and the id grammar admits `constructor`, which a plain index read finds
 * on `Object.prototype` for every node that has not run. `?? []` never fires on a function, so
 * the node's first attempt was numbered 2 and recording it threw once its Phase was enqueued.
 */
export function attemptsForNode(
  frame: WorkflowInvocationFrame | undefined,
  nodeId: string
): readonly NodeAttemptRecord[] {
  if (frame === undefined || !Object.hasOwn(frame.attemptsByNodeId, nodeId)) return [];
  return frame.attemptsByNodeId[nodeId] ?? [];
}

/**
 * Whether an attempt of this run started the queue row: on a legacy node record or on any
 * invocation frame, since a composable run records its attempts on its frames alone.
 */
export function connectedRunOwnsQueueItem(run: ConnectedWorkflowRun, queueItemId: string): boolean {
  const started = (attempts: readonly { readonly queueItemId?: string | null }[]): boolean =>
    attempts.some((attempt) => attempt.queueItemId === queueItemId);
  if (Object.values(run.nodes).some((node) => started(node.attempts))) return true;
  return Object.values(run.invocations ?? {}).some((frame) =>
    Object.values(frame.attemptsByNodeId).some(started)
  );
}

/**
 * Whether a Workflow attempt started this queue row and has since ended. Nothing awaits such a row:
 * starting it again would repeat the Phase's effects for a result no attempt would record.
 */
export function workflowAttemptEndedForQueueItem(
  run: ConnectedWorkflowRun,
  queueItemId: string
): boolean {
  return Object.values(run.invocations ?? {}).some((frame) =>
    Object.values(frame.attemptsByNodeId).some((attempts) =>
      attempts.some(
        (attempt) =>
          attempt.queueItemId === queueItemId &&
          attempt.status !== 'in-flight' &&
          attempt.status !== 'pending' &&
          attempt.status !== 'pending-dispatch'
      )
    )
  );
}

/** The queue rows of this run's failed Phase attempts, on every invocation frame. */
export function failedPhaseQueueItemIds(run: ConnectedWorkflowRun): readonly string[] {
  return Object.values(run.invocations ?? {}).flatMap((frame) =>
    Object.values(frame.attemptsByNodeId).flatMap((attempts) =>
      attempts.flatMap((attempt) =>
        attempt.nodeKind === 'phase' && attempt.status === 'failed' && attempt.queueItemId !== undefined
          ? [attempt.queueItemId]
          : []
      )
    )
  );
}

export function recordNodeAttempt(
  frame: WorkflowInvocationFrame,
  attempt: NodeAttemptRecord
): WorkflowInvocationFrame {
  const existing = attemptsForNode(frame, attempt.nodeId);
  const updatedForNode = existing.some((entry) => entry.attemptId === attempt.attemptId)
    ? existing.map((entry) => (entry.attemptId === attempt.attemptId ? attempt : entry))
    : [...existing, attempt];
  return deepFreeze(
    deepCopy({
      ...frame,
      activeNodeId: attempt.nodeId,
      attemptsByNodeId: {
        ...frame.attemptsByNodeId,
        [attempt.nodeId]: updatedForNode
      }
    })
  );
}

export function upsertInvocationFrame(
  run: ConnectedWorkflowRun,
  frame: WorkflowInvocationFrame,
  observation?: ExecutionDecisionObservation
): ConnectedWorkflowRun {
  const frozenFrame = deepFreeze(deepCopy(frame));
  const next: ConnectedWorkflowRun = {
    ...run,
    invocations: Object.freeze({
      ...(run.invocations ?? {}),
      [frozenFrame.invocationId]: frozenFrame
    }),
    ...(observation !== undefined
      ? { decisionObservations: appendBoundedDecisionObservation(run.decisionObservations, observation) }
      : {}),
    revision: run.revision + 1
  };
  assertConnectedRunInvariants(next);
  return Object.freeze(next);
}

export function appendInputEnvelope(
  run: ConnectedWorkflowRun,
  envelope: InvocationInputEnvelope
): ConnectedWorkflowRun {
  const frozenEnvelope = deepFreeze(deepCopy(envelope));
  const next: ConnectedWorkflowRun = {
    ...run,
    inputEnvelopes: Object.freeze([...(run.inputEnvelopes ?? []), frozenEnvelope]),
    revision: run.revision + 1
  };
  assertConnectedRunInvariants(next);
  return Object.freeze(next);
}

export function setPendingHandoff(
  run: ConnectedWorkflowRun,
  handoff: PendingHandoffRecord | null
): ConnectedWorkflowRun {
  const frozenHandoff = handoff === null ? null : deepFreeze(deepCopy(handoff));
  const next: ConnectedWorkflowRun = {
    ...run,
    pendingHandoff: frozenHandoff,
    revision: run.revision + 1
  };
  assertConnectedRunInvariants(next);
  return Object.freeze(next);
}

export function appendCommandReceipt(
  run: ConnectedWorkflowRun,
  receipt: CommittedCommandReceipt
): ConnectedWorkflowRun {
  const frozenReceipt = deepFreeze(deepCopy(receipt));
  const existing = run.commandReceipts ?? [];
  const trimmed =
    existing.length >= MAX_COMMAND_RECEIPTS
      ? existing.slice(existing.length - MAX_COMMAND_RECEIPTS + 1)
      : existing;
  const next: ConnectedWorkflowRun = {
    ...run,
    commandReceipts: Object.freeze([...trimmed, frozenReceipt]),
    revision: run.revision + 1
  };
  assertConnectedRunInvariants(next);
  return Object.freeze(next);
}

export function setRecoveryDisposition(
  run: ConnectedWorkflowRun,
  disposition: RecoveryDispositionRecord | null
): ConnectedWorkflowRun {
  const frozenDisposition = disposition === null ? null : deepFreeze(deepCopy(disposition));
  const next: ConnectedWorkflowRun = {
    ...run,
    recoveryDisposition: frozenDisposition,
    revision: run.revision + 1
  };
  assertConnectedRunInvariants(next);
  return Object.freeze(next);
}

export function resolveRootInvocationId(run: ConnectedWorkflowRun): string {
  const invocations = run.invocations ?? {};
  for (const frame of Object.values(invocations)) {
    if (frame.parentInvocationId === null) {
      return frame.invocationId;
    }
  }
  return `${run.connectedRunId}:root`;
}
