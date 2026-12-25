// Feature 012 — Claude auto-compact override field in GeneralSettingsTab.
//
// Covers:
//   - Empty input when snapshot value is undefined.
//   - Numeric input populated when snapshot has a value in [1, 100].
//   - Saving empty input dispatches { 'claude.autoCompactPctOverride': null }.
//   - Saving a valid integer dispatches { 'claude.autoCompactPctOverride': <int> }.
//
// The saves press the page header's Save, the only one the Settings redesign left, so those
// cases render the whole surface.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, cleanup, fireEvent, waitFor } from '@testing-library/svelte';
import GeneralSettingsTab from '../GeneralSettingsTab.svelte';
import SettingsSurface from '../../SettingsSurface.svelte';
import { CMD_SAVE_GENERAL_SETTINGS } from '../../../lib/messages';
import type { WorkflowSnapshot, GeneralSettings } from '../../../lib/snapshot-types';
import { IDLE_GENERAL_SETTINGS } from '../../../lib/snapshot-types';
import { foldLegacyRun } from '../../../lib/__tests__/queue-runtime-fixture';
import { GENERAL_SETTINGS_DESCRIPTIONS } from '../GeneralSettingsTab.descriptions';

const postCommandSpy = vi.fn(
  (_cmd: string, _payload: unknown) => ({ correlationId: 'corr-test' })
);
vi.mock('../../../lib/vscode-api', () => ({
  postCommand: (cmd: string, payload: unknown) => postCommandSpy(cmd, payload)
}));
vi.mock('../../../lib/snapshot-store.svelte', () => ({
  snapshotStore: {
    markPending: vi.fn(),
    onceAck: vi.fn()
  }
}));

beforeEach(() => {
  postCommandSpy.mockClear();
});
afterEach(() => cleanup());

async function pressPageSave(container: HTMLElement): Promise<void> {
  await fireEvent.click(container.querySelector('[data-testid="settings-save"]') as HTMLButtonElement);
  await waitFor(() => expect(postCommandSpy).toHaveBeenCalledOnce());
}

function buildGeneralSettings(autoCompact: number | undefined): GeneralSettings {
  return Object.freeze({
    ...IDLE_GENERAL_SETTINGS,
    claudeAutoCompactPctOverride: autoCompact,
    scopes: Object.freeze({
      ...IDLE_GENERAL_SETTINGS.scopes,
      claudeAutoCompactPctOverride: autoCompact === undefined ? 'default' : 'workspace'
    })
  }) as unknown as GeneralSettings;
}

function buildSnapshot(gs: GeneralSettings): WorkflowSnapshot {
  return Object.freeze({
    schemaVersion: 4,
    isPrimary: true,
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
    availablePipelines: Object.freeze([]),
    availablePhases: Object.freeze([]),
    availableModels: Object.freeze([]),
    generalSettings: gs
  }) as unknown as unknown as WorkflowSnapshot;
}

describe('Feature 012 — GeneralSettingsTab autoCompactPctOverride field', () => {
  it('renders the field with empty value when override is undefined', () => {
    const snap = buildSnapshot(buildGeneralSettings(undefined));
    const { container } = render(GeneralSettingsTab, { props: { snapshot: snap } });
    const input = container.querySelector(
      '[data-testid="general-settings-input-claudeAutoCompactPctOverride"]'
    ) as HTMLInputElement | null;
    expect(input).not.toBeNull();
    expect(input!.type).toBe('number');
    expect(input!.min).toBe('1');
    expect(input!.max).toBe('100');
    expect(input!.value).toBe('');
  });

  it('renders the field populated with 80 when override is 80', () => {
    const snap = buildSnapshot(buildGeneralSettings(80));
    const { container } = render(GeneralSettingsTab, { props: { snapshot: snap } });
    const input = container.querySelector(
      '[data-testid="general-settings-input-claudeAutoCompactPctOverride"]'
    ) as HTMLInputElement | null;
    expect(input).not.toBeNull();
    expect(input!.value).toBe('80');
  });

  it('dispatches { "claude.autoCompactPctOverride": <int> } on save', async () => {
    const snap = buildSnapshot(buildGeneralSettings(undefined));
    const { container } = render(SettingsSurface, { props: { snapshot: snap } });
    const input = container.querySelector(
      '[data-testid="general-settings-input-claudeAutoCompactPctOverride"]'
    ) as HTMLInputElement;
    await fireEvent.input(input, { target: { value: '50' } });
    await pressPageSave(container);
    const [cmd, payload] = postCommandSpy.mock.calls[0];
    expect(cmd).toBe(CMD_SAVE_GENERAL_SETTINGS);
    expect(payload).toEqual({ updates: { 'claude.autoCompactPctOverride': 50 } });
  });

  it('dispatches { "claude.autoCompactPctOverride": null } when input is cleared', async () => {
    const snap = buildSnapshot(buildGeneralSettings(50));
    const { container } = render(SettingsSurface, { props: { snapshot: snap } });
    const input = container.querySelector(
      '[data-testid="general-settings-input-claudeAutoCompactPctOverride"]'
    ) as HTMLInputElement;
    await fireEvent.input(input, { target: { value: '' } });
    await pressPageSave(container);
    const [, payload] = postCommandSpy.mock.calls[0];
    expect(payload).toEqual({ updates: { 'claude.autoCompactPctOverride': null } });
  });

  it('M007: preserves fractional decimal typing (0 → 0. → 0.0 → 0.05) on spendMaxUsdPerRun without rewriting the input', async () => {
    const snap = buildSnapshot(buildGeneralSettings(undefined));
    const { container } = render(SettingsSurface, { props: { snapshot: snap } });
    const input = container.querySelector(
      '[data-testid="general-settings-input-spendMaxUsdPerRun"]'
    ) as HTMLInputElement;
    expect(input).not.toBeNull();

    // Spy on reactive writebacks to `input.value` after each keystroke. In Chromium, typing
    // `0.` reports `input.value === ''` while keeping `0.` in the edit buffer; any writeback
    // of `''` or `'0'` on `0.` / `0.0` wipes the buffer and turns `0.05` into `5`.
    const nativeDescriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
    expect(nativeDescriptor?.set).toBeDefined();
    let frameworkWrites = 0;
    let inDriver = false;
    Object.defineProperty(input, 'value', {
      configurable: true,
      get() {
        return nativeDescriptor!.get!.call(this);
      },
      set(v: string) {
        if (!inDriver) frameworkWrites += 1;
        nativeDescriptor!.set!.call(this, v);
      }
    });

    // Simulate keystrokes: '0', '0.' (DOM value '' on number input), '0.0', '0.05'.
    for (const domValue of ['0', '', '0.0', '0.05']) {
      inDriver = true;
      input.value = domValue;
      inDriver = false;
      await fireEvent.input(input);
      expect(input.value, `after input ${JSON.stringify(domValue)}`).toBe(domValue);
    }
    expect(frameworkWrites).toBe(0);

    await pressPageSave(container);
    const [, payload] = postCommandSpy.mock.calls[0];
    expect(payload).toEqual({ updates: { 'spend.maxUsdPerRun': 0.05 } });
  });
});

// Feature 285 (OD-2, FR-003) — the default select lists the effective Workflows, never a
// Pipeline row, and saves `defaultWorkflowId`. This file renders GeneralSettingsTab already.
describe('Feature 285 — GeneralSettingsTab default Workflow select', () => {
  function snapshotWith(defaultWorkflowId: string): WorkflowSnapshot {
    const gs = Object.freeze({ ...IDLE_GENERAL_SETTINGS, defaultWorkflowId }) as GeneralSettings;
    return Object.freeze({
      ...buildSnapshot(gs),
      availablePipelines: Object.freeze([{ id: 'legacy-pipe', name: 'Legacy Pipe' }]),
      workflowCatalog: Object.freeze({
        effective: Object.freeze([{ workflowId: 'wf-ship', name: 'Ship It' }])
      })
    }) as unknown as WorkflowSnapshot;
  }

  function selectOf(container: HTMLElement): HTMLSelectElement {
    const select = container.querySelector(
      '[data-testid="general-settings-input-defaultWorkflowId"]'
    );
    expect(select).not.toBeNull();
    return select as HTMLSelectElement;
  }

  it('lists the effective Workflows and no Pipeline row', () => {
    const { container } = render(GeneralSettingsTab, { props: { snapshot: snapshotWith('') } });
    const labels = Array.from(selectOf(container).options).map((o) => o.textContent.trim());
    expect(labels).toEqual(['No default', 'Ship It (wf-ship)']);
  });

  it('keeps a stored value no effective Workflow carries as its own row', () => {
    const { container } = render(GeneralSettingsTab, {
      props: { snapshot: snapshotWith('legacy-pipe') }
    });
    const select = selectOf(container);
    expect(select.value).toBe('legacy-pipe');
    expect(Array.from(select.options).map((o) => o.value)).toEqual(['legacy-pipe', 'wf-ship']);
  });

  it('saves the choice under `defaultWorkflowId`', async () => {
    const { container } = render(SettingsSurface, { props: { snapshot: snapshotWith('') } });
    const select = selectOf(container);
    select.value = 'wf-ship';
    await fireEvent.change(select);
    await pressPageSave(container);
    const call = postCommandSpy.mock.calls.at(0);
    expect(call?.at(1)).toEqual({ updates: { defaultWorkflowId: 'wf-ship' } });
  });

  it('describes the composer preselection and the deprecated fallback (FR-004, FR-006a)', () => {
    // The tab shows the new key only, so its text names the old key that can still answer.
    const body = GENERAL_SETTINGS_DESCRIPTIONS.defaultWorkflowId.body;
    expect(body).toContain('Add work');
    expect(body).toContain('schegent.defaultPipelineId');
    expect(body).not.toContain('/speckit-auto');
  });
});
