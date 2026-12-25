import { describe, expect, it } from 'vitest';
import { reconcileSnapshotMessage } from '../snapshot-merge';
import { SCHEMA_VERSION, type WorkflowSnapshot } from '../snapshot-types';

function makeSnapshot(overrides: Record<string, unknown> = {}): WorkflowSnapshot {
  return {
    schemaVersion: SCHEMA_VERSION,
    isPrimary: true,
    queues: [
      {
        queueId: 'default',
        name: 'Default',
        position: 0,
        lifecycle: 'active-empty',
        inFlightRun: null,
        phases: [],
        phaseOverrides: [],
        manualPause: null,
        phaseBreakpoints: [],
        startFailure: null,
        pendingCount: 0,
        tasks: [
          {
            id: 't-1',
            label: 'First task',
            status: 'completed',
            enqueuedAt: '2026-08-12T00:00:00.000Z',
            updatedAt: '2026-08-12T00:01:00.000Z',
            completedAt: '2026-08-12T00:01:00.000Z',
            startedAt: '2026-08-12T00:00:01.000Z',
            retryCount: 0,
            lastErrorSummary: null,
            pausedReason: null,
            currentPhase: null,
            position: 0,
            phaseProgress: null
          }
        ],
        scheduledStartAt: null,
        scheduledStartSource: null
      }
    ],
    queue: { inFlight: null, pending: [], recent: [], orderedItems: [], queues: [], paused: false },
    auditTail: [{ id: 'a-1', timestamp: '2026-08-12T00:00:00.000Z', phase: null, category: 'system', summary: 'ok', runId: '', scope: 'system' }],
    monitor: null,
    history: [],
    producedAt: '2026-08-12T00:00:00.000Z',
    availablePhases: [],
    availablePipelines: [],
    availableModels: { claude: ['sonnet'], codex: [], agy: [] },
    availableBackends: ['claude'],
    ...overrides
  } as unknown as WorkflowSnapshot;
}

// Round 10 L078 — structural deep equality replaces JSON.stringify while
// preserving unchanged slice references and stopping at the first difference.
describe('reconcileSnapshotMessage structural slice equality (L078)', () => {
  it('preserves object references for deeply equal slices across snapshots', () => {
    const first = makeSnapshot();
    const incoming = JSON.parse(JSON.stringify(first)) as WorkflowSnapshot;
    const outcome = reconcileSnapshotMessage(first, 1, incoming, {
      mode: 'full',
      revision: 2
    });
    expect(outcome.outcome).toBe('applied');
    if (outcome.outcome !== 'applied') return;
    expect(outcome.snapshot.queues).toBe(first.queues);
    expect(outcome.snapshot.auditTail).toBe(first.auditTail);
    expect(outcome.snapshot.availableModels).toBe(first.availableModels);
  });

  it('replaces a slice when a nested field differs or array length changes', () => {
    const first = makeSnapshot();
    const incoming = JSON.parse(JSON.stringify(first)) as Record<string, unknown>;
    ((incoming['queues'] as Array<Record<string, unknown>>)[0]!)['pendingCount'] = 1;
    const outcome = reconcileSnapshotMessage(first, 1, incoming as unknown as WorkflowSnapshot);
    expect(outcome.outcome).toBe('applied');
    if (outcome.outcome !== 'applied') return;
    expect(outcome.snapshot.queues).not.toBe(first.queues);
    expect(outcome.snapshot.auditTail).toBe(first.auditTail);
  });

  it('treats explicit undefined object properties as absent, matching JSON semantics', () => {
    const first = makeSnapshot({ monitor: { status: 'running', extra: undefined } });
    const second = makeSnapshot({ monitor: { status: 'running' } });
    const outcome = reconcileSnapshotMessage(first, 1, second);
    expect(outcome.outcome).toBe('applied');
    if (outcome.outcome !== 'applied') return;
    expect(outcome.snapshot.monitor).toBe(first.monitor);
  });

  it('distinguishes arrays from plain objects with matching index keys', () => {
    const first = makeSnapshot({ availableBackends: ['claude'] });
    const second = makeSnapshot({ availableBackends: { 0: 'claude' } });
    const outcome = reconcileSnapshotMessage(first, 1, second);
    expect(outcome.outcome).toBe('applied');
    if (outcome.outcome !== 'applied') return;
    expect(outcome.snapshot.availableBackends).not.toBe(first.availableBackends);
  });
});
