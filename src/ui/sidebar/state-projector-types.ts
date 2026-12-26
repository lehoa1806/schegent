/**
 * Feature 352 (`S04`) — Pure sidebar projector contract interfaces split out of
 * `state-projector.ts` and `projection-failure-episodes.ts` so `snapshot-composer.ts`,
 * `projection-failure-episodes.ts`, `state-projector-runtime.ts`, and
 * `state-projector.ts` form a strict DAG with zero type-import cycles.
 */

import type { AuditLogWriter } from '../../audit/audit-log-writer';
import type { PhaseDef, PipelineDef } from '../../config/pipeline-config';
import type { ResolvedPipelineCatalog } from '../../config/pipeline-catalog';
import type { ResolvedPhaseCatalog } from '../../config/process-catalog';
import type { BackendMap } from '../../contracts/backend-descriptors';
import type { BackendRunnerKind } from '../../contracts/backend-kinds';
import type { BackendPingState } from '../../contracts/backend-ping-types';
import type { EvidenceHealthSnapshot } from '../../contracts/evidence-health';
import type { RunOriginRef } from '../../contracts/run-origin';
import type { ConnectedRunProjection } from '../../contracts/sidebar-ipc';
import type { EffectiveLimit, EffectiveLimitsProjection } from '../../contracts/snapshot-projections';
import type { WorkflowCatalogResolution } from '../../contracts/workflow-definitions';
import type { SanitizedLogger } from '../../lib/logger';
import type { ClaudeCliMonitor } from '../../monitor/claude-cli-monitor';
import type { QueueStartFailure } from '../../services/queue-start-failure-registry';
import type { HistoryStore } from '../../state/history-store';
import type { WorkflowRun } from '../../state/workflow-run';
import type { WorkspaceStateStore } from '../../state/workspace-state';
import type { BackendQualificationSource } from './backend-qualification-projection';
import type { BuilderLifecycleByKind } from './builder-lifecycle';
import type { WorkflowPipelineReference } from './commands/router-types';
import type {
  DebugLogEntry,
  GeneralSettingsProjection,
  SessionArtifactsProjection,
  WorkflowSnapshot
} from './snapshot';

export type ProjectionFailureSource = 'pipeline-catalog' | 'workflow-catalog' | 'trust-capabilities';

export interface ProjectionLogger extends Pick<SanitizedLogger, 'warn' | 'debug' | 'sanitize'> {
  projectionFailed(source: ProjectionFailureSource, message: string): void;
}

export interface ProjectorTimer {
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
}

export type ProjectorListener = (snapshot: WorkflowSnapshot) => void;

export interface StateProjectorDeps {
  readonly store?: Pick<
    WorkspaceStateStore,
    'getRunMap' | 'getQueue' | 'getLock' | 'subscribe'
  > & Partial<Pick<WorkspaceStateStore, 'getProjectedQueueRegistry' | 'getConfirmSuppression'>>;
  readonly audit?: Pick<AuditLogWriter, 'subscribe' | 'logPath' | 'workspaceRoot'>;
  readonly ownerId?: string;
  readonly isPrimary?: boolean;
  readonly sanitize?: (value: string | null | undefined) => string;
  readonly debounceMs?: number;
  readonly tickIntervalMs?: number;
  readonly maxWaitMs?: number;
  readonly timer?: ProjectorTimer;
  readonly now?: () => Date;
  readonly monotonicNow?: () => number;
  readonly logger?: Pick<SanitizedLogger, 'warn' | 'debug' | 'sanitize'>;
  readonly monitor?: Pick<
    ClaudeCliMonitor,
    'getCurrentState' | 'subscribe' | 'onWorkflowPaused' | 'onWorkflowResumed'
  > | null;
  readonly history?: Pick<HistoryStore, 'list' | 'subscribe'> | null;
  readonly getCatalog?: () => {
    phases: readonly PhaseDef[];
    pipelines: readonly PipelineDef[];
    models: BackendMap<readonly string[]>;
  };
  readonly defaultRunnerKind?: BackendRunnerKind;
  readonly getGeneralSettings?: () => GeneralSettingsProjection;
  readonly getSessionArtifacts?: () => SessionArtifactsProjection;
  readonly getEvidenceHealth?: () => EvidenceHealthSnapshot;
  readonly getPhaseCatalog?: () => ResolvedPhaseCatalog | undefined;
  readonly getQueueStartFailure?: (queueId: string) => QueueStartFailure | null;
  readonly getPipelineCatalog?: () => ResolvedPipelineCatalog | undefined;
  readonly getWorkflowPipelineRefs?: () => readonly WorkflowPipelineReference[];
  readonly getWorkflowCatalog?: () => WorkflowCatalogResolution | undefined;
  readonly getBuilderLifecycle?: () => BuilderLifecycleByKind;
  readonly getConnectedRuns?: () => readonly ConnectedRunProjection[];
  readonly getRunOrigin?: (taskId: string) => RunOriginRef;
  readonly getConfirmationsEnabled?: () => boolean;
  readonly getEffectiveLimits?: (run: WorkflowRun) => EffectiveLimitsProjection | null;
  readonly getLaunchLimits?: () => {
    readonly idleTimeoutSeconds: EffectiveLimit<number>;
    readonly maxDurationSeconds: EffectiveLimit<number>;
  };
  readonly getDefaultWorkflowId?: () => string;
  readonly getDebugLogTail?: () => readonly DebugLogEntry[];
  readonly getWorkspaceModels?: () => BackendMap<readonly string[]>;
  readonly getAvailableModels?: () => BackendMap<readonly string[]>;
  readonly getAvailableBackends?: () => readonly BackendRunnerKind[];
  readonly getBackendPingState?: () => BackendPingState;
  readonly getUncontainedGrantSetting?: () => unknown;
  readonly getBackendQualificationSource?: () => BackendQualificationSource | undefined;
}
