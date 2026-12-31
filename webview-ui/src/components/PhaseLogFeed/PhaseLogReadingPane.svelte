<script lang="ts">
  // Feature 020 T038 + T052 — entry list rendering pane. Owns the
  // scroll container, loading state, LIVE indicator, and the
  // auto-scroll-suppression heuristic with the "↓ N new entries"
  // affordance.
  //
  // Auto-scroll contract (T052):
  //   - Sticky-at-bottom heuristic: `scrollTop + clientHeight ≥
  //     scrollHeight - 16`. When sticky, new entries auto-scroll the
  //     list to the bottom on every rerender.
  //   - When the user scrolls up past the threshold, the pane
  //     "remembers" the user is not at the bottom; new entries arriving
  //     via rerender DO NOT cause auto-scroll. Instead, a clickable
  //     "↓ N new entries" affordance appears (testid:
  //     `phase-log-new-entries`). Clicking it scrolls to the bottom and
  //     dismisses the affordance.
  //
  // Truncation banner: when the host capped the iteration's entries
  // (a read of `PHASE_LOG_MAX_ENTRIES` rows, 500) the head was dropped; the
  // synthetic `truncated-head` entry already carries the dropped
  // count, so this component does NOT render a secondary banner.
  //
  // FR-R4-F08 (L6) — the live tail is windowed to the same 500 rows, so once it
  // is full `entries.length` stops moving while entries keep arriving. The
  // "new entries" count is therefore taken over what was RECEIVED: the marker's
  // dropped count plus the real entries.

  import type { PhaseLogDisplayEntry } from '../../../../src/services/phase-log/types';
  import PhaseLogEntry from './PhaseLogEntry.svelte';
  import MetadataStrip from './parts/MetadataStrip.svelte';
  import { detectMetadataLinesFromSummary } from '../../lib/activity-feed/detect-metadata-line';
  import type { MetadataLine } from '../../lib/activity-feed/types';
  import { hiddenEntryCount } from '../../lib/phase-log-window';

  interface Props {
    readonly entries: readonly PhaseLogDisplayEntry[];
    readonly loading: boolean;
    readonly skippedLines: number;
    readonly truncatedCount: number;
    readonly isLive?: boolean;
  }

  let {
    entries,
    loading,
    skippedLines,
    truncatedCount,
    isLive = false
  }: Props = $props();

  const metadataCache = new WeakMap<PhaseLogDisplayEntry, readonly MetadataLine[]>();

  function metadataLinesForEntry(e: PhaseLogDisplayEntry): readonly MetadataLine[] {
    const cached = metadataCache.get(e);
    if (cached !== undefined) return cached;
    const summary =
      e.kind === 'system' && typeof e.body.systemSummary === 'string'
        ? e.body.systemSummary
        : e.kind === 'result' && typeof e.body.resultSummary === 'string'
          ? e.body.resultSummary
          : null;
    const parsed = summary !== null ? detectMetadataLinesFromSummary(summary) : [];
    metadataCache.set(e, parsed);
    return parsed;
  }

  // Feature 029 T030 — aggregate metadata key=value tokens from
  // sanitized `system` / `result` entry summaries into a typed
  // MetadataLine[]. Latest-value-wins dedup is performed inside the
  // MetadataStrip component. The strip renders nothing when the array
  // is empty, so entries with no metadata cause no DOM addition.
  const metadataLines = $derived.by<readonly MetadataLine[]>(() => {
    const out: MetadataLine[] = [];
    for (const e of entries) {
      if (e.kind !== 'system' && e.kind !== 'result') continue;
      for (const line of metadataLinesForEntry(e)) {
        out.push(line);
      }
    }
    return out;
  });

  // Threshold in pixels for the sticky-at-bottom heuristic. Matches
  // the T052 contract: `scrollTop + clientHeight ≥ scrollHeight - 16`.
  const STICKY_THRESHOLD_PX = 16;

  let listEl = $state<HTMLElement | null>(null);
  let stickyAtBottom = $state(true);
  // Snapshot of `entries.length` taken at the moment the user
  // scrolled away from the bottom. Any new entries beyond this count
  // contribute to the "↓ N new entries" affordance label.
  let baselineCount = $state(0);
  // Reactive count of entries delivered since the user left the
  // bottom. Cleared when the user returns to the bottom (manually or
  // via the affordance click).
  let newEntryCount = $state(0);

  /** Entries received so far: those hidden behind the marker plus those in the list. */
  function receivedCount(list: readonly PhaseLogDisplayEntry[]): number {
    const marker = list.at(0)?.kind === 'truncated-head' ? 1 : 0;
    return hiddenEntryCount(list) + list.length - marker;
  }

  function isSticky(el: HTMLElement): boolean {
    return el.scrollTop + el.clientHeight >= el.scrollHeight - STICKY_THRESHOLD_PX;
  }

  function handleScroll(event: Event): void {
    const el = event.currentTarget as HTMLElement;
    const next = isSticky(el);
    if (next && !stickyAtBottom) {
      // User returned to the bottom — clear the affordance state.
      newEntryCount = 0;
    }
    if (!next && stickyAtBottom) {
      // User just scrolled up off the bottom — snapshot the current
      // entry count so subsequent rerenders compute a stable delta.
      baselineCount = receivedCount(entries);
    }
    stickyAtBottom = next;
  }

  function scrollToBottom(): void {
    const el = listEl;
    if (el === null) return;
    // jsdom marks scrollTop read-only on some element prototypes; the
    // affordance behavior is purely visual so swallow the assignment
    // error rather than crashing the component lifecycle.
    try {
      el.scrollTop = el.scrollHeight;
    } catch {
      /* jsdom test environment — non-fatal */
    }
    stickyAtBottom = true;
    newEntryCount = 0;
  }

  // Auto-scroll on rerender when sticky. Tracks `entries` so it
  // re-runs whenever the list grows. When NOT sticky, recompute the
  // "↓ N new entries" delta from the captured baseline.
  $effect(() => {
    const len = receivedCount(entries);
    const el = listEl;
    if (el === null) return;
    if (stickyAtBottom) {
      // Defer to after the DOM updates so scrollHeight reflects new
      // rows.
      queueMicrotask(() => {
        if (listEl === null) return;
        try {
          listEl.scrollTop = listEl.scrollHeight;
        } catch {
          /* jsdom test environment — non-fatal */
        }
      });
      // Keep the baseline up-to-date while at the bottom so a future
      // upward-scroll snapshot is correct.
      baselineCount = len;
    } else {
      const delta = Math.max(0, len - baselineCount);
      newEntryCount = delta;
    }
  });
</script>

<!-- Drawn as the redesign's log (`.log` on its run page): a framed monospace list, one entry a
     line. While the log tails, a status chip says so above it, worded as the redesign's chips. -->
<section class="pane" data-testid="phase-log-reading-pane">
  <header class="pane-header">
    {#if isLive}
      <span class="chip s-run live-indicator" data-testid="phase-log-live-indicator" aria-live="polite"><span class="dot" aria-hidden="true"></span>Live</span>
    {/if}
    {#if skippedLines > 0}
      <span class="warning" data-testid="phase-log-skipped">
        {skippedLines} malformed line{skippedLines === 1 ? '' : 's'} skipped
      </span>
    {/if}
    {#if truncatedCount > 0}
      <span class="warning" data-testid="phase-log-truncated-count">
        {truncatedCount} entries truncated
      </span>
    {/if}
  </header>
  <MetadataStrip lines={metadataLines} />
  {#if loading}
    <p class="loading" data-testid="phase-log-loading">Loading…</p>
  {:else if entries.length === 0}
    <!-- Empty-state cards are rendered by the parent feed (see
         PhaseLogEmptyStates.svelte). This pane shows nothing when
         entries are empty so the empty-state guidance can sit in its
         place. -->
    <div
      bind:this={listEl}
      class="entries"
      data-testid="phase-log-entry-list"
      onscroll={handleScroll}
    ></div>
  {:else}
    <ol
      bind:this={listEl}
      class="entries"
      data-testid="phase-log-entry-list"
      onscroll={handleScroll}
    >
      {#each entries as e (e.kind === 'truncated-head' ? 'truncated-head' : e)}
        <PhaseLogEntry entry={e} />
      {/each}
    </ol>
  {/if}
  {#if newEntryCount > 0 && !stickyAtBottom}
    <button
      type="button"
      class="btn btn-primary btn-sm new-entries"
      data-testid="phase-log-new-entries"
      onclick={scrollToBottom}
    >
      <svg class="i" aria-hidden="true"><use href="#i-chev"></use></svg>
      {newEntryCount} new entr{newEntryCount === 1 ? 'y' : 'ies'}
    </button>
  {/if}
</section>

<style>
  .pane {
    display: flex;
    flex-basis: 100%;
    min-width: 0;
    flex-direction: column;
    gap: var(--schegent-space-1-5);
    position: relative;
  }
  .pane-header {
    display: flex;
    flex-wrap: wrap;
    gap: var(--schegent-space-2);
    align-items: center;
    font-size: var(--schegent-text-caption);
  }
  /* Nothing to say: no row. */
  .pane-header:not(:has(*)) {
    display: none;
  }
  .live-indicator {
    align-self: center;
  }
  .warning,
  .loading {
    color: var(--schegent-muted-fg);
  }
  .loading {
    margin: 0;
    font-size: var(--schegent-text-secondary);
  }
  .entries {
    list-style: none;
    margin: 0;
    padding: 0;
    overflow-y: auto;
    /* The run page's tab panel scrolls, and this list caps its own height inside it and scrolls
       beyond that, so the sticky-at-bottom auto-scroll above has a scroller of its own to hold at
       the newest entry. */
    max-height: min(60vh, 480px);
    border: 1px solid var(--schegent-border);
    border-radius: var(--schegent-radius);
    background: var(--schegent-shell-bg);
    font-family: var(--schegent-mono-font);
    font-size: var(--schegent-text-secondary);
  }
  /* The empty list stays bound for the scroll logic but draws no frame; the feed's empty-state
     card stands in its place. */
  div.entries:empty {
    display: none;
  }
  /* Centred over the list's foot without a transform, so the shared press offset still applies. */
  .new-entries {
    position: absolute;
    bottom: var(--schegent-space-2);
    inset-inline: 0;
    width: fit-content;
    margin-inline: auto;
  }
</style>
