<script lang="ts">
  import { flushSync } from 'svelte';
  import type { QueueItem } from '../lib/snapshot-types';
  import { OUTCOME_NOT_YET_KNOWN_TEXT, boundaryRefusalText } from '../lib/boundary-refusal-text';
  import { sendIntent } from '../lib/intent-ledger';
  import { postCommand } from '../lib/vscode-api';
  import {
    CMD_RETRY_QUEUE_ITEM,
    // Feature 030 (US2, T034) — moved reorder UX (drag handle + up/down
    // arrows) into QueueItem.svelte, which routes through the shared
    // helper at webview-ui/src/lib/reorder-task.ts. The inline reorder
    // IPC call sites that lived here were removed; the lint regression
    // at tests/lint/no-inline-reorder-ipc.test.ts pins the single helper.
    // Feature 030 (US3, T045) — removed the move-task command alongside
    // the multi-queue surfaces. There is exactly one queue now; the
    // "Move to another queue" affordance is meaningless and has been
    // deleted from this component. See
    // `tests/lint/no-multi-queue-commands.test.ts`.
    CMD_CANCEL,
    CMD_REMOVE_QUEUE_ITEM,
    CMD_MODIFY_TASK,
    CMD_RESTART_CANCELED_TASK,
    // Feature 195 (T064, FR-025) — the third exit from a halted queue.
    CMD_ATTEST_TASK_COMPLETED
  } from '../lib/messages';
  import { useConfirm } from '../lib/use-confirm';
  // Spec 278 (OD-2) — the failed row's Restart, through the shared phase-control helper.
  import QueueItemRestartPhase from './QueueItemRestartPhase.svelte';
  import SgMenu from './sg/SgMenu.svelte';

  interface Props {
    item: QueueItem;
    isPrimary: boolean;
    /** `'compact'` draws SVG icon buttons (halted-queue strip); `'header'` draws one contextual action + SgMenu (Run Detail). */
    variant?: 'compact' | 'header';
  }

  const { item, isPrimary, variant = 'compact' }: Props = $props();

  const status = $derived(item.status);
  // Feature 065 BUG-009 T080 (FR-026) — Retry (↻) affordance is available
  // for BOTH `failed` AND `paused` rows. Paused tasks are "stuck" and need
  // operator-initiated retry to resurrect them; previously they had no
  // recovery surface and operators had to remove + re-enqueue.
  const showRetry = $derived(status === 'failed' || status === 'paused');
  // Feature 030 (US2, T034) — the inline up/down arrows that used to
  // live here moved to QueueItem.svelte and now route through the
  // shared helper at webview-ui/src/lib/reorder-task.ts. The
  // `pendingCount` prop was dropped from this component because it was
  // only consumed by the up/down disabled gating that no longer exists.
  const showRemove = $derived(true);
  // Feature 030 (US3, T045) — renamed from `showPendingEditMove` to
  // `showPendingEdit`; the per-queue Move affordance was deleted alongside
  // the multi-queue surfaces (there is exactly one queue now).
  const showPendingEdit = $derived(status === 'pending');
  const showInFlightCancel = $derived(status === 'in-flight');
  // Feature 017 — BUG-001. Canceled tasks expose a Restart affordance that
  // resurrects the FeatureRequest to `pending`; the host command it posts to is
  // what then asks the queue to drain. (This comment used to say "so the dequeue
  // pump picks it up" — there is no such pump, and believing in one is why both
  // this path and the failed-row Retry shipped without a drain trigger.)
  // Distinct from the failed-row Retry path.
  const showRestartCanceled = $derived(status === 'canceled');
  // Feature 195 (T064, FR-025) — attested completion, offered on `failed` rows
  // and no others. `failed` is the only status the transition table admits the
  // edge from (192's invariant 4, edge 4), so a wider condition would render a
  // control whose every click the host refuses.
  //
  // It lives on this component, not on the two surfaces T064 names, because
  // `QueueControls.svelte` renders this component for the halted row — so one
  // affordance here reaches both, and that header keeps its documented property
  // of adding no IPC call of its own. `QueueStartFailureNotice.svelte` is
  // read-only by intent and states the third exit in prose instead.
  const showAttestCompleted = $derived(status === 'failed');
  const showRestartPhase = $derived(status === 'failed' && item.currentPhase !== null);
  const hasSecondaryMenuItems = $derived(
    showPendingEdit || showRestartPhase || showAttestCompleted
  );
  const disabled = $derived(!isPrimary);
  const ariaDisabled = $derived(disabled ? 'true' : 'false');
  // Round 10 H09 — derive the label string so 1 Hz snapshot ticks with a new
  // `item` object carrying the same label do not reset an in-progress edit.
  const itemLabel = $derived(item.label);

  let actionsEl = $state<HTMLDivElement | undefined>(undefined);
  let editTriggerEl = $state<HTMLButtonElement | undefined>(undefined);
  let editOpen = $state(false);
  let editDraft = $state('');
  let editInput = $state<HTMLInputElement | undefined>(undefined);
  // BUG-002 (T117) — transient inline rejection message when the host
  // rejects CMD_REMOVE_QUEUE_ITEM (e.g., the row was no longer pending
  // by the time the click reached the host). Cleared on the next click
  // attempt so the operator can retry without stale text lingering.
  let removeError = $state<string | null>(null);
  let restartPhaseError = $state<string | null>(null);
  // FR-R4-F05 (I7, I8) — the remove wait is the ledger's 5 s; its signal is aborted when this
  // component goes.
  const REMOVE_TIMEOUT_MS = 5_000;
  let removal: AbortController | null = null;
  $effect(() => () => removal?.abort());

  $effect(() => {
    editDraft = itemLabel;
  });

  // Reset transient per-task state when the component switches to another task id.
  let previousItemId: string | undefined;
  $effect(() => {
    const id = item.id;
    if (previousItemId !== undefined && previousItemId !== id) {
      editOpen = false;
      removeError = null;
      restartPhaseError = null;
    }
    previousItemId = id;
  });

  $effect(() => {
    if (!showPendingEdit && editOpen) {
      editOpen = false;
      editDraft = itemLabel;
    }
  });

  $effect(() => {
    if (!showRestartPhase && restartPhaseError !== null) {
      restartPhaseError = null;
    }
  });

  function safePost(emit: () => void): void {
    if (disabled) return;
    emit();
  }

  function onRetry(): void {
    safePost(() => {
      restartPhaseError = null;
      postCommand(CMD_RETRY_QUEUE_ITEM, { id: item.id });
    });
  }
  async function onCancelInFlight(event: MouseEvent): Promise<void> {
    if (disabled) return;
    // Feature 063 — gate the in-flight cancel through the universal
    // confirmation. The host resolves the FeatureRequest by per-row
    // taskId (017 BUG-001), so the IPC payload mirrors the legacy path.
    const ok = await useConfirm('queue.cancel-item', {
      originatingElement: event.currentTarget as HTMLElement | null,
      context: { taskTitle: item.label, isRunning: true }
    });
    if (!ok) return;
    postCommand(CMD_CANCEL, { taskId: item.id });
  }
  async function onRestartCanceled(event: MouseEvent): Promise<void> {
    if (disabled) return;
    const ok = await useConfirm('run.restart-canceled', {
      originatingElement: event.currentTarget as HTMLElement | null,
      context: { taskTitle: item.label }
    });
    if (!ok) return;
    postCommand(CMD_RESTART_CANCELED_TASK, { taskId: item.id });
  }
  // Feature 195 (T064, FR-025) — the operator asserts the work happened, and
  // the assertion travels with the command as `confirmed: true`. The prompt is
  // not a courtesy here: FR-025 requires the outcome be asserted explicitly and
  // forbids the system inferring it, so a dismissed prompt must post nothing,
  // and the ingress validator refuses a payload that arrives without the flag.
  async function onAttestCompleted(event: MouseEvent): Promise<void> {
    if (disabled) return;
    const ok = await useConfirm('queue.attest-completed', {
      originatingElement: event.currentTarget as HTMLElement | null,
      context: { taskTitle: item.label }
    });
    if (!ok) return;
    postCommand(CMD_ATTEST_TASK_COMPLETED, { taskId: item.id, confirmed: true });
  }
  async function onRequestRemove(event: MouseEvent): Promise<void> {
    if (disabled) return;
    const ok = await useConfirm('queue.remove-item', {
      originatingElement: event.currentTarget as HTMLElement | null,
      // FR-R3-153 (FR-011) — status travels with the request so the
      // confirmation names this task's real consequence, not a generic one.
      context: { taskTitle: item.label, status: item.status }
    });
    if (!ok) return;
    // BUG-002 (T117) — clear any prior rejection text before dispatching
    // so the operator sees the fresh outcome (or no text on success).
    removeError = null;
    const controller = new AbortController();
    removal = controller;
    // FR-R4-F05 (I4, I7, I8) — through the intent ledger, with the post kept here inside the
    // `useConfirm` block (hard rule 30). The wait is 5 s; a timeout says the outcome is not yet
    // known, and the late outcome replaces it once (O4). Unmount aborts the wait.
    const showAck = (ack: { status: 'accepted' | 'rejected'; reason?: string }): void => {
      removeError = ack.status === 'rejected' ? humanizeRemoveRejection(ack.reason) : null;
    };
    const outcome = await sendIntent({
      type: CMD_REMOVE_QUEUE_ITEM,
      payload: { id: item.id, confirmed: true },
      post: (correlationId, payload) => {
        postCommand(CMD_REMOVE_QUEUE_ITEM, payload, { correlationId });
      },
      timeoutMs: REMOVE_TIMEOUT_MS,
      signal: controller.signal,
      onLateOutcome: showAck
    });
    if (controller.signal.aborted) return;
    if (outcome.kind === 'ack') showAck(outcome.ack);
    else if (outcome.kind === 'unknown') removeError = OUTCOME_NOT_YET_KNOWN_TEXT;
  }
  function humanizeRemoveRejection(reason: string | undefined): string {
    if (reason === 'task-not-in-pending-state') {
      return 'Cannot remove: task is no longer pending.';
    }
    if (reason === 'missing-confirmation') {
      return 'Cannot remove: deletion was not confirmed.';
    }
    if (reason === 'unknown-task-id' || reason === 'not-found') {
      return 'Cannot remove: task no longer exists.';
    }
    // FR-R4-F05 (O1) — the shared boundary text, never the raw reason.
    return `Cannot remove. ${boundaryRefusalText(reason ?? '')}`;
  }
  function closeEdit(restoreFocus: boolean): void {
    editOpen = false;
    editDraft = item.label;
    if (!restoreFocus) return;
    flushSync();
    const target =
      variant === 'header'
        ? actionsEl?.querySelector<HTMLElement>('[aria-haspopup="menu"]')
        : editTriggerEl;
    target?.focus();
  }
  async function onSaveEdit(event: SubmitEvent): Promise<void> {
    if (disabled) return;
    const description = editDraft.trim();
    if (description.length === 0) return;
    const ok = await useConfirm('run.modify-task', {
      originatingElement: (event.submitter as HTMLElement | null) ?? null,
      context: { taskTitle: description }
    });
    if (!ok) return;
    postCommand(CMD_MODIFY_TASK, { taskId: item.id, description });
    closeEdit(true);
  }
  function onToggleEdit(): void {
    if (disabled) return;
    if (editOpen) {
      closeEdit(true);
      return;
    }
    editDraft = item.label;
    editOpen = true;
    flushSync();
    editInput?.focus();
  }
  // Feature 030 (US3, T045) — `onMoveTask` and the per-row "Move to
  // another queue" form were removed alongside the move-task command.
  // With a single unified queue there is no other queue to move into.

  const labelHint = $derived(item.label.length > 24 ? `${item.label.slice(0, 24)}...` : item.label);
</script>

<div class="actions" data-testid="queue-item-actions-{item.id}" bind:this={actionsEl}>
  {#if variant === 'header'}
    {#if showInFlightCancel}
      <button
        type="button"
        class="btn btn-secondary"
        data-testid="queue-item-cancel-{item.id}"
        aria-label={`Cancel '${labelHint}'`}
        title={`Cancel '${labelHint}'`}
        aria-disabled={ariaDisabled}
        onclick={onCancelInFlight}
      ><svg class="i" aria-hidden="true"><use href="#i-stop"></use></svg>Cancel…</button>
    {:else if showRetry}
      <button
        type="button"
        class="btn btn-secondary"
        data-testid="queue-item-retry-{item.id}"
        aria-label={`Retry feature '${labelHint}'`}
        title={`Retry feature '${labelHint}'`}
        aria-disabled={ariaDisabled}
        onclick={onRetry}
      ><svg class="i" aria-hidden="true"><use href="#i-refresh"></use></svg>Retry</button>
    {:else if showRestartCanceled}
      <button
        type="button"
        class="btn btn-secondary"
        data-testid="queue-item-restart-{item.id}"
        aria-label={`Restart canceled task '${labelHint}'`}
        title={`Restart canceled task '${labelHint}'`}
        aria-disabled={ariaDisabled}
        onclick={onRestartCanceled}
      ><svg class="i" aria-hidden="true"><use href="#i-refresh"></use></svg>Restart…</button>
    {/if}
    {#if showRemove}
      <SgMenu label={`More actions for '${labelHint}'`} testid={`queue-item-menu-${item.id}`}>
        {#if showPendingEdit}
          <button
            type="button"
            role="menuitem"
            data-testid="queue-item-edit-{item.id}"
            aria-label={`Edit description of '${labelHint}'`}
            title={`Edit '${labelHint}'`}
            aria-disabled={ariaDisabled}
            onclick={onToggleEdit}
          ><svg class="i" aria-hidden="true"><use href="#i-edit"></use></svg>Edit description…</button>
        {/if}
        {#if status === 'failed'}
          <QueueItemRestartPhase {item} {disabled} asMenuItem onMessage={(msg) => (restartPhaseError = msg)} />
        {/if}
        {#if showAttestCompleted}
          <button
            type="button"
            role="menuitem"
            data-testid="queue-item-attest-{item.id}"
            aria-label={`Mark as completed: '${labelHint}'`}
            title={`Mark '${labelHint}' as completed`}
            aria-disabled={ariaDisabled}
            onclick={onAttestCompleted}
          ><svg class="i" aria-hidden="true"><use href="#i-check"></use></svg>Mark as completed…</button>
        {/if}
        {#if hasSecondaryMenuItems}
          <hr />
        {/if}
        <button
          type="button"
          role="menuitem"
          class="danger"
          data-testid="queue-item-remove-{item.id}"
          aria-label={`Remove from queue: '${labelHint}'`}
          title={`Remove '${labelHint}' from queue`}
          aria-disabled={ariaDisabled}
          onclick={onRequestRemove}
        ><svg class="i" aria-hidden="true"><use href="#i-trash"></use></svg>Remove from queue…</button>
      </SgMenu>
    {/if}
    {#if removeError}
      <span class="remove-error" role="status" data-testid="queue-item-remove-error-{item.id}">{removeError}</span>
    {/if}
    {#if restartPhaseError}
      <span class="remove-error" role="status" data-testid="queue-item-restart-phase-message-{item.id}">{restartPhaseError}</span>
    {/if}
  {:else}
    {#if showInFlightCancel}
      <button
        type="button"
        class="icon-btn"
        data-testid="queue-item-cancel-{item.id}"
        aria-label={`Cancel '${labelHint}'`}
        title={`Cancel '${labelHint}'`}
        aria-disabled={ariaDisabled}
        onclick={onCancelInFlight}
      ><svg class="i" aria-hidden="true"><use href="#i-stop"></use></svg></button>
    {/if}
    {#if showRemove}
      {#if showPendingEdit}
        <button
          type="button"
          class="icon-btn"
          bind:this={editTriggerEl}
          data-testid="queue-item-edit-{item.id}"
          aria-label={`Edit '${labelHint}'`}
          title={`Edit '${labelHint}'`}
          aria-disabled={ariaDisabled}
          onclick={onToggleEdit}
        ><svg class="i" aria-hidden="true"><use href="#i-edit"></use></svg></button>
      {/if}
      <button
        type="button"
        class="icon-btn"
        data-testid="queue-item-remove-{item.id}"
        aria-label={`Remove '${labelHint}' from queue`}
        title={`Remove '${labelHint}' from queue`}
        aria-disabled={ariaDisabled}
        onclick={onRequestRemove}
      ><svg class="i" aria-hidden="true"><use href="#i-x"></use></svg></button>
      {#if removeError}
        <span
          class="remove-error"
          role="status"
          data-testid="queue-item-remove-error-{item.id}"
        >{removeError}</span>
      {/if}
    {/if}
    {#if showRetry}
      <button
        type="button"
        class="icon-btn"
        data-testid="queue-item-retry-{item.id}"
        aria-label={`Retry feature '${labelHint}'`}
        title={`Retry feature '${labelHint}'`}
        aria-disabled={ariaDisabled}
        onclick={onRetry}
      ><svg class="i" aria-hidden="true"><use href="#i-refresh"></use></svg></button>
    {/if}
    {#if showAttestCompleted}
      <button
        type="button"
        class="icon-btn"
        data-testid="queue-item-attest-{item.id}"
        aria-label={`Mark '${labelHint}' as completed`}
        title={`Mark '${labelHint}' as completed`}
        aria-disabled={ariaDisabled}
        onclick={onAttestCompleted}
      ><svg class="i" aria-hidden="true"><use href="#i-check"></use></svg></button>
    {/if}
    {#if status === 'failed'}
      <QueueItemRestartPhase {item} {disabled} />
    {/if}
    {#if showRestartCanceled}
      <button
        type="button"
        class="icon-btn"
        data-testid="queue-item-restart-{item.id}"
        aria-label={`Restart canceled task '${labelHint}'`}
        title={`Restart canceled task '${labelHint}'`}
        aria-disabled={ariaDisabled}
        onclick={onRestartCanceled}
      ><svg class="i" aria-hidden="true"><use href="#i-refresh"></use></svg></button>
    {/if}
  {/if}
</div>

{#if editOpen && showPendingEdit}
  <form class="inline-form" data-testid="queue-item-edit-form-{item.id}" onsubmit={(event) => { event.preventDefault(); void onSaveEdit(event); }}>
    <input class="input" bind:this={editInput} bind:value={editDraft} data-testid="queue-item-edit-input-{item.id}" aria-label="Edit task description for {labelHint}" title="Edit task description" />
    <button type="submit" class="btn btn-primary btn-sm" data-testid="queue-item-edit-save-{item.id}" aria-disabled={ariaDisabled} title="Save edits">Save</button>
    <button type="button" class="btn btn-ghost btn-sm" data-testid="queue-item-edit-cancel-{item.id}" onclick={() => closeEdit(true)}>Cancel</button>
  </form>
{/if}

<style>
  /* The redesign's icon buttons: borderless, square, muted until pointed at. */
  .actions {
    display: inline-flex;
    flex-direction: row;
    gap: var(--schegent-space-1-5);
    align-items: center;
  }
  .icon-btn {
    color: var(--schegent-muted-fg);
    font: inherit;
    transition:
      background-color var(--schegent-duration-fast) var(--schegent-ease-out),
      color var(--schegent-duration-fast) var(--schegent-ease-out),
      opacity var(--schegent-duration-fast) var(--schegent-ease-out);
  }
  .icon-btn:hover:not([aria-disabled='true']) {
    color: var(--schegent-fg);
  }
  .icon-btn:active:not([aria-disabled='true']) {
    opacity: 0.8;
  }
  .inline-form {
    display: inline-flex;
    gap: var(--schegent-space-1);
    margin-left: var(--schegent-space-1);
    align-items: center;
  }
  .input {
    width: auto;
    min-width: 120px;
  }
  .remove-error {
    color: var(--schegent-error-text);
    font-size: var(--schegent-text-secondary);
    margin-left: var(--schegent-space-1);
  }
</style>
