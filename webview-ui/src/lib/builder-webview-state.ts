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
import type {
  BuilderTab,
  MutablePhase,
  MutableWorkflow,
  PhaseEditState,
  WorkflowBreadcrumbEntry
} from '../components/PipelineBuilderEditors/types';
import type { WorkflowSnapshot } from './snapshot-types';

export const BUILDER_WEBVIEW_STATE_VERSION = 1 as const;
export const BUILDER_STATE_KEY = 'builderState' as const;
export const BUILDER_PERSIST_THROTTLE_MS = 150;

type BuilderPatch = Partial<Omit<PersistedBuilderState, 'version'>>;
type BuilderPatchKey = keyof BuilderPatch;
type PendingMaterializers = Partial<{ [K in BuilderPatchKey]: () => BuilderPatch[K] }>;

const lastFlushAtByKey = new Map<BuilderPatchKey, number>();
let pendingMaterializers: PendingMaterializers = {};
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let lastWrittenBuilderState: PersistedBuilderState | null = null;
let lifecycleFlushBound = false;

function clearThrottleState(): void {
  if (flushTimer !== null) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  pendingMaterializers = {};
  lastFlushAtByKey.clear();
  lastWrittenBuilderState = null;
}

/**
 * Clears pending/throttle state if the backing webview state was reset or replaced
 * (e.g. across isolated test realms or when no host state store is attached).
 */
function syncThrottleRealm(envelope: Record<string, unknown>): void {
  if (
    lastWrittenBuilderState !== null &&
    envelope[BUILDER_STATE_KEY] !== lastWrittenBuilderState
  ) {
    clearThrottleState();
  }
}

function ensureLifecycleFlushListeners(): void {
  if (lifecycleFlushBound || typeof window === 'undefined') return;
  lifecycleFlushBound = true;
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') flushPersistedBuilderState();
    });
  }
  window.addEventListener('pagehide', () => flushPersistedBuilderState());
}

function writeBuilderPatchNow(patch: BuilderPatch, envelope = safeReadEnvelope()): void {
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
  lastWrittenBuilderState = next;
  safeWriteEnvelope({
    ...envelope,
    [BUILDER_STATE_KEY]: next
  });
}

function materializePendingPatch(clear: boolean): BuilderPatch | null {
  const keys = Object.keys(pendingMaterializers) as BuilderPatchKey[];
  if (keys.length === 0) return null;
  const patch: Record<string, unknown> = {};
  for (const key of keys) {
    const fn = pendingMaterializers[key];
    if (fn !== undefined) patch[key] = fn();
  }
  if (clear) pendingMaterializers = {};
  return patch as BuilderPatch;
}

export function flushPersistedBuilderState(): void {
  const envelope = safeReadEnvelope();
  syncThrottleRealm(envelope);
  if (flushTimer !== null) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  const patch = materializePendingPatch(true);
  if (patch === null) return;
  const now = Date.now();
  for (const key of Object.keys(patch) as BuilderPatchKey[]) {
    lastFlushAtByKey.set(key, now);
  }
  writeBuilderPatchNow(patch, envelope);
}

/** Test-only reset for throttle state between isolated unit tests. */
export function resetBuilderPersistThrottleForTests(): void {
  clearThrottleState();
}

function scheduleBuilderKeyPersist<K extends BuilderPatchKey>(
  key: K,
  materialize: () => BuilderPatch[K],
  options?: { readonly immediate?: boolean }
): void {
  ensureLifecycleFlushListeners();
  const envelope = safeReadEnvelope();
  syncThrottleRealm(envelope);
  if (options?.immediate === true) {
    delete pendingMaterializers[key];
    lastFlushAtByKey.delete(key);
    writeBuilderPatchNow({ [key]: materialize() } as BuilderPatch, envelope);
    return;
  }
  const now = Date.now();
  const lastFlush = lastFlushAtByKey.get(key);
  if (lastFlush === undefined || now - lastFlush >= BUILDER_PERSIST_THROTTLE_MS) {
    delete pendingMaterializers[key];
    lastFlushAtByKey.set(key, now);
    writeBuilderPatchNow({ [key]: materialize() } as BuilderPatch, envelope);
    return;
  }
  pendingMaterializers[key] = materialize as PendingMaterializers[K];
  if (flushTimer === null) {
    const remaining = Math.max(1, BUILDER_PERSIST_THROTTLE_MS - (now - lastFlush));
    flushTimer = setTimeout(() => {
      flushTimer = null;
      flushPersistedBuilderState();
    }, remaining);
    if (typeof (flushTimer as { unref?: () => void }).unref === 'function') {
      (flushTimer as { unref: () => void }).unref();
    }
  }
}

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
  syncThrottleRealm(envelope);
  const candidate = envelope[BUILDER_STATE_KEY];
  const pending = materializePendingPatch(false);
  const hasStored =
    typeof candidate === 'object' &&
    candidate !== null &&
    !Array.isArray(candidate) &&
    (candidate as Record<string, unknown>).version === BUILDER_WEBVIEW_STATE_VERSION;
  if (!hasStored && pending === null) {
    return null;
  }
  const record: Record<string, unknown> = {
    ...(hasStored ? (candidate as Record<string, unknown>) : { version: BUILDER_WEBVIEW_STATE_VERSION }),
    ...(pending ?? {})
  };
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
  const keys = Object.keys(patch) as BuilderPatchKey[];
  for (const key of keys) {
    const value = patch[key];
    scheduleBuilderKeyPersist(key, () => value, { immediate: value === null });
  }
}

export function writePersistedModelSlice(slice: PersistedModelBuilderSlice | null): void {
  scheduleBuilderKeyPersist('modelSlice', () => (slice === null ? null : plainClone(slice)), {
    immediate: slice === null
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
  // L076 + R-22: defer plainClone until flush while keeping `slice.history` uncloned.
  // Clean/cleared states (`mutation === null`, e.g. Save/Revert) flush immediately.
  scheduleBuilderKeyPersist(
    'phaseSlice',
    () => ({
      adoptedRevision: slice.adoptedRevision,
      phases: plainClone(slice.phases),
      selectedIndex: slice.selectedIndex,
      mutation: plainClone(slice.mutation),
      mutationSourceKey: slice.mutationSourceKey,
      history: slice.history,
      historyIndex: slice.historyIndex,
      editStateById: plainClone(slice.editStateById)
    }),
    { immediate: slice.mutation === null }
  );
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
  // L076 + R-22: defer plainClone until flush while keeping `slice.historyByKey` uncloned.
  // Clean/discarded states flush immediately so Save/Discard never lags behind the throttle window.
  const isCleanSlice =
    slice.drafts.length === 0 &&
    Object.keys(slice.editedByKey).length === 0 &&
    Object.keys(slice.historyByKey).length === 0;
  scheduleBuilderKeyPersist(
    'workflowSlice',
    () => ({
      adoptedRevision: slice.adoptedRevision,
      drafts: plainClone(slice.drafts),
      editedByKey: plainClone(slice.editedByKey),
      historyByKey: slice.historyByKey,
      selectedKey: slice.selectedKey,
      selectedId: slice.selectedId,
      breadcrumbs: plainClone(slice.breadcrumbs),
      restoredNodeId: slice.restoredNodeId
    }),
    { immediate: isCleanSlice }
  );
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
