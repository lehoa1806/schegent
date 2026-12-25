// Round 10 H25 — Palette `runResume` and `runRetryActiveRun` must route
// `operator-paused`, `breakpoint-paused`, and `queue-paused-mid-run` Runs
// through Phase Resume so `manualPauseAt` is cleared and a 3-phase pipeline
// runs all remaining phases to `completed` without pausing again after one phase.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { AuditLogWriter } from '../../src/audit/audit-log-writer';
import { runResume } from '../../src/commands/resume';
import { runRetryActiveRun } from '../../src/commands/retry-active-run';
import type { PipelineCatalog } from '../../src/config/pipeline-config';
import { DEFAULT_QUEUE_ID } from '../../src/contracts/queue-identity';
import { PhaseRunner } from '../../src/controller/phase-runner';
import { SchegentWorkflowController } from '../../src/controller/workflow-controller';
import { SanitizedLogger } from '../../src/lib/logger';
import { QueueManager } from '../../src/queue/queue-manager';
import type { ClaudeCliRunner } from '../../src/runner/claude-cli';
import type { RawInvocationOutput } from '../../src/runner/invocation-result';
import { PromptBuilder } from '../../src/runner/prompt-builder';
import { ZippedStreamBuffer } from '../../src/runner/zipped-stream-buffer';
import type { WorkspaceLockManager } from '../../src/state/lock';
import type { ManualPauseCause, WorkflowRun } from '../../src/state/workflow-run';
import { unfencedCommit } from '../../src/state/ownership-claim';
import { WorkspaceStateStore } from '../../src/state/workspace-state';
import type { Notifier } from '../../src/ui/notifications';
import type { SchegentStatusBar } from '../../src/ui/status-bar';
import { FakeMemento } from '../fixtures/state/ownership-harness';
import { waitForCondition } from '../wait-for-condition';

const THREE_PHASE_CATALOG: PipelineCatalog = {
  phases: [
    { id: 'phase-one', name: 'Phase One', runner: 'claude', instruction: 'Execute phase one' },
    { id: 'phase-two', name: 'Phase Two', runner: 'claude', instruction: 'Execute phase two' },
    { id: 'phase-three', name: 'Phase Three', runner: 'claude', instruction: 'Execute phase three' }
  ],
  pipelines: [
    {
      id: 'three-phase',
      name: 'Three Phase',
      phases: ['phase-one', 'phase-two', 'phase-three']
    }
  ],
  models: { claude: [], codex: [], agy: [] },
  defaultPipelineId: 'three-phase',
  phasesById: new Map([
    ['phase-one', { id: 'phase-one', name: 'Phase One', runner: 'claude', instruction: 'Execute phase one' }],
    ['phase-two', { id: 'phase-two', name: 'Phase Two', runner: 'claude', instruction: 'Execute phase two' }],
    ['phase-three', { id: 'phase-three', name: 'Phase Three', runner: 'claude', instruction: 'Execute phase three' }]
  ]),
  pipelinesById: new Map([
    [
      'three-phase',
      { id: 'three-phase', name: 'Three Phase', phases: ['phase-one', 'phase-two', 'phase-three'] }
    ]
  ])
};

function cleanOutput(phaseId: string): RawInvocationOutput {
  const stdoutBuffer = new ZippedStreamBuffer();
  stdoutBuffer.append(
    [
      `Completed ${phaseId}.`,
      '```',
      '=== SCHEGENT AUDIT LOG ===',
      `phase: ${phaseId}`,
      'files_created: []',
      'files_modified: []',
      'files_deleted: []',
      'commands_executed: []',
      'network_calls: []',
      'ruleset_switches: []',
      'notes: ok',
      '=== END AUDIT LOG ===',
      '```',
      '[SCHEGENT_STATUS: CLEAR]'
    ].join('\n')
  );
  stdoutBuffer.finalize();
  const stderrBuffer = new ZippedStreamBuffer();
  stderrBuffer.finalize();
  return {
    stdoutBuffer,
    stderrBuffer,
    exitCode: 0,
    killed: false,
    timedOut: false,
    durationMs: 1
  };
}

describe('Round 10 H25 — 3-phase multi-phase resume across manual/breakpoint/queue-paused-mid-run causes', () => {
  let tmpRoot: string;

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'schegent-h25-'));
  });

  afterEach(async () => {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  async function seedPausedThreePhaseRun(cause: Exclude<ManualPauseCause, null>) {
    const store = new WorkspaceStateStore(new FakeMemento());
    await store.initialize();
    const logger = new SanitizedLogger();
    const queue = new QueueManager(store, logger);
    const audit = new AuditLogWriter({ workspaceRoot: tmpRoot }, logger);
    const invokedPhases: string[] = [];
    const seenPrompts: string[] = [];

    const runner = {
      invoke: vi.fn(async (req: { phase: string; prompt?: string }) => {
        invokedPhases.push(req.phase);
        if (typeof req.prompt === 'string') seenPrompts.push(req.prompt);
        return cleanOutput(req.phase);
      }),
      cancelActive: vi.fn(() => false),
      hasActiveProcess: false
    } as unknown as ClaudeCliRunner;

    const phaseRunner = new PhaseRunner({
      runner,
      promptBuilder: new PromptBuilder(),
      auditWriter: audit,
      logger
    });
    const statusBar = { update: vi.fn(), dispose: vi.fn() } as unknown as SchegentStatusBar;
    const notifier = { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as Notifier;
    const lock = {
      id: 'win-primary',
      tryAcquire: vi.fn(async () => ({ acquired: true, ownerId: 'win-primary' })),
      hasPrimacy: vi.fn(async () => true),
      isForeignLockHeld: vi.fn(() => false),
      isHeld: vi.fn(async () => true),
      heartbeat: vi.fn(),
      ownerOfRecord: vi.fn(),
      release: vi.fn(async () => undefined)
    } as unknown as WorkspaceLockManager;

    const controller = new SchegentWorkflowController(
      phaseRunner,
      store,
      queue,
      statusBar,
      notifier,
      logger,
      lock,
      { cliPath: 'noop', cwd: tmpRoot, iterationCap: 5, timeoutMs: 2_000, skipProbing: true },
      { catalog: THREE_PHASE_CATALOG }
    );

    const task = await queue.enqueue('three phase feature', { pipelineId: 'three-phase' });
    const runId = 'run-three-phase';
    await queue.markInFlight(task.id, runId);
    await queue.pause(task.id, 'phase-paused');
    if (cause === 'queue-paused-mid-run') {
      await queue.setQueuePausedState(true, DEFAULT_QUEUE_ID, 'window-closed', 'operator');
    }

    const pausedRun: WorkflowRun = {
      id: runId,
      featureId: task.id,
      featureDir: '',
      status: 'paused',
      currentPhase: 'phase-two',
      currentIteration: 0,
      startedAt: 1_000,
      lastTransitionAt: 2_000,
      pipeline: {
        id: 'three-phase',
        name: 'Three Phase',
        phases: THREE_PHASE_CATALOG.phases.map((p) => ({ ...p }))
      },
      phasesCompleted: [
        {
          phase: 'phase-one',
          iteration: 1,
          startedAt: 1_000,
          endedAt: 1_500,
          result: 'clean',
          terminationReason: 'token',
          exitCode: 0,
          stdoutSummary: '',
          stderrSummary: '',
          auditEntryId: null
        }
      ],
      lastError: null,
      delayedRetryCount: 0,
      pendingRetryAt: null,
      pendingRetryCause: null,
      manualPauseAt: 2_000,
      manualPauseCause: cause,
      phaseBreakpoints: [],
      phaseOverrides: [],
      resumeTargetPhaseId: cause === 'breakpoint-paused' ? 'phase-two' : null
    } as unknown as WorkflowRun;
    await store.setRun(DEFAULT_QUEUE_ID, pausedRun, unfencedCommit('test-fixture'));

    const phaseControl = { controller, notifier, logger, store };
    return { store, queue, controller, lock, notifier, logger, phaseControl, invokedPhases, seenPrompts };
  }

  for (const cause of ['operator-paused', 'breakpoint-paused', 'queue-paused-mid-run'] as const) {
    it(`runResume after ${cause} completes phase-two AND phase-three without a second pause (preserving prompt and queue pause)`, async () => {
      const h = await seedPausedThreePhaseRun(cause);

      await runResume({
        store: h.store,
        controller: h.controller,
        lock: h.lock,
        notifier: h.notifier,
        logger: h.logger,
        prompt: 'continue past phase two',
        phaseControl: h.phaseControl
      });

      await waitForCondition(
        () => h.store.getRun(DEFAULT_QUEUE_ID)?.status === 'completed',
        { timeoutMs: 4_000, label: `runResume(${cause}) completes` }
      );

      expect(h.invokedPhases).toEqual(['phase-two', 'phase-three']);
      const finalRun = h.store.getRun(DEFAULT_QUEUE_ID)!;
      expect(finalRun.status).toBe('completed');
      expect(finalRun.manualPauseAt).toBeNull();
      expect(finalRun.manualPauseCause).toBeNull();
      // Operator queue pause stays untouched when cause was `queue-paused-mid-run`.
      if (cause === 'queue-paused-mid-run') {
        expect(h.store.getQueue(DEFAULT_QUEUE_ID).queueLifecycle).toBe('operator-paused');
      }
      expect(h.seenPrompts.some((p) => p.includes('continue past phase two'))).toBe(true);
    });

    it(`runRetryActiveRun after ${cause} completes phase-two AND phase-three without a second pause`, async () => {
      const h = await seedPausedThreePhaseRun(cause);

      await runRetryActiveRun(undefined, {
        store: h.store,
        controller: h.controller,
        phaseControl: h.phaseControl,
        queue: h.queue,
        history: { list: () => [] } as never,
        descriptions: { read: vi.fn() } as never,
        lock: h.lock,
        guarded: { scheduleOrEnqueue: vi.fn() } as never,
        notifier: h.notifier,
        logger: h.logger
      });

      await waitForCondition(
        () => h.store.getRun(DEFAULT_QUEUE_ID)?.status === 'completed',
        { timeoutMs: 4_000, label: `runRetryActiveRun(${cause}) completes` }
      );

      expect(h.invokedPhases).toEqual(['phase-two', 'phase-three']);
      const finalRun = h.store.getRun(DEFAULT_QUEUE_ID)!;
      expect(finalRun.status).toBe('completed');
      expect(finalRun.manualPauseAt).toBeNull();
      expect(finalRun.manualPauseCause).toBeNull();
    });
  }
});
