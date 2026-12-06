import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OUTCOME_NOT_YET_KNOWN_TEXT } from '../boundary-refusal-text';
import { disposeIntentLedger } from '../intent-ledger';
import { CMD_ACK, CMD_REMOVE_CONNECTED_RUN, CMD_REMOVE_QUEUE_ITEM } from '../messages';
import { snapshotStore } from '../snapshot-store.svelte';
import {
  confirmAndRemoveConnectedRun,
  confirmAndRemoveTask,
  removeRefusalText,
  resolveConnectedRunRemoveTarget
} from '../task-remove-ipc';
import type { ConnectedRunProjection, QueueItem } from '../snapshot-types';
import { useConfirm } from '../use-confirm';

const postCommandSpy = vi.fn((...args: readonly unknown[]) => ({
  correlationId: (args[2] as { correlationId?: string } | undefined)?.correlationId ?? 'corr-fallback'
}));

vi.mock('../vscode-api', () => ({
  postCommand: (...args: unknown[]) => postCommandSpy(...args),
  onHostMessage: () => () => {},
  getWebviewState: () => undefined,
  setWebviewState: () => {}
}));

vi.mock('../use-confirm', () => ({
  useConfirm: vi.fn(async () => true)
}));

beforeEach(() => {
  vi.useFakeTimers();
  postCommandSpy.mockClear();
  vi.mocked(useConfirm).mockReset();
  vi.mocked(useConfirm).mockResolvedValue(true);
});

afterEach(() => {
  disposeIntentLedger();
  vi.useRealTimers();
});

describe('task-remove-ipc (BUG-001, T037)', () => {
  it('returns declined and posts nothing when useConfirm cancels standalone or connected-run removal', async () => {
    vi.mocked(useConfirm).mockResolvedValueOnce(false);
    expect(await confirmAndRemoveTask({ id: 't-1', label: 'Task 1', status: 'pending' })).toEqual({
      status: 'declined'
    });

    vi.mocked(useConfirm).mockResolvedValueOnce(false);
    expect(
      await confirmAndRemoveConnectedRun({
        connectedRunId: 'cr-1',
        label: 'Release WF',
        status: 'in-flight'
      })
    ).toEqual({ status: 'declined' });

    expect(postCommandSpy).not.toHaveBeenCalled();
  });

  it('sends confirmed CMD_REMOVE_QUEUE_ITEM and resolves accepted/refused outcomes', async () => {
    const pending = confirmAndRemoveTask({ id: 't-1', label: 'Task 1', status: 'failed' });
    await vi.waitFor(() => expect(postCommandSpy).toHaveBeenCalledTimes(1));
    expect(postCommandSpy).toHaveBeenCalledWith(
      CMD_REMOVE_QUEUE_ITEM,
      { id: 't-1', confirmed: true },
      expect.objectContaining({ correlationId: expect.any(String) })
    );

    const corrId = (postCommandSpy.mock.results[0]?.value as { correlationId: string }).correlationId;
    snapshotStore.apply({ type: CMD_ACK, correlationId: corrId, status: 'accepted' } as never);
    expect(await pending).toEqual({ status: 'removed' });
  });

  it('sends confirmed CMD_REMOVE_CONNECTED_RUN, reports timeout as not-yet-known, and relays late outcomes', async () => {
    const lateSpy = vi.fn();
    const pending = confirmAndRemoveConnectedRun(
      { connectedRunId: 'cr-9', label: 'Ship it', status: 'paused' },
      null,
      { onLateOutcome: lateSpy }
    );
    await vi.waitFor(() => expect(postCommandSpy).toHaveBeenCalledTimes(1));
    expect(postCommandSpy).toHaveBeenCalledWith(
      CMD_REMOVE_CONNECTED_RUN,
      { connectedRunId: 'cr-9', confirmed: true },
      expect.objectContaining({ correlationId: expect.any(String) })
    );

    vi.advanceTimersByTime(5_100);
    const outcome = await pending;
    expect(outcome).toEqual({ status: 'refused', reason: 'timeout' });
    expect(removeRefusalText(outcome.status === 'refused' ? outcome.reason : '')).toBe(
      OUTCOME_NOT_YET_KNOWN_TEXT
    );

    const corrId = (postCommandSpy.mock.results[0]?.value as { correlationId: string }).correlationId;
    snapshotStore.apply({
      type: CMD_ACK,
      correlationId: corrId,
      status: 'rejected',
      reason: 'run-cancel-not-committed'
    } as never);
    expect(lateSpy).toHaveBeenCalledWith({ status: 'refused', reason: 'run-cancel-not-committed' });
  });

  it('humanizes connected-run and task refusal codes without echoing raw codes', () => {
    expect(removeRefusalText('unknown-connected-run-id')).toMatch(/workflow run no longer exists/i);
    expect(removeRefusalText('run-cancel-not-committed')).toMatch(/cancellation was not committed/i);
    expect(removeRefusalText('unknown-task-id')).toMatch(/task no longer exists/i);
    expect(removeRefusalText('queue-ops-unavailable')).toMatch(/unavailable/i);
  });

  it('resolves connected-run removal target from member rows or falls back to workflowId and status', () => {
    const run: ConnectedRunProjection = {
      connectedRunId: 'cr-2',
      workflowId: 'wf-deploy',
      revision: 1,
      hydrating: false,
      status: 'paused',
      nodes: [
        {
          nodeId: 'n1',
          pipelineId: 'p1',
          state: 'in-flight',
          actions: [],
          attemptCount: 1,
          latestQueueItemId: 'm1'
        }
      ]
    };
    const member: QueueItem = {
      id: 'm1',
      label: 'Deploy v2',
      enqueuedAt: '2026-08-12T00:00:00.000Z',
      startedAt: null,
      updatedAt: '2026-08-12T00:00:00.000Z',
      completedAt: null,
      status: 'in-flight',
      retryCount: 0,
      lastErrorSummary: null,
      pausedReason: null,
      currentPhase: null,
      position: 0,
      phaseProgress: null
    };

    expect(resolveConnectedRunRemoveTarget(run, [member])).toMatchObject({
      connectedRunId: 'cr-2',
      status: 'in-flight'
    });
    expect(resolveConnectedRunRemoveTarget(run, [])).toEqual({
      connectedRunId: 'cr-2',
      label: 'wf-deploy',
      status: 'paused'
    });
  });
});

