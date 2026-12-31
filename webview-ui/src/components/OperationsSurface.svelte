<script lang="ts">
  // Feature 092 (T112, T113, T115, FR-058..FR-062, FR-065) — the `operations`
  // route's owner, and the only thing that holds a `DashboardLocation`.
  //
  // `App.svelte` routes here for Queues. Queue detail owns task composition,
  // and task detail owns execution monitoring; neither needs a navigation peer.
  //
  // Two things are owned here and nowhere else:
  //
  //   * **Resolution** (FR-062). A location is operator state and the snapshot
  //     is host state, so a destination can stop existing between one snapshot
  //     and the next — a queue deleted, a Run swept from history. Rather than
  //     mutating the location when that happens, the rendered tier is *derived*
  //     from both: `resolveLocation` walks up to the nearest surviving tier and
  //     says why. Deriving rather than correcting means there is no
  //     write-during-update, and a destination that comes back — a snapshot that
  //     briefly omitted a queue — resolves again on its own.
  //
  //   * **Position** (FR-060, SC-007). One scroll container for all three tiers,
  //     with the offset remembered per location key, so walking back lands where
  //     the operator was rather than at the top. The selection they left behind
  //     is passed back down the same way; the tiers reflect it and store none of
  //     it themselves.
  //
  // Every tier is handed `isPrimary` from the snapshot root (FR-065) and offers
  // no mutating control without it. Travel stays available in a non-primary
  // window — reading is not a mutation.

  import QueuesTier from './drilldown/QueuesTier.svelte';
  import { findQueueRuntime } from '../lib/queue-runtime-view';
  import {
    DEFAULT_DASHBOARD_LOCATION,
    parentLocation,
    queueDetailLocation,
    runDetailLocation,
    type DashboardLocation
  } from '../lib/dashboard-routes';
  import type { WorkflowSnapshot } from '../lib/snapshot-types';

  interface Props {
    snapshot: WorkflowSnapshot;
  }

  const { snapshot }: Props = $props();

  // Tier 1 is what `operations` lands on, and `operations` is the one route
  // `App.svelte` does not lazy-load — so anything tier 2 and tier 3 import would
  // otherwise sit in the startup graph for an operator who never descends.
  // Between them they pull in tier 2's own row-list and controls machinery and
  // the `WorkflowRun` topology view tier 3 mounts, which is most of this
  // surface's weight; loading them on descent keeps the startup cost to the
  // tier actually shown, the same bargain `routeLoaders` in `App.svelte` makes
  // for the non-default routes. The promises are cached per tier so
  // re-rendering a location does not remount it.
  type QueueDetailTierComponent = typeof import('./drilldown/QueueDetailTier.svelte').default;
  type RunDetailTierComponent = typeof import('./drilldown/RunDetailTier.svelte').default;

  let queueDetailTier: Promise<QueueDetailTierComponent> | null = null;
  let runDetailTier: Promise<RunDetailTierComponent> | null = null;

  function loadQueueDetailTier(): Promise<QueueDetailTierComponent> {
    queueDetailTier ??= import('./drilldown/QueueDetailTier.svelte').then((m) => m.default);
    return queueDetailTier;
  }

  function loadRunDetailTier(): Promise<RunDetailTierComponent> {
    runDetailTier ??= import('./drilldown/RunDetailTier.svelte').then((m) => m.default);
    return runDetailTier;
  }

  interface ResolvedLocation {
    readonly location: DashboardLocation;
    /** Why the operator is not where they asked to be, or null when they are. */
    readonly notice: string | null;
  }

  function resolveLocation(
    current: DashboardLocation,
    state: WorkflowSnapshot
  ): ResolvedLocation {
    if (current.route === 'queues') return { location: current, notice: null };

    const runtime = findQueueRuntime(state, current.queueId);
    if (runtime === null) {
      return {
        location: DEFAULT_DASHBOARD_LOCATION,
        notice: 'That queue is no longer available.'
      };
    }
    if (current.route === 'queue-detail') return { location: current, notice: null };

    // A Run is addressed either as a connected run's aggregate or as one of the
    // queue's own Tasks — the same two things tier 3 renders from, asked here so
    // the fallback happens before the tier has to report an empty view.
    const exists =
      runtime.tasks.some((task) => task.id === current.runId) ||
      (state.connectedRuns ?? []).some((run) => run.connectedRunId === current.runId);
    return exists
      ? { location: current, notice: null }
      : {
          location: queueDetailLocation(current.queueId),
          notice: `That run is no longer on ${runtime.name}.`
        };
  }

  let location = $state<DashboardLocation>(DEFAULT_DASHBOARD_LOCATION);
  const resolved = $derived(resolveLocation(location, snapshot));

  // The selection each tier is showing, remembered across a descent so the tier
  // still marks it when the operator walks back up.
  let selectedQueueId = $state<string | null>(null);
  let selectedRunId = $state<string | null>(null);

  let scroller = $state<HTMLElement | undefined>(undefined);
  // Deliberately not reactive: the offsets are read only when a location changes
  // and a scroll event that re-rendered every tier would be its own defect.
  const offsets: Partial<Record<string, number>> = Object.create(null) as Partial<
    Record<string, number>
  >;

  function locationKey(value: DashboardLocation): string {
    switch (value.route) {
      case 'queues':
        return 'queues';
      case 'queue-detail':
        return `queue-detail:${value.queueId}`;
      case 'run-detail':
        return `run-detail:${value.queueId}:${value.runId}:${value.parentRunId ?? ''}`;
    }
  }

  // Round 10 M093 — derive a primitive key so snapshot updates on the same
  // location never re-trigger scroll restoration, and restore only after the
  // lazily loaded tier itself has mounted into the DOM.
  const activeLocationKey = $derived(locationKey(resolved.location));
  let lastRestoredKey: string | null = null;
  let mountedLocationKey: string | null = null;

  function rememberOffset(): void {
    if (scroller === undefined || mountedLocationKey !== activeLocationKey) return;
    offsets[activeLocationKey] = scroller.scrollTop;
  }

  function onTierMounted(node: HTMLElement, key: string) {
    let currentKey = key;
    const restore = (targetKey: string): void => {
      mountedLocationKey = targetKey;
      if (lastRestoredKey === targetKey) return;
      lastRestoredKey = targetKey;
      const container =
        scroller ?? (node.closest('[data-testid="operations-scroll"]') as HTMLElement | null);
      if (container !== null) container.scrollTop = offsets[targetKey] ?? 0;
    };
    restore(currentKey);
    return {
      update(nextKey: string): void {
        currentKey = nextKey;
        restore(currentKey);
      },
      destroy(): void {
        if (mountedLocationKey === currentKey) mountedLocationKey = null;
      }
    };
  }

  // Feature 265 BUG-001 (FR-009): the topology row a member Task was opened
  // from, so Back to the run puts focus where the operator left it.
  let memberReturnKey: string | null = null;
  let returnFocusKey = $state<string | null>(null);

  function openQueue(queueId: string): void {
    returnFocusKey = null;
    selectedQueueId = queueId;
    location = queueDetailLocation(queueId);
  }

  /**
   * Opens a Run from Queue Detail, or a member Task from a Workflow run's
   * topology (BUG-001). The member route keeps Queue Detail's selection on the
   * run, so walking back marks the run's row, not a Task it collapses.
   */
  function openRun(runId: string, returnKey?: string): void {
    const current = resolved.location;
    returnFocusKey = null;
    if (current.route === 'queue-detail') {
      selectedRunId = runId;
      location = runDetailLocation(current.queueId, runId);
      return;
    }
    if (current.route !== 'run-detail' || current.parentRunId !== undefined) return;
    memberReturnKey = returnKey ?? null;
    location = runDetailLocation(current.queueId, runId, current.runId);
  }

  function goBack(): void {
    const current = resolved.location;
    returnFocusKey = current.route === 'run-detail' && current.parentRunId !== undefined ? memberReturnKey : null;
    location = parentLocation(current);
  }
</script>

<!-- `.page` is the redesign's scrolling page: its padding and overflow, so a tier draws no frame of
     its own and every tier sits at the same edges. -->
<div
  class="operations-surface page"
  data-testid="operations-scroll"
  bind:this={scroller}
  onscroll={rememberOffset}
>
  {#if resolved.notice !== null}
    <p class="fallback-notice attn warn" data-testid="operations-fallback-notice" role="status">
      {resolved.notice}
    </p>
  {/if}

  {#if resolved.location.route === 'queues'}
    <QueuesTier
      queues={snapshot.queues ?? []}
      isPrimary={snapshot.isPrimary}
      {selectedQueueId}
      onSelectQueue={openQueue}
    />
    <span class="tier-sentinel" aria-hidden="true" use:onTierMounted={activeLocationKey}></span>
  {:else if resolved.location.route === 'queue-detail'}
    {@const queueId = resolved.location.queueId}
    {#await loadQueueDetailTier()}
      <p class="tier-loading" data-testid="operations-tier-loading" role="status">Opening…</p>
    {:then QueueDetailTier}
      <QueueDetailTier
        {snapshot}
        {queueId}
        isPrimary={snapshot.isPrimary}
        {selectedRunId}
        onBack={goBack}
        onSelectRun={openRun}
      />
      <span class="tier-sentinel" aria-hidden="true" use:onTierMounted={activeLocationKey}></span>
    {:catch}
      <p class="tier-error" data-testid="operations-tier-error" role="alert">
        That view could not be loaded. Reload the dashboard to try again.
      </p>
    {/await}
  {:else}
    {@const queueId = resolved.location.queueId}
    {@const runId = resolved.location.runId}
    {@const parentRunId = resolved.location.parentRunId}
    {#await loadRunDetailTier()}
      <p class="tier-loading" data-testid="operations-tier-loading" role="status">Opening…</p>
    {:then RunDetailTier}
      <!-- Keyed so a run and its member Task never share a tier instance: each
           opens on its own Log tab and focus (BUG-001). -->
      {#key activeLocationKey}
        <RunDetailTier
          {snapshot}
          {queueId}
          {runId}
          {parentRunId}
          isPrimary={snapshot.isPrimary}
          onBack={goBack}
          onOpenTask={openRun}
          {returnFocusKey}
        />
        <span class="tier-sentinel" aria-hidden="true" use:onTierMounted={activeLocationKey}></span>
      {/key}
    {:catch}
      <p class="tier-error" data-testid="operations-tier-error" role="alert">
        That view could not be loaded. Reload the dashboard to try again.
      </p>
    {/await}
  {/if}
</div>

<style>
  .operations-surface {
    display: flex;
    flex: 1;
    flex-direction: column;
    min-width: 0;
    min-height: 0;
    height: 100%;
    overflow-y: auto;
  }

  .fallback-notice {
    margin-top: 0;
  }

  /* While queue detail splits into its page and the add-task drawer, the split is the page:
     each half scrolls on its own and the drawer runs to the edges, as the redesign draws it,
     so the surface stops padding and scrolling. */
  .operations-surface:has(> :global(.page-split)) {
    padding: 0;
    overflow: hidden;
  }

  .operations-surface:has(> :global(.page-split)) > .fallback-notice {
    margin: var(--schegent-space-4) var(--schegent-space-4-5) 0;
  }

  .tier-sentinel {
    display: none;
  }

  .tier-loading,
  .tier-error {
    margin: 0;
    font-size: var(--schegent-text-secondary);
    color: var(--schegent-muted-fg);
  }

  .tier-error {
    color: var(--schegent-status-error-text);
  }
</style>
