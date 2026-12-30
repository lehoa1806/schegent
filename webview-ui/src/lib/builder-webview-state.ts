// FR-R5-F10 (NF-11, NU-06, NF-14) — versioned, bounded Builder draft persistence
// in VS Code webview state (`getWebviewState` / `setWebviewState`), merged
// non-destructively alongside the Phase Log slice (`isLiveMode`).

import * as vscodeApi from './vscode-api';
import { plainClone } from './plain-clone';
import { identityAt, reselectIndex } from './builder-selection';
import {
  boundHistorySnapshots,
  MAX_BUILDER_HISTORY_BYTES,
  MAX_BUILDER_HISTORY_ENTRIES
} from '../components/PipelineBuilderEditors/phase-catalog-actions';
import {
  formatPhaseRebaseNotice,
  rebasePhaseMutation,
  sourceRecordToMutable,
  type PhaseCatalogMutation
} from '../components/PipelineBuilderEditors/phase-catalog-state';
import {
  areModelsEqual,
  initialModels
} from '../components/PipelineBuilderEditors/model-catalog-state';
import type { WorkflowHistoryTrack } from '../components/PipelineBuilderEditors/workflow-catalog-actions';
import type { WorkflowBreadcrumbEntry } from '../components/PipelineBuilderEditors/WorkflowFlowTopBar.svelte';
import type {
  BuilderTab,
  MutablePhase,
  MutableWorkflow,
  PhaseEditState
} from '../components/PipelineBuilderEditors/types';
import type { WorkflowSnapshot } from './snapshot-types';

export const BUILDER_WEBVIEW_STATE_VERSION = 1 as const;
export const BUILDER_STATE_KEY = 'builderState' as const;

export interface PersistedPhaseBuilderSlice {
  readonly adoptedRevision: string;
  readonly phases: MutablePhase[];
  readonly selectedIndex: number | null;
  readonly mutation: PhaseCatalogMutation | null;
  readonly mutationSourceKey: string | null;
  readonly history: MutablePhase[][];
  readonly historyIndex: number;
  readonly editStateById: Record<string, PhaseEditState>;
  readonly rebaseNotice?: string | null;
}

export interface PersistedWorkflowBuilderSlice {
  readonly adoptedRevision: string;
  readonly drafts: MutableWorkflow[];
  readonly editedByKey: Record<string, MutableWorkflow>;
  readonly historyByKey: Record<string, WorkflowHistoryTrack>;
  readonly selectedKey: string | null;
  readonly selectedId: string | null;
  readonly breadcrumbs: WorkflowBreadcrumbEntry[];
  readonly restoredNodeId: string | null;
}

export interface PersistedModelBuilderSlice {
  readonly baseRevision: string | undefined;
  readonly adoptedModels: Record<string, string[]>;
  readonly models: Record<string, string[]>;
}

export interface PersistedBuilderState {
  readonly version: typeof BUILDER_WEBVIEW_STATE_VERSION;
  readonly activeTab?: BuilderTab;
  readonly pendingWorkflowId?: string | null;
  readonly phaseSlice?: PersistedPhaseBuilderSlice | null;
  readonly workflowSlice?: PersistedWorkflowBuilderSlice | null;
  readonly modelSlice?: PersistedModelBuilderSlice | null;
}

function safeReadEnvelope(): Record<string, unknown> {
  try {
    if (typeof vscodeApi.getWebviewState !== 'function') return {};
    const raw = vscodeApi.getWebviewState<unknown>();
    if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) {
      return raw as Record<string, unknown>;
    }
  } catch {
    // Ignore host transport errors in non-webview test realms.
  }
  return {};
}

function safeWriteEnvelope(next: Record<string, unknown>): void {
  try {
    if (typeof vscodeApi.setWebviewState !== 'function') return;
    vscodeApi.setWebviewState(next);
  } catch {
    // Ignore host transport errors in non-webview test realms.
  }
}

function isBuilderTab(value: unknown): value is BuilderTab {
  return value === 'phases' || value === 'workflows' || value === 'models';
}

export function readPersistedBuilderState(): PersistedBuilderState | null {
  const envelope = safeReadEnvelope();
  const candidate = envelope[BUILDER_STATE_KEY];
  if (typeof candidate !== 'object' || candidate === null || Array.isArray(candidate)) {
    return null;
  }
  const record = candidate as Record<string, unknown>;
  if (record.version !== BUILDER_WEBVIEW_STATE_VERSION) return null;
  return {
    version: BUILDER_WEBVIEW_STATE_VERSION,
    ...(isBuilderTab(record.activeTab) ? { activeTab: record.activeTab } : {}),
    ...(typeof record.pendingWorkflowId === 'string' || record.pendingWorkflowId === null
      ? { pendingWorkflowId: record.pendingWorkflowId }
      : {}),
    ...(typeof record.phaseSlice === 'object' && record.phaseSlice !== null
      ? { phaseSlice: boundPhaseSliceOnRead(plainClone(record.phaseSlice as PersistedPhaseBuilderSlice)) }
      : {}),
    ...(typeof record.workflowSlice === 'object' && record.workflowSlice !== null
      ? { workflowSlice: boundWorkflowSliceOnRead(plainClone(record.workflowSlice as PersistedWorkflowBuilderSlice)) }
      : {}),
    ...(typeof record.modelSlice === 'object' && record.modelSlice !== null
      ? { modelSlice: plainClone(record.modelSlice as PersistedModelBuilderSlice) }
      : {})
  };
}

export function updatePersistedBuilderState(
  patch: Partial<Omit<PersistedBuilderState, 'version'>>
): void {
  const envelope = safeReadEnvelope();
  const raw = envelope[BUILDER_STATE_KEY];
  const current: PersistedBuilderState =
    typeof raw === 'object' &&
    raw !== null &&
    !Array.isArray(raw) &&
    (raw as Record<string, unknown>).version === BUILDER_WEBVIEW_STATE_VERSION
      ? (raw as PersistedBuilderState)
      : { version: BUILDER_WEBVIEW_STATE_VERSION };
  const next: PersistedBuilderState = {
    ...current,
    ...patch,
    version: BUILDER_WEBVIEW_STATE_VERSION
  };
  safeWriteEnvelope({
    ...envelope,
    [BUILDER_STATE_KEY]: next
  });
}

export function writePersistedModelSlice(slice: PersistedModelBuilderSlice | null): void {
  updatePersistedBuilderState({
    modelSlice: slice === null ? null : plainClone(slice)
  });
}

export function hydrateModelSlice(
  persisted: PersistedModelBuilderSlice | null | undefined,
  snapshot: WorkflowSnapshot
): {
  readonly adoptedModels: Record<string, string[]>;
  readonly models: Record<string, string[]>;
  readonly modelBaseRevision: string | undefined;
} {
  const latest = snapshot.workspaceModelCatalog;
  const fresh = initialModels(latest?.models ?? snapshot.configuredModels);
  if (persisted && !areModelsEqual(persisted.models, persisted.adoptedModels)) {
    if (latest && areModelsEqual(persisted.models, latest.models)) {
      return {
        adoptedModels: fresh,
        models: initialModels(fresh),
        modelBaseRevision: latest.revision
      };
    }
    return {
      adoptedModels: initialModels(persisted.adoptedModels),
      models: initialModels(persisted.models),
      modelBaseRevision: persisted.baseRevision ?? latest?.revision
    };
  }
  return {
    adoptedModels: fresh,
    models: initialModels(fresh),
    modelBaseRevision: latest?.revision
  };
}

function boundPhaseSliceOnRead(slice: PersistedPhaseBuilderSlice): PersistedPhaseBuilderSlice {
  const history = Array.isArray(slice.history) ? slice.history : [];
  const boundedHistory = boundHistorySnapshots(
    history,
    MAX_BUILDER_HISTORY_ENTRIES,
    MAX_BUILDER_HISTORY_BYTES
  );
  const indexDelta = history.length - boundedHistory.length;
  const boundedIndex =
    boundedHistory.length === 0
      ? -1
      : Math.max(0, Math.min(boundedHistory.length - 1, slice.historyIndex - indexDelta));
  return { ...slice, history: boundedHistory, historyIndex: boundedIndex };
}

function boundWorkflowSliceOnRead(
  slice: PersistedWorkflowBuilderSlice
): PersistedWorkflowBuilderSlice {
  const boundedTracks: Record<string, WorkflowHistoryTrack> = {};
  for (const [key, track] of Object.entries(slice.historyByKey)) {
    const snapshots = Array.isArray(track.snapshots) ? track.snapshots : [];
    const bounded = boundHistorySnapshots(
      snapshots,
      MAX_BUILDER_HISTORY_ENTRIES,
      MAX_BUILDER_HISTORY_BYTES
    );
    const delta = snapshots.length - bounded.length;
    boundedTracks[key] = {
      snapshots: bounded,
      index: Math.max(0, Math.min(bounded.length - 1, track.index - delta))
    };
  }
  return { ...slice, historyByKey: boundedTracks };
}

export function writePersistedPhaseSlice(slice: PersistedPhaseBuilderSlice): void {
  // L076: `slice.history` is already immutable `$state.raw` snapshots bounded on push;
  // avoid per-keystroke cloning/measuring while still plain-cloning reactive draft fields.
  updatePersistedBuilderState({
    phaseSlice: {
      adoptedRevision: slice.adoptedRevision,
      phases: plainClone(slice.phases),
      selectedIndex: slice.selectedIndex,
      mutation: plainClone(slice.mutation),
      mutationSourceKey: slice.mutationSourceKey,
      history: slice.history,
      historyIndex: slice.historyIndex,
      editStateById: plainClone(slice.editStateById)
    }
  });
}

export function hydratePhaseSlice(
  persisted: PersistedPhaseBuilderSlice,
  snapshot: WorkflowSnapshot
): PersistedPhaseBuilderSlice {
  const catalog = snapshot.phaseCatalog;
  if (catalog?.state !== 'ready') return persisted;
  if (catalog.revision === persisted.adoptedRevision) return persisted;
  const phaseIdentity = (row: MutablePhase) => ({ sourceKey: row.sourceKey, id: row.id });
  const openPhase = identityAt(persisted.phases, persisted.selectedIndex, phaseIdentity);
  if (persisted.mutation !== null) {
    const rebased = rebasePhaseMutation(
      catalog.records,
      persisted.phases,
      persisted.mutation,
      persisted.mutationSourceKey
    );
    const stillHasDraft = rebased.some((row) => row.sourceKey === persisted.mutationSourceKey);
    const rebaseNotice = formatPhaseRebaseNotice(
      catalog.records,
      persisted.history.at(0),
      persisted.mutation,
      persisted.mutationSourceKey
    );
    // M002: start a fresh undo history from the rebased rows so Undo cannot step back
    // to Phases from the replaced catalog revision.
    return {
      adoptedRevision: catalog.revision,
      phases: rebased,
      selectedIndex: reselectIndex(rebased, openPhase, phaseIdentity),
      mutation: stillHasDraft ? persisted.mutation : null,
      mutationSourceKey: stillHasDraft ? persisted.mutationSourceKey : null,
      history: [plainClone(rebased)],
      historyIndex: 0,
      editStateById: persisted.editStateById,
      ...(rebaseNotice ? { rebaseNotice } : {})
    };
  }
  const fresh = catalog.records.map(sourceRecordToMutable);
  return {
    adoptedRevision: catalog.revision,
    phases: fresh,
    selectedIndex: reselectIndex(fresh, openPhase, phaseIdentity),
    mutation: null,
    mutationSourceKey: null,
    history: [plainClone(fresh)],
    historyIndex: 0,
    editStateById: persisted.editStateById
  };
}

export function writePersistedWorkflowSlice(slice: PersistedWorkflowBuilderSlice): void {
  // L076: `slice.historyByKey` holds immutable `$state.raw` tracks already bounded on push.
  updatePersistedBuilderState({
    workflowSlice: {
      adoptedRevision: slice.adoptedRevision,
      drafts: plainClone(slice.drafts),
      editedByKey: plainClone(slice.editedByKey),
      historyByKey: slice.historyByKey,
      selectedKey: slice.selectedKey,
      selectedId: slice.selectedId,
      breadcrumbs: plainClone(slice.breadcrumbs),
      restoredNodeId: slice.restoredNodeId
    }
  });
}

export function hydrateWorkflowSlice(
  persisted: PersistedWorkflowBuilderSlice,
  snapshot: WorkflowSnapshot
): PersistedWorkflowBuilderSlice {
  const catalog = snapshot.workflowCatalog;
  if (catalog?.state !== 'ready') return persisted;
  if (catalog.revision === persisted.adoptedRevision) return persisted;
  const activeKeys = new Set(catalog.records.map((r) => r.key));
  const nextEdited: Record<string, MutableWorkflow> = {};
  for (const [key, edited] of Object.entries(persisted.editedByKey)) {
    if (activeKeys.has(key)) nextEdited[key] = edited;
  }
  const draftKeys = new Set(persisted.drafts.map((d) => d.sourceKey));
  const nextHistory: Record<string, WorkflowHistoryTrack> = {};
  for (const [key, track] of Object.entries(persisted.historyByKey)) {
    if (activeKeys.has(key) || draftKeys.has(key)) nextHistory[key] = track;
  }
  return {
    ...persisted,
    adoptedRevision: catalog.revision,
    editedByKey: nextEdited,
    historyByKey: nextHistory
  };
}
