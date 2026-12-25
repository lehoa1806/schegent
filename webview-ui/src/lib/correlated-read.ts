// Round 10 M124 — shared hardened ack-correlation primitive for read-only
// (and non-ledger correlated) webview IPC helpers.
//
// Each caller passes its own `post: () => string` callback so every command
// family keeps its sole `postCommand(CMD_...)` call site and response validator
// inside its own module.

import { untrack } from 'svelte';
import { snapshotStore } from './snapshot-store.svelte';

export const DEFAULT_CORRELATED_READ_TIMEOUT_MS = 5_000;

export interface CorrelatedReadAck {
  readonly status: 'accepted' | 'rejected';
  readonly reason?: string;
  readonly result?: unknown;
}

export interface CorrelatedReadOptions {
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export function correlatedRead<T>(
  post: () => string,
  project: (ack: CorrelatedReadAck) => T,
  onTimeout: T,
  options?: CorrelatedReadOptions
): Promise<T> {
  const timeoutMs = options?.timeoutMs ?? DEFAULT_CORRELATED_READ_TIMEOUT_MS;
  const signal = options?.signal;
  if (signal?.aborted) {
    return Promise.resolve(onTimeout);
  }
  return new Promise<T>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let unsubscribe: (() => void) | null = null;
    let correlationId: string | null = null;

    const onAbort = (): void => {
      finalise(onTimeout);
    };

    const finalise = (result: T): void => {
      if (settled) return;
      settled = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (signal !== undefined) {
        signal.removeEventListener('abort', onAbort);
      }
      if (unsubscribe !== null) {
        try {
          unsubscribe();
        } catch {
          // one-shot listener errors must not leak
        }
        unsubscribe = null;
      }
      if (correlationId !== null) {
        snapshotStore.clearPending(correlationId);
        correlationId = null;
      }
      resolve(result);
    };

    if (signal !== undefined) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    try {
      untrack(() => {
        correlationId = post();
        snapshotStore.markPending(correlationId);
        unsubscribe = snapshotStore.onceAck(correlationId, (ack) => {
          try {
            finalise(project(ack));
          } catch {
            finalise(onTimeout);
          }
        });
      });
    } catch {
      finalise(onTimeout);
      return;
    }

    timer = setTimeout(() => {
      finalise(onTimeout);
    }, timeoutMs);
  });
}
