/** Minimal row fields needed to decide whether a queue task is in flight. */
export interface QueueInFlightRowLike {
  readonly status: string;
  readonly paused?: { readonly pauseSource?: string } | undefined;
}

/**
 * BUG-002 (FR-008, FR-021, FR-022) / Round 10 L145 — single shared rule for
 * which Task a queue has in flight, used by both the host phase-log service
 * and the webview runtime view so the two cannot drift apart.
 *
 * An `in-flight` row, or a `paused` one whose in-flight binding the system
 * rate-limit pause kept (`paused.pauseSource === 'system-paused'`). An
 * operator pause clears the binding, so an operator-paused row is not in
 * flight.
 */
export function findQueueInFlightRow<T extends QueueInFlightRowLike>(
  tasks: readonly T[]
): T | null {
  return (
    tasks.find(
      (task) =>
        task.status === 'in-flight' ||
        (task.status === 'paused' && task.paused?.pauseSource === 'system-paused')
    ) ?? null
  );
}
