<script lang="ts">
  // Feature 065 (T040) — Scheduled-start indicator. Renders the countdown
  // for an `idle-pending` queue with `scheduledStartAt` set, and exposes
  // three FR-015 affordances: Cancel, Change, Start now.
  //
  // Cadence: subscribes to `nowFine` (1s tick) when `collapsed === false`,
  // `nowCoarse` (1min tick) otherwise. Both stores are derived from a
  // single host interval so SC-007 (max-60s lag) holds without a second
  // timer.
  //
  // Action routing (per T041):
  //   - Cancel    → CMD_START_QUEUE { startIntent: { cancel-schedule, operator-restart } }
  //   - Change    → opens an inline StartModeChooser in idle-pending-restart mode
  //   - Start now → CMD_START_QUEUE { startIntent: { now, operator-restart } }
  //
  // The component does NOT mount when `scheduledStartAt` is `null` or
  // `undefined` (e.g. the chooser committed `Start in 00:00` which collapses
  // to `startMode: 'now'` and never arms a timer; per Edge Cases line 121,
  // the indicator MUST NOT flash for a single render tick on that path).

  import { nowFine, nowCoarse } from '../lib/tick-store';
  import { postCommand } from '../lib/vscode-api';
  import { correlatedLifecycle, lifecycleMessage, lifecycleWait } from '../lib/lifecycle-control-ipc';
  import { CMD_START_QUEUE } from '../lib/messages';
  import StartModeChooser, { type StartQueueIntent } from './StartModeChooser.svelte';
  import { findQueueRuntime } from '../lib/queue-runtime-view';
  import { snapshotStore } from '../lib/snapshot-store.svelte';
  import { remoteLifecycleChangeStore } from '../lib/remote-lifecycle-change-store.svelte';

  interface Props {
    /** The queue whose schedule this is — named on every dispatch, so the host
     *  does not fall back to the default queue (hard rule 56). */
    readonly queueId: string;
    readonly scheduledStartAt: number;
    readonly collapsed?: boolean;
  }

  const { queueId, scheduledStartAt, collapsed = false }: Props = $props();

  // Subscribe to the appropriate tick stream. Svelte stores are auto-subscribed
  // by referencing `$nowFine` / `$nowCoarse` in derived state.
  const nowMs = $derived(collapsed ? $nowCoarse : $nowFine);

  const remainingMs = $derived(Math.max(0, scheduledStartAt - nowMs));

  const countdownText = $derived(formatCountdown(remainingMs, scheduledStartAt, nowMs));

  const resolvedFireTime = $derived(formatResolvedFireTime(scheduledStartAt));

  let showChooser = $state(false);

  // FR-019a — if the chooser is mounted (operator pressed Change) and this
  // queue's lifecycle transitions OUT of `idle-pending` (e.g. another window
  // committed a state change), silently unmount the chooser and surface the
  // "queue state changed elsewhere" notice. We don't dispatch any IPC.
  //
  // Read against `queueId`: `snapshot.queue` is the default queue's projection,
  // so on any other queue's panel this effect used to fire on a lifecycle the
  // operator was not looking at and pull the chooser out from under them.
  const queueLifecycleForChooser = $derived(
    findQueueRuntime(snapshotStore.snapshot, queueId)?.lifecycle ?? null
  );
  $effect(() => {
    if (
      showChooser &&
      queueLifecycleForChooser !== null &&
      queueLifecycleForChooser !== 'idle-pending'
    ) {
      showChooser = false;
      remoteLifecycleChangeStore.notifyChangedElsewhere(queueId);
    }
  });

  function pad(n: number): string {
    return n.toString().padStart(2, '0');
  }

  function formatCountdown(remaining: number, target: number, now: number): string {
    // Within an hour: show HH:MM:SS countdown (or MM:SS when collapsed).
    // Beyond an hour: show "starts at HH:MM today", "starts at HH:MM tomorrow",
    // or "starts at HH:MM" for later days (resolvedFireTime already shows the date).
    if (remaining < 60 * 60 * 1000) {
      const totalSec = Math.floor(remaining / 1000);
      const hh = Math.floor(totalSec / 3600);
      const mm = Math.floor((totalSec % 3600) / 60);
      const ss = totalSec % 60;
      return `starts in ${pad(hh)}:${pad(mm)}:${pad(ss)}`;
    }
    const targetDate = new Date(target);
    const nowDate = new Date(now);
    const time = `${pad(targetDate.getHours())}:${pad(targetDate.getMinutes())}`;
    const isToday =
      targetDate.getFullYear() === nowDate.getFullYear() &&
      targetDate.getMonth() === nowDate.getMonth() &&
      targetDate.getDate() === nowDate.getDate();
    if (isToday) return `starts at ${time} today`;
    const tomorrowDate = new Date(
      nowDate.getFullYear(),
      nowDate.getMonth(),
      nowDate.getDate() + 1
    );
    const isTomorrow =
      targetDate.getFullYear() === tomorrowDate.getFullYear() &&
      targetDate.getMonth() === tomorrowDate.getMonth() &&
      targetDate.getDate() === tomorrowDate.getDate();
    return isTomorrow ? `starts at ${time} tomorrow` : `starts at ${time}`;
  }

  function formatResolvedFireTime(target: number): string {
    const d = new Date(target);
    const yyyy = d.getFullYear();
    const mm = pad(d.getMonth() + 1);
    const dd = pad(d.getDate());
    return `${yyyy}-${mm}-${dd} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  // FR-R3-154 (T1646) — what the host answered about the last of these three
  // start intents, as one sentence, or `null` when it committed. All three
  // dispatch `CMD_START_QUEUE` with a `startIntent`, which is the branch of
  // `runStartQueueCommand` that reports a real outcome rather than the
  // documented asynchronous acceptance of a bare drain pass — so
  // `rejected-horizon` and `start-intent-no-change` are both reachable from
  // this surface, and neither reached a listener before.
  let startMessage = $state<string | null>(null);
  // FR-R4-F05 (O4, FR-024, FR-026) — a late answer replaces the interim text; unmounting aborts the wait.
  const lifetime = new AbortController();
  $effect(() => () => lifetime.abort());
  const wait = lifecycleWait(lifetime.signal, (message) => (startMessage = message));

  async function dispatchIntent(intent: StartQueueIntent): Promise<void> {
    startMessage = null;
    startMessage = lifecycleMessage(
      await correlatedLifecycle(
        CMD_START_QUEUE,
        { queueId, startIntent: intent },
        (correlationId, payload) => {
          postCommand(CMD_START_QUEUE, payload as never, { correlationId });
        },
        wait
      )
    );
  }

  function onCancel(): void {
    void dispatchIntent({ startMode: 'cancel-schedule', source: 'operator-restart' });
  }

  function onStartNow(): void {
    void dispatchIntent({ startMode: 'now', source: 'operator-restart' });
  }

  function onChange(): void {
    showChooser = true;
  }

  function onChooserCommit(intent: StartQueueIntent | null): void {
    showChooser = false;
    if (intent === null) return;
    // Chooser already emits a `StartQueueIntent` with
    // `source: 'operator-restart'` (T027 simplification — Feature 065).
    void dispatchIntent(intent);
  }
</script>

<!-- Drawn as one of the redesign's cards: when the queue starts in bold, the exact time beside
     it, then the actions, small, as its banners draw theirs. Start now is the primary one,
     the start the schedule is waiting for. -->
<div class="scheduled-start-indicator card" title={resolvedFireTime}>
  <div class="when">
    <span class="countdown" data-testid="scheduled-start-countdown">{countdownText}</span>
    <span class="small muted" data-testid="scheduled-start-fire-time">{resolvedFireTime}</span>
  </div>
  <div class="actions">
    <button
      type="button"
      class="btn btn-secondary btn-sm"
      data-testid="scheduled-start-cancel"
      onclick={onCancel}
    >
      Cancel
    </button>
    <button
      type="button"
      class="btn btn-secondary btn-sm"
      data-testid="scheduled-start-change"
      onclick={onChange}
    >
      Change
    </button>
    <button
      type="button"
      class="btn btn-primary btn-sm"
      data-testid="scheduled-start-now"
      onclick={onStartNow}
    >
      Start now
    </button>
  </div>

  {#if showChooser}
    <div class="chooser-host" data-testid="scheduled-start-chooser-host">
      <StartModeChooser onCommit={onChooserCommit} />
    </div>
  {/if}

  {#if startMessage !== null}
    <p class="start-message" role="alert" data-testid="scheduled-start-message">{startMessage}</p>
  {/if}
</div>

<style>
  .scheduled-start-indicator {
    display: flex;
    flex-direction: column;
    gap: var(--schegent-space-2);
    min-width: 0;
  }

  .when {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: var(--schegent-space-2);
  }

  .countdown {
    font-weight: 600;
    /* The seconds tick every second; even figures keep the line from shuffling. */
    font-variant-numeric: tabular-nums;
  }

  /* The line opens a sentence, so it starts with a capital, as the redesign's "Starts 14:30"
     does; the words themselves, which tests and the clock logic share, are unchanged. */
  .countdown::first-letter {
    text-transform: uppercase;
  }

  .actions {
    display: flex;
    flex-wrap: wrap;
    gap: var(--schegent-space-1-5);
  }

  /* The chooser opened by Change sits inside this card, under a rule of its own. */
  .chooser-host {
    margin-top: var(--schegent-space-1);
    padding-top: var(--schegent-space-3);
    border-top: 1px solid var(--schegent-border);
  }

  /* Colour matches `QueueDetailTier`'s `.refusal`. */
  .start-message {
    margin: 0;
    font-size: var(--schegent-text-secondary);
    color: var(--schegent-error-text);
  }
</style>
