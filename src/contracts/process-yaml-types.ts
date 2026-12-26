/**
 * Feature 352 (`S04`) — Pure process-YAML resource kind, refusal, and import-plan
 * contract shapes relocated from `src/services/process-yaml/types.ts` and
 * `src/contracts/sidebar-ipc/process-yaml.ts` so `src/contracts/` has zero reverse
 * imports into `src/services/` and `generated/sidebar-ipc-types.ts` has no cycle.
 *
 * Location-free invariant enforced by `tests/unit/contracts/process-yaml-no-paths.test.ts`.
 */

import type { PhaseDefinition, PhaseSourceStatus } from './process-definitions';
import type { WorkflowDefinition, WorkflowSourceStatus } from './workflow-definitions';

export type ProcessYamlResourceKind = 'phase' | 'workflow' | 'modelCatalog';

export type DocumentRefusalCode =
  | 'unreadable'
  | 'too-large'
  | 'unsupported-version'
  | 'unsupported-kind'
  | 'disallowed-syntax'
  | 'multi-document'
  | 'duplicate-id'
  | 'graph-cycle'
  | 'empty';

export interface DocumentRefusal {
  readonly code: DocumentRefusalCode;
  readonly message: string;
}

export interface ImportDefect {
  readonly field: string;
  readonly code: string;
  readonly message: string;
}

export type ImportPlanOutcome = 'import' | 'skip' | 'blocked' | 'invalid';

export interface BlockedDependency {
  readonly kind: 'phase' | 'workflow';
  readonly resourceId: string;
}

export type BlockedReason =
  | { readonly code: 'dependency-absent'; readonly dependency: BlockedDependency }
  | { readonly code: 'dependency-unresolvable'; readonly dependency: BlockedDependency }
  | {
      readonly code: 'dependency-blocked';
      readonly dependency: BlockedDependency;
      readonly via: BlockedDependency;
    };

export type ProcessYamlPresenceStatus =
  | PhaseSourceStatus
  | WorkflowSourceStatus
  | 'draft';

export interface ModelCatalogImportRow {
  readonly outcome: 'import';
  readonly resourceKind: 'modelCatalog';
  readonly resourceId: string;
  readonly backend: string;
  readonly modelId: string;
}

export interface ModelCatalogSkipRow {
  readonly outcome: 'skip';
  readonly resourceKind: 'modelCatalog';
  readonly resourceId: string;
  readonly backend: string;
  readonly modelId: string;
  readonly reason: 'already-exists' | 'unrecognized-backend';
}

export type ImportPlanRow =
  | {
      readonly outcome: 'import';
      readonly resourceKind: 'phase';
      readonly resourceId: string;
      readonly name: string;
      readonly requiresRetryConditionCapability: boolean;
      readonly definition: PhaseDefinition;
    }
  | {
      readonly outcome: 'import';
      readonly resourceKind: 'workflow';
      readonly resourceId: string;
      readonly name: string;
      readonly definition: WorkflowDefinition;
    }
  | ModelCatalogImportRow
  | {
      readonly outcome: 'skip';
      readonly resourceKind: 'phase' | 'workflow';
      readonly resourceId: string;
      readonly name: string;
      readonly presentRowStatus: ProcessYamlPresenceStatus;
    }
  | ModelCatalogSkipRow
  | {
      readonly outcome: 'blocked';
      readonly resourceKind: ProcessYamlResourceKind;
      readonly resourceId: string;
      readonly name: string;
      readonly reason: BlockedReason;
    }
  | {
      readonly outcome: 'invalid';
      readonly resourceKind: ProcessYamlResourceKind;
      readonly resourceId: string | null;
      readonly defects: readonly ImportDefect[];
      readonly totalDefects: number;
    };

export type ProcessYamlCatalogRevision = string;

export interface ImportPlanCounts {
  readonly import: number;
  readonly skip: number;
  readonly blocked: number;
  readonly invalid: number;
}

export interface ImportPlan {
  readonly rows: readonly ImportPlanRow[];
  readonly counts: ImportPlanCounts;
  readonly computedAgainstRevision: ProcessYamlCatalogRevision;
  readonly computedAgainstWorkflowRevision?: ProcessYamlCatalogRevision;
  readonly computedAgainstModelsRevision?: string;
}

/** Empty preflight payload; host opens its own dialog and never accepts a location. */
export type PreflightProcessYamlRequest = Record<string, never>;
