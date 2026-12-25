import { describe, expect, it } from 'vitest';
import { deriveOperatorHealth } from '../derive-operator-health';
import type { QueueItem, WorkflowSnapshot } from '../snapshot-types';
import { foldLegacyRun, type LegacyRunFields } from './queue-runtime-fixture';

function item(overrides: Partial<QueueItem>): QueueItem {
  return {
    id: overrides.id ?? 'task-1',
    label: overrides.label ?? 'Task',
    enqueuedAt: '2026-05-10T00:00:00.000Z',
    startedAt: null,
    updatedAt: '2026-05-10T00:00:00.000Z',
    completedAt: null,
    status: overrides.status ?? 'pending',
    retryCount: overrides.retryCount ?? 0,
    lastErrorSummary: null,
    pausedReason: null,
    currentPhase: null,
    position: 0,
    phaseProgress: null
  };
}

function snapshot(overrides: Partial<WorkflowSnapshot> & LegacyRunFields = {}): WorkflowSnapshot {
  const { status, activeFeature, phases, liveActivity, workflowElapsedMs, delayedRetry, ...rest } =
    overrides;
  return {
    schemaVersion: 4,
    isPrimary: true,
    // Feature 092 — the v3 root run singulars now hang off the queue that owns
    // the Run. `foldLegacyRun` performs that fold, so the call sites below keep
    // their v3 wording.
    queues: foldLegacyRun({
      status: status ?? 'idle',
      activeFeature: activeFeature ?? null,
      phases: phases ?? [],
      liveActivity: liveActivity ?? ({
      summary: null,
      category: null,
      lastEventAt: null,
      freshness: 'idle',
      staleSeconds: null
      }),
      workflowElapsedMs: workflowElapsedMs ?? null,
      delayedRetry
    }),
    queue: {
      orderedItems: [],
      inFlight: null,
      pending: [],
      recent: [],
      paused: false
    },
    auditTail: [],
    monitor: null,
    history: [],
    producedAt: '2026-05-10T00:00:00.000Z',
    ...rest
  } as unknown as WorkflowSnapshot;
}

describe('deriveOperatorHealth', () => {
  it('returns ok for an idle clean snapshot', () => {
    expect(deriveOperatorHealth(snapshot())).toMatchObject({
      level: 'ok',
      label: 'health ok'
    });
  });

  it('prioritizes stalled activity over queue counts', () => {
    expect(
      deriveOperatorHealth(snapshot({
        liveActivity: {
          summary: 'old',
          category: 'warning',
          lastEventAt: '2026-05-10T00:00:00.000Z',
          freshness: 'stalled',
          staleSeconds: 120
        },
        queue: {
          orderedItems: [],
          inFlight: null,
          pending: [],
          recent: [item({ status: 'failed' })],
          paused: false
        }
      }))
    ).toMatchObject({ level: 'blocked', label: 'activity stalled' });
  });

  // FR-R3-208 (T1894): a holding Run is not a stalled one, so it does not block the health.
  it('does not read holding activity as blocked or stalled (OH1)', () => {
    const health = deriveOperatorHealth(snapshot({
      liveActivity: {
        summary: 'old',
        category: 'warning',
        lastEventAt: '2026-05-10T00:00:00.000Z',
        freshness: 'holding',
        staleSeconds: 120
      },
      queue: {
        orderedItems: [],
        inFlight: null,
        pending: [],
        recent: [],
        paused: false
      }
    }));
    expect(health.level).not.toBe('blocked');
    expect(health.label).not.toBe('activity stalled');
  });

  it('surfaces scheduled delayed retries', () => {
    expect(
      deriveOperatorHealth(snapshot({
        delayedRetry: {
          pendingRetryAt: '2026-05-10T00:05:00.000Z',
          pendingRetryCause: 'rate_limit',
          delayedRetryCount: 2
        }
      }))
    ).toMatchObject({
      level: 'attention',
      label: 'rate-limit retry',
      title: 'Retry 2/5 scheduled for 2026-05-10T00:05:00.000Z'
    });
  });

  it('uses the configured effectiveLimits.retryCap in the delayed-retry tooltip (M043)', () => {
    const snap = snapshot({
      delayedRetry: {
        pendingRetryAt: '2026-05-10T00:05:00.000Z',
        pendingRetryCause: 'transient_error',
        delayedRetryCount: 2
      }
    });
    const withCap = {
      ...snap,
      queues: snap.queues.map((rt) =>
        rt.inFlightRun
          ? {
              ...rt,
              inFlightRun: {
                ...rt.inFlightRun,
                effectiveLimits: {
                  iterationCap: { value: 10, origin: 'default' as const },
                  idleTimeoutSeconds: { value: 900, origin: 'default' as const },
                  maxDurationSeconds: { value: 21600, origin: 'default' as const },
                  retryCap: { value: 3, origin: 'workspace' as const },
                  onRetryCap: { value: 'fail' as const, origin: 'default' as const },
                  unchangedComparisons: { value: 0, origin: 'default' as const, state: 'off' as const },
                  spend: { kind: 'none' as const }
                }
              }
            }
          : rt
      )
    } as unknown as WorkflowSnapshot;

    expect(deriveOperatorHealth(withCap)).toMatchObject({
      level: 'attention',
      label: 'retry scheduled',
      title: 'Retry 2/3 scheduled for 2026-05-10T00:05:00.000Z'
    });
  });

  it('prioritizes required audit unavailability over workflow state', () => {
    expect(deriveOperatorHealth(snapshot({
      evidenceHealth: {
        overall: 'unavailable',
        audit: {
          status: 'unavailable',
          continuationPolicy: 'fail-closed',
          failureCount: 1,
          lastFailureAt: '2026-08-01T00:00:00.000Z',
          cause: 'disk-full'
        },
        rawTranscript: {
          status: 'healthy', continuationPolicy: 'continue-degraded', failureCount: 0,
          lastFailureAt: null, cause: null
        },
        runtimeLog: {
          status: 'healthy', continuationPolicy: 'continue-degraded', failureCount: 0,
          lastFailureAt: null, cause: null
        },
        metricsRollup: {
          status: 'healthy', continuationPolicy: 'continue-degraded', failureCount: 0,
          lastFailureAt: null, cause: null
        },
        historyPointer: {
          status: 'healthy', continuationPolicy: 'continue-degraded', failureCount: 0,
          lastFailureAt: null, cause: null
        }
      }
    }))).toMatchObject({ level: 'blocked', label: 'evidence unavailable' });
  });

  it('surfaces optional sink degradation as attention', () => {
    expect(deriveOperatorHealth(snapshot({
      evidenceHealth: {
        overall: 'degraded',
        audit: {
          status: 'healthy', continuationPolicy: 'fail-closed', failureCount: 0,
          lastFailureAt: null, cause: null
        },
        rawTranscript: {
          status: 'degraded', continuationPolicy: 'continue-degraded', failureCount: 1,
          lastFailureAt: '2026-08-01T00:00:00.000Z', cause: 'stream-error'
        },
        runtimeLog: {
          status: 'healthy', continuationPolicy: 'continue-degraded', failureCount: 0,
          lastFailureAt: null, cause: null
        },
        metricsRollup: {
          status: 'healthy', continuationPolicy: 'continue-degraded', failureCount: 0,
          lastFailureAt: null, cause: null
        },
        historyPointer: {
          status: 'healthy', continuationPolicy: 'continue-degraded', failureCount: 0,
          lastFailureAt: null, cause: null
        }
      }
    }))).toMatchObject({ level: 'attention', label: 'evidence degraded' });
  });

  // FR-R3-009 T396 — a failed rollup append is silent in the product until
  // cumulative totals regress after a rotation, so the banner has to name it.
  it('names the metrics rollup among the degraded sinks', () => {
    const health = deriveOperatorHealth(snapshot({
      evidenceHealth: {
        overall: 'degraded',
        audit: {
          status: 'healthy', continuationPolicy: 'fail-closed', failureCount: 0,
          lastFailureAt: null, cause: null
        },
        rawTranscript: {
          status: 'degraded', continuationPolicy: 'continue-degraded', failureCount: 1,
          lastFailureAt: '2026-08-01T00:00:00.000Z', cause: 'stream-error'
        },
        runtimeLog: {
          status: 'degraded', continuationPolicy: 'continue-degraded', failureCount: 1,
          lastFailureAt: '2026-08-01T00:00:00.000Z', cause: 'io-error'
        },
        metricsRollup: {
          status: 'degraded', continuationPolicy: 'continue-degraded', failureCount: 2,
          lastFailureAt: '2026-08-01T00:00:00.000Z', cause: 'io-error'
        },
        historyPointer: {
          status: 'healthy', continuationPolicy: 'continue-degraded', failureCount: 0,
          lastFailureAt: null, cause: null
        }
      }
    }));
    expect(health).toMatchObject({ level: 'attention', label: 'evidence degraded' });
    expect(health.title).toBe(
      'raw transcript, runtime log and metrics rollup evidence is incomplete; Workflow execution remains available'
    );
  });

  it('names the history-loss reason code and recovery command when audit is unavailable (250 BUG-002)', () => {
    const shorter = deriveOperatorHealth(snapshot({
      evidenceHealth: {
        overall: 'unavailable',
        audit: {
          status: 'unavailable',
          continuationPolicy: 'fail-closed',
          failureCount: 1,
          lastFailureAt: '2026-12-06T05:09:20.000Z',
          cause: 'history-shorter'
        },
        rawTranscript: {
          status: 'healthy', continuationPolicy: 'continue-degraded', failureCount: 0,
          lastFailureAt: null, cause: null
        },
        runtimeLog: {
          status: 'healthy', continuationPolicy: 'continue-degraded', failureCount: 0,
          lastFailureAt: null, cause: null
        },
        metricsRollup: {
          status: 'healthy', continuationPolicy: 'continue-degraded', failureCount: 0,
          lastFailureAt: null, cause: null
        },
        historyPointer: {
          status: 'healthy', continuationPolicy: 'continue-degraded', failureCount: 0,
          lastFailureAt: null, cause: null
        }
      }
    }));
    expect(shorter).toMatchObject({ level: 'blocked', label: 'evidence unavailable' });
    expect(shorter.title).toContain('history-shorter');
    expect(shorter.title).toContain('Schegent: Re-anchor Audit History Checkpoint');

    const missing = deriveOperatorHealth(snapshot({
      evidenceHealth: {
        overall: 'unavailable',
        audit: {
          status: 'unavailable',
          continuationPolicy: 'fail-closed',
          failureCount: 1,
          lastFailureAt: '2026-12-06T05:09:20.000Z',
          cause: 'history-missing'
        },
        rawTranscript: {
          status: 'healthy', continuationPolicy: 'continue-degraded', failureCount: 0,
          lastFailureAt: null, cause: null
        },
        runtimeLog: {
          status: 'healthy', continuationPolicy: 'continue-degraded', failureCount: 0,
          lastFailureAt: null, cause: null
        },
        metricsRollup: {
          status: 'healthy', continuationPolicy: 'continue-degraded', failureCount: 0,
          lastFailureAt: null, cause: null
        },
        historyPointer: {
          status: 'healthy', continuationPolicy: 'continue-degraded', failureCount: 0,
          lastFailureAt: null, cause: null
        }
      }
    }));
    expect(missing).toMatchObject({ level: 'blocked', label: 'evidence unavailable' });
    expect(missing.title).toContain('history-missing');
    expect(missing.title).toContain('Schegent: Reset Audit History Checkpoint');
  });
});
