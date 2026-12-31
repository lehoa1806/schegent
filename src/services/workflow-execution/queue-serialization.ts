/**
 * Feature 350 (`FR-R10-08` `S02`) — shared per-queue FIFO async serialization map.
 *
 * Ensures `ControlCommandService` (`executeControlCommand`, `redirectLegacyRetryPhase`)
 * and `WorkflowControlService` (`executeCommand`, `completeNodeAttemptSerialized`)
 * serialize on the exact same per-`queueId` promise chain so `Try now` dispatches and
 * terminal leaf settlements never race across separate lock tables.
 *
 * Zero `vscode` imports (docs/hard-rules.md rule 13).
 */

const sharedQueueTails = new Map<string, Promise<unknown>>();

export function serializeOnWorkflowQueue<T>(
  queueId: string,
  fn: () => Promise<T>
): Promise<T> {
  const prev = sharedQueueTails.get(queueId) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  const tracked = next.then(
    () => undefined,
    () => undefined
  );
  sharedQueueTails.set(queueId, tracked);
  void tracked.finally(() => {
    if (sharedQueueTails.get(queueId) === tracked) {
      sharedQueueTails.delete(queueId);
    }
  });
  return next;
}
