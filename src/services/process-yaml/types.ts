// Feature 084 T002 — the closed exchange format's types and constants.
//
// Two type families live here:
//
//   1. The wire form of a document (`PhaseYamlDocument` and friends). It is
//      CLOSED BY CONSTRUCTION: the parser builds it by naming each key, so a
//      key the format does not name never reaches the type. There is no index
//      signature and no `unknown` passthrough anywhere below (data-model
//      "Closed by construction", FR-001).
//   2. The preflight result (`ImportPlan`, `ImportPlanRow`, `DocumentRefusal`).
//      `src/contracts/sidebar-ipc/process-yaml.ts` re-exports these as the wire
//      contract, so the plan has exactly one definition rather than a host copy
//      and a webview copy that can drift.
//
// See specs/084-phase-yaml-exchange/data-model.md and
// specs/084-phase-yaml-exchange/contracts/phase-yaml-grammar.ebnf.

import type { PhaseCapability } from '../../contracts/phase-capabilities';
import type {
  BlockedDependency,
  BlockedReason,
  DocumentRefusal,
  DocumentRefusalCode,
  ImportDefect,
  ImportPlan,
  ImportPlanCounts,
  ImportPlanOutcome,
  ImportPlanRow,
  ModelCatalogImportRow,
  ModelCatalogSkipRow,
  ProcessYamlCatalogRevision,
  ProcessYamlPresenceStatus,
  ProcessYamlResourceKind
} from '../../contracts/process-yaml-types';
import type {
  PhaseDefinitionEffort,
  PhaseEvidencePolicy,
  PhaseHostVerification,
  NativeReviewKind,
  PhaseSideEffects,
  RetryCapOutcome
} from '../../contracts/process-definitions';
import type { ResultContract } from '../../contracts/decision-results';
import type { PipelineExecutionDefaults } from '../../contracts/pipeline-definitions';
import type {
  CandidateBlockControl,
  WorkflowDecisionResults
} from '../../contracts/workflow-controls';
import type {
  WorkflowBinding,
  WorkflowConnection,
  WorkflowInputPort,
  WorkflowNode,
  WorkflowOutputPort
} from '../../contracts/workflow-definitions';
import type { BackendRunnerKind } from '../../contracts/backend-kinds';

export type {
  BlockedDependency,
  BlockedReason,
  DocumentRefusal,
  DocumentRefusalCode,
  ImportDefect,
  ImportPlan,
  ImportPlanCounts,
  ImportPlanOutcome,
  ImportPlanRow,
  ModelCatalogImportRow,
  ModelCatalogSkipRow,
  ProcessYamlCatalogRevision,
  ProcessYamlPresenceStatus,
  ProcessYamlResourceKind
};

export const PROCESS_YAML_RESOURCE_KINDS = ['phase', 'workflow', 'modelCatalog'] as const;

type KindListEquality<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;

export type ProcessYamlResourceKindListIsComplete = KindListEquality<
  (typeof PROCESS_YAML_RESOURCE_KINDS)[number],
  ProcessYamlResourceKind
> extends true
  ? true
  : never;

export const PROCESS_YAML_RESOURCE_KIND_LIST_COMPLETE: ProcessYamlResourceKindListIsComplete = true;

/** The only `apiVersion` this format admits (FR-002). */
export const PHASE_YAML_API_VERSION = 'schegent/v1';

/** The only `kind` the Phase exchange format admits (FR-002). */
export const PHASE_YAML_KIND = 'Phase';

/** Decoded-text bound, checked BEFORE the scanner is entered (FR-011). */
export const PHASE_YAML_MAX_BYTES = 1048576;

/** One indent level. The format admits no other step (grammar "Layout"). */
export const PHASE_YAML_INDENT = '  ';

// ---------------------------------------------------------------------------
// Document
// ---------------------------------------------------------------------------

export interface PhaseYamlMetadata {
  readonly phaseId: string;
  readonly name: string;
  readonly version: number;
  readonly description?: string;
}

interface PhaseYamlSpecBase {
  // The document carries text, but these fields are only ever populated from
  // the catalog's own enums — by the mapper on the way out and by the
  // validator on the way in. Typing them as `string` here would push a cast
  // into both directions of the mapper for no gain (FR-008).
  readonly runner?: BackendRunnerKind;
  /**
   * Feature 098 — the containment class the Phase's author declared. Optional in
   * the format and absent when undeclared, because the FR-005 default belongs to
   * the run-time freeze; writing a resolved value here would make an omission
   * indistinguishable from a declaration on the way back out.
   */
  readonly sideEffects?: PhaseSideEffects;
  /** Feature 098 — the evidence policy the author declared. Same optionality rule. */
  readonly evidencePolicy?: PhaseEvidencePolicy;
  /** FR-R3-058 — the second evidence axis; see `PhaseHostVerification`. */
  readonly hostVerification?: PhaseHostVerification;
  /**
   * FR-R3-086 — the declared capability set, carried through the exchange
   * format. Without it a narrowed phase round-tripped through YAML comes back
   * UNBOUNDED, which is a silent widening of a bound the operator approved.
   */
  readonly capabilities?: readonly PhaseCapability[];
  readonly model?: string;
  readonly effort?: PhaseDefinitionEffort;
  readonly timeoutSeconds?: number;
  /** FR-R3-112 — the per-phase spend bound, in USD. */
  readonly spendBoundUsd?: number;
  /** FR-R3-112 — the same bound in tokens, for backends that report no cost. */
  readonly spendBoundTokens?: number;
  readonly loopable?: boolean;
  readonly isRequired?: boolean;
  readonly forceContinueOnRetryCap?: boolean;
  /**
   * FR-R3-157 — the three-valued cap outcome that supersedes the boolean above.
   * Both may appear on one phase: this format carries what the author wrote,
   * and precedence between them is decided in exactly one place
   * (`contracts/retry-cap-outcome.ts`), never here.
   */
  readonly onRetryCap?: RetryCapOutcome;
  /** Inert text. This feature never parses, evaluates, or rewrites it (FR-012). */
  readonly retryCondition?: string;
  /** FR-R5-F24 (D2) — typed decision result contract for this Phase. */
  readonly resultContract?: ResultContract;
  readonly nativeReview?: NativeReviewKind;
}

export interface InstructionPhaseYamlSpec extends PhaseYamlSpecBase {
  readonly instruction: string;
  readonly skill?: never;
}

export interface SkillPhaseYamlSpec extends PhaseYamlSpecBase {
  readonly instruction?: never;
  /** A plain reference. Never resolved, inlined, or checked (FR-007). */
  readonly skill: string;
}

export type PhaseYamlSpec = InstructionPhaseYamlSpec | SkillPhaseYamlSpec;

export interface PhaseYamlDocument {
  readonly apiVersion: typeof PHASE_YAML_API_VERSION;
  readonly kind: typeof PHASE_YAML_KIND;
  readonly metadata: PhaseYamlMetadata;
  readonly spec: PhaseYamlSpec;
}

/**
 * Feature 085 T025 — a Phase document without its root declarations.
 *
 * Derived from `PhaseYamlDocument` rather than declared beside it, because
 * FR-008 says an included Phase carries the *same* `metadata` and `spec`
 * mappings the single-Phase document defines. A second declaration of those two
 * would be a thing that drifts, and the drift would only show up as a package
 * whose Phases no longer round-trip through the single-Phase reader.
 */
export type PhaseYamlDocumentBody = Omit<PhaseYamlDocument, 'apiVersion' | 'kind'>;

// ---------------------------------------------------------------------------
// Workflow package document — feature 263 (FR-R5-F04)
// ---------------------------------------------------------------------------

/** The only `kind` the Workflow package format admits (FR-R5-F04). */
export const WORKFLOW_YAML_KIND = 'Workflow';

/**
 * The root or included Workflow's identity.
 *
 * `id` rather than `workflowId`: the document already declares what it is
 * under `kind`. That rename is the ONLY one the mapping performs.
 *
 * `version` is required in both directions and is never defaulted on read
 * (FR-003a) — a document that omits it is malformed, not one that meant 1.
 */
export interface WorkflowYamlMetadata {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly version: number;
}

/**
 * The Workflow's authored body, field for field from `WorkflowDefinition`
 * (FR-R5-F01, FR-R5-F04).
 *
 * List-typed fields that may be empty (`inputs`, `outputs`, `connections`,
 * `bindings`, `recommendedNext`) are omitted from the emitted bytes when empty,
 * and absent keys read back as `undefined` (or `[]` for `connections`).
 * `nodes` and `startNodeIds` are required and non-empty in both directions.
 */
export interface WorkflowYamlSpec {
  readonly inputs?: readonly WorkflowInputPort[];
  readonly outputs?: readonly WorkflowOutputPort[];
  readonly nodes: readonly WorkflowNode[];
  readonly connections: readonly WorkflowConnection[];
  readonly bindings?: readonly WorkflowBinding[];
  readonly startNodeIds: readonly string[];
  readonly executionDefaults?: PipelineExecutionDefaults;
  readonly recommendedNext?: readonly string[];
  readonly control?: CandidateBlockControl;
  readonly decisionResults?: WorkflowDecisionResults;
}

/**
 * A Workflow document without its root declarations (`apiVersion`, `kind`,
 * `included`), carried inside `included.workflows`.
 */
export type WorkflowYamlDocumentBody = Omit<
  WorkflowYamlDocument,
  'apiVersion' | 'kind' | 'included'
>;

/**
 * The optional flat dependency payload on a `kind: Workflow` package
 * (FR-R5-F04).
 *
 * Carries transitive child Workflows (`workflows`, in first-encountered
 * pre-order depth-first order) and referenced Phases (`phases`, in
 * first-encountered order across the root Workflow and `included.workflows`).
 * Neither key is ever emitted as an empty list.
 */
export interface WorkflowYamlIncluded {
  readonly workflows?: readonly WorkflowYamlDocumentBody[];
  readonly phases?: readonly PhaseYamlDocumentBody[];
}

/**
 * A Workflow package document.
 *
 * `included` is present only when the operator asked for `include-closure` AND
 * every referenced dependency resolved — a partial `included` is never written.
 * It is absent, not empty, for a `references-only` export.
 */
export interface WorkflowYamlDocument {
  readonly apiVersion: typeof PHASE_YAML_API_VERSION;
  readonly kind: typeof WORKFLOW_YAML_KIND;
  readonly metadata: WorkflowYamlMetadata;
  readonly spec: WorkflowYamlSpec;
  readonly included?: WorkflowYamlIncluded;
}

// ---------------------------------------------------------------------------
// Model Catalog document — feature 096
// ---------------------------------------------------------------------------

export const MODEL_CATALOG_YAML_KIND = 'ModelCatalog';

// FR-R3-128 (T1485) — `MODEL_ID_MAX_LEN` moved to `src/contracts/pipeline-definitions.ts`,
// beside `PIPELINE_ID_MAX_LEN`. It was imported from here by
// `src/contracts/sidebar-ipc/process-yaml.ts`, which `dependency-direction.test.ts`
// carried as a dated exception; a bound is contract-shaped. Re-exported below so
// this module's own consumers are unchanged, and re-exported rather than copied.
export { MODEL_ID_MAX_LEN } from '../../contracts/pipeline-definitions';

/**
 * One backend's group in a Model Catalog document (data-model.md §2).
 *
 * `models` is omitted, never `[]`, when the backend has no custom models —
 * the same absent-not-empty convention every other list in this file follows
 * (research R3). `backend` is carried opaquely at this layer: an unrecognized
 * value is not a parse-time defect, it is a per-row import-planner decision
 * (`ModelCatalogSkipRow` with `reason: 'unrecognized-backend'`).
 */
export interface ModelCatalogYamlGroup {
  readonly backend: string;
  readonly models?: readonly string[];
}

/**
 * A Model Catalog document. Unlike Phase/Pipeline/Workflow, there is no
 * `metadata` and no `included` — Model Catalog has one writable layer and no
 * cross-catalog references (FR-015), so neither concept applies.
 */
export interface ModelCatalogYamlDocument {
  readonly apiVersion: typeof PHASE_YAML_API_VERSION;
  readonly kind: typeof MODEL_CATALOG_YAML_KIND;
  readonly groups: readonly ModelCatalogYamlGroup[];
}

// ---------------------------------------------------------------------------
// Parse tree — the only shapes the closed subset can produce
// ---------------------------------------------------------------------------

/**
 * A scalar as it appeared in the source. `quoted` is true for the forms whose
 * source shape fixes them as text (double-quoted, block literal), so the
 * validator must not read them as a number or a boolean. This is what "no
 * implicit typing" means in practice (grammar "Scalars").
 */
export interface YamlScalarNode {
  readonly kind: 'scalar';
  readonly value: string;
  readonly quoted: boolean;
  readonly line: number;
}

export interface YamlMappingEntry {
  readonly key: string;
  readonly value: YamlNode;
  readonly line: number;
}

export interface YamlMappingNode {
  readonly kind: 'mapping';
  readonly entries: readonly YamlMappingEntry[];
  readonly line: number;
}

/**
 * Feature 085 T003 — the one production the closed subset gained.
 *
 * `items` is never empty: an empty list is not representable, because `key:`
 * with nothing under it reads back as an empty MAPPING. The serializer omits
 * the key instead, and a list-typed field reads an absent key as `[]`
 * (research R3). A sequence node therefore exists only where at least one entry
 * was read.
 *
 * Items are homogeneous in nothing. The grammar admits a list of scalars and a
 * list of mappings and does not require a list to be one or the other; deciding
 * which a given field wants is the validator's job, not the reader's.
 */
export interface YamlSequenceNode {
  readonly kind: 'sequence';
  readonly items: readonly YamlNode[];
  readonly line: number;
}

export type YamlNode = YamlScalarNode | YamlMappingNode | YamlSequenceNode;

/** Errors are values throughout this module. Nothing here throws. */
export type ParseDocumentResult =
  | { readonly ok: true; readonly node: YamlMappingNode }
  | { readonly ok: false; readonly refusal: DocumentRefusal };
