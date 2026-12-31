// R-23 — Workflow draft validation, defect anchoring, save rejection formatting, and
// dependency/child-preview helpers extracted from `workflow-catalog-state.ts`.

import { boundaryRefusalText } from '../../lib/boundary-refusal-text';
import type {
  WorkflowCatalogFieldErrorProjection,
  WorkflowNode
} from '../../lib/snapshot-types';
import type { MutableWorkflow } from './types';
import { inRange, toSaveWorkflowRow, truncate } from './workflow-graph-primitives';

export interface ChildWorkflowPreviewNode {
  readonly nodeId: string;
  readonly label: string;
  readonly kind: 'phase' | 'workflow' | 'pipeline';
  readonly targetId: string;
  readonly children: readonly ChildWorkflowPreviewNode[];
  readonly truncatedReason?: 'cycle' | 'max-depth' | 'missing';
}

export interface ChildWorkflowPreview {
  readonly nodes: readonly ChildWorkflowPreviewNode[];
  readonly truncatedReason?: 'cycle' | 'max-depth' | 'missing';
}

export const WORKFLOW_ID_PATTERN = /^[a-z][a-z0-9-]{0,63}$/;
export const WORKFLOW_NAME_MAX_LEN = 80;
export const WORKFLOW_DESCRIPTION_MAX_LEN = 1024;
export const WORKFLOW_LABEL_MAX_LEN = 80;

export interface WorkflowDraftError {
  readonly field: string;
  readonly code: string;
  readonly message: string;
}

export type WorkflowErrorAnchor =
  | { readonly kind: 'field'; readonly field: string }
  | { readonly kind: 'node'; readonly index: number }
  | { readonly kind: 'node-list' }
  | { readonly kind: 'connection'; readonly index: number }
  | { readonly kind: 'connection-list' }
  | { readonly kind: 'starts' }
  | { readonly kind: 'workflow' };

export const MAX_VISIBLE_FIELD_ERRORS = 5;
export const FIELD_ERROR_MESSAGE_MAX_LEN = 160;

const SCALAR_FIELDS: ReadonlySet<string> = new Set([
  'workflowId',
  'name',
  'description',
  'version'
]);

const INDEXED_PATH = /^([A-Za-z]+)\[(\d+)\](?:\..*)?$/;

interface AnchoredWorkflowDefects {
  readonly byNode: readonly (readonly WorkflowDraftError[])[];
  readonly byConnection: readonly (readonly WorkflowDraftError[])[];
  readonly rest: readonly WorkflowDraftError[];
}

export interface VisibleWorkflowDefects extends AnchoredWorkflowDefects {
  readonly hiddenChecks: number;
}

interface BoundedFieldErrors {
  readonly visible: readonly WorkflowDraftError[];
  readonly hiddenCount: number;
}

interface WorkflowSaveRejectionResult {
  readonly errors?: readonly {
    readonly workflowId?: string;
    readonly field?: string;
    readonly code?: string;
    readonly message?: string;
  }[];
  readonly total?: number;
  readonly ancestryChecksSuppressed?: boolean;
}

export function workflowErrorAnchor(
  error: WorkflowDraftError | WorkflowCatalogFieldErrorProjection,
  workflow: MutableWorkflow
): WorkflowErrorAnchor {
  const field = error.field;
  if (SCALAR_FIELDS.has(field)) return { kind: 'field', field };
  if (field === 'nodes') return { kind: 'node-list' };
  if (field === 'connections') return { kind: 'connection-list' };
  if (field === 'startNodeIds' || field.startsWith('startNodeIds[')) return { kind: 'starts' };

  const match = INDEXED_PATH.exec(field);
  if (match) {
    const index = Number(match[2]);
    if (match[1] === 'nodes' && inRange(index, workflow.nodes.length)) {
      return { kind: 'node', index };
    }
    if (match[1] === 'connections' && inRange(index, workflow.connections.length)) {
      return { kind: 'connection', index };
    }
  }
  return { kind: 'workflow' };
}

function anchorWorkflowDefects(
  errors: readonly (WorkflowDraftError | WorkflowCatalogFieldErrorProjection)[],
  workflow: MutableWorkflow
): AnchoredWorkflowDefects {
  const byNode: WorkflowDraftError[][] = workflow.nodes.map(() => []);
  const byConnection: WorkflowDraftError[][] = workflow.connections.map(() => []);
  const rest: WorkflowDraftError[] = [];

  for (const error of errors) {
    const anchor = workflowErrorAnchor(error, workflow);
    const entry = { field: error.field, code: error.code, message: error.message };
    if (anchor.kind === 'node') byNode[anchor.index]?.push(entry);
    else if (anchor.kind === 'connection') byConnection[anchor.index]?.push(entry);
    else rest.push(entry);
  }

  return { byNode, byConnection, rest };
}

function savedDefectsWithinCap(
  workflow: MutableWorkflow
): readonly WorkflowCatalogFieldErrorProjection[] {
  return workflow.sourceErrors.slice(0, MAX_VISIBLE_FIELD_ERRORS);
}

function boundFieldErrors(
  errors: readonly (WorkflowDraftError | WorkflowCatalogFieldErrorProjection)[]
): BoundedFieldErrors {
  const visible = errors.slice(0, MAX_VISIBLE_FIELD_ERRORS).map((error) => ({
    field: error.field,
    code: error.code,
    message: truncate(error.message, FIELD_ERROR_MESSAGE_MAX_LEN)
  }));
  return { visible, hiddenCount: Math.max(0, errors.length - visible.length) };
}

export function visibleWorkflowDefects(
  workflow: MutableWorkflow,
  draftErrors: readonly WorkflowDraftError[]
): VisibleWorkflowDefects {
  const checks = boundFieldErrors(draftErrors);
  const listed = [...boundFieldErrors(savedDefectsWithinCap(workflow)).visible, ...checks.visible];
  return { ...anchorWorkflowDefects(listed, workflow), hiddenChecks: checks.hiddenCount };
}

export function savedDefectsOutsideIssues(
  workflow: MutableWorkflow
): readonly WorkflowCatalogFieldErrorProjection[] {
  const withinCap = savedDefectsWithinCap(workflow);
  const ownedByRow = withinCap.filter((error) => {
    const anchor = workflowErrorAnchor(error, workflow);
    return anchor.kind === 'node' || anchor.kind === 'connection';
  });
  return [...ownedByRow, ...workflow.sourceErrors.slice(withinCap.length)];
}

export function validateWorkflowDraft(
  workflow: MutableWorkflow,
  takenIds: readonly string[]
): readonly WorkflowDraftError[] {
  const errors: WorkflowDraftError[] = [];

  if (!WORKFLOW_ID_PATTERN.test(workflow.workflowId)) {
    errors.push({
      field: 'workflowId',
      code: 'invalid-pattern',
      message: 'Use lower-case letters, digits, and hyphens, starting with a letter (max 64).'
    });
  } else if (!workflow.persisted && takenIds.includes(workflow.workflowId)) {
    errors.push({
      field: 'workflowId',
      code: 'duplicate-id',
      message: `A Workflow named "${workflow.workflowId}" already exists.`
    });
  }

  if (workflow.name.trim().length === 0) {
    errors.push({ field: 'name', code: 'required', message: 'Name is required.' });
  } else if (workflow.name.length > WORKFLOW_NAME_MAX_LEN) {
    errors.push({
      field: 'name',
      code: 'too-long',
      message: `Name must be ${WORKFLOW_NAME_MAX_LEN} characters or fewer.`
    });
  }

  if ((workflow.description?.length ?? 0) > WORKFLOW_DESCRIPTION_MAX_LEN) {
    errors.push({
      field: 'description',
      code: 'too-long',
      message: `Description must be ${WORKFLOW_DESCRIPTION_MAX_LEN} characters or fewer.`
    });
  }

  if (workflow.nodes.length === 0) {
    errors.push({
      field: 'nodes',
      code: 'non-empty-required',
      message: 'A Workflow needs at least one step.'
    });
  }

  const seen = new Set<string>();
  workflow.nodes.forEach((node, index) => {
    if (seen.has(node.nodeId)) {
      errors.push({
        field: `nodes[${index}].nodeId`,
        code: 'duplicate-node-id',
        message: `Node id "${node.nodeId}" is already used in this Workflow.`
      });
    }
    seen.add(node.nodeId);
    if (node.label !== undefined && node.label.length > WORKFLOW_LABEL_MAX_LEN) {
      errors.push({
        field: `nodes[${index}].label`,
        code: 'too-long',
        message: `Label must be ${WORKFLOW_LABEL_MAX_LEN} characters or fewer.`
      });
    }
  });

  errors.push(...portLabelErrors('inputs', workflow.inputs ?? []));
  errors.push(...portLabelErrors('outputs', workflow.outputs ?? []));

  if (workflow.startNodeIds.length === 0 && workflow.nodes.length > 0) {
    errors.push({
      field: 'startNodeIds',
      code: 'invalid-start-set',
      message: 'Choose at least one node the Workflow may start from.'
    });
  }

  return errors;
}

function portLabelErrors(
  side: 'inputs' | 'outputs',
  ports: readonly { readonly label: string }[]
): readonly WorkflowDraftError[] {
  const errors: WorkflowDraftError[] = [];
  ports.forEach((port, index) => {
    const length = port.label.trim().length;
    if (length === 0) {
      errors.push({
        field: `${side}[${index}].label`,
        code: 'required',
        message: 'Port label is required.'
      });
    } else if (length > WORKFLOW_LABEL_MAX_LEN) {
      errors.push({
        field: `${side}[${index}].label`,
        code: 'too-long',
        message: `Port label must be ${WORKFLOW_LABEL_MAX_LEN} characters or fewer.`
      });
    }
  });
  return errors;
}

export function isWorkflowDirty(
  workflow: MutableWorkflow,
  baseline: MutableWorkflow | null
): boolean {
  if (baseline === null) return true;
  return JSON.stringify(toSaveWorkflowRow(workflow)) !== JSON.stringify(toSaveWorkflowRow(baseline));
}

export function formatWorkflowSaveRejection(
  reason: string,
  result: WorkflowSaveRejectionResult | undefined
): string {
  if (reason === 'stale-catalog') {
    return 'This Workflow layer changed since you started editing. Refresh to take the current version, or reapply your edits on top of it.';
  }
  if (reason !== 'workflow-validation') return boundaryRefusalText(reason);

  const errors = result?.errors ?? [];
  const shown = errors.slice(0, MAX_VISIBLE_FIELD_ERRORS);
  const total = result?.total ?? errors.length;
  const hidden = Math.max(0, total - shown.length);
  const lines = shown.map((error) =>
    error.field ? `${error.field}: ${error.message ?? ''}`.trim() : (error.message ?? '')
  );
  if (hidden > 0) lines.push(`+${hidden} more`);
  if (result?.ancestryChecksSuppressed) {
    lines.push(
      'The graph has a cycle, so the check that a condition reads only an earlier node was not run. Cut the cycle and save again to see any remaining condition defects.'
    );
  }
  return lines.length > 0 ? lines.join('\n') : reason;
}

export function dependentWorkflowsForPhase(
  phaseId: string,
  workflows: readonly { readonly workflowId: string; readonly name: string; readonly nodes: readonly WorkflowNode[] }[]
): readonly { readonly workflowId: string; readonly name: string }[] {
  return workflows
    .filter((wf) => wf.nodes.some((node) => node.phaseId === phaseId))
    .map((wf) => ({ workflowId: wf.workflowId, name: wf.name }));
}

export function dependentWorkflowsForWorkflow(
  workflowId: string,
  workflows: readonly { readonly workflowId: string; readonly name: string; readonly nodes: readonly WorkflowNode[] }[]
): readonly { readonly workflowId: string; readonly name: string }[] {
  return workflows
    .filter(
      (wf) =>
        wf.workflowId !== workflowId &&
        wf.nodes.some((node) => node.workflowId === workflowId)
    )
    .map((wf) => ({ workflowId: wf.workflowId, name: wf.name }));
}

export function buildChildWorkflowPreviewWithMaxDepth(
  workflowId: string,
  workflows: readonly { readonly workflowId: string; readonly name?: string; readonly nodes: readonly WorkflowNode[] }[],
  ancestorIds: readonly string[],
  depth: number,
  maxDepth: number
): ChildWorkflowPreview {
  if (ancestorIds.includes(workflowId)) {
    return { nodes: [], truncatedReason: 'cycle' };
  }
  if (depth > maxDepth) {
    return { nodes: [], truncatedReason: 'max-depth' };
  }
  const target = workflows.find((wf) => wf.workflowId === workflowId);
  if (!target) {
    return { nodes: [], truncatedReason: 'missing' };
  }
  const nextAncestors = [...ancestorIds, workflowId];
  const nodes: ChildWorkflowPreviewNode[] = target.nodes.map((node) => {
    const label = node.label?.trim() || node.nodeId;
    if (node.workflowId !== undefined) {
      const nested = buildChildWorkflowPreviewWithMaxDepth(
        node.workflowId,
        workflows,
        nextAncestors,
        depth + 1,
        maxDepth
      );
      return {
        nodeId: node.nodeId,
        label,
        kind: 'workflow',
        targetId: node.workflowId,
        children: nested.nodes,
        ...(nested.truncatedReason !== undefined ? { truncatedReason: nested.truncatedReason } : {})
      };
    }
    if (node.phaseId !== undefined) {
      return {
        nodeId: node.nodeId,
        label,
        kind: 'phase',
        targetId: node.phaseId,
        children: []
      };
    }
    return {
      nodeId: node.nodeId,
      label,
      kind: 'pipeline',
      targetId: node.pipelineId ?? '',
      children: []
    };
  });
  return { nodes };
}
