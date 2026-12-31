// PipelineBuilder restored 3-tab design tests.
//
// Covers:
//   - The 3-tab bar renders (Pipelines, Phases, Models).
//   - Switching to Phases tab shows the phase list.
//   - Phase editor exposes Raw-JSON toggle on selection.
//   - RetryCondition editor renders for ALL phases (not gated behind loopable).
//   - Models tab renders and allows add/remove.
//   - Feature 026 T011 — per-phase Effort dropdown + FR-003 orthogonality of
//     effort/model overrides. Feature 099 (T496f, FR-041) — the precedence
//     badges left with the layer tier; precedence answered "which layer won",
//     and one layer answers it by existing.

import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { render, cleanup, fireEvent } from '@testing-library/svelte';
import { tick } from 'svelte';
import PipelineBuilder from '../PipelineBuilder.svelte';
import type {
  WorkflowSnapshot,
  PhaseDefinition,
  PipelineDefinition,
  BackendRunnerKind
} from '../../lib/snapshot-types';
import { IDLE_GENERAL_SETTINGS } from '../../lib/snapshot-types';
import {
  deactivateDefinition as deactivateHelper,
  saveDefinitionDraft as saveDraftHelper
} from '../../lib/catalog-lifecycle';
import { saveModels as saveModelsHelper } from '../../lib/save-models';
import { preflightProcessYaml as preflightHelper } from '../../lib/process-yaml-ipc';
import { useConfirm } from '../../lib/use-confirm';
import { foldLegacyRun } from '../../lib/__tests__/queue-runtime-fixture';
import { isMenuItemOff } from '../sg/__tests__/menu-item-state';

let mockedWebviewState: unknown = undefined;
vi.mock('../../lib/vscode-api', () => ({
  postCommand: vi.fn(() => ({ correlationId: 'corr-test' })),
  getWebviewState: vi.fn(() => mockedWebviewState),
  setWebviewState: vi.fn((next: unknown) => {
    mockedWebviewState = next;
  })
}));
vi.mock('../../lib/snapshot-store.svelte', () => ({
  snapshotStore: {
    markPending: vi.fn(),
    onceAck: vi.fn()
  }
}));
// Feature 101 (T030) — `save-phases.ts` and `save-pipelines.ts` folded into
// `catalog-lifecycle.ts`, so one mock replaces two. Only the senders are stubbed;
// `draftTokenOfRecord` in particular keeps its real body, because it is the
// derivation that turns a record's lifecycle block into the write token and
// stubbing it would let the editors send any token while the assertions below
// still read 'no-draft'.
vi.mock('../../lib/catalog-lifecycle', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/catalog-lifecycle')>()),
  saveDefinitionDraft: vi.fn(async () => ({ status: 'accepted' as const })),
  deactivateDefinition: vi.fn(async () => ({ status: 'accepted' as const }))
}));
vi.mock('../../lib/save-models', () => ({
  saveModels: vi.fn(async () => ({ status: 'accepted' as const }))
}));
vi.mock('../../lib/process-yaml-ipc', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/process-yaml-ipc')>()),
  preflightProcessYaml: vi.fn(async () => ({ outcome: 'canceled' as const }))
}));
vi.mock('../../lib/use-confirm', () => ({
  useConfirm: vi.fn(async () => true)
}));

afterEach(() => {
  cleanup();
  mockedWebviewState = undefined;
  vi.clearAllMocks();
});

function buildSnapshot(
  phases: readonly PhaseDefinition[] = [],
  pipelines: readonly PipelineDefinition[] = [],
  models: readonly string[] = []
): WorkflowSnapshot {
  const portable = phases.map((phase) => ({
    phaseId: phase.id,
    name: phase.name,
    version: phase.version ?? 1,
    ...(phase.description !== undefined ? { description: phase.description } : {}),
    ...(phase.instruction !== undefined ? { instruction: phase.instruction } : {}),
    ...(phase.skill !== undefined ? { skill: phase.skill } : {}),
    ...(phase.model !== undefined ? { model: phase.model } : {}),
    ...(phase.effort !== undefined ? { effort: phase.effort } : {}),
    ...(phase.loopable !== undefined ? { loopable: phase.loopable } : {}),
    ...(phase.retryCondition !== undefined ? { retryCondition: phase.retryCondition } : {}),
    ...(phase.isRequired !== undefined ? { isRequired: phase.isRequired } : {}),
    ...(phase.runner !== undefined ? { runner: phase.runner } : {})
  }));
  const portableWorkflows = pipelines.map((pipeline) => ({
    workflowId: pipeline.id,
    name: pipeline.name,
    version: 1,
    nodes: pipeline.phases.map((phaseId) => ({
      nodeId: phaseId,
      kind: 'phase' as const,
      phaseId
    })),
    connections: [],
    startNodeIds: pipeline.phases[0] ? [pipeline.phases[0]] : []
  }));
  return Object.freeze({
    schemaVersion: 4,
    isPrimary: true,
    workspaceTrust: true,
    resolvedTrust: Object.freeze({
      phases: true,
      retryConditions: true,
      pipelineOverrides: true
    }),
    // Feature 092 — the v3 root run singulars now hang off the queue that owns
    // the Run. `foldLegacyRun` performs that fold, so the call sites below keep
    // their v3 wording.
    queues: foldLegacyRun({
      status: 'idle',
      activeFeature: null,
      phases: Object.freeze([]),
      liveActivity: Object.freeze({
      summary: null,
      category: null,
      lastEventAt: null,
      freshness: 'idle',
      staleSeconds: null
      }),
      workflowElapsedMs: null
    }),
    queue: Object.freeze({
      orderedItems: [],
      inFlight: null,
      pending: Object.freeze([]),
      recent: Object.freeze([]),
      paused: false
    }),
    auditTail: Object.freeze([]),
    monitor: null,
    history: Object.freeze([]),
    producedAt: '2026-05-11T00:00:00.000Z',
    availablePipelines: Object.freeze(pipelines),
    availablePhases: Object.freeze(phases),
    // The `models` argument is the operator's catalog — `schegent.models` —
    // which is what the Models tab edits and saves. `availableModels` is the
    // capability service's detected list, and Claude reports none of its own:
    // the CLI cannot enumerate its models. The two are deliberately not the
    // same value here, because seeding the page from detection is the defect
    // that made a confirmed import invisible.
    availableModels: Object.freeze({ claude: [], codex: [], agy: [] }) as Record<BackendRunnerKind, readonly string[]>,
    workspaceModelCatalog: { models: { claude: models, codex: [], agy: [] }, revision: models.join(',') || 'empty' },
    configuredModels: Object.freeze({ claude: models, codex: [], agy: [] }) as Record<BackendRunnerKind, readonly string[]>,
    availableBackends: Object.freeze(['claude', 'codex', 'agy']) as readonly BackendRunnerKind[],
    phaseCatalog: {
      state: 'ready',
      records: portable.map((definition) => ({
        key: `${definition.phaseId}::0`,
        phaseId: definition.phaseId,
        status: 'effective',
        definition,
        display: definition,
        errors: []
      })),
      effective: portable,
      revision: 'phase-revision',
      warnings: []
    },
    workflowCatalog: {
      state: 'ready',
      records: portableWorkflows.map((definition) => ({
        key: `${definition.workflowId}::0`,
        workflowId: definition.workflowId,
        status: 'effective',
        definition,
        display: definition,
        errors: [],
        derivedInputs: [],
        derivedOutputs: []
      })),
      effective: portableWorkflows,
      revision: 'workflow-revision',
      warnings: []
    },
    generalSettings: IDLE_GENERAL_SETTINGS
  }) as unknown as unknown as WorkflowSnapshot;
}

/** Click a tab button by its text content. */
async function switchTab(container: HTMLElement, label: string): Promise<void> {
  const tabs = container.querySelectorAll('.tab-btn');
  for (const tab of tabs) {
    if (tab.textContent?.trim() === label) {
      await fireEvent.click(tab);
      await tick();
      return;
    }
  }
  throw new Error(`Tab "${label}" not found`);
}

/**
 * The row a draft write carried, defaulting to the first write.
 *
 * Feature 101 (T030) — the cases below used to destructure `phases` off the
 * request and index into it, because the write was the whole layer and the
 * edited row was one entry in it. A draft write carries exactly one definition,
 * so the index is gone and this is what replaces it.
 */
function savedBody(call = 0): Record<string, unknown> {
  return vi.mocked(saveDraftHelper).mock.calls[call][0].body as Record<string, unknown>;
}

const PHASE_ROW_TESTID = 'phases-list-item-';

/**
 * The Phase ids the Phases list shows, in its order.
 *
 * The redesign draws the list as a table and sets each id beside the name rather
 * than in an element of its own, so the order is read off the name buttons' test
 * ids, which end in the id.
 */
function getPhaseIds(container: HTMLElement): string[] {
  return Array.from(container.querySelectorAll(`[data-testid^="${PHASE_ROW_TESTID}"]`)).map(
    (row) => (row.getAttribute('data-testid') ?? '').slice(PHASE_ROW_TESTID.length)
  );
}

describe('PipelineBuilder — restored 3-tab design', () => {
  const REMOVABLE_PHASE: PhaseDefinition = Object.freeze({
    id: 'remove-me', name: 'Remove me', version: 1, instruction: 'Run.'
  });

  /** Renders the Phases tab, selects the row, and returns its delete button. */
  async function openPhaseDeleteControl(): Promise<{
    container: HTMLElement;
    deleteBtn: HTMLButtonElement;
  }> {
    const { container } = render(PipelineBuilder, {
      props: { snapshot: buildSnapshot([REMOVABLE_PHASE]) }
    });
    await switchTab(container, 'Phases');
    await fireEvent.click(container.querySelector('[data-testid="phases-list-item-remove-me"]')!);
    const deleteBtn = container.querySelector(
      '[data-testid="phases-remove"]'
    ) as HTMLButtonElement | null;
    expect(deleteBtn).not.toBeNull();
    return { container, deleteBtn: deleteBtn! };
  }

  // Feature 100 (T509b, FR-049) — this pair used to assert that the Builder
  // raised `catalog.remove-phase` itself and sent nothing when the operator said
  // no. The prompt moved into `deactivateDefinition`, the only function that can
  // post the command it authorises, so the Builder's side of the contract is now:
  // hand the helper the removal and everything the prompt has to say, ask nothing,
  // and treat a decline as neither a save nor a failure.
  it('hands the removal to the helper that owns the prompt, and asks nothing itself', async () => {
    const { deleteBtn } = await openPhaseDeleteControl();
    await fireEvent.click(deleteBtn);
    await tick();

    expect(deactivateHelper).toHaveBeenCalledOnce();
    // Feature 101 (T030) — `toEqual` on both arguments is exact, and that is the
    // point. The surviving rows used to travel with the removal because the
    // Builder held a whole layer; a per-definition deactivation names one id and
    // carries no rows, so there is nothing left for a stale sibling to ride in on.
    expect(deactivateHelper).toHaveBeenCalledWith(
      {
        kind: 'phase',
        id: 'remove-me',
        // The fixture record carries no draft, so the staleness token is the
        // sentinel rather than a version id (FR-024).
        expectedDraftVersion: 'no-draft'
      },
      expect.objectContaining({ definitionName: 'Remove me', originatingElement: deleteBtn })
    );
    // Asking here as well would prompt twice for one removal.
    expect(useConfirm).not.toHaveBeenCalled();
  });

  it('reports nothing when the operator declines, because nothing was sent', async () => {
    vi.mocked(deactivateHelper).mockResolvedValueOnce({
      status: 'rejected' as const,
      reason: 'declined'
    });
    const { container, deleteBtn } = await openPhaseDeleteControl();
    await fireEvent.click(deleteBtn);
    await tick();
    await tick();

    // A decline is not a rejection to report: the operator closed a dialog.
    expect(container.querySelector('[data-testid="save-error-banner"]')).toBeNull();
    // And the row is still there, still deletable — the pending flag cleared. The
    // redesign shows the open Phase's editor page in place of the list, so the row
    // is read off that page: still open on the Phase, its Deactivate… enabled again.
    expect(container.querySelector('[data-testid="phases-editor-remove-me"]')).not.toBeNull();
    expect(isMenuItemOff(container.querySelector('[data-testid="phases-remove"]'))).toBe(false);
  });

  it('duplicates a Phase into a version-1 draft', async () => {
    // Feature 099 (T496f, FR-042, FR-043) — this seeded the row at `built-in`
    // and asserted the copy landed at `workspace`: duplicate was how an operator
    // got a writable copy of a row they could not edit in place. There is one
    // layer and every row in it is writable, so the destination assertion has no
    // question left to answer and the scope picker it read is gone. What
    // duplicate still decides is the copy's identity and its version — a fresh
    // definition starts its history at 1, whatever the row it was copied from
    // had reached — and that is what remains here.
    const phase: PhaseDefinition = Object.freeze({
      id: 'source-phase', name: 'Source Phase', version: 7, instruction: 'Run.'
    });
    const { container } = render(PipelineBuilder, {
      props: { snapshot: buildSnapshot([phase]), initialTab: 'phases' }
    });
    await fireEvent.click(container.querySelector(
      '[data-testid="phases-list-item-source-phase"]'
    )!);
    await fireEvent.click(container.querySelector('[data-testid="phases-duplicate"]')!);
    await tick();
    expect(container.textContent).toContain('source-phase-copy');
    const version = [...container.querySelectorAll('.form-field')]
      .find((field) => field.querySelector('.form-label')?.textContent === 'Version')
      ?.querySelector('input') as HTMLInputElement;
    expect(version.value).toBe('1');
  });

  it('preserves a dirty draft and shows refresh/reapply guidance after stale rejection', async () => {
    const phase: PhaseDefinition = Object.freeze({
      id: 'stale-phase', name: 'Original', version: 1, instruction: 'Run.'
    });
    vi.mocked(saveDraftHelper).mockResolvedValueOnce({
      status: 'rejected',
      reason: 'stale-catalog',
      result: {
        currentRevision: 'newer-phase-revision',
        current: { phaseId: 'stale-phase', legalActions: ['refresh', 'reapply'] }
      }
    });
    const { container } = render(PipelineBuilder, {
      props: { snapshot: buildSnapshot([phase]), initialTab: 'phases' }
    });
    await fireEvent.click(container.querySelector(
      '[data-testid="phases-list-item-stale-phase"]'
    )!);
    const name = container.querySelector(
      '[data-testid="phases-name-field-stale-phase"]'
    ) as HTMLInputElement;
    await fireEvent.input(name, { target: { value: 'Dirty draft' } });
    await fireEvent.click(container.querySelector('[data-testid="phases-save-all"]')!);
    await tick();
    expect(name.value).toBe('Dirty draft');
    expect(container.querySelector('[data-testid="save-error-banner"]')?.textContent)
      .toContain('refresh the catalog, then reapply the draft');
  });

  it('shows actionable structured validation details after a rejected save', async () => {
    const phase: PhaseDefinition = Object.freeze({
      id: 'invalid-phase', name: 'Original', version: 1, instruction: 'Run.'
    });
    vi.mocked(saveDraftHelper).mockResolvedValueOnce({
      status: 'rejected',
      reason: 'phase-validation',
      result: {
        errors: [{
          phaseId: 'invalid-phase', field: 'retryCondition', code: 'invalid-syntax',
          message: 'Retry condition has invalid syntax'
        }],
        total: 1
      }
    });
    const { container } = render(PipelineBuilder, {
      props: { snapshot: buildSnapshot([phase]), initialTab: 'phases' }
    });
    await fireEvent.click(container.querySelector(
      '[data-testid="phases-list-item-invalid-phase"]'
    )!);
    await fireEvent.input(container.querySelector(
      '[data-testid="phases-name-field-invalid-phase"]'
    )!, { target: { value: 'Dirty draft' } });
    await fireEvent.click(container.querySelector('[data-testid="phases-save-all"]')!);
    await tick();
    expect(container.querySelector('[data-testid="save-error-banner"]')?.textContent)
      .toContain('invalid-phase.retryCondition: Retry condition has invalid syntax');
  });

  it('adopts the host revision after a stale rejection and retries the preserved draft', async () => {
    const phase: PhaseDefinition = Object.freeze({
      id: 'concurrent-phase', name: 'Original', version: 1, instruction: 'Run.'
    });
    const sibling: PhaseDefinition = Object.freeze({
      id: 'sibling-phase', name: 'Original sibling', version: 1, instruction: 'Run.'
    });
    const initial = buildSnapshot([phase, sibling]);
    vi.mocked(saveDraftHelper)
      .mockResolvedValueOnce({
        status: 'rejected', reason: 'stale-catalog',
        result: { currentRevision: 'intermediate-workspace-revision' }
      })
      .mockResolvedValueOnce({ status: 'accepted' });
    const { container, rerender } = render(PipelineBuilder, {
      props: { snapshot: initial, initialTab: 'phases' }
    });
    await fireEvent.click(container.querySelector(
      '[data-testid="phases-list-item-concurrent-phase"]'
    )!);
    await fireEvent.input(container.querySelector(
      '[data-testid="phases-name-field-concurrent-phase"]'
    )!, { target: { value: 'Dirty draft' } });
    const inserted: PhaseDefinition = Object.freeze({
      id: 'inserted-phase', name: 'Concurrent insertion', version: 1, instruction: 'Run.'
    });
    const concurrent = buildSnapshot([
      inserted, phase, { ...sibling, name: 'Concurrent sibling edit' }
    ]);
    const newer = {
      ...concurrent,
      phaseCatalog: {
        ...concurrent.phaseCatalog!,
        revision: 'newer-phase-revision'
      }
    } as WorkflowSnapshot;
    await rerender({ snapshot: newer, initialTab: 'phases' });
    await fireEvent.click(container.querySelector('[data-testid="phases-save-all"]')!);
    await tick();

    expect(saveDraftHelper).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'phase',
      id: 'concurrent-phase',
      body: expect.objectContaining({ name: 'Dirty draft' })
    }), undefined, expect.objectContaining({ onLateOutcome: expect.any(Function) }));
    const retry = container.querySelector('[data-testid="phases-save-all"]') as HTMLButtonElement;
    await vi.waitFor(() => expect(retry.disabled).toBe(false));
    await fireEvent.click(retry);
    await tick();
    // Feature 101 (T030) — the retry used to be asserted as a whole layer: the
    // concurrently inserted row, then the preserved draft, then the concurrently
    // edited sibling, in projection order. That assertion existed because the
    // rebase had to fold the operator's edit back into rows it would otherwise
    // republish stale. A draft write names one definition, so the rebase has
    // nothing to fold and the two concurrent rows are simply not in the payload.
    // What survives — and is the only part that was ever about this test's
    // subject — is that the preserved edit is what gets retried.
    expect(saveDraftHelper).toHaveBeenNthCalledWith(2, expect.objectContaining({
      kind: 'phase',
      id: 'concurrent-phase',
      body: expect.objectContaining({ name: 'Dirty draft' })
    }), undefined, expect.objectContaining({ onLateOutcome: expect.any(Function) }));
    const retried = vi.mocked(saveDraftHelper).mock.calls[1][0] as { body: unknown };
    expect(retried.body).not.toMatchObject({ id: 'inserted-phase' });
    expect(retried.body).not.toMatchObject({ id: 'sibling-phase' });
  });

  it('accepts a newer authoritative revision when the acknowledged revision was skipped', async () => {
    const phase: PhaseDefinition = Object.freeze({
      id: 'fast-phase', name: 'Original', version: 1, instruction: 'Run.'
    });
    // Feature 101 (T030) — the ack used to carry the revision it had written, and
    // this test resolved it with a revision already overtaken by `later-revision`.
    // Lifecycle acks carry no revision at all, so "the acknowledged revision was
    // skipped" is now the only case there is: the editor settles on the projection
    // moving, whatever the ack says, which is exactly what is asserted below.
    let resolveSave!: (result: { status: 'accepted' }) => void;
    vi.mocked(saveDraftHelper).mockImplementationOnce(() => new Promise((resolve) => {
      resolveSave = resolve;
    }));
    const initial = buildSnapshot([phase]);
    const { container, rerender } = render(PipelineBuilder, {
      props: { snapshot: initial, initialTab: 'phases' }
    });
    await fireEvent.click(container.querySelector(
      '[data-testid="phases-list-item-fast-phase"]'
    )!);
    await fireEvent.input(container.querySelector(
      '[data-testid="phases-name-field-fast-phase"]'
    )!, { target: { value: 'Local edit' } });
    await fireEvent.click(container.querySelector('[data-testid="phases-save-all"]')!);
    const laterBase = buildSnapshot([{ ...phase, name: 'Later authoritative edit' }]);
    const later = {
      ...laterBase,
      phaseCatalog: {
        ...laterBase.phaseCatalog!,
        revision: 'later-revision'
      }
    } as WorkflowSnapshot;
    await rerender({ snapshot: later, initialTab: 'phases' });
    resolveSave({ status: 'accepted' });
    await vi.waitFor(() => expect(container.textContent).not.toContain('Saving…'));
    expect(container.textContent).toContain('Later authoritative edit');
  });

  it('edits the selected row when two stored rows claim one Phase id', async () => {
    // Feature 099 (T496f, FR-042, FR-043) — this seeded the id twice across two
    // layers, one `shadowed` behind the other, and asked which the editor saved.
    // Two rows can still claim one id in a single catalog; what changed is the
    // verdict — neither wins, both resolve `invalid` — and the question the
    // editor answers is unchanged: the operator selected a row, and that row is
    // the one the edit lands on. `key` is what tells them apart now.
    const phase: PhaseDefinition = Object.freeze({
      id: 'shared', name: 'Second row', version: 2, instruction: 'Run.'
    });
    const base = buildSnapshot([phase]);
    const record = base.phaseCatalog!.records[0];
    const definition = record.definition!;
    const snapshot = {
      ...base,
      phaseCatalog: {
        ...base.phaseCatalog!,
        records: [
          {
            key: 'shared::0', phaseId: 'shared', status: 'invalid' as const,
            definition: { ...definition, name: 'First row' },
            display: { ...definition, name: 'First row' }, errors: []
          },
          { ...record, key: 'shared::1', status: 'invalid' as const }
        ]
      }
    } as WorkflowSnapshot;
    const { container } = render(PipelineBuilder, { props: { snapshot, initialTab: 'phases' } });
    const rows = container.querySelectorAll('[data-testid="phases-list-item-shared"]');
    expect(rows).toHaveLength(2);
    await fireEvent.click(rows[1]!);
    await fireEvent.input(container.querySelector(
      '[data-testid="phases-name-field-shared"]'
    )!, { target: { value: 'Second row edited' } });
    await fireEvent.click(container.querySelector('[data-testid="phases-save-all"]')!);
    await tick();

    expect(saveDraftHelper).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'phase',
      id: 'shared',
      body: expect.objectContaining({ id: 'shared', name: 'Second row edited' })
    }), undefined, expect.objectContaining({ onLateOutcome: expect.any(Function) }));
  });

  it('discards an unsaved new Phase draft', async () => {
    const { container } = render(PipelineBuilder, {
      props: { snapshot: buildSnapshot(), initialTab: 'phases' }
    });
    await fireEvent.click(container.querySelector('[data-testid="phases-add"]')!);
    expect(container.textContent).toContain('new-phase');
    // The redesign moved "Discard Draft" into the editor page's "More phase actions"
    // menu, where it reads "Revert unsaved changes".
    await fireEvent.click(container.querySelector('[data-testid="phases-revert"]')!);
    await tick();
    expect(container.textContent).not.toContain('new-phase');
    expect(saveDraftHelper).not.toHaveBeenCalled();
  });

  it('preserves configured unavailable runner and model values visibly', async () => {
    const phase: PhaseDefinition = Object.freeze({
      id: 'p-unavailable', name: 'Unavailable backend', instruction: 'check',
      runner: 'agy', model: 'agy-operator-model'
    });
    const snap = {
      ...buildSnapshot([phase]),
      availableBackends: ['claude'] as readonly BackendRunnerKind[]
    } as WorkflowSnapshot;
    const { container } = render(PipelineBuilder, { props: { snapshot: snap } });
    await switchTab(container, 'Phases');
    await fireEvent.click(container.querySelector('[data-testid="phases-list-item-p-unavailable"]')!);
    const runner = container.querySelector('[data-testid="phases-runner-p-unavailable"]') as HTMLSelectElement;
    const model = container.querySelector('[data-testid="phases-model-p-unavailable"]') as HTMLSelectElement;
    expect(runner.value).toBe('agy');
    expect(runner.selectedOptions[0]?.textContent).toContain('Unavailable');
    expect(model.value).toBe('agy-operator-model');
    expect(model.selectedOptions[0]?.textContent).toContain('Unavailable');
  });

  it('renders the 3-tab bar: Phases, Workflows, Models', () => {
    const snap = buildSnapshot();
    const { container } = render(PipelineBuilder, { props: { snapshot: snap } });
    const tabs = [...container.querySelectorAll('.tab-btn')].map((t) => t.textContent?.trim());
    expect(tabs).toEqual(['Phases', 'Workflows', 'Models']);
  });

  it('states its purpose with the Phase and Workflow kinds capitalised', () => {
    const { container } = render(PipelineBuilder, { props: { snapshot: buildSnapshot() } });
    expect(container.querySelector('.purpose')?.textContent.trim()).toBe(
      'Reusable Phases, Workflows and models.'
    );
  });

  it('implements the catalog switcher as keyboard-operable tabs', async () => {
    const { container } = render(PipelineBuilder, { props: { snapshot: buildSnapshot() } });
    const tabs = Array.from(container.querySelectorAll<HTMLButtonElement>('.builder-tabs .tab-btn'));
    expect(container.querySelector('.builder-tabs')?.getAttribute('role')).toBe('tablist');
    expect(tabs[0]?.getAttribute('role')).toBe('tab');
    expect(tabs[0]?.getAttribute('aria-selected')).toBe('true');
    expect(tabs[0]?.getAttribute('tabindex')).toBe('0');
    expect(tabs[1]?.getAttribute('tabindex')).toBe('-1');

    await fireEvent.keyDown(tabs[0]!, { key: 'ArrowRight' });
    await tick();
    await Promise.resolve();
    expect(tabs[1]?.getAttribute('aria-selected')).toBe('true');
    expect(document.activeElement).toBe(tabs[1]);
    expect(container.querySelector('[role="tabpanel"]')?.getAttribute('aria-labelledby'))
      .toBe('builder-tab-workflows');
  });

  it('Phases tab: phase list renders after switching tabs', async () => {
    const phase: PhaseDefinition = Object.freeze({
      id: 'p-1',
      name: 'Phase One',
      instruction: 'do the thing',
      loopable: false
    }) as unknown as PhaseDefinition;
    const snap = buildSnapshot([phase]);
    const { container } = render(PipelineBuilder, { props: { snapshot: snap } });
    await switchTab(container, 'Phases');
    const item = container.querySelector('[data-testid="phases-list-item-p-1"]');
    expect(item).not.toBeNull();
  });

  it('Phases tab: Raw-JSON toggle visible when a phase is selected', async () => {
    const phase: PhaseDefinition = Object.freeze({
      id: 'p-1',
      name: 'Phase One',
      instruction: 'do the thing',
      loopable: false
    }) as unknown as PhaseDefinition;
    const snap = buildSnapshot([phase]);
    const { container } = render(PipelineBuilder, { props: { snapshot: snap } });
    await switchTab(container, 'Phases');
    const item = container.querySelector('[data-testid="phases-list-item-p-1"]') as HTMLButtonElement;
    expect(item).not.toBeNull();
    await fireEvent.click(item);
    await tick();
    const toggle = container.querySelector('[data-testid="phases-raw-json-toggle"]');
    expect(toggle).not.toBeNull();
  });

  it('targets the persisted identity when Raw JSON repairs a malformed id', async () => {
    const base = buildSnapshot();
    const snapshot = {
      ...base,
      phaseCatalog: {
        ...base.phaseCatalog!,
        records: [{
          key: 'INVALID::0', phaseId: 'INVALID',
          status: 'invalid' as const, definition: null,
          display: { id: 'INVALID', name: 'Invalid', version: 2, instruction: 'Run.' },
          errors: [{
            field: 'phaseId', code: 'invalid-pattern', message: 'Phase id is invalid'
          }]
        }]
      }
    } as WorkflowSnapshot;
    const { container } = render(PipelineBuilder, {
      props: { snapshot, initialTab: 'phases' }
    });
    await fireEvent.click(container.querySelector(
      '[data-testid="phases-list-item-INVALID"]'
    )!);
    await fireEvent.click(container.querySelector('[data-testid="phases-raw-json-toggle"]')!);
    await tick();
    await fireEvent.input(container.querySelector('[data-testid="raw-json-input"]')!, {
      target: { value: JSON.stringify({
        id: 'repaired-id', name: 'Repaired', version: 2, instruction: 'Run.'
      }) }
    });
    await fireEvent.click(container.querySelector('[data-testid="raw-json-save"]')!);
    await fireEvent.click(container.querySelector('[data-testid="phases-save-all"]')!);
    await tick();
    // Feature 101 (T030) — the mutation addressed the row by the id it had BEFORE
    // the repair while the payload carried the new one, because a whole-layer
    // write needed to say which existing row it was replacing. A draft write
    // addresses the definition it writes, so the repaired id is both the address
    // and the body: repairing an id writes a new definition rather than renaming
    // the broken one, and that is the behaviour this now pins.
    expect(saveDraftHelper).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'phase',
      id: 'repaired-id',
      body: expect.objectContaining({ id: 'repaired-id' })
    }), undefined, expect.objectContaining({ onLateOutcome: expect.any(Function) }));
  });

  it('Phases tab: RetryCondition editor renders for ALL phases (not just loopable)', async () => {
    const nonLoopable: PhaseDefinition = Object.freeze({
      id: 'p-nl',
      name: 'Non-Loopable',
      instruction: 'run once',
      loopable: false,
      retryCondition: ''
    }) as unknown as PhaseDefinition;
    const snap = buildSnapshot([nonLoopable]);
    const { container } = render(PipelineBuilder, { props: { snapshot: snap } });
    await switchTab(container, 'Phases');
    const item = container.querySelector('[data-testid="phases-list-item-p-nl"]') as HTMLButtonElement;
    expect(item).not.toBeNull();
    await fireEvent.click(item);
    await tick();
    const editor = container.querySelector('[data-testid="retry-condition-editor"]');
    expect(editor).not.toBeNull();
  });

  it('Models tab: renders the model list', async () => {
    const snap = buildSnapshot([], [], ['claude-sonnet-5-5', 'claude-opus-5-5']);
    const { container } = render(PipelineBuilder, { props: { snapshot: snap } });
    await switchTab(container, 'Models');
    const items = container.querySelectorAll('.model-list-item');
    expect(items.length).toBe(2);
  });

  it('header mounts one top-level Import… button and zero inline import bands across all tabs', async () => {
    const snap = buildSnapshot([], [], ['claude-sonnet-5-5']);
    const { container } = render(PipelineBuilder, {
      props: { snapshot: snap, initialTab: 'workflows' }
    });
    expect(container.querySelectorAll('[data-testid="builder-import-btn"]')).toHaveLength(1);
    expect(container.querySelectorAll('[data-testid="process-import-preflight"]')).toHaveLength(0);
    expect(container.querySelector('[data-testid="catalog-empty-state-workflow"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="catalog-empty-import-workflow"]')).not.toBeNull();

    await switchTab(container, 'Models');
    expect(container.querySelector('[data-testid="catalog-empty-state-workflow"]')).toBeNull();
    expect(container.querySelectorAll('[data-testid="builder-import-btn"]')).toHaveLength(1);
    expect(container.querySelectorAll('[data-testid="process-import-preflight"]')).toHaveLength(0);

    await switchTab(container, 'Phases');
    expect(container.querySelectorAll('[data-testid="builder-import-btn"]')).toHaveLength(1);
    expect(container.querySelectorAll('[data-testid="process-import-preflight"]')).toHaveLength(0);
  });

  it('Workflows tab: opens list-first and Save inside the editor is inert until a mutation is declared', async () => {
    vi.mocked(saveDraftHelper).mockClear();
    const pipeline: PipelineDefinition = Object.freeze({
      id: 'custom',
      name: 'Custom Pipeline',
      phases: Object.freeze(['speckit-specify', 'speckit-plan'])
    }) as unknown as PipelineDefinition;
    const snap = buildSnapshot([], [pipeline]);
    const { container } = render(PipelineBuilder, {
      props: { snapshot: snap, initialTab: 'workflows' }
    });
    await tick();
    // List view has no editor Save button until a Workflow is opened.
    expect(container.querySelector('[data-testid="workflows-save-all"]')).toBeNull();
    const row = container.querySelector('[data-testid="workflows-list-item-custom"]') as HTMLButtonElement;
    expect(row).not.toBeNull();
    await fireEvent.click(row);
    await tick();

    const saveBtn = container.querySelector(
      '[data-testid="workflows-save-all"]'
    ) as HTMLButtonElement | null;
    expect(saveBtn).not.toBeNull();
    expect(saveBtn!.hasAttribute('disabled')).toBe(false);
    expect(saveBtn!.getAttribute('aria-disabled')).toBe('true');
    await fireEvent.click(saveBtn!);
    await tick();
    expect(saveDraftHelper).not.toHaveBeenCalled();
  });

  it('Models tab: gates Save on dirty state, saves edits through save-models, and reverts cleanly', async () => {
    vi.mocked(saveModelsHelper).mockClear();
    const snap = buildSnapshot([], [], ['claude-sonnet-5-5', 'claude-opus-5-5']);
    const { container } = render(PipelineBuilder, { props: { snapshot: snap } });
    await switchTab(container, 'Models');

    const saveBtn = container.querySelector('[data-testid="models-save"]') as HTMLButtonElement;
    expect(saveBtn).not.toBeNull();
    expect(saveBtn.disabled).toBe(true);
    expect(container.querySelector('[data-testid="models-unsaved"]')).toBeNull();

    // Edit the first model entry to dirty the catalog
    const firstInput = container.querySelector('.model-list-item input') as HTMLInputElement;
    await fireEvent.input(firstInput, { target: { value: 'claude-sonnet-5-6' } });
    await tick();

    expect(container.querySelector('[data-testid="models-unsaved"]')?.textContent?.trim()).toBe('Unsaved changes');
    expect(saveBtn.disabled).toBe(false);

    // Revert restores adopted models and clears dirty state
    await fireEvent.click(container.querySelector('[data-testid="models-revert"]')!);
    await tick();
    expect(firstInput.value).toBe('claude-sonnet-5-5');
    expect(container.querySelector('[data-testid="models-unsaved"]')).toBeNull();
    expect(saveBtn.disabled).toBe(true);

    // Edit again and Save
    await fireEvent.input(firstInput, { target: { value: 'claude-sonnet-5-6' } });
    await tick();
    await fireEvent.click(saveBtn);
    await tick();
    expect(saveModelsHelper).toHaveBeenCalledTimes(1);
    expect(vi.mocked(saveModelsHelper).mock.calls[0][0]).toEqual({
      claude: ['claude-sonnet-5-6', 'claude-opus-5-5'],
      codex: [],
      agy: []
    });
  });
  it('keeps the dirty draft on its original revision and reverts to the latest workspace models', async () => {
    const original = buildSnapshot([], [], ['old']);
    const changed = buildSnapshot([], [], ['external']);
    const { container, rerender } = render(PipelineBuilder, { props: { snapshot: original, initialTab: 'models' } });
    const input = () => container.querySelector('.model-list-item input') as HTMLInputElement;
    await fireEvent.input(input(), { target: { value: 'local' } });
    await rerender({ snapshot: changed, initialTab: 'models' });
    expect(input().value).toBe('local');
    vi.mocked(saveModelsHelper).mockResolvedValueOnce({ status: 'rejected', reason: 'stale-catalog' });
    await fireEvent.click(container.querySelector('[data-testid="models-save"]')!);
    expect(saveModelsHelper).toHaveBeenLastCalledWith({ claude: ['local'], codex: [], agy: [] }, 'old');
    await fireEvent.click(container.querySelector('[data-testid="models-revert"]')!);
    expect(input().value).toBe('external');
  });

  it('Workflows tab: Workflow Name field updates name and saves correctly (BUG-005)', async () => {
    vi.mocked(saveDraftHelper).mockClear();
    const phase: PhaseDefinition = Object.freeze({
      id: 'speckit-specify',
      name: 'Specify',
      instruction: 'Write the spec.'
    }) as unknown as PhaseDefinition;
    const pipeline: PipelineDefinition = Object.freeze({
      id: 'custom',
      name: 'Custom Pipeline',
      phases: Object.freeze(['speckit-specify'])
    }) as unknown as PipelineDefinition;
    const snap = buildSnapshot([phase], [pipeline]);
    const { container } = render(PipelineBuilder, {
      props: { snapshot: snap, initialTab: 'workflows' }
    });
    await tick();

    const workflowItem = container.querySelector(
      '[data-testid="workflows-list-item-custom"]'
    ) as HTMLButtonElement;
    expect(workflowItem).not.toBeNull();
    await fireEvent.click(workflowItem);
    await tick();

    const nameInput = container.querySelector('[data-testid="workflow-field-name"]') as HTMLInputElement;
    expect(nameInput).not.toBeNull();
    expect(nameInput.value).toBe('Custom Pipeline');

    await fireEvent.input(nameInput, { target: { value: 'Renamed Pipeline' } });
    await tick();

    const saveBtn = container.querySelector(
      '[data-testid="workflows-save-all"]'
    ) as HTMLButtonElement | null;
    expect(saveBtn).not.toBeNull();
    await fireEvent.click(saveBtn!);
    await tick();

    expect(saveDraftHelper).toHaveBeenCalledTimes(1);
    expect(vi.mocked(saveDraftHelper).mock.calls[0][0]).toEqual({
      kind: 'workflow',
      id: 'custom',
      expectedDraftVersion: 'no-draft',
      body: {
        workflowId: 'custom',
        name: 'Renamed Pipeline',
        version: 1,
        nodes: [{ nodeId: 'speckit-specify', kind: 'phase', phaseId: 'speckit-specify' }],
        connections: [],
        startNodeIds: ['speckit-specify']
      }
    });
  });
});

describe('PipelineBuilder — Feature 026 per-phase Effort + runner overrides', () => {
  const phase: PhaseDefinition = Object.freeze({
    id: 'speckit-plan',
    name: 'Plan',
    instruction: 'Plan the work.',
    loopable: false
  }) as unknown as PhaseDefinition;

  async function openPhasesEditorForPlan(): Promise<{ container: HTMLElement }> {
    return openPhasesEditor(phase);
  }

  async function openPhasesEditor(
    p: PhaseDefinition,
    extra: Partial<{
      effort: PhaseDefinition['effort'];
      model: string;
      runner: PhaseDefinition['runner'];
    }> = {}
  ): Promise<{ container: HTMLElement }> {
    const seeded = {
      ...p,
      ...(extra.effort ? { effort: extra.effort } : {}),
      ...(extra.model ? { model: extra.model } : {}),
      ...(extra.runner ? { runner: extra.runner } : {})
    } as PhaseDefinition;
    const snap = buildSnapshot([seeded], [], ['claude-sonnet-5-5', 'claude-opus-5-5']);
    const { container } = render(PipelineBuilder, { props: { snapshot: snap } });
    await switchTab(container, 'Phases');
    const item = container.querySelector(`[data-testid="phases-list-item-${p.id}"]`) as HTMLButtonElement;
    expect(item).not.toBeNull();
    await fireEvent.click(item);
    await tick();
    return { container };
  }

  it('renders an Effort dropdown on the phase row (with Inherit as the default option)', async () => {
    const { container } = await openPhasesEditorForPlan();
    const select = container.querySelector(
      '[data-testid="phases-effort-speckit-plan"]'
    ) as HTMLSelectElement | null;
    expect(select).not.toBeNull();
    const options = Array.from(select!.querySelectorAll('option')).map((o) => o.value);
    expect(options).toContain('');
    for (const lvl of ['low', 'medium', 'high', 'xhigh', 'max']) {
      expect(options).toContain(lvl);
    }
    expect(select!.value).toBe('');
  });

  it('saves with the chosen Effort by routing through the draft-write helper', async () => {
    vi.mocked(saveDraftHelper).mockClear();
    const { container } = await openPhasesEditorForPlan();
    const select = container.querySelector(
      '[data-testid="phases-effort-speckit-plan"]'
    ) as HTMLSelectElement;
    await fireEvent.change(select, { target: { value: 'high' } });
    await tick();
    const saveBtn = container.querySelector('[data-testid="phases-save-all"]') as HTMLButtonElement;
    await fireEvent.click(saveBtn);
    await tick();
    expect(saveDraftHelper).toHaveBeenCalledTimes(1);
    expect(savedBody()).toMatchObject({ id: 'speckit-plan', effort: 'high' });
  });

  it('preserves the deprecated loopable field during structured saves', async () => {
    vi.mocked(saveDraftHelper).mockClear();
    const { container } = await openPhasesEditor({
      ...phase,
      loopable: true
    });
    const loopable = container.querySelector('.checkbox-field input') as HTMLInputElement;
    await fireEvent.click(loopable);
    await fireEvent.click(loopable);
    await fireEvent.click(
      container.querySelector('[data-testid="phases-save-all"]') as HTMLButtonElement
    );
    await tick();

    expect(savedBody()).toMatchObject({ id: 'speckit-plan', loopable: true });
  });

  it('defaults legacy phases to Required and saves an explicit optional choice', async () => {
    vi.mocked(saveDraftHelper).mockClear();
    const { container } = await openPhasesEditorForPlan();
    const required = container.querySelector(
      '[data-testid="phases-required-speckit-plan"]'
    ) as HTMLInputElement;

    expect(required.checked).toBe(true);
    await fireEvent.click(required);
    await fireEvent.click(
      container.querySelector('[data-testid="phases-save-all"]') as HTMLButtonElement
    );
    await tick();

    expect(savedBody()).toMatchObject({ id: 'speckit-plan', isRequired: false });
  });

  it('renders and saves every supported runner through the shared helper', async () => {
    vi.mocked(saveDraftHelper).mockClear();
    const { container } = await openPhasesEditorForPlan();
    const select = container.querySelector(
      '[data-testid="phases-runner-speckit-plan"]'
    ) as HTMLSelectElement;
    expect(Array.from(select.options).map((option) => option.value)).toEqual([
      '',
      'claude',
      'codex',
      'agy'
    ]);

    await fireEvent.change(select, { target: { value: 'agy' } });
    await fireEvent.click(
      container.querySelector('[data-testid="phases-save-all"]') as HTMLButtonElement
    );
    await tick();

    expect(savedBody()).toMatchObject({ id: 'speckit-plan', runner: 'agy' });
  });

  it('does not restrict runners on a Phase named for a former built-in', async () => {
    const finalizePhase = {
      ...phase,
      id: 'finalize',
      name: 'Finalize',
      runner: 'claude'
    } as PhaseDefinition;
    const { container } = await openPhasesEditor(finalizePhase);
    const select = container.querySelector(
      '[data-testid="phases-runner-finalize"]'
    ) as HTMLSelectElement;

    expect(select.querySelector('option[value=""]')?.hasAttribute('disabled')).toBe(false);
    expect(select.querySelector('option[value="codex"]')?.hasAttribute('disabled')).toBe(false);
    expect(select.querySelector('option[value="claude"]')?.hasAttribute('disabled')).toBe(false);
    expect(select.querySelector('option[value="agy"]')?.hasAttribute('disabled')).toBe(false);
  });

  it.each(['speckit-specify', 'specify-brainstorm', 'superpowers-implement'])(
    'does not restrict runners for the once-restricted id %s',
    async (phaseId) => {
      const branchPhase = {
        ...phase,
        id: phaseId,
        runner: 'claude'
      } as PhaseDefinition;
      const { container } = await openPhasesEditor(branchPhase);
      const select = container.querySelector(
        `[data-testid="phases-runner-${phaseId}"]`
      ) as HTMLSelectElement;

      expect(select.querySelector('option[value=""]')?.hasAttribute('disabled')).toBe(false);
      expect(select.querySelector('option[value="codex"]')?.hasAttribute('disabled')).toBe(false);
      expect(select.querySelector('option[value="claude"]')?.hasAttribute('disabled')).toBe(false);
      expect(select.querySelector('option[value="agy"]')?.hasAttribute('disabled')).toBe(false);
    }
  );

  it('omits runner when the operator selects Inherit', async () => {
    vi.mocked(saveDraftHelper).mockClear();
    const { container } = await openPhasesEditor(phase, { runner: 'codex' });
    const select = container.querySelector(
      '[data-testid="phases-runner-speckit-plan"]'
    ) as HTMLSelectElement;
    await fireEvent.change(select, { target: { value: '' } });
    await fireEvent.click(
      container.querySelector('[data-testid="phases-save-all"]') as HTMLButtonElement
    );
    await tick();

    expect(savedBody().runner).toBeUndefined();
  });

  it.each([
    ['a declared runner', 'agy' as const],
    ['an inherited runner', undefined]
  ])('shows the runner the row itself declares and no badge beside it (%s)', async (_case, runner) => {
    // Feature 099 (T496f, FR-041) — three cases here read a
    // `phases-runner-precedence-*` badge naming the layer whose `runner` won,
    // and a fourth pinned its absence when the winning row inherited. The badge
    // is deleted with the tier: precedence answered "which layer won", and one
    // layer answers it by existing. The question survives in the only form the
    // surface still allows — can anything but the row's own declaration reach
    // the runner control — and the answer is now structural, so both a declared
    // runner and an inherited one are asserted against the same absent badge.
    const { container } = await openPhasesEditor(phase, runner ? { runner } : {});
    const select = container.querySelector(
      '[data-testid="phases-runner-speckit-plan"]'
    ) as HTMLSelectElement;
    expect(select.value).toBe(runner ?? '');
    expect(
      container.querySelector('[data-testid="phases-runner-precedence-speckit-plan"]')
    ).toBeNull();
  });



  it('Inherit option submits the row with effort omitted (not null, not empty string)', async () => {
    vi.mocked(saveDraftHelper).mockClear();
    const { container } = await openPhasesEditor(phase, { effort: 'high' });
    const select = container.querySelector(
      '[data-testid="phases-effort-speckit-plan"]'
    ) as HTMLSelectElement;
    await fireEvent.change(select, { target: { value: '' } });
    await tick();
    const saveBtn = container.querySelector('[data-testid="phases-save-all"]') as HTMLButtonElement;
    await fireEvent.click(saveBtn);
    await tick();
    expect(saveDraftHelper).toHaveBeenCalledTimes(1);
    expect(savedBody()).toMatchObject({ id: 'speckit-plan' });
    expect(savedBody().effort).toBeUndefined();
  });

  it('FR-003 orthogonality: changing Effort does not clear an existing Model override', async () => {
    vi.mocked(saveDraftHelper).mockClear();
    const { container } = await openPhasesEditor(phase, { model: 'claude-sonnet-5-5' });
    const effort = container.querySelector(
      '[data-testid="phases-effort-speckit-plan"]'
    ) as HTMLSelectElement;
    await fireEvent.change(effort, { target: { value: 'high' } });
    await tick();
    const saveBtn = container.querySelector('[data-testid="phases-save-all"]') as HTMLButtonElement;
    await fireEvent.click(saveBtn);
    await tick();
    expect(savedBody()).toMatchObject({
      id: 'speckit-plan',
      effort: 'high',
      model: 'claude-sonnet-5-5'
    });
  });

  it('FR-003 orthogonality: choosing Inherit for Effort leaves an existing Model override intact', async () => {
    vi.mocked(saveDraftHelper).mockClear();
    const { container } = await openPhasesEditor(phase, {
      effort: 'high',
      model: 'claude-sonnet-5-5'
    });
    const effort = container.querySelector(
      '[data-testid="phases-effort-speckit-plan"]'
    ) as HTMLSelectElement;
    await fireEvent.change(effort, { target: { value: '' } });
    await tick();
    const saveBtn = container.querySelector('[data-testid="phases-save-all"]') as HTMLButtonElement;
    await fireEvent.click(saveBtn);
    await tick();
    expect(savedBody()).toMatchObject({ id: 'speckit-plan', model: 'claude-sonnet-5-5' });
    expect(savedBody().effort).toBeUndefined();
  });


});

describe('PipelineBuilder — BUG-002 cross-tab phase visibility', () => {
  it('offers a newly created phase only after its authoritative save round-trip', async () => {
    // Start with one existing phase and one pipeline referencing it
    const existingPhase: PhaseDefinition = Object.freeze({
      id: 'speckit-specify',
      name: 'Spec-kit Specify',
      instruction: 'Write the spec.',
      loopable: false
    }) as unknown as PhaseDefinition;
    const pipeline: PipelineDefinition = Object.freeze({
      id: 'default',
      name: 'Default Pipeline',
      phases: Object.freeze(['speckit-specify'])
    }) as unknown as PipelineDefinition;
    const snap = buildSnapshot([existingPhase], [pipeline]);

    const { container, rerender } = render(PipelineBuilder, {
      props: { snapshot: snap, initialTab: 'phases' }
    });
    await tick();

    // 1. Add a new phase via the "Add Phase" button in the Phases tab
    const addPhaseBtn = container.querySelector('[data-testid="phases-add"]') as HTMLButtonElement;
    expect(addPhaseBtn).not.toBeNull();
    await fireEvent.click(addPhaseBtn);
    await tick();

    // Verify the new phase appears in the Phases list. Adding opens the new Phase's
    // editor page, which the redesign shows in place of the list and the Builder's
    // tabs, so its breadcrumb leads back to both first.
    await fireEvent.click(container.querySelector('[data-testid="phases-editor-back"]')!);
    expect(getPhaseIds(container)).toHaveLength(2); // existing + new

    // 2. Switch to Workflows tab before saving.
    await switchTab(container, 'Workflows');

    // 3. Select the existing workflow to open its editor
    const workflowItem = container.querySelector(
      '[data-testid="workflows-list-item-default"]'
    ) as HTMLButtonElement;
    expect(workflowItem).not.toBeNull();
    await fireEvent.click(workflowItem);
    await tick();

    // 4. Check what the append affordance offers.
    const offered = Array.from(
      container.querySelectorAll('[data-testid^="workflow-palette-phase-"]')
    ).map((button) => button.getAttribute('data-testid'));

    // An unsaved draft must not be offered to a persistable Workflow.
    expect(offered).toContain('workflow-palette-phase-speckit-specify');
    expect(offered).not.toContain('workflow-palette-phase-new-phase');

    // 5. Also check the Phase select for the existing workflow node in the inspector.
    await fireEvent.click(
      container.querySelector('[data-testid="workflow-node-0"]') as HTMLButtonElement
    );
    await tick();
    const sequenceSelect = container.querySelector(
      '[data-testid="workflow-node-phase-select-0"]'
    ) as HTMLSelectElement;
    expect(sequenceSelect).not.toBeNull();
    const seqOptions = Array.from(sequenceSelect.querySelectorAll('option')).map(o => o.value);
    expect(seqOptions).toContain('speckit-specify');
    expect(seqOptions).not.toContain('new-phase');

    // The authoritative catalog refresh makes the saved Phase available.
    const savedPhase: PhaseDefinition = Object.freeze({
      id: 'new-phase', name: 'New Phase', version: 1,
      instruction: 'Describe the Phase objective here.'
    });
    await rerender({
      snapshot: buildSnapshot([existingPhase, savedPhase], [pipeline]),
      initialTab: 'phases'
    });
    await tick();
    expect(
      Array.from(container.querySelectorAll('[data-testid^="workflow-palette-phase-"]')).map(
        (button) => button.getAttribute('data-testid')
      )
    ).toContain('workflow-palette-phase-new-phase');
  });
});

describe('PipelineBuilder — Track 2 Builder UX unification (no Phase reorder, single Import modal, full-page Workflow editor)', () => {
  const phaseA: PhaseDefinition = Object.freeze({
    id: 'phase-a', name: 'Alpha', instruction: 'Do alpha.'
  }) as unknown as PhaseDefinition;
  const phaseB: PhaseDefinition = Object.freeze({
    id: 'phase-b', name: 'Beta', instruction: 'Do beta.'
  }) as unknown as PhaseDefinition;
  const workflowA: PipelineDefinition = Object.freeze({
    id: 'wf-a', name: 'Workflow A', phases: Object.freeze(['phase-a'])
  }) as unknown as PipelineDefinition;

  it('renders zero Phase reorder controls in both the Phases list and Phase Editor', async () => {
    const { container } = render(PipelineBuilder, {
      props: { snapshot: buildSnapshot([phaseA, phaseB]), initialTab: 'phases' }
    });
    await tick();
    expect(getPhaseIds(container)).toEqual(['phase-a', 'phase-b']);
    expect(container.querySelector('[data-testid^="phases-move-"]')).toBeNull();

    await fireEvent.click(container.querySelector('[data-testid="phases-list-item-phase-a"]')!);
    await tick();
    expect(container.querySelector('[data-testid^="phases-move-"]')).toBeNull();
  });

  it('disables header Import… with an inline reason in a secondary window', () => {
    const secondary = { ...buildSnapshot([phaseA]), isPrimary: false } as WorkflowSnapshot;
    const { container } = render(PipelineBuilder, {
      props: { snapshot: secondary, initialTab: 'phases' }
    });
    const importBtn = container.querySelector('[data-testid="builder-import-btn"]') as HTMLButtonElement;
    expect(importBtn.disabled).toBe(true);
    expect(container.querySelector('[data-testid="builder-import-unavailable"]')?.textContent)
      .toContain('primary window');
  });

  it('opens BuilderImportModal from header Import… and gates commit by inspected target kind', async () => {
    vi.mocked(preflightHelper).mockResolvedValueOnce({
      outcome: 'planned',
      plan: {
        rows: [
          {
            outcome: 'import',
            resourceKind: 'phase',
            resourceId: 'imported-phase',
            name: 'Imported',
            requiresRetryConditionCapability: false,
            definition: { phaseId: 'imported-phase', name: 'Imported', version: 1, instruction: 'Run.' }
          }
        ],
        counts: { import: 1, skip: 0, blocked: 0, invalid: 0 },
        computedAgainstRevision: 'phase-revision'
      }
    });

    const { container } = render(PipelineBuilder, {
      props: { snapshot: buildSnapshot([phaseA], [workflowA], ['claude-sonnet-5-5']), initialTab: 'phases' }
    });
    await tick();

    // Dirty a Phase, then return to list
    await fireEvent.click(container.querySelector('[data-testid="phases-list-item-phase-a"]')!);
    await tick();
    await fireEvent.input(container.querySelector('[data-testid="phases-name-field-phase-a"]')!, {
      target: { value: 'Alpha Edited' }
    });
    await fireEvent.click(container.querySelector('[data-testid="phases-editor-back"]')!);
    await tick();

    // Open BuilderImportModal — autoInspect runs preflight returning a Phase entry
    await fireEvent.click(container.querySelector('[data-testid="builder-import-btn"]')!);
    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="builder-import-modal"]')).not.toBeNull();
      expect(container.querySelector('[data-testid="process-import-plan"]')).not.toBeNull();
    });

    // Confirm is blocked specifically because Phases has pending edits
    const confirmBtn = container.querySelector('[data-testid="process-import-confirm"]') as HTMLButtonElement;
    expect(confirmBtn.disabled).toBe(true);
    expect(container.querySelector('[data-testid="process-import-confirm-blocked"]')?.textContent)
      .toContain('pending Phase changes');

    // Now re-inspect a Model Catalog YAML — commit MUST be allowed even though Phases is dirty!
    vi.mocked(preflightHelper).mockResolvedValueOnce({
      outcome: 'planned',
      plan: {
        rows: [
          {
            outcome: 'import',
            resourceKind: 'modelCatalog',
            resourceId: 'custom-model-a',
            backend: 'claude',
            modelId: 'custom-model-a'
          }
        ],
        counts: { import: 1, skip: 0, blocked: 0, invalid: 0 },
        computedAgainstRevision: 'phase-revision',
        computedAgainstModelsRevision: 'models-rev-1'
      }
    });
    await fireEvent.click(container.querySelector('[data-testid="process-import-inspect"]')!);
    await vi.waitFor(() => {
      expect((container.querySelector('[data-testid="process-import-confirm"]') as HTMLButtonElement).disabled)
        .toBe(false);
    });
  });

  it('hides Builder header and tabs in full-page Workflow Editor and restores them with unsaved banner on return', async () => {
    const { container } = render(PipelineBuilder, {
      props: { snapshot: buildSnapshot([phaseA], [workflowA]), initialTab: 'workflows' }
    });
    await tick();
    expect(container.querySelector('.phead')).not.toBeNull();
    expect(container.querySelector('.builder-tabs')).not.toBeNull();

    // Open Workflow Editor
    await fireEvent.click(container.querySelector('[data-testid="workflows-list-item-wf-a"]')!);
    await tick();
    expect(container.querySelector('.phead')).toBeNull();
    expect(container.querySelector('.builder-tabs')).toBeNull();

    // Make an edit, then click the Workflows breadcrumb to return to the list
    await fireEvent.input(container.querySelector('[data-testid="workflow-field-name"]')!, {
      target: { value: 'Workflow A Edited' }
    });
    await fireEvent.click(container.querySelector('[data-testid="workflow-crumb-list"]')!);
    await tick();

    // Builder header + tabs are back, and the unsaved banner + row chip preserve the edit
    expect(container.querySelector('.phead')).not.toBeNull();
    expect(container.querySelector('.builder-tabs')).not.toBeNull();
    expect(container.querySelector('[data-testid="workflows-unsaved-banner"]')?.textContent)
      .toContain('Workflow A Edited');
    expect(container.querySelector('[data-testid="workflows-row-unsaved-wf-a"]')).not.toBeNull();

    // Resume editing returns straight to the edited Workflow
    await fireEvent.click(container.querySelector('[data-testid="workflows-resume-editing"]')!);
    await tick();
    expect((container.querySelector('[data-testid="workflow-field-name"]') as HTMLInputElement).value)
      .toBe('Workflow A Edited');
  });

  it('preserves post-save Models edits across later snapshot updates and isolates Models vs Phases save errors', async () => {
    vi.mocked(saveModelsHelper).mockResolvedValueOnce({ status: 'accepted' });
    const snapV1 = buildSnapshot([phaseA], [], ['claude-sonnet-5-5']);
    const { container, rerender } = render(PipelineBuilder, {
      props: { snapshot: snapV1, initialTab: 'models' }
    });
    await tick();

    const input = () => container.querySelector('.model-list-item input') as HTMLInputElement;
    await fireEvent.input(input(), { target: { value: 'claude-sonnet-5-6' } });
    await tick();
    await fireEvent.click(container.querySelector('[data-testid="models-save"]')!);
    await tick();
    expect(container.querySelector('[data-testid="models-unsaved"]')).toBeNull();

    // Start a NEW edit before a delayed snapshot arrives — snapshot must NOT clobber it!
    await fireEvent.input(input(), { target: { value: 'claude-sonnet-5-7' } });
    await tick();
    await rerender({ snapshot: buildSnapshot([phaseA], [], ['claude-sonnet-5-6']), initialTab: 'models' });
    await tick();
    expect(input().value).toBe('claude-sonnet-5-7');
    expect(container.querySelector('[data-testid="models-unsaved"]')).not.toBeNull();

    // A rejected Models save shows models-save-error-banner on Models, NEVER save-error-banner on Phases
    vi.mocked(saveModelsHelper).mockResolvedValueOnce({ status: 'rejected', reason: 'stale-catalog' });
    await fireEvent.click(container.querySelector('[data-testid="models-save"]')!);
    await tick();
    expect(container.querySelector('[data-testid="models-save-error-banner"]')?.textContent).toContain('Revert the draft and reapply your edits');

    await switchTab(container, 'Phases');
    expect(container.querySelector('[data-testid="save-error-banner"]')).toBeNull();
  });

  it('blocks Phase row Deactivate… while another Phase has unsaved edits and avoids false unsaved banner during clean removal', async () => {
    vi.mocked(deactivateHelper).mockClear();
    let resolveRemove!: (result: { status: 'rejected'; reason: 'declined' }) => void;
    vi.mocked(deactivateHelper).mockImplementationOnce(
      () => new Promise((resolve) => { resolveRemove = resolve; })
    );

    const { container } = render(PipelineBuilder, {
      props: { snapshot: buildSnapshot([phaseA, phaseB]), initialTab: 'phases' }
    });
    await tick();

    // Trigger Deactivate… on clean phase-a — no false "has unsaved changes" banner/chip should flash!
    await fireEvent.click(container.querySelector('[data-testid="phases-row-remove-phase-a"]')!);
    await tick();
    expect(container.querySelector('[data-testid="phases-unsaved-banner"]')).toBeNull();
    expect(container.querySelector('[data-testid="phases-row-unsaved-phase-a"]')).toBeNull();
    resolveRemove({ status: 'rejected', reason: 'declined' });
    await tick();
    await tick();

    // Now dirty phase-a, return to list, and verify phase-b Deactivate… is disabled & inert
    await fireEvent.click(container.querySelector('[data-testid="phases-list-item-phase-a"]')!);
    await tick();
    await fireEvent.input(container.querySelector('[data-testid="phases-name-field-phase-a"]')!, {
      target: { value: 'Alpha Edited' }
    });
    await fireEvent.click(container.querySelector('[data-testid="phases-editor-back"]')!);
    await tick();

    vi.mocked(deactivateHelper).mockClear();
    const removeB = container.querySelector('[data-testid="phases-row-remove-phase-b"]') as HTMLButtonElement;
    expect(isMenuItemOff(removeB)).toBe(true);
    await fireEvent.click(removeB);
    await tick();
    expect(deactivateHelper).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="phases-unsaved-banner"]')).not.toBeNull();
  });

  it('unlocks Phases controls cleanly when host rejects Deactivate… with a non-declined reason', async () => {
    vi.mocked(deactivateHelper).mockResolvedValueOnce({
      status: 'rejected',
      reason: 'referenced'
    });
    const { container } = render(PipelineBuilder, {
      props: { snapshot: buildSnapshot([phaseA, phaseB]), initialTab: 'phases' }
    });
    await tick();

    await fireEvent.click(container.querySelector('[data-testid="phases-row-remove-phase-a"]')!);
    await tick();
    await tick();

    expect(container.querySelector('[data-testid="save-error-banner"]')).not.toBeNull();
    expect((container.querySelector('[data-testid="phases-add"]') as HTMLButtonElement).disabled).toBe(false);
    expect(isMenuItemOff(container.querySelector('[data-testid="phases-row-duplicate-phase-a"]'))).toBe(false);
    expect(isMenuItemOff(container.querySelector('[data-testid="phases-row-remove-phase-a"]'))).toBe(false);
    expect(isMenuItemOff(container.querySelector('[data-testid="phases-row-remove-phase-b"]'))).toBe(false);
  });
});

describe('PipelineBuilder — BUG-012 addPhase append regression guard', () => {
  it('appends one new phase and blocks a second concurrent draft', async () => {
    const existing: PhaseDefinition = Object.freeze({
      id: 'existing-1', name: 'Existing', instruction: 'Already here.'
    }) as unknown as PhaseDefinition;
    const snap = buildSnapshot([existing]);
    const { container } = render(PipelineBuilder, {
      props: { snapshot: snap, initialTab: 'phases' }
    });
    await tick();

    const addBtn = container.querySelector('[data-testid="phases-add"]') as HTMLButtonElement;
    expect(addBtn).not.toBeNull();

    // Add first new phase
    await fireEvent.click(addBtn);
    await tick();

    // Adding opens the new Phase's editor page, which the redesign shows in place of
    // the list; the list comes back with an add button of its own, so it is queried
    // again rather than read off the first one.
    await fireEvent.click(container.querySelector('[data-testid="phases-editor-back"]')!);
    expect(getPhaseIds(container)).toEqual(['existing-1', 'new-phase']);

    const addAgain = container.querySelector('[data-testid="phases-add"]') as HTMLButtonElement;
    expect(addAgain.disabled).toBe(true);

    // An atomic Phase save carries one explicit mutation only.
    await fireEvent.click(addAgain);
    await tick();

    expect(getPhaseIds(container)).toEqual(['existing-1', 'new-phase']);
  });

  it('opens the newly inserted Phase draft editor with an editable name input that updates immediately (W12, FR-012)', async () => {
    const existing: PhaseDefinition = Object.freeze({
      id: 'existing-1', name: 'Existing', instruction: 'Already here.'
    }) as unknown as PhaseDefinition;
    const snap = buildSnapshot([existing]);
    const { container } = render(PipelineBuilder, {
      props: { snapshot: snap, initialTab: 'phases' }
    });
    await tick();

    const addBtn = container.querySelector('[data-testid="phases-add"]') as HTMLButtonElement;
    expect(addBtn).not.toBeNull();
    await fireEvent.click(addBtn);
    await tick();

    const editor = container.querySelector('[data-testid="phases-editor-new-phase"]');
    expect(editor).not.toBeNull();

    const nameField = container.querySelector(
      '[data-testid="phases-name-field-new-phase"]'
    ) as HTMLInputElement;
    expect(nameField).not.toBeNull();
    expect(nameField.readOnly).toBe(false);
    expect(nameField.disabled).toBe(false);
    expect(nameField.value).toBe('New Phase');

    await fireEvent.input(nameField, { target: { value: 'Security Audit' } });
    await tick();

    expect(nameField.value).toBe('Security Audit');
    const heading = editor!.querySelector('h1.phase-title');
    expect(heading).not.toBeNull();
    expect(heading!.textContent.trim()).toBe('Security Audit');
  });

  it('no order or position dropdown exists in the phase form grid', async () => {
    const phase: PhaseDefinition = Object.freeze({
      id: 'p-1', name: 'Phase', instruction: 'test'
    }) as unknown as PhaseDefinition;
    const snap = buildSnapshot([phase]);
    const { container } = render(PipelineBuilder, {
      props: { snapshot: snap, initialTab: 'phases' }
    });
    await tick();

    // Select the phase to open the form grid
    const item = container.querySelector('[data-testid="phases-list-item-p-1"]') as HTMLButtonElement;
    await fireEvent.click(item);
    await tick();

    // Verify no "order" or "position" label exists in the form grid
    const labels = Array.from(container.querySelectorAll('.form-label'))
      .map((el) => el.textContent?.trim().toLowerCase() ?? '');
    expect(labels.some((l) => l.includes('order'))).toBe(false);
    expect(labels.some((l) => l.includes('position'))).toBe(false);
  });
});

describe('PipelineBuilder — confirmed Workflow removal (US7, T054)', () => {
  const REMOVABLE: PipelineDefinition = Object.freeze({
    id: 'custom',
    name: 'Custom Pipeline',
    phases: Object.freeze(['speckit-specify'])
  }) as unknown as PipelineDefinition;

  /** Renders the Workflows tab, selects the row, and returns its delete button. */
  async function openDeleteControl(): Promise<{
    container: HTMLElement;
    deleteBtn: HTMLButtonElement;
  }> {
    const { container } = render(PipelineBuilder, {
      props: { snapshot: buildSnapshot([], [REMOVABLE]), initialTab: 'workflows' }
    });
    await tick();
    await fireEvent.click(
      container.querySelector('[data-testid="workflows-list-item-custom"]') as HTMLButtonElement
    );
    await tick();
    const deleteBtn = container.querySelector(
      '[data-testid="workflows-remove"]'
    ) as HTMLButtonElement | null;
    expect(deleteBtn).not.toBeNull();
    return { container, deleteBtn: deleteBtn! };
  }

  beforeEach(() => {
    vi.mocked(deactivateHelper).mockClear();
    vi.mocked(useConfirm).mockClear();
  });

  it('submits one removal, addressed by id, carrying what the prompt must say', async () => {
    const { deleteBtn } = await openDeleteControl();

    await fireEvent.click(deleteBtn);
    await tick();

    expect(deactivateHelper).toHaveBeenCalledTimes(1);
    expect(deactivateHelper).toHaveBeenCalledWith(
      {
        kind: 'workflow',
        id: 'custom',
        expectedDraftVersion: 'no-draft'
      },
      expect.objectContaining({ definitionName: 'Custom Pipeline', originatingElement: deleteBtn })
    );
  });

  it('asks nothing itself, so one removal cannot prompt twice', async () => {
    const { deleteBtn } = await openDeleteControl();

    await fireEvent.click(deleteBtn);
    await tick();

    expect(useConfirm).not.toHaveBeenCalled();
  });

  it('settles without an error when the operator declines', async () => {
    vi.mocked(deactivateHelper).mockResolvedValueOnce({
      status: 'rejected' as const,
      reason: 'declined'
    });
    const { container, deleteBtn } = await openDeleteControl();

    await fireEvent.click(deleteBtn);
    await tick();
    await tick();

    expect(container.querySelector('[data-testid="workflow-save-error-banner"]')).toBeNull();
    expect(isMenuItemOff(container.querySelector('[data-testid="workflows-remove"]'))).toBe(false);
  });
});

describe('PipelineBuilder — Workflow canvas behaviour (Feature 184 / 264)', () => {
  const SPECIFY: PhaseDefinition = Object.freeze({
    id: 'speckit-specify', name: 'Specify', version: 1, instruction: 'Specify.'
  }) as unknown as PhaseDefinition;
  const PLAN: PhaseDefinition = Object.freeze({
    id: 'speckit-plan', name: 'Plan', version: 1, instruction: 'Plan.'
  }) as unknown as PhaseDefinition;
  const CUSTOM: PipelineDefinition = Object.freeze({
    id: 'custom',
    name: 'Custom Pipeline',
    phases: Object.freeze(['speckit-specify'])
  }) as unknown as PipelineDefinition;

  /** Renders the Workflows tab on a two-Phase catalog and opens the stored row. */
  async function openCanvas(): Promise<HTMLElement> {
    const { container } = render(PipelineBuilder, {
      props: { snapshot: buildSnapshot([SPECIFY, PLAN], [CUSTOM]), initialTab: 'workflows' }
    });
    await tick();
    await fireEvent.click(
      container.querySelector('[data-testid="workflows-list-item-custom"]') as HTMLButtonElement
    );
    await tick();
    return container;
  }

  const at = (container: HTMLElement, id: string) =>
    container.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;

  it('T031a: Undo reverts the row and Redo returns it, across panes', async () => {
    const container = await openCanvas();
    const name = () => at(container, 'workflow-field-name') as HTMLInputElement;

    expect(name().value).toBe('Custom Pipeline');
    await fireEvent.input(name(), { target: { value: 'Renamed Pipeline' } });
    await tick();
    expect(name().value).toBe('Renamed Pipeline');

    await fireEvent.click(at(container, 'workflows-undo') as HTMLButtonElement);
    await tick();
    expect(name().value).toBe('Custom Pipeline');

    await fireEvent.click(at(container, 'workflows-redo') as HTMLButtonElement);
    await tick();
    expect(name().value).toBe('Renamed Pipeline');
  });

  it('T031b: a stored Workflow is editable in place, on the canvas and in the inspector', async () => {
    vi.mocked(saveDraftHelper).mockClear();
    const container = await openCanvas();

    await fireEvent.click(at(container, 'workflow-palette-phase-speckit-plan') as HTMLElement);
    await tick();
    await fireEvent.input(at(container, 'workflow-field-name') as HTMLInputElement, {
      target: { value: 'Renamed Pipeline' }
    });
    await tick();

    await fireEvent.click(at(container, 'workflows-save-all') as HTMLButtonElement);
    await tick();

    expect(saveDraftHelper).toHaveBeenCalledTimes(1);
    expect(savedBody()).toEqual({
      workflowId: 'custom',
      name: 'Renamed Pipeline',
      version: 1,
      nodes: [
        { nodeId: 'speckit-specify', kind: 'phase', phaseId: 'speckit-specify' },
        { nodeId: 'node', kind: 'phase', phaseId: 'speckit-plan' }
      ],
      connections: [],
      startNodeIds: ['speckit-specify']
    });
  });

  it('T031b: nothing but the ID field is gated on `persisted`', async () => {
    const container = await openCanvas();
    const id = at(container, 'workflow-field-workflowId') as HTMLInputElement;

    expect(id.readOnly).toBe(true);
    expect((at(container, 'workflow-field-name') as HTMLInputElement).readOnly).toBe(false);
    expect((at(container, 'workflow-field-description') as HTMLTextAreaElement).readOnly).toBe(
      false
    );
    const saveBtn = at(container, 'workflows-save-all') as HTMLButtonElement;
    expect(saveBtn.hasAttribute('disabled')).toBe(false);
    expect(saveBtn.getAttribute('aria-disabled')).toBe('true');

    await fireEvent.input(at(container, 'workflow-field-name') as HTMLInputElement, {
      target: { value: 'Edited' }
    });
    await tick();
    // A node's operations live in the selected card's toolbar.
    await fireEvent.click(at(container, 'workflow-node-0') as HTMLElement);
    await tick();
    expect(saveBtn.hasAttribute('disabled')).toBe(false);
    expect(saveBtn.getAttribute('aria-disabled')).toBe('false');
    for (const control of [
      'workflow-palette-phase-speckit-plan',
      'workflow-node-remove-0'
    ]) {
      expect((at(container, control) as HTMLButtonElement).disabled).toBe(false);
    }
    // The toolbar's menu items say they are off with `aria-disabled` instead.
    for (const item of ['workflows-remove', 'workflows-duplicate', 'workflows-discard']) {
      expect(isMenuItemOff(at(container, item)), item).toBe(false);
    }
  });
});

/**
 * FR-R3-157 (T050, FR-017, C4.6, SC-012) — the cap outcome travels the path every
 * other authored field travels, and the surface reports success only for a change
 * the host accepted.
 *
 * There is no new IPC message and this file is where that is proved: the
 * assertions below are against `saveDefinitionDraft`, the same mock the effort,
 * runner and required cases assert against. A new message would have shown up
 * here as a missing call, not as a passing test.
 */
describe('PipelineBuilder — per-phase retry cap outcome (T050, FR-017)', () => {
  const RETRYING_PHASE = Object.freeze({
    id: 'gated-phase',
    name: 'Gated',
    version: 1,
    instruction: 'Run.',
    retryCondition: 'tests-passed'
  }) as unknown as PhaseDefinition;

  async function openGatedPhase(): Promise<HTMLElement> {
    const { container } = render(PipelineBuilder, {
      props: { snapshot: buildSnapshot([RETRYING_PHASE]), initialTab: 'phases' }
    });
    await fireEvent.click(
      container.querySelector('[data-testid="phases-list-item-gated-phase"]') as HTMLButtonElement
    );
    await tick();
    return container;
  }

  it('carries the chosen outcome on the accepted draft write, and reports success', async () => {
    vi.mocked(saveDraftHelper).mockClear();
    const container = await openGatedPhase();

    await fireEvent.change(
      container.querySelector('[data-testid="phases-retry-cap-gated-phase"]') as HTMLSelectElement,
      { target: { value: 'continue-degraded' } }
    );
    await fireEvent.click(container.querySelector('[data-testid="phases-save-all"]')!);
    await tick();

    expect(saveDraftHelper).toHaveBeenCalledTimes(1);
    expect(vi.mocked(saveDraftHelper).mock.calls[0][0].kind).toBe('phase');
    expect(savedBody()).toMatchObject({ id: 'gated-phase', onRetryCap: 'continue-degraded' });
    expect(
      container.querySelector('[data-testid="save-error-banner"]'),
      'an accepted write reports no error'
    ).toBeNull();
  });

  it('does not report success for a change the host refused (SC-012)', async () => {
    // The half that regresses silently. A surface that treated the *send* as the
    // success would leave an operator believing a phase now continues past its
    // cap when the host kept the old definition — and the disagreement surfaces
    // as a failed task hours later, in a run nobody connects to this edit.
    vi.mocked(saveDraftHelper).mockClear();
    vi.mocked(saveDraftHelper).mockResolvedValueOnce({
      status: 'rejected',
      reason: 'invalid',
      result: { errors: [{ field: 'onRetryCap', code: 'invalid-value', message: 'Unknown outcome' }] }
    });
    const container = await openGatedPhase();

    await fireEvent.change(
      container.querySelector('[data-testid="phases-retry-cap-gated-phase"]') as HTMLSelectElement,
      { target: { value: 'continue' } }
    );
    await fireEvent.click(container.querySelector('[data-testid="phases-save-all"]')!);
    await tick();

    expect(
      container.querySelector('[data-testid="save-error-banner"]'),
      'a refused write must say so'
    ).not.toBeNull();
    // And the draft is still the operator's, not the host's: a refusal that
    // silently reverted the control would lose the edit it just refused.
    expect(
      (container.querySelector('[data-testid="phases-retry-cap-gated-phase"]') as HTMLSelectElement)
        .value
    ).toBe('continue');
  });
});

describe('PipelineBuilder — Phase and Workflow cross-links', () => {
  const PHASE_A: PhaseDefinition = Object.freeze({
    id: 'speckit-specify',
    name: 'Specify',
    version: 1,
    instruction: 'Specify.'
  });
  const WORKFLOW_A: PipelineDefinition = Object.freeze({
    id: 'spec-workflow',
    name: 'Spec Workflow',
    phases: ['speckit-specify']
  });

  it('navigates from a Phase dependent Workflow badge to that Workflow in the Workflows tab, and back to the Phase definition from the node inspector', async () => {
    const { container } = render(PipelineBuilder, {
      props: { snapshot: buildSnapshot([PHASE_A], [WORKFLOW_A]), initialTab: 'phases' }
    });

    await fireEvent.click(
      container.querySelector('[data-testid="phases-list-item-speckit-specify"]') as HTMLButtonElement
    );
    await tick();

    const depBtn = container.querySelector(
      '[data-testid="phase-dependent-workflow-spec-workflow"]'
    ) as HTMLButtonElement;
    expect(depBtn).not.toBeNull();
    expect(depBtn.textContent).toBe('Spec Workflow');

    await fireEvent.click(depBtn);
    await tick();

    const wfToggle = container.querySelector(
      '[data-testid="workflow-picker-toggle"]'
    ) as HTMLButtonElement;
    expect(wfToggle).not.toBeNull();
    expect(wfToggle.textContent).toContain('Spec Workflow');

    await fireEvent.click(
      container.querySelector('[data-testid="workflow-node-0"]') as HTMLButtonElement
    );
    await tick();

    const openPhaseBtn = container.querySelector(
      '[data-testid="workflow-inspector-open-phase-0"]'
    ) as HTMLButtonElement;
    expect(openPhaseBtn).not.toBeNull();
    await fireEvent.click(openPhaseBtn);
    await tick();

    expect(container.querySelector('[data-testid="phases-editor-speckit-specify"]')).not.toBeNull();
  });
});

// The redesign heads the open Phase's editor page with its name as a title rather
// than an input, so these edit the name in the Basics form's field.
describe('PipelineBuilder — FR-R5-F10 draft persistence and bounded undo history', () => {
  const PHASE_ONE: PhaseDefinition = Object.freeze({
    id: 'phase-one',
    name: 'Phase One',
    version: 1,
    instruction: 'Original instruction.'
  });
  const PHASE_TWO: PhaseDefinition = Object.freeze({
    id: 'phase-two',
    name: 'Phase Two',
    version: 1,
    instruction: 'Second instruction.'
  });

  it('persists unsaved Phase drafts and selection across unmount/remount while preserving isLiveMode', async () => {
    mockedWebviewState = { isLiveMode: false };
    const snap = buildSnapshot([PHASE_ONE, PHASE_TWO]);

    const first = render(PipelineBuilder, {
      props: { snapshot: snap, initialTab: 'phases' }
    });
    await tick();

    await fireEvent.click(
      first.container.querySelector('[data-testid="phases-list-item-phase-one"]') as HTMLButtonElement
    );
    await tick();

    const nameInput = first.container.querySelector(
      '[data-testid="phases-name-field-phase-one"]'
    ) as HTMLInputElement;
    await fireEvent.input(nameInput, { target: { value: 'Phase One Edited' } });
    await tick();

    // Unmount (simulate webview hide/dispose without retainContextWhenHidden)
    first.unmount();

    expect((mockedWebviewState as { isLiveMode?: boolean }).isLiveMode).toBe(false);

    // Remount with the same snapshot
    const second = render(PipelineBuilder, {
      props: { snapshot: snap }
    });
    await tick();

    const restoredName = second.container.querySelector(
      '[data-testid="phases-name-field-phase-one"]'
    ) as HTMLInputElement | null;
    expect(restoredName).not.toBeNull();
    expect(restoredName?.value).toBe('Phase One Edited');
    expect((mockedWebviewState as { isLiveMode?: boolean }).isLiveMode).toBe(false);
  });

  it('merges dirty Phase drafts onto a newer catalog revision without losing operator edits', async () => {
    const snapV1 = buildSnapshot([PHASE_ONE, PHASE_TWO]);
    const first = render(PipelineBuilder, {
      props: { snapshot: snapV1, initialTab: 'phases' }
    });
    await tick();

    await fireEvent.click(
      first.container.querySelector('[data-testid="phases-list-item-phase-one"]') as HTMLButtonElement
    );
    await tick();
    await fireEvent.input(
      first.container.querySelector('[data-testid="phases-name-field-phase-one"]') as HTMLInputElement,
      { target: { value: 'Dirty Phase One' } }
    );
    await tick();
    first.unmount();

    // Host catalog advances revision and updates PHASE_TWO while PHASE_ONE stays dirty
    const snapV2Base = buildSnapshot([
      PHASE_ONE,
      { ...PHASE_TWO, name: 'Phase Two Updated From Host' }
    ]);
    const snapV2: WorkflowSnapshot = {
      ...snapV2Base,
      phaseCatalog: {
        ...snapV2Base.phaseCatalog!,
        revision: 'rev-2'
      }
    };

    const second = render(PipelineBuilder, {
      props: { snapshot: snapV2 }
    });
    await tick();

    const restoredOne = second.container.querySelector(
      '[data-testid="phases-name-field-phase-one"]'
    ) as HTMLInputElement | null;
    expect(restoredOne?.value).toBe('Dirty Phase One');

    // The restored selection reopens Phase One's editor page, which stands in for
    // the list, so the breadcrumb leads back to the list before Phase Two is opened.
    await fireEvent.click(
      second.container.querySelector('[data-testid="phases-editor-back"]') as HTMLButtonElement
    );
    await fireEvent.click(
      second.container.querySelector('[data-testid="phases-list-item-phase-two"]') as HTMLButtonElement
    );
    await tick();
    const updatedTwo = second.container.querySelector(
      '[data-testid="phases-name-field-phase-two"]'
    ) as HTMLInputElement | null;
    expect(updatedTwo?.value).toBe('Phase Two Updated From Host');
  });

  it('bounds Phase undo history at 50 entries and truncates redo tail on branched edit', async () => {
    const snap = buildSnapshot([PHASE_ONE]);
    const { container } = render(PipelineBuilder, {
      props: { snapshot: snap, initialTab: 'phases' }
    });
    await tick();

    await fireEvent.click(
      container.querySelector('[data-testid="phases-list-item-phase-one"]') as HTMLButtonElement
    );
    await tick();

    const nameInput = container.querySelector(
      '[data-testid="phases-name-field-phase-one"]'
    ) as HTMLInputElement;

    for (let i = 1; i <= 60; i += 1) {
      await fireEvent.input(nameInput, { target: { value: `Edit ${i}` } });
      await tick();
    }
    const { flushPersistedBuilderState } = await import('../../lib/builder-webview-state');
    flushPersistedBuilderState();

    const persisted = (mockedWebviewState as {
      builderState?: { phaseSlice?: { history?: unknown[] } };
    } | undefined)?.builderState?.phaseSlice;
    expect(persisted?.history?.length).toBeLessThanOrEqual(50);

    // The redesign's editor page puts Undo and Redo in its header as icon buttons,
    // named by their labels rather than their text.
    const editorPage = container.querySelector('[data-testid="phases-editor-phase-one"]')!;
    const undoBtn = editorPage.querySelector('[aria-label="Undo"]') as HTMLButtonElement;
    const redoBtn = editorPage.querySelector('[aria-label="Redo"]') as HTMLButtonElement;
    await fireEvent.click(undoBtn);
    await tick();
    expect(redoBtn.disabled).toBe(false);

    await fireEvent.input(nameInput, { target: { value: 'Branched Edit' } });
    await tick();
    expect(redoBtn.disabled).toBe(true);
  });

  // Finding 17 of the webview port review. A step from before a save holds rows
  // the catalog has moved on from, and stepping back to it leaves no pending
  // edit, so Save stayed off while the editor showed what the save replaced.
  it('starts Undo afresh from the rows a save is adopted as', async () => {
    const { container, rerender } = render(PipelineBuilder, {
      props: { snapshot: buildSnapshot([PHASE_ONE]), initialTab: 'phases' }
    });
    await tick();
    await fireEvent.click(
      container.querySelector('[data-testid="phases-list-item-phase-one"]') as HTMLButtonElement
    );
    await tick();
    const nameInput = () =>
      container.querySelector('[data-testid="phases-name-field-phase-one"]') as HTMLInputElement;
    const undoBtn = () =>
      container.querySelector('[data-testid="phases-editor-phase-one"] [aria-label="Undo"]') as HTMLButtonElement;

    await fireEvent.input(nameInput(), { target: { value: 'Saved Name' } });
    await tick();
    await fireEvent.click(container.querySelector('[data-testid="phases-save-all"]')!);
    await tick();
    const saved = buildSnapshot([{ ...PHASE_ONE, name: 'Saved Name' }]);
    await rerender({
      snapshot: { ...saved, phaseCatalog: { ...saved.phaseCatalog!, revision: 'rev-2' } },
      initialTab: 'phases'
    });
    await tick();

    expect(nameInput().value).toBe('Saved Name');
    expect(undoBtn().disabled).toBe(true);

    await fireEvent.input(nameInput(), { target: { value: 'Next Edit' } });
    await tick();
    expect(undoBtn().disabled).toBe(false);
    await fireEvent.click(undoBtn());
    await tick();
    expect(nameInput().value).toBe('Saved Name');
  });

  // A save refused as stale replays its edit over the newer catalog's rows, and
  // the edit stays pending. A step from before the replay holds the rows the
  // newer catalog replaced, so Undo and then Save would write them back.
  it('starts Undo afresh from the rows a refused save is rebased onto', async () => {
    vi.mocked(saveDraftHelper).mockResolvedValueOnce({
      status: 'rejected', reason: 'stale-catalog',
      result: { currentRevision: 'rev-2' }
    });
    const { container, rerender } = render(PipelineBuilder, {
      props: { snapshot: buildSnapshot([PHASE_ONE, PHASE_TWO]), initialTab: 'phases' }
    });
    await tick();
    await fireEvent.click(
      container.querySelector('[data-testid="phases-list-item-phase-one"]') as HTMLButtonElement
    );
    await tick();
    const nameInput = () =>
      container.querySelector('[data-testid="phases-name-field-phase-one"]') as HTMLInputElement;
    const undoBtn = () =>
      container.querySelector('[data-testid="phases-editor-phase-one"] [aria-label="Undo"]') as HTMLButtonElement;

    await fireEvent.input(nameInput(), { target: { value: 'Local Edit' } });
    await tick();
    await fireEvent.click(container.querySelector('[data-testid="phases-save-all"]')!);
    await tick();
    const newer = buildSnapshot([PHASE_ONE, { ...PHASE_TWO, name: 'Concurrent Edit' }]);
    await rerender({
      snapshot: { ...newer, phaseCatalog: { ...newer.phaseCatalog!, revision: 'rev-2' } },
      initialTab: 'phases'
    });
    await tick();

    expect(nameInput().value).toBe('Local Edit');
    expect(undoBtn().disabled).toBe(true);

    await fireEvent.input(nameInput(), { target: { value: 'Next Edit' } });
    await tick();
    await fireEvent.click(undoBtn());
    await tick();
    expect(nameInput().value).toBe('Local Edit');
    expect(undoBtn().disabled).toBe(true);
    expect(
      (container.querySelector('[data-testid="phases-save-all"]') as HTMLButtonElement).disabled
    ).toBe(false);
  });

  it('H05: deleting fields or replacing instruction with skill in Raw JSON removes omitted keys on save', async () => {
    vi.mocked(saveDraftHelper).mockClear();
    const rich: PhaseDefinition = Object.freeze({
      id: 'json-phase',
      name: 'Json Phase',
      description: 'Remove me',
      instruction: 'Old instruction.',
      retryCondition: 'remaining > 0'
    }) as unknown as PhaseDefinition;

    const { container } = render(PipelineBuilder, {
      props: { snapshot: buildSnapshot([rich]), initialTab: 'phases' }
    });
    await tick();
    await fireEvent.click(
      container.querySelector('[data-testid="phases-list-item-json-phase"]') as HTMLButtonElement
    );
    await tick();

    // Toggle to Raw JSON editor
    await fireEvent.click(
      container.querySelector('[data-testid="phases-raw-json-toggle"]') as HTMLButtonElement
    );
    await tick();

    const textarea = container.querySelector('[data-testid="raw-json-input"]') as HTMLTextAreaElement;
    // Delete description + retryCondition and replace instruction with skill
    const replacement = JSON.stringify(
      { id: 'json-phase', name: 'Json Phase', version: 1, skill: 'new-skill' },
      null,
      2
    );
    await fireEvent.input(textarea, { target: { value: replacement } });
    await tick();
    await fireEvent.click(
      container.querySelector('[data-testid="raw-json-save"]') as HTMLButtonElement
    );
    await tick();

    await fireEvent.click(container.querySelector('[data-testid="phases-save-all"]')!);
    await tick();

    expect(saveDraftHelper).toHaveBeenCalledTimes(1);
    const body = vi.mocked(saveDraftHelper).mock.calls[0][0].body as Record<string, unknown>;
    expect(body.skill).toBe('new-skill');
    expect('instruction' in body).toBe(false);
    expect('description' in body).toBe(false);
    expect('retryCondition' in body).toBe(false);
  });

  it('O17: saving JSON that renames a new Phase keeps the Raw JSON editor open', async () => {
    const { container } = render(PipelineBuilder, {
      props: { snapshot: buildSnapshot([PHASE_ONE]), initialTab: 'phases' }
    });
    await tick();
    await fireEvent.click(container.querySelector('[data-testid="phases-add"]')!);
    await tick();

    await fireEvent.click(container.querySelector('[data-testid="phases-raw-json-toggle"]')!);
    await tick();
    expect(container.querySelector('[data-testid="raw-json-phase-editor"]')).not.toBeNull();

    const textarea = container.querySelector('[data-testid="raw-json-input"]') as HTMLTextAreaElement;
    const renamed = JSON.stringify(
      { id: 'custom-new-phase', name: 'Custom New Phase', version: 1, instruction: 'Do it.' },
      null,
      2
    );
    await fireEvent.input(textarea, { target: { value: renamed } });
    await tick();
    await fireEvent.click(container.querySelector('[data-testid="raw-json-save"]')!);
    await tick();

    expect(container.querySelector('[data-testid="raw-json-phase-editor"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="phases-editor-custom-new-phase"]')).not.toBeNull();
  });

  it('H26: Undo after New/Duplicate unlocks the Phases tab, clears dirty state, and restores edited Phases on Redo', async () => {
    const { container } = render(PipelineBuilder, {
      props: { snapshot: buildSnapshot([PHASE_ONE, PHASE_TWO]), initialTab: 'phases' }
    });
    await tick();

    // 1. New -> Undo: list returns, Add is unlocked, another Phase can open, Redo brings New back.
    await fireEvent.click(container.querySelector('[data-testid="phases-add"]')!);
    await tick();
    await fireEvent.click(container.querySelector('[aria-label="Undo"]')!);
    await tick();
    expect(container.querySelector('[data-testid="phases-list-item-phase-one"]')).not.toBeNull();
    expect(
      (container.querySelector('[data-testid="phases-add"]') as HTMLButtonElement).disabled
    ).toBe(false);

    await fireEvent.click(container.querySelector('[data-testid="phases-list-item-phase-one"]')!);
    await tick();
    await fireEvent.click(container.querySelector('[aria-label="Redo"]')!);
    await tick();
    expect(container.querySelector('[data-testid="phases-editor-new-phase"]')).not.toBeNull();

    // Undo back to clean state
    await fireEvent.click(container.querySelector('[aria-label="Undo"]')!);
    await tick();

    // 2. Duplicate first of two Phases -> Undo: list returns, not Phase Two.
    await fireEvent.click(container.querySelector('[data-testid="phases-list-item-phase-one"]')!);
    await tick();
    await fireEvent.click(container.querySelector('[data-testid="phases-duplicate"]')!);
    await tick();
    await fireEvent.click(container.querySelector('[aria-label="Undo"]')!);
    await tick();
    expect(container.querySelector('[data-testid="phases-editor-phase-two"]')).toBeNull();
    expect(container.querySelector('[data-testid="phases-list-item-phase-one"]')).not.toBeNull();

    // 3. Edit a name -> Undo clears Save and Unsaved changes; Redo brings both back.
    await fireEvent.click(container.querySelector('[data-testid="phases-list-item-phase-one"]')!);
    await tick();
    const nameInput = () =>
      container.querySelector('[data-testid="phases-name-field-phase-one"]') as HTMLInputElement;
    const saveBtn = () =>
      container.querySelector('[data-testid="phases-save-all"]') as HTMLButtonElement;
    await fireEvent.input(nameInput(), { target: { value: 'Temporary Name' } });
    await tick();
    expect(saveBtn().disabled).toBe(false);
    expect(container.querySelector('[data-testid="phases-editor-unsaved"]')).not.toBeNull();

    await fireEvent.click(container.querySelector('[aria-label="Undo"]')!);
    await tick();
    expect(saveBtn().disabled).toBe(true);
    expect(container.querySelector('[data-testid="phases-editor-unsaved"]')).toBeNull();

    await fireEvent.click(container.querySelector('[aria-label="Redo"]')!);
    await tick();
    expect(saveBtn().disabled).toBe(false);
    expect(container.querySelector('[data-testid="phases-editor-unsaved"]')).not.toBeNull();

    // 4. Revert -> open Phase Two -> Undo opens Phase One with its edit pending.
    await fireEvent.click(container.querySelector('[data-testid="phases-revert"]')!);
    await tick();
    await fireEvent.click(container.querySelector('[data-testid="phases-list-item-phase-two"]')!);
    await tick();
    await fireEvent.click(container.querySelector('[aria-label="Undo"]')!);
    await tick();
    expect(container.querySelector('[data-testid="phases-editor-phase-one"]')).not.toBeNull();
    expect(saveBtn().disabled).toBe(false);
    expect(nameInput().value).toBe('Temporary Name');
  });

  it('H08: saves a typed retry condition immediately without waiting 200ms and updates box on Undo', async () => {
    vi.mocked(saveDraftHelper).mockClear();
    const withRetry: PhaseDefinition = Object.freeze({
      id: 'retry-p',
      name: 'Retry Phase',
      instruction: 'Check remaining_items and count.',
      retryCondition: 'remaining_items > 0'
    }) as unknown as PhaseDefinition;

    const { container } = render(PipelineBuilder, {
      props: { snapshot: buildSnapshot([withRetry]), initialTab: 'phases' }
    });
    await tick();
    await fireEvent.click(container.querySelector('[data-testid="phases-list-item-retry-p"]')!);
    await tick();

    const rcInput = () =>
      container.querySelector('[data-testid="retry-condition-input"]') as HTMLTextAreaElement;
    await fireEvent.input(rcInput(), { target: { value: 'count > 2' } });
    await tick();

    // Save immediately (without waiting 200ms) sends the newly typed condition.
    await fireEvent.click(container.querySelector('[data-testid="phases-save-all"]')!);
    await tick();
    expect(saveDraftHelper).toHaveBeenCalledTimes(1);
    expect((vi.mocked(saveDraftHelper).mock.calls[0][0].body as Record<string, unknown>).retryCondition).toBe(
      'count > 2'
    );

    // Undo in a second instance updates the textarea immediately to match stored state.
    cleanup();
    mockedWebviewState = undefined;
    const second = render(PipelineBuilder, {
      props: { snapshot: buildSnapshot([withRetry]), initialTab: 'phases' }
    });
    await tick();
    await fireEvent.click(second.container.querySelector('[data-testid="phases-list-item-retry-p"]')!);
    await tick();
    const box = () =>
      second.container.querySelector('[data-testid="retry-condition-input"]') as HTMLTextAreaElement;
    await fireEvent.input(box(), { target: { value: 'count > 5' } });
    await tick();
    await fireEvent.click(second.container.querySelector('[aria-label="Undo"]')!);
    await tick();
    expect(box().value).toBe('remaining_items > 0');
  });

  it('M006: Undo updates the Raw JSON view so saving does not reinstate the undone value', async () => {
    const { container } = render(PipelineBuilder, {
      props: { snapshot: buildSnapshot([PHASE_ONE]), initialTab: 'phases' }
    });
    await tick();
    await fireEvent.click(container.querySelector('[data-testid="phases-list-item-phase-one"]')!);
    await tick();
    await fireEvent.click(container.querySelector('[data-testid="phases-raw-json-toggle"]')!);
    await tick();

    const jsonBox = () =>
      container.querySelector('[data-testid="raw-json-input"]') as HTMLTextAreaElement;
    await fireEvent.input(jsonBox(), {
      target: {
        value: JSON.stringify(
          { id: 'phase-one', name: 'Renamed In Json', version: 1, instruction: 'Do one.' },
          null,
          2
        )
      }
    });
    await tick();
    await fireEvent.click(container.querySelector('[data-testid="raw-json-save"]')!);
    await tick();
    expect(jsonBox().value).toContain('"name": "Renamed In Json"');

    await fireEvent.click(container.querySelector('[aria-label="Undo"]')!);
    await tick();
    expect(jsonBox().value).toContain('"name": "Phase One"');
    expect(jsonBox().value).not.toContain('Renamed In Json');
  });

  it('L003: locks a new Phase ID field and ignores updates while a save is pending', async () => {
    let settleSave!: (res: { status: 'accepted' }) => void;
    vi.mocked(saveDraftHelper).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          settleSave = resolve;
        })
    );

    const { container } = render(PipelineBuilder, {
      props: { snapshot: buildSnapshot([PHASE_ONE]), initialTab: 'phases' }
    });
    await tick();
    await fireEvent.click(container.querySelector('[data-testid="phases-add"]')!);
    await tick();

    const idInput = () =>
      [...container.querySelectorAll('.form-field')]
        .find((field) => field.querySelector('.form-label')?.textContent === 'ID')!
        .querySelector('input') as HTMLInputElement;
    expect(idInput().readOnly).toBe(false);

    await fireEvent.click(container.querySelector('[data-testid="phases-save-all"]')!);
    await tick();
    expect(idInput().readOnly).toBe(true);

    // Attempted input during pending save does not mutate the Phase id.
    await fireEvent.input(idInput(), { target: { value: 'lost-id' } });
    await tick();
    expect(container.querySelector('[data-testid="phases-editor-new-phase"]')).not.toBeNull();

    settleSave({ status: 'accepted' });
    await tick();
  });

  it('O10: surfaces an explicit notice when rebasing an edited Phase onto a catalog with host-side changes to that Phase', async () => {
    vi.mocked(saveDraftHelper).mockResolvedValueOnce({
      status: 'rejected',
      reason: 'stale-catalog',
      result: { currentRevision: 'rev-2' }
    });
    const { container, rerender } = render(PipelineBuilder, {
      props: { snapshot: buildSnapshot([PHASE_ONE]), initialTab: 'phases' }
    });
    await tick();
    await fireEvent.click(container.querySelector('[data-testid="phases-list-item-phase-one"]')!);
    await tick();
    const nameInput = container.querySelector(
      '[data-testid="phases-name-field-phase-one"]'
    ) as HTMLInputElement;
    await fireEvent.input(nameInput, { target: { value: 'Local Name Edit' } });
    await tick();
    await fireEvent.click(container.querySelector('[data-testid="phases-save-all"]')!);
    await tick();

    // Host changed PHASE_ONE's description concurrently.
    const newer = buildSnapshot([{ ...PHASE_ONE, description: 'Host concurrent description' }]);
    await rerender({
      snapshot: { ...newer, phaseCatalog: { ...newer.phaseCatalog!, revision: 'rev-2' } },
      initialTab: 'phases'
    });
    await tick();

    const banner = container.querySelector('[data-testid="save-error-banner"]');
    expect(banner).not.toBeNull();
    expect(banner!.textContent).toContain('description');
    expect(banner!.textContent).toContain('Your local draft was kept');
  });

  it('M002: reopening Builder onto a newer catalog revision resets Phase Undo history so old catalog rows cannot be restored', async () => {
    const first = render(PipelineBuilder, {
      props: { snapshot: buildSnapshot([PHASE_ONE, PHASE_TWO]), initialTab: 'phases' }
    });
    await tick();
    await fireEvent.click(first.container.querySelector('[data-testid="phases-list-item-phase-one"]')!);
    await tick();
    await fireEvent.input(
      first.container.querySelector('[data-testid="phases-name-field-phase-one"]') as HTMLInputElement,
      { target: { value: 'Dirty Phase One' } }
    );
    await tick();
    first.unmount();

    const newerBase = buildSnapshot([PHASE_ONE, { ...PHASE_TWO, name: 'Host Updated Two' }]);
    const newerSnap: WorkflowSnapshot = {
      ...newerBase,
      phaseCatalog: { ...newerBase.phaseCatalog!, revision: 'rev-reopen-2' }
    };
    const second = render(PipelineBuilder, {
      props: { snapshot: newerSnap, initialTab: 'phases' }
    });
    await tick();

    const undoBtn = second.container.querySelector(
      '[data-testid="phases-editor-phase-one"] [aria-label="Undo"]'
    ) as HTMLButtonElement;
    expect(undoBtn.disabled).toBe(true);
  });

  it('M062: writes persisted webview state at most once per Phase edit keystroke', async () => {
    const { setWebviewState } = await import('../../lib/vscode-api');
    const { flushPersistedBuilderState } = await import('../../lib/builder-webview-state');
    const { container } = render(PipelineBuilder, {
      props: { snapshot: buildSnapshot([PHASE_ONE]), initialTab: 'phases' }
    });
    await tick();
    await fireEvent.click(container.querySelector('[data-testid="phases-list-item-phase-one"]')!);
    await tick();

    vi.mocked(setWebviewState).mockClear();
    await fireEvent.input(
      container.querySelector('[data-testid="phases-name-field-phase-one"]') as HTMLInputElement,
      { target: { value: 'Single Write Edit' } }
    );
    await tick();

    expect(vi.mocked(setWebviewState).mock.calls.length).toBeLessThanOrEqual(1);
    flushPersistedBuilderState();
    expect(vi.mocked(setWebviewState)).toHaveBeenCalledTimes(1);
  });

  it('M090: persists unsaved model edits across unmount/remount, keeps base revision on newer snapshot, survives Phase edits, and clears on Save/Revert', async () => {
    const { container, unmount } = render(PipelineBuilder, {
      props: { snapshot: buildSnapshot([PHASE_ONE], [], ['claude-a']), initialTab: 'models' }
    });
    await tick();

    const modelInput = container.querySelector('[aria-label="claude model 1"]') as HTMLInputElement;
    await fireEvent.input(modelInput, { target: { value: 'claude-edited' } });
    await tick();

    // Editing a Phase must not erase the persisted modelSlice.
    await fireEvent.click(container.querySelector('#builder-tab-phases')!);
    await tick();
    await fireEvent.click(container.querySelector('[data-testid="phases-list-item-phase-one"]')!);
    await tick();
    await fireEvent.input(
      container.querySelector('[data-testid="phases-name-field-phase-one"]') as HTMLInputElement,
      { target: { value: 'Phase Edited Too' } }
    );
    await tick();
    unmount();

    // 1. Remount at same revision restores the edited model.
    const sameRev = render(PipelineBuilder, {
      props: { snapshot: buildSnapshot([PHASE_ONE], [], ['claude-a']), initialTab: 'models' }
    });
    await tick();
    expect(
      (sameRev.container.querySelector('[aria-label="claude model 1"]') as HTMLInputElement).value
    ).toBe('claude-edited');
    sameRev.unmount();

    // 2. Remount at newer revision keeps the edit AND original baseRevision for stale-check on Save.
    vi.mocked(saveModelsHelper).mockClear();
    const newerRev = render(PipelineBuilder, {
      props: { snapshot: buildSnapshot([PHASE_ONE], [], ['claude-host-new']), initialTab: 'models' }
    });
    await tick();
    expect(
      (newerRev.container.querySelector('[aria-label="claude model 1"]') as HTMLInputElement).value
    ).toBe('claude-edited');
    await fireEvent.click(newerRev.container.querySelector('[data-testid="models-save"]')!);
    await tick();
    expect(saveModelsHelper).toHaveBeenCalledWith(
      expect.objectContaining({ claude: ['claude-edited'] }),
      'claude-a'
    );

    // Save cleared persisted modelSlice.
    expect(
      (mockedWebviewState as { builderState?: { modelSlice?: unknown } } | undefined)?.builderState
        ?.modelSlice
    ).toBeNull();

    // Edit again and Revert clears persisted modelSlice too.
    await fireEvent.input(
      newerRev.container.querySelector('[aria-label="claude model 1"]') as HTMLInputElement,
      { target: { value: 'claude-temp' } }
    );
    await tick();
    expect(
      (mockedWebviewState as { builderState?: { modelSlice?: unknown } } | undefined)?.builderState
        ?.modelSlice
    ).not.toBeNull();
    await fireEvent.click(newerRev.container.querySelector('[data-testid="models-revert"]')!);
    await tick();
    expect(
      (mockedWebviewState as { builderState?: { modelSlice?: unknown } } | undefined)?.builderState
        ?.modelSlice
    ).toBeNull();
  });

  it('H11: saves a Phase with nested capabilities and resultContract as a structuredClone-safe payload', async () => {
    vi.mocked(saveDraftHelper).mockClear();
    const richPhase: PhaseDefinition = Object.freeze({
      id: 'rich-phase',
      name: 'Rich Phase',
      instruction: 'Inspect and report.'
    }) as unknown as PhaseDefinition;
    const baseSnap = buildSnapshot([richPhase]);
    const richRecord = baseSnap.phaseCatalog!.records[0];
    const snap: WorkflowSnapshot = {
      ...baseSnap,
      phaseCatalog: {
        ...baseSnap.phaseCatalog!,
        records: [
          {
            ...richRecord,
            definition: {
              ...richRecord.definition!,
              capabilities: ['workspace-write', 'network'],
              resultContract: {
                version: 1,
                operator: 'structured-result',
                operatorVersion: 1,
                source: { kind: 'backend-result' },
                fields: [
                  { fieldId: 'approved', type: 'boolean', required: true, selector: ['approved'] },
                  { fieldId: 'notes', type: 'string', required: false, selector: ['notes'] }
                ],
                completion: {
                  version: 1,
                  kind: 'typed',
                  test: {
                    left: { source: 'result-field', fieldId: 'approved' },
                    operator: 'equals',
                    right: true
                  }
                }
              }
            }
          }
        ]
      }
    };

    const { container } = render(PipelineBuilder, {
      props: { snapshot: snap, initialTab: 'phases' }
    });
    await tick();
    await fireEvent.click(
      container.querySelector('[data-testid="phases-list-item-rich-phase"]') as HTMLButtonElement
    );
    await tick();

    const nameInput = container.querySelector(
      '[data-testid="phases-name-field-rich-phase"]'
    ) as HTMLInputElement;
    await fireEvent.input(nameInput, { target: { value: 'Rich Phase Edited' } });
    await tick();

    await fireEvent.click(container.querySelector('[data-testid="phases-save-all"]')!);
    await tick();

    expect(saveDraftHelper).toHaveBeenCalledTimes(1);
    const req = vi.mocked(saveDraftHelper).mock.calls[0][0];
    expect(() => structuredClone(req)).not.toThrow();
    expect(req.body).toMatchObject({
      id: 'rich-phase',
      name: 'Rich Phase Edited',
      capabilities: ['workspace-write', 'network'],
      resultContract: {
        version: 1,
        operator: 'structured-result',
        operatorVersion: 1,
        source: { kind: 'backend-result' },
        fields: [
          { fieldId: 'approved', type: 'boolean', required: true, selector: ['approved'] },
          { fieldId: 'notes', type: 'string', required: false, selector: ['notes'] }
        ],
        completion: {
          version: 1,
          kind: 'typed',
          test: {
            left: { source: 'result-field', fieldId: 'approved' },
            operator: 'equals',
            right: true
          }
        }
      }
    });
  });

  it('O10: rebases dirty Phase draft on background catalog update and surfaces notice without Save rejected prefix', async () => {
    const phase: PhaseDefinition = Object.freeze({
      id: 'bg-phase',
      name: 'Original Name',
      version: 1,
      instruction: 'Original instruction.'
    });
    const initial = buildSnapshot([phase]);
    const { container, rerender } = render(PipelineBuilder, {
      props: { snapshot: initial, initialTab: 'phases' }
    });
    await fireEvent.click(container.querySelector('[data-testid="phases-list-item-bg-phase"]')!);
    await fireEvent.input(container.querySelector('[data-testid="phases-name-field-bg-phase"]')!, {
      target: { value: 'Local Name' }
    });
    const updatedBase = buildSnapshot([
      { ...phase, name: 'Host Updated Name', instruction: 'Host Updated Instruction.' }
    ]);
    const updated = {
      ...updatedBase,
      phaseCatalog: {
        ...updatedBase.phaseCatalog!,
        revision: 'bg-rev-2'
      }
    } as WorkflowSnapshot;
    await rerender({ snapshot: updated, initialTab: 'phases' });
    await tick();

    const banner = container.querySelector('[data-testid="save-error-banner"]');
    expect(banner?.textContent).toContain('Catalog updated while you were editing "bg-phase"');
    expect(banner?.textContent).not.toContain('Save rejected:');
  });
});
