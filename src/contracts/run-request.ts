// Feature 087 — the Run Request and the frozen plan it becomes.
//
// The type split IS the feature (spec FR-007, FR-009, research §1). A
// `RunRequest` is what the operator is composing: transient, identity-free,
// never persisted, never enqueued. A `FrozenRunPlan` is what validation
// produces: the expanded definition plus resolved inputs and output targets,
// immutable from the moment it exists.
//
// Nothing but `validateRunRequest()` constructs a `FrozenRunPlan`, and the
// enqueue path accepts nothing else, so "validation is the only thing that
// creates durable state for a Run" holds structurally rather than by
// convention. Validation returns the more precise type instead of a boolean —
// there is no `isValid` flag a later mutation can leave stale.
//
// FR-R3-001 named that second tier `ExecutionEnvelope` and made it the thing the
// execution path reads, rather than a record the factory harvested one field
// from. `FR-R9-03` brands `FrozenRunPlan = ExecutionEnvelope & FrozenRunPlanBrand`
// with an unexported `unique symbol` so admission requires `validateRunRequest()`.

import type { AcpPromptBlock } from './acp-runtime';
import type { CatalogVersionRef } from './catalog-version';
import type { PipelineInputPortType, PipelineOutputPortType } from './pipeline-definitions';
import type { PhaseDefinition } from './process-definitions';
import type {
  CandidateBlockBudget,
  ResolvedCandidateBlockControl,
  ResolvedWorkflowNodeControl
} from './workflow-controls';
import type { WorkflowDefinition } from './workflow-definitions';
import type { WorkflowRunPipeline } from '../state/workflow-run';

// -- Tier 1: transient ------------------------------------------------------

/**
 * A named output of a completed Run, addressed as structured data compared
 * field-wise (FR-028a).
 *
 * There is deliberately no string form. The project's Workflow conditions
 * settled the same question the same way: a string, however simple, needs a
 * grammar, and a grammar needs an evaluator over operator-authored content.
 */
export interface PriorOutputReference {
  readonly sourceRunId: string;
  readonly outputName: string;
}

/**
 * Supplemental inputs are NOT part of the Pipeline's contract (FR-003). They
 * are the operator's extra material for this session, and they are presented in
 * their own section precisely so the contract section stays a faithful
 * projection of the Pipeline's declared ports.
 */
export type SupplementalInput =
  | { readonly kind: 'local-file'; readonly path: string }
  | { readonly kind: 'local-folder'; readonly path: string }
  | { readonly kind: 'url'; readonly url: string }
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'instruction'; readonly text: string }
  | { readonly kind: 'prior-output'; readonly reference: PriorOutputReference };

export const SUPPLEMENTAL_INPUT_KINDS = [
  'local-file',
  'local-folder',
  'url',
  'text',
  'instruction',
  'prior-output'
] as const;

export type SupplementalInputKind = (typeof SUPPLEMENTAL_INPUT_KINDS)[number];

/** A value the operator supplied for one contract input port. */
export interface RunInputValue {
  readonly portId: string;
  readonly type: PipelineInputPortType;
  readonly value: string;
}

/** A target the operator named for one declared output port. */
export interface RunOutputTargetRequest {
  readonly portId: string;
  /** Workspace-relative. An absolute path never crosses the IPC boundary. */
  readonly target: string;
  readonly overwriteConfirmed?: boolean;
  readonly externalSideEffectConfirmed?: boolean;
}

/**
 * The value being composed. Has no identity and is never written anywhere
 * (FR-007). It names its Pipeline by identifier only — no catalog layer, no
 * embedded copy of the definition (FR-008), so the definition that runs is
 * always the one the effective catalog resolves.
 */
export interface RunRequest {
  readonly pipelineId: string;
  readonly workflowId?: string;
  readonly entryNodeId?: string;
  readonly inputs: readonly RunInputValue[];
  readonly supplemental: readonly SupplementalInput[];
  readonly outputs: readonly RunOutputTargetRequest[];
  readonly instructions?: string;
}

/**
 * FR-R5-F02 — Workflow-addressed request shape when `pipelineId` is omitted by the caller.
 */
export interface WorkflowRunRequest {
  readonly workflowId: string;
  readonly entryNodeId?: string;
  readonly pipelineId?: string;
  readonly inputs: readonly RunInputValue[];
  readonly supplemental: readonly SupplementalInput[];
  readonly outputs: readonly RunOutputTargetRequest[];
  readonly instructions?: string;
}

// -- Validation outcome -----------------------------------------------------

export const RUN_REQUEST_ERROR_CODES = [
  'missing-required-input',
  'unknown-input-port',
  'phase-fed-input-port',
  'type-mismatch',
  'instructions-too-long',
  'path-escapes-workspace',
  'symlink-limit-exceeded',
  'file-not-found',
  'file-unreadable',
  'folder-file-count-exceeded',
  'folder-bytes-exceeded',
  'folder-extension-not-allowed',
  'url-malformed',
  'url-scheme-not-allowed',
  'output-target-missing',
  'output-target-duplicate',
  'output-overwrite-unconfirmed',
  'output-side-effect-unconfirmed',
  'unknown-output-port',
  'prior-run-not-found',
  'prior-output-not-found',
  'no-workspace-root',
  // FR-R3-057 (M-03 / R-11) — resource budgets. Before these, only `portId`,
  // `pipelineId` and `instructions` were bounded at all; everything carrying
  // volume amplified freely into memory, state, stdin, tokens and cost.
  'input-value-too-large',
  'supplemental-value-too-large',
  'output-target-too-long',
  'inputs-count-exceeded',
  'supplemental-count-exceeded',
  'outputs-count-exceeded',
  'request-bytes-exceeded',
  // FR-R5-F02 — composable Workflow launch and runtime validation codes.
  'invalid-entry-node',
  'workflow-closure-invalid',
  'collection-selection-violation',
  'missing-required-output',
  'no-eligible-transition',
  'unhandled-node-failure',
  // FR-R5-F25 — workflow control validation and runtime refusal codes.
  'unsupported-control-version',
  'unsupported-control-execution'
] as const;

export type RunRequestErrorCode = (typeof RUN_REQUEST_ERROR_CODES)[number];

/**
 * A single failing field. `field` names the offending input, and the message
 * never carries a resolved absolute path (FR-020, SC-005) — an operator who
 * mistyped a path needs to know which field, not where the host looked.
 */
export interface RunRequestFieldError {
  readonly field: string;
  readonly code: RunRequestErrorCode;
  readonly message: string;
  readonly limit?: number;
  readonly actual?: number;
}

// -- Tier 2: frozen ---------------------------------------------------------

export interface FrozenInputBinding {
  readonly portId: string;
  readonly type: PipelineInputPortType;
  readonly value: string;
}

export interface FrozenSupplementalInput {
  readonly kind: SupplementalInputKind;
  /** Workspace-relative path, URL, or literal text, by kind. */
  readonly value: string;
  readonly reference?: PriorOutputReference;
}

export interface FrozenOutputRequest {
  readonly portId: string;
  readonly type: PipelineOutputPortType;
  readonly target: string;
  readonly overwriteConfirmed: boolean;
}

export interface ResolvedPortValue {
  readonly portId: string;
  readonly type: PipelineInputPortType | PipelineOutputPortType;
  readonly value: string;
  readonly items?: readonly string[];
}

export interface FrozenWorkflowClosureMetrics {
  readonly maxDepth: number;
  readonly definitionCount: number;
  readonly expandedNodeCount: number;
  readonly maxControlDepth?: number;
}

/**
 * FR-R5-F02 / FR-R5-F25 — the immutable transitive closure of a composable Workflow run.
 * Contains all reachable Workflow and Phase definitions, their SHA-256 content
 * digests, optional catalog version provenance, frozen control defaults and root budget,
 * and bounded closure metrics (`maxDepth <= 8`, `definitionCount <= 64`,
 * `expandedNodeCount <= 256`, `maxControlDepth <= 2`).
 */
export interface FrozenWorkflowClosure {
  readonly rootWorkflowId: string;
  readonly entryNodeId: string;
  readonly workflowsById: Readonly<Record<string, WorkflowDefinition>>;
  readonly phasesById: Readonly<Record<string, PhaseDefinition>>;
  readonly definitionDigestsById: Readonly<Record<string, string>>;
  readonly catalogVersionsById?: Readonly<Record<string, CatalogVersionRef>>;
  readonly closureMetrics: FrozenWorkflowClosureMetrics;
  readonly rootBudget?: CandidateBlockBudget;
  readonly controlDefaultsByWorkflowId?: Readonly<Record<string, ResolvedCandidateBlockControl>>;
  readonly nodeControlDefaultsByNodeKey?: Readonly<Record<string, ResolvedWorkflowNodeControl>>;
}

/**
 * What validation produces, the enqueue path consumes, and the execution path
 * executes — one value for all three (FR-R3-001, T256).
 *
 * Feature 087 froze `pipeline`, `inputs`, `supplemental`, `outputs` and
 * `instructions` together and then only ever read the first of them on the way
 * to the backend. The other four were frozen, persisted, and dropped at the
 * factory seam. The fix is not four more optional scalars on `PromptInputs` —
 * that closes today's gap and reopens it on the next field. It is this: one
 * envelope, constructed at one site, **consumed by reference**. A component
 * that needs part of the request takes the whole envelope; it does not copy
 * fields out of it, so adding a field here does not mean editing every
 * consumer. FR-R3-002's mandatory `queueId` is the next such field, and it
 * belongs here for exactly that reason.
 *
 * `pipeline` reuses `WorkflowRunPipeline` rather than introducing a parallel
 * snapshot type: it is already the expanded contract-plus-`PhaseDef[]` shape
 * that `snapshotPipelineContract()` produces and that a Run executes. A second
 * type for the same thing would be a second source of truth.
 *
 * Immutability is structural — every member is `readonly`, `validateRunRequest()`
 * is the only constructor, and no consumer holds a mutable alias — so an
 * in-flight envelope behaves exactly as the in-flight `pipeline` snapshot
 * already does under a catalog or task-row edit.
 */
export interface FrozenPhaseHandoffPublicationTarget {
  readonly producer: {
    readonly nodePath: string;
    readonly occurrenceId: string;
    readonly attemptId: string;
  };
  readonly contributionRelPath: string;
  readonly reviewReportRelPath?: string;
  readonly fixClaimsRelPath?: string;
  readonly reviewLoopId?: string;
  readonly maxBytes: number;
}

export interface FrozenPhaseHandoffDelivery {
  readonly handoffId: string | null;
  readonly revision: number | null;
  readonly attemptId: string;
  readonly representationDigest: string | null;
  readonly acpPromptBlocks?: readonly AcpPromptBlock[];
  readonly authorizedUpstreamInputPaths?: readonly string[];
  readonly authorizedOutputPaths?: readonly string[];
  readonly sessionReusePermitted?: boolean;
  /** Round 10 M106 — workspace-relative publication paths & producer identity for participating attempts. */
  readonly publication?: FrozenPhaseHandoffPublicationTarget;
}

export interface ExecutionEnvelope {
  readonly pipeline: WorkflowRunPipeline;
  readonly workflowId?: string;
  readonly entryNodeId?: string;
  readonly frozenClosure?: FrozenWorkflowClosure;
  readonly inputs: readonly FrozenInputBinding[];
  readonly supplemental: readonly FrozenSupplementalInput[];
  readonly outputs: readonly FrozenOutputRequest[];
  readonly instructions?: string;
  readonly frozenAt: number;
  /**
   * Feature 102 (T035, FR-021, FR-022) — which published version this plan froze.
   *
   * Resolved host-side at the freeze site and stamped here; `RunRequest` gains
   * nothing, which is FR-024 and a requirement rather than an omission. Optional
   * and additive, so a plan serialized before this feature deserializes unchanged
   * and no `STATE_SCHEMA_VERSION` moves.
   *
   * **Absent means "not recorded"** (FR-027), never an error and never `''`. Two
   * plans reach that state legitimately: one frozen before this feature, and one
   * frozen from a caller-supplied snapshot rather than from the effective catalog
   * — a version invented for either would be a version the system never resolved.
   */
  readonly catalogVersion?: CatalogVersionRef;
  /**
   * FR-R6-F15 (F15-B) — host-frozen phase handoff delivery blocks, attempt identity,
   * and ACP authority paths stamped at validation/dispatch time.
   */
  readonly phaseHandoff?: FrozenPhaseHandoffDelivery;
}

declare const FROZEN_RUN_PLAN_BRAND: unique symbol;

interface FrozenRunPlanBrand {
  readonly [FROZEN_RUN_PLAN_BRAND]: true;
}

/**
 * The validated, immutable enqueue/admission plan produced solely by `validateRunRequest()`
 * (`FR-R9-03`). Carries a purely compile-time `unique symbol` brand (zero runtime properties,
 * byte-identical JSON serialization) so unvalidated `ExecutionEnvelope` object literals cannot be
 * passed directly into composable admission while persisted `ExecutionEnvelope` records still load.
 */
export type FrozenRunPlan = ExecutionEnvelope & FrozenRunPlanBrand;

/**
 * Mints a compile-time branded `FrozenRunPlan`. Restricted exclusively to
 * `src/services/run-request/run-request-validator.ts` (`tests/lint/no-envelope-reconstruction.test.ts`).
 */
export function brandValidatedRunPlan<T extends ExecutionEnvelope>(
  envelope: T
): T & FrozenRunPlanBrand {
  return envelope as T & FrozenRunPlanBrand;
}

export type ValidationOutcome =
  | { readonly ok: true; readonly plan: FrozenRunPlan }
  | { readonly ok: false; readonly errors: readonly RunRequestFieldError[] };
