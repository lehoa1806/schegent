// Feature 348 (`FR-R10-08` `S05`, `O13`) — formal retirement contract tests for
// legacy linear Pipeline and Pipeline-node Workflow launch/continuation paths.

import { describe, expect, it, vi } from 'vitest';
import { validateInboundMessage } from '../../src/contracts/runtime-validators';
import {
  runSchedule,
  SCHEDULE_LEGACY_PIPELINE_RETIRED_TOAST,
  SCHEDULE_NEEDS_A_WORKFLOW_GUIDANCE
} from '../../src/commands/schedule';
import {
  runRerunFromHistory,
  RERUN_LEGACY_PIPELINE_RETIRED_TOAST
} from '../../src/commands/rerun-from-history';
import {
  runRetryActiveRun,
  RETRY_HISTORY_LEGACY_RETIRED_TOAST
} from '../../src/commands/retry-active-run';
import { resolveWorkflowCatalog } from '../../src/config/workflow-catalog';
import { buildCatalog, type PhaseDef, type PipelineDef } from '../../src/config/pipeline-config';
import { startPipelineRun } from '../../src/services/workflow-execution/node-run-starter';
import {
  continueWorkflow,
  launchWorkflow,
  type WorkflowLauncherDeps
} from '../../src/services/workflow-execution/workflow-launcher';
import { createConnectedRun } from '../../src/state/connected-workflow-run';
import type { WorkflowDefinition } from '../../src/contracts/workflow-definitions';
import { SanitizedLogger } from '../../src/lib/logger';
import type { HistoryEntry } from '../../src/state/history-entry';

vi.mock('vscode', () => ({
  commands: { executeCommand: vi.fn(async () => undefined) }
}));

const PHASE_A: PhaseDef = { id: 'phase-a', name: 'Phase A', version: 1, instruction: 'Do A.' };
const LEGACY_PIPE: PipelineDef = {
  id: 'legacy-pipe',
  name: 'Legacy Pipe',
  phases: ['phase-a'],
  inputs: [],
  outputs: []
};

const LEGACY_WORKFLOW: WorkflowDefinition = {
  workflowId: 'wf-legacy',
  name: 'Legacy Pipeline-Node Workflow',
  version: 1,
  nodes: [{ nodeId: 'n1', pipelineId: 'legacy-pipe' }],
  connections: [],
  startNodeIds: ['n1']
};

const HISTORY_ENTRY: HistoryEntry & { readonly queueId: string } = {
  runId: 'run-legacy-1',
  featureId: 'feat-legacy-1',
  queueId: 'default',
  descriptionPreview: 'legacy run',
  originalDescription: 'legacy run full',
  terminalStatus: 'completed',
  startedAt: '2026-12-01T00:00:00.000Z',
  completedAt: '2026-12-01T00:01:00.000Z',
  durationMs: 60_000,
  lastErrorSummary: null,
  auditLogPointer: 'runId:run-legacy-1',
  pipelineId: 'legacy-pipe'
};

describe('Feature 348 S05 — Legacy Pipeline & Pipeline-Node Workflow retirement', () => {
  it('FR-001: rejects retired CMD_LAUNCH_PIPELINE at ingress as unknown-type', () => {
    const res = validateInboundMessage({
      type: 'CMD_LAUNCH_PIPELINE',
      correlationId: 'retire-1',
      payload: {
        request: { pipelineId: 'legacy-pipe', inputs: [], supplemental: [], outputs: [] }
      }
    });
    expect(res).toMatchObject({ ok: false, reason: 'unknown-type' });
  });

  it('FR-002: refuses standalone catalog-lookup startPipelineRun without a frozenPipeline', async () => {
    const scheduleOrEnqueue = vi.fn();
    const catalog = buildCatalog([PHASE_A], [LEGACY_PIPE], { claude: [], codex: [], agy: [] }, '');
    const res = await startPipelineRun(
      {
        guardedRun: { scheduleOrEnqueue },
        getCatalog: () => catalog,
        defaultRunnerKind: 'claude',
        logger: new SanitizedLogger()
      },
      {
        request: { pipelineId: 'legacy-pipe', inputs: [], supplemental: [], outputs: [] },
        workspaceRoot: '/tmp/s05-ws'
      }
    );
    expect(res).toEqual({ outcome: 'rejected-definition', reason: 'pipeline-not-found' });
    expect(scheduleOrEnqueue).not.toHaveBeenCalled();
  });

  it('FR-003: schegent.schedule refuses explicit pipelineId and guides without enqueueing', async () => {
    const scheduleOrEnqueue = vi.fn();
    const notifier = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const ctx = {
      guardedRunService: { scheduleOrEnqueue } as never,
      notifier: notifier as never,
      logger: new SanitizedLogger()
    };

    const withPipe = await runSchedule({ pipelineId: 'legacy-pipe', description: 'hi' }, ctx);
    expect(withPipe).toEqual({});
    expect(scheduleOrEnqueue).not.toHaveBeenCalled();
    expect(notifier.warn).toHaveBeenCalledWith(SCHEDULE_LEGACY_PIPELINE_RETIRED_TOAST);

    const noPipe = await runSchedule(undefined, ctx);
    expect(noPipe).toEqual({});
    expect(notifier.info).toHaveBeenCalledWith(SCHEDULE_NEEDS_A_WORKFLOW_GUIDANCE);
  });

  it('FR-003: schegent.rerunFromHistory refuses direct raw Pipeline re-enqueues cleanly', async () => {
    const scheduleOrEnqueue = vi.fn();
    const notifier = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

    const res = await runRerunFromHistory(
      { runId: HISTORY_ENTRY.runId },
      {
        guarded: { scheduleOrEnqueue },
        history: { list: () => [HISTORY_ENTRY] },
        descriptions: { read: vi.fn() },
        lock: { hasPrimacy: async () => true },
        notifier: notifier as never,
        logger: new SanitizedLogger()
      }
    );

    expect(res).toEqual({});
    expect(scheduleOrEnqueue).not.toHaveBeenCalled();
    expect(notifier.warn).toHaveBeenCalledWith(RERUN_LEGACY_PIPELINE_RETIRED_TOAST);
  });

  it('FR-003: retryActiveRun refuses legacy history-fallback enqueue while keeping queue retry', async () => {
    const scheduleOrEnqueue = vi.fn();
    const notifier = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

    const res = await runRetryActiveRun(undefined, {
      queue: { hasInFlight: () => false, list: () => [], retry: vi.fn() },
      history: { list: () => [HISTORY_ENTRY] },
      descriptions: { read: vi.fn() },
      lock: { hasPrimacy: async () => true },
      guarded: { scheduleOrEnqueue },
      notifier: notifier as never,
      logger: new SanitizedLogger()
    });

    expect(res).toEqual({});
    expect(scheduleOrEnqueue).not.toHaveBeenCalled();
    expect(notifier.warn).toHaveBeenCalledWith(RETRY_HISTORY_LEGACY_RETIRED_TOAST);
  });

  it('FR-004: workflow-catalog marks stored legacy pipelineId Workflows invalid and excludes them from effective', () => {
    const catalog = resolveWorkflowCatalog({
      rows: [LEGACY_WORKFLOW],
      revision: 'rev-1',
      phaseCatalog: {
        effective: [{ phaseId: 'phase-a', name: 'Phase A', version: 1, instruction: 'Do A.' }],
        records: []
      },
      pipelineCatalog: {
        effective: [
          {
            pipelineId: 'legacy-pipe',
            name: 'Legacy Pipe',
            version: 1,
            phaseIds: ['phase-a'],
            inputs: [],
            outputs: [],
            bindings: [],
            recommendedNext: []
          }
        ],
        records: []
      }
    });

    expect(catalog.effective).toEqual([]);
    expect(catalog.records).toHaveLength(1);
    expect(catalog.records[0]?.status).toBe('invalid');
    expect(catalog.records[0]?.errors.some((e) => e.code === 'legacy-pipeline-field')).toBe(true);
  });

  it('FR-004: launchWorkflow and continueWorkflow refuse legacy Pipeline-node Workflows cleanly', async () => {
    const scheduleOrEnqueue = vi.fn();
    const compareAndSetConnectedRun = vi.fn();
    const catalog = buildCatalog([PHASE_A], [LEGACY_PIPE], { claude: [], codex: [], agy: [] }, '');
    const deps: WorkflowLauncherDeps = {
      guardedRun: { scheduleOrEnqueue },
      connectedRuns: { compareAndSetConnectedRun },
      isChildSettled: () => true,
      logger: new SanitizedLogger()
    };

    const launched = await launchWorkflow(deps, {
      connectedRunId: 'cr-legacy-1',
      workflow: LEGACY_WORKFLOW,
      catalog,
      startNodeId: 'n1',
      request: { pipelineId: 'legacy-pipe', inputs: [], supplemental: [], outputs: [] },
      workspaceRoot: '/tmp/s05-ws',
      startedAt: 1_700_000_000_000
    });
    expect(launched).toEqual({ outcome: 'rejected-definition', reason: 'workflow-invalid' });
    expect(scheduleOrEnqueue).not.toHaveBeenCalled();
    expect(compareAndSetConnectedRun).not.toHaveBeenCalled();

    const storedLegacy = createConnectedRun({
      connectedRunId: 'cr-legacy-2',
      workflowId: LEGACY_WORKFLOW.workflowId,
      graph: LEGACY_WORKFLOW,
      pipelines: {},
      startedAt: 1_700_000_000_000
    });
    const stale = await continueWorkflow(deps, {
      run: storedLegacy,
      expectedRevision: 0,
      nodeId: 'n1',
      request: { pipelineId: 'legacy-pipe', inputs: [], supplemental: [], outputs: [] },
      workspaceRoot: '/tmp/s05-ws',
      startedAt: 1_700_000_001_000,
      isNodeStartable: () => true
    });
    expect(stale).toEqual({ outcome: 'rejected-stale', current: storedLegacy });

    const continued = await continueWorkflow(deps, {
      run: storedLegacy,
      expectedRevision: storedLegacy.revision,
      nodeId: 'n1',
      request: { pipelineId: 'legacy-pipe', inputs: [], supplemental: [], outputs: [] },
      workspaceRoot: '/tmp/s05-ws',
      startedAt: 1_700_000_001_000,
      isNodeStartable: () => true
    });
    expect(continued).toEqual({
      outcome: 'rejected-state',
      reason: 'node-not-eligible',
      run: storedLegacy
    });
    expect(scheduleOrEnqueue).not.toHaveBeenCalled();
  });
});
