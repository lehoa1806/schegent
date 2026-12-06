// Feature 097 BUG-001 (T037; FR-019, FR-020, Hard Rule 30) — confirmation-gated,
// intent-ledger-correlated webview helpers for removing a standalone Task or an
// entire connected Workflow run from a queue.
//
// Each destructive dispatch sits inside the same function body as its
// `useConfirm('queue.remove-item', ...)` gate so both runtime semantics and the
// enclosing-block static scan in `tests/lint/destructive-actions.lint.test.ts`
// agree.

import { OUTCOME_NOT_YET_KNOWN_TEXT, boundaryRefusalText } from './boundary-refusal-text';
import { sendIntent, type IntentWaitOptions } from './intent-ledger';
import { CMD_REMOVE_CONNECTED_RUN, CMD_REMOVE_QUEUE_ITEM } from './messages';
import { buildQueueRunRows } from './queue-run-rows';
import type { AckResult } from './snapshot-store.svelte';
import type { ConnectedRunProjection, QueueItem, QueueItemStatus } from './snapshot-types';
import { useConfirm } from './use-confirm';
import { postCommand } from './vscode-api';

const REMOVE_TIMEOUT_MS = 5_000;

export type TaskRemoveOutcome =
  | { readonly status: 'removed' }
  | { readonly status: 'declined' }
  | { readonly status: 'refused'; readonly reason: string };

export interface StandaloneTaskRemoveTarget {
  readonly id: string;
  readonly label: string;
  readonly status: QueueItemStatus;
}

export interface ConnectedRunRemoveTarget {
  readonly connectedRunId: string;
  readonly label: string;
  readonly status: QueueItemStatus;
}

function toRemoveOutcome(ack: AckResult): TaskRemoveOutcome {
  return ack.status === 'accepted'
    ? { status: 'removed' }
    : { status: 'refused', reason: ack.reason ?? 'rejected' };
}

export async function confirmAndRemoveTask(
  target: StandaloneTaskRemoveTarget,
  originatingElement: HTMLElement | null = null,
  wait: IntentWaitOptions<TaskRemoveOutcome> = {}
): Promise<TaskRemoveOutcome> {
  const confirmed = await useConfirm('queue.remove-item', {
    originatingElement,
    context: { taskTitle: target.label, status: target.status }
  });
  if (!confirmed) return { status: 'declined' };

  const { onLateOutcome } = wait;
  const result = await sendIntent({
    type: CMD_REMOVE_QUEUE_ITEM,
    payload: { id: target.id, confirmed: true as const },
    post: (correlationId, payload) => {
      postCommand(CMD_REMOVE_QUEUE_ITEM, payload, { correlationId });
    },
    timeoutMs: REMOVE_TIMEOUT_MS,
    ...(wait.signal === undefined ? {} : { signal: wait.signal }),
    ...(onLateOutcome === undefined
      ? {}
      : { onLateOutcome: (ack: AckResult) => onLateOutcome(toRemoveOutcome(ack)) })
  });
  return result.kind === 'ack' ? toRemoveOutcome(result.ack) : { status: 'refused', reason: 'timeout' };
}

export async function confirmAndRemoveConnectedRun(
  target: ConnectedRunRemoveTarget,
  originatingElement: HTMLElement | null = null,
  wait: IntentWaitOptions<TaskRemoveOutcome> = {}
): Promise<TaskRemoveOutcome> {
  const confirmed = await useConfirm('queue.remove-item', {
    originatingElement,
    context: { taskTitle: target.label, status: target.status }
  });
  if (!confirmed) return { status: 'declined' };

  const { onLateOutcome } = wait;
  const result = await sendIntent({
    type: CMD_REMOVE_CONNECTED_RUN,
    payload: { connectedRunId: target.connectedRunId, confirmed: true as const },
    post: (correlationId, payload) => {
      postCommand(CMD_REMOVE_CONNECTED_RUN, payload, { correlationId });
    },
    timeoutMs: REMOVE_TIMEOUT_MS,
    ...(wait.signal === undefined ? {} : { signal: wait.signal }),
    ...(onLateOutcome === undefined
      ? {}
      : { onLateOutcome: (ack: AckResult) => onLateOutcome(toRemoveOutcome(ack)) })
  });
  return result.kind === 'ack' ? toRemoveOutcome(result.ack) : { status: 'refused', reason: 'timeout' };
}

export function removeRefusalText(reason: string): string {
  switch (reason) {
    case 'timeout':
      return OUTCOME_NOT_YET_KNOWN_TEXT;
    case 'unknown-task-id':
    case 'not-found':
      return 'Cannot remove: task no longer exists.';
    case 'unknown-connected-run-id':
      return 'Cannot remove: Workflow run no longer exists.';
    case 'run-cancel-not-committed':
      return 'Cannot remove: active run cancellation was not committed. Try again.';
    case 'task-not-in-pending-state':
      return 'Cannot remove: task is no longer pending.';
    case 'missing-confirmation':
      return 'Cannot remove: deletion was not confirmed.';
    case 'queue-ops-unavailable':
      return 'Cannot remove: queue operations are unavailable.';
    default:
      return `Cannot remove. ${boundaryRefusalText(reason)}`;
  }
}

function mapConnectedStatus(status: string | undefined): QueueItemStatus {
  switch (status) {
    case 'in-flight':
    case 'paused':
    case 'completed':
    case 'failed':
    case 'canceled':
    case 'pending':
      return status;
    default:
      return 'pending';
  }
}

/**
 * Resolve confirmation context (`label`, `status`) for a connected Workflow run
 * using the same `buildQueueRunRows` projection as Tier 2 so Tier 2 and Tier 3
 * present identical confirmation copy.
 */
export function resolveConnectedRunRemoveTarget(
  connectedRun: ConnectedRunProjection,
  tasks: readonly QueueItem[]
): ConnectedRunRemoveTarget {
  const row = buildQueueRunRows(tasks, [connectedRun]).rows.find(
    (candidate) => candidate.connectedRunId === connectedRun.connectedRunId
  );
  if (row !== undefined) {
    return {
      connectedRunId: row.connectedRunId,
      label: row.label,
      status: row.status
    };
  }
  return {
    connectedRunId: connectedRun.connectedRunId,
    label: connectedRun.workflowId,
    status: mapConnectedStatus(connectedRun.status)
  };
}
