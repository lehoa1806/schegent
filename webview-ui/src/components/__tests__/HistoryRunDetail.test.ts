// Feature 103 (T046, T047, T048, T091 — US4, FR-024, FR-026, FR-027, FR-053)
// — one run, understood in full.
//
// The detail joins two sources that fail independently. The recorded fields
// come from the row the list already holds, so they are present whenever the
// row is. Cost and phase counts come from a run-scoped metrics read that can
// answer three different ways, and T091 exists because the obvious
// implementation collapses them into two: a run with no rollup record and a
// read that never landed both leave the same `undefined` in hand, and both
// then render as "not reported" — which tells an operator the run was free
// when the truth is that nobody looked.
//
// So the states are pinned by `data-state` rather than by copy. The words may
// be rewritten; what may not change is that three causes stay three answers.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import HistoryRunDetail from '../HistoryRunDetail.svelte';
import type { HistoryRow } from '../../lib/history-rows';
import type { RunSummaryResult } from '../../lib/metrics-ipc';
import type { MetricsRunSummary } from '../../lib/messages';

const readRunSummary = vi.fn<(runId: string) => Promise<RunSummaryResult>>();

vi.mock('../../lib/metrics-ipc', () => ({
  readRunSummary: (runId: string) => readRunSummary(runId)
}));

// The evidence panel resolves a pointer of its own on mount and is tested next
// door. Held at arm's length here so a detail assertion never turns on it.
vi.mock('../../lib/history-evidence-ipc', () => ({
  resolveAuditPointer: vi.fn(async () => ({ outcome: 'no-evidence-recorded', runId: 'run-1' }))
}));

const copyTextMock = vi.fn<(text: string) => Promise<boolean>>(async () => true);

vi.mock('../../lib/copy-text', () => ({
  copyText: (text: string) => copyTextMock(text)
}));

vi.mock('../../lib/vscode-api', () => ({
  postCommand: vi.fn(() => ({ correlationId: 'history-run-detail-test' }))
}));

const FULL_DESCRIPTION_LENGTH = 4182;

function row(overrides: Partial<HistoryRow> = {}): HistoryRow {
  return Object.freeze({
    runId: 'run-1',
    queueId: 'alpha',
    queueName: 'Alpha',
    source: 'recorded',
    status: 'completed',
    definitionId: 'pipe-deploy',
    catalogVersion: { kind: 'pipeline', id: 'pipe-deploy', versionId: 'ver-3' },
    origin: { kind: 'standalone' },
    descriptionPreview: 'Ship the release candidate to staging',
    descriptionLength: 37,
    orderingKey: '2026-08-12T00:01:00.000Z',
    startedAt: '2026-08-12T00:00:00.000Z',
    completedAt: '2026-08-12T00:01:00.000Z',
    durationMs: 60_000,
    ...overrides
  }) as HistoryRow;
}

function summary(overrides: Partial<MetricsRunSummary> = {}): MetricsRunSummary {
  return Object.freeze({
    runId: 'run-1',
    terminalStatus: 'completed',
    startedAt: '2026-08-12T00:00:00.000Z',
    endedAt: '2026-08-12T00:01:00.000Z',
    durationMs: 60_000,
    phasesTotal: 7,
    phasesCompleted: 6,
    phasesSkipped: 1,
    backendInvocations: 9,
    costUsd: 1.25,
    ...overrides
  }) as MetricsRunSummary;
}

function mount(props: { row?: HistoryRow } = {}) {
  return render(HistoryRunDetail, {
    props: { row: props.row ?? row(), onBack: () => undefined }
  });
}

beforeEach(() => {
  readRunSummary.mockReset();
  readRunSummary.mockResolvedValue({ outcome: 'read', summary: summary() });
  copyTextMock.mockReset();
  copyTextMock.mockResolvedValue(true);
});

afterEach(() => cleanup());

describe('what the detail states from the record it already has (T046, FR-024)', () => {
  it('shows definition, version, kind, queue, status, start, end and duration', async () => {
    const { findByTestId, getByTestId } = mount();

    // Awaited on the first field so the metrics join has settled before the
    // rest are read; every assertion below is against one committed render.
    expect((await findByTestId('history-detail-definition')).textContent).toContain('pipe-deploy');
    expect(getByTestId('history-detail-version').textContent).toContain('ver-3');
    expect(getByTestId('history-detail-origin').textContent).toBeTruthy();
    expect(getByTestId('history-detail-queue').textContent).toContain('Alpha');
    expect(getByTestId('history-detail-status').textContent).toContain('Completed');
    expect(getByTestId('history-detail-started').textContent).toBeTruthy();
    expect(getByTestId('history-detail-ended').textContent).toBeTruthy();
    expect(getByTestId('history-detail-duration').textContent).toContain('1m');
  });

  it('states the absence of a version rather than leaving the field blank', async () => {
    const { findByTestId } = mount({ row: row({ catalogVersion: null, definitionId: null }) });

    const version = await findByTestId('history-detail-version');
    // FR-012 — the same stated absence the row uses, so drilling in does not
    // change what a run is understood to have recorded.
    expect(version.textContent?.trim()).not.toBe('');
    expect(version.textContent).not.toContain('ver-');
  });

  it('states no queued time, because nothing in the system records one', async () => {
    const { findByTestId, container } = mount();
    await findByTestId('history-detail-definition');

    // FR-024 lists start, end and duration and stops there. `queuedAt` lives on
    // the live queue item and dies with it; neither `HistoryEntry` nor the
    // rollup carries one. A "queued" figure here could only be reconstructed,
    // and a reconstructed timestamp presented beside recorded ones is a lie
    // that looks exactly like a fact.
    expect(container.querySelector('[data-testid*="queued"]')).toBeNull();
    expect(container.textContent).not.toMatch(/queued/i);
  });
});

describe('the stored description (T046, FR-053 detail half)', () => {
  it('renders the retained text, and states how much of the original it is', async () => {
    const { findByTestId } = mount({
      row: row({ descriptionPreview: 'Ship the release', descriptionLength: FULL_DESCRIPTION_LENGTH })
    });

    expect((await findByTestId('history-detail-description')).textContent).toContain(
      'Ship the release'
    );
    // The retained preview is bounded and the original was not. Showing the
    // preview alone would read as the whole description; the extent line is
    // what keeps a truncation from looking like a complete record.
    const extent = await findByTestId('history-detail-description-extent');
    expect(extent.textContent).toContain('16');
    expect(extent.textContent).toContain('4,182');
  });

  it('renders the text alone when the retained preview is the whole description', async () => {
    const { findByTestId, queryByTestId } = mount({
      row: row({ descriptionPreview: 'Ship it', descriptionLength: 7 })
    });

    expect((await findByTestId('history-detail-description')).textContent).toContain('Ship it');
    expect(queryByTestId('history-detail-description-extent')).toBeNull();
  });

  it('states the absence once retention has removed it, rather than an empty field', async () => {
    const { findByTestId, queryByTestId } = mount({
      row: row({ descriptionPreview: '', descriptionLength: null })
    });

    const absent = await findByTestId('history-detail-description-absent');
    expect(absent.textContent?.trim().length).toBeGreaterThan(0);
    expect(queryByTestId('history-detail-description')).toBeNull();
  });
});

describe('cost and phase counts have three answers, not two (T047, T091, FR-026)', () => {
  it('reads "not reported" — never zero — when the run has no rollup record', async () => {
    readRunSummary.mockResolvedValue({ outcome: 'read', summary: null });
    const { findByTestId, getByTestId } = mount();

    const cost = await findByTestId('history-detail-cost');
    expect(cost.getAttribute('data-state')).toBe('not-reported');
    // The trap: `undefined` formatted through a currency helper, or a `?? 0`
    // guard, both put a zero on screen. A run that reported nothing is not a
    // run that cost nothing, and an operator quoting the figure cannot tell.
    expect(cost.textContent).not.toMatch(/\d/);

    const phases = getByTestId('history-detail-phases');
    expect(phases.getAttribute('data-state')).toBe('not-reported');
    expect(phases.textContent).not.toMatch(/\d/);
  });

  it('reads "not reported" for cost alone when the record omits costUsd', async () => {
    // The writer omits the field rather than writing a zero precisely so this
    // case stays distinguishable, and the detail has to honour that by
    // branching on presence.
    readRunSummary.mockResolvedValue({
      outcome: 'read',
      summary: summary({ costUsd: undefined })
    });
    const { findByTestId, getByTestId } = mount();

    const cost = await findByTestId('history-detail-cost');
    expect(cost.getAttribute('data-state')).toBe('not-reported');
    expect(cost.textContent).not.toMatch(/\d/);

    // Phase counts came from the same record and are unaffected: one missing
    // field is not a missing run.
    const phases = getByTestId('history-detail-phases');
    expect(phases.getAttribute('data-state')).toBe('reported');
    expect(phases.textContent).toContain('7');
  });

  it('reads "could not be read" when the read was refused or failed', async () => {
    readRunSummary.mockResolvedValue({ outcome: 'unavailable' });
    const { findByTestId, getByTestId } = mount();

    // A refusal is a fact about the window, not about the run. Rendering it as
    // "not reported" would attribute the host's silence to the run itself.
    const cost = await findByTestId('history-detail-cost');
    expect(cost.getAttribute('data-state')).toBe('unreadable');
    expect(cost.textContent).not.toMatch(/\d/);
    expect(getByTestId('history-detail-phases').getAttribute('data-state')).toBe('unreadable');
  });

  it('renders the recorded figures when the record carries them', async () => {
    const { findByTestId, getByTestId } = mount();

    const cost = await findByTestId('history-detail-cost');
    expect(cost.getAttribute('data-state')).toBe('reported');
    expect(cost.textContent).toContain('1.25');
    expect(getByTestId('history-detail-phases').getAttribute('data-state')).toBe('reported');
  });

  it('asks only for the run it is showing', async () => {
    mount({ row: row({ runId: 'run-42' }) });
    // Scoped, not filtered client-side from a corpus-wide read: FR-023 forbids
    // the new store a whole-history read would need to stay affordable.
    await vi.waitFor(() => expect(readRunSummary).toHaveBeenCalledWith('run-42'));
  });
});

describe('phase counts are three totals and nothing more (T048, FR-027)', () => {
  it('renders total, completed and skipped, with no per-phase breakdown', async () => {
    const { findByTestId, container } = mount();

    const phases = await findByTestId('history-detail-phases');
    expect(phases.textContent).toContain('7');
    expect(phases.textContent).toContain('6');
    expect(phases.textContent).toContain('1');

    // Nothing in the system records a per-phase outcome for a finished run —
    // the rollup holds three integers and the audit corpus rotates away. A
    // breakdown here could only be invented, and an invented one would be
    // indistinguishable from a recorded one.
    expect(container.querySelector('[data-testid="history-detail-phase-breakdown"]')).toBeNull();
    expect(container.querySelectorAll('[data-testid^="history-detail-phase-outcome"]')).toHaveLength(
      0
    );
  });
});

// FR-R4-F14 (spec 242, contract M7.2, FR-018, clarification Q4) — a failed run's detail names its cause.
//
// Four states, published as `data-state` like the cost and phase fields, because "the run recorded no
// cause" and "the read never landed" are different facts: a run that failed before causes were recorded
// reads "Cause not recorded", and a read that failed reads "Could not be read". A recorded cause shows its
// fixed label and its code, `{label} ({code})`; both come from host constants, never from run text. Only a
// failed run has a cause, so a completed or canceled run renders no field at all.
describe('a failed run\'s cause (FR-R4-F14, M7)', () => {
  const failedRow = () => row({ status: 'failed' });

  it('shows "{label} ({code})" for a recorded cause', async () => {
    readRunSummary.mockResolvedValue({
      outcome: 'read',
      summary: summary({ terminalStatus: 'failed', failureCause: 'cap_exhausted' })
    });
    const { findByTestId } = mount({ row: failedRow() });

    const cause = await findByTestId('history-detail-cause');
    expect(cause.getAttribute('data-state')).toBe('recorded');
    expect(cause.textContent).toContain('Iteration cap reached (cap_exhausted)');
  });

  it('reads "Cause not recorded" when the summary carries no cause', async () => {
    readRunSummary.mockResolvedValue({ outcome: 'read', summary: summary({ terminalStatus: 'failed' }) });
    const { findByTestId } = mount({ row: failedRow() });

    const cause = await findByTestId('history-detail-cause');
    expect(cause.getAttribute('data-state')).toBe('not-recorded');
    expect(cause.textContent).toContain('Cause not recorded');
    expect(cause.textContent).not.toContain('(');
  });

  it('reads "Cause not recorded" when the run has no rollup record at all', async () => {
    readRunSummary.mockResolvedValue({ outcome: 'read', summary: null });
    const { findByTestId } = mount({ row: failedRow() });

    const cause = await findByTestId('history-detail-cause');
    expect(cause.getAttribute('data-state')).toBe('not-recorded');
    expect(cause.textContent).toContain('Cause not recorded');
  });

  it('reads "Could not be read" when the read failed, which is not "not recorded"', async () => {
    readRunSummary.mockResolvedValue({ outcome: 'unavailable' });
    const { findByTestId } = mount({ row: failedRow() });

    const cause = await findByTestId('history-detail-cause');
    expect(cause.getAttribute('data-state')).toBe('unreadable');
    expect(cause.textContent).toContain('Could not be read');
    expect(cause.textContent).not.toContain('Cause not recorded');
  });

  it('renders a cause this build does not know as "Cause not recorded", never as raw text', async () => {
    // The validator refuses such a summary before it reaches here; this pins the component's own guard.
    readRunSummary.mockResolvedValue({
      outcome: 'read',
      summary: summary({ terminalStatus: 'failed', failureCause: 'a_future_member' as never })
    });
    const { findByTestId } = mount({ row: failedRow() });

    const cause = await findByTestId('history-detail-cause');
    expect(cause.getAttribute('data-state')).toBe('not-recorded');
    expect(cause.textContent).not.toContain('a_future_member');
  });

  it.each(['completed', 'canceled'] as const)('renders no cause field for a %s run', async (status) => {
    readRunSummary.mockResolvedValue({
      outcome: 'read',
      summary: summary({ terminalStatus: status, failureCause: 'cap_exhausted' })
    });
    const { findByTestId, queryByTestId } = mount({ row: row({ status }) });

    // Awaited on a field of the same section, so the absence is read after the join settled.
    await findByTestId('history-detail-cost');
    expect(queryByTestId('history-detail-cause')).toBeNull();
  });
});

// Round 10 L009 — Copied feedback is scoped to the Run whose ID was copied,
// never carried over onto another Run opened in the same detail drawer.
describe('copy run ID feedback is scoped to the copied Run (L009)', () => {
  it('clears the Copied label when switching to another Run and keeps it only for the copied Run', async () => {
    const runA = row({ runId: 'run-alpha' });
    const runB = row({ runId: 'run-beta' });
    const { getByTestId, rerender } = render(HistoryRunDetail, {
      props: { row: runA, onBack: () => undefined }
    });

    const copyBtn = getByTestId('history-detail-copy-run-id');
    expect(copyBtn.textContent).toContain('Copy run ID');

    await fireEvent.click(copyBtn);
    await waitFor(() => expect(copyBtn.textContent).toContain('Copied'));
    expect(copyTextMock).toHaveBeenCalledWith('run-alpha');

    // Open a different Run in the same panel: clipboard still holds run-alpha,
    // so run-beta must NOT claim "Copied".
    await rerender({ row: runB, onBack: () => undefined });
    expect(copyBtn.textContent).toContain('Copy run ID');
    expect(copyBtn.textContent).not.toContain('Copied');

    // Returning to run-alpha reflects that run-alpha is still what was copied;
    // copying run-beta moves the marker to run-beta.
    await rerender({ row: runA, onBack: () => undefined });
    expect(copyBtn.textContent).toContain('Copied');

    await rerender({ row: runB, onBack: () => undefined });
    await fireEvent.click(copyBtn);
    await waitFor(() => expect(copyBtn.textContent).toContain('Copied'));
    expect(copyTextMock).toHaveBeenCalledWith('run-beta');

    await rerender({ row: runA, onBack: () => undefined });
    expect(copyBtn.textContent).toContain('Copy run ID');
  });

  it('scopes a refused copy notice to the Run where the refusal happened', async () => {
    copyTextMock.mockResolvedValueOnce(false);
    const runA = row({ runId: 'run-alpha' });
    const runB = row({ runId: 'run-beta' });
    const { getByTestId, rerender } = render(HistoryRunDetail, {
      props: { row: runA, onBack: () => undefined }
    });

    const copyBtn = getByTestId('history-detail-copy-run-id');
    await fireEvent.click(copyBtn);
    await waitFor(() => expect(copyBtn.textContent).toContain('Copy blocked'));

    await rerender({ row: runB, onBack: () => undefined });
    expect(copyBtn.textContent).toContain('Copy run ID');
  });
});
