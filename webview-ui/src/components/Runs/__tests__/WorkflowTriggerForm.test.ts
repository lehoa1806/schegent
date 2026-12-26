// Feature 102 (T026, US3 — FR-012, FR-016, FR-017, FR-041, FR-043) — starting a
// Workflow from Runs.
//
// A launch names ONE start node, and `LaunchWorkflowPayload.request` is that
// node's Pipeline contract. Everything this file pins follows from those two
// facts:
//
//   * **The form asks for the start node's unsatisfied ports and no others**
//     (FR-016). Downstream nodes are asked as the run reaches them, along the
//     continuation path that already exists; collecting their answers here would
//     mean holding them between nodes, which FR-018 forbids.
//   * **The start node is chosen before the ports are asked for** when there is
//     more than one to choose from (FR-043), and the choices are named so they
//     can be told apart — including the node whose `label` is absent, which is
//     the case a naming scheme built on labels alone gets wrong.
//   * **The Pipeline id on the wire is the one the graph gives the node.** The
//     projection carries no node-to-Pipeline map, so the form joins the two; get
//     it wrong and the host refuses `pipeline-mismatch`, which is a refusal no
//     operator can act on.
//   * **The port set follows the projection, never a copy** (FR-017). A
//     connection landing on a port removes it from the derived set, and a form
//     open across that change must stop asking for it.
//
// The refusal assertions are the same shape as the Pipeline side's (FR-012): the
// host's words, one refusal at a time, no stack trace. The `rejected-validation`
// arm is asserted through its field errors rather than its name, because what an
// operator can act on is the message against the field.

import { cleanup, fireEvent, render } from '@testing-library/svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Launchable } from '../../../lib/snapshot-types';
import {
  DRAFT_DEFINITION,
  RESEARCH,
  RESEARCH_GRAPH,
  REVIEW_DEFINITION,
  graphWithStarts
} from './launch-fixture';

const launchWorkflow = vi.fn();
vi.mock('../../../lib/workflow-run-ipc', () => ({
  launchWorkflow: (...args: readonly unknown[]) => launchWorkflow(...args),
  continueWorkflow: vi.fn()
}));
vi.mock('../../../lib/use-confirm', () => ({
  useConfirm: vi.fn(async () => true)
}));

// Late import so the form binds to the stub above.
import WorkflowTriggerForm from '../WorkflowTriggerForm.svelte';

afterEach(() => {
  cleanup();
  launchWorkflow.mockReset();
});

const PIPELINES = [DRAFT_DEFINITION, REVIEW_DEFINITION];

/**
 * `node-a` and `node-c` sit on different Pipelines and their unsatisfied ports
 * are named differently, so "only the chosen node's ports" is an assertion about
 * the node and not about which port happens to be listed first.
 */
const DERIVED_INPUTS: Launchable['inputs'] = [
  { portId: 'seed', label: 'Seed', type: 'text', nodeId: 'node-a' },
  { portId: 'brief', label: 'Brief', type: 'local-file', nodeId: 'node-a' },
  { portId: 'draft', label: 'Draft', type: 'text', nodeId: 'node-c' }
];

function workflow(startNodeIds: readonly string[], inputs = DERIVED_INPUTS): Launchable {
  return { ...RESEARCH, inputs, startNodeIds };
}

function mount(entry: Launchable, graph = graphWithStarts(...(entry.startNodeIds ?? []))) {
  return render(WorkflowTriggerForm, {
    props: { entry, graph, pipelines: PIPELINES, onClose: () => {} }
  });
}

/** One start node, already chosen for the operator because there is no choice. */
function mountOneStart() {
  return mount(workflow(['node-a']));
}

async function chooseStart(view: ReturnType<typeof mount>, nodeId: string) {
  await fireEvent.click(view.getByTestId(`workflow-trigger-start-${nodeId}`));
}

async function submit(view: ReturnType<typeof mount>) {
  await fireEvent.click(view.getByTestId('workflow-trigger-submit'));
}

// ---------------------------------------------------------------------------
// FR-016 — the start node's unsatisfied ports, and only those
// ---------------------------------------------------------------------------

describe('the ports a Workflow trigger asks for (FR-016)', () => {
  it('asks for the start node ports no connection supplies', () => {
    const { getByTestId } = mountOneStart();

    expect(getByTestId('run-input-seed')).toBeTruthy();
    expect(getByTestId('run-input-brief')).toBeTruthy();
  });

  it('asks for nothing belonging to another node', () => {
    // `draft` is a real unsatisfied port of this graph — it is simply not this
    // node's. It is asked for when the run reaches `node-c`, not now.
    const { queryByTestId } = mountOneStart();

    expect(queryByTestId('run-input-draft')).toBeNull();
  });

  it('omits empty contract and output sections when the start node has no unsatisfied ports or outputs (F36-T03, AC-04)', () => {
    const { getByTestId, queryByTestId } = render(WorkflowTriggerForm, {
      props: {
        entry: workflow(['node-b'], []),
        graph: { ...graphWithStarts('node-b'), outputs: [] },
        pipelines: [],
        onClose: () => {}
      }
    });

    expect(getByTestId('run-supplemental-instruction')).toBeTruthy();
    expect(queryByTestId('workflow-trigger-no-inputs')).toBeNull();
    expect(queryByTestId('run-launcher-contract')).toBeNull();
    expect(queryByTestId('run-launcher-outputs')).toBeNull();
    expect(queryByTestId('run-input-seed')).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// FR-043 — which start node, asked only when there is a choice
// ---------------------------------------------------------------------------

describe('choosing a start node (FR-043)', () => {
  it('asks nothing when the Workflow declares exactly one', () => {
    const { queryByTestId, getByTestId } = mountOneStart();

    expect(queryByTestId('workflow-trigger-start-question')).toBeNull();
    expect(getByTestId('run-input-seed')).toBeTruthy();
  });

  it('asks which node before asking for any port when it declares more than one', () => {
    const { getByTestId, queryByTestId } = mount(workflow(['node-a', 'node-c']));

    expect(getByTestId('workflow-trigger-start-question')).toBeTruthy();
    expect(queryByTestId('run-input-seed')).toBeNull();
    expect(queryByTestId('run-input-draft')).toBeNull();
    expect(queryByTestId('workflow-trigger-submit')).toBeNull();
  });

  it('names the choices so they can be told apart, label or no label', () => {
    // `node-c` carries no label. A choice list built on labels alone would offer
    // a blank one, so the node id is what every choice is guaranteed to carry.
    const { getByTestId } = mount(workflow(['node-a', 'node-c']));

    const first = getByTestId('workflow-trigger-start-node-a').textContent ?? '';
    const second = getByTestId('workflow-trigger-start-node-c').textContent ?? '';

    expect(first).toContain('Draft the report');
    expect(first).toContain('node-a');
    expect(second).toContain('node-c');
    expect(first.trim()).not.toBe(second.trim());
  });

  it('asks for the chosen node ports once a choice is made', async () => {
    const view = mount(workflow(['node-a', 'node-c']));

    await chooseStart(view, 'node-c');

    expect(view.getByTestId('run-input-draft')).toBeTruthy();
    expect(view.queryByTestId('run-input-seed')).toBeNull();
    expect(view.queryByTestId('run-input-brief')).toBeNull();
  });

  it('sends the node the operator chose, with that node Pipeline', async () => {
    launchWorkflow.mockResolvedValue({
      outcome: 'started',
      connectedRunId: 'connected-1',
      revision: 1,
      queueItemId: 'queue-1'
    });
    const view = mount(workflow(['node-a', 'node-c']));

    await chooseStart(view, 'node-c');
    await submit(view);

    expect(launchWorkflow).toHaveBeenCalledTimes(1);
    expect(launchWorkflow.mock.calls[0][0]).toMatchObject({
      workflowId: 'analysis-pipeline',
      startNodeId: 'node-c',
      request: { pipelineId: 'review-phase' }
    });
  });
});

// ---------------------------------------------------------------------------
// FR-017 — the port set is the current graph, not a remembered one
// ---------------------------------------------------------------------------

describe('the port set follows the graph (FR-017)', () => {
  it('drops a port a connection now supplies, under a live form', async () => {
    const entry = workflow(['node-a']);
    const { getByTestId, queryByTestId, rerender } = mount(entry);
    expect(getByTestId('run-input-brief')).toBeTruthy();

    // A connection landed on `brief`, so the projection no longer derives it.
    await rerender({
      entry: workflow(['node-a'], [DERIVED_INPUTS[0]!, DERIVED_INPUTS[2]!]),
      graph: graphWithStarts('node-a'),
      pipelines: PIPELINES,
      onClose: () => {}
    });

    expect(queryByTestId('run-input-brief')).toBeNull();
    expect(getByTestId('run-input-seed')).toBeTruthy();
  });

  it('lets go of a chosen start node the graph no longer starts from', async () => {
    const view = mount(workflow(['node-a', 'node-c']));
    await chooseStart(view, 'node-c');
    expect(view.getByTestId('run-input-draft')).toBeTruthy();

    await view.rerender({
      entry: workflow(['node-a', 'node-b']),
      graph: graphWithStarts('node-a', 'node-b'),
      pipelines: PIPELINES,
      onClose: () => {}
    });

    expect(view.queryByTestId('run-input-draft')).toBeNull();
    expect(view.getByTestId('workflow-trigger-start-question')).toBeTruthy();
  });

  it('states what it cannot do when the graph has not resolved here', () => {
    const { getByTestId, queryByTestId } = render(WorkflowTriggerForm, {
      props: {
        entry: workflow(['node-a']),
        graph: undefined,
        pipelines: PIPELINES,
        onClose: () => {}
      }
    });

    expect(getByTestId('workflow-trigger-unresolved')).toBeTruthy();
    expect(queryByTestId('workflow-trigger-submit')).toBeNull();
  });

  it('sends the operator back to the queue page button by the name it carries', () => {
    const { getByTestId } = render(WorkflowTriggerForm, {
      props: {
        entry: workflow(['node-a']),
        graph: undefined,
        pipelines: PIPELINES,
        onClose: () => {}
      }
    });

    // The queue page's header button reads "Add work" (QueueDetailTier); "Add task" is the
    // submit button inside this form, which a reader cannot "reopen".
    expect(getByTestId('workflow-trigger-unresolved').textContent).toContain('Reopen Add work once');
  });
});

// ---------------------------------------------------------------------------
// FR-041 — path inputs go through the path that already exists
// ---------------------------------------------------------------------------

describe('file and folder ports (FR-041)', () => {
  it('renders a path port through the same contract section as every other port', () => {
    // Reuse is the requirement: a second control for path ports would be a
    // second place the rule below could break.
    const { getByTestId } = mountOneStart();

    expect(getByTestId('run-launcher-contract')).toBeTruthy();
    expect(getByTestId('run-input-brief').tagName.toLowerCase()).toBe('input');
    expect((getByTestId('run-input-brief') as HTMLInputElement).value).toBe('');
  });

  it('names no location of its own when the operator named none', async () => {
    launchWorkflow.mockResolvedValue({
      outcome: 'started',
      connectedRunId: 'connected-2',
      revision: 1,
      queueItemId: 'queue-2'
    });
    const view = mountOneStart();

    await submit(view);

    const payload = launchWorkflow.mock.calls[0][0] as {
      request: { inputs: readonly { portId: string }[] };
    };
    expect(payload.request.inputs.map((input) => input.portId)).not.toContain('brief');
  });

  it('sends what the operator typed, exactly as typed', async () => {
    launchWorkflow.mockResolvedValue({
      outcome: 'started',
      connectedRunId: 'connected-3',
      revision: 1,
      queueItemId: 'queue-3'
    });
    const view = mountOneStart();

    await fireEvent.input(view.getByTestId('run-input-brief'), {
      target: { value: 'notes/brief.md' }
    });
    await submit(view);

    const payload = launchWorkflow.mock.calls[0][0] as {
      request: { inputs: readonly { portId: string; value: string }[] };
    };
    expect(payload.request.inputs).toContainEqual({
      portId: 'brief',
      type: 'local-file',
      value: 'notes/brief.md'
    });
  });
});

// ---------------------------------------------------------------------------
// FR-012 — the refusal an operator reads is the host's
// ---------------------------------------------------------------------------

describe('what the host says back (FR-012)', () => {
  it('states the reason and what to do about it', async () => {
    launchWorkflow.mockResolvedValue({
      outcome: 'rejected-definition',
      reason: 'no-workspace-root'
    });
    const view = mountOneStart();

    await submit(view);

    const status = view.getByTestId('workflow-trigger-status').textContent ?? '';
    expect(status.toLowerCase()).toContain('folder');
    expect(status.toLowerCase()).toContain('open');
  });

  it('renders a field refusal against the field it names', async () => {
    launchWorkflow.mockResolvedValue({
      outcome: 'rejected-validation',
      errors: [{ field: 'inputs.seed', code: 'missing-required-input', message: 'Seed is required.' }]
    });
    const view = mountOneStart();

    await submit(view);

    expect(view.getByTestId('run-launcher-error-inputs.seed').textContent).toContain(
      'Seed is required.'
    );
  });

  it('replaces the previous refusal rather than stacking a second beside it', async () => {
    launchWorkflow.mockResolvedValueOnce({
      outcome: 'rejected-definition',
      reason: 'node-not-startable'
    });
    launchWorkflow.mockResolvedValueOnce({
      outcome: 'rejected-queue',
      reason: 'queue-refused',
      // FR-R4-F05 (O1; TA9) — the guard's detail is a code (the host sends one, not a
      // sentence), and it is named inside the shared boundary sentence.
      detail: 'queue-paused'
    });
    const view = mountOneStart();

    await submit(view);
    await submit(view);

    const status = view.getByTestId('workflow-trigger-status').textContent ?? '';
    expect(status).toContain('queue-paused');
    expect(status.toLowerCase()).not.toContain('start node');
  });

  it('shows no stack trace or bare error identifier', async () => {
    launchWorkflow.mockResolvedValue({
      outcome: 'rejected-queue',
      reason: 'queue-refused',
      detail: 'no-host-response'
    });
    const view = mountOneStart();

    await submit(view);
    const text = view.container.textContent ?? '';

    expect(text).not.toContain('Error:');
    expect(text).not.toMatch(/\bat\s+\w+\s+\(/);
    expect(text).not.toMatch(/\.[jt]s:\d+/);
  });
});

// ---------------------------------------------------------------------------
// The one call site
// ---------------------------------------------------------------------------

describe('submission routes through the shared helper', () => {
  it('names the Workflow, the start node, and that node Pipeline', async () => {
    launchWorkflow.mockResolvedValue({
      outcome: 'started',
      connectedRunId: 'connected-4',
      revision: 1,
      queueItemId: 'queue-4'
    });
    const view = mountOneStart();

    await fireEvent.input(view.getByTestId('run-input-seed'), {
      target: { value: 'the corpus' }
    });
    await submit(view);

    expect(launchWorkflow.mock.calls[0][0]).toMatchObject({
      workflowId: RESEARCH_GRAPH.workflowId,
      startNodeId: 'node-a',
      request: {
        pipelineId: 'draft-phase',
        inputs: [{ portId: 'seed', type: 'text', value: 'the corpus' }]
      }
    });
  });

  it('withholds the control only while a launch is in flight', async () => {
    // The one reason a submission may bar its own control: a second press would
    // open a second connected run. It is a fact about the request, never a
    // verdict on the values (FR-011).
    let answer: (result: unknown) => void = () => {};
    launchWorkflow.mockReturnValue(
      new Promise((resolve) => {
        answer = resolve;
      })
    );
    const view = mountOneStart();
    const control = view.getByTestId('workflow-trigger-submit') as HTMLButtonElement;

    expect(control.disabled).toBe(false);
    await submit(view);
    expect(control.disabled).toBe(true);

    answer({ outcome: 'started', connectedRunId: 'c', revision: 1, queueItemId: 'q' });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(control.disabled).toBe(false);
  });
});

// FR-R4-F05 (T17, T119; contract I, I5 to I8; contract O, O3, O4) — a launch whose wait ran out.
// The 30 s outer timer and its message are gone: the wait is the ledger's 5 s (resolved by the
// IPC module as `not-yet-known`), the text says the outcome is not yet known, the host's late
// answer replaces it once, and unmount aborts the wait.
describe('a launch whose wait ran out (T119; FR-024, FR-026)', () => {
  const NOT_YET_KNOWN = 'The host has not answered yet, so the outcome is not yet known.';

  function lastOptions(): {
    signal?: AbortSignal;
    onLateOutcome?: (result: unknown) => void;
  } {
    const call = launchWorkflow.mock.calls.at(-1);
    return (call?.[1] ?? {}) as { signal?: AbortSignal; onLateOutcome?: (result: unknown) => void };
  }

  it('says the outcome is not yet known, and re-enables the form', async () => {
    launchWorkflow.mockResolvedValueOnce({ outcome: 'not-yet-known' });
    const view = mountOneStart();

    await submit(view);
    await fireEvent.input(view.getByTestId('run-input-seed'), { target: { value: 'x' } });

    const status = view.getByTestId('workflow-trigger-status').textContent;
    expect(status).toContain(NOT_YET_KNOWN);
    expect(status).not.toContain('queue refused');
    expect((view.getByTestId('workflow-trigger-submit') as HTMLButtonElement).disabled).toBe(false);
  });

  it('starts no 30 s timer of its own', async () => {
    vi.useFakeTimers();
    try {
      launchWorkflow.mockImplementation(() => new Promise(() => {}));
      const view = mountOneStart();

      await submit(view);
      const before = vi.getTimerCount();
      await vi.advanceTimersByTimeAsync(30_000);

      expect(before).toBe(0);
      expect((view.getByTestId('workflow-trigger-submit') as HTMLButtonElement).disabled).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('replaces the not-yet-known text with the late outcome', async () => {
    launchWorkflow.mockResolvedValueOnce({ outcome: 'not-yet-known' });
    const view = mountOneStart();
    await submit(view);
    expect(view.getByTestId('workflow-trigger-status').textContent).toContain(NOT_YET_KNOWN);

    lastOptions().onLateOutcome!({ outcome: 'started', connectedRunId: 'cr-late', queueItemId: 'qi-1' });
    await fireEvent.input(view.getByTestId('run-input-seed'), { target: { value: 'y' } });

    const status = view.getByTestId('workflow-trigger-status').textContent;
    expect(status).toContain('Started connected run cr-late.');
    expect(status).not.toContain(NOT_YET_KNOWN);
  });

  it('aborts its wait when the form unmounts', async () => {
    launchWorkflow.mockImplementation(() => new Promise(() => {}));
    const view = mountOneStart();
    await submit(view);
    expect(lastOptions().signal!.aborted).toBe(false);

    view.unmount();

    expect(lastOptions().signal!.aborted).toBe(true);
  });
});

describe('composable Workflow start node (FR-R5-F06)', () => {
  it('launches a composable Workflow whose start node names a Phase and uses graph outputs', async () => {
    launchWorkflow.mockResolvedValue({
      outcome: 'started',
      connectedRunId: 'connected-composable-1',
      revision: 1,
      queueItemId: 'queue-composable-1'
    });
    const composableGraph = {
      ...RESEARCH_GRAPH,
      workflowId: RESEARCH_GRAPH.workflowId,
      name: 'Composable Research',
      version: 1,
      inputs: [{ portId: 'seed', label: 'Seed', type: 'text' as const, required: true }],
      outputs: [{ portId: 'digest', label: 'Digest', type: 'markdown' as const }],
      nodes: [{ nodeId: 'phase-entry', phaseId: 'alpha-phase', label: 'Alpha Step' }],
      connections: [],
      startNodeIds: ['phase-entry']
    };
    const view = render(WorkflowTriggerForm, {
      props: {
        entry: workflow(['phase-entry'], [{ portId: 'seed', label: 'Seed', type: 'text', nodeId: 'phase-entry' }]),
        graph: composableGraph,
        pipelines: [],
        onClose: () => {}
      }
    });

    await fireEvent.input(view.getByTestId('run-input-seed'), {
      target: { value: 'composable topic' }
    });
    await submit(view);

    expect(launchWorkflow).toHaveBeenCalledTimes(1);
    expect(launchWorkflow.mock.calls.at(0)?.at(0)).toMatchObject({
      workflowId: RESEARCH_GRAPH.workflowId,
      startNodeId: 'phase-entry',
      request: {
        pipelineId: 'alpha-phase',
        inputs: [{ portId: 'seed', type: 'text', value: 'composable topic' }]
      }
    });
  });
});

describe('Instructions-first layout & collapsible attachments (F36-T03, AC-04)', () => {
  it('places Instructions before declared inputs, collapsible attachments, and output targets in DOM order', () => {
    const view = mountOneStart();
    const instruction = view.getByTestId('run-supplemental-instruction');
    const contract = view.getByTestId('run-launcher-contract');
    const supplemental = view.getByTestId('run-launcher-supplemental') as HTMLDetailsElement;
    const outputs = view.getByTestId('run-launcher-outputs');

    expect(instruction.compareDocumentPosition(contract) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(contract.compareDocumentPosition(supplemental) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(supplemental.compareDocumentPosition(outputs) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(supplemental.tagName).toBe('DETAILS');
    expect(supplemental.open).toBe(false);
    expect(supplemental.querySelectorAll('[data-testid="run-supplemental-instruction"]')).toHaveLength(0);
    expect(view.getAllByTestId('run-supplemental-instruction')).toHaveLength(1);
  });

  it('auto-opens the attachment disclosure when an attachment has a value or a host validation error, and keeps instruction errors on the primary field', async () => {
    launchWorkflow.mockResolvedValueOnce({
      outcome: 'rejected-validation',
      errors: [
        { field: 'instructions', code: 'value-too-long', message: 'Instructions exceed limit.' },
        { field: 'supplemental[0]', code: 'invalid-path', message: 'File path is outside workspace.' }
      ]
    });
    const view = mountOneStart();
    const supplemental = view.getByTestId('run-launcher-supplemental') as HTMLDetailsElement;
    expect(supplemental.open).toBe(false);

    await fireEvent.input(view.getByTestId('run-supplemental-local-file'), {
      target: { value: '../secret.txt' }
    });
    expect(supplemental.open).toBe(true);

    await submit(view);
    expect(view.getByTestId('run-launcher-error-supplemental-instruction').textContent).toContain(
      'Instructions exceed limit.'
    );
    expect(view.getByTestId('run-launcher-error-supplemental-local-file').textContent).toContain(
      'File path is outside workspace.'
    );
  });
});

describe('multi-task batch submission over ---schegent-task--- (F36-T05, AC-07, AC-08, AC-09)', () => {
  it('updates the submit button label and dispatches N sequential launchWorkflow calls sharing inputs, attachments, outputs, and queueId (AC-07)', async () => {
    let resolveFirst: (value: unknown) => void = () => {};
    launchWorkflow
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirst = resolve;
          })
      )
      .mockResolvedValueOnce({
        outcome: 'started',
        connectedRunId: 'cr-2',
        revision: 1,
        queueItemId: 'qi-2'
      })
      .mockResolvedValueOnce({
        outcome: 'started',
        connectedRunId: 'cr-3',
        revision: 1,
        queueItemId: 'qi-3'
      });

    const view = render(WorkflowTriggerForm, {
      props: {
        entry: workflow(['node-a']),
        graph: graphWithStarts('node-a'),
        pipelines: PIPELINES,
        queueId: 'queue-batch',
        onClose: () => {}
      }
    });

    await fireEvent.input(view.getByTestId('run-input-seed'), { target: { value: 'shared-seed' } });
    await fireEvent.input(view.getByTestId('run-supplemental-local-file'), {
      target: { value: 'docs/context.md' }
    });
    await fireEvent.input(view.getByTestId('run-output-draft'), {
      target: { value: 'out/draft.md' }
    });
    await fireEvent.input(view.getByTestId('run-supplemental-instruction'), {
      target: {
        value: 'First task instruction\n---schegent-task---\nSecond task instruction\n---schegent-task---\nThird task instruction'
      }
    });

    const button = view.getByTestId('workflow-trigger-submit') as HTMLButtonElement;
    expect(button.textContent).toContain('Add 3 tasks');

    const clickPromise = fireEvent.click(button);
    expect(button.textContent).toContain('Adding 3 tasks…');
    expect(button.disabled).toBe(true);
    expect(launchWorkflow).toHaveBeenCalledTimes(1);

    resolveFirst({
      outcome: 'started',
      connectedRunId: 'cr-1',
      revision: 1,
      queueItemId: 'qi-1'
    });
    await clickPromise;
    await vi.waitFor(() =>
      expect(view.getByTestId('workflow-trigger-status').textContent).toContain(
        'Added 3 of 3 tasks to queue.'
      )
    );
    expect(launchWorkflow).toHaveBeenCalledTimes(3);

    expect(launchWorkflow.mock.calls.at(0)?.at(0)).toMatchObject({
      workflowId: RESEARCH_GRAPH.workflowId,
      startNodeId: 'node-a',
      queueId: 'queue-batch',
      request: {
        pipelineId: 'draft-phase',
        inputs: [{ portId: 'seed', type: 'text', value: 'shared-seed' }],
        supplemental: [{ kind: 'local-file', path: 'docs/context.md' }],
        outputs: [{ portId: 'draft', target: 'out/draft.md' }],
        instructions: 'First task instruction'
      }
    });
    expect(launchWorkflow.mock.calls.at(1)?.at(0)).toMatchObject({
      queueId: 'queue-batch',
      request: { instructions: 'Second task instruction' }
    });
    expect(launchWorkflow.mock.calls.at(2)?.at(0)).toMatchObject({
      queueId: 'queue-batch',
      request: { instructions: 'Third task instruction' }
    });
    expect((view.getByTestId('run-supplemental-instruction') as HTMLTextAreaElement).value).toBe('');
  });

  it('halts on the first non-started outcome, prunes accepted segments from the textarea, and reports how many tasks were added (AC-08)', async () => {
    launchWorkflow
      .mockResolvedValueOnce({
        outcome: 'started',
        connectedRunId: 'cr-1',
        revision: 1,
        queueItemId: 'qi-1'
      })
      .mockResolvedValueOnce({
        outcome: 'rejected-queue',
        reason: 'queue-refused',
        detail: 'queue-paused'
      });

    const view = render(WorkflowTriggerForm, {
      props: {
        entry: workflow(['node-a']),
        graph: graphWithStarts('node-a'),
        pipelines: PIPELINES,
        queueId: 'queue-batch',
        onClose: () => {}
      }
    });

    await fireEvent.input(view.getByTestId('run-supplemental-instruction'), {
      target: {
        value: 'Task one\n---schegent-task---\nTask two\n---schegent-task---\nTask three'
      }
    });
    await submit(view);

    expect(launchWorkflow).toHaveBeenCalledTimes(2);
    expect((view.getByTestId('run-supplemental-instruction') as HTMLTextAreaElement).value).toBe(
      'Task two\n\n---schegent-task---\n\nTask three'
    );
    expect(view.getByTestId('workflow-trigger-status').textContent).toContain('Added 1 of 3 tasks.');
    expect(view.getByTestId('workflow-trigger-status').textContent).toContain('queue-paused');
  });

  it('halts on output-overwrite-unconfirmed and resubmits only the remaining segments after overwrite confirmation (AC-09)', async () => {
    launchWorkflow
      .mockResolvedValueOnce({
        outcome: 'started',
        connectedRunId: 'cr-1',
        revision: 1,
        queueItemId: 'qi-1'
      })
      .mockResolvedValueOnce({
        outcome: 'rejected-validation',
        errors: [
          {
            field: 'outputs.draft',
            code: 'output-overwrite-unconfirmed',
            message: 'out/draft.md already exists.'
          }
        ]
      })
      .mockResolvedValueOnce({
        outcome: 'started',
        connectedRunId: 'cr-2',
        revision: 1,
        queueItemId: 'qi-2'
      })
      .mockResolvedValueOnce({
        outcome: 'started',
        connectedRunId: 'cr-3',
        revision: 1,
        queueItemId: 'qi-3'
      });

    const view = render(WorkflowTriggerForm, {
      props: {
        entry: workflow(['node-a']),
        graph: graphWithStarts('node-a'),
        pipelines: PIPELINES,
        queueId: 'queue-batch',
        onClose: () => {}
      }
    });

    await fireEvent.input(view.getByTestId('run-output-draft'), {
      target: { value: 'out/draft.md' }
    });
    await fireEvent.input(view.getByTestId('run-supplemental-instruction'), {
      target: {
        value: 'Task 1\n---schegent-task---\nTask 2\n---schegent-task---\nTask 3'
      }
    });
    await submit(view);

    expect(launchWorkflow).toHaveBeenCalledTimes(2);
    expect((view.getByTestId('run-supplemental-instruction') as HTMLTextAreaElement).value).toBe(
      'Task 2\n\n---schegent-task---\n\nTask 3'
    );

    await fireEvent.click(view.getByTestId('run-output-overwrite-draft'));
    await vi.waitFor(() =>
      expect(view.getByTestId('workflow-trigger-status').textContent).toContain(
        'Added 2 of 2 tasks to queue.'
      )
    );
    expect(launchWorkflow).toHaveBeenCalledTimes(4);

    expect(launchWorkflow.mock.calls.at(2)?.at(0)).toMatchObject({
      request: {
        instructions: 'Task 2',
        outputs: [{ portId: 'draft', target: 'out/draft.md', overwriteConfirmed: true }]
      }
    });
    expect(launchWorkflow.mock.calls.at(3)?.at(0)).toMatchObject({
      request: {
        instructions: 'Task 3',
        outputs: [{ portId: 'draft', target: 'out/draft.md', overwriteConfirmed: true }]
      }
    });
  });

  it('halts on mid-batch not-yet-known and updates the remaining segments if a late outcome arrives (C5)', async () => {
    launchWorkflow
      .mockResolvedValueOnce({
        outcome: 'started',
        connectedRunId: 'cr-1',
        revision: 1,
        queueItemId: 'qi-1'
      })
      .mockResolvedValueOnce({ outcome: 'not-yet-known' });

    const view = render(WorkflowTriggerForm, {
      props: {
        entry: workflow(['node-a']),
        graph: graphWithStarts('node-a'),
        pipelines: PIPELINES,
        queueId: 'queue-batch',
        onClose: () => {}
      }
    });

    await fireEvent.input(view.getByTestId('run-supplemental-instruction'), {
      target: {
        value: 'Task 1\n---schegent-task---\nTask 2\n---schegent-task---\nTask 3'
      }
    });
    await submit(view);

    expect(launchWorkflow).toHaveBeenCalledTimes(2);
    expect((view.getByTestId('run-supplemental-instruction') as HTMLTextAreaElement).value).toBe(
      'Task 2\n\n---schegent-task---\n\nTask 3'
    );
    expect(view.getByTestId('workflow-trigger-status').textContent).toContain(
      'Added 1 of 3 tasks; task 2 of 3 is awaiting host acknowledgement.'
    );

    const secondCallOptions = launchWorkflow.mock.calls.at(1)?.at(1) as {
      onLateOutcome?: (result: unknown) => void;
    };
    secondCallOptions.onLateOutcome?.({
      outcome: 'started',
      connectedRunId: 'cr-2',
      revision: 1,
      queueItemId: 'qi-2'
    });
    await fireEvent.input(view.getByTestId('run-input-seed'), { target: { value: 'touch' } });

    expect((view.getByTestId('run-supplemental-instruction') as HTMLTextAreaElement).value).toBe(
      'Task 3'
    );
    expect(view.getByTestId('workflow-trigger-status').textContent).toContain(
      'Added 2 of 3 tasks. Submit the remaining tasks to continue.'
    );
  });
});

describe('Round 10 H03, M010, L007 — overwrite target scoping, attachment disclosure, and deduped start nodes', () => {
  it('L007: deduplicates repeated startNodeIds and renders the form directly with no start picker', () => {
    const { queryByTestId, getByTestId } = mount(workflow(['node-a', 'node-a']));
    expect(queryByTestId('workflow-trigger-start-question')).toBeNull();
    expect(getByTestId('run-input-seed')).toBeTruthy();
  });

  it('M010: keeps the attachments disclosure open when the only filled field is cleared', async () => {
    const { getByTestId } = mountOneStart();
    const details = getByTestId('run-launcher-supplemental') as HTMLDetailsElement;
    expect(details.open).toBe(false);

    await fireEvent.input(getByTestId('run-supplemental-local-file'), {
      target: { value: 'README.md' }
    });
    expect(details.open).toBe(true);

    await fireEvent.input(getByTestId('run-supplemental-local-file'), {
      target: { value: '' }
    });
    expect(details.open).toBe(true);
  });

  it('H03: omits overwriteConfirmed after editing the target or after a succeeded submission', async () => {
    launchWorkflow
      .mockResolvedValueOnce({
        outcome: 'rejected-validation',
        errors: [
          {
            field: 'outputs.draft',
            code: 'output-overwrite-unconfirmed',
            message: 'File already exists.'
          }
        ]
      })
      .mockResolvedValueOnce({
        outcome: 'started',
        connectedRunId: 'cr-1',
        revision: 1,
        queueItemId: 'qi-1'
      })
      .mockResolvedValueOnce({
        outcome: 'started',
        connectedRunId: 'cr-2',
        revision: 1,
        queueItemId: 'qi-2'
      });

    const view = mountOneStart();
    await fireEvent.input(view.getByTestId('run-output-draft'), {
      target: { value: 'out/first.md' }
    });
    await submit(view);

    await fireEvent.click(view.getByTestId('run-output-overwrite-draft'));
    await Promise.resolve();
    await Promise.resolve();
    expect(launchWorkflow.mock.calls.at(1)?.at(0)).toMatchObject({
      request: {
        outputs: [{ portId: 'draft', target: 'out/first.md', overwriteConfirmed: true }]
      }
    });

    // Submitting again on the still-open form (even with the same path) must NOT reuse overwriteConfirmed.
    await submit(view);
    expect(launchWorkflow.mock.calls.at(2)?.at(0)).toMatchObject({
      request: {
        outputs: [{ portId: 'draft', target: 'out/first.md' }]
      }
    });
    expect(
      (launchWorkflow.mock.calls.at(2)?.at(0) as { request: { outputs: Array<{ overwriteConfirmed?: boolean }> } })
        .request.outputs[0]?.overwriteConfirmed
    ).toBeUndefined();
  });
});
