// FR-R6-F07 (FR-005) — the applied live-log cursor kept in webview state, so a
// recreated view resumes where the last one stopped.
//
// The record holds the selection the cursor belongs to, the cursor and the
// generation. Both are opaque host strings; no log content is kept. It is
// written beside the keys already in webview state, never over them, and a
// cursor is handed back only for the selection it was written for.

import type { PhaseLogSelection } from '../../../src/services/phase-log/types.js';
import { getWebviewState, setWebviewState } from './vscode-api';

const RESUME_KEY = 'liveLogResume';

export interface LiveLogResumeRecord {
  readonly selection: PhaseLogSelection;
  readonly cursor: string;
  readonly generation: string;
}

function isSelection(value: unknown): value is PhaseLogSelection {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Record<string, unknown>;
  const iteration = candidate.iterationN;
  return (
    typeof candidate.queueId === 'string' &&
    typeof candidate.taskId === 'string' &&
    typeof candidate.pipelineId === 'string' &&
    typeof candidate.phaseId === 'string' &&
    (iteration === null || typeof iteration === 'number')
  );
}

function isResumeRecord(value: unknown): value is LiveLogResumeRecord {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    isSelection(candidate.selection) &&
    typeof candidate.cursor === 'string' &&
    typeof candidate.generation === 'string'
  );
}

function sameSelection(a: PhaseLogSelection, b: PhaseLogSelection): boolean {
  return (
    a.queueId === b.queueId &&
    a.taskId === b.taskId &&
    a.pipelineId === b.pipelineId &&
    a.phaseId === b.phaseId &&
    a.iterationN === b.iterationN
  );
}

/** The persisted record, or null when there is none or it is not shaped as one. */
export function readLiveLogResume(): LiveLogResumeRecord | null {
  const state = getWebviewState<Record<string, unknown>>();
  const record = state?.[RESUME_KEY];
  return isResumeRecord(record) ? record : null;
}

/** The record's cursor when it was written for `selection`; otherwise null. */
export function resumeCursorFor(
  record: LiveLogResumeRecord | null,
  selection: PhaseLogSelection
): string | null {
  if (record === null) return null;
  return sameSelection(record.selection, selection) ? record.cursor : null;
}

/** Writes the record beside the keys already in webview state. */
export function writeLiveLogResume(record: LiveLogResumeRecord): void {
  const prior = getWebviewState<Record<string, unknown>>();
  setWebviewState({ ...(prior ?? {}), [RESUME_KEY]: record });
}

export const LIVE_LOG_RESUME_WRITE_INTERVAL_MS = 1000;

export interface LiveLogResumeWriter {
  schedule(record: LiveLogResumeRecord): void;
  flush(): void;
  resetWindow(): void;
}

/**
 * Round 10 L169 — persists the first live-log cursor immediately, then
 * throttles subsequent writes to at most once per `intervalMs` while
 * retaining the newest cursor for flush on tail stop or page hide.
 * Re-reads webview state at write time (via `writeLiveLogResume`) so
 * concurrent Builder state edits are never overwritten.
 */
export function createLiveLogResumeWriter(
  intervalMs = LIVE_LOG_RESUME_WRITE_INTERVAL_MS
): LiveLogResumeWriter {
  let lastWriteAt: number | null = null;
  let pending: LiveLogResumeRecord | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;

  function flushPending(): void {
    if (pending === null) return;
    const next = pending;
    pending = null;
    lastWriteAt = Date.now();
    writeLiveLogResume(next);
  }

  return {
    schedule(record) {
      const now = Date.now();
      if (lastWriteAt === null || (timer === null && now - lastWriteAt >= intervalMs)) {
        pending = null;
        lastWriteAt = now;
        writeLiveLogResume(record);
        return;
      }
      pending = record;
      if (timer === null) {
        const waitMs = Math.max(0, intervalMs - (now - lastWriteAt));
        timer = setTimeout(() => {
          timer = null;
          flushPending();
        }, waitMs);
      }
    },
    flush() {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      flushPending();
    },
    resetWindow() {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      flushPending();
      lastWriteAt = null;
    }
  };
}
