<script lang="ts">
  // Feature 097 BUG-001 (T038; FR-019, SC-009) — extracted Tier 2 row overflow
  // menu shared by standalone Task rows and collapsed connected-run rows so
  // QueueDetailRows.svelte stays within the 500-line component LOC budget.

  import {
    confirmAndRemoveConnectedRun,
    confirmAndRemoveTask,
    removeRefusalText,
    type TaskRemoveOutcome
  } from '../../lib/task-remove-ipc';
  import type { QueueItemStatus } from '../../lib/snapshot-types';
  import SgMenu from '../sg/SgMenu.svelte';

  interface Props {
    readonly kind: 'run' | 'task';
    readonly rowId: string;
    readonly label: string;
    readonly status: QueueItemStatus;
    readonly isPrimary: boolean;
    readonly canReorder?: boolean;
    readonly signal?: AbortSignal;
    readonly onOpen: () => void;
    readonly onMoveUp?: () => void;
    readonly onMoveDown?: () => void;
    readonly onRefusal: (text: string | null) => void;
  }

  const {
    kind,
    rowId,
    label,
    status,
    isPrimary,
    canReorder = false,
    signal,
    onOpen,
    onMoveUp,
    onMoveDown,
    onRefusal
  }: Props = $props();

  const prefix = $derived(kind === 'run' ? 'queue-run' : 'queue-task');

  function showRemoveOutcome(outcome: TaskRemoveOutcome): void {
    if (outcome.status === 'declined') return;
    onRefusal(outcome.status === 'refused' ? removeRefusalText(outcome.reason) : null);
  }

  async function onRemoveClick(event: MouseEvent): Promise<void> {
    const el = event.currentTarget as HTMLElement | null;
    const wait = { ...(signal === undefined ? {} : { signal }), onLateOutcome: showRemoveOutcome };
    const outcome =
      kind === 'run'
        ? await confirmAndRemoveConnectedRun({ connectedRunId: rowId, label, status }, el, wait)
        : await confirmAndRemoveTask({ id: rowId, label, status }, el, wait);
    showRemoveOutcome(outcome);
  }
</script>

<SgMenu label="Actions for {label}" testid="{prefix}-menu-{rowId}">
  <button
    type="button"
    role="menuitem"
    data-testid="{prefix}-open-{rowId}"
    onclick={onOpen}
  ><svg class="i" aria-hidden="true"><use href="#i-open"></use></svg>Open</button>
  {#if kind === 'task' && canReorder}
    <hr />
    <button
      type="button"
      role="menuitem"
      data-testid="queue-task-reorder-up-{rowId}"
      onclick={() => onMoveUp?.()}
    ><svg class="i" aria-hidden="true"><use href="#i-up"></use></svg>Move up</button>
    <button
      type="button"
      role="menuitem"
      data-testid="queue-task-reorder-down-{rowId}"
      onclick={() => onMoveDown?.()}
    ><svg class="i" aria-hidden="true"><use href="#i-down"></use></svg>Move down</button>
  {/if}
  {#if isPrimary}
    <hr />
    <button
      type="button"
      role="menuitem"
      class="danger"
      data-testid="{prefix}-remove-{rowId}"
      onclick={onRemoveClick}
    ><svg class="i" aria-hidden="true"><use href="#i-trash"></use></svg>Remove from queue&hellip;</button>
  {/if}
</SgMenu>
