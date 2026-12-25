// Feature 088 (T022, T023, T024) — the gates a connected-run start passes.
//
// Two entry points, one for each command in
// specs/088-workflow-continuation/contracts/workflow-run-ipc.md:
//
//   * `launchWorkflow()`   — opens a connected run at an allowed starting node;
//   * `continueWorkflow()` — starts one more node of a run that already exists.
//
// Everything they share is the start itself, and it is not reimplemented here:
// both reach `node-run-starter.ts`, which is the same resolve → validate → guard
// → enqueue seam `cmd-launch-pipeline.ts` reaches (plan D2). A node's child run
// is therefore a Pipeline Run in every respect that matters — same
// `validateRunRequest()`, same `FrozenRunPlan`, same `scheduleOrEnqueue`, and so
// the same audit, transcript, lock, and cancellation behaviour (FR-014, FR-015,
// FR-067). There is no second, relaxed path.
//
// What is NOT here:
//
//   * The catalog gates. Resolving the Workflow and validating its graph
//     (gates 1-2) belong to the handler, which is the layer that can see the
//     effective catalog. This module receives the resolved definition.
//   * The projection. A refusal carries the authoritative aggregate; the handler
//     projects it into the legal action set (FR-045) with the same projector the
//     view renders, so a stale view corrects itself from the refusal rather than
//     from a second, launcher-shaped copy of the same derivation.
//   * Eligibility. Which successors are offerable is a fold over recorded
//     decisions and is injected as `isNodeStartable`, so the FR-044 gate below
//     stays structurally ahead of it and the fold keeps one owner.
//
// No `vscode` import: the store and the child-status probe arrive as ports.

import { randomUUID } from 'node:crypto';
import { errorMessage } from '../../lib/errors';
import { freezePipelineSkills } from '../../lib/frozen-skills';
import type {
  ExecutionEnvelope,
  FrozenRunPlan,
  FrozenWorkflowClosure,
  ResolvedPortValue,
  RunRequest,
  RunRequestFieldError
} from '../../contracts/run-request';
import type { PhaseDefinition } from '../../contracts/process-definitions';
import type { WorkflowDefinition, WorkflowNode } from '../../contracts/workflow-definitions';
import type { WorkflowLeafTarget } from '../../contracts/workflow-leaf-target';
import type { ControlLedger } from '../../contracts/control-ledger';
import type { PipelineCatalog } from '../../config/pipeline-config';
import type { BackendRunnerKind } from '../../contracts/backend-kinds';
import type { ConnectedWorkflowRun, NodeAttemptRecord } from '../../state/connected-workflow-run';
import type { WorkflowRunPipeline } from '../../state/workflow-run';
import {
  appendAttempt,
  recordNodeAttempt,
  resolveBoundQueueId,
  upsertInvocationFrame
} from '../../state/connected-workflow-run';
import type { ConnectedRunWriteResult } from '../../state/workspace-state';
import { runRequestProbes } from '../run-request/run-request-probes';
import { validateRunRequest } from '../run-request/run-request-validator';
import {
  createComposableWorkflowRunSnapshot,
  createConnectedRunSnapshot
} from './connected-run-factory';
import { dispatchComposableNode } from './connected-run-coordinator';
import type {
  ControlCollaboratorKind,
  PublicEntryPointId,
  WorkflowRefusalOutcome
} from './entry-point-wiring-census';
import type { NodeRunStartDeps, NodeRunStartResult } from './node-run-starter';
import { startPipelineRun } from './node-run-starter';
import { launchContextOf, phaseDispatchResultOf, startPhaseAttempt } from './phase-attempt-start';
import {
  getOrCreateProductionWorkflowComposition,
  type ProductionWorkflowComposition
} from './production-workflow-composition';

/**
 * Why a start was refused for a reason that is neither a field nor the run's
 * current state.
 *
 * `workflow-not-found` and `workflow-invalid` are the handler's gates 1-2; they
 * are named here because the refusal vocabulary is one closed set on the wire,
 * and because the factory below can produce `workflow-invalid` as a residual.
 */
export type WorkflowStartRefusal =
  | 'workflow-not-found'
  | 'workflow-invalid'
  | 'node-not-startable'
  | 'pipeline-mismatch'
  | 'no-workspace-root';

/** Why a start was refused for something the run's current state decides. */
export type ConnectedRunStateRefusal = 'child-not-terminal' | 'node-not-eligible';

export type LaunchWorkflowResult =
  | {
      readonly outcome: 'started';
      readonly run: ConnectedWorkflowRun;
      readonly queueItemId: string;
    }
  | {
      readonly outcome: 'rejected-definition';
      readonly reason: WorkflowStartRefusal;
      readonly refusal?: WorkflowRefusalOutcome;
    }
  | { readonly outcome: 'rejected-validation'; readonly errors: readonly RunRequestFieldError[] }
  | {
      readonly outcome: 'rejected-queue';
      readonly reason: 'queue-refused';
      readonly detail?: string;
      readonly refusal?: WorkflowRefusalOutcome;
    };

export type ContinueWorkflowResult =
  | {
      readonly outcome: 'started';
      readonly run: ConnectedWorkflowRun;
      readonly queueItemId: string;
    }
  /** `current` is the authoritative record, or `null` if the run is gone. */
  | { readonly outcome: 'rejected-stale'; readonly current: ConnectedWorkflowRun | null }
  | {
      readonly outcome: 'rejected-state';
      readonly reason: ConnectedRunStateRefusal;
      readonly run: ConnectedWorkflowRun;
    }
  | { readonly outcome: 'rejected-definition'; readonly reason: WorkflowStartRefusal }
  | { readonly outcome: 'rejected-validation'; readonly errors: readonly RunRequestFieldError[] }
  | {
      readonly outcome: 'rejected-queue';
      readonly reason: 'queue-refused';
      readonly detail?: string;
    };

/**
 * Has this child Pipeline Run stopped?
 *
 * Deliberately a boolean rather than a status. The FR-044 gate asks one question
 * — may another node start — and a status here would be a second vocabulary for
 * child lifecycle alongside the one the run record already owns.
 *
 * An id the host cannot resolve answers `true`. That is not a fallback: a queue
 * item nothing holds is not executing, and the alternative — reading "unknown" as
 * "still going" — would leave a connected run permanently unstartable on the
 * strength of a reference that no longer resolves.
 */
export type ChildRunSettledProbe = (queueItemId: string) => boolean;

/** The compare-and-set write path (FR-046). Structurally the workspace store. */
export interface ConnectedRunWriter {
  get?(connectedRunId: string): ConnectedWorkflowRun | null | undefined;
  getConnectedRun?(connectedRunId: string): ConnectedWorkflowRun | null;
  getConnectedRunPresence?(connectedRunId: string): 'present' | 'unreadable-refused' | 'absent';
  compareAndSetConnectedRun(
    next: ConnectedWorkflowRun,
    expectedRevision: number
  ): Promise<ConnectedRunWriteResult>;
  deleteUnstartedConnectedRun?(
    connectedRunId: string,
    expectedRevision: number
  ): Promise<boolean>;
}

export interface WorkflowLauncherDeps extends NodeRunStartDeps {
  readonly connectedRuns: ConnectedRunWriter;
  readonly isChildSettled: ChildRunSettledProbe;
  readonly productionComposition?: ProductionWorkflowComposition;
  readonly cancelOrphanedQueueItem?: (target: WorkflowLeafTarget) => Promise<void> | void;
}

export interface LaunchWorkflowInput {
  readonly connectedRunId: string;
  /** Resolved from the **effective** catalog by the handler, before any freeze. */
  readonly workflow: WorkflowDefinition;
  readonly catalog: PipelineCatalog;
  readonly effectiveWorkflows?: readonly WorkflowDefinition[];
  readonly effectivePhases?: readonly PhaseDefinition[];
  readonly startNodeId: string;
  readonly request: RunRequest;
  readonly workspaceRoot: string | null;
  readonly startedAt: number;
  readonly defaultRunnerKind?: BackendRunnerKind;
  /**
   * Feature 092 (T080, FR-041, FR-042) — the queue this run binds to.
   *
   * Named once, here, at the only moment a binding may be chosen. It goes two
   * places from this one value: onto the aggregate, where it is fixed for the
   * run's life, and onto this first child's enqueue. Every later child reads it
   * back off the aggregate, so the two cannot diverge.
   */
  readonly queueId?: string;
}

export interface ContinueWorkflowInput {
  /** As stored. The handler resolved it; gate 1 has already passed. */
  readonly run: ConnectedWorkflowRun;
  readonly expectedRevision: number;
  readonly nodeId: string;
  /** What the operator submitted — never the prefill (FR-039). */
  readonly request: RunRequest;
  readonly workspaceRoot: string | null;
  readonly startedAt: number;
  /**
   * Gate 4 (FR-016). Injected because eligibility is a fold over the recorded
   * decisions, which `connected-run-projector.ts` owns; deriving it a second
   * time here is how the host and the view would come to disagree about which
   * nodes are offerable.
   */
  readonly isNodeStartable: (run: ConnectedWorkflowRun, nodeId: string) => boolean;
}

/** The node a start names, or `undefined` when the graph has no such node. */
function nodeOf(graph: WorkflowDefinition, nodeId: string): WorkflowNode | undefined {
  return graph.nodes.find((node) => node.nodeId === nodeId);
}

/**
 * FR-044, as one predicate over the whole aggregate.
 *
 * Every attempt of every node, not just each node's latest: the invariant is
 * scoped to the connected run rather than to a node, and walking the whole list
 * means it holds without depending on attempts being appended in the order a
 * reader assumes.
 */
function childInFlight(run: ConnectedWorkflowRun, isChildSettled: ChildRunSettledProbe): boolean {
  return Object.values(run.nodes).some((record) =>
    record.attempts.some((attempt) => !isChildSettled(attempt.queueItemId))
  );
}

/**
 * Translate the shared seam's outcome into a command's own vocabulary.
 *
 * The seam refuses `pipeline-not-found` when the request names a Pipeline the
 * frozen snapshot does not hold, which on this path can only mean the request was
 * addressed at a different node's Pipeline — reported as `pipeline-mismatch`
 * rather than as a missing definition, because nothing is missing. `pipeline-
 * invalid` cannot arise at all against a snapshot, which is complete by
 * construction; it maps to `workflow-invalid` for exhaustiveness rather than
 * because there is a path to it.
 */
function refusalOf(
  started: Exclude<NodeRunStartResult, { outcome: 'enqueued' }>
): LaunchWorkflowResult & ContinueWorkflowResult {
  if (started.outcome === 'rejected-validation') {
    return { outcome: 'rejected-validation', errors: started.errors };
  }
  if (started.outcome === 'rejected-queue' || started.outcome === 'rejected-foreign-lock') {
    return {
      outcome: 'rejected-queue',
      reason: 'queue-refused',
      ...(started.detail !== undefined
        ? { detail: started.detail }
        : started.outcome === 'rejected-foreign-lock'
          ? { detail: 'stale-execution-fence' }
          : {})
    };
  }
  if (started.reason === 'pipeline-not-found') {
    return { outcome: 'rejected-definition', reason: 'pipeline-mismatch' };
  }
  // Feature 098 (T030) — `catalog-empty` joins `pipeline-invalid` on the same
  // reasoning rather than widening this wire's closed set: from a Workflow's side
  // both say "this node's Pipeline did not resolve", which is what
  // `workflow-invalid` means here. The distinction the new reason exists to draw
  // is one the *Pipeline* launcher surfaces; a Workflow whose nodes cannot resolve
  // is refused by gate 1's graph validation before this seam is reached anyway.
  if (started.reason === 'pipeline-invalid' || started.reason === 'catalog-empty') {
    return { outcome: 'rejected-definition', reason: 'workflow-invalid' };
  }
  return { outcome: 'rejected-definition', reason: started.reason };
}

/**
 * Open a connected run and start its first node (FR-011, FR-012, FR-014, FR-015).
 *
 * Gate order is the contract's, and the single state-writing step sits after all
 * of it:
 *
 *   3  the node is an allowed start
 *   3a the request names that node's Pipeline
 *   —  the aggregate is BUILT IN MEMORY (nothing durable yet)
 *   4-6 workspace root, validation, queue    — reached through the shared seam
 *   —  the aggregate is WRITTEN ONCE, already carrying the first attempt
 *
 * FR-012 reads "a refused launch MUST leave no connected-run state behind" with no
 * gate qualifier, so no gate may precede a write. Building the snapshot early and
 * writing it late is what makes that hold: gate 5 needs the Pipeline the run would
 * freeze, and gates 4-6 must still be able to refuse without leaving a run behind.
 *
 * The write is a compare-and-set against revision 0, which is also the id-collision
 * check — revision 0 means "no run under this id", and a launch that finds one
 * refuses rather than merging into a live run.
 *
 * A crash between the enqueue and the write leaves an orphan queue item that runs
 * as a normal Pipeline Run and is visible in the queue; nothing is silently lost,
 * and nothing is compensated by a delete (contract, *Partial writes*).
 */
export async function launchWorkflow(
  deps: WorkflowLauncherDeps,
  input: LaunchWorkflowInput
): Promise<LaunchWorkflowResult> {
  // Gate 3 (FR-011). A start node that the graph does not contain is refused the
  // same way as one the graph contains but does not allow: in both cases the
  // named node is not something this Workflow starts at.
  if (!input.workflow.startNodeIds.includes(input.startNodeId)) {
    return { outcome: 'rejected-definition', reason: 'node-not-startable' };
  }
  const node = nodeOf(input.workflow, input.startNodeId);
  if (node === undefined) {
    return { outcome: 'rejected-definition', reason: 'node-not-startable' };
  }
  // Composable Workflow launch (FR-R5-F06): when the starting node is a Phase or
  // child Workflow node rather than a legacy Pipeline node, validate against the
  // Workflow contract and delegate to `launchComposableWorkflow`.
  if (node.pipelineId === undefined && (node.phaseId !== undefined || node.workflowId !== undefined)) {
    const expectedTargetId = node.phaseId ?? node.workflowId ?? input.workflow.workflowId;
    if (
      input.request.pipelineId !== expectedTargetId &&
      input.request.pipelineId !== input.workflow.workflowId
    ) {
      return { outcome: 'rejected-definition', reason: 'pipeline-mismatch' };
    }
    if (!deps.guardedRun) {
      return { outcome: 'rejected-queue', reason: 'queue-refused', detail: 'launcher-unavailable' };
    }
    if (input.workspaceRoot === null || input.workspaceRoot.trim().length === 0) {
      return { outcome: 'rejected-definition', reason: 'no-workspace-root' };
    }
    const phases: readonly PhaseDefinition[] =
      input.effectivePhases ??
      [...input.catalog.phasesById.values()].map((p): PhaseDefinition => {
        const { instruction, skill, id, ...rest } = p;
        if (skill !== undefined) {
          return { ...rest, phaseId: id, version: p.version ?? 1, skill };
        }
        return { ...rest, phaseId: id, version: p.version ?? 1, instruction: instruction ?? '' };
      });
    const workflows: readonly WorkflowDefinition[] = input.effectiveWorkflows ?? [input.workflow];
    const validated = await validateRunRequest(
      {
        ...input.request,
        workflowId: input.workflow.workflowId,
        entryNodeId: input.startNodeId
      },
      {
        workflow: {
          rootWorkflow: input.workflow,
          workflows,
          phases,
          ...(input.defaultRunnerKind ? { defaultRunnerKind: input.defaultRunnerKind } : {})
        },
        workspaceRoot: input.workspaceRoot,
        now: input.startedAt,
        ...runRequestProbes(deps.readPriorRunOutputs)
      }
    );
    if (!validated.ok) {
      return { outcome: 'rejected-validation', errors: validated.errors };
    }
    return launchComposableWorkflow(deps, {
      connectedRunId: input.connectedRunId,
      envelope: validated.plan,
      workspaceRoot: input.workspaceRoot,
      startedAt: input.startedAt,
      ...(input.defaultRunnerKind ? { defaultRunnerKind: input.defaultRunnerKind } : {}),
      ...(input.queueId !== undefined ? { queueId: input.queueId } : {})
    });
  }
  // Gate 3a. Checked before the freeze so a mis-addressed request costs nothing.
  if (node.pipelineId !== input.request.pipelineId) {
    return { outcome: 'rejected-definition', reason: 'pipeline-mismatch' };
  }

  const snapshot = createConnectedRunSnapshot({
    connectedRunId: input.connectedRunId,
    workflow: input.workflow,
    catalog: input.catalog,
    startedAt: input.startedAt,
    ...(input.defaultRunnerKind ? { defaultRunnerKind: input.defaultRunnerKind } : {}),
    ...(input.queueId !== undefined ? { queueId: input.queueId } : {}),
    // Feature 102 (T037, FR-021). Taken from `deps`, the same object the shared
    // seam below reads it from, so the version stamped on each member snapshot
    // and the version a standalone launch would stamp come from one resolver.
    // The freeze is the only place it is asked: every later member start reads
    // its version off the snapshot this call produced.
    ...(deps.resolveCatalogVersion !== undefined
      ? { resolveCatalogVersion: deps.resolveCatalogVersion }
      : {})
  });
  if (snapshot.outcome === 'rejected') {
    // A residual: gate 2's graph validation resolves every node's Pipeline
    // against the same effective catalog, so reaching here means the catalog
    // moved between the two reads. Refused rather than started against a
    // partially resolved graph.
    return { outcome: 'rejected-definition', reason: 'workflow-invalid' };
  }

  const frozenRun = await freezeConnectedRunPipelines(
    input.workspaceRoot,
    snapshot.run,
    input.defaultRunnerKind
  );

  // Gates 4-6. Still nothing durable: a refusal here returns with the snapshot
  // discarded, which is FR-012 at the gates that would otherwise have written.
  const started = await startPipelineRun(deps, {
    request: input.request,
    workspaceRoot: input.workspaceRoot,
    frozenPipeline: frozenRun.pipelines[node.pipelineId],
    description: node.label ?? input.workflow.name,
    // FR-042. Read back off the aggregate rather than from `input`, so the
    // child's queue and the run's binding are the same value by construction
    // and not by two call sites agreeing.
    queueId: resolveBoundQueueId(frozenRun)
  });
  if (started.outcome !== 'enqueued') return refusalOf(started);

  const opened = appendAttempt(frozenRun, input.startNodeId, {
    queueItemId: started.queueItemId,
    startedAt: input.startedAt
  });
  const created = await deps.connectedRuns.compareAndSetConnectedRun(opened, 0);
  if (created.outcome === 'stale') {
    // Revision 0 means "no run under this id". A collision is a caller defect —
    // the id is minted per launch — so it is refused rather than merged into. The
    // child is already queued and stays queued; it runs as a normal Pipeline Run,
    // and rolling it back would be a destructive write on a failure path.
    deps.logger.warn('workflow-launcher: connected run id already in use, launch refused');
    return { outcome: 'rejected-definition', reason: 'workflow-invalid' };
  }

  return { outcome: 'started', run: created.run, queueItemId: started.queueItemId };
}

/**
 * Start one more node of an existing connected run (FR-016, FR-044, FR-045).
 *
 * Gate order, and the reason for it:
 *
 *   2  `expectedRevision` matches   — a stale command reports staleness, never
 *                                     the state it happens to conflict with
 *   3  no child is non-terminal     — FR-044, ahead of validation
 *   4  the node is startable now    — injected fold (FR-016)
 *   4a the request names that node's Pipeline
 *   4b-6 workspace root, validation, queue
 *   7  append the attempt and increment
 *
 * Gate 2 first is the same revision-before-everything ordering the save-command
 * family holds, for the same reason: after a stale command the operator refreshes,
 * after a state refusal they wait, and reporting the wrong one sends them down the
 * wrong path.
 *
 * Idempotency (FR-047) needs nothing else. Two identical submissions arrive with
 * the same `expectedRevision`; the first reaches gate 7 and increments, the second
 * fails gate 2. No dedup key, no request id, no time window — the compare-and-set
 * is the mechanism, which is why gate 7 is one write and not two.
 */
export async function continueWorkflow(
  deps: WorkflowLauncherDeps,
  input: ContinueWorkflowInput
): Promise<ContinueWorkflowResult> {
  const run = input.run;
  // Gate 2 (FR-046).
  if (run.revision !== input.expectedRevision) {
    return { outcome: 'rejected-stale', current: run };
  }
  // Gate 3 (FR-044). Before validation, so an operator whose request also has a
  // field problem is told the thing that is actually blocking them.
  if (childInFlight(run, deps.isChildSettled)) {
    return { outcome: 'rejected-state', reason: 'child-not-terminal', run };
  }
  // Gate 4 (FR-016). Admits an eligible successor and a re-start of a node whose
  // latest attempt is terminal; both are the same question to the fold.
  if (!input.isNodeStartable(run, input.nodeId)) {
    return { outcome: 'rejected-state', reason: 'node-not-eligible', run };
  }

  const node = nodeOf(run.graph, input.nodeId);
  if (node === undefined) {
    // The frozen graph is the authority for the run's life, so a node it does not
    // contain is not startable — regardless of what the catalog holds now.
    return { outcome: 'rejected-state', reason: 'node-not-eligible', run };
  }
  // Gate 4a.
  if (node.pipelineId !== input.request.pipelineId) {
    return { outcome: 'rejected-definition', reason: 'pipeline-mismatch' };
  }

  // Gates 4b-6, against the FROZEN Pipeline rather than the effective catalog:
  // the catalog is consulted once per connected run, at launch, and from then on
  // the run executes what it froze (FR-003, FR-004, FR-005). This is the one
  // place the two commands deliberately differ.
  const started = await startPipelineRun(deps, {
    request: input.request,
    workspaceRoot: input.workspaceRoot,
    frozenPipeline: run.pipelines[node.pipelineId],
    description: node.label ?? run.graph.name,
    // FR-042, FR-043. The bound queue, taken from the run — a continuation has
    // no say in it. That is also what makes the paused-queue refusal (FR-043)
    // land on the right queue: `scheduleOrEnqueue` checks the queue named here,
    // so a paused bound queue stops this run advancing while every other queue
    // carries on.
    queueId: resolveBoundQueueId(run)
  });
  if (started.outcome !== 'enqueued') return refusalOf(started);

  // Gate 7, and the same enqueue-then-write order the launch above holds: a crash
  // between them leaves a queue item that runs as a normal Pipeline Run and is
  // visible in the queue, rather than an attempt reference pointing at nothing.
  return {
    outcome: 'started',
    run: await recordAttempt(deps, run, input.nodeId, started.queueItemId, {
      startedAt: input.startedAt
    }),
    queueItemId: started.queueItemId
  };
}

/**
 * Append the child reference and persist it, or keep going without it.
 *
 * The enqueue has already happened by the time this runs, so a refused write is
 * not something to undo — the child is queued and will execute. What is lost is
 * the link from the connected run to it, which the warn records and which the
 * queue itself still shows. Rolling the enqueue back instead would be a
 * destructive write on a failure path that no operator confirmed, which is the
 * same stance the package-import rule takes.
 */
async function recordAttempt(
  deps: WorkflowLauncherDeps,
  run: ConnectedWorkflowRun,
  nodeId: string,
  queueItemId: string,
  attempt: { readonly startedAt: number }
): Promise<ConnectedWorkflowRun> {
  const next = appendAttempt(run, nodeId, { queueItemId, startedAt: attempt.startedAt });
  const written = await deps.connectedRuns.compareAndSetConnectedRun(next, run.revision);
  if (written.outcome === 'written') return written.run;
  deps.logger.warn(
    'workflow-launcher: child enqueued but the attempt reference was superseded; the queue item is unaffected'
  );
  return written.current ?? run;
}

// ---------------------------------------------------------------------------
// FR-R5-F02 (T022, FR-017) — Launch a pre-validated composable Workflow run
// ---------------------------------------------------------------------------

export interface LaunchComposableWorkflowInput {
  readonly connectedRunId: string;
  readonly envelope: FrozenRunPlan;
  readonly rootInputs?: Readonly<Record<string, ResolvedPortValue>>;
  readonly workspaceRoot: string | null;
  readonly startedAt: number;
  readonly defaultRunnerKind?: BackendRunnerKind;
  readonly queueId?: string;
  readonly entryPointId?: PublicEntryPointId;
  /**
   * Optional lease release hook invoked in `finally` if admission or initial
   * start fails so no orphaned queue/lock claim remains (FR-017).
   */
  readonly releaseRootLease?: (
    queueId: string,
    connectedRunId: string
  ) => Promise<void> | void;
}

function collectRequiredLaunchCollaborators(
  closure: FrozenWorkflowClosure
): readonly ControlCollaboratorKind[] {
  const required = new Set<ControlCollaboratorKind>([
    'controlAdmission',
    'cutoverAuthorityGuard'
  ]);
  for (const workflow of Object.values(closure.workflowsById)) {
    if (workflow.control?.kind === 'candidate-block') {
      required.add('candidateBlockExecutor');
    }
    for (const node of workflow.nodes) {
      if (node.control?.kind === 'repeat') required.add('repeatExecutor');
      if (node.control?.kind === 'for-each') required.add('forEachExecutor');
    }
  }
  return Object.freeze([...required]);
}

function bindQueueItemOnStagedRun(
  run: ConnectedWorkflowRun,
  invocationId: string,
  nodeId: string,
  attemptId: string,
  queueItemId: string
): ConnectedWorkflowRun {
  const frame = run.invocations?.[invocationId];
  if (frame === undefined) return run;
  const attempts = frame.attemptsByNodeId[nodeId] ?? [];
  const pending = attempts.find((a) => a.attemptId === attemptId);
  if (pending === undefined) return run;
  const pendingRecord: NodeAttemptRecord = Object.freeze({
    ...pending,
    status: 'pending',
    enqueuedAt: pending.enqueuedAt ?? pending.startedAt,
    queueItemId
  });
  const bound = upsertInvocationFrame(run, recordNodeAttempt(frame, pendingRecord));
  return Object.freeze({ ...bound, revision: Math.max(1, run.revision) });
}

function stampQueueItemOnRawLedger(
  rawLedger: unknown,
  ledgerRunId: string,
  attemptId: string,
  queueItemId: string
): { readonly ok: true; readonly nextLedger: unknown } {
  if (typeof rawLedger !== 'object' || rawLedger === null || !('roots' in rawLedger)) {
    return { ok: true, nextLedger: rawLedger };
  }
  const ledger = rawLedger as ControlLedger;
  if (!Object.hasOwn(ledger.roots, ledgerRunId)) {
    return { ok: true, nextLedger: rawLedger };
  }
  const root = ledger.roots[ledgerRunId];
  if (root === undefined || !Object.hasOwn(root.attemptsById, attemptId)) {
    return { ok: true, nextLedger: rawLedger };
  }
  const attempt = root.attemptsById[attemptId];
  if (attempt === undefined) {
    return { ok: true, nextLedger: rawLedger };
  }
  const updatedRoot = Object.freeze({
    ...root,
    attemptsById: {
      ...root.attemptsById,
      [attemptId]: Object.freeze({ ...attempt, queueItemId })
    }
  });
  return {
    ok: true,
    nextLedger: Object.freeze({
      ...ledger,
      roots: { ...ledger.roots, [ledgerRunId]: updatedRoot }
    })
  };
}

function buildRootInputsFromEnvelope(
  envelope: ExecutionEnvelope,
  explicit?: Readonly<Record<string, ResolvedPortValue>>
): Readonly<Record<string, ResolvedPortValue>> {
  const merged: Record<string, ResolvedPortValue> = {};
  for (const binding of envelope.inputs) {
    merged[binding.portId] = Object.freeze({
      portId: binding.portId,
      type: binding.type,
      value: binding.value
    });
  }
  if (explicit !== undefined) {
    for (const [key, value] of Object.entries(explicit)) {
      merged[key] = value;
    }
  }
  return Object.freeze(merged);
}

/**
 * Admit a pre-validated composable Workflow `ExecutionEnvelope` onto the target
 * serial queue, bind the root run's `queueId` once for all nested child steps,
 * and guarantee lease release in `finally` if admission or initial start fails
 * (FR-001, FR-002, FR-017).
 */
const inFlightLaunchTails = new WeakMap<object, Map<string, Promise<unknown>>>();

async function serializeComposableLaunch<T>(
  storeKey: object,
  connectedRunId: string,
  fn: () => Promise<T>
): Promise<T> {
  let byRun = inFlightLaunchTails.get(storeKey);
  if (byRun === undefined) {
    byRun = new Map<string, Promise<unknown>>();
    inFlightLaunchTails.set(storeKey, byRun);
  }
  const prev = byRun.get(connectedRunId) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(fn);
  const tail = next.then(() => undefined, () => undefined);
  byRun.set(connectedRunId, tail);
  try {
    return await next;
  } finally {
    if (byRun.get(connectedRunId) === tail) {
      byRun.delete(connectedRunId);
    }
  }
}

export async function launchComposableWorkflow(
  deps: WorkflowLauncherDeps,
  input: LaunchComposableWorkflowInput
): Promise<LaunchWorkflowResult> {
  const serializationKey: object =
    deps.productionComposition?.ledgerStore ??
    (input.workspaceRoot !== null && input.workspaceRoot.trim().length > 0
      ? getOrCreateProductionWorkflowComposition(deps.connectedRuns, {
          workspaceRoot: input.workspaceRoot
        }).ledgerStore
      : deps.connectedRuns);
  return serializeComposableLaunch(serializationKey, input.connectedRunId, () =>
    launchComposableWorkflowLocked(deps, input)
  );
}

async function launchComposableWorkflowLocked(
  deps: WorkflowLauncherDeps,
  input: LaunchComposableWorkflowInput
): Promise<LaunchWorkflowResult> {
  const boundQueueId = input.queueId ?? 'default';
  let startedSuccessfully = false;
  let linkedComposition: ProductionWorkflowComposition | null = null;
  let linkedLedgerRunId: string | null = null;
  const launchState: {
    unstartedParentRevision: number | null;
    lastFailure: LaunchWorkflowResult | null;
    firstQueueItemId: string | null;
    stagedPendingRun: ConnectedWorkflowRun | null;
    atomicCommittedRun: ConnectedWorkflowRun | null;
  } = {
    unstartedParentRevision: null,
    lastFailure: null,
    firstQueueItemId: null,
    stagedPendingRun: null,
    atomicCommittedRun: null
  };

  try {
    const closure = input.envelope.frozenClosure;
    const workflowId = input.envelope.workflowId;
    const entryNodeId = input.envelope.entryNodeId;
    if (closure === undefined || workflowId === undefined || entryNodeId === undefined) {
      return { outcome: 'rejected-definition', reason: 'workflow-invalid' };
    }
    const rootWorkflow = closure.workflowsById[workflowId];
    if (rootWorkflow === undefined) {
      return { outcome: 'rejected-definition', reason: 'workflow-not-found' };
    }
    if (!rootWorkflow.startNodeIds.includes(entryNodeId)) {
      return { outcome: 'rejected-definition', reason: 'node-not-startable' };
    }
    if (input.workspaceRoot === null || input.workspaceRoot.trim().length === 0) {
      return { outcome: 'rejected-definition', reason: 'no-workspace-root' };
    }

    const composition =
      deps.productionComposition ??
      getOrCreateProductionWorkflowComposition(deps.connectedRuns, {
        workspaceRoot: input.workspaceRoot
      });

    const requiredCollaborators = collectRequiredLaunchCollaborators(closure);
    const preCheck = composition.verifyPreAdmission({
      entryPointId: input.entryPointId ?? 'ui.launchWorkflow',
      rootExecutionId: input.connectedRunId,
      invocationId: `${input.connectedRunId}:root`,
      frozenClosure: closure,
      requiredCollaborators
    });
    if (!preCheck.allowed) {
      return {
        outcome: 'rejected-queue',
        reason: 'queue-refused',
        detail: preCheck.refusal.reasonCode,
        refusal: preCheck.refusal
      };
    }

    const launchContext = launchContextOf(input.envelope);
    const snapshot = createComposableWorkflowRunSnapshot({
      connectedRunId: input.connectedRunId,
      workflow: rootWorkflow,
      entryNodeId,
      frozenClosure: closure,
      ...(launchContext !== undefined ? { launchContext } : {}),
      boundInputs: buildRootInputsFromEnvelope(input.envelope, input.rootInputs),
      startedAt: input.startedAt,
      ...(input.defaultRunnerKind !== undefined
        ? { defaultRunnerKind: input.defaultRunnerKind }
        : {}),
      ...(input.queueId !== undefined ? { queueId: input.queueId } : {})
    });
    if (snapshot.outcome === 'rejected') {
      return { outcome: 'rejected-definition', reason: 'workflow-invalid' };
    }
    const frozenSnapshotRun = await freezeConnectedRunPipelines(
      input.workspaceRoot,
      snapshot.run,
      input.defaultRunnerKind
    );

    // FR-R8-01 (01-02) & F2: Refuse an unreadable/refused `connectedRunId` BEFORE mutating
    // ControlLedger or touching any prepared control root.
    if (deps.connectedRuns.getConnectedRunPresence?.(input.connectedRunId) === 'unreadable-refused') {
      return {
        outcome: 'rejected-queue',
        reason: 'queue-refused',
        detail: 'connected-run-refused'
      };
    }

    // FR-R8-01 (01-02): Deduplicate repeated delivery of an already-persisted `connectedRunId`
    // before mutating ControlLedger or creating rollback reservations.
    const existingCandidate =
      deps.connectedRuns.getConnectedRun !== undefined
        ? deps.connectedRuns.getConnectedRun(input.connectedRunId)
        : deps.connectedRuns.get?.(input.connectedRunId);
    const existingConnectedRun =
      existingCandidate !== null &&
      existingCandidate !== undefined &&
      existingCandidate.connectedRunId === input.connectedRunId
        ? existingCandidate
        : null;
    if (existingConnectedRun !== null) {
      let existingQueueItemId: string | null = null;
      for (const frame of Object.values(existingConnectedRun.invocations ?? {})) {
        for (const attempts of Object.values(frame.attemptsByNodeId)) {
          const hit = attempts.find((a) => a.queueItemId !== undefined);
          if (hit?.queueItemId !== undefined) {
            existingQueueItemId = hit.queueItemId;
            break;
          }
        }
        if (existingQueueItemId !== null) break;
      }
      startedSuccessfully = true;
      return {
        outcome: 'started',
        run: existingConnectedRun,
        queueItemId: existingQueueItemId ?? `existing:${existingConnectedRun.connectedRunId}`
      };
    }

    const hadPriorControlRoot = composition.ledgerStore.getRoot(input.connectedRunId) !== null;
    const linkedResult = await composition.ensureRootControlLink(frozenSnapshotRun, boundQueueId);
    if (!linkedResult.ok) {
      return {
        outcome: 'rejected-queue',
        reason: 'queue-refused',
        detail: linkedResult.refusal.reasonCode,
        refusal: linkedResult.refusal
      };
    }
    const linkedRun = linkedResult.run;
    if (!hadPriorControlRoot) {
      linkedComposition = composition;
      linkedLedgerRunId = linkedRun.controlState?.ledgerRunId ?? input.connectedRunId;
    }

    const atomicAdmit = deps.guardedRun?.admitComposableWorkflowLaunchAtomically?.bind(
      deps.guardedRun
    );
    const supportsAtomicLaunch = atomicAdmit !== undefined;
    const supportsParentRollback = deps.connectedRuns.deleteUnstartedConnectedRun !== undefined;

    const coordinatorDeps = composition.createCoordinatorDeps({
      connectedRuns: {
        compareAndSetConnectedRun: async (next, expectedRevision) => {
          if (supportsAtomicLaunch) {
            if (launchState.atomicCommittedRun !== null) {
              return { outcome: 'written', run: launchState.atomicCommittedRun };
            }
            if (launchState.firstQueueItemId === null) {
              launchState.stagedPendingRun = next;
              return { outcome: 'written', run: next };
            }
            return deps.connectedRuns.compareAndSetConnectedRun(next, expectedRevision);
          }
          if (supportsParentRollback) {
            const effectiveExpected =
              launchState.unstartedParentRevision === null && launchState.firstQueueItemId === null
                ? 0
                : expectedRevision;
            const written = await deps.connectedRuns.compareAndSetConnectedRun(
              next,
              effectiveExpected
            );
            if (written.outcome === 'written' && launchState.firstQueueItemId === null) {
              launchState.unstartedParentRevision = written.run.revision;
            }
            return written;
          }
          // Bare test mock writer lacking atomic commit and rollback: defer initial write until
          // first phase enqueue succeeds so FR-012 ("refused launch leaves no state") holds.
          if (launchState.firstQueueItemId === null) {
            launchState.stagedPendingRun = next;
            return { outcome: 'written', run: next };
          }
          return deps.connectedRuns.compareAndSetConnectedRun(next, 0);
        }
      },
      dispatchPhase: async (phaseInput) => {
        if (
          supportsAtomicLaunch &&
          launchState.firstQueueItemId === null &&
          launchState.stagedPendingRun !== null
        ) {
          const pendingRun = launchState.stagedPendingRun;
          const allocatedId = randomUUID();
          const finalRun = bindQueueItemOnStagedRun(
            pendingRun,
            phaseInput.frame.invocationId,
            phaseInput.node.nodeId,
            phaseInput.attemptId,
            allocatedId
          );
          const ledgerRunId = linkedLedgerRunId ?? input.connectedRunId;
          const atomicDeps: NodeRunStartDeps = {
            ...deps,
            guardedRun: {
              scheduleOrEnqueue: async (req) => {
                const res = await atomicAdmit({
                  req,
                  queueItemId: allocatedId,
                  connectedRun: finalRun,
                  rebindConnectedRun: (resolvedQueueItemId: string) =>
                    resolvedQueueItemId === allocatedId
                      ? finalRun
                      : bindQueueItemOnStagedRun(
                          pendingRun,
                          phaseInput.frame.invocationId,
                          phaseInput.node.nodeId,
                          phaseInput.attemptId,
                          resolvedQueueItemId
                        ),
                  mutateControlLedger: async (rawLedger: unknown, resolvedQueueItemId?: string) =>
                    stampQueueItemOnRawLedger(
                      rawLedger,
                      ledgerRunId,
                      phaseInput.attemptId,
                      resolvedQueueItemId ?? allocatedId
                    )
                });
                if (res.outcome === 'enqueued' && res.queueItemId !== undefined) {
                  launchState.atomicCommittedRun =
                    res.queueItemId === allocatedId
                      ? finalRun
                      : bindQueueItemOnStagedRun(
                          pendingRun,
                          phaseInput.frame.invocationId,
                          phaseInput.node.nodeId,
                          phaseInput.attemptId,
                          res.queueItemId
                        );
                }
                return res;
              }
            }
          };
          const started = await startPhaseAttempt(atomicDeps, phaseInput, input.workspaceRoot);
          if (started.outcome === 'enqueued') {
            launchState.firstQueueItemId = started.queueItemId;
            launchState.lastFailure = null;
          } else {
            launchState.lastFailure = refusalOf(started);
          }
          return phaseDispatchResultOf(started);
        }

        const started = await startPhaseAttempt(deps, phaseInput, input.workspaceRoot);
        if (started.outcome === 'enqueued') {
          launchState.firstQueueItemId = started.queueItemId;
          launchState.unstartedParentRevision = null;
          launchState.lastFailure = null;
        } else {
          launchState.lastFailure = refusalOf(started);
        }
        return phaseDispatchResultOf(started);
      },
      workspaceRoot: input.workspaceRoot,
      ...(deps.cancelOrphanedQueueItem !== undefined
        ? { cancelOrphanedQueueItem: deps.cancelOrphanedQueueItem }
        : {})
    });

    const stepResult = await dispatchComposableNode(coordinatorDeps, {
      run: linkedRun,
      invocationId: snapshot.rootInvocationId,
      nodeId: entryNodeId,
      startedAt: input.startedAt
    });

    if (launchState.lastFailure !== null) {
      return launchState.lastFailure;
    }
    if (stepResult.outcome === 'rejected-stale') {
      return {
        outcome: 'rejected-queue',
        reason: 'queue-refused',
        detail:
          stepResult.reason === 'stale-fence'
            ? 'stale-execution-fence'
            : 'connected-run-stale'
      };
    }
    if (stepResult.outcome === 'workflow-completed') {
      const persisted =
        launchState.atomicCommittedRun !== null
          ? { outcome: 'written' as const, run: launchState.atomicCommittedRun }
          : launchState.unstartedParentRevision !== null
            ? { outcome: 'written' as const, run: stepResult.run }
            : await deps.connectedRuns.compareAndSetConnectedRun(stepResult.run, 0);
      if (persisted.outcome === 'stale') {
        return { outcome: 'rejected-definition', reason: 'workflow-invalid' };
      }
      launchState.unstartedParentRevision = null;
      startedSuccessfully = true;
      return {
        outcome: 'started',
        run: persisted.run,
        queueItemId: `completed:${input.connectedRunId}`
      };
    }
    if (stepResult.outcome === 'workflow-paused') {
      const persisted =
        launchState.unstartedParentRevision !== null
          ? { outcome: 'written' as const, run: stepResult.run }
          : await deps.connectedRuns.compareAndSetConnectedRun(stepResult.run, 0);
      if (persisted.outcome === 'stale') {
        return { outcome: 'rejected-definition', reason: 'workflow-invalid' };
      }
      launchState.unstartedParentRevision = null;
      startedSuccessfully = true;
      return {
        outcome: 'started',
        run: persisted.run,
        queueItemId: `paused:${input.connectedRunId}`
      };
    }
    if (stepResult.outcome === 'workflow-failed') {
      return {
        outcome: 'rejected-queue',
        reason: 'queue-refused',
        detail: stepResult.failureCode
      };
    }
    if (stepResult.outcome !== 'phase-dispatched' || launchState.firstQueueItemId === null) {
      return { outcome: 'rejected-definition', reason: 'workflow-invalid' };
    }

    startedSuccessfully = true;
    return {
      outcome: 'started',
      run: stepResult.run,
      queueItemId: launchState.firstQueueItemId
    };
  } finally {
    if (!startedSuccessfully) {
      if (
        launchState.unstartedParentRevision !== null &&
        deps.connectedRuns.deleteUnstartedConnectedRun !== undefined
      ) {
        await deps.connectedRuns
          .deleteUnstartedConnectedRun(input.connectedRunId, launchState.unstartedParentRevision)
          .catch((err: unknown) => {
            deps.logger.warn(
              `workflow-launcher: failed to delete unstarted connected run ${deps.logger.sanitize(input.connectedRunId)}: ${deps.logger.sanitize(errorMessage(err))}`
            );
          });
      }
      if (linkedComposition !== null && linkedLedgerRunId !== null) {
        await linkedComposition.controlAdmission
          .releaseUnstartedRootLink({
            ledgerRunId: linkedLedgerRunId,
            connectedRunId: input.connectedRunId
          })
          .catch((err: unknown) => {
            deps.logger.warn(
              `workflow-launcher: failed to release unstarted root link for ${deps.logger.sanitize(input.connectedRunId)}: ${deps.logger.sanitize(errorMessage(err))}`
            );
          });
      }
      if (input.releaseRootLease !== undefined) {
        await input.releaseRootLease(boundQueueId, input.connectedRunId);
      }
    }
  }
}

async function freezeConnectedRunPipelines(
  workspaceRoot: string | null,
  run: ConnectedWorkflowRun,
  defaultRunnerKind: BackendRunnerKind | undefined
): Promise<ConnectedWorkflowRun> {
  if (workspaceRoot === null || workspaceRoot.trim().length === 0) {
    return run;
  }
  const frozenPipelines: Record<string, WorkflowRunPipeline> = {};
  const opts = defaultRunnerKind !== undefined ? { defaultRunner: defaultRunnerKind } : undefined;
  for (const [key, pipeline] of Object.entries(run.pipelines)) {
    frozenPipelines[key] =
      pipeline.frozenSkills !== undefined && pipeline.frozenSkillsDigest !== undefined
        ? pipeline
        : await freezePipelineSkills(workspaceRoot, pipeline, opts);
  }
  return Object.freeze({
    ...run,
    pipelines: Object.freeze(frozenPipelines)
  });
}
