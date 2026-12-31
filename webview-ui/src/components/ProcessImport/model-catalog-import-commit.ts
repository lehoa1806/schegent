// R-23 — Model Catalog import commit helpers extracted from `process-import-state.ts`.

import type { ImportPlan } from '../../lib/messages';
import type { SaveModelsImportRequest, SaveModelsImportResult } from '../../lib/save-models';
import { OUTCOME_NOT_YET_KNOWN_TEXT } from '../../lib/boundary-refusal-text';
import { formatModelCatalogSaveRejection } from '../PipelineBuilderEditors/model-catalog-state';
import {
  DISPATCH_FAILED_REASON,
  IMPORT_NOT_YET_KNOWN,
  isTimedOut,
  modelCatalogImportRows,
  reasonLines,
  type ImportResultRow
} from './process-import-plan-view';

export function modelCatalogImportDelta(plan: ImportPlan): Record<string, readonly string[]> {
  const delta: Record<string, string[]> = {};
  for (const row of modelCatalogImportRows(plan)) {
    if (!Object.hasOwn(delta, row.backend)) {
      delta[row.backend] = [];
    }
    delta[row.backend]!.push(row.modelId);
  }
  return delta;
}

export interface ModelCatalogCommitDeps {
  readonly saveModels: (request: SaveModelsImportRequest) => Promise<SaveModelsImportResult>;
}

export type ModelCatalogCommitOutcome = 'imported' | 'failed' | 'unknown';

export interface ModelCatalogCommitReport {
  readonly outcome: ModelCatalogCommitOutcome;
  readonly ack: SaveModelsImportResult;
  readonly rows: readonly ImportResultRow[];
}

export function projectModelCatalogCommitResults(
  plan: ImportPlan,
  ack: SaveModelsImportResult
): readonly ImportResultRow[] {
  const failure = ack.status === 'accepted' ? null : formatModelCatalogSaveRejection(ack.reason, 'import-package');
  const timedOut = isTimedOut(ack);
  return plan.rows.map((row) => {
    if (row.outcome === 'skip') {
      return {
        resourceId: row.resourceId,
        outcome: 'skipped' as const,
        detail: reasonLines(row).join(' ')
      };
    }
    if (row.outcome === 'blocked') {
      return {
        resourceId: row.resourceId,
        outcome: 'blocked' as const,
        detail: reasonLines(row).join(' ')
      };
    }
    if (row.outcome === 'invalid') {
      return {
        resourceId: row.resourceId,
        outcome: 'invalid' as const,
        detail: reasonLines(row).join(' ')
      };
    }
    const backend = row.resourceKind === 'modelCatalog' ? row.backend : null;
    if (timedOut) {
      return { resourceId: row.resourceId, outcome: 'unknown' as const, detail: OUTCOME_NOT_YET_KNOWN_TEXT };
    }
    return failure === null
      ? {
          resourceId: row.resourceId,
          outcome: 'imported' as const,
          detail: backend === null ? 'Added to the catalog.' : `Added to ${backend}.`
        }
      : { resourceId: row.resourceId, outcome: 'failed' as const, detail: failure };
  });
}

export async function runModelCatalogImportCommit(
  plan: ImportPlan,
  deps: ModelCatalogCommitDeps
): Promise<ModelCatalogCommitReport> {
  const expectedRevision = plan.computedAgainstModelsRevision;
  if (expectedRevision === undefined) {
    const ack: SaveModelsImportResult = { status: 'rejected', reason: 'no-plan-revision' };
    return { outcome: 'failed', ack, rows: projectModelCatalogCommitResults(plan, ack) };
  }
  let ack: SaveModelsImportResult;
  try {
    ack = await deps.saveModels({
      models: modelCatalogImportDelta(plan),
      expectedRevision,
      mutation: { kind: 'import-package' }
    });
  } catch {
    ack = { status: 'rejected', reason: DISPATCH_FAILED_REASON };
  }
  return modelCatalogCommitReport(plan, ack);
}

export function modelCatalogCommitReport(
  plan: ImportPlan,
  ack: SaveModelsImportResult
): ModelCatalogCommitReport {
  return {
    outcome: ack.status === 'accepted' ? 'imported' : isTimedOut(ack) ? 'unknown' : 'failed',
    ack,
    rows: projectModelCatalogCommitResults(plan, ack)
  };
}

export function modelCatalogCommitOutcomeStatement(outcome: ModelCatalogCommitOutcome): string {
  if (outcome === 'unknown') return IMPORT_NOT_YET_KNOWN;
  return outcome === 'imported'
    ? 'Every eligible model was added to the catalog.'
    : 'Nothing was added to the catalog.';
}
