// R-23 — Pure Process-YAML import plan row extractors, labels, reason lines,
// refusal headlines, confirm-gate checks, commit statements, and save-row builders
// extracted from `process-import-state.ts`.

import type {
  BlockedDependency,
  DocumentRefusalCode,
  ImportPlan,
  ImportPlanRow,
  ProcessYamlResourceKind
} from '../../lib/messages';
import type {
  SavePhaseRow,
  SaveWorkflowRow
} from '../../lib/definition-rows';
import { isOutcomeNotYetKnown } from '../../lib/boundary-refusal-text';

export type ImportedPhaseDefinition = Extract<
  ImportPlanRow,
  { outcome: 'import'; resourceKind: 'phase' }
>['definition'];

export type ImportedWorkflowDefinition = Extract<
  ImportPlanRow,
  { outcome: 'import'; resourceKind: 'workflow' }
>['definition'];

export type ImportOutcomeRow = Extract<ImportPlanRow, { outcome: 'import'; resourceKind: 'phase' }>;

export type WorkflowImportOutcomeRow = Extract<
  ImportPlanRow,
  { outcome: 'import'; resourceKind: 'workflow' }
>;

export type ModelCatalogImportOutcomeRow = Extract<
  ImportPlanRow,
  { outcome: 'import'; resourceKind: 'modelCatalog' }
>;

export type ImportSurfaceState =
  | 'idle'
  | 'validating'
  | 'canceled'
  | 'refused'
  | 'failed'
  | 'planned'
  | 'committing';

export interface ImportTargetGate {
  readonly isPrimary: boolean;
  readonly workspaceTrust: boolean;
  readonly trustPhases: boolean;
  readonly phaseSavePending: boolean;
  readonly phaseMutationActive: boolean;
  readonly workflowSavePending: boolean;
  readonly workflowMutationActive: boolean;
  readonly modelsSavePending: boolean;
  readonly modelsDirty: boolean;
}

export interface ConfirmGate {
  readonly state: ImportSurfaceState;
  readonly plan: ImportPlan | null;
  readonly targetGate?: ImportTargetGate;
}

export type ImportResultOutcome = 'imported' | 'skipped' | 'blocked' | 'invalid' | 'failed' | 'unknown';

export interface ImportResultRow {
  readonly resourceId: string | null;
  readonly outcome: ImportResultOutcome;
  readonly detail: string;
}

export const DISPATCH_FAILED_REASON = 'dispatch-failed';

export const IMPORT_NOT_YET_KNOWN =
  'The host has not answered the last write yet, so its outcome is not yet known. This view will update when it does.';

export function isTimedOut(ack: { readonly status: string; readonly reason?: string }): boolean {
  return ack.status === 'rejected' && isOutcomeNotYetKnown(ack.reason);
}

export function eligibleRows(plan: ImportPlan): readonly ImportPlanRow[] {
  return plan.rows.filter((row) => row.outcome === 'import');
}

export function phaseImportRows(plan: ImportPlan): readonly ImportOutcomeRow[] {
  return plan.rows.filter(
    (row): row is ImportOutcomeRow => row.outcome === 'import' && row.resourceKind === 'phase'
  );
}

export function workflowImportRows(plan: ImportPlan): readonly WorkflowImportOutcomeRow[] {
  return plan.rows.filter(
    (row): row is WorkflowImportOutcomeRow =>
      row.outcome === 'import' && row.resourceKind === 'workflow'
  );
}

export function modelCatalogImportRows(plan: ImportPlan): readonly ModelCatalogImportOutcomeRow[] {
  return plan.rows.filter(
    (row): row is ModelCatalogImportOutcomeRow =>
      row.outcome === 'import' && row.resourceKind === 'modelCatalog'
  );
}

export function isModelCatalogPlan(plan: ImportPlan): boolean {
  return plan.computedAgainstModelsRevision !== undefined;
}

const RESOURCE_KIND_LABELS: Readonly<Record<ProcessYamlResourceKind, string>> = {
  phase: 'Phase',
  workflow: 'Workflow',
  modelCatalog: 'Model Catalog'
};

export function resourceKindLabel(row: ImportPlanRow): string {
  return RESOURCE_KIND_LABELS[row.resourceKind];
}

export function outcomeLabel(row: ImportPlanRow): string {
  if (row.outcome === 'import') return 'Import';
  if (row.outcome === 'skip') return 'Skip';
  if (row.outcome === 'blocked') return 'Blocked';
  return 'Invalid';
}

function dependencyLabel(dependency: BlockedDependency): string {
  return `${dependency.kind === 'workflow' ? 'Workflow' : 'Phase'} ${dependency.resourceId}`;
}

type PresentRowStatus = Extract<ImportPlanRow, { presentRowStatus: string }>['presentRowStatus'];

const PRESENT_ROW_STATUS_ARTICLES: Readonly<Record<PresentRowStatus, 'a' | 'an'>> = {
  draft: 'a',
  effective: 'an',
  invalid: 'an'
};

export function reasonLines(row: ImportPlanRow): readonly string[] {
  if (row.outcome === 'import') {
    if (row.resourceKind === 'modelCatalog') {
      return [`Add \`${row.modelId}\` to ${row.backend}`];
    }
    if (row.resourceKind === 'phase' && row.requiresRetryConditionCapability) {
      return ['Declares a retry condition, which the commit checks separately.'];
    }
    return [];
  }
  if (row.outcome === 'skip') {
    if (row.resourceKind === 'modelCatalog') {
      return row.reason === 'already-exists'
        ? [`\`${row.modelId}\` already exists under ${row.backend} — skipped`]
        : [`Unrecognized backend \`${row.backend}\` — \`${row.modelId}\` skipped`];
    }
    const article = PRESENT_ROW_STATUS_ARTICLES[row.presentRowStatus];
    return [
      `Already present in the catalog as ${article} ${row.presentRowStatus} row, so this import would not change it.`
    ];
  }
  if (row.outcome === 'blocked') {
    const needs = dependencyLabel(row.reason.dependency);
    if (row.reason.code === 'dependency-absent') {
      return [`Needs the ${needs}, which is not published and this document does not supply.`];
    }
    if (row.reason.code === 'dependency-unresolvable') {
      return [`Needs the ${needs}, which the catalog holds but does not currently resolve.`];
    }
    return [
      `Needs the ${needs}, which is itself blocked.`,
      `Chain: ${resourceKindLabel(row)} ${row.resourceId} needs the ${needs}, which needs the ${dependencyLabel(row.reason.via)}. Resolve the ${dependencyLabel(row.reason.via)} first.`
    ];
  }
  if (row.outcome === 'invalid') {
    const lines = row.defects.map((defect) => `${defect.field}: ${defect.message}`);
    if (row.totalDefects > row.defects.length) {
      lines.push(`and ${row.totalDefects - row.defects.length} more not shown.`);
    }
    return lines;
  }
  return [];
}

const REFUSAL_HEADLINES: Readonly<Record<DocumentRefusalCode, string>> = {
  unreadable: 'This file could not be read as text.',
  'too-large': 'This document is larger than an import will read.',
  'unsupported-version': 'This document declares a format version this build does not read.',
  'unsupported-kind': 'This document declares a different kind of resource.',
  'disallowed-syntax': 'This document uses YAML the exchange format does not accept.',
  'multi-document': 'This file holds more than one document, and an import reads exactly one.',
  'duplicate-id': 'This document declares the same id twice, so which one was meant is unclear.',
  'graph-cycle': 'This document declares a Workflow whose nodes form a cycle.',
  empty: 'This document declares no resource.'
};

export function refusalHeadline(code: DocumentRefusalCode): string {
  return REFUSAL_HEADLINES[code] ?? 'This document was not accepted.';
}

export function confirmTargetBlockedReason(
  plan: ImportPlan,
  gate: ImportTargetGate
): string | null {
  if (!gate.isPrimary) {
    return 'Only the primary window can import.';
  }
  if (isModelCatalogPlan(plan)) {
    if (gate.modelsSavePending) return 'A Model Catalog save is still in progress.';
    if (gate.modelsDirty) {
      return 'Save or revert your pending Model Catalog changes before importing.';
    }
    return null;
  }
  const writesPhases = phaseImportRows(plan).length > 0;
  const writesWorkflows = workflowImportRows(plan).length > 0;
  if ((writesPhases || writesWorkflows) && !gate.workspaceTrust) {
    return 'This workspace is not trusted, so an imported resource could not be saved.';
  }
  if (writesPhases) {
    if (!gate.trustPhases) {
      return 'Custom Phase changes are disabled in this workspace, so Phase imports cannot be saved.';
    }
    if (gate.phaseSavePending) return 'A Phase save is still in progress.';
    if (gate.phaseMutationActive) {
      return 'Save or revert your pending Phase changes before importing.';
    }
  }
  if (writesWorkflows) {
    if (gate.workflowSavePending) return 'A Workflow save is still in progress.';
    if (gate.workflowMutationActive) {
      return 'Save or revert your pending Workflow changes before importing.';
    }
  }
  return null;
}

export function confirmBlockedReason(gate: ConfirmGate): string | null {
  if (gate.state === 'committing') return 'A commit is already in progress.';
  if (gate.state === 'validating') return 'The document is still being read and validated.';
  if (gate.state === 'refused') {
    return 'This document was refused, so there is no plan to confirm.';
  }
  if (gate.state === 'canceled') return 'No document was chosen.';
  if (gate.state === 'failed') return 'The document could not be read.';
  if (gate.state === 'idle' || gate.plan === null) {
    return 'Inspect a document first.';
  }
  if (eligibleRows(gate.plan).length === 0) return 'This plan has nothing to import.';
  if (modelCatalogImportRows(gate.plan).length > 0) {
    if (gate.plan.computedAgainstModelsRevision === undefined) {
      return 'This plan does not carry the Model Catalog revision its write has to check. Inspect the document again.';
    }
    return gate.targetGate ? confirmTargetBlockedReason(gate.plan, gate.targetGate) : null;
  }
  if (
    workflowImportRows(gate.plan).length > 0 &&
    gate.plan.computedAgainstWorkflowRevision === undefined
  ) {
    return 'This plan does not carry the Workflow catalog revision its write has to check. Inspect the document again.';
  }
  return gate.targetGate ? confirmTargetBlockedReason(gate.plan, gate.targetGate) : null;
}

export function commitStatement(plan: ImportPlan): string {
  const eligible = eligibleRows(plan).length;
  if (eligible === 0) return 'No row here is eligible, so confirming would write nothing.';
  const others = plan.rows.length - eligible;
  const subject = eligible === 1 ? '1 resource' : `${eligible} resources`;
  const rest =
    others === 0
      ? ''
      : ` The other ${others === 1 ? 'row is' : `${others} rows are`} left unchanged.`;
  return `Confirming writes ${subject} into the catalog, and nothing else.${rest}`;
}

export function modelCatalogCommitStatement(plan: ImportPlan): string {
  const eligible = modelCatalogImportRows(plan).length;
  if (eligible === 0) return 'No row here is eligible, so confirming would write nothing.';
  const others = plan.rows.length - eligible;
  const subject = eligible === 1 ? '1 model' : `${eligible} models`;
  const rest =
    others === 0
      ? ''
      : ` The other ${others === 1 ? 'row is' : `${others} rows are`} left unchanged.`;
  return `Confirming adds ${subject} to the model catalog, and nothing else.${rest}`;
}

export function savePhaseRowFromDefinition(definition: ImportedPhaseDefinition): SavePhaseRow {
  const { phaseId, ...declared } = definition;
  return { id: phaseId, ...declared };
}

export function saveWorkflowRowFromDefinition(
  definition: ImportedWorkflowDefinition
): SaveWorkflowRow {
  return { ...definition };
}
