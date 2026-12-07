/**
 * FR-R9-03 — Compile-time nominal branding for `FrozenRunPlan`.
 *
 * Proves:
 * 1. `ValidationOutcome` (`ok: true`) produces a `FrozenRunPlan` accepted directly by
 *    `LaunchComposableWorkflowInput.envelope`.
 * 2. Direct unvalidated `ExecutionEnvelope` object construction fails typecheck at
 *    `LaunchComposableWorkflowInput.envelope` (`@ts-expect-error`).
 * 3. Persisted unbranded `ExecutionEnvelope` JSON records deserialize with zero extra runtime
 *    keys and remain assignable to `FeatureRequest.runPlan` / `WorkflowRun.envelope`.
 */

import { describe, expect, it } from 'vitest';
import type {
  ExecutionEnvelope,
  FrozenRunPlan,
  ValidationOutcome
} from '../../../src/contracts/run-request';
import type { FeatureRequest } from '../../../src/queue/feature-request';
import type { QueueManager } from '../../../src/queue/queue-manager';
import type { GuardedScheduleRequest } from '../../../src/services/guarded-run-service';
import type { LaunchComposableWorkflowInput } from '../../../src/services/workflow-execution/workflow-launcher';

function samplePlainEnvelope(): ExecutionEnvelope {
  return {
    pipeline: {
      id: 'pipe-1',
      name: 'Sample Pipeline',
      phases: []
    },
    inputs: [],
    supplemental: [],
    outputs: [],
    frozenAt: 1_765_000_000_000
  };
}

describe('FR-R9-03 — FrozenRunPlan nominal unique-symbol brand', () => {
  it('rejects unvalidated ExecutionEnvelope construction at composable admission at compile time', () => {
    const plain: ExecutionEnvelope = samplePlainEnvelope();

    const invalidAdmission: LaunchComposableWorkflowInput = {
      connectedRunId: 'crun-unvalidated',
      // @ts-expect-error FR-R9-03: plain unbranded ExecutionEnvelope must not satisfy branded FrozenRunPlan
      envelope: plain,
      workspaceRoot: null,
      startedAt: 1_765_000_000_000
    };
    expect(invalidAdmission.connectedRunId).toBe('crun-unvalidated');

    const invalidGuarded: GuardedScheduleRequest = {
      description: 'unvalidated guarded enqueue',
      // @ts-expect-error FR-R9-03: plain unbranded ExecutionEnvelope must not satisfy GuardedScheduleRequest.runPlan
      runPlan: plain
    };
    expect(invalidGuarded.description).toBe('unvalidated guarded enqueue');

    type EnqueueOpts = NonNullable<Parameters<QueueManager['enqueue']>[1]>;
    const invalidEnqueueOpts: EnqueueOpts = {
      // @ts-expect-error FR-R9-03: plain unbranded ExecutionEnvelope must not satisfy QueueManager.enqueue runPlan
      runPlan: plain
    };
    expect(invalidEnqueueOpts.runPlan).toBe(plain);

    // Type-level check: an ok ValidationOutcome yields FrozenRunPlan assignable to LaunchComposableWorkflowInput.envelope
    const acceptValidated = (outcome: ValidationOutcome): LaunchComposableWorkflowInput | null => {
      if (!outcome.ok) return null;
      const branded: FrozenRunPlan = outcome.plan;
      return {
        connectedRunId: 'crun-validated',
        envelope: branded,
        workspaceRoot: null,
        startedAt: 1_765_000_000_000
      };
    };
    expect(acceptValidated({ ok: false, errors: [] })).toBeNull();
  });

  it('loads persisted unbranded ExecutionEnvelope JSON cleanly with zero runtime symbol overhead', () => {
    const serialized = JSON.stringify(samplePlainEnvelope());
    const parsed = JSON.parse(serialized) as ExecutionEnvelope;
    const persistedTask: Pick<FeatureRequest, 'id' | 'runPlan'> = {
      id: 'task-persisted',
      runPlan: parsed
    };
    expect(Object.getOwnPropertySymbols(parsed)).toEqual([]);
    expect(persistedTask.runPlan?.frozenAt).toBe(1_765_000_000_000);
    expect(persistedTask.runPlan?.pipeline.id).toBe('pipe-1');
  });
});
