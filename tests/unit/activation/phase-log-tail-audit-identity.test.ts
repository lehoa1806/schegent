import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { AuditLogWriter } from '../../../src/audit/audit-log-writer';
import { DEFAULT_QUEUE_ID } from '../../../src/contracts/queue-identity';
import { SanitizedLogger } from '../../../src/lib/logger';
import { QueueManager } from '../../../src/queue/queue-manager';
import { resolveStreamJsonlPath } from '../../../src/services/phase-log/phase-log-path';
import { WorkspaceStateStore, type Memento } from '../../../src/state/workspace-state';
import { HistoryStore } from '../../../src/state/history-store';
import { unfencedCommit } from '../../../src/state/ownership-claim';
import type { WorkflowRun } from '../../../src/state/workflow-run';
import {
  createPhaseLogTailWiring,
  type PhaseLogTailWiring
} from '../../../src/activation/phase-log-tail-wiring';
import { StateProjector, type ProjectorListener } from '../../../src/ui/sidebar/state-projector';
import type { WorkflowSnapshot } from '../../../src/ui/sidebar/snapshot';
import {
  SPECKIT_PHASE_DEFS,
  SPECKIT_PIPELINE_DEFS,
  SPECKIT_PIPELINE_ID,
  SPECKIT_RUN_PIPELINE
} from '../../fixtures/speckit-catalog-fixture';

const PHASE_ID = 'speckit-specify';

class FakeMemento implements Memento {
  private map = new Map<string, unknown>();
  get<T>(key: string): T | undefined {
    return this.map.get(key) as T | undefined;
  }
  update(key: string, value: unknown): Thenable<void> {
    if (value === undefined) this.map.delete(key);
    else this.map.set(key, value);
    return Promise.resolve();
  }
}

interface CapturedAudit {
  readonly runId: string;
  readonly eventType: string;
  readonly payloadTaskId: unknown;
  readonly reason: unknown;
}

describe('Feature 020 BUG-008 — phase-log-tail audit identity attribution', () => {
  let store: WorkspaceStateStore;
  let queue: QueueManager;
  let history: HistoryStore;
  let audit: AuditLogWriter;
  let workspaceRoot: string;
  let wiring: PhaseLogTailWiring | null = null;

  beforeEach(async () => {
    store = new WorkspaceStateStore(new FakeMemento());
    await store.initialize();
    queue = new QueueManager(store);
    history = new HistoryStore(store);
    workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'phase-log-tail-bug008-'));
    audit = new AuditLogWriter({ workspaceRoot }, new SanitizedLogger());
  });

  afterEach(async () => {
    wiring?.dispose();
    wiring = null;
    await fs.rm(workspaceRoot, { recursive: true, force: true });
  });

  function project(): WorkflowSnapshot {
    const projector = new StateProjector({
      store,
      audit,
      history,
      ownerId: 'this-window',
      sanitize: (value: string | null | undefined) => value ?? '',
      getCatalog: () => ({
        phases: SPECKIT_PHASE_DEFS,
        pipelines: SPECKIT_PIPELINE_DEFS,
        models: { claude: [], codex: [], agy: [] }
      })
    });
    projector.start();
    const snapshot = projector.getCurrentSnapshot();
    projector.dispose();
    return snapshot;
  }

  function controlledProjector(overrideSnapshot?: () => WorkflowSnapshot) {
    const listeners = new Set<ProjectorListener>();
    let current = overrideSnapshot ? overrideSnapshot() : project();
    return {
      getCurrentSnapshot: (): WorkflowSnapshot => current,
      subscribe: (listener: ProjectorListener) => {
        listeners.add(listener);
        listener(current);
        return {
          dispose: () => {
            listeners.delete(listener);
          }
        };
      },
      publish: (next?: WorkflowSnapshot): void => {
        current = next ?? (overrideSnapshot ? overrideSnapshot() : project());
        for (const listener of listeners) listener(current);
      }
    };
  }

  async function writeStream(sessionDirId: string, text = 'live line'): Promise<void> {
    const streamPath = resolveStreamJsonlPath({
      workspaceRoot,
      runId: sessionDirId,
      pipelineId: SPECKIT_PIPELINE_ID,
      phaseId: PHASE_ID,
      iterationN: 1
    });
    await fs.mkdir(path.dirname(streamPath), { recursive: true });
    const line = { type: 'assistant', message: { content: [{ type: 'text', text }] } };
    await fs.writeFile(streamPath, `${JSON.stringify(line)}\n`, 'utf8');
  }

  function buildHarness(
    projector: ReturnType<typeof controlledProjector>,
    queueOverride?: Pick<QueueManager, 'findById'>
  ) {
    const appended: CapturedAudit[] = [];
    const created = createPhaseLogTailWiring({
      workspaceRoot,
      projector,
      queue: queueOverride ?? queue,
      auditWriter: {
        append: async (entry) => {
          appended.push({
            runId: entry.runId,
            eventType: entry.eventType,
            payloadTaskId: entry.payload.taskId,
            reason: entry.payload.reason
          });
          return { ...entry, id: `audit-${appended.length}`, timestamp: new Date(0).toISOString() };
        }
      },
      isWorkspaceTrusted: () => true,
      logger: new SanitizedLogger()
    });
    created.bindDashboardBridge({ postPhaseLogBatch: () => true });
    wiring = created;
    return { appended, service: created.phaseLogTailService };
  }

  function sampleRun(id: string, featureId: string): WorkflowRun {
    return {
      id,
      featureId,
      featureDir: 'specs/001-x',
      status: 'running',
      pipeline: SPECKIT_RUN_PIPELINE,
      currentPhase: PHASE_ID,
      currentIteration: 0,
      startedAt: 1_700_000_000_000,
      lastTransitionAt: 1_700_000_000_000,
      phasesCompleted: [],
      lastError: null,
      delayedRetryCount: 0,
      pendingRetryAt: null,
      pendingRetryCause: null,
      phaseOverrides: [],
      manualPauseAt: null,
      manualPauseCause: null,
      phaseBreakpoints: [],
      resumeTargetPhaseId: null
    };
  }

  it('records original Task UUID in payload.taskId and resolved Run UUID in top-level runId across start, explicit stop, dispose, and task-leave', async () => {
    const runId = 'run-distinct-uuid-001';
    const task = await queue.enqueue('distinct task/run attribution', { queueId: DEFAULT_QUEUE_ID });
    expect(task.id).not.toBe(runId);

    await store.setRun(DEFAULT_QUEUE_ID, sampleRun(runId, task.id), unfencedCommit('test-fixture'));
    await queue.markInFlight(task.id, runId);
    // Stream lives strictly under runId (not task.id), proving live-tail path lookup still uses runId.
    await writeStream(runId, 'hello from run session dir');

    const projector = controlledProjector();
    const h = buildHarness(projector);

    // 1. Start + explicit stop
    const started1 = await h.service.start({
      selection: {
        queueId: DEFAULT_QUEUE_ID,
        taskId: task.id,
        pipelineId: SPECKIT_PIPELINE_ID,
        phaseId: PHASE_ID,
        iterationN: 1
      }
    });
    expect(started1.outcome).toBe('success');
    if (started1.outcome !== 'success') throw new Error('expected start success');

    expect(h.appended).toContainEqual({
      runId,
      eventType: 'phase-log-tail-started',
      payloadTaskId: task.id,
      reason: undefined
    });

    const stopped1 = await h.service.stop({ sessionId: started1.sessionId });
    expect(stopped1).toMatchObject({ outcome: 'success', sessionId: started1.sessionId });
    expect(h.appended).toContainEqual({
      runId,
      eventType: 'phase-log-tail-stopped',
      payloadTaskId: task.id,
      reason: 'webview-stop'
    });

    // 2. Start + releaseConsumer (webview-dispose)
    const started2 = await h.service.start({
      selection: {
        queueId: DEFAULT_QUEUE_ID,
        taskId: task.id,
        pipelineId: SPECKIT_PIPELINE_ID,
        phaseId: PHASE_ID,
        iterationN: 1
      }
    });
    expect(started2.outcome).toBe('success');
    expect(await h.service.releaseConsumer?.('dashboard')).toBe(true);
    expect(h.appended).toContainEqual({
      runId,
      eventType: 'phase-log-tail-stopped',
      payloadTaskId: task.id,
      reason: 'webview-dispose'
    });

    // 3. Start + automatic stop when Task leaves in-flight (phase-complete)
    const started3 = await h.service.start({
      selection: {
        queueId: DEFAULT_QUEUE_ID,
        taskId: task.id,
        pipelineId: SPECKIT_PIPELINE_ID,
        phaseId: PHASE_ID,
        iterationN: 1
      }
    });
    expect(started3.outcome).toBe('success');

    await queue.finish(task.id, 'completed');
    projector.publish();

    await vi.waitFor(() => {
      expect(h.appended).toContainEqual({
        runId,
        eventType: 'phase-log-tail-stopped',
        payloadTaskId: task.id,
        reason: 'phase-complete'
      });
    });

    // Every single emitted row preserves payload.taskId === task.id and runId === runId.
    expect(h.appended.length).toBe(6);
    for (const row of h.appended) {
      expect(row.payloadTaskId).toBe(task.id);
      expect(row.runId).toBe(runId);
    }
  });

  it('falls back to task:<taskId> for top-level runId when queue.findById(taskId)?.runId is null/absent while preserving payload.taskId', async () => {
    const taskId = 'task-without-run-id-002';
    // Stream is located under taskId when no runId is associated yet.
    await writeStream(taskId, 'hello from task fallback dir');

    const base = project();
    const withSyntheticInFlight: WorkflowSnapshot = {
      ...base,
      queues: base.queues.map((q) =>
        q.queueId === DEFAULT_QUEUE_ID
          ? {
              ...q,
              tasks: [
                {
                  id: taskId,
                  label: 'no run id yet',
                  enqueuedAt: new Date(1_700_000_000_000).toISOString(),
                  startedAt: new Date(1_700_000_000_000).toISOString(),
                  updatedAt: new Date(1_700_000_000_000).toISOString(),
                  completedAt: null,
                  status: 'in-flight',
                  retryCount: 0,
                  lastErrorSummary: null,
                  pausedReason: null,
                  currentPhase: PHASE_ID,
                  queueId: DEFAULT_QUEUE_ID,
                  position: 0,
                  pauseCause: null,
                  currentPipelineId: SPECKIT_PIPELINE_ID,
                  hasOnDiskLogs: true,
                  phaseProgress: null
                }
              ]
            }
          : q
      )
    };
    const emptySnapshot: WorkflowSnapshot = {
      ...base,
      queues: base.queues.map((q) =>
        q.queueId === DEFAULT_QUEUE_ID ? { ...q, tasks: [] } : q
      )
    };

    const projector = controlledProjector(() => withSyntheticInFlight);
    const h = buildHarness(projector, {
      findById: () => null
    });

    const started = await h.service.start({
      selection: {
        queueId: DEFAULT_QUEUE_ID,
        taskId,
        pipelineId: SPECKIT_PIPELINE_ID,
        phaseId: PHASE_ID,
        iterationN: 1
      }
    });
    expect(started.outcome).toBe('success');
    expect(h.appended).toContainEqual({
      runId: `task:${taskId}`,
      eventType: 'phase-log-tail-started',
      payloadTaskId: taskId,
      reason: undefined
    });

    // Automatic stop when task leaves in-flight also preserves task:<taskId> + payload.taskId
    projector.publish(emptySnapshot);
    await vi.waitFor(() => {
      expect(h.appended).toContainEqual({
        runId: `task:${taskId}`,
        eventType: 'phase-log-tail-stopped',
        payloadTaskId: taskId,
        reason: 'phase-complete'
      });
    });
  });
});
