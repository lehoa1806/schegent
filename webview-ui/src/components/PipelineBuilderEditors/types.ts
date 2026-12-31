import type {
  CandidateBlockControl,
  PhaseBinding,
  PhaseCatalogSourceRecord,
  PhaseDefinition,
  PhaseSourceStatus,
  PipelineCatalogSourceRecord,
  PipelineDefinition,
  PipelineExecutionDefaults,
  PipelineInputPort,
  PipelineInputPortType,
  PipelineOutputPort,
  PipelineOutputPortType,
  PipelineSourceStatus,
  RetryCapOutcome,
  WorkflowBinding,
  WorkflowCatalogFieldErrorProjection,
  WorkflowCatalogPortProjection,
  WorkflowConnection,
  WorkflowDecisionResults,
  WorkflowInputPort,
  WorkflowNode,
  WorkflowOutputPort,
  WorkflowSourceStatus
} from '../../lib/snapshot-types';

/**
 * Feature 082 — a field-level edit to one input or output port. Spelled out as
 * an explicit optional-field shape rather than
 * `Partial<PipelineInputPort & PipelineOutputPort>`: the two port-type unions
 * are disjoint, so that intersection reduces to `never`.
 */
export interface PipelinePortPatch {
  readonly portId?: string;
  readonly label?: string;
  readonly type?: PipelineInputPortType | PipelineOutputPortType;
  readonly required?: boolean;
  readonly description?: string;
}

/**
 * Feature 082 — an editable Pipeline row. Mirrors `MutablePhase`: the authored
 * contract fields plus the projection metadata the Library needs to render a
 * source status and field-adjacent validation errors.
 *
 * Feature 099 (T494a, FR-043) — no `scope`. It carried which of the three
 * layers a row came from, and there is one layer; a badge that can only ever
 * read one value is not a badge.
 *
 * The ordered Phase reference list keeps the legacy authored key (`phases`),
 * which is also the key form persisted back to the store.
 */
export type MutablePipeline = Omit<PipelineDefinition, 'phases'> & {
  phases: string[];
  version: number;
  inputs: PipelineInputPort[];
  outputs: PipelineOutputPort[];
  bindings: PhaseBinding[];
  executionDefaults?: PipelineExecutionDefaults;
  recommendedNext: string[];
  /** Stable list key; mirrors the projection record key for persisted rows. */
  sourceKey: string;
  sourceStatus: PipelineSourceStatus;
  sourceErrors: PipelineCatalogSourceRecord['errors'];
  /** False for a draft that has never been accepted by the host. */
  persisted: boolean;
};

export type MutablePhase = {
  id: string;
  name: string;
  description?: string;
  version: number;
  instruction?: string;
  skill?: string;
  model?: string;
  effort?: PhaseDefinition['effort'];
  timeoutSeconds?: number;
  loopable?: boolean;
  retryCondition?: string;
  isRequired?: boolean;
  // FR-R3-157 (T047) — the two cap fields are named here, unlike most authored
  // fields, which the index signature below carries as `unknown`. `unknown` is
  // enough for a row that only round-trips through the save path; it is not
  // enough for these two, because the editor has to *read* them and hand them to
  // `resolveRetryCapOutcome`. Declaring them is what keeps that call a single
  // shared reader rather than a local narrowing cast at the control — a cast
  // would compile against a field this type had renamed out from under it.
  onRetryCap?: RetryCapOutcome;
  /** Deprecated by `onRetryCap`; a row carrying it is still read, never written. */
  forceContinueOnRetryCap?: boolean;
  runner?: PhaseDefinition['runner'];
  sourceKey: string;
  sourceStatus: PhaseSourceStatus;
  sourceErrors: PhaseCatalogSourceRecord['errors'];
  modelAvailable?: boolean;
  persisted: boolean;
  [key: string]: unknown;
};

/**
 * The Builder's four top-level tabs. Feature 101 (T004) moved the tab strip
 * into `Builder/BuilderTabs.svelte`; the union lives here rather than in either
 * component because both the shell that owns `activeTab` and the strip that
 * renders it need to name the same closed set.
 */
export type BuilderTab = 'phases' | 'workflows' | 'models';

export interface WorkflowBreadcrumbEntry {
  readonly sourceKey: string;
  readonly workflowId: string;
  readonly name: string;
  readonly fromNodeId?: string;
}

export type PhaseEditState = {
  rawJsonMode: boolean;
};

/**
 * Feature 083 — an editable Workflow row. Same shape of thing as
 * `MutablePipeline`: the authored contract fields plus the projection metadata
 * the Library renders.
 *
 * Two deliberate differences from the Pipeline row. The identity key is
 * `workflowId` and only `workflowId` — the Workflow catalog is new in this
 * feature, so unlike `MutablePipeline` there is no legacy `id` spelling to
 * carry. And the nested arrays are mutable copies rather than the readonly
 * projection arrays, because the Builder edits node and connection rows in
 * place and the authored position of each is part of the definition (FR-049).
 */
export type MutableWorkflow = {
  workflowId: string;
  name: string;
  description?: string;
  version: number;
  inputs?: WorkflowInputPort[];
  outputs?: WorkflowOutputPort[];
  nodes: WorkflowNode[];
  connections: WorkflowConnection[];
  bindings?: WorkflowBinding[];
  startNodeIds: string[];
  executionDefaults?: PipelineExecutionDefaults;
  recommendedNext?: string[];
  control?: CandidateBlockControl;
  decisionResults?: WorkflowDecisionResults;
  /** Stable list key; mirrors the projection record key for persisted rows. */
  sourceKey: string;
  sourceStatus: WorkflowSourceStatus;
  sourceErrors: readonly WorkflowCatalogFieldErrorProjection[];
  /** False for a draft that has never been accepted by the host. */
  persisted: boolean;
  /**
   * Feature 083 (US5, FR-048) — the host's derived ports, carried for display
   * only and stripped by `toSaveWorkflowRow` along with the other
   * projection-only fields above.
   *
   * Empty on any row no host has projected — a new draft, and a duplicate,
   * which clears them for the same reason it clears `sourceErrors`. Deriving
   * them webview-side would put a second answer next to the authoritative one
   * and let the two disagree the moment the local rules drifted.
   */
  derivedInputs: readonly WorkflowCatalogPortProjection[];
  derivedOutputs: readonly WorkflowCatalogPortProjection[];
};
