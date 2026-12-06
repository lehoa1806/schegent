<script lang="ts">
  // Feature 097 BUG-001 (T039; FR-020, SC-010) — Workflow-backed Run Detail
  // header overflow menu exposing confirmation-gated unit removal while keeping
  // RunDetailTier.svelte well under the 500-line component LOC budget.

  import {
    confirmAndRemoveConnectedRun,
    removeRefusalText,
    resolveConnectedRunRemoveTarget,
    type TaskRemoveOutcome
  } from '../../lib/task-remove-ipc';
  import type { ConnectedRunProjection, QueueItem } from '../../lib/snapshot-types';
  import SgMenu from '../sg/SgMenu.svelte';

  interface Props {
    readonly connectedRun: ConnectedRunProjection;
    readonly tasks: readonly QueueItem[];
    readonly isPrimary: boolean;
  }

  const { connectedRun, tasks, isPrimary }: Props = $props();

  const target = $derived(resolveConnectedRunRemoveTarget(connectedRun, tasks));
  let removeError = $state<string | null>(null);
  const lifetime = new AbortController();
  $effect(() => () => lifetime.abort());
  $effect(() => {
    void connectedRun.connectedRunId;
    removeError = null;
  });

  function showOutcome(outcome: TaskRemoveOutcome): void {
    if (outcome.status === 'declined') return;
    removeError = outcome.status === 'refused' ? removeRefusalText(outcome.reason) : null;
  }

  async function onRemoveClick(event: MouseEvent): Promise<void> {
    if (!isPrimary) return;
    const outcome = await confirmAndRemoveConnectedRun(
      target,
      event.currentTarget as HTMLElement | null,
      { signal: lifetime.signal, onLateOutcome: showOutcome }
    );
    showOutcome(outcome);
  }
</script>

<div class="actions workflow-actions" data-testid="run-detail-controls">
  <SgMenu
    label="More actions for '{target.label}'"
    testid="workflow-run-menu-{connectedRun.connectedRunId}"
  >
    <button
      type="button"
      role="menuitem"
      class="danger"
      data-testid="workflow-run-remove-{connectedRun.connectedRunId}"
      onclick={onRemoveClick}
    ><svg class="i" aria-hidden="true"><use href="#i-trash"></use></svg>Remove from queue&hellip;</button>
  </SgMenu>
  {#if removeError !== null}
    <span
      class="remove-error"
      role="status"
      data-testid="workflow-run-remove-error-{connectedRun.connectedRunId}"
    >{removeError}</span>
  {/if}
</div>

<style>
  .workflow-actions {
    display: flex;
    flex-direction: column;
    align-items: flex-end;
    gap: var(--schegent-space-1);
  }
  .remove-error {
    font-size: var(--schegent-text-secondary);
    color: var(--schegent-error-fg);
  }
</style>

