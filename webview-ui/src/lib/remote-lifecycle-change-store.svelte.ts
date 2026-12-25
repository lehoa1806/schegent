// Feature 065 (T049a) — shared, session-scoped flag signaling that the
// queue lifecycle transitioned out from under an open chooser surface
// (FR-019a). When set, `QueueIdlePendingPanel.svelte` surfaces a non-modal,
// dismissible notice prompting the operator to refresh. `ScheduledStartIndicator`
// and `QueueIdlePendingPanel` set it on silent close; the notice clears it on
// dismiss.
//
// This is a webview-local UI signal: it never persists across reloads
// and is independent of any host-state migration.

const state = $state<{ queueId: string | null }>({ queueId: null });

export const remoteLifecycleChangeStore = {
  get queueId(): string | null {
    return state.queueId;
  },
  isActiveFor(queueId: string): boolean {
    return state.queueId === queueId;
  },
  notifyChangedElsewhere(queueId: string): void {
    state.queueId = queueId;
  },
  dismiss(queueId?: string): void {
    if (queueId === undefined || state.queueId === queueId) {
      state.queueId = null;
    }
  }
};
