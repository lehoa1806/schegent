// The Workflows tab's list view helpers: status filter, search matching, and
// count line, mirroring `phase-catalog-view.ts` for full Phases/Workflows parity.

import type { DefinitionState } from '../../lib/snapshot-types';
import type { DefinitionValidity } from '../Builder/definition-row-state';
import {
  CATALOG_STATUS_VIEWS,
  catalogCountLine,
  catalogRowVisible,
  type CatalogStatusView
} from './catalog-list-view';

export type WorkflowStatusView = CatalogStatusView;

export const WORKFLOW_STATUS_VIEWS: readonly {
  readonly id: WorkflowStatusView;
  readonly label: string;
}[] = CATALOG_STATUS_VIEWS;

export interface WorkflowRowFacts {
  readonly name: string;
  readonly workflowId: string;
  readonly description?: string;
  readonly sourceStatus: DefinitionValidity;
  readonly state?: DefinitionState;
}

export function workflowRowVisible(
  row: WorkflowRowFacts,
  view: WorkflowStatusView,
  query: string
): boolean {
  return catalogRowVisible(
    {
      name: row.name,
      id: row.workflowId,
      ...(row.description !== undefined ? { description: row.description } : {}),
      sourceStatus: row.sourceStatus,
      ...(row.state !== undefined ? { state: row.state } : {})
    },
    view,
    query
  );
}

export function workflowCountLine(shown: number, total: number): string {
  return catalogCountLine(shown, total, 'workflow', 'workflows');
}

export function hasUnresolvedWorkflowNodes(
  nodes: readonly { readonly phaseId?: string; readonly workflowId?: string; readonly pipelineId?: string }[],
  effectivePhases: readonly { readonly phaseId: string }[],
  effectiveWorkflows: readonly { readonly workflowId: string }[],
  effectivePipelines: readonly { readonly pipelineId: string }[],
  rows: readonly { readonly workflowId: string }[]
): boolean {
  return nodes.some((node) => {
    if (node.phaseId) return !effectivePhases.some((p) => p.phaseId === node.phaseId);
    if (node.workflowId) {
      return (
        !effectiveWorkflows.some((w) => w.workflowId === node.workflowId) &&
        !rows.some((r) => r.workflowId === node.workflowId)
      );
    }
    if (node.pipelineId) return !effectivePipelines.some((p) => p.pipelineId === node.pipelineId);
    return false;
  });
}
