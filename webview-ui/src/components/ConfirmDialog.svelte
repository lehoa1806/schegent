<script lang="ts">
  // Feature 063 — T027. Generic confirmation dialog used by every
  // destructive action surface via the `useConfirm` helper. Replaces
  // the legacy `ConfirmDeleteDialog.svelte`.
  //
  // Contract: specs/063-clean-all-confirmations/contracts/confirm-dialog.md
  //
  // - role="dialog" + aria-modal="true"
  // - aria-labelledby → title id; aria-describedby → body id
  // - Initial focus on Cancel
  // - Focus trap: Cancel → Confirm → suppression checkbox → Cancel (loop)
  //   The suppression checkbox is rendered AFTER the action buttons in
  //   DOM order so the natural tab order matches the focus-trap rule
  //   without any JS reshuffling (research.md R-011).
  // - Escape calls onCancel
  // - Focus restored to `originatingElement` on unmount, or to the button that
  //   opens its menu when it is an item of a menu that has since closed

  import { onMount, tick } from 'svelte';
  import { SUPPRESSION_CHECKBOX_LABEL, type Severity } from '../lib/action-copy';
  import BreakAtJoins from './BreakAtJoins.svelte';

  interface ConfirmationRequest {
    readonly actionKey: string;
    readonly severity: Severity;
    readonly title: string;
    readonly body: string;
    readonly confirmLabel: string;
    readonly originatingElement: HTMLElement | null;
    readonly suppressible: boolean;
  }

  interface Props {
    request: ConfirmationRequest;
    onConfirm: (suppressFuture: boolean) => void;
    onCancel: () => void;
  }

  const { request, onConfirm, onCancel }: Props = $props();

  let suppress = $state(false);

  // Stable ids keep the shared confirmation primitive easy to inspect.
  // The single-modal flag (FR-019) prevents concurrent dialogs; suffixing
  // with the action key also keeps DevTools readable. `$derived` keeps
  // Svelte's reactive analysis happy because each request is immutable
  // for the life of its mount.
  const titleId = $derived(`confirm-dialog-title-${request.actionKey}`);
  const bodyId = $derived(`confirm-dialog-body-${request.actionKey}`);

  let cancelButtonEl: HTMLButtonElement | null = $state(null);
  let confirmButtonEl: HTMLButtonElement | null = $state(null);
  let suppressionInputEl: HTMLInputElement | null = $state(null);

  /**
   * Where focus goes back to. A menu hides as soon as one of its items is
   * chosen, and a hidden item cannot take focus, so an action that came from a
   * closed menu returns focus to the button that opens the menu.
   */
  function focusReturnTarget(origin: HTMLElement | null): HTMLElement | null {
    const menu = origin?.closest<HTMLElement>('[role="menu"]');
    if (!menu?.hidden) return origin;
    const opener = Array.from(menu.parentElement?.children ?? []).find(
      (sibling) => sibling.getAttribute('aria-haspopup') === 'menu'
    );
    return opener instanceof HTMLElement ? opener : origin;
  }

  onMount(() => {
    void tick().then(() => {
      cancelButtonEl?.focus();
    });
    return () => {
      // Restore focus to the element that opened us. Defer past Svelte's
      // synchronous effect teardown so focusing a control with `use:hoverTextAnchor`
      // (which mounts a portal on focus) does not throw `effect_in_teardown`, and
      // guard against detached targets, already-moved focus, or a replacement modal.
      const target = focusReturnTarget(request.originatingElement);
      queueMicrotask(() => {
        if (!target?.isConnected) return;
        const active = document.activeElement;
        if (
          active !== null &&
          active.isConnected &&
          active !== document.body &&
          active !== document.documentElement
        ) {
          return;
        }
        if (document.querySelector('[aria-modal="true"]') !== null) return;
        target.focus();
      });
    };
  });

  function handleKeydown(event: KeyboardEvent): void {
    if (event.key === 'Escape') {
      event.preventDefault();
      onCancel();
      return;
    }
    if (event.key !== 'Tab') return;

    // Focus trap. The natural tab order is Cancel → Confirm →
    // (suppression checkbox?) so we only intervene at the boundaries
    // (forward from the last element, backward from the first).
    const order: ReadonlyArray<HTMLElement | null> = request.suppressible
      ? [cancelButtonEl, confirmButtonEl, suppressionInputEl]
      : [cancelButtonEl, confirmButtonEl];
    const focusable = order.filter((el): el is HTMLElement => el !== null);
    if (focusable.length === 0) return;
    const active = document.activeElement as HTMLElement | null;
    const idx = active ? focusable.indexOf(active) : -1;
    if (event.shiftKey) {
      if (idx <= 0) {
        event.preventDefault();
        focusable[focusable.length - 1]?.focus();
      }
    } else {
      if (idx === focusable.length - 1) {
        event.preventDefault();
        focusable[0]?.focus();
      }
    }
  }

  function handleConfirm(): void {
    onConfirm(request.suppressible && suppress);
  }

  function handleWindowKeydown(event: KeyboardEvent): void {
    if (event.defaultPrevented || event.key !== 'Escape') return;
    event.preventDefault();
    onCancel();
  }
</script>

<svelte:window onkeydown={handleWindowKeydown} />

<div
  class="sg confirm-backdrop"
  role="presentation"
  onkeydown={handleKeydown}
>
  <div
    class="confirm-dialog severity-{request.severity}"
    role="dialog"
    aria-modal="true"
    tabindex="-1"
    aria-labelledby={titleId}
    aria-describedby={bodyId}
    data-testid="confirm-dialog"
    data-action-key={request.actionKey}
    data-severity={request.severity}
  >
    <h2 id={titleId} data-testid="confirm-dialog-title">{request.title}</h2>
    <p id={bodyId} data-testid="confirm-dialog-body"><BreakAtJoins text={request.body} /></p>
    <div class="confirm-actions">
      <button
        type="button"
        class="btn btn-secondary btn-cancel"
        data-testid="confirm-dialog-cancel"
        bind:this={cancelButtonEl}
        onclick={onCancel}
      >Cancel</button>
      <button
        type="button"
        class="btn {request.severity === 'destructive' ? 'btn-danger' : 'btn-primary'} btn-confirm btn-{request.severity}"
        data-testid="confirm-dialog-confirm"
        bind:this={confirmButtonEl}
        onclick={handleConfirm}
      >{request.confirmLabel}</button>
    </div>
    {#if request.suppressible}
      <label class="suppression-row" data-testid="confirm-dialog-suppression-row">
        <input
          type="checkbox"
          data-testid="confirm-dialog-suppression-checkbox"
          bind:this={suppressionInputEl}
          bind:checked={suppress}
        />
        <span>{SUPPRESSION_CHECKBOX_LABEL}</span>
      </label>
    {/if}
  </div>
</div>

<style>
  .confirm-backdrop {
    position: fixed;
    inset: 0;
    z-index: var(--schegent-z-modal-backdrop);
    display: grid;
    place-items: center;
    padding: 16px;
    background: color-mix(in srgb, var(--schegent-bg) 72%, transparent);
  }

  .confirm-dialog {
    position: relative;
    z-index: var(--schegent-z-modal);
    box-sizing: border-box;
    width: min(480px, 100%);
    max-height: calc(100vh - 32px);
    overflow: auto;
    border: 1px solid var(--schegent-border);
    border-radius: var(--schegent-radius);
    background: var(--schegent-bg);
    color: var(--schegent-fg);
    padding: 16px;
  }

  .severity-destructive {
    border-color: var(--schegent-error-border);
  }

  h2 {
    margin: 0 0 8px;
    font-size: 1rem;
    letter-spacing: 0;
  }

  p {
    margin: 0;
    color: var(--schegent-muted-fg);
    line-height: 1.45;
    white-space: pre-wrap;
    /*
     * Feature 065 BUG-009 T081 (FR-031) — wrap unbroken strings so a
     * long task title or URL pasted into the prompt body cannot push
     * the dialog past the 480px max width (issue #5 in the bug report).
     * `overflow-wrap: anywhere` covers Safari/Chrome/Firefox; the
     * additional `word-break: break-word` is the legacy fallback some
     * VS Code embedded webviews still honor.
     */
    word-break: break-word;
    overflow-wrap: anywhere;
  }

  .confirm-actions {
    display: flex;
    flex-wrap: wrap;
    justify-content: flex-end;
    gap: 8px;
    margin-top: 16px;
  }

  .suppression-row {
    display: flex;
    align-items: center;
    gap: 8px;
    margin-top: 12px;
    color: var(--schegent-muted-fg);
    font-size: 0.9em;
    cursor: pointer;
  }

  .suppression-row input {
    cursor: pointer;
  }
</style>
