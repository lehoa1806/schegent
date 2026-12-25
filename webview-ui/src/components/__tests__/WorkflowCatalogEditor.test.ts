// Feature 083 (US5, T055) — the Workflow Library as an operator reads it.
//
// Drives the T056 rework of `WorkflowCatalogEditor.svelte` from the T037 first
// cut (name, id, node count) into a source-aware Library. The
// question each row has to answer without being opened is "what is this, where
// does it come from, what does it run, what does it need, and can I trust it?":
//
//   - validation state, so an invalid row is obvious before it is selected
//     (FR-036);
//   - purpose, so the list is readable by someone who did not author it;
//   - the Pipeline sequence in **authored node order**, never sorted — that
//     order is the operator's and carries no execution semantics (FR-049);
//   - the derived inputs and outputs, which are projection-only and exist on no
//     persisted row (FR-048).
//
// Feature 099 (T496f, FR-042, FR-043) — a paragraph stood here about built-in
// rows being read-only with duplicate as the only action, and about the injected
// fixture layer those assertions needed because the built-in layer ships empty.
// The layer is deleted: every stored row is writable, and the only gate left on
// the mutating controls is Workspace Trust.
//
// Defects anchor to the specific node or connection row they concern, and the
// association is carried by text, not by color alone (FR-044).
//
// Feature 101 (T030) — the transport moved. `saveWorkflows` posted the whole
// Workflow layer and encoded the operation in a `mutation` field; the lifecycle
// senders address one definition by id and encode the operation in the command
// they post. Every assertion about "the rows carried alongside" is gone with it,
// because a per-definition write carries no rows.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { tick } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LifecycleConfirmOptions, LifecycleResult } from '../../lib/catalog-lifecycle';
import type { DeactivateRequest } from '../../../../src/contracts/catalog-lifecycle';
import type {
  WorkflowCatalogSourceProjection,
  WorkflowSnapshot
} from '../../lib/snapshot-types';
import { statusLine, STATUS_LINE_READY } from '../../lib/status-line.svelte';
import WorkflowCatalogEditor from '../PipelineBuilderEditors/WorkflowCatalogEditor.svelte';
import { isMenuItemOff } from '../sg/__tests__/menu-item-state';

// Feature 101 (T030) — `save-workflows.ts` folded into `catalog-lifecycle.ts`.
// Only the two senders this editor reaches are stubbed; everything else keeps
// its real body, `draftTokenOfRecord` above all: it is the derivation that turns
// a record's lifecycle block into the write token, and stubbing it would let the
// editor send any token at all while the assertions below still read 'no-draft'.
const deactivateSpy = vi.hoisted(() =>
  vi.fn<(request: DeactivateRequest, options: LifecycleConfirmOptions) => Promise<LifecycleResult>>(
    async () => ({ status: 'accepted' as const })
  )
);
const readVersionSpy = vi.hoisted(() =>
  vi.fn<
    (req: { kind: string; id: string; versionId: string }) => Promise<
      | { readonly outcome: 'success'; readonly body: Readonly<Record<string, unknown>> }
      | { readonly outcome: 'failure'; readonly reason: string }
    >
  >()
);
vi.mock('../../lib/catalog-history-ipc', () => ({
  readDefinitionVersion: readVersionSpy
}));

vi.mock('../../lib/catalog-lifecycle', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/catalog-lifecycle')>()),
  saveDefinitionDraft: vi.fn(async () => ({ status: 'accepted' as const })),
  deactivateDefinition: deactivateSpy
}));

afterEach(cleanup);

/**
 * Two nodes authored "backwards" — `build` precedes `design` even though
 * `design` feeds it. Any sort on the render path would quietly repair this into
 * dependency order, which is exactly what FR-049 forbids, so the fixture is
 * only useful while it stays in this order.
 */
const NODES = [
  { nodeId: 'build', pipelineId: 'build-it' },
  { nodeId: 'design', pipelineId: 'design-review' }
];

const CONNECTIONS = [
  { from: { nodeId: 'design', portId: 'notes' }, to: { nodeId: 'build', portId: 'brief' } }
];

function record(
  overrides: Partial<WorkflowCatalogSourceProjection> = {}
): WorkflowCatalogSourceProjection {
  const workflowId = overrides.workflowId ?? 'design-then-build';
  return {
    key: `${workflowId}::0`,
    workflowId,
    status: 'effective',
    definition: {
      workflowId,
      name: 'Design then Build',
      description: 'Review the design, then build it.',
      version: 1,
      nodes: NODES,
      connections: CONNECTIONS,
      startNodeIds: ['design']
    },
    display: {},
    errors: [],
    derivedInputs: [{ nodeId: 'design', portId: 'goal', label: 'Goal', type: 'text' }],
    derivedOutputs: [
      { nodeId: 'build', portId: 'artifact', label: 'Artifact', type: 'markdown' }
    ],
    ...overrides
  } as WorkflowCatalogSourceProjection;
}

function snapshot(records: readonly WorkflowCatalogSourceProjection[]): WorkflowSnapshot {
  return {
    isPrimary: true,
    availableBackends: ['claude'],
    availableModels: { claude: ['model-a'], codex: [], agy: [] },
    availablePipelines: [
      { id: 'design-review', name: 'Design Review', phases: ['done'] },
      { id: 'build-it', name: 'Build It', phases: ['done'] }
    ],
    pipelineCatalog: {
      state: 'ready',
      records: [],
      effective: [
        { pipelineId: 'design-review', name: 'Design Review', version: 1, phaseIds: ['done'] },
        { pipelineId: 'build-it', name: 'Build It', version: 1, phaseIds: ['done'] }
      ],
      revision: 'w',
      warnings: []
    },
    workflowCatalog: {
      state: 'ready',
      records,
      effective: [],
      // Feature 099 (T496f, FR-042, FR-044) — a map of layer to revision stood
      // here, and a write picked its gate out of it by the scope the operator
      // had chosen. One catalog per kind leaves one revision per kind.
      revision: 'w',
      warnings: []
    }
  } as unknown as WorkflowSnapshot;
}

const mount = (records: readonly WorkflowCatalogSourceProjection[], trusted = true) =>
  render(WorkflowCatalogEditor, { snapshot: snapshot(records), trusted });

/**
 * Reopen the top bar's picker. The Library list moved inside it when the canvas
 * replaced the split pane, and choosing a row closes it — so a test that selects
 * and then looks at the list again has to open it back up. What these assertions
 * are about is the row, not the disclosure.
 */
const openPicker = async (container: HTMLElement): Promise<void> => {
  if (container.querySelector('[data-testid="workflow-picker-list"]') !== null) return;
  const toggle = container.querySelector<HTMLElement>('[data-testid="workflow-picker-toggle"]');
  if (toggle) await fireEvent.click(toggle);
};

const rowFor = (container: HTMLElement, workflowId: string): HTMLElement => {
  const row = container.querySelector<HTMLElement>(
    `[data-testid="workflows-list-item-${workflowId}"]`
  );
  expect(row, `row for ${workflowId} must render`).not.toBeNull();
  return row as HTMLElement;
};

/**
 * The lifecycle chrome beside the selection button.
 *
 * Feature 101 (T037) — the validity badge used to sit inside the button
 * `rowFor` returns, and moved into `DefinitionLifecycleRow` next to it: T042
 * hangs interactive lifecycle actions off that row, and a control nested in a
 * button is invalid markup and unreachable by keyboard. `rowFor` stays pointed
 * at the button because half this file clicks it to select a row, so the chrome
 * gets its own handle rather than widening that one.
 */
const lifecycleRowFor = (container: HTMLElement, workflowId: string): HTMLElement => {
  const row = container.querySelector<HTMLElement>(`[data-testid="definition-row-${workflowId}"]`);
  expect(row, `lifecycle chrome for ${workflowId} must render`).not.toBeNull();
  return row as HTMLElement;
};

// ── Row content (feature 186 FR-003; feature 083 FR-048, US5 scenario 2) ────

describe('WorkflowCatalogEditor row content (US5, T055)', () => {
  it('reports validation state on every row', () => {
    // Feature 099 (T496f, FR-042, FR-043) — the scope badge and the `shadowed`
    // status went together: one named the layer a row came from, the other named
    // a row a higher layer hid. Neither has a question left. `invalid` is the one
    // remaining way a stored row fails to resolve, and it is still what tells the
    // operator a row needs repair rather than use.
    const { container } = mount([
      record(),
      record({ workflowId: 'broken-one', status: 'invalid' })
    ]);

    expect(lifecycleRowFor(container, 'design-then-build').textContent).toContain('effective');
    expect(lifecycleRowFor(container, 'broken-one').textContent).toContain('invalid');
  });

  // Feature 326: the Workflows tab opens on a list table mirroring Phases:
  // Workflow (name + id), Status (badges), Steps (node count), and Actions (per-row ⋯ menu).
  it('draws each list row with name, id, status badges, step count, and per-row ⋯ menu', () => {
    const { container } = mount([record()]);
    const headers = [...container.querySelectorAll('thead th')].map((cell) => cell.textContent.trim());
    expect(headers).toEqual(['Workflow', 'Status', 'Steps', 'Actions']);

    const button = rowFor(container, 'design-then-build');
    expect(button.textContent.trim()).toBe('Design then Build');
    const tr = button.closest('tr') as HTMLElement;
    const cells = tr.querySelectorAll('td');
    expect(cells).toHaveLength(4);
    expect(cells[0].textContent).toContain('design-then-build');
    expect(cells[1].contains(lifecycleRowFor(container, 'design-then-build'))).toBe(true);
    expect(cells[2].textContent.trim()).toBe('2');
    expect(tr.querySelector('[data-testid="workflows-row-menu-design-then-build"]')).not.toBeNull();
  });

  it('shows the purpose on the open Workflow, so it reads to someone who did not author it', async () => {
    const { container, getByTestId } = mount([record()]);
    await fireEvent.click(rowFor(container, 'design-then-build'));

    expect((getByTestId('workflow-field-description') as HTMLTextAreaElement).value).toBe(
      'Review the design, then build it.'
    );
  });

  it('shows the derived inputs and outputs on the open Workflow, which exist on no persisted row (FR-048)', async () => {
    const { container, getByTestId } = mount([record()]);
    await fireEvent.click(rowFor(container, 'design-then-build'));

    expect(getByTestId('workflow-port-summary-inputs').textContent).toContain('Goal');
    expect(getByTestId('workflow-port-summary-outputs').textContent).toContain('Artifact');
  });

  // Finding 170 — the workflow builder mockup's Status block gives the step count and how many
  // of the steps no start reaches: the steps the canvas sets apart in its detached lane, here a
  // chain of two that no connection joins to the rest.
  it('says beside the step count how many of the steps no start reaches', async () => {
    const looseEnds = {
      ...record().definition,
      workflowId: 'loose-ends',
      nodes: [
        ...NODES,
        { nodeId: 'draft', pipelineId: 'design-review' },
        { nodeId: 'polish', pipelineId: 'build-it' }
      ],
      connections: [
        ...CONNECTIONS,
        { from: { nodeId: 'draft', portId: 'notes' }, to: { nodeId: 'polish', portId: 'brief' } }
      ]
    } as unknown as WorkflowCatalogSourceProjection['definition'];
    const { container, getByTestId } = mount([
      record(),
      record({ workflowId: 'loose-ends', definition: looseEnds })
    ]);

    await fireEvent.click(rowFor(container, 'design-then-build'));
    expect(getByTestId('workflow-step-count').textContent.trim()).toBe('2');

    await openPicker(container);
    await fireEvent.click(rowFor(container, 'loose-ends'));
    expect(getByTestId('workflow-step-count').textContent.trim()).toBe('4 (2 not reachable)');
  });

  // Finding 147 — the port wrote the Workflow inspector's words after the workflow builder
  // mockup: its section heads, the names of its Status facts and fields, and what a side with no
  // port reads. Nothing held them, so a rename went unnoticed.
  it('heads the open Workflow’s sections and names its Status facts and fields', async () => {
    const { container, getByTestId, getByText } = mount([record()]);
    await fireEvent.click(rowFor(container, 'design-then-build'));
    const inspector = getByTestId('workflow-settings-inspector');
    const texts = (selector: string): string[] =>
      [...inspector.querySelectorAll(selector)].map((element) => element.textContent.trim());
    const fieldWords = (testId: string): string | undefined =>
      inspector.querySelector(`[data-testid="${testId}"]`)?.closest('label')?.querySelector('span')?.textContent.trim();
    const firstOption = (testId: string): string | undefined =>
      Array.from(inspector.querySelector<HTMLSelectElement>(`[data-testid="${testId}"]`)?.options ?? [])
        .at(0)
        ?.textContent.trim();

    expect(texts('h3')).toEqual(['Status', 'General', 'Inputs and outputs', 'Execution defaults', 'Candidate block']);
    expect(texts('dt')).toEqual(['State', 'Steps', 'Used by', 'Inputs', 'Outputs']);
    expect(getByText('Used by', { selector: 'dt' }).nextElementSibling?.textContent.trim()).toBe('No other Workflow');
    expect(getByText('What a parent Workflow passes in and gets back when it uses this one as a step.')).toBeTruthy();
    const fields = [
      'workflow-field-name',
      'workflow-field-workflowId',
      'workflow-field-description',
      'workflow-default-runner',
      'workflow-default-model',
      'workflow-default-effort',
      'workflow-recommended-next'
    ];
    expect(Object.fromEntries(fields.map((testId) => [testId, fieldWords(testId)]))).toEqual({
      'workflow-field-name': 'Name',
      'workflow-field-workflowId': 'Identifier',
      'workflow-field-description': 'Description',
      'workflow-default-runner': 'Runner',
      'workflow-default-model': 'Model',
      'workflow-default-effort': 'Effort',
      'workflow-recommended-next': 'Recommended next (Workflow ids, comma-separated)'
    });
    expect(firstOption('workflow-default-runner')).toBe('Inherit');
    expect(firstOption('workflow-default-effort')).toBe('Inherit');
  });

  // The section saves a Runner, a Model, an Effort and Recommended next with the Workflow, and no
  // run applies them: the grammar calls them advisory, as the Run form does when it lists them.
  // Without a line that says so, a value set here reads as one every step runs with.
  it('opens Execution defaults on a line that says no run applies them', async () => {
    const { container, getByTestId } = mount([record()]);
    await fireEvent.click(rowFor(container, 'design-then-build'));
    const body = getByTestId('workflow-execution-defaults');
    const section = body.closest('details') as HTMLDetailsElement;
    expect(section.open).toBe(false);

    await fireEvent.click(section.querySelector('summary') as HTMLElement);
    expect(section.open).toBe(true);
    const advisory = getByTestId('workflow-execution-defaults-advisory');
    expect(body.firstElementChild).toBe(advisory);
    expect(advisory.textContent.trim()).toBe(
      'Advisory: saved with the Workflow, not applied when it runs.'
    );
  });

  it('says what a side with no port reads: none once saved, not yet known on a draft', async () => {
    const { container, getByTestId } = mount([record({ derivedInputs: [], derivedOutputs: [] })]);
    await fireEvent.click(rowFor(container, 'design-then-build'));
    const ports = (): string[] => [
      getByTestId('workflow-port-summary-inputs').textContent.trim(),
      getByTestId('workflow-port-summary-outputs').textContent.trim()
    ];
    expect(ports()).toEqual(['none', 'none']);

    await fireEvent.click(getByTestId('workflow-crumb-list'));
    await fireEvent.click(getByTestId('workflows-add'));
    expect(ports()).toEqual(['derived once saved', 'derived once saved']);
    const headings = [...getByTestId('workflow-settings-inspector').querySelectorAll('h3')].map((heading) =>
      heading.textContent.trim()
    );
    expect(headings).toContain('Issues (1)');
    expect(getByTestId('workflow-field-errors').children).toHaveLength(1);
  });

  it('lists every declared port of an open Workflow with no derived ports, repeated ids included', async () => {
    // An unsaved draft derives nothing, so its summary falls back to the declared ports, and the
    // port-id field accepts any text, so two ports can share an id while it is being edited. Keying
    // a list by that id makes Svelte throw `each_key_duplicate`, which replaces the whole route.
    const declared = {
      ...record().definition,
      inputs: [
        { portId: 'topic', label: 'First topic', type: 'text' },
        { portId: 'topic', label: 'Second topic', type: 'text' }
      ],
      outputs: [
        { portId: 'report', label: 'First report', type: 'markdown' },
        { portId: 'report', label: 'Second report', type: 'markdown' }
      ]
    } as unknown as WorkflowCatalogSourceProjection['definition'];
    const { container, getByTestId } = mount([
      record({ derivedInputs: [], derivedOutputs: [], definition: declared })
    ]);
    await fireEvent.click(rowFor(container, 'design-then-build'));

    const inputs = getByTestId('workflow-port-summary-inputs').textContent;
    const outputs = getByTestId('workflow-port-summary-outputs').textContent;
    expect(inputs).toContain('First topic');
    expect(inputs).toContain('Second topic');
    expect(outputs).toContain('First report');
    expect(outputs).toContain('Second report');
  });

  it('renders a row whose definition failed to parse without inventing content', () => {
    // An invalid record carries no `definition`, so every derived field is
    // absent. The row still has to appear — dropping it would hide the very row
    // the operator needs to go fix.
    const { container } = mount([
      record({
        workflowId: 'broken-one',
        status: 'invalid',
        definition: null,
        display: { id: 'broken-one', name: 'Broken One' },
        derivedInputs: [],
        derivedOutputs: [],
        errors: [{ field: 'nodes', code: 'array-required', message: 'nodes must be an array.' }]
      })
    ]);

    // Both halves of the row: the button, which is where the absent derived
    // fields would surface as a stringified `undefined`, and the lifecycle
    // chrome beside it, which is where the status now reads.
    const row = rowFor(container, 'broken-one');
    const chrome = lifecycleRowFor(container, 'broken-one');
    expect(chrome.textContent).toContain('invalid');
    for (const text of [row.textContent, chrome.textContent]) {
      expect(text).not.toContain('undefined');
      expect(text).not.toContain('null');
    }
  });

  // Feature 186 (US3, T018, FR-003) — the row keeps its name, its id and its two
  // badges; no lifecycle write control reaches it, even when a lifecycle is
  // projected. Written to pin the post-relocation state regardless of whether
  // such a control was still reachable before it.
  it('carries no lifecycle write control on any row, even with a lifecycle projected', () => {
    const { container } = mount([
      record({
        lifecycle: {
          state: 'active-with-draft',
          createdAt: 0,
          updatedAt: 0,
          activeVersionId: 'v1',
          expectedDraftVersion: 'v2',
          versions: []
        }
      })
    ]);
    const chrome = lifecycleRowFor(container, 'design-then-build');

    expect(
      chrome.querySelector('[data-testid="definition-row-created-design-then-build"]')
    ).toBeNull();
    expect(
      chrome.querySelector('[data-testid="definition-history-toggle-design-then-build"]')
    ).toBeNull();
    expect(
      chrome.querySelector('[data-testid="definition-action-publish-design-then-build"]')
    ).toBeNull();
    expect(
      chrome.querySelector('[data-testid="definition-row-state-design-then-build"]')
    ).not.toBeNull();
    expect(
      chrome.querySelector('[data-testid="definition-row-validity-design-then-build"]')
    ).not.toBeNull();
  });
});

// ── Every stored row is writable (FR-042, FR-043) ──────────────────────────

describe('WorkflowCatalogEditor stored rows (T496f)', () => {
  // Feature 099 (T496f, FR-042, FR-043) — three cases here seeded a `built-in`
  // row and pinned what it withheld: no editable field, no save, no remove, and
  // duplicate as the one way out. Two of those four were the tier's doing and
  // two were not, and deleting the tier is precisely what separates them:
  //
  //   - remove was withheld because the row sat in a layer nothing could write.
  //     That reason is gone, and the inversion below is the claim.
  //   - the fields are read-only on EVERY stored row, and always were: a
  //     Workflow has no `edit` mutation, so a change is made by duplicating
  //     (FR-026, feature 083). The tier collapse does not reach that rule.
  //
  // Both are pinned here, with their reasons kept apart, so that a build which
  // re-locks the whole row cannot pass by borrowing the surviving reason.
  it('holds workflowId of a stored row read-only while allowing in-place edits to name and description', async () => {
    const { container } = mount([record({ workflowId: 'stored-flow' })]);
    await fireEvent.click(rowFor(container, 'stored-flow'));

    const idControl = container.querySelector<HTMLInputElement>(
      '[data-testid="workflow-field-workflowId"]'
    );
    expect(idControl?.readOnly === true || idControl?.disabled === true).toBe(true);

    for (const field of ['name', 'description']) {
      const control = container.querySelector<HTMLInputElement>(
        `[data-testid="workflow-field-${field}"]`
      );
      expect(control, `${field} must render`).not.toBeNull();
      const locked = control?.readOnly === true || control?.disabled === true;
      expect(locked, `${field} must be editable in place on a stored row`).toBe(false);
    }
  });

  it('offers remove and duplicate alike on a stored row', async () => {
    const { container } = mount([record({ workflowId: 'stored-flow' })]);
    await fireEvent.click(rowFor(container, 'stored-flow'));

    const duplicate = container.querySelector<HTMLButtonElement>(
      '[data-testid="workflows-duplicate"]'
    );
    expect(isMenuItemOff(duplicate)).toBe(false);
    const remove = container.querySelector<HTMLButtonElement>('[data-testid="workflows-remove"]');
    expect(isMenuItemOff(remove)).toBe(false);
  });
});

// Feature 186 (US3, T019, FR-001, FR-002, FR-006, D-2) — the inspector shows
// the open Workflow's lifecycle facts and actions in its resting state, and
// withholds them the moment a node or connection is selected instead: a
// selected node or connection is part of the Workflow, not the open
// definition itself.
describe('WorkflowCatalogEditor lifecycle relocation (US3, T019)', () => {
  const LIFECYCLE = {
    state: 'active-with-draft' as const,
    createdAt: Date.parse('2026-03-01T09:15:00.000Z'),
    updatedAt: Date.parse('2026-03-04T18:42:30.000Z'),
    activeVersionId: 'ver-7',
    expectedDraftVersion: 'draft-1',
    versions: []
  };

  it('shows the panel in the resting branch, once the Workflow is open', async () => {
    const { container } = mount([record({ workflowId: 'stored-flow', lifecycle: LIFECYCLE })]);
    await fireEvent.click(rowFor(container, 'stored-flow'));

    expect(
      container.querySelector('[data-testid="definition-row-created-stored-flow"]')
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="definition-row-active-version-stored-flow"]')
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="definition-history-toggle-stored-flow"]')
    ).not.toBeNull();
  });

  it('withholds the panel once a node is selected instead of resting on the Workflow', async () => {
    const { container } = mount([record({ workflowId: 'stored-flow', lifecycle: LIFECYCLE })]);
    await fireEvent.click(rowFor(container, 'stored-flow'));
    expect(
      container.querySelector('[data-testid="definition-row-created-stored-flow"]')
    ).not.toBeNull();

    await fireEvent.click(container.querySelector('[data-testid="workflow-node-0"]') as HTMLElement);

    expect(
      container.querySelector('[data-testid="definition-row-created-stored-flow"]')
    ).toBeNull();
    expect(
      container.querySelector('[data-testid="definition-history-toggle-stored-flow"]')
    ).toBeNull();
  });
});

// ── Reorder from the canvas toolbar ────────────────────────────────────────

describe('WorkflowCatalogEditor reorder keeps the moved node selected', () => {
  const at = (container: HTMLElement, testid: string): HTMLElement =>
    container.querySelector(`[data-testid="${testid}"]`) as HTMLElement;

  it('follows the node to its new position rather than staying on the index', async () => {
    const { container } = mount([record()]);
    await fireEvent.click(rowFor(container, 'design-then-build'));
    await fireEvent.click(at(container, 'workflow-node-1'));
    expect(at(container, 'workflow-node-title-1').textContent.trim()).toBe('design');

    await fireEvent.click(at(container, 'workflow-node-up-1'));

    // Selection is by index. Left alone it would now point at `build`, and the
    // toolbar the operator just pressed would belong to a node they never chose.
    expect(at(container, 'workflow-node-title-0').textContent.trim()).toBe('design');
    expect(at(container, 'workflow-node-0').getAttribute('aria-pressed')).toBe('true');
    expect(at(container, 'workflow-node-1').getAttribute('aria-pressed')).toBe('false');
    const actions = container.querySelector('[role="group"][aria-label^="Actions for "]');
    expect(actions?.getAttribute('aria-label')).toBe('Actions for design');
  });

  it('hands focus to the other direction when a move reaches the end of the list', async () => {
    const { container } = mount([record()]);
    await fireEvent.click(rowFor(container, 'design-then-build'));
    await fireEvent.click(at(container, 'workflow-node-1'));

    const earlier = at(container, 'workflow-node-up-1');
    earlier.focus();
    await fireEvent.click(earlier);
    await tick();

    // `design` is first now, so "Move earlier" is disabled and cannot keep focus.
    expect(at(container, 'workflow-node-up-0').hasAttribute('disabled')).toBe(true);
    expect(document.activeElement).toBe(at(container, 'workflow-node-down-0'));
  });
});

// ── The status line (the workflow builder mockup's announcements) ────────

describe('WorkflowCatalogEditor says on the status line what the canvas did', () => {
  const at = (container: HTMLElement, testid: string): HTMLElement =>
    container.querySelector(`[data-testid="${testid}"]`) as HTMLElement;

  // The line is one module for the whole dashboard, so each test starts it afresh.
  beforeEach(() => statusLine.announce(STATUS_LINE_READY));

  it('says nothing when a Workflow opens, because the operator has selected nothing yet', async () => {
    const { container } = mount([record()]);
    await fireEvent.click(rowFor(container, 'design-then-build'));

    expect(statusLine.message).toBe(STATUS_LINE_READY);
  });

  it('names the card or the branch selected, and says when the Workflow shows again', async () => {
    const { container } = mount([record()]);
    await fireEvent.click(rowFor(container, 'design-then-build'));

    await fireEvent.click(at(container, 'workflow-node-1'));
    expect(statusLine.message).toBe('Selected design.');

    await fireEvent.click(at(container, 'workflow-branch-0'));
    expect(statusLine.message).toBe('Selected Connection from design to build.');

    await fireEvent.click(at(container, 'workflow-settings-btn'));
    expect(statusLine.message).toBe('Nothing selected. Showing the Workflow.');
  });

  // Finding 123 — Escape and a press on the canvas's ground show the Workflow again, as
  // in the workflow builder mockup. Focus the inspector takes away with a step's or a
  // branch's fields goes back to the card or the arm that was selected.
  it('shows the Workflow on Escape, and focus stays on the card it was pressed on', async () => {
    const { container } = mount([record()]);
    await fireEvent.click(rowFor(container, 'design-then-build'));
    const card = at(container, 'workflow-node-1');
    await fireEvent.click(card);
    card.focus();

    await fireEvent.keyDown(card, { key: 'Escape' });

    expect(statusLine.message).toBe('Nothing selected. Showing the Workflow.');
    expect(card.getAttribute('aria-pressed')).toBe('false');
    expect(document.activeElement).toBe(card);
  });

  it('leaves focus in the palette’s search field when Escape is pressed there', async () => {
    const { container } = mount([record()]);
    await fireEvent.click(rowFor(container, 'design-then-build'));
    await fireEvent.click(at(container, 'workflow-node-1'));
    const search = at(container, 'workflow-palette-search');
    search.focus();

    await fireEvent.keyDown(search, { key: 'Escape' });

    expect(statusLine.message).toBe('Nothing selected. Showing the Workflow.');
    await tick();
    expect(document.activeElement).toBe(search);
  });

  it('sends focus back to the card when Escape takes its fields away', async () => {
    const { container } = mount([record()]);
    await fireEvent.click(rowFor(container, 'design-then-build'));
    await fireEvent.click(at(container, 'workflow-node-1'));
    const label = at(container, 'workflow-node-label-1');
    label.focus();

    await fireEvent.keyDown(label, { key: 'Escape' });

    expect(statusLine.message).toBe('Nothing selected. Showing the Workflow.');
    await waitFor(() => expect(document.activeElement).toBe(at(container, 'workflow-node-1')));
  });

  it('sends focus back to the arm when Escape leaves a branch', async () => {
    const { container } = mount([record()]);
    await fireEvent.click(rowFor(container, 'design-then-build'));
    await fireEvent.click(at(container, 'workflow-branch-0'));
    const remove = at(container, 'workflow-connection-remove-0');
    remove.focus();

    await fireEvent.keyDown(remove, { key: 'Escape' });

    expect(statusLine.message).toBe('Nothing selected. Showing the Workflow.');
    expect(container.querySelector('[data-testid="workflow-connection-remove-0"]')).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(at(container, 'workflow-branch-0')));
  });

  it('sends focus back to the card from the inspector’s back button', async () => {
    const { container } = mount([record()]);
    await fireEvent.click(rowFor(container, 'design-then-build'));
    await fireEvent.click(at(container, 'workflow-node-1'));
    const back = at(container, 'workflow-settings-btn');
    back.focus();

    await fireEvent.click(back);

    expect(statusLine.message).toBe('Nothing selected. Showing the Workflow.');
    await waitFor(() => expect(document.activeElement).toBe(at(container, 'workflow-node-1')));
  });

  it('says nothing on Escape while the Workflow already shows', async () => {
    const { container } = mount([record()]);
    await fireEvent.click(rowFor(container, 'design-then-build'));
    const card = at(container, 'workflow-node-1');
    card.focus();

    await fireEvent.keyDown(card, { key: 'Escape' });

    expect(statusLine.message).toBe(STATUS_LINE_READY);
  });

  it('keeps the selection on Escape the list or an IME takes, or from off the editor', async () => {
    const { container } = mount([record()]);
    await fireEvent.click(rowFor(container, 'design-then-build'));
    const card = at(container, 'workflow-node-1');
    await fireEvent.click(card);

    // The open Workflow list answers Escape first, as the mockup's open menu does.
    await openPicker(container);
    const row = rowFor(container, 'design-then-build');
    row.focus();
    await fireEvent.keyDown(row, { key: 'Escape' });
    expect(container.querySelector('[data-testid="workflow-picker-list"]')).toBeNull();

    card.focus();
    await fireEvent.keyDown(card, { key: 'Escape', isComposing: true });

    const outside = document.createElement('button');
    document.body.append(outside);
    outside.focus();
    await fireEvent.keyDown(outside, { key: 'Escape' });
    outside.remove();

    expect(statusLine.message).toBe('Selected design.');
    expect(card.getAttribute('aria-pressed')).toBe('true');
  });

  it('shows the Workflow on a press on the canvas’s ground, not on a card’s box', async () => {
    const { container } = mount([record()]);
    await fireEvent.click(rowFor(container, 'design-then-build'));
    const canvas = at(container, 'workflow-canvas');

    // Nothing is selected yet, so there is nothing to say.
    await fireEvent.click(canvas);
    expect(statusLine.message).toBe(STATUS_LINE_READY);

    const card = at(container, 'workflow-node-1');
    await fireEvent.click(card);
    await fireEvent.click(card.closest('.node') as HTMLElement);
    expect(statusLine.message).toBe('Selected design.');

    await fireEvent.click(canvas);
    expect(statusLine.message).toBe('Nothing selected. Showing the Workflow.');
    expect(card.getAttribute('aria-pressed')).toBe('false');
  });

  it('names a deleted step and hands focus to Undo, which brings it back', async () => {
    const { container } = mount([record()]);
    await fireEvent.click(rowFor(container, 'design-then-build'));
    await fireEvent.click(at(container, 'workflow-node-1'));

    // The pressed button leaves with its card, so focus would otherwise fall to the page.
    await fireEvent.click(at(container, 'workflow-node-remove-1'));

    expect(statusLine.message).toBe('Deleted design. Undo restores it.');
    const undo = at(container, 'workflows-undo');
    await waitFor(() => expect(document.activeElement).toBe(undo));

    await fireEvent.click(undo);
    expect(at(container, 'workflow-node-title-1').textContent.trim()).toBe('design');
  });

  // Decision 6 — the keys take the toolbar's path, so they say the same and focus the same.
  it.each(['Delete', 'Backspace'])('deletes the selected step on %s, names it, and hands focus to Undo', async (key) => {
    const { container } = mount([record()]);
    await fireEvent.click(rowFor(container, 'design-then-build'));
    const card = at(container, 'workflow-node-1');
    await fireEvent.click(card);
    card.focus();

    await fireEvent.keyDown(card, { key });

    expect(statusLine.message).toBe('Deleted design. Undo restores it.');
    await waitFor(() => expect(document.activeElement).toBe(at(container, 'workflows-undo')));
  });

  it('deletes nothing when Backspace is typed in the selected step’s label field', async () => {
    const { container } = mount([record()]);
    await fireEvent.click(rowFor(container, 'design-then-build'));
    await fireEvent.click(at(container, 'workflow-node-1'));
    const label = at(container, 'workflow-node-label-1');
    label.focus();

    await fireEvent.keyDown(label, { key: 'Backspace' });

    expect(at(container, 'workflow-node-title-1').textContent.trim()).toBe('design');
    expect(statusLine.message).toBe('Selected design.');
  });

  // Finding 93 — a move changes the step's place in the saved order, which the
  // canvas does not draw for the steps a run reaches, so its card stays put.
  it('says where a moved step went in the saved order, while its card keeps its place', async () => {
    const { container } = mount([record()]);
    await fireEvent.click(rowFor(container, 'design-then-build'));
    await fireEvent.click(at(container, 'workflow-node-1'));
    const cardTitles = (): string[] =>
      [...container.querySelectorAll('[data-testid^="workflow-node-title-"]')].map((title) =>
        title.textContent.trim()
      );
    const before = cardTitles();

    await fireEvent.click(at(container, 'workflow-node-up-1'));

    await waitFor(() =>
      expect(statusLine.message).toBe(
        'Moved design to position 1 of 2 in the saved step order. ' +
          'The canvas places the steps a run can reach by their connections, not by this order.'
      )
    );
    expect(cardTitles()).toEqual(before);
  });

  it('names a deleted branch and hands focus to Undo', async () => {
    const { container } = mount([record()]);
    await fireEvent.click(rowFor(container, 'design-then-build'));
    await fireEvent.click(at(container, 'workflow-branch-0'));

    await fireEvent.click(at(container, 'workflow-connection-remove-0'));

    expect(statusLine.message).toBe('Deleted Connection from design to build. Undo restores it.');
    await waitFor(() => expect(document.activeElement).toBe(at(container, 'workflows-undo')));
  });

  // The mockup's palette says what it adds, "for screen readers": focus stays on the
  // palette, and nothing else tells a listener that a card appeared on the canvas.
  it('names a step the palette adds as its new card is titled', async () => {
    const withPhases = {
      ...snapshot([record()]),
      phaseCatalog: {
        state: 'ready',
        records: [],
        effective: [{ phaseId: 'speckit-specify', name: 'Specify', version: 1, instruction: 'Specify' }],
        revision: 'p-1',
        warnings: []
      }
    } as unknown as WorkflowSnapshot;
    const { container } = render(WorkflowCatalogEditor, { snapshot: withPhases, trusted: true });
    await fireEvent.click(rowFor(container, 'design-then-build'));

    await fireEvent.click(at(container, 'workflow-palette-phase-speckit-specify'));

    const title = at(container, 'workflow-node-title-2').textContent.trim();
    expect(title).not.toBe('');
    await waitFor(() => expect(statusLine.message).toBe(`Added ${title}.`));
  });

  it('names a step the canvas + adds', async () => {
    const { container } = mount([record()]);
    await fireEvent.click(rowFor(container, 'design-then-build'));

    await fireEvent.click(at(container, 'workflow-insert-after-build'));

    const title = at(container, 'workflow-node-title-2').textContent.trim();
    expect(title).not.toBe('');
    await waitFor(() => expect(statusLine.message).toBe(`Added ${title}.`));
  });

  it('names the branch Split adds by the name its arm carries', async () => {
    const { container } = mount([record()]);
    await fireEvent.click(rowFor(container, 'design-then-build'));
    await fireEvent.click(at(container, 'workflow-node-1'));

    await fireEvent.click(at(container, 'workflow-palette-split'));

    await waitFor(() =>
      expect(statusLine.message).toBe('Added Branch from design to build: else.')
    );
  });

  it('names a step the + on an arm puts between its two cards', async () => {
    const { container } = mount([record()]);
    await fireEvent.click(rowFor(container, 'design-then-build'));

    await fireEvent.click(at(container, 'workflow-splice-0'));

    const title = at(container, 'workflow-node-title-2').textContent.trim();
    expect(title).not.toBe('');
    await waitFor(() => expect(statusLine.message).toBe(`Added ${title}.`));
  });

  it('names the branch the inspector adds as it names the one Split adds', async () => {
    const { container } = mount([record()]);
    await fireEvent.click(rowFor(container, 'design-then-build'));
    await fireEvent.click(at(container, 'workflow-node-1'));

    await fireEvent.click(at(container, 'workflow-node-branch-add-1'));

    await waitFor(() =>
      expect(statusLine.message).toBe('Added Branch from design to build: else.')
    );
  });

  it('says nothing when a + has no Phase or Pipeline to add, because nothing was added', async () => {
    const withoutBlocks = {
      ...snapshot([record()]),
      pipelineCatalog: { state: 'ready', records: [], effective: [], revision: 'w', warnings: [] }
    } as unknown as WorkflowSnapshot;
    const { container } = render(WorkflowCatalogEditor, { snapshot: withoutBlocks, trusted: true });
    await fireEvent.click(rowFor(container, 'design-then-build'));

    await fireEvent.click(at(container, 'workflow-insert-after-build'));
    await tick();

    expect(at(container, 'workflow-node-title-2')).toBeNull();
    expect(statusLine.message).toBe(STATUS_LINE_READY);
  });
});

// ── A + that adds nothing (finding 211 of the webview port review) ─────────

describe('WorkflowCatalogEditor leaves a Workflow as it was when a + adds nothing', () => {
  const at = (container: HTMLElement, testid: string): HTMLElement =>
    container.querySelector(`[data-testid="${testid}"]`) as HTMLElement;

  // With no Phase and no Pipeline in the catalogs, a + on the canvas has
  // nothing to add, and the edit it applies hands the Workflow back unchanged.
  const mountWithoutBlocks = () =>
    render(WorkflowCatalogEditor, {
      snapshot: {
        ...snapshot([record()]),
        pipelineCatalog: { state: 'ready', records: [], effective: [], revision: 'w', warnings: [] }
      } as unknown as WorkflowSnapshot,
      trusted: true
    });

  const isOff = (container: HTMLElement, testid: string): boolean =>
    (at(container, testid) as HTMLButtonElement).disabled;

  it('keeps a stored Workflow clean, with nothing to undo or revert', async () => {
    const { container } = mountWithoutBlocks();
    await fireEvent.click(rowFor(container, 'design-then-build'));

    await fireEvent.click(at(container, 'workflow-insert-after-build'));
    await tick();

    expect(at(container, 'workflow-topbar-dirty')).toBeNull();
    expect(isOff(container, 'workflows-undo')).toBe(true);
    expect(isMenuItemOff(at(container, 'workflows-discard'))).toBe(true);
  });

  it('keeps the last real edit one Undo away', async () => {
    const { container } = mountWithoutBlocks();
    await fireEvent.click(rowFor(container, 'design-then-build'));
    await fireEvent.click(at(container, 'workflow-node-1'));
    await fireEvent.click(at(container, 'workflow-node-remove-1'));
    expect(at(container, 'workflow-node-title-1')).toBeNull();

    await fireEvent.click(at(container, 'workflow-insert-after-build'));
    await tick();
    await fireEvent.click(at(container, 'workflows-undo'));

    expect(at(container, 'workflow-node-title-1').textContent.trim()).toBe('design');
  });

  it('keeps a step that Undo took back ready to redo', async () => {
    const { container } = mountWithoutBlocks();
    await fireEvent.click(rowFor(container, 'design-then-build'));
    await fireEvent.click(at(container, 'workflow-node-1'));
    await fireEvent.click(at(container, 'workflow-node-remove-1'));
    await fireEvent.click(at(container, 'workflows-undo'));

    await fireEvent.click(at(container, 'workflow-insert-after-build'));
    await tick();

    expect(isOff(container, 'workflows-redo')).toBe(false);
    await fireEvent.click(at(container, 'workflows-redo'));
    expect(at(container, 'workflow-node-title-1')).toBeNull();
  });
});

// ── Duplicate (US5 scenario 5) ─────────────────────────────────────────────

describe('WorkflowCatalogEditor duplicate (US5, T055)', () => {
  it('lands the copy under a distinct identifier', async () => {
    // Feature 099 (T496f, FR-042) — the source was a `built-in` row and the
    // claim had two halves: a distinct id, and a destination the operator could
    // actually write. One layer settles the destination, so what remains is the
    // half a single catalog still has to decide — a copy that reused the
    // identifier would collide with its own original on save.
    const { container } = mount([record({ workflowId: 'shipped-flow' })]);
    await fireEvent.click(rowFor(container, 'shipped-flow'));
    await fireEvent.click(
      container.querySelector('[data-testid="workflows-duplicate"]') as HTMLElement
    );

    await openPicker(container);
    const copy = container.querySelector('[data-testid="workflows-list-item-shipped-flow-copy"]');
    expect(copy, 'the copy must appear under its own identifier').not.toBeNull();
  });

  it('leaves the original untouched', async () => {
    const { container, getByTestId } = mount([record({ workflowId: 'shipped-flow' })]);
    const before = rowFor(container, 'shipped-flow').textContent;
    await fireEvent.click(rowFor(container, 'shipped-flow'));
    await fireEvent.click(
      container.querySelector('[data-testid="workflows-duplicate"]') as HTMLElement
    );

    await fireEvent.click(getByTestId('workflow-crumb-list'));
    const original = rowFor(container, 'shipped-flow');
    expect(original.textContent).toBe(before);
  });

  it('makes the copy editable', async () => {
    const { container } = mount([record({ workflowId: 'shipped-flow' })]);
    await fireEvent.click(rowFor(container, 'shipped-flow'));
    await fireEvent.click(
      container.querySelector('[data-testid="workflows-duplicate"]') as HTMLElement
    );
    await openPicker(container);
    await fireEvent.click(rowFor(container, 'shipped-flow-copy'));

    const name = container.querySelector<HTMLInputElement>('[data-testid="workflow-field-name"]');
    expect(name?.disabled).toBe(false);
    expect(name?.readOnly).toBe(false);
  });

  it('withholds duplicate while the operator is untrusted', async () => {
    // Rendered-but-disabled, not absent. Asserting only "not clickable" would
    // pass on a build that ships no duplicate control at all.
    const untrusted = mount([record()], false);
    await fireEvent.click(rowFor(untrusted.container, 'design-then-build'));
    const withheld = untrusted.container.querySelector<HTMLButtonElement>(
      '[data-testid="workflows-duplicate"]'
    );
    expect(withheld, 'duplicate must render even while untrusted').not.toBeNull();
    expect(isMenuItemOff(withheld)).toBe(true);

    cleanup();

    const trusted = mount([record()], true);
    await fireEvent.click(rowFor(trusted.container, 'design-then-build'));
    const offered = trusted.container.querySelector<HTMLButtonElement>(
      '[data-testid="workflows-duplicate"]'
    );
    expect(isMenuItemOff(offered), 'trust is what gates it, nothing else').toBe(false);
  });
});

// ── Workflows list parity, empty catalog, and Track 2 UX unification ───────

describe('WorkflowCatalogEditor list-first view and empty catalog (Feature 326)', () => {
  it('shows the framed empty state with Import… when no Workflows exist, and no picker', async () => {
    const onopenimport = vi.fn();
    const { container } = render(WorkflowCatalogEditor, {
      snapshot: snapshot([]),
      trusted: true,
      onopenimport
    });
    expect(container.querySelector('[data-testid="catalog-empty-state-workflow"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="workflows-no-selection"]')).toBeNull();
    expect(container.querySelector('[data-testid="workflow-picker-list"]')).toBeNull();
    expect(container.querySelector('[data-testid="process-import-preflight"]')).toBeNull();

    const emptyImport = container.querySelector('[data-testid="catalog-empty-import-workflow"]') as HTMLButtonElement;
    expect(emptyImport).not.toBeNull();
    await fireEvent.click(emptyImport);
    expect(onopenimport).toHaveBeenCalledWith(emptyImport);
  });

  it('opens on the Workflows list table when Workflows exist, without an open picker', () => {
    const { container } = mount([record({ workflowId: 'shipped-flow' })]);
    expect(container.querySelector('[data-testid="workflow-catalog-list"]')).not.toBeNull();
    expect(rowFor(container, 'shipped-flow')).not.toBeNull();
    expect(container.querySelector('[data-testid="workflow-picker-list"]')).toBeNull();
    expect(container.querySelector('[data-testid="workflows-no-selection"]')).toBeNull();
  });

  it('filters Workflows by search query and status view pills and reports count', async () => {
    const { container, getByTestId } = mount([
      record({ workflowId: 'alpha-flow' }),
      record({ workflowId: 'broken-flow', status: 'invalid' })
    ]);

    expect(getByTestId('workflows-countline').textContent.trim()).toBe('2 workflows');

    await fireEvent.click(getByTestId('workflows-show-invalid'));
    expect(container.querySelector('[data-testid="workflows-list-item-alpha-flow"]')).toBeNull();
    expect(container.querySelector('[data-testid="workflows-list-item-broken-flow"]')).not.toBeNull();
    expect(getByTestId('workflows-countline').textContent.trim()).toBe('1 of 2 workflows');

    await fireEvent.click(getByTestId('workflows-show-all'));
    await fireEvent.input(getByTestId('workflows-search'), { target: { value: 'zzz' } });
    expect(getByTestId('workflows-no-match').textContent.trim()).toBe(
      'No Workflows match the search or the status filter.'
    );
  });

  it('offers Open, Duplicate, Export YAML… dialog, and Deactivate… in the per-row ⋯ menu', async () => {
    deactivateSpy.mockClear();
    const { container, getByTestId } = mount([record({ workflowId: 'shipped-flow' })]);
    const tr = rowFor(container, 'shipped-flow').closest('tr') as HTMLElement;
    const menu = tr.querySelector('[role="menu"]') as HTMLElement;
    const itemOrder = [...menu.children].map((el) =>
      el.tagName === 'HR' ? 'hr' : el.getAttribute('data-testid')
    );
    expect(itemOrder).toEqual([
      'workflows-row-open-shipped-flow',
      'workflows-row-duplicate-shipped-flow',
      'workflows-row-export-shipped-flow',
      'hr',
      'workflows-row-remove-shipped-flow'
    ]);

    // Export YAML… opens the modal inclusion dialog
    await fireEvent.click(getByTestId('workflows-row-export-shipped-flow'));
    const dialog = getByTestId('workflows-export-panel');
    expect(dialog.getAttribute('role')).toBe('dialog');
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    await fireEvent.click(getByTestId('workflows-export-cancel'));
    expect(container.querySelector('[data-testid="workflows-export-panel"]')).toBeNull();

    // Deactivate… routes through deactivateDefinition
    await fireEvent.click(getByTestId('workflows-row-remove-shipped-flow'));
    expect(deactivateSpy).toHaveBeenCalledTimes(1);
    expect(deactivateSpy.mock.calls[0][0].id).toBe('shipped-flow');
  });

  it('dismisses the floating switcher popover on outside click and Escape', async () => {
    const { container, getByTestId } = mount([record({ workflowId: 'shipped-flow' })]);
    await fireEvent.click(rowFor(container, 'shipped-flow'));
    await openPicker(container);
    expect(container.querySelector('[data-testid="workflow-picker-list"]')).not.toBeNull();

    // Outside mousedown closes the popover
    await fireEvent.mouseDown(getByTestId('workflow-canvas'));
    expect(container.querySelector('[data-testid="workflow-picker-list"]')).toBeNull();

    // Reopen and dismiss via Escape
    await openPicker(container);
    expect(container.querySelector('[data-testid="workflow-picker-list"]')).not.toBeNull();
    await fireEvent.keyDown(window, { key: 'Escape' });
    expect(container.querySelector('[data-testid="workflow-picker-list"]')).toBeNull();
  });

  it('reports dirty state upward to Builder so top-level Import… gates Workflow commits accurately', async () => {
    const ondirtychange = vi.fn();
    const { container } = render(WorkflowCatalogEditor, {
      snapshot: snapshot([record({ workflowId: 'shipped-flow' })]),
      trusted: true,
      ondirtychange
    });
    expect(container.querySelector('[data-testid="process-import-preflight"]')).toBeNull();
    expect(ondirtychange).toHaveBeenLastCalledWith({ dirty: false, savePending: false });

    await fireEvent.click(rowFor(container, 'shipped-flow'));
    await fireEvent.click(
      container.querySelector('[data-testid="workflows-duplicate"]') as HTMLElement
    );
    await tick();

    expect(ondirtychange).toHaveBeenLastCalledWith({ dirty: true, savePending: false });
  });
});

// ── Defect anchoring (FR-044) ──────────────────────────────────────────────

describe('WorkflowCatalogEditor defect anchoring (US5, T055)', () => {
  const DEFECTIVE = record({
    errors: [
      {
        field: 'connections[0].to',
        code: 'unresolved-endpoint',
        message: 'connections[0].to names no port on that node.'
      },
      {
        field: 'nodes[1].pipelineId',
        code: 'unknown-pipeline',
        message: 'nodes[1].pipelineId names no Pipeline in the catalog.'
      }
    ]
  });

  it('anchors each host defect to the specific thing it concerns (FR-044)', async () => {
    // The anchors changed with the surface: a node defect lands on that node's
    // card, and a connection defect on that arm's chip. What did NOT change is
    // that each one lands on the control that produced it rather than in one
    // undifferentiated list at the bottom.
    const { container } = mount([DEFECTIVE]);
    await fireEvent.click(rowFor(container, 'design-then-build'));

    const card = container.querySelector('[data-testid="workflow-node-1"]');
    const chip = container.querySelector('[data-testid="workflow-branch-0"]');
    expect(card, 'the defective node card must render').not.toBeNull();
    expect(chip, 'the defective branch chip must render').not.toBeNull();
    expect(card?.getAttribute('data-invalid')).toBe('true');
    expect(chip?.getAttribute('data-invalid')).toBe('true');

    // The node's message renders beside its card; the branch's renders in the
    // inspector, which is where that arm's controls now live.
    // `WorkflowRowDefects` exposes an `id`, because that is what the card's
    // `aria-describedby` has to name.
    const cardDefects = container.querySelector('#workflow-node-defects-1');
    expect(cardDefects?.textContent).toContain('names no Pipeline');

    await fireEvent.click(chip as HTMLElement);
    const branchDefects = container.querySelector('#workflow-connection-defects-0');
    expect(branchDefects?.textContent).toContain('names no port');
  });

  it('lists every defect when the host repeats a field and code (FR-044)', async () => {
    // The host reports one `missing-required-input` per unbound port of a child Workflow node, all
    // under that node's `workflowId`, so two ports repeat field and code and differ only in the
    // message. Keying the rows by the two makes Svelte throw `each_key_duplicate`, which replaces
    // the whole route. Node 9 does not exist in this graph, which is where every such defect lands
    // once the definition fails to parse: it anchors to no row and is listed on the Workflow.
    const unbound = (nodeIndex: number, portId: string) => ({
      field: `nodes[${nodeIndex}].workflowId`,
      code: 'missing-required-input',
      message: `Required input port '${portId}' on node 'n${nodeIndex}' is missing.`
    });
    const { container } = mount([
      record({
        errors: [unbound(1, 'alpha'), unbound(1, 'beta'), unbound(9, 'gamma'), unbound(9, 'delta')]
      })
    ]);
    await fireEvent.click(rowFor(container, 'design-then-build'));

    const nodeDefects = container.querySelector('#workflow-node-defects-1')?.textContent ?? '';
    expect(nodeDefects).toContain('alpha');
    expect(nodeDefects).toContain('beta');
    const workflowDefects =
      container.querySelector('[data-testid="workflow-field-errors"]')?.textContent ?? '';
    expect(workflowDefects).toContain('gamma');
    expect(workflowDefects).toContain('delta');
  });

  // The lifecycle panel keeps the saved defects on demand (FR-015), and the Issues list below
  // it lists those with no row of their own. Each saved defect is listed once: the panel keeps
  // those a step owns, which show on that step, and those past the Issues list's cap of five,
  // which show nowhere else.
  it('lists each saved defect once, in the panel or in the Issues list', async () => {
    const unbound = (nodeIndex: number, portId: string) => ({
      field: `nodes[${nodeIndex}].workflowId`,
      code: 'missing-required-input',
      message: `Required input port '${portId}' on node 'n${nodeIndex}' is missing.`
    });
    const { container } = mount([
      record({
        lifecycle: {
          state: 'active',
          createdAt: 0,
          updatedAt: 0,
          activeVersionId: 'v1',
          expectedDraftVersion: 'no-draft',
          versions: []
        },
        errors: [
          unbound(1, 'alpha'),
          unbound(9, 'gamma'),
          unbound(9, 'delta'),
          unbound(9, 'epsilon'),
          unbound(9, 'zeta'),
          unbound(9, 'omega')
        ]
      })
    ]);
    await fireEvent.click(rowFor(container, 'design-then-build'));

    const ports = (testId: string): string[] =>
      [...container.querySelectorAll(`[data-testid="${testId}"] li`)].map(
        (item) => /'(\w+)'/.exec(item.textContent)?.at(1) ?? ''
      );
    expect(ports('workflow-field-errors')).toEqual(['gamma', 'delta', 'epsilon', 'zeta']);
    expect(ports('definition-row-defects-design-then-build')).toEqual(['alpha', 'omega']);
  });

  // The saved defects and the draft's own checks each have a cap of their own on what the
  // Builder shows, so a check the draft fails always shows, and moves no saved defect between
  // the Issues list and the panel.
  describe('when the draft fails a check of its own as well', () => {
    const saved = (label: string, field = 'nodes[9].workflowId') => ({
      field,
      code: 'missing-required-input',
      message: `Saved defect ${label}.`
    });
    const ISSUES = 'workflow-field-errors';
    const PANEL = 'definition-row-defects-design-then-build';

    const mountSaved = async (labels: readonly string[]) => {
      const rendered = mount([
        record({
          lifecycle: {
            state: 'active',
            createdAt: 0,
            updatedAt: 0,
            activeVersionId: 'v1',
            expectedDraftVersion: 'no-draft',
            versions: []
          },
          errors: [
            saved('on a step', 'nodes[1].workflowId'),
            ...labels.map((label) => saved(label))
          ]
        })
      ]);
      await fireEvent.click(rowFor(rendered.container, 'design-then-build'));
      const savedIn = (testId: string): string[] =>
        [...rendered.container.querySelectorAll(`[data-testid="${testId}"] li`)]
          .map((item) => /Saved defect ([\w ]+)\./.exec(item.textContent)?.at(1) ?? '')
          .filter((label) => label !== '');
      const failNameCheck = () =>
        fireEvent.input(rendered.getByTestId('workflow-field-name'), { target: { value: '' } });
      return { ...rendered, savedIn, failNameCheck };
    };

    it('gives the check a place the cap has left, and moves no saved defect', async () => {
      const { getByTestId, savedIn, failNameCheck } = await mountSaved(['two', 'three', 'four']);
      expect(savedIn(ISSUES)).toEqual(['two', 'three', 'four']);
      expect(savedIn(PANEL)).toEqual(['on a step']);

      await failNameCheck();

      expect(getByTestId(ISSUES).textContent).toContain('Name is required.');
      expect(savedIn(ISSUES)).toEqual(['two', 'three', 'four']);
      expect(savedIn(PANEL)).toEqual(['on a step']);
    });

    it('shows the check, and moves no saved defect, when the saved ones fill the cap', async () => {
      const { getByTestId, savedIn, failNameCheck } = await mountSaved([
        'two',
        'three',
        'four',
        'five',
        'six'
      ]);
      expect(savedIn(ISSUES)).toEqual(['two', 'three', 'four', 'five']);
      expect(savedIn(PANEL)).toEqual(['on a step', 'six']);

      await failNameCheck();

      // Save is disabled for the check, so the check must say why.
      expect(getByTestId(ISSUES).textContent).toContain('Name is required.');
      expect(savedIn(ISSUES)).toEqual(['two', 'three', 'four', 'five']);
      expect(savedIn(PANEL)).toEqual(['on a step', 'six']);
    });
  });

  it('counts under the Issues list the checks past the cap', async () => {
    const blankInputs = Array.from({ length: 7 }, (_, index) => ({
      portId: `in_${index}`,
      label: '',
      type: 'text'
    }));
    const definition = {
      ...record().definition,
      inputs: blankInputs
    } as unknown as WorkflowCatalogSourceProjection['definition'];
    const { container, getByTestId } = mount([record({ definition })]);
    await fireEvent.click(rowFor(container, 'design-then-build'));

    const issues = getByTestId('workflow-field-errors');
    const lines = [...issues.querySelectorAll('li')].map((item) => item.textContent.trim());
    expect(lines.filter((line) => line.endsWith('Port label is required.'))).toHaveLength(5);
    expect(getByTestId('workflow-hidden-checks').textContent.trim()).toBe(
      '2 more issues, shown as the others are fixed.'
    );
    const headings = [...getByTestId('workflow-settings-inspector').querySelectorAll('h3')].map(
      (heading) => heading.textContent.trim()
    );
    expect(headings).toContain('Issues (7)');
  });

  it('carries the association in text, not color alone (FR-044)', async () => {
    const { container } = mount([DEFECTIVE]);
    await fireEvent.click(rowFor(container, 'design-then-build'));

    const nodeRow = container.querySelector('[data-testid="workflow-node-1"]') as HTMLElement;
    // A sighted operator sees red; everyone else needs the row to say so. An
    // `aria-` association alone would not reach a magnifier user reading text.
    expect(nodeRow.textContent).toMatch(/error|invalid|problem|defect|issue/i);
    // Not `aria-invalid`: that attribute is not supported on a `listitem`, and
    // the AT association is carried by `aria-describedby` plus the text cue.
    expect(nodeRow.getAttribute('data-invalid')).toBe('true');
  });

  it('associates the defect text with the control for assistive technology', async () => {
    const { container } = mount([DEFECTIVE]);
    await fireEvent.click(rowFor(container, 'design-then-build'));

    const nodeRow = container.querySelector('[data-testid="workflow-node-1"]') as HTMLElement;
    const describedBy = nodeRow.getAttribute('aria-describedby');
    expect(describedBy, 'the row must point at its own defect text').not.toBeNull();
    // Resolved the way assistive technology resolves it: every id token in the
    // list, in order, concatenated into the accessible description.
    const description = (describedBy ?? '')
      .split(/\s+/)
      .map((id) => container.ownerDocument.getElementById(id)?.textContent ?? '')
      .join(' ');
    expect(description).toContain('names no Pipeline');
  });

  it('leaves a clean row unmarked, so the cue means something', async () => {
    const { container } = mount([record()]);
    await fireEvent.click(rowFor(container, 'design-then-build'));

    const nodeRow = container.querySelector('[data-testid="workflow-node-1"]');
    // Without this, a build that renders no node rows at all would satisfy
    // "unmarked" trivially and the cue would be proven by nothing.
    expect(nodeRow, 'the clean node row must render').not.toBeNull();
    expect(nodeRow?.getAttribute('data-invalid')).not.toBe('true');
    expect(nodeRow?.getAttribute('aria-describedby')).toBeNull();
    expect(nodeRow?.textContent).not.toMatch(/error|invalid|problem|defect|issue/i);
  });
});

// Feature 083 (US5, T059, FR-035, US5 scenario 4) — a removal asks first.
//
// The hard rule is that no destructive `postCommand` leaves the webview without
// an awaited `useConfirm`, and `tests/lint/destructive-actions.lint.test.ts`
// pins the shape of that gate statically. What a static scan cannot show is
// that declining actually stops the write, so that is what these assert: the
// same control, once confirmed and once declined, with `deactivateDefinition`
// as the witness.
//
// `useConfirm` is mocked rather than driven through the real dialog because the
// dialog is Feature 063's contract and already has its own coverage; what is
// under test here is which mutation intent this Builder declares and whether it
// waits for the answer.
//
// Feature 100 (T509b, FR-049) — the gate moved. It now lives inside
// `deactivateDefinition`, the one function that can post the command it
// authorises, so this editor no longer asks: it hands `removedName` and the
// triggering control to the helper as request fields and the helper prompts. The
// three cases that drove the local prompt are rewritten below onto that shape,
// and each of them additionally asserts `useConfirm` was NOT called here —
// because a prompt re-added at this call site would prompt twice for one
// removal and nothing else in the suite would notice.
//
// The three Reset cases are deleted rather than ported, and their tombstone is
// below. `useConfirm` stays mocked: the mock is now what proves the absence.

/**
 * Typed to `useConfirm`'s own shape so the assertions below read the call the
 * way the compiler does: an untyped `vi.fn` records `calls` as `[]` and every
 * `calls[0][1].context` read becomes an `any` no one is checking.
 */
type ConfirmCall = (
  actionKey: string,
  options: { originatingElement?: HTMLElement | null; context?: Record<string, unknown> }
) => Promise<boolean>;

const useConfirmMock = vi.hoisted(() => vi.fn<ConfirmCall>(async () => true));
vi.mock('../../lib/use-confirm', () => ({ useConfirm: useConfirmMock, isModalOpen: () => false }));

describe('removal is a deactivation, gated where it is posted (FR-049)', () => {
  it('sends one removal for the selected row, addressed by its own id', async () => {
    deactivateSpy.mockClear();
    useConfirmMock.mockClear();

    const { container, getByTestId } = mount([record()]);
    await fireEvent.click(rowFor(container, 'design-then-build'));
    const trigger = getByTestId('workflows-remove');
    await fireEvent.click(trigger);

    expect(deactivateSpy).toHaveBeenCalledTimes(1);
    const [request, options] = deactivateSpy.mock.calls[0];
    // Feature 101 (T030) — `toEqual` is exact, and that is the point: the write
    // names one definition and carries no layer. The `mutation: { kind: 'remove' }`
    // and the whole-layer-minus-the-row `workflows: []` that stood here are both
    // gone, because the command posted is what says "deactivate" now.
    expect(request).toEqual({
      kind: 'workflow',
      id: 'design-then-build',
      // The fixture record carries no draft, so the staleness token is the
      // sentinel rather than a version id (FR-024).
      expectedDraftVersion: 'no-draft'
    });
    // What the prompt must say and where focus must return, handed to the helper
    // as options because the helper is what asks. Feature 099 (T496f, FR-042) — a
    // `scope` stood beside the name in the old prompt context; `toEqual` here is
    // exact, so its absence is pinned.
    // FR-R4-F05 review (I6, I8) — the options also carry the editor's wait for a late answer.
    expect(options).toEqual({
      definitionName: 'Design then Build',
      originatingElement: trigger,
      wait: expect.objectContaining({ onLateOutcome: expect.any(Function) })
    });
  });

  it('asks nothing itself, so one removal cannot prompt twice', async () => {
    deactivateSpy.mockClear();
    useConfirmMock.mockClear();

    const { container, getByTestId } = mount([record()]);
    await fireEvent.click(rowFor(container, 'design-then-build'));
    await fireEvent.click(getByTestId('workflows-remove'));

    // The gate is `deactivateDefinition`'s, and it is mocked away here. A prompt
    // restored at this call site would still pass every other assertion in this
    // block while asking the operator twice for one removal.
    expect(useConfirmMock).not.toHaveBeenCalled();
    expect(deactivateSpy).toHaveBeenCalledTimes(1);
  });

  it('reports nothing when the operator declines, because nothing was sent', async () => {
    deactivateSpy.mockClear();
    useConfirmMock.mockClear();
    deactivateSpy.mockResolvedValueOnce({ status: 'rejected', reason: 'declined' });

    const { container, getByTestId } = mount([record()]);
    await fireEvent.click(rowFor(container, 'design-then-build'));
    await fireEvent.click(getByTestId('workflows-remove'));
    await tick();

    // A decline is neither a save nor a failure, and that is only observable in
    // the surface: no banner, the row still listed, the control live again
    // rather than stuck behind a pending save the host never performed.
    expect(container.querySelector('[data-testid="workflow-save-error-banner"]')).toBeNull();
    await openPicker(container);
    expect(rowFor(container, 'design-then-build')).not.toBeNull();
    expect(isMenuItemOff(getByTestId('workflows-remove'))).toBe(false);
  });

  it('names only the removed row, so an unsaved draft cannot ride along', async () => {
    deactivateSpy.mockClear();
    useConfirmMock.mockClear();

    const { container, getByTestId } = mount([record(), record({ workflowId: 'keeper' })]);
    // An unsaved draft, created before the removal.
    await fireEvent.click(getByTestId('workflows-add'));
    // Adding selects the new draft, which closes the picker the list lives in.
    await openPicker(container);
    await fireEvent.click(rowFor(container, 'design-then-build'));
    await fireEvent.click(getByTestId('workflows-remove'));

    // Feature 101 (T030) — this used to assert the stored layer minus the removed
    // row, because the write was the layer and an unsaved draft riding along would
    // declare two intents in one write. Addressing one definition by id retires
    // that whole failure mode: the request names `design-then-build` and nothing
    // else, so `keeper` and the draft are unreachable from it by construction.
    expect(deactivateSpy).toHaveBeenCalledTimes(1);
    expect(deactivateSpy.mock.calls[0][0].id).toBe('design-then-build');
  });

  // Feature 100 (T509b, FR-049) — three Reset cases stood here: the mutation and
  // its empty layer, the prompt counting only stored rows, and the declined
  // reset writing nothing. They are deleted rather than rewritten, because their
  // whole subject is gone: Reset was one atomic layer-wide write, and the
  // versioned store deactivates one definition at a time. A button whose
  // atomicity the store does not provide is a button that lies, so
  // `WorkflowToolbar` no longer offers one and `confirmWorkflowLayerReset` is
  // deleted. A bulk surface, if it is wanted, is FR-R3-017's to design against
  // per-definition writes. What those cases really encoded — that one prompt
  // names what it is about to destroy — survives above in `removedName`.

  it('offers removal against any stored row, trust being the only gate', async () => {
    // Feature 099 (T496f, FR-042, FR-043) — this pinned remove DISABLED against
    // a `built-in` row. With the read-only tier gone, where a row came from
    // gates nothing, and the case below — the same control, disabled by an
    // untrusted workspace — is what the pair now distinguishes it from.
    const { container, getByTestId } = mount([record({ workflowId: 'shipped' })]);
    await fireEvent.click(rowFor(container, 'shipped'));
    expect(isMenuItemOff(getByTestId('workflows-remove'))).toBe(false);
  });

  it('offers no removal in an untrusted workspace (FR-029)', async () => {
    const { container, getByTestId } = mount([record()], false);
    await fireEvent.click(rowFor(container, 'design-then-build'));
    expect(isMenuItemOff(getByTestId('workflows-remove'))).toBe(true);
  });
});

// The Workflows tab's notices are the Phase tab's: the catalog's warnings and a refused write
// are the redesign's attention banner (sg-core.css `.attn`), and the loading, error, empty and
// no-selection lines take the Builder's one `.catalog-state` rule. A rule scoped to one
// editor's component styles that editor's notices and leaves the other's as bare text.
describe('WorkflowCatalogEditor notices', () => {
  it('draws the catalog’s warnings as the redesign’s warning banner', () => {
    const base = snapshot([record()]);
    const warned = {
      ...base,
      workflowCatalog: {
        ...base.workflowCatalog,
        warnings: [{ code: 'workflow-skipped', message: 'One Workflow record could not be read.' }]
      }
    } as WorkflowSnapshot;
    const { getByTestId } = render(WorkflowCatalogEditor, { snapshot: warned, trusted: true });

    const banner = getByTestId('workflow-catalog-warnings');
    expect([...banner.classList]).toEqual(expect.arrayContaining(['attn', 'warn']));
    expect(banner.querySelector('svg.ic use')?.getAttribute('href')).toBe('#i-warn');
    expect(banner.querySelector('.body')?.textContent.trim()).toBe('One Workflow record could not be read.');
  });

  it('draws a refused write as the redesign’s banner, dismissed by an icon button', async () => {
    deactivateSpy.mockResolvedValueOnce({ status: 'rejected', reason: 'stale-catalog' });
    const { container, getByTestId, queryByTestId } = mount([record()]);
    await fireEvent.click(rowFor(container, 'design-then-build'));
    await fireEvent.click(getByTestId('workflows-remove'));
    await tick();

    const banner = getByTestId('workflow-save-error-banner');
    expect(banner.classList.contains('attn')).toBe(true);
    expect(banner.classList.contains('warn')).toBe(false);
    expect(banner.querySelector('svg.ic use')?.getAttribute('href')).toBe('#i-warn');
    expect(banner.querySelector('.body')?.textContent).toMatch(/^Save rejected: This Workflow layer changed/);

    const dismiss = banner.querySelector<HTMLButtonElement>('button.icon-btn');
    expect(dismiss?.getAttribute('aria-label')).toBe('Dismiss Workflow save error');
    expect(dismiss?.querySelector('use')?.getAttribute('href')).toBe('#i-x');
    // The icon is the button's only content, so no text glyph is read out beside the label.
    expect(dismiss?.textContent.trim()).toBe('');
    if (dismiss) await fireEvent.click(dismiss);
    expect(queryByTestId('workflow-save-error-banner')).toBeNull();
  });

  it('styles the catalog’s own states with the Builder’s shared rule, ahead of the error colour', () => {
    const sheet = readFileSync(join(__dirname, '../PipelineBuilderEditors/pipeline-builder.css'), 'utf8');
    const state = sheet.indexOf('.pb .catalog-state {');
    expect(state, 'a .catalog-state rule in pipeline-builder.css').toBeGreaterThanOrEqual(0);
    // Both rules weigh two classes, so the error colour wins only by coming later.
    expect(state).toBeLessThan(sheet.indexOf('.pb .catalog-error'));
  });
});

// Feature 083 (US7, T060, FR-045) — the missing-Pipeline prerequisite.
//
// A Workflow node runs a Pipeline, so with no Pipeline resolving there is
// nothing a Workflow could be composed of. This mirrors the shipped 082
// empty-Phase state on PipelineCatalogEditor: the Builder still opens, because
// the catalog resolved fine and existing rows are worth reading, but the reason
// has to be readable text rather than a disabled button left to interpret.
//
// The state is read from `pipelineCatalog.effective`, never from `records`.
// An invalid Pipeline never enters the effective layer host-side, so US7
// scenario 2 collapses into scenario 1 by construction — and the test below
// holds it there, because deriving from `records.length` instead would pass
// scenario 1 and quietly fail scenario 2.
describe('missing-Pipeline prerequisite (US7, FR-045)', () => {
  const withPipelines = (
    records: readonly WorkflowCatalogSourceProjection[],
    catalog: unknown
  ): WorkflowSnapshot =>
    ({ ...snapshot(records), pipelineCatalog: catalog }) as unknown as WorkflowSnapshot;

  /** Resolved cleanly, holding nothing. */
  const EMPTY = { state: 'ready', records: [], effective: [], revision: 'w', warnings: [] };

  /** Resolved, holding rows — every one of which failed validation. */
  const ALL_INVALID = {
    ...EMPTY,
    records: [
      { key: 'broken::0', pipelineId: 'broken', status: 'invalid', definition: null, display: {}, errors: [{ field: 'phaseIds', code: 'unresolved', message: 'no such Phase' }] }
    ]
  };

  const mountWith = (catalog: unknown, records: readonly WorkflowCatalogSourceProjection[] = []) =>
    render(WorkflowCatalogEditor, {
      props: { snapshot: withPipelines(records, catalog), trusted: true }
    });

  const noticeIn = (container: HTMLElement) =>
    container.querySelector('[data-testid="workflows-no-pipelines"]');

  const saveIn = (container: HTMLElement) =>
    container.querySelector('[data-testid="workflows-save-all"]') as HTMLButtonElement;

  it('explains the missing prerequisite as text, not as a bare disabled control', async () => {
    const { container, getByTestId } = mountWith(EMPTY);
    await fireEvent.click(getByTestId('workflows-add'));
    const notice = noticeIn(container);
    expect(notice).not.toBeNull();
    expect(notice?.getAttribute('role')).toBe('status');
    expect(notice?.textContent ?? '').toMatch(/Phase/i);
    expect((notice?.textContent ?? '').trim().length).toBeGreaterThan(20);
    expect(saveIn(container).hasAttribute('disabled')).toBe(false);
    expect(saveIn(container).getAttribute('aria-disabled')).toBe('true');
  });

  it('treats a catalog whose every Pipeline is invalid exactly like an empty one', async () => {
    const { container, getByTestId } = mountWith(ALL_INVALID);
    await fireEvent.click(getByTestId('workflows-add'));
    expect(noticeIn(container)).not.toBeNull();
    expect(saveIn(container).hasAttribute('disabled')).toBe(false);
    expect(saveIn(container).getAttribute('aria-disabled')).toBe('true');
  });

  it('still renders the stored rows rather than hiding the Library', () => {
    const { container } = mountWith(EMPTY, [record()]);
    expect(rowFor(container, 'design-then-build')).not.toBeNull();
  });

  // The one case the pre-existing draft validation does not already cover: a
  // duplicate carries nodes and a start set, so it has no advisory defect and
  // would save cleanly into a catalog that resolves none of the Pipelines its
  // nodes name. Without an explicit gate this is enabled.
  it('refuses to save a duplicate whose nodes no Pipeline resolves', async () => {
    const { container, getByTestId } = mountWith(EMPTY, [record()]);
    await fireEvent.click(rowFor(container, 'design-then-build'));
    await fireEvent.click(getByTestId('workflows-duplicate'));

    expect(getByTestId('workflow-field-workflowId')).toBeTruthy();
    expect(saveIn(container).hasAttribute('disabled')).toBe(false);
    expect(saveIn(container).getAttribute('aria-disabled')).toBe('true');
  });

  it('becomes usable when a refreshed snapshot carries a valid Pipeline, with no reload', async () => {
    const { container, getByTestId, rerender } = mountWith(EMPTY, [record()]);
    await fireEvent.click(rowFor(container, 'design-then-build'));
    await fireEvent.click(getByTestId('workflows-duplicate'));
    expect(saveIn(container).hasAttribute('disabled')).toBe(false);
    expect(saveIn(container).getAttribute('aria-disabled')).toBe('true');

    // Same component instance, same in-progress draft — only the snapshot moved.
    await rerender({ snapshot: snapshot([record()]) });

    expect(noticeIn(container)).toBeNull();
    expect(saveIn(container).hasAttribute('disabled')).toBe(false);
    expect(saveIn(container).getAttribute('aria-disabled')).toBe('false');
  });

  it('says nothing about a missing Pipeline while the catalog is still loading', async () => {
    // Absent is not empty. Nothing resolves yet, so save stays disabled, but
    // telling the operator to go create a Pipeline would be a false statement.
    const { container, getByTestId } = mountWith(undefined);
    await fireEvent.click(getByTestId('workflows-add'));
    expect(noticeIn(container)).toBeNull();
    expect(saveIn(container).hasAttribute('disabled')).toBe(false);
    expect(saveIn(container).getAttribute('aria-disabled')).toBe('true');
  });
});

// ── Feature 264 (FR-R5-F05): Unified Workflow Authoring ────────────────────

describe('Unified Workflow Authoring (FR-R5-F05)', () => {
  function unifiedSnapshot(): WorkflowSnapshot {
    const childDef = {
      workflowId: 'child-wf',
      name: 'Child Workflow',
      version: 1,
      nodes: [
        { nodeId: 'verify', kind: 'phase' as const, phaseId: 'speckit-verify' }
      ],
      connections: [],
      startNodeIds: ['verify'],
      inputs: [{ portId: 'plan_doc', label: 'Plan Doc', type: 'text' as const, required: true }],
      outputs: [{ portId: 'report_doc', label: 'Report Doc', type: 'markdown' as const }]
    };
    const parentDef = {
      workflowId: 'parent-wf',
      name: 'Parent Workflow',
      version: 1,
      nodes: [
        { nodeId: 'specify', kind: 'phase' as const, phaseId: 'speckit-specify' },
        { nodeId: 'review', kind: 'workflow' as const, workflowId: 'child-wf' }
      ],
      connections: [
        { from: { nodeId: 'specify' }, to: { nodeId: 'review' }, handoff: 'manual' as const }
      ],
      startNodeIds: ['specify'],
      inputs: [{ portId: 'feature_spec', label: 'Feature Spec', type: 'text' as const }],
      outputs: [{ portId: 'final_report', label: 'Final Report', type: 'markdown' as const }],
      bindings: [
        {
          kind: 'input' as const,
          nodeId: 'review',
          inputKey: 'plan_doc',
          source: { from: 'workflow-input' as const, portId: 'feature_spec' }
        },
        {
          kind: 'output' as const,
          nodeId: 'review',
          portId: 'report_doc',
          outputKey: 'final_report'
        }
      ],
      executionDefaults: { runner: 'claude' as const, model: 'model-a', effort: 'high' as const },
      recommendedNext: ['child-wf']
    };
    return {
      isPrimary: true,
      availableBackends: ['claude'],
      availableModels: { claude: ['model-a'], codex: [], agy: [] },
      phaseCatalog: {
        state: 'ready',
        records: [],
        effective: [
          { phaseId: 'speckit-specify', name: 'Specify', version: 1, instruction: 'Specify' },
          { phaseId: 'speckit-verify', name: 'Verify', version: 1, instruction: 'Verify' }
        ],
        revision: 'p-1',
        warnings: []
      },
      workflowCatalog: {
        state: 'ready',
        records: [
          record({
            workflowId: 'parent-wf',
            key: 'parent-wf::0',
            definition: parentDef
          }),
          record({
            workflowId: 'child-wf',
            key: 'child-wf::1',
            definition: childDef
          })
        ],
        effective: [parentDef, childDef],
        revision: 'w-1',
        warnings: []
      }
    } as unknown as WorkflowSnapshot;
  }

  it('authors Phase and child Workflow nodes, inline preview, drill-down breadcrumbs, and preserves dirty state', async () => {
    const { container, getByTestId } = render(WorkflowCatalogEditor, {
      props: { snapshot: unifiedSnapshot(), trusted: true }
    });

    await fireEvent.click(rowFor(container, 'parent-wf'));

    // Selected Workflow identity on editor root
    const editorRoot = getByTestId('workflow-catalog-editor');
    expect(editorRoot.getAttribute('data-selected-workflow-id')).toBe('parent-wf');
    expect(container.querySelector('[data-testid="workflows-launch-in-runs"]')).toBeNull();

    // Edit parent name so parent has dirty local state
    await fireEvent.input(getByTestId('workflow-field-name'), {
      target: { value: 'Parent Workflow Dirty' }
    });

    // Inline preview on child Workflow node (node index 1)
    await fireEvent.click(getByTestId('workflow-node-preview-toggle-1'));
    expect(getByTestId('workflow-node-preview-1').textContent).toContain('verify');

    // Drill down into child Workflow
    await fireEvent.click(getByTestId('workflow-node-open-child-1'));
    expect(getByTestId('workflow-breadcrumbs')).not.toBeNull();
    expect(getByTestId('workflow-breadcrumb-current').textContent).toContain('Child Workflow');
    expect(getByTestId('workflow-dependent-parents').textContent).toContain('Parent Workflow');

    // Navigate back to parent via breadcrumb, verify selected node restored, and verify dirty edit survived
    await fireEvent.click(getByTestId('workflow-breadcrumb-0'));
    expect(getByTestId('workflow-node-inspector-1')).toBeTruthy();
    await fireEvent.click(getByTestId('workflow-settings-btn'));
    expect((getByTestId('workflow-field-name') as HTMLInputElement).value).toBe(
      'Parent Workflow Dirty'
    );
  });

  it('supports adding ports, bindings, execution defaults, undo/redo/discard, and preserves dirty state on rejected save', async () => {
    const { saveDefinitionDraft } = await import('../../lib/catalog-lifecycle');
    vi.mocked(saveDefinitionDraft).mockResolvedValueOnce({
      status: 'rejected',
      reason: 'stale-catalog',
      result: { currentRevision: 'w-2' }
    });

    const { container, getByTestId } = render(WorkflowCatalogEditor, {
      props: { snapshot: unifiedSnapshot(), trusted: true }
    });
    await fireEvent.click(rowFor(container, 'parent-wf'));

    await fireEvent.click(getByTestId('workflow-inputs-add'));
    await fireEvent.click(getByTestId('workflow-outputs-add'));
    await fireEvent.change(getByTestId('workflow-default-effort'), {
      target: { value: 'max' }
    });

    // Undo and Redo
    await fireEvent.click(getByTestId('workflows-undo'));
    expect((getByTestId('workflow-default-effort') as HTMLSelectElement).value).toBe('high');
    await fireEvent.click(getByTestId('workflows-redo'));
    expect((getByTestId('workflow-default-effort') as HTMLSelectElement).value).toBe('max');

    // Rejected save preserves dirty draft state
    await fireEvent.click(getByTestId('workflows-save-all'));
    await tick();
    expect(container.querySelector('[data-testid="workflow-save-error-banner"]')).not.toBeNull();
    expect((getByTestId('workflow-default-effort') as HTMLSelectElement).value).toBe('max');

    // Discard local edits restores stored row
    await fireEvent.click(getByTestId('workflows-discard'));
    expect((getByTestId('workflow-default-effort') as HTMLSelectElement).value).toBe('high');
  });

  it('previews a child Workflow that calls the same grandchild twice without a duplicate row key', async () => {
    // `buildChildWorkflowPreview` expands each call node in place, so the grandchild's nodes show up
    // once per call at the same depth with the same `nodeId`. A key built from depth and node id
    // alone repeats, and Svelte throws `each_key_duplicate` out of the keyed block.
    const leafDef = {
      workflowId: 'leaf-wf',
      name: 'Leaf Workflow',
      version: 1,
      nodes: [{ nodeId: 'check', kind: 'phase' as const, phaseId: 'speckit-verify' }],
      connections: [],
      startNodeIds: ['check']
    };
    const midDef = {
      workflowId: 'mid-wf',
      name: 'Mid Workflow',
      version: 1,
      nodes: [
        { nodeId: 'first-leaf', kind: 'workflow' as const, workflowId: 'leaf-wf' },
        { nodeId: 'second-leaf', kind: 'workflow' as const, workflowId: 'leaf-wf' }
      ],
      connections: [{ from: { nodeId: 'first-leaf' }, to: { nodeId: 'second-leaf' } }],
      startNodeIds: ['first-leaf']
    };
    const rootDef = {
      workflowId: 'root-wf',
      name: 'Root Workflow',
      version: 1,
      nodes: [{ nodeId: 'call-mid', kind: 'workflow' as const, workflowId: 'mid-wf' }],
      connections: [],
      startNodeIds: ['call-mid']
    };
    const base = unifiedSnapshot();
    const reusing = {
      ...base,
      workflowCatalog: {
        ...base.workflowCatalog,
        records: [rootDef, midDef, leafDef].map((definition) =>
          record({
            workflowId: definition.workflowId,
            key: `${definition.workflowId}::0`,
            definition
          } as Partial<WorkflowCatalogSourceProjection>)
        ),
        effective: [rootDef, midDef, leafDef]
      }
    } as unknown as WorkflowSnapshot;
    const { container, getByTestId } = render(WorkflowCatalogEditor, {
      props: { snapshot: reusing, trusted: true }
    });

    await fireEvent.click(rowFor(container, 'root-wf'));
    await fireEvent.click(getByTestId('workflow-node-preview-toggle-0'));

    const steps = getByTestId('workflow-node-preview-0').querySelectorAll(
      '[data-testid^="workflow-node-preview-step-0-"]'
    );
    expect(steps).toHaveLength(4);
    const testIds = Array.from(steps, (step) => step.getAttribute('data-testid'));
    expect(new Set(testIds).size).toBe(4);
  });

  it('persists unsaved Workflow drafts across unmount/remount while preserving isLiveMode and bounding undo history (FR-R5-F10)', async () => {
    const { setHostTransport } = await import('../../lib/host-transport');
    let storedState: unknown = { isLiveMode: false };
    const restoreTransport = setHostTransport({
      postMessage() {},
      onMessage() {
        return () => {};
      },
      getState<T = unknown>() {
        return storedState as T | undefined;
      },
      setState(next: unknown) {
        storedState = next;
      }
    });

    try {
      const snap = unifiedSnapshot();
      const first = render(WorkflowCatalogEditor, {
        props: { snapshot: snap, trusted: true }
      });
      await fireEvent.click(rowFor(first.container, 'parent-wf'));

      const nameInput = first.getByTestId('workflow-field-name') as HTMLInputElement;
      for (let i = 1; i <= 55; i += 1) {
        await fireEvent.input(nameInput, { target: { value: `Workflow Edit ${i}` } });
      }
      await tick();

      const persistedBeforeUnmount = (storedState as {
        isLiveMode?: boolean;
        builderState?: {
          workflowSlice?: {
            historyByKey?: Record<string, { snapshots?: unknown[] }>;
          };
        };
      });
      expect(persistedBeforeUnmount.isLiveMode).toBe(false);
      expect(
        persistedBeforeUnmount.builderState?.workflowSlice?.historyByKey?.['parent-wf::0']
          ?.snapshots?.length
      ).toBeLessThanOrEqual(50);

      first.unmount();

      const second = render(WorkflowCatalogEditor, {
        props: { snapshot: snap, trusted: true }
      });
      await tick();

      const restoredName = second.getByTestId('workflow-field-name') as HTMLInputElement;
      expect(restoredName.value).toBe('Workflow Edit 55');
      expect((storedState as { isLiveMode?: boolean }).isLiveMode).toBe(false);

      // Discard clears persisted workflow edits and history for the discarded row
      await fireEvent.click(second.getByTestId('workflows-discard'));
      await tick();
      const afterDiscard = (storedState as {
        builderState?: {
          workflowSlice?: {
            editedByKey?: Record<string, unknown>;
            historyByKey?: Record<string, unknown>;
            drafts?: unknown[];
          };
        };
      }).builderState?.workflowSlice;
      expect(afterDiscard?.editedByKey).toEqual({});
      expect(afterDiscard?.historyByKey).toEqual({});
      expect(afterDiscard?.drafts).toEqual([]);
    } finally {
      restoreTransport();
    }
  }, 15_000);
});

describe('WorkflowCatalogEditor Save keyboard focus preservation (W02, FR-002)', () => {
  async function activateFocusedButton(
    button: HTMLButtonElement,
    key: 'Enter' | ' ' = 'Enter'
  ): Promise<void> {
    await fireEvent.keyDown(button, { key });
    await fireEvent.keyUp(button, { key });
    await fireEvent.click(button);
  }

  it('keeps focus on Save across keyboard activation, pending, revision ack, and subsequent edit', async () => {
    const { saveDefinitionDraft } = await import('../../lib/catalog-lifecycle');
    vi.mocked(saveDefinitionDraft).mockClear();

    const initialRecord = record();
    const { container, getByTestId, rerender } = render(WorkflowCatalogEditor, {
      props: { snapshot: snapshot([initialRecord]), trusted: true }
    });

    await fireEvent.click(rowFor(container, 'design-then-build'));
    await tick();

    const saveBtn = getByTestId('workflows-save-all') as HTMLButtonElement;
    expect(saveBtn.hasAttribute('disabled')).toBe(false);
    expect(saveBtn.getAttribute('aria-disabled')).toBe('true');
    expect(saveBtn.textContent.trim()).toBe('Save');

    // 1. Edit the Workflow to make it dirty.
    const nameInput = getByTestId('workflow-field-name') as HTMLInputElement;
    await fireEvent.input(nameInput, { target: { value: 'Design then Build v2' } });
    await tick();
    expect(saveBtn.hasAttribute('disabled')).toBe(false);
    expect(saveBtn.getAttribute('aria-disabled')).toBe('false');

    // 2. Focus Save, activate via keyboard + click, verify focus retained and pending state set.
    saveBtn.focus();
    expect(document.activeElement).toBe(saveBtn);
    await activateFocusedButton(saveBtn, 'Enter');
    await tick();

    expect(document.activeElement).toBe(saveBtn);
    expect(saveBtn.hasAttribute('disabled')).toBe(false);
    expect(saveBtn.getAttribute('aria-disabled')).toBe('true');
    expect(saveBtn.textContent.trim()).toBe('Saving…');
    expect(saveDefinitionDraft).toHaveBeenCalledTimes(1);

    // 3. Re-activate Save while pending — zero duplicate command and focus stays on Save.
    await activateFocusedButton(saveBtn, ' ');
    await fireEvent.click(saveBtn);
    await tick();
    expect(saveDefinitionDraft).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(saveBtn);

    // 4. Deliver updated snapshot with incremented workflowCatalog.revision acknowledging the save.
    const updatedRecord = record({
      definition: {
        ...initialRecord.definition,
        name: 'Design then Build v2'
      } as WorkflowCatalogSourceProjection['definition']
    });
    const baseNext = snapshot([updatedRecord]);
    const acknowledgedSnapshot = {
      ...baseNext,
      workflowCatalog: {
        ...baseNext.workflowCatalog,
        revision: 'w-2'
      }
    } as unknown as WorkflowSnapshot;

    await rerender({ snapshot: acknowledgedSnapshot, trusted: true });
    await tick();

    expect(document.activeElement).toBe(saveBtn);
    expect(saveBtn.hasAttribute('disabled')).toBe(false);
    expect(saveBtn.getAttribute('aria-disabled')).toBe('true');
    expect(saveBtn.textContent.trim()).toBe('Save');

    // 5. Re-activate Save while clean — zero duplicate command and focus stays on Save.
    await activateFocusedButton(saveBtn, 'Enter');
    await fireEvent.click(saveBtn);
    await tick();
    expect(saveDefinitionDraft).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(saveBtn);

    // 6. Edit the Workflow again — Save re-enables and posts a fresh second save cleanly.
    await fireEvent.input(getByTestId('workflow-field-name'), {
      target: { value: 'Design then Build v3' }
    });
    await tick();
    expect(saveBtn.hasAttribute('disabled')).toBe(false);
    expect(saveBtn.getAttribute('aria-disabled')).toBe('false');

    saveBtn.focus();
    await activateFocusedButton(saveBtn, 'Enter');
    await tick();
    expect(saveDefinitionDraft).toHaveBeenCalledTimes(2);
    expect(document.activeElement).toBe(saveBtn);
    expect(saveBtn.getAttribute('aria-disabled')).toBe('true');
    expect(saveBtn.textContent.trim()).toBe('Saving…');
  });

  it('keeps focus on Save when saving a newly duplicated unpersisted draft and host ack transitions draft::* to a persisted row (W02)', async () => {
    const { saveDefinitionDraft } = await import('../../lib/catalog-lifecycle');
    vi.mocked(saveDefinitionDraft).mockClear();

    const initialRecord = record();
    const { container, getByTestId, rerender } = render(WorkflowCatalogEditor, {
      props: { snapshot: snapshot([initialRecord]), trusted: true }
    });

    // Open an existing Workflow and Duplicate it to create an unpersisted `draft::*` row.
    await fireEvent.click(rowFor(container, 'design-then-build'));
    await tick();
    await fireEvent.click(getByTestId('workflows-duplicate'));
    await tick();

    const editor = getByTestId('workflow-catalog-editor');
    const duplicatedId = editor.getAttribute('data-selected-workflow-id');
    expect(duplicatedId).toBeTruthy();
    expect(duplicatedId).not.toBe('design-then-build');

    const saveBtn = getByTestId('workflows-save-all') as HTMLButtonElement;
    expect(saveBtn.getAttribute('aria-disabled')).toBe('false');
    saveBtn.focus();
    expect(document.activeElement).toBe(saveBtn);

    await activateFocusedButton(saveBtn, 'Enter');
    await tick();
    expect(saveDefinitionDraft).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(saveBtn);
    expect(saveBtn.textContent.trim()).toBe('Saving…');

    // Host acknowledges with incremented revision and the newly persisted Workflow record.
    const persistedCopy = record({
      workflowId: duplicatedId!,
      definition: {
        ...initialRecord.definition,
        workflowId: duplicatedId!,
        name: 'Design then Build (copy)'
      } as WorkflowCatalogSourceProjection['definition']
    });
    const baseNext = snapshot([initialRecord, persistedCopy]);
    const acknowledgedSnapshot = {
      ...baseNext,
      workflowCatalog: {
        ...baseNext.workflowCatalog,
        revision: 'w-draft-ack-2'
      }
    } as unknown as WorkflowSnapshot;

    await rerender({ snapshot: acknowledgedSnapshot, trusted: true });
    await tick();

    // Editor and Save button must stay mounted with keyboard focus still on the exact Save button.
    expect(document.activeElement).toBe(saveBtn);
    expect(getByTestId('workflow-catalog-editor').getAttribute('data-selected-workflow-id')).toBe(
      duplicatedId
    );
    expect(saveBtn.getAttribute('aria-disabled')).toBe('true');
    expect(saveBtn.textContent.trim()).toBe('Save');
  });
});

describe('WorkflowCatalogEditor — H04 / M092 / H12 clone-safe save contracts', () => {
  it('H04 + M092: saves Repeat control with exists operator as a structuredClone-safe host-valid payload', async () => {
    const { saveDefinitionDraft } = await import('../../lib/catalog-lifecycle');
    const { validateTypedCondition } = await import('../../../../src/contracts/decision-results');
    vi.mocked(saveDefinitionDraft).mockClear();

    const childDef = {
      workflowId: 'child-repeat-wf',
      name: 'Child Repeat',
      version: 1,
      nodes: [{ nodeId: 'n1', kind: 'phase' as const, phaseId: 'speckit-verify' }],
      connections: [],
      startNodeIds: ['n1']
    };
    const parentDef = {
      workflowId: 'parent-repeat-wf',
      name: 'Parent Repeat',
      version: 1,
      nodes: [
        {
          nodeId: 'loop',
          kind: 'workflow' as const,
          workflowId: 'child-repeat-wf',
          control: {
            version: 1 as const,
            kind: 'repeat' as const,
            maxIterations: 3,
            until: {
              version: 1 as const,
              kind: 'typed' as const,
              test: {
                left: { source: 'result-field' as const, fieldId: 'approved' },
                operator: 'equals' as const,
                right: true
              }
            },
            carry: [],
            onExhausted: 'fail' as const
          }
        }
      ],
      connections: [],
      startNodeIds: ['loop']
    };
    const snap = snapshot([
      record({ workflowId: 'parent-repeat-wf', key: 'parent-repeat-wf::0', definition: parentDef }),
      record({ workflowId: 'child-repeat-wf', key: 'child-repeat-wf::1', definition: childDef })
    ]);

    const { container, getByTestId } = render(WorkflowCatalogEditor, {
      props: { snapshot: snap, trusted: true }
    });
    await fireEvent.click(rowFor(container, 'parent-repeat-wf'));
    await tick();
    await fireEvent.click(getByTestId('workflow-node-0'));
    await tick();

    // Switch Repeat stop condition operator to `exists` (no right operand).
    await fireEvent.change(getByTestId('repeat-until-operator'), {
      target: { value: 'exists' }
    });
    await tick();

    await fireEvent.click(getByTestId('workflows-save-all'));
    await tick();

    expect(saveDefinitionDraft).toHaveBeenCalledTimes(1);
    const req = vi.mocked(saveDefinitionDraft).mock.calls[0][0];
    expect(() => structuredClone(req)).not.toThrow();
    const saved = req.body as typeof parentDef;
    const savedUntil = saved.nodes[0].control.until;
    expect('right' in (savedUntil.test as Record<string, unknown>)).toBe(false);
    expect(
      validateTypedCondition(savedUntil, 'until', { scope: 'repeat-until' }).ok
    ).toBe(true);
  });

  it('H12: saves Workflow with typed connection condition and contextPolicy after rename as a structuredClone-safe payload', async () => {
    const { saveDefinitionDraft } = await import('../../lib/catalog-lifecycle');
    vi.mocked(saveDefinitionDraft).mockClear();

    const defWithTypedConn = {
      workflowId: 'typed-conn-wf',
      name: 'Typed Conn Workflow',
      version: 1,
      nodes: [
        { nodeId: 'a', kind: 'phase' as const, phaseId: 'speckit-specify' },
        { nodeId: 'b', kind: 'phase' as const, phaseId: 'speckit-verify' }
      ],
      connections: [
        {
          from: { nodeId: 'a' },
          to: { nodeId: 'b' },
          condition: {
            version: 1 as const,
            kind: 'typed' as const,
            test: {
              left: { source: 'result-field' as const, fieldId: 'ok' },
              operator: 'in' as const,
              right: ['yes', 'sure']
            }
          },
          contextPolicy: {
            version: 1 as const,
            approval: 'automatic' as const,
            session: 'fresh' as const,
            selectors: [
              { selectorId: 'sel-1', sourceNodePath: 'a', required: true, priority: 1 }
            ]
          }
        }
      ],
      startNodeIds: ['a']
    };
    const baseSnap = snapshot([
      record({
        workflowId: 'typed-conn-wf',
        key: 'typed-conn-wf::0',
        definition: defWithTypedConn
      })
    ]);
    const snap = {
      ...baseSnap,
      phaseCatalog: {
        state: 'ready',
        records: [],
        effective: [
          { phaseId: 'speckit-specify', name: 'Specify', version: 1, instruction: 'Specify' },
          { phaseId: 'speckit-verify', name: 'Verify', version: 1, instruction: 'Verify' }
        ],
        revision: 'p-1',
        warnings: []
      }
    } as unknown as WorkflowSnapshot;

    const { container, getByTestId } = render(WorkflowCatalogEditor, {
      props: { snapshot: snap, trusted: true }
    });
    await fireEvent.click(rowFor(container, 'typed-conn-wf'));
    await tick();

    await fireEvent.input(getByTestId('workflow-field-name'), {
      target: { value: 'Typed Conn Workflow v2' }
    });
    await tick();
    await fireEvent.click(getByTestId('workflows-save-all'));
    await tick();

    expect(saveDefinitionDraft).toHaveBeenCalledTimes(1);
    const req = vi.mocked(saveDefinitionDraft).mock.calls[0][0];
    expect(() => structuredClone(req)).not.toThrow();
    const saved = req.body as typeof defWithTypedConn;
    expect(saved.name).toBe('Typed Conn Workflow v2');
    expect(saved.connections[0].condition).toEqual(defWithTypedConn.connections[0].condition);
    expect(saved.connections[0].contextPolicy).toEqual(defWithTypedConn.connections[0].contextPolicy);
  });
});

describe('WorkflowCatalogEditor — H06 version history isolation across Workflow switches', () => {
  const lifecycleFor = (v2Note: string) => ({
    state: 'active' as const,
    createdAt: Date.parse('2026-03-01T09:00:00.000Z'),
    updatedAt: Date.parse('2026-03-02T09:00:00.000Z'),
    activeVersionId: 'v2',
    expectedDraftVersion: 'no-draft' as const,
    versions: [
      {
        versionId: 'v2',
        createdAt: Date.parse('2026-03-02T09:00:00.000Z'),
        publishedAt: Date.parse('2026-03-02T09:00:00.000Z'),
        isActive: true,
        note: v2Note
      },
      {
        versionId: 'v1',
        createdAt: Date.parse('2026-03-01T09:00:00.000Z'),
        publishedAt: Date.parse('2026-03-01T09:00:00.000Z'),
        isActive: false,
        note: 'initial'
      }
    ]
  });

  function twoWorkflowsSnapshot(): WorkflowSnapshot {
    const first = record({
      workflowId: 'wf-alpha',
      key: 'wf-alpha::0',
      definition: { ...record().definition!, workflowId: 'wf-alpha', name: 'Alpha Workflow' },
      lifecycle: lifecycleFor('Alpha v2')
    });
    const second = record({
      workflowId: 'wf-beta',
      key: 'wf-beta::1',
      definition: { ...record().definition!, workflowId: 'wf-beta', name: 'Beta Workflow' },
      lifecycle: lifecycleFor('Beta v2')
    });
    return snapshot([first, second]);
  }

  it('closes history and drops read body when switching from one Workflow to another', async () => {
    readVersionSpy.mockReset();
    readVersionSpy.mockResolvedValueOnce({
      outcome: 'success',
      body: { workflowId: 'wf-alpha', marker: 'ALPHA_SECRET_BODY' }
    });

    const { container, getByTestId } = render(WorkflowCatalogEditor, {
      props: { snapshot: twoWorkflowsSnapshot(), trusted: true }
    });

    await fireEvent.click(rowFor(container, 'wf-alpha'));
    await tick();
    await fireEvent.click(getByTestId('definition-history-toggle-wf-alpha'));
    await tick();
    await fireEvent.click(getByTestId('definition-history-open-wf-alpha-v2'));
    await waitFor(() => expect(container.textContent).toContain('ALPHA_SECRET_BODY'));

    // Switch to Beta Workflow via the top-bar picker.
    await openPicker(container);
    await tick();
    await fireEvent.click(rowFor(container, 'wf-beta'));
    await tick();

    expect(container.querySelector('[data-testid="definition-history-wf-beta"]')).toBeNull();
    expect(container.textContent).not.toContain('ALPHA_SECRET_BODY');

    // Opening Beta's history shows no lingering body from Alpha.
    await fireEvent.click(getByTestId('definition-history-toggle-wf-beta'));
    await tick();
    expect(container.textContent).not.toContain('ALPHA_SECRET_BODY');
    expect(getByTestId('definition-history-note-wf-beta-v2').textContent.trim()).toBe('Beta v2');
  });

  it('discards an in-flight version read from the previous Workflow after switching', async () => {
    readVersionSpy.mockReset();
    let resolveAlpha!: (res: { outcome: 'success'; body: Record<string, unknown> }) => void;
    readVersionSpy.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveAlpha = resolve;
        })
    );

    const { container, getByTestId } = render(WorkflowCatalogEditor, {
      props: { snapshot: twoWorkflowsSnapshot(), trusted: true }
    });

    await fireEvent.click(rowFor(container, 'wf-alpha'));
    await tick();
    await fireEvent.click(getByTestId('definition-history-toggle-wf-alpha'));
    await tick();
    await fireEvent.click(getByTestId('definition-history-open-wf-alpha-v2'));
    await tick();

    // Switch to Beta before Alpha's read resolves.
    await openPicker(container);
    await tick();
    await fireEvent.click(rowFor(container, 'wf-beta'));
    await tick();
    await fireEvent.click(getByTestId('definition-history-toggle-wf-beta'));
    await tick();

    resolveAlpha({ outcome: 'success', body: { workflowId: 'wf-alpha', marker: 'STALE_ALPHA_READ' } });
    await tick();
    await Promise.resolve();
    await tick();

    expect(container.textContent).not.toContain('STALE_ALPHA_READ');
  });
});

describe('WorkflowCatalogEditor — M003 dirty cleanup & L165 save-acceptance gating', () => {
  it('M003: clears unsaved status when undone back to stored row or when host replies appended: false', async () => {
    const { saveDefinitionDraft } = await import('../../lib/catalog-lifecycle');
    vi.mocked(saveDefinitionDraft).mockClear();

    const { container, getByTestId } = render(WorkflowCatalogEditor, {
      props: { snapshot: snapshot([record()]), trusted: true }
    });
    await fireEvent.click(rowFor(container, 'design-then-build'));
    await tick();

    const nameInput = getByTestId('workflow-field-name') as HTMLInputElement;
    const saveBtn = getByTestId('workflows-save-all') as HTMLButtonElement;
    await fireEvent.input(nameInput, { target: { value: 'Temporary Change' } });
    await tick();
    expect(saveBtn.getAttribute('aria-disabled')).toBe('false');

    // Undo back to stored row clears dirty state.
    await fireEvent.click(getByTestId('workflows-undo'));
    await tick();
    expect(saveBtn.getAttribute('aria-disabled')).toBe('true');

    // Edit again and save with host replying { status: 'accepted', result: { appended: false } }.
    vi.mocked(saveDefinitionDraft).mockResolvedValueOnce({
      status: 'accepted',
      result: { appended: false }
    });
    await fireEvent.input(nameInput, { target: { value: 'No-op Change' } });
    await tick();
    await fireEvent.click(saveBtn);
    await tick();
    expect(saveBtn.getAttribute('aria-disabled')).toBe('true');
  });

  it('L165: preserves unsaved edit when catalog revision moves before save is rejected, and reconciles when accepted', async () => {
    const { saveDefinitionDraft } = await import('../../lib/catalog-lifecycle');
    vi.mocked(saveDefinitionDraft).mockClear();

    let settleFirst!: (res: LifecycleResult) => void;
    vi.mocked(saveDefinitionDraft).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          settleFirst = resolve;
        })
    );

    const initialRec = record();
    const { container, getByTestId, rerender } = render(WorkflowCatalogEditor, {
      props: { snapshot: snapshot([initialRec]), trusted: true }
    });
    await fireEvent.click(rowFor(container, 'design-then-build'));
    await tick();

    const nameInput = getByTestId('workflow-field-name') as HTMLInputElement;
    await fireEvent.input(nameInput, { target: { value: 'Unsaved Important Edit' } });
    await tick();
    await fireEvent.click(getByTestId('workflows-save-all'));
    await tick();

    // Concurrent revision update arrives BEFORE save settles.
    const concurrentBase = snapshot([initialRec]);
    await rerender({
      snapshot: {
        ...concurrentBase,
        workflowCatalog: { ...concurrentBase.workflowCatalog!, revision: 'w-concurrent-2' }
      } as unknown as WorkflowSnapshot,
      trusted: true
    });
    await tick();

    // Edit must NOT be discarded yet!
    expect((getByTestId('workflow-field-name') as HTMLInputElement).value).toBe('Unsaved Important Edit');

    // Now the save is rejected: edit MUST survive and error banner appears.
    settleFirst({ status: 'rejected', reason: 'stale-draft' });
    await tick();
    await tick();
    expect((getByTestId('workflow-field-name') as HTMLInputElement).value).toBe('Unsaved Important Edit');
    expect(container.querySelector('[data-testid="workflow-save-error-banner"]')).not.toBeNull();

    // Now retry and have revision arrive BEFORE accept resolves — once accepted, reconcile clears dirty.
    let settleSecond!: (res: LifecycleResult) => void;
    vi.mocked(saveDefinitionDraft).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          settleSecond = resolve;
        })
    );
    await fireEvent.click(getByTestId('workflows-save-all'));
    await tick();
    const updatedRec = record({
      definition: { ...initialRec.definition!, name: 'Unsaved Important Edit' }
    });
    const acceptedBase = snapshot([updatedRec]);
    await rerender({
      snapshot: {
        ...acceptedBase,
        workflowCatalog: { ...acceptedBase.workflowCatalog!, revision: 'w-accepted-3' }
      } as unknown as WorkflowSnapshot,
      trusted: true
    });
    await tick();
    settleSecond({ status: 'accepted' });
    await tick();
    await tick();
    expect(getByTestId('workflows-save-all').getAttribute('aria-disabled')).toBe('true');
  });
});
