import { describe, it, expect } from 'vitest';
import {
  resolveRerunTarget,
  rerunUnavailableMessage,
  type RerunTarget,
  type RerunUnavailableReason
} from '../history-rerun';
import type { HistoryRow } from '../history-rows';
import type { LaunchProjection, QueueRuntime } from '../snapshot-types';
import { buildQueueRuntime } from './queue-runtime-fixture';

// Feature 103 (T059-T062, US5) & Feature 348 (`FR-R10-08` `S05`) — the re-run
// decision: composable Workflows repeat against their Active version via
// `WorkflowTriggerForm`, while legacy Pipeline runs refuse cleanly with
// `legacy-pipeline-retired`.

function row(overrides: Partial<HistoryRow> = {}): HistoryRow {
  const base: HistoryRow = {
    runId: 'run-1',
    queueId: 'default',
    queueName: 'Default',
    source: 'recorded',
    status: 'completed',
    definitionId: 'wf-a',
    catalogVersion: { kind: 'workflow', id: 'wf-a', versionId: 'v1' },
    origin: { kind: 'standalone' },
    descriptionPreview: 'ship the thing',
    descriptionLength: 14,
    orderingKey: '2026-05-10T12:00:42.000Z',
    startedAt: '2026-05-10T12:00:00.000Z',
    completedAt: '2026-05-10T12:00:42.000Z',
    durationMs: 42_000
  };
  return Object.freeze({ ...base, ...overrides });
}

function projection(activeVersionId = 'v1'): LaunchProjection {
  return {
    pipelines: { state: 'no-definitions' },
    workflows: {
      state: 'entries',
      entries: [
        {
          kind: 'workflow',
          id: 'wf-a',
          name: 'Workflow A',
          activeVersionId,
          startNodeIds: ['start'],
          inputs: []
        }
      ]
    }
  };
}

const QUEUES: readonly QueueRuntime[] = Object.freeze([
  buildQueueRuntime({ queueId: 'default', name: 'Default', position: 0 }),
  buildQueueRuntime({
    queueId: '5f1c9a2e-0000-4000-8000-000000000001',
    name: 'Nightly',
    position: 1
  })
]);

function ready(target: RerunTarget): Extract<RerunTarget, { state: 'ready' }> {
  if (target.state !== 'ready') {
    throw new Error(`expected a ready target, got unavailable/${target.reason}`);
  }
  return target;
}

describe('resolveRerunTarget — the version it will run (FR-034, FR-035, FR-036)', () => {
  it('targets the Active Workflow version, never the historical one', () => {
    const target = ready(
      resolveRerunTarget(
        row({ catalogVersion: { kind: 'workflow', id: 'wf-a', versionId: 'v1' } }),
        projection('v7'),
        QUEUES
      )
    );
    expect(target.launchable.kind).toBe('workflow');
    expect(target.launchable.activeVersionId).toBe('v7');
  });

  it('reports the historical version when it differs, so the form can say so', () => {
    const target = ready(resolveRerunTarget(row(), projection('v7'), QUEUES));
    expect(target.supersededVersionId).toBe('v1');
  });

  it('reports no difference when the historical version is still Active', () => {
    const target = ready(resolveRerunTarget(row(), projection('v1'), QUEUES));
    expect(target.supersededVersionId).toBeNull();
  });
});

describe('resolveRerunTarget — when re-run is unavailable (FR-037, Feature 348 S05)', () => {
  const cases: ReadonlyArray<readonly [string, RerunTarget, RerunUnavailableReason]> = [
    [
      'the projection has not arrived',
      resolveRerunTarget(row(), undefined, QUEUES),
      'catalog-loading'
    ],
    [
      'the run recorded no version, so which definition it ran is not recoverable',
      resolveRerunTarget(row({ catalogVersion: null }), projection(), QUEUES),
      'definition-not-recorded'
    ],
    [
      'the run froze a retired legacy Pipeline',
      resolveRerunTarget(
        row({ definitionId: 'pipe-a', catalogVersion: { kind: 'pipeline', id: 'pipe-a', versionId: 'v1' } }),
        projection(),
        QUEUES
      ),
      'legacy-pipeline-retired'
    ],
    [
      'the catalog holds no Workflows at all',
      resolveRerunTarget(row(), { pipelines: { state: 'no-definitions' }, workflows: { state: 'no-definitions' } }, QUEUES),
      'catalog-empty'
    ],
    [
      'Workflows exist but none is published',
      resolveRerunTarget(row(), { pipelines: { state: 'none-active' }, workflows: { state: 'none-active' } }, QUEUES),
      'none-published'
    ],
    [
      'this Workflow specifically has no Active version',
      resolveRerunTarget(row({ catalogVersion: { kind: 'workflow', id: 'gone', versionId: 'v1' } }), projection(), QUEUES),
      'definition-not-published'
    ]
  ];

  for (const [when, target, reason] of cases) {
    it(`is unavailable, with a stated reason, when ${when}`, () => {
      expect(target.state).toBe('unavailable');
      expect(target).toMatchObject({ reason });
      expect(rerunUnavailableMessage(reason).length).toBeGreaterThan(0);
    });
  }

  it('gives each reason its own sentence, so two causes never read alike', () => {
    const reasons = cases.map(([, , reason]) => reason);
    const sentences = new Set(reasons.map(rerunUnavailableMessage));
    expect(sentences.size).toBe(reasons.length);
  });
});

describe('resolveRerunTarget — a Workflow member (FR-055)', () => {
  it('records workflowMemberOf when repeating a workflow-member row', () => {
    const target = ready(
      resolveRerunTarget(
        row({ origin: { kind: 'workflow-member', workflowId: 'wf-9' } }),
        projection('v7'),
        QUEUES
      )
    );

    expect(target.launchable.kind).toBe('workflow');
    expect(target.launchable.id).toBe('wf-a');
    expect(target.workflowMemberOf).toBe('wf-9');
  });

  it('names no Workflow for a standalone run, and none for a run with no origin', () => {
    expect(ready(resolveRerunTarget(row(), projection(), QUEUES)).workflowMemberOf).toBeNull();
    expect(
      ready(resolveRerunTarget(row({ origin: null }), projection(), QUEUES)).workflowMemberOf
    ).toBeNull();
  });

  it('refuses legacy pipeline-kind workflow-member rows with legacy-pipeline-retired', () => {
    const target = resolveRerunTarget(
      row({
        definitionId: 'pipe-a',
        catalogVersion: { kind: 'pipeline', id: 'pipe-a', versionId: 'v1' },
        origin: { kind: 'workflow-member', workflowId: 'wf-9' }
      }),
      projection('v1'),
      QUEUES
    );
    expect(target).toEqual({ state: 'unavailable', reason: 'legacy-pipeline-retired' });
  });

  it('S05: resolves composable Workflow leaf Phase rows via origin.workflowId', () => {
    const target = ready(
      resolveRerunTarget(
        row({
          definitionId: 'implement',
          catalogVersion: { kind: 'phase', id: 'implement', versionId: 'v1' },
          origin: { kind: 'workflow-member', workflowId: 'wf-a' }
        }),
        projection('v3'),
        QUEUES
      )
    );
    expect(target.launchable.kind).toBe('workflow');
    expect(target.launchable.id).toBe('wf-a');
    expect(target.launchable.activeVersionId).toBe('v3');
    expect(target.supersededVersionId).toBeNull();
    expect(target.workflowMemberOf).toBe('wf-a');

    expect(
      resolveRerunTarget(
        row({
          definitionId: 'implement',
          catalogVersion: { kind: 'phase', id: 'implement', versionId: 'v1' },
          origin: { kind: 'workflow-member', workflowId: 'wf-missing' }
        }),
        projection('v3'),
        QUEUES
      )
    ).toEqual({ state: 'unavailable', reason: 'definition-not-published' });

    expect(
      resolveRerunTarget(
        row({
          definitionId: 'implement',
          catalogVersion: { kind: 'phase', id: 'implement', versionId: 'v1' },
          origin: { kind: 'standalone' }
        }),
        projection('v3'),
        QUEUES
      )
    ).toEqual({ state: 'unavailable', reason: 'not-a-pipeline-run' });
  });
});

describe('resolveRerunTarget — the queue it will land in (FR-059)', () => {
  it('targets the historical queue while it still exists, and says it did not substitute', () => {
    const target = ready(
      resolveRerunTarget(
        row({ queueId: '5f1c9a2e-0000-4000-8000-000000000001', queueName: 'Nightly' }),
        projection(),
        QUEUES
      )
    );

    expect(target.queue).toEqual({
      queueId: '5f1c9a2e-0000-4000-8000-000000000001',
      name: 'Nightly',
      substituted: false
    });
  });

  it('falls back to the default queue when the historical one is gone, and says so', () => {
    const target = ready(
      resolveRerunTarget(row({ queueId: 'deleted-queue', queueName: 'deleted-queue' }), projection(), QUEUES)
    );
    expect(target.queue).toEqual({ queueId: 'default', name: 'Default', substituted: true });
  });

  it('substitutes for a run that was never attributed to a queue', () => {
    const target = ready(
      resolveRerunTarget(row({ queueId: '__unattributed__', queueName: 'Unattributed' }), projection(), QUEUES)
    );
    expect(target.queue.substituted).toBe(true);
    expect(target.queue.queueId).toBe('default');
  });

  it('names the default by its id when the registry has not arrived', () => {
    const target = ready(resolveRerunTarget(row({ queueId: 'gone' }), projection(), undefined));
    expect(target.queue).toEqual({ queueId: 'default', name: 'default', substituted: true });
  });
});
