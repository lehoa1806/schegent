<script lang="ts">
  // Feature 088 T045 — the composer for one continuation.
  //
  // Same four sections as the independent launcher, same assembly
  // (`lib/run-composition.ts`), one different command. What is specific to a
  // continuation is what the operator starts from and what the host compares
  // against:
  //
  //   * **Prefill is a starting point, never a commitment** (FR-038, FR-039).
  //     Every prefilled value is editable within its port's contract, an
  //     optional binding can be replaced, and session information can be added.
  //     The host receives only what the operator submitted — it never sees the
  //     prefill and would not trust it if it did, which is why `prefill` is a
  //     prop here and is not carried on the wire.
  //   * **`expectedRevision` is read off the projection being rendered**
  //     (FR-046), never invented. It is the family's only idempotency
  //     mechanism: a guessed revision turns a duplicate submission into a second
  //     child run instead of the refusal it should be.
  //
  // The Pipeline rendered here comes from the *effective* catalog, while the
  // host validates against the Pipeline the run **froze**. They can differ if
  // the catalog moved mid-run. That is deliberate and not papered over: the
  // corrective is the host's field errors, which are authoritative and name
  // every failing field at once. A webview-side re-check would be a second
  // oracle, and a frozen copy on the wire would be document content the
  // contract forbids.
  //
  // Nothing here re-checks a field, so an incomplete composition is submittable
  // and the refusal is the feedback (FR-045). Every rendered string is
  // interpolated with `{}`, which escapes (FR-059).

  import { untrack } from 'svelte';
  import {
    OUTCOME_NOT_YET_KNOWN_TEXT,
    boundaryRefusalText,
    refusalTextFrom
  } from '../../lib/boundary-refusal-text';
  import RunInputFields from '../RunLauncher/RunInputFields.svelte';
  import SupplementalInputs from '../RunLauncher/SupplementalInputs.svelte';
  import RunOutputTargets from '../RunLauncher/RunOutputTargets.svelte';
  import { continueWorkflow } from '../../lib/workflow-run-ipc';
  import { operatorPorts } from '../../lib/run-composition';
  import { createRunFormState } from '../../lib/run-form-state.svelte';
  import type { ContinueWorkflowResult } from '../../lib/messages';
  import type { NotYetKnown } from '../../lib/workflow-run-ipc';
  import type { ConnectedNodeProjection, PipelineDefinition } from '../../lib/snapshot-types';

  // FR-R4-F05 (I7, O3) — the 30 s outer timer and its message are gone, as on the launcher: the
  // wait is the ledger's 5 s, a timeout says the outcome is not yet known, and the late outcome
  // replaces it once (O4).

  interface Props {
    readonly connectedRunId: string;
    /** The revision the view was rendered from (FR-046). */
    readonly expectedRevision: number;
    readonly node: ConnectedNodeProjection;
    /** The node's Pipeline, from the effective catalog — see the header. */
    readonly pipeline: PipelineDefinition;
    /**
     * Values carried by the incoming connection's bindings, by port id (FR-036).
     * A port with no entry starts empty; every entry is editable.
     */
    readonly prefill?: Record<string, string>;
    readonly onClose?: () => void;
    readonly onResult?: (result: ContinueWorkflowResult) => void;
  }

  const {
    connectedRunId,
    expectedRevision,
    node,
    pipeline,
    prefill,
    onClose,
    onResult
  }: Props = $props();

  const contractPorts = $derived(operatorPorts(pipeline.inputs));
  const outputPorts = $derived(pipeline.outputs ?? []);

  // Seeded once from the prefill and owned by the operator from then on (FR-038).
  const form = createRunFormState({
    getPipelineId: () => pipeline.id,
    getInputPorts: () => contractPorts,
    getOutputPorts: () => outputPorts,
    initialInputs: untrack(() => prefill)
  });

  const STATE_REFUSAL_MESSAGES: Record<string, string> = {
    'child-not-terminal': 'Another node of this run is still working. It has to finish first.',
    'node-not-eligible': 'This node is not one the run offers right now.'
  };

  function applyResult(result: ContinueWorkflowResult | NotYetKnown): void {
    if (result.outcome === 'not-yet-known') {
      form.fieldErrors = [];
      form.statusMessage = OUTCOME_NOT_YET_KNOWN_TEXT;
      return;
    }
    if (result.outcome === 'started') {
      form.fieldErrors = [];
      form.clearOverwriteConfirmed();
      form.statusMessage = `Started as ${result.queueItemId}.`;
      return;
    }
    if (result.outcome === 'rejected-validation') {
      form.fieldErrors = result.errors;
      form.statusMessage = 'This node was not started. Each field below states what to change.';
      return;
    }
    form.fieldErrors = [];
    if (result.outcome === 'rejected-stale') {
      // The refusal carries the authoritative projection; the parent re-renders
      // from it, so the operator's next submission echoes the current revision.
      form.statusMessage =
        'This run moved on while you were composing. The refreshed state is shown above; review it and submit again.';
      return;
    }
    if (result.outcome === 'rejected-state') {
      form.statusMessage = refusalTextFrom(STATE_REFUSAL_MESSAGES, result.reason);
      return;
    }
    if (result.outcome === 'rejected-run') {
      form.statusMessage = 'This connected run could not be found.';
      return;
    }
    if (result.outcome === 'rejected-definition') {
      form.statusMessage = `This node could not be started. ${boundaryRefusalText(result.reason)}`;
      return;
    }
    if (result.outcome === 'control-acknowledged') {
      form.statusMessage =
        result.acknowledgement.outcome === 'refused'
          ? `Control command refused (${result.acknowledgement.reason ?? 'unknown'}).`
          : `Control command ${result.acknowledgement.outcome}.`;
      return;
    }
    // FR-R4-F05 (O1) — neither the code `queue-refused` nor the guard's detail is shown raw.
    form.statusMessage = result.detail
      ? `The queue refused this node. ${boundaryRefusalText(result.detail)}`
      : 'The queue refused this node.';
  }

  // FR-R4-F05 (I8) — abort the in-flight submission when this component unmounts.
  $effect(() => () => form.abortSubmission());

  async function submitRequest(): Promise<void> {
    if (form.pending) return;
    const { request, supplementalKeys } = form.composition;
    form.pending = true;
    form.fieldErrors = [];
    form.statusMessage = null;
    form.submittedSupplementalKeys = supplementalKeys;

    const controller = form.beginSubmission();
    try {
      const result = await continueWorkflow(
        { connectedRunId, expectedRevision, nodeId: node.nodeId, request },
        {
          signal: controller.signal,
          // O4 — the outcome of a send whose wait ran out, shown once through the same text path.
          onLateOutcome: (late) => {
            applyResult(late);
            if (late.outcome !== 'not-yet-known') onResult?.(late);
          }
        }
      );
      if (controller.signal.aborted) return;
      applyResult(result);
      if (result.outcome !== 'not-yet-known') onResult?.(result);
    } finally {
      if (!controller.signal.aborted) form.pending = false;
    }
  }

  function onOverwriteConfirmed(portId: string, confirmedTarget: string): void {
    form.confirmOverwrite(portId, confirmedTarget);
    void submitRequest();
  }
</script>

<section class="workflow-continuation" data-testid="workflow-continuation">
  <header class="continuation-header">
    <h4 class="continuation-title" data-testid="workflow-continuation-title">
      Continue at {node.nodeId}
    </h4>
    {#if onClose}
      <button
        type="button"
        class="close-button"
        data-testid="workflow-continuation-close"
        onclick={() => onClose()}
      >
        Close
      </button>
    {/if}
  </header>

  <p class="continuation-meta" data-testid="workflow-continuation-meta">
    {pipeline.name} ({pipeline.id}) · revision {expectedRevision}
  </p>

  {#if contractPorts.length > 0}
    <RunInputFields
      ports={contractPorts}
      values={form.inputValues}
      errors={form.errorsByField}
      disabled={form.pending}
      onChange={(portId, value) => form.setInput(portId, value)}
    />
  {:else}
    <p class="no-contract" data-testid="workflow-continuation-no-contract">
      This step declares no inputs, so there is nothing to supply. It can be started as it is.
    </p>
  {/if}

  <SupplementalInputs
    values={form.supplementalValues}
    errors={form.supplementalErrors}
    disabled={form.pending}
    onChange={(key, value) => form.setSupplemental(key, value)}
  />

  <RunOutputTargets
    ports={outputPorts}
    targets={form.outputTargets}
    sideEffectConfirmed={form.sideEffectConfirmed}
    errors={form.errorsByField}
    overwriteRequested={form.overwriteRequested}
    disabled={form.pending}
    onTargetChange={(portId, value) => form.setOutputTarget(portId, value)}
    onSideEffectChange={(portId, confirmed) => form.setSideEffect(portId, confirmed)}
    {onOverwriteConfirmed}
  />

  <footer class="continuation-footer">
    <button
      type="button"
      class="submit-button"
      data-testid="workflow-continuation-submit"
      disabled={form.pending}
      onclick={() => submitRequest()}
    >
      {form.pending ? 'Starting…' : 'Start node'}
    </button>
    {#if form.statusMessage}
      <p class="status-line" data-testid="workflow-continuation-status" role="status">{form.statusMessage}</p>
    {/if}
  </footer>
</section>

<style>
  .workflow-continuation {
    display: flex;
    flex-direction: column;
    gap: 12px;
    padding: 10px;
    border: 1px solid var(--schegent-border);
    border-radius: var(--schegent-radius);
  }
  .continuation-header {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 8px;
  }
  .continuation-title {
    margin: 0;
    font-size: 0.95em;
    word-break: break-word;
  }
  .close-button {
    background: transparent;
    border: none;
    color: var(--schegent-link-fg);
    cursor: pointer;
    text-decoration: underline;
  }
  .continuation-meta {
    margin: 0;
    font-size: 0.85em;
    opacity: 0.85;
    word-break: break-word;
  }
  .no-contract {
    margin: 0;
    font-size: 0.9em;
    opacity: 0.85;
  }
  .continuation-footer {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .submit-button {
    align-self: flex-start;
    padding: 6px 12px;
    background: var(--sch-accent-gradient);
    color: var(--schegent-button-fg);
    border: none;
    border-radius: var(--schegent-radius);
    cursor: pointer;
  }
  .submit-button:disabled {
    cursor: default;
    opacity: 0.6;
  }
  .status-line {
    margin: 0;
    font-size: 0.85em;
  }
</style>
