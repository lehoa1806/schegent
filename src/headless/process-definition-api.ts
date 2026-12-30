// Feature 089 T009 — validate one Phase, Pipeline, or Workflow definition.
// Contract: specs/089-headless-parity-qualification/contracts/headless-api.md §1
//
// A primary adapter and nothing else: it checks its two arguments, dispatches on
// the closed `kind` set, and returns the corresponding validator's own result
// (FR-001, FR-005). It is deliberately the shortest of the six entrypoints,
// because every rule it appears to enforce belongs to a validator that already
// existed and is already the sidebar's.
//
// The three results are NOT flattened into one vocabulary. A Phase result names a
// `phaseId` and carries `PhaseFieldError`s, a Pipeline result names a
// `pipelineId` and carries `PipelineFieldError`s, and a Workflow validation IS a
// `WorkflowFieldError` list with no wrapper at all — three shapes because they
// answer three different questions. Collapsing them would mean inventing a fourth
// vocabulary that no existing caller speaks and that would then have to be kept
// in step with all three (FR-005).
//
// The catalog is the caller's, and this module neither resolves nor augments it.
// The preflight carve-out of 085's FR-046a and 086's FR-035a — where a
// self-contained package may be validated against the effective catalog union
// what the same confirmed write will make effective — belongs to the import
// planner and is not reachable from here.
//
// This module imports no editor host API (FR-007) and performs no I/O.

import {
  validatePhaseDefinition,
  type PhaseDefinitionValidationResult
} from '../config/process-definition-validator';
import { validatePipelineBindings } from '../config/pipeline-binding-validator';
import { unknownPhaseErrors } from '../config/pipeline-catalog';
import {
  validatePipelineDefinition,
  type PipelineDefinitionValidationResult
} from '../config/pipeline-definition-validator';
import { validateWorkflowDefinition } from '../config/workflow-definition-validator';
import { validateWorkflowGraph } from '../config/workflow-graph-validator';
import type { PhaseDefinition } from '../contracts/process-definitions';
import type { PipelineDefinition, PipelineFieldError } from '../contracts/pipeline-definitions';
import type { WorkflowDefinition, WorkflowFieldError } from '../contracts/workflow-definitions';
import { checkDefinitionArgs, type BoundaryRefusal } from './process-api-validators';

/** The effective catalog each kind is validated against, supplied by the caller. */
export interface ProcessDefinitionCatalog {
  /** The effective Phase catalog. A Workflow's phase nodes (or Pipeline's bindings) resolve against this. */
  readonly phases?: readonly PhaseDefinition[];
  /** Phase id to the reason it is invalid. */
  readonly invalidPhases?: ReadonlyMap<string, string>;
  /** The effective Workflow catalog. A Workflow's child workflow nodes resolve against this. */
  readonly workflows?: readonly WorkflowDefinition[];
  /** Workflow id to the reason it is invalid. */
  readonly invalidWorkflows?: ReadonlyMap<string, string>;
  /** The effective Pipeline catalog. A Workflow's nodes resolve against this. */
  readonly pipelines?: readonly PipelineDefinition[];
  /** Pipeline id to the reason it is invalid, as `validateWorkflowGraph` reads it. */
  readonly invalidPipelines?: ReadonlyMap<string, string>;
}

export interface ProcessDefinitionInput {
  readonly kind: 'phase' | 'pipeline' | 'workflow';
  readonly definition: unknown;
  readonly catalog?: ProcessDefinitionCatalog;
}

/**
 * A Pipeline's verdict is its shape result plus its cross-reference errors, kept
 * in the one `errors` list `PipelineDefinitionValidationResult` already declares.
 *
 * The two run in sequence and not in parallel: a binding cannot be resolved
 * against a definition that failed to parse, so a shape failure returns as-is
 * and the cross-reference pass is not entered.
 */
export type ProcessDefinitionVerdict =
  | { readonly kind: 'phase'; readonly result: PhaseDefinitionValidationResult }
  | { readonly kind: 'pipeline'; readonly result: PipelineDefinitionValidationResult }
  | { readonly kind: 'workflow'; readonly errors: readonly WorkflowFieldError[] };

/**
 * The options every non-headless call site passes. They are named here rather
 * than defaulted inside the validators because the two differ: the Pipeline
 * validator falls back to version 1 on its own, the Phase validator does not, so
 * an adapter that passed neither would refuse a version-less Phase the sidebar
 * accepts. Parity is a property of the call, not of the callee (FR-001, FR-003).
 */
const SIDEBAR_OPTIONS = { allowLegacyId: true, defaultVersion: 1 } as const;

function validatePipeline(
  definition: unknown,
  catalog: ProcessDefinitionCatalog
): PipelineDefinitionValidationResult {
  const shape = validatePipelineDefinition(definition, SIDEBAR_OPTIONS);
  if (!shape.ok || shape.definition === null) return shape;
  // Both cross-reference checks, in the order and pairing the Pipeline save gate
  // used — a `phaseIds` entry with no effective definition is as much a defect as
  // a binding that cannot resolve, and applying only the second would report a
  // Pipeline clean here that the operator's write refuses (FR-011, FR-015,
  // FR-016). Feature 100 (T513b) moved the counterpart gate off
  // `cmd-save-pipelines.ts` and onto the publish path, where
  // `src/config/definition-semantics.ts` reports whatever the resolvers found —
  // which is where both of these checks live, so the pairing still holds without
  // this module restating it.
  //
  // Bound to a name that states the invariant `ProcessDefinitionCatalog` declares:
  // the bindings resolve against the caller's already-resolved effective Phase
  // catalog, never a raw layer.
  const effectivePhases = catalog.phases ?? [];
  const knownPhaseIds = new Set(effectivePhases.map((phase) => phase.phaseId));
  const crossReferenceErrors: readonly PipelineFieldError[] = [
    ...unknownPhaseErrors(shape.definition, knownPhaseIds),
    ...validatePipelineBindings(shape.definition, effectivePhases)
  ];
  if (crossReferenceErrors.length === 0) return shape;
  const errors: readonly PipelineFieldError[] = [...shape.errors, ...crossReferenceErrors];
  return { ...shape, ok: false, errors };
}

export function validateProcessDefinition(
  input: ProcessDefinitionInput
): ProcessDefinitionVerdict | BoundaryRefusal {
  const refusal = checkDefinitionArgs(input);
  if (refusal !== null) return refusal;

  const catalog = input.catalog ?? {};
  if (input.kind === 'phase') {
    return { kind: 'phase', result: validatePhaseDefinition(input.definition, SIDEBAR_OPTIONS) };
  }
  if (input.kind === 'pipeline') {
    return { kind: 'pipeline', result: validatePipeline(input.definition, catalog) };
  }
  return { kind: 'workflow', errors: validateWorkflow(input.definition, catalog) };
}

/**
 * A Workflow's defects: its shape, then its graph, the order the sidebar's catalog reads a row in
 * (`parseRows` in `workflow-catalog.ts`).
 *
 * The graph validator takes a typed definition and walks it, so it is entered only when the shape
 * validator produced one. Until feature 254 (FR-032, FR-033) this arm cast the caller's value to a
 * `WorkflowDefinition` and ran the graph pass alone, which threw on a `nodes` that was not a list and
 * reported none of the shape defects the sidebar reports for the same row. A shape that yields no
 * definition returns its own defects and the graph is not walked (the spec's edge case: a connection
 * to an unknown node is a graph defect, and is reported only when the shape gives a graph to read).
 *
 * The shape validator is called with no options (`allowLegacyPipelineId` defaults to `false`,
 * matching `workflow-catalog.ts` after Feature 348 / `S05`), so a Workflow `version` the author
 * left out or a legacy Pipeline field (`legacy-pipeline-field`) is refused identically here and
 * in the stored-row catalog.
 */
function validateWorkflow(
  definition: unknown,
  catalog: ProcessDefinitionCatalog
): readonly WorkflowFieldError[] {
  const shape = validateWorkflowDefinition(definition);
  if (shape.definition === null) return shape.errors;
  // Bound to `effectivePipelines` for the same reason as `effectivePhases` above, and additionally
  // because the FR-035a gate in tests/lint/workflow-graph-effective-catalog.test.ts reads this
  // argument's name: a call site that cannot say the catalog is effective is one that may not be.
  const effectivePipelines = catalog.pipelines ?? [];
  return [
    ...shape.errors,
    ...validateWorkflowGraph(
      shape.definition,
      effectivePipelines,
      catalog.invalidPipelines ?? new Map(),
      {
        effectivePhases: catalog.phases,
        invalidPhases: catalog.invalidPhases,
        effectiveWorkflows: catalog.workflows,
        invalidWorkflows: catalog.invalidWorkflows
      }
    )
  ];
}
