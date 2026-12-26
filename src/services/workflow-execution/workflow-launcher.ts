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
  recordNodeAttempt,
  upsertInvocationFrame
} from '../../state/connected-workflow-run';
import { runRequestProbes } from '../run-request/run-request-probes';
import { validateRunRequest } from '../run-request/run-request-validator';
import { createComposableWorkflowRunSnapshot } from './connected-run-factory';
import { dispatchComposableNode } from './connected-run-coordinator';
import type {
  ControlCollaboratorKind,
  PublicEntryPointId,
  WorkflowRefusalOutcome
} from './entry-point-wiring-census';
import type { NodeRunStartDeps, NodeRunStartResult } from './node-run-starter';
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

import type { ConnectedRunWriter } from './connected-run-writer';

export type { ConnectedRunWriter };

/** The compare-and-set write path (FR-046). Structurally the workspace store. */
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
  if (started.reason === 'pipeline-invalid' || started.reason === 'catalog-empty') {
    return { outcome: 'rejected-definition', reason: 'workflow-invalid' };
  }
  return { outcome: 'rejected-definition', reason: started.reason };
}

/**
 * Open a connected run and start its first node (FR-011, FR-012, FR-014, FR-015).
 * Feature 348 (`FR-R10-08` `S05`): legacy Pipeline-node Workflows are retired and
 * refused cleanly with `workflow-invalid`.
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
  // Feature 348 (`FR-R10-08` `S05`) — legacy Pipeline-node Workflows are retired.
  // Replace node `pipelineId` with `phaseId` or `workflowId`, and binding `outputKey` with `portId`.
  deps.logger.warn(
    `workflow-launcher: refused legacy Pipeline-node launch for workflow ${deps.logger.sanitize(input.workflow.workflowId)} node ${deps.logger.sanitize(input.startNodeId)} (legacy Pipeline execution retired in S05)`
  );
  return { outcome: 'rejected-definition', reason: 'workflow-invalid' };
}

/**
 * Legacy Pipeline-node continuation entry point — retired in Feature 348 (`FR-R10-08` `S05`).
 * Preserves revision-staleness ordering and refuses frame-less legacy continuations cleanly.
 */
export async function continueWorkflow(
  deps: WorkflowLauncherDeps,
  input: ContinueWorkflowInput
): Promise<ContinueWorkflowResult> {
  const run = input.run;
  if (run.revision !== input.expectedRevision) {
    return { outcome: 'rejected-stale', current: run };
  }
  deps.logger.warn(
    `workflow-launcher: refused legacy Pipeline-node continuation for ${deps.logger.sanitize(run.connectedRunId)} (legacy Pipeline execution retired in S05)`
  );
  return { outcome: 'rejected-state', reason: 'node-not-eligible', run };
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
