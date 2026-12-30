// Feature 064 T013 — top-level flat nav, extended into the operator flow used
// by the redesigned dashboard shell. Feature 091 (T017, FR-018) added `runs` as
// a seventh surface, positioned after `operations`.
//
// Covers:
//   - Seven nav buttons render in the operator flow used by the dashboard shell.
//   - Each carries the stable data-testid from the navigation contract.
//   - Clicking each route switches the rendered content surface.
//   - No `dashboard-tabs` (legacy two-tier) markup remains anywhere.
//   - The landing surface is still `operations` after the addition.
//   - The lazy-route wait budget stays inside the bounds its measurement set.

import { describe, it, expect, afterEach, vi } from 'vitest';
import type { RunnerTask, RunnerTestCase } from 'vitest';
import { render, cleanup, fireEvent } from '@testing-library/svelte';
import App from '../App.svelte';
import { snapshotStore } from '../../lib/snapshot-store.svelte';
import type { WorkflowSnapshot } from '../../lib/snapshot-types';
import { IDLE_GENERAL_SETTINGS } from '../../lib/snapshot-types';
import {
  DASHBOARD_ROUTES,
  DEFAULT_DASHBOARD_ROUTE
} from '../routes';
import { foldLegacyRun } from '../../lib/__tests__/queue-runtime-fixture';

vi.mock('../../lib/vscode-api', () => ({
  postCommand: vi.fn(() => ({ correlationId: 'corr-test' })),
  onHostMessage: () => () => {},
  getWebviewState: () => undefined,
  setWebviewState: () => {}
}));

function buildSnapshot(): WorkflowSnapshot {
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
    generalSettings: IDLE_GENERAL_SETTINGS
  }) as unknown as unknown as WorkflowSnapshot;
}

afterEach(() => cleanup());

/**
 * FR-R3-068 — the wait budget for every lazily imported route assertion below.
 *
 * WHY AN EXPLICIT NUMBER AT ALL
 *
 * Every wait sits on a route component reached through `import()` in
 * `route-loader.ts`, and this file mocks only `lib/vscode-api` — so the import is
 * real and carries a first-time transform. `vi.waitFor`'s default is 1000 ms and
 * is NOT governed by `--testTimeout`; raising that looks like a fix and changes
 * nothing here. Verified.
 *
 * THE MEASUREMENT (2026-08-24, darwin/arm64, module cache cleared before each run)
 *
 *   RunsSurface.svelte       idle  n=5   361-418 ms   median 384
 *                            loaded n=12 384-1362 ms  median 799   <- 5 samples over 1000
 *   HistoryDashboard.svelte  idle  n=5   170-207 ms   median 184
 *                            loaded n=12 194-652 ms   median 340
 *
 * FOLLOW-UP MEASUREMENT (2026-12-31, darwin/arm64, cold transform & V8 coverage)
 *
 *   PipelineBuilder.svelte   cold standalone & V8 coverage: ~3,400-3,600 ms
 *                            (route now imports WorkflowCatalogEditor, WorkflowFlowCanvas,
 *                            @xyflow/svelte, and 45+ PipelineBuilderEditors/*.svelte modules)
 *
 * WORST OBSERVED: 3600 ms (2026-12-31 cold PipelineBuilder transform on darwin/arm64).
 *
 * THE TWO BOUNDS
 *
 *   above  3600 ms * 2 = 7200 ms, while remaining strictly below RouteOutlet.svelte's
 *          ROUTE_LOAD_TIMEOUT_MS (10,000 ms);
 *   below  0.7 * the per-test timeout in force for each governed test (explicitly
 *          sized on multi-wait tests so a broken import surfaces as a diagnosable
 *          wait failure rather than a bare runner timeout).
 *
 * 7500 ms clears 2x the measured worst case (7200 ms) and stays well below
 * RouteOutlet's 10,000 ms load expiry.
 *
 * WHAT THIS DOES NOT DETECT, stated rather than left to be discovered: a route
 * that legitimately regressed to, say, 6 s would still pass. This budget
 * catches a route that fails to load, not one that merely became slow. That is
 * the price of not flaking on a loaded runner, and `tests/visual/` remains the
 * honest coverage for this behaviour (FR-R3-021).
 *
 * ONE constant for both waits on purpose. The two components differ by roughly a
 * factor of two, and sizing each to its own measurement would give the smaller
 * one the smaller margin — exactly backwards for a slow runner.
 *
 * Deliberately NOT done: no retry (a retried flake is a flake with worse
 * diagnostics, and it would let a genuine intermittent route-load regression
 * through — the class REL-N1 was), no skip, no selector loosened, and no
 * pre-warming of the transform, which would change what these assertions
 * exercise.
 */
const LAZY_ROUTE_WAIT_MS = 7500;

/** The measured loaded worst case the budget must clear. See above. */
const MEASURED_WORST_TRANSFORM_MS = 3600;

/**
 * How far above that worst case the budget must sit. Named rather than inlined so
 * the lower bound's failure message can state what it actually enforces — "clears
 * 1362 ms with margin" is satisfied by 1400 ms, which is not what this bound means.
 */
const MIN_MARGIN_OVER_WORST_CASE = 2;

/**
 * The share of the per-test timeout the budget may occupy, leaving the rest for
 * the render, the click and teardown that the same test performs.
 *
 * The per-test timeout itself is deliberately NOT restated as a constant here.
 * Restating it is what lets the pair drift apart: a `testTimeout` added to
 * `webview-ui/vitest.config.ts` — or a `--testTimeout` on the command line —
 * below this budget would leave a broken import killed by the runner and
 * reported as a bare "test timed out", while a check written against a
 * hardcoded 5000 stayed green. The bound below reads the timeout actually in
 * force from every test it governs instead.
 */
const BUDGET_SHARE_OF_PER_TEST_TIMEOUT = 0.7;

/**
 * Every test whose waits spend this budget, paired with its sequential wait
 * count, named so both bounds are checked against *their* task rather than
 * against the bounds test's own.
 *
 * Reading the bounds test's own task catches a `testTimeout` or `retry` from the
 * config or the command line, and nothing else. Vitest also takes both per test
 * (`it(name, { timeout }, fn)`) and per suite (`describe(name, { retry }, fn)`),
 * and either one on a route test reinstates exactly what these bounds exist to
 * prevent — a broken import killed by the runner before a 3000 ms wait can
 * report, or a flake retried into green — while a self-read stayed green.
 *
 * A rename fails the lookup below rather than quietly checking nothing.
 */
const BUDGETED_TESTS: ReadonlyArray<{ readonly name: string; readonly waits: number }> = [
  { name: 'switches the visible surface when each route is clicked', waits: 5 },
  { name: 'keeps the shell structural and exposes exactly one main landmark per route', waits: 1 },
  {
    name: 'opens Settings on its Queues section from "Queue defaults", and on Backends from the top navigation',
    waits: 2
  }
];

/** Every test case collected from this file, flattened out of the suite tree. */
function testCasesInThisFile(self: RunnerTestCase): readonly RunnerTestCase[] {
  const flatten = (nodes: readonly RunnerTask[]): RunnerTestCase[] =>
    nodes.flatMap((node) => (node.type === 'suite' ? flatten(node.tasks) : [node]));
  return flatten(self.file.tasks);
}

/*
 * FR-R3-068 — the budget is a consequence of two measurements, so both bounds are
 * asserted rather than only described. An edit to either end fails here instead of
 * drifting: raising it toward the per-test timeout would stop it ever firing, and
 * lowering it toward the measured worst case would restore the flake this replaced.
 *
 * It sits beside the constant rather than inside a route's describe block because
 * it asserts nothing about any one route — it constrains the value all lazy-route
 * waits below share.
 */
describe('FR-R3-068 — the lazy-route wait budget', () => {
  it('stays inside the bounds its measurement set', ({ task }) => {
    expect(
      LAZY_ROUTE_WAIT_MS,
      `the budget must be at least ${MIN_MARGIN_OVER_WORST_CASE}x the measured loaded worst case of ` +
        `${MEASURED_WORST_TRANSFORM_MS} ms, leaving margin for a CI runner slower than the machine ` +
        "measured; see the constant's comment for the measurement"
    ).toBeGreaterThan(MEASURED_WORST_TRANSFORM_MS * MIN_MARGIN_OVER_WORST_CASE);

    const byName = new Map(BUDGETED_TESTS.map((entry) => [entry.name, entry]));
    const governedTests = testCasesInThisFile(task).filter((one) => byName.has(one.name));
    expect(
      governedTests.map((one) => one.name).sort(),
      'all tests this budget governs must still be present under these names, or the bounds below ' +
        'are checked against nothing'
    ).toEqual(BUDGETED_TESTS.map((entry) => entry.name).sort());

    for (const governed of governedTests) {
      const entry = byName.get(governed.name)!;
      // `governed.timeout` is the per-test timeout in force for that test — the
      // config's value, a `--testTimeout` override, an `it`/`describe` option, or
      // vitest's default when none of those applies. Multi-wait tests must size
      // their timeout so even the final wait's `LAZY_ROUTE_WAIT_MS` fires before
      // the runner kills the test.
      expect(
        LAZY_ROUTE_WAIT_MS * entry.waits,
        `the combined wait budget (${entry.waits}x ${LAZY_ROUTE_WAIT_MS} ms) must stay well under the ` +
          `${governed.timeout} ms per-test timeout in force for "${governed.name}", or a broken import ` +
          'is killed by the runner and surfaces as a bare timeout rather than a wait failure'
      ).toBeLessThan(governed.timeout * BUDGET_SHARE_OF_PER_TEST_TIMEOUT);

      // FR-R3-068 refuses a retry, and a refusal nothing checks is a refusal that
      // slips. `retry` is undefined when none is configured; any other value means
      // one arrived from the config, the command line, or an `it`/`describe`
      // option, which would mask exactly the flake this budget was measured to
      // remove.
      expect(
        governed.retry ?? 0,
        `no retry may be configured for "${governed.name}": a retried flake is a flake with worse ` +
          'diagnostics, and it would let a genuine intermittent route-load regression through'
      ).toBe(0);
    }
  });
});

describe('Feature 064 T013 — flat six-route top-level nav', () => {
  it('renders six nav buttons in order with stable data-testids', () => {
    // Push a ready snapshot so the nav (and routes) render.
    snapshotStore.apply({
      type: 'STATE_SNAPSHOT',
      payload: buildSnapshot()
    } as unknown as Parameters<typeof snapshotStore.apply>[0]);
    const { container } = render(App);
    const buttons = container.querySelectorAll('[data-testid^="dashboard-route-"]');
    expect(buttons.length).toBe(6);
    expect(Array.from(buttons, (button) => button.getAttribute('data-testid'))).toEqual([
      'dashboard-route-operations', 'dashboard-route-history', 'dashboard-route-metrics',
      'dashboard-route-system', 'dashboard-route-builder', 'dashboard-route-settings'
    ]);
  });

  it('switches the visible surface when each route is clicked', { timeout: 60_000 }, async () => {
    snapshotStore.apply({
      type: 'STATE_SNAPSHOT',
      payload: buildSnapshot()
    } as unknown as Parameters<typeof snapshotStore.apply>[0]);
    const { container } = render(App);

    const metBtn = container.querySelector(
      '[data-testid="dashboard-route-metrics"]'
    ) as HTMLButtonElement;
    const opBtn = container.querySelector(
      '[data-testid="dashboard-route-operations"]'
    ) as HTMLButtonElement;
    const historyBtn = container.querySelector(
      '[data-testid="dashboard-route-history"]'
    ) as HTMLButtonElement;
    const pbBtn = container.querySelector(
      '[data-testid="dashboard-route-builder"]'
    ) as HTMLButtonElement;
    const sysBtn = container.querySelector(
      '[data-testid="dashboard-route-system"]'
    ) as HTMLButtonElement;
    const setBtn = container.querySelector(
      '[data-testid="dashboard-route-settings"]'
    ) as HTMLButtonElement;

    await fireEvent.click(pbBtn);
    expect(container.querySelector('[data-testid="dashboard-route-builder"].active')).not.toBeNull();
    await vi.waitFor(
      () => {
        expect(container.querySelector('[data-testid="pipeline-builder-root"]')).not.toBeNull();
      },
      { timeout: LAZY_ROUTE_WAIT_MS }
    );
    await fireEvent.click(sysBtn);
    expect(container.querySelector('[data-testid="dashboard-route-system"].active')).not.toBeNull();
    await vi.waitFor(
      () => {
        expect(container.querySelector('[data-testid="system-tab"]')).not.toBeNull();
      },
      { timeout: LAZY_ROUTE_WAIT_MS }
    );
    await fireEvent.click(setBtn);
    expect(container.querySelector('[data-testid="dashboard-route-settings"].active')).not.toBeNull();
    await vi.waitFor(
      () => {
        expect(container.querySelector('[data-testid="settings-surface-root"]')).not.toBeNull();
      },
      { timeout: LAZY_ROUTE_WAIT_MS }
    );
    await fireEvent.click(opBtn);
    expect(container.querySelector('[data-testid="dashboard-route-operations"].active')).not.toBeNull();
    await fireEvent.click(historyBtn);
    expect(container.querySelector('[data-testid="dashboard-route-history"].active')).not.toBeNull();
    await vi.waitFor(
      () => {
        expect(container.querySelector('[data-testid="history-dashboard"]')).not.toBeNull();
      },
      { timeout: LAZY_ROUTE_WAIT_MS }
    );
    await fireEvent.click(metBtn);
    expect(container.querySelector('[data-testid="dashboard-route-metrics"].active')).not.toBeNull();
    // Wait for every lazy route chunk to settle before advancing or tearing down in
    // `afterEach(() => cleanup())` so V8 coverage never races an in-flight dynamic import
    // (FR-R7-15 W13).
    await vi.waitFor(
      () => {
        expect(container.querySelector('[data-testid="metrics-section"]')).not.toBeNull();
      },
      { timeout: LAZY_ROUTE_WAIT_MS }
    );
  });

  it('does NOT render the legacy dashboard-tabs (inner two-tier) markup', () => {
    snapshotStore.apply({
      type: 'STATE_SNAPSHOT',
      payload: buildSnapshot()
    } as unknown as Parameters<typeof snapshotStore.apply>[0]);
    const { container } = render(App);
    expect(container.querySelector('.dashboard-tabs')).toBeNull();
  });

  it(
    'keeps the shell structural and exposes exactly one main landmark per route',
    { timeout: 15_000 },
    async () => {
    snapshotStore.apply({
      type: 'STATE_SNAPSHOT',
      payload: buildSnapshot()
    } as unknown as Parameters<typeof snapshotStore.apply>[0]);
    const { container, getByTestId } = render(App);
    expect(getByTestId('dashboard-app-root').tagName).toBe('DIV');
    expect(container.querySelectorAll('main')).toHaveLength(1);

    await fireEvent.click(getByTestId('dashboard-route-history'));
    await vi.waitFor(
      () => {
        expect(container.querySelector('[data-testid="history-dashboard"]')).not.toBeNull();
      },
      { timeout: LAZY_ROUTE_WAIT_MS }
    );
    expect(container.querySelectorAll('main')).toHaveLength(1);
  });
});

describe('queue-based navigation', () => {
  it('has no Runs navigation or standalone composer on the landing page', () => {
    snapshotStore.apply({ type: 'STATE_SNAPSHOT', payload: buildSnapshot() } as unknown as Parameters<typeof snapshotStore.apply>[0]);
    const { queryByTestId } = render(App);
    expect(DASHBOARD_ROUTES).not.toContain('runs');
    expect(queryByTestId('dashboard-route-runs')).toBeNull();
    expect(queryByTestId('queue-task-composer')).toBeNull();
    expect(DEFAULT_DASHBOARD_ROUTE).toBe('operations');
  });

  // The redesign moved the workspace queue settings from a dialog into Settings, Queues. The
  // Queues list's "Queue defaults" opens the page there; the top navigation opens it on Backends.
  it(
    'opens Settings on its Queues section from "Queue defaults", and on Backends from the top navigation',
    { timeout: 25_000 },
    async () => {
    snapshotStore.apply({ type: 'STATE_SNAPSHOT', payload: buildSnapshot() } as unknown as Parameters<typeof snapshotStore.apply>[0]);
    const { container, getByTestId } = render(App);
    const currentSection = (): string | null =>
      container.querySelector('[aria-label="Settings sections"] [aria-current="true"]')?.getAttribute('data-testid') ?? null;

    await fireEvent.click(getByTestId('queue-settings-open'));
    await vi.waitFor(
      () => {
        expect(currentSection()).toBe('settings-nav-queues');
      },
      { timeout: LAZY_ROUTE_WAIT_MS }
    );
    expect(container.querySelector('[data-testid="dashboard-route-settings"].active')).not.toBeNull();
    expect((getByTestId('settings-section-queues') as HTMLElement).hidden).toBe(false);

    await fireEvent.click(getByTestId('dashboard-route-operations'));
    await fireEvent.click(getByTestId('dashboard-route-settings'));
    await vi.waitFor(
      () => {
        expect(currentSection()).toBe('settings-nav-backends');
      },
      { timeout: LAZY_ROUTE_WAIT_MS }
    );
  });
});
