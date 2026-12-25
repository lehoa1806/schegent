// Unit tests for GuardedRunService (T012 / FR-006..FR-010).
//
// Covers contract obligations from
// `specs/007-principal-review-remediation/contracts/guarded-run-service.md`:
// - schedule-while-foreign-fresh-lock → rejected-foreign-lock
// - schedule-while-paused → rejected-paused
// - schedule-while-running (lock held by self) → enqueued
// - start-while-running → rejected-already-running (defense-in-depth;
//   operator entry points are wired through scheduleOrEnqueue per
//   feature 017 BUG-003 / FR-036)
// - early-validation failure → rejected-validation, lock NOT acquired
// - successful enqueue → enqueued exactly once

import { describe, expect, it, vi } from 'vitest';
import {
  GuardedRunService,
  SCHEDULED_START_MAX_HORIZON_MS,
  ScheduledStartHorizonError,
  type GuardedScheduleRequest
} from '../../../src/services/guarded-run-service';
import { QueueManager } from '../../../src/queue/queue-manager';
import {
  WorkspaceLockManager,
  STALENESS_THRESHOLD_MS,
  type Clock,
  type Scheduler
} from '../../../src/state/lock';
import {
  QueueMutationRejected,
  WorkspaceStateStore
} from '../../../src/state/workspace-state';
import type { QueueLifecycle } from '../../../src/contracts/snapshot-vocabulary';
import type {
  PipelineCatalog,
  PipelineDef
} from '../../../src/config/pipeline-config';
import { FakeMemento } from '../../fixtures/state/ownership-harness';

function makeCatalog(pipelineIds: readonly string[]): PipelineCatalog {
  const pipelines: PipelineDef[] = pipelineIds.map((id) => ({
    id,
    name: id,
    phases: ['speckit-specify']
  }));
  const pipelinesById = new Map<string, PipelineDef>();
  for (const p of pipelines) pipelinesById.set(p.id, p);
  return {
    phases: [],
    pipelines,
    models: { claude: [], codex: [], agy: [] },
    defaultPipelineId: pipelineIds[0] ?? 'default',
    phasesById: new Map(),
    pipelinesById
  };
}

const noopScheduler: Scheduler = {
  setInterval(_fn, _ms) {
    return { clear() {} };
  }
};

class MutableClock implements Clock {
  private t: number;
  constructor(initial: number) {
    this.t = initial;
  }
  now(): number {
    return this.t;
  }
  set(t: number): void {
    this.t = t;
  }
  advance(delta: number): void {
    this.t += delta;
  }
}

function makeLogger() {
  return {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    sanitize: vi.fn((s: string) => s)
  };
}

function makeAudit() {
  return {
    append: vi.fn(async () => ({}) as unknown as import('../../../src/audit/audit-entry').AuditEntry)
  };
}

interface FakeController {
  running: boolean;
  startNew: ReturnType<typeof vi.fn>;
  getCatalog: ReturnType<typeof vi.fn>;
}

function makeController(
  initialRunning = false,
  catalog: PipelineCatalog = makeCatalog(['speckit-default'])
): FakeController {
  const c: FakeController = {
    running: initialRunning,
    startNew: vi.fn(),
    getCatalog: vi.fn(() => catalog)
  };
  c.startNew.mockResolvedValue(undefined);
  return c;
}

interface Harness {
  /** The store's backing memento, so a test can make a write fail. */
  memento: FakeMemento;
  store: WorkspaceStateStore;
  queue: QueueManager;
  lock: WorkspaceLockManager;
  controller: FakeController;
  logger: ReturnType<typeof makeLogger>;
  audit: ReturnType<typeof makeAudit>;
  service: GuardedRunService;
  clock: MutableClock;
  ownerId: string;
  /**
   * FR-R3-136 (FR-008) — a mutable box rather than the boolean the service was
   * built with, so a test can flip trust *after* construction. That is the case
   * that distinguishes a re-read from a captured value, and it is the only way
   * the requirement can be asserted at all.
   */
  trust: { value: boolean };
}

async function makeHarness(opts?: {
  ownerId?: string;
  controllerRunning?: boolean;
  catalog?: PipelineCatalog;
  trusted?: boolean;
  checkSpendCapConfig?: () => string | null;
}): Promise<Harness> {
  const ownerId = opts?.ownerId ?? 'self-window';
  const controller = makeController(opts?.controllerRunning ?? false, opts?.catalog);
  const memento = new FakeMemento();
  const store = new WorkspaceStateStore(memento);
  await store.initialize();
  const queue = new QueueManager(store);
  const clock = new MutableClock(1_000_000);
  const lock = new WorkspaceLockManager(store, ownerId, clock, noopScheduler);

  const logger = makeLogger();
  const audit = makeAudit();

  // FR-R3-136 (FR-008) — trusted unless a test says otherwise, which keeps
  // every pre-existing row in this file exercising the behaviour it was written
  // for. The untrusted rows live in the trust-specific describe block.
  const trust = { value: opts?.trusted ?? true };

  const service = new GuardedRunService({
    isWorkspaceTrusted: () => trust.value,
    lock,
    queue,
    controller: controller as unknown as import('../../../src/controller/workflow-controller').SchegentWorkflowController,
    logger: logger as unknown as import('../../../src/lib/logger').SanitizedLogger,
    audit: audit as unknown as import('../../../src/audit/audit-log-writer').AuditLogWriter,
    store,
    clock: () => clock.now(),
    ...(opts?.catalog ? { catalogProvider: () => opts.catalog as PipelineCatalog } : {}),
    ...(opts?.checkSpendCapConfig ? { checkSpendCapConfig: opts.checkSpendCapConfig } : {})
  });

  return {
    memento,
    store,
    queue,
    lock,
    controller,
    logger,
    audit,
    service,
    clock,
    ownerId,
    trust
  };
}

describe('GuardedRunService.scheduleOrEnqueue (FR-006/FR-007/FR-008)', () => {
  it('rejects with rejected-foreign-lock when a fresh foreign lock is present', async () => {
    const h = await makeHarness();
    const now = h.clock.now();
    await h.store.setLock({
      ownerId: 'other-window',
      acquiredAt: now - 1_000,
      heartbeatAt: now - 1_000 // fresh: age (1s) < STALENESS_THRESHOLD_MS
    });

    const result = await h.service.scheduleOrEnqueue({
      description: 'feature x',
      scheduledAt: now,
      via: 'command-palette'
    });

    expect(result.outcome).toBe('rejected-foreign-lock');
    expect(result.reason).toMatch(/foreign-fresh:other-window/);
    expect(h.store.getQueue('default').requests).toHaveLength(0);
    expect(h.audit.append).toHaveBeenCalledTimes(1);
  });

  it('allows enqueue when foreign lock has expired (older than staleness threshold)', async () => {
    const h = await makeHarness();
    const now = h.clock.now();
    await h.store.setLock({
      ownerId: 'other-window',
      acquiredAt: now - STALENESS_THRESHOLD_MS - 5_000,
      heartbeatAt: now - STALENESS_THRESHOLD_MS - 5_000 // stale
    });

    const result = await h.service.scheduleOrEnqueue({
      description: 'feature x',
      scheduledAt: now,
      via: 'command-palette'
    });

    expect(result.outcome).toBe('enqueued');
    expect(h.store.getQueue('default').requests).toHaveLength(1);
  });

  it('rejects with rejected-paused when the queue is paused', async () => {
    const h = await makeHarness();
    await h.queue.setQueuePausedState(true, undefined, 'operator-paused', 'operator');

    const result = await h.service.scheduleOrEnqueue({
      description: 'feature x',
      scheduledAt: h.clock.now(),
      via: 'command-palette'
    });

    expect(result.outcome).toBe('rejected-paused');
    expect(h.store.getQueue('default').requests).toHaveLength(0);
    expect(h.audit.append).toHaveBeenCalledTimes(1);
  });

  it('enqueues a new item behind the in-flight one when controller is running and lock is held by self', async () => {
    const h = await makeHarness({ controllerRunning: true });
    // Acquire self lock so foreign-lock check passes.
    const acquired = await h.lock.tryAcquire();
    expect(acquired.acquired).toBe(true);
    // Simulate an in-flight item.
    const first = await h.queue.enqueue('first');
    await h.queue.markInFlight(first.id, 'run-1');

    const result = await h.service.scheduleOrEnqueue({
      description: 'second',
      scheduledAt: h.clock.now(),
      via: 'command-palette'
    });

    expect(result.outcome).toBe('enqueued');
    expect(h.store.getQueue('default').requests).toHaveLength(2);
    expect(h.controller.startNew).not.toHaveBeenCalled();
  });

  // Feature 017 — BUG-003 regression. Operator submission via Dashboard /
  // Command Palette routes through `scheduleOrEnqueue` and MUST persist
  // the new FeatureRequest as `pending` even when `controller.running`
  // is true. The legacy `'rejected-already-running'` outcome MUST NOT
  // be returned on a `controller.running` basis.
  it('accepts submissions via `dashboard-submit` while the controller is running and never returns rejected-already-running', async () => {
    const h = await makeHarness({ controllerRunning: true });
    const acquired = await h.lock.tryAcquire();
    expect(acquired.acquired).toBe(true);
    const first = await h.queue.enqueue('first');
    await h.queue.markInFlight(first.id, 'run-1');

    const result = await h.service.scheduleOrEnqueue({
      description: 'second',
      scheduledAt: h.clock.now(),
      via: 'dashboard-submit'
    });

    expect(result.outcome).toBe('enqueued');
    expect(result.outcome).not.toBe('rejected-already-running');
    const pending = h.store
      .getQueue('default')
      .requests.filter((r) => r.status === 'pending');
    expect(pending).toHaveLength(1);
    expect(pending[0]?.description).toBe('second');
    expect(h.controller.startNew).not.toHaveBeenCalled();
  });

  it('rejects empty descriptions with rejected-validation', async () => {
    const h = await makeHarness();
    const result = await h.service.scheduleOrEnqueue({
      description: '   ',
      scheduledAt: h.clock.now(),
      via: 'command-palette'
    });
    expect(result.outcome).toBe('rejected-validation');
    expect(result.reason).toBe('description-empty');
    expect(h.store.getQueue('default').requests).toHaveLength(0);
  });

  it('rejects descriptions exceeding the 32k cap with rejected-validation', async () => {
    const h = await makeHarness();
    const tooLong = 'x'.repeat(33_000);
    const result = await h.service.scheduleOrEnqueue({
      description: tooLong,
      scheduledAt: h.clock.now(),
      via: 'command-palette'
    });
    expect(result.outcome).toBe('rejected-validation');
    expect(result.reason).toBe('description-too-long');
    expect(h.store.getQueue('default').requests).toHaveLength(0);
  });
});

describe('GuardedRunService — rejection auditing', () => {
  // Relocated from the retired `startNow` suite. `emitRejection` is shared, so
  // the payload contract still needs a test; only the operation it reports
  // changed, because `schedule` is now the sole operation the service performs.
  it('emits an audit record on every rejection so operators can observe attempted bypasses', async () => {
    const h = await makeHarness();
    await h.service.scheduleOrEnqueue({
      description: '',
      scheduledAt: h.clock.now(),
      via: 'command-palette'
    });
    expect(h.audit.append).toHaveBeenCalled();
    const calls = h.audit.append.mock.calls as unknown as Array<
      Array<{ eventType: string; outcome: string; payload: Record<string, unknown> }>
    >;
    const call = calls[0][0];
    expect(call.eventType).toBe('warning');
    expect(call.outcome).toBe('failure');
    expect(call.payload.source).toBe('guarded-run-service');
    expect(call.payload.operation).toBe('schedule');
    expect(call.payload.outcome).toBe('rejected-validation');
  });
});

describe('GuardedRunService — pipelineId & rerun (T020/T021/T022)', () => {
  it('scheduleOrEnqueue preserves pipelineId on the enqueued FeatureRequest', async () => {
    const h = await makeHarness({
      catalog: makeCatalog(['speckit-default', 'fast-fix'])
    });
    const result = await h.service.scheduleOrEnqueue({
      description: 'do thing',
      scheduledAt: h.clock.now(),
      via: 'command-palette',
      pipelineId: 'fast-fix'
    });
    expect(result.outcome).toBe('enqueued');
    expect(h.store.getQueue('default').requests[0]?.pipelineId).toBe('fast-fix');
  });

  it('scheduleOrEnqueue rejects an unknown pipelineId with rejected-validation', async () => {
    const h = await makeHarness({
      catalog: makeCatalog(['speckit-default'])
    });
    const result = await h.service.scheduleOrEnqueue({
      description: 'do thing',
      scheduledAt: h.clock.now(),
      via: 'command-palette',
      pipelineId: 'unknown-pipeline'
    });
    expect(result.outcome).toBe('rejected-validation');
    expect(result.reason).toMatch(/pipeline-id-unknown:unknown-pipeline/);
    expect(h.store.getQueue('default').requests).toHaveLength(0);
  });

  it('scheduleOrEnqueue preserves the rerun block on the enqueued FeatureRequest', async () => {
    const h = await makeHarness({
      catalog: makeCatalog(['speckit-default'])
    });
    const result = await h.service.scheduleOrEnqueue({
      description: 'do thing',
      scheduledAt: h.clock.now(),
      via: 'rerun-from-history',
      pipelineId: 'speckit-default',
      rerun: {
        originalRunId: 'run-prev',
        originalDescription: 'do thing',
        reason: 'manual'
      }
    });
    expect(result.outcome).toBe('enqueued');
    const enqueued = h.store.getQueue('default').requests[0];
    expect(enqueued?.rerun).toBeDefined();
    expect(enqueued?.rerun?.originalRunId).toBe('run-prev');
    expect(enqueued?.rerun?.reason).toBe('manual');
  });

  it('rejects rerun without pipelineId (T022 invariant: rerun-requires-pipeline-id)', async () => {
    const h = await makeHarness({
      catalog: makeCatalog(['speckit-default'])
    });
    const result = await h.service.scheduleOrEnqueue({
      description: 'do thing',
      scheduledAt: h.clock.now(),
      via: 'rerun-from-history',
      // pipelineId deliberately omitted
      rerun: {
        originalRunId: 'run-prev',
        originalDescription: 'do thing',
        reason: 'manual'
      }
    });
    expect(result.outcome).toBe('rejected-validation');
    expect(result.reason).toBe('rerun-requires-pipeline-id');
    // Validation rejects before the queue write; no lock is taken either way.
    expect(h.store.getLock()).toBeNull();
    expect(h.store.getQueue('default').requests).toHaveLength(0);
  });

  it('rejects rerun with an invalid reason value', async () => {
    const h = await makeHarness({
      catalog: makeCatalog(['speckit-default'])
    });
    const result = await h.service.scheduleOrEnqueue({
      description: 'do thing',
      scheduledAt: h.clock.now(),
      via: 'rerun-from-history',
      pipelineId: 'speckit-default',
      rerun: {
        originalRunId: 'run-prev',
        originalDescription: 'do thing',
        reason: 'bogus' as 'manual'
      }
    });
    expect(result.outcome).toBe('rejected-validation');
    expect(result.reason).toBe('rerun-reason-invalid');
  });
});

describe('GuardedRunService — sanitization', () => {
  it('passes reason strings through logger.sanitize() before returning or auditing', async () => {
    const h = await makeHarness();
    // Inject a foreign lock whose ownerId would be sanitized.
    await h.store.setLock({
      ownerId: 'other-window-sk-secret',
      acquiredAt: h.clock.now() - 1_000,
      heartbeatAt: h.clock.now() - 1_000
    });
    h.logger.sanitize.mockImplementation((s: string) => s.replace('sk-secret', '[REDACTED]'));

    const result = await h.service.scheduleOrEnqueue({
      description: 'feature',
      scheduledAt: h.clock.now(),
      via: 'webview'
    });
    expect(result.outcome).toBe('rejected-foreign-lock');
    expect(result.reason).toContain('[REDACTED]');
    expect(result.reason).not.toContain('sk-secret');
  });
});

// FR-R3-136 (FR-008) — admission refuses on its own account.
//
// The point of these rows is that there is no command wrapper anywhere in them.
// `registerGuardedCommand` covers the palette and `message-router` covers the
// sidebar, but the drain and the scheduled-start timers call this service
// directly, so a trust check that lived only in the wrappers would leave the
// timer path — the recovery path, the one that fires without an operator present
// — admitting runs in an untrusted workspace.
describe('GuardedRunService — workspace trust (FR-R3-136)', () => {
  it('refuses a well-formed enqueue while untrusted, with a named reason', async () => {
    const h = await makeHarness({ trusted: false });
    const result = await h.service.scheduleOrEnqueue({
      description: 'a perfectly valid feature request',
      scheduledAt: h.clock.now(),
      via: 'command-palette',
      pipelineId: 'speckit-default'
    });
    // Not `rejected-validation`: the request was fine.
    expect(result.outcome).toBe('rejected-untrusted');
    expect(result.reason).toBe('workspace-untrusted');
  });

  it('persists nothing when it refuses', async () => {
    // The assertion that makes the refusal worth having. An outcome string with
    // a queued row behind it would be a refusal in name only.
    const h = await makeHarness({ trusted: false });
    const before = h.store.getQueue('default');
    await h.service.scheduleOrEnqueue({
      description: 'a perfectly valid feature request',
      scheduledAt: h.clock.now(),
      via: 'auto-drain'
    });
    const after = h.store.getQueue('default');
    expect(after.requests.length).toBe(before.requests.length);
    expect(after.queueLifecycle).toBe(before.queueLifecycle);
    expect(after.scheduledStartAt).toBe(before.scheduledStartAt);
  });

  it('refuses before validation, so a bad request still reports the trust reason', async () => {
    // Ordering, asserted. If the description validator ran first, an untrusted
    // window would be told its description was empty — sending the operator to
    // fix the wrong thing, and reporting an outcome the well-formed request
    // would not have produced.
    const h = await makeHarness({ trusted: false });
    const result = await h.service.scheduleOrEnqueue({
      description: '   ',
      scheduledAt: h.clock.now(),
      via: 'webview'
    });
    expect(result.outcome).toBe('rejected-untrusted');
  });

  it('refuses every applyStartQueueIntent mode while untrusted', async () => {
    const h = await makeHarness({ trusted: false });
    for (const startMode of ['now', 'scheduled', 'cancel-schedule'] as const) {
      const result = await h.service.applyStartQueueIntent({
        startMode,
        scheduledStartAt: h.clock.now() + 60_000,
        source: 'operator-restart'
      });
      expect(result.outcome, `startMode=${startMode}`).toBe('rejected-untrusted');
    }
    // `cancel-schedule` would have returned `noop` on an unscheduled queue even
    // without a guard, so the persisted state is checked too rather than trusting
    // three outcome strings.
    expect(h.store.getQueue('default').queueLifecycle).toBe('active-empty');
  });

  it('re-reads trust on every admission, in both directions', async () => {
    // The same property `registerGuardedCommand` carries, asserted at the
    // service. A boolean captured in the constructor passes the first row and
    // fails the second.
    const h = await makeHarness({ trusted: false });
    const req = {
      description: 'a perfectly valid feature request',
      scheduledAt: h.clock.now(),
      via: 'command-palette' as const,
      pipelineId: 'speckit-default'
    };
    expect((await h.service.scheduleOrEnqueue(req)).outcome).toBe('rejected-untrusted');

    h.trust.value = true;
    expect((await h.service.scheduleOrEnqueue(req)).outcome).toBe('enqueued');

    h.trust.value = false;
    expect((await h.service.scheduleOrEnqueue(req)).outcome).toBe('rejected-untrusted');
  });

  it('admits a trusted enqueue — the control for every row above', async () => {
    // Without this, every assertion above is satisfied by a service that
    // refuses unconditionally.
    const h = await makeHarness();
    const result = await h.service.scheduleOrEnqueue({
      description: 'a perfectly valid feature request',
      scheduledAt: h.clock.now(),
      via: 'command-palette',
      pipelineId: 'speckit-default'
    });
    expect(result.outcome).toBe('enqueued');
  });

  it('logs the refusal once and audits it, with no description in either', async () => {
    const h = await makeHarness({ trusted: false });
    await h.service.scheduleOrEnqueue({
      description: 'a-description-that-must-not-be-logged',
      scheduledAt: h.clock.now(),
      via: 'webview'
    });
    expect(h.logger.warn).toHaveBeenCalledTimes(1);
    expect(h.audit.append).toHaveBeenCalledTimes(1);
    // CLAUDE.md: never log request payloads. The description is operator text.
    const written = JSON.stringify([
      h.logger.warn.mock.calls,
      h.audit.append.mock.calls
    ]);
    expect(written).not.toContain('a-description-that-must-not-be-logged');
    expect(written).toContain('workspace-untrusted');
  });
});

// FR-R4-F05 (T13; contract F, F7, F9; FR-016, FR-017; SC-005) — a validation refusal and a
// storage fault are different outcomes, and neither carries the exception.
//
// The enqueue `try` used to cover `queue.enqueue` AND the start-intent step after it,
// and its catch reported anything as `rejected-validation` with the exception's message
// as the reason. A memento write that failed therefore told the operator their request
// was invalid, put a path into an audit row, and a failure in the start-intent step
// AFTER the commit reported a rejection for a task that was in the queue.
describe('GuardedRunService — enqueue failures (FR-R4-F05)', () => {
  const PATH = '/synthetic/home/user-252/secret.txt';

  const request = (h: Harness) => ({
    description: 'a perfectly valid feature request',
    scheduledAt: h.clock.now(),
    via: 'webview' as const,
    pipelineId: 'speckit-default'
  });

  function auditRows(h: Harness): Array<{
    eventType: string;
    outcome: string;
    payload: Record<string, unknown>;
  }> {
    return (
      h.audit.append.mock.calls as unknown as Array<
        Array<{ eventType: string; outcome: string; payload: Record<string, unknown> }>
      >
    ).map((call) => call[0]);
  }

  it('reports a queue rule refusal as rejected-validation with its code', async () => {
    const h = await makeHarness();
    vi.spyOn(h.queue, 'enqueue').mockRejectedValueOnce(
      new QueueMutationRejected('task-cap-reached', `cap reached at ${PATH}`)
    );

    const result = await h.service.scheduleOrEnqueue(request(h));

    expect(result).toEqual({ outcome: 'rejected-validation', reason: 'task-cap-reached' });
    expect(JSON.stringify([result, auditRows(h)])).not.toContain('user-252');
  });

  it('reports a failed memento write as failed-storage with the fixed code, and no marker', async () => {
    const h = await makeHarness();
    vi.spyOn(h.memento, 'update').mockRejectedValue(new Error(`EACCES: cannot write ${PATH}`));

    const result = await h.service.scheduleOrEnqueue(request(h));

    expect(result).toEqual({ outcome: 'failed-storage', reason: 'queue-state-unavailable' });
    expect(JSON.stringify(result)).not.toContain('user-252');
    // The detail is not lost: it goes to the log, through describeFailure.
    expect(JSON.stringify(h.logger.warn.mock.calls)).toContain('user-252');
  });

  it('keeps the rejection row to its event type, outcome and five payload fields', async () => {
    const h = await makeHarness();
    vi.spyOn(h.memento, 'update').mockRejectedValue(new Error(`EACCES: cannot write ${PATH}`));

    await h.service.scheduleOrEnqueue(request(h));

    const rows = auditRows(h);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ eventType: 'warning', outcome: 'failure' });
    expect(Object.keys(rows[0]?.payload ?? {}).sort()).toEqual([
      'operation',
      'outcome',
      'reason',
      'source',
      'via'
    ]);
    expect(rows[0]?.payload).toMatchObject({
      source: 'guarded-run-service',
      operation: 'schedule',
      outcome: 'failed-storage',
      via: 'webview',
      reason: 'queue-state-unavailable'
    });
    expect(JSON.stringify(rows)).not.toContain('user-252');
  });

  it('reports a fence it could not verify as failed-storage', async () => {
    const h = await makeHarness();
    vi.spyOn(h.queue, 'enqueue').mockRejectedValueOnce(
      new QueueMutationRejected('fence-unverifiable', `could not read ${PATH}`)
    );

    const result = await h.service.scheduleOrEnqueue(request(h));

    expect(result).toEqual({ outcome: 'failed-storage', reason: 'queue-state-unavailable' });
  });

  it('reports enqueued, with the item id, when the start-intent step fails after the commit', async () => {
    const h = await makeHarness();
    // A private seam, forced to fail: nothing a request can set makes the real
    // step throw on demand, and the claim is about what happens AFTER the commit.
    vi.spyOn(
      h.service as unknown as { applyStartIntentPolicy: () => Promise<unknown> },
      'applyStartIntentPolicy'
    ).mockRejectedValueOnce(new Error(`start intent failed at ${PATH}`));

    const result = await h.service.scheduleOrEnqueue(request(h));

    expect(result.outcome).toBe('enqueued');
    expect(result.queueItemId).toBeDefined();
    expect(result.lifecycleAfter).toBeUndefined();
    expect(h.store.getQueue('default').requests).toHaveLength(1);
    expect(JSON.stringify(result)).not.toContain('user-252');
    expect(auditRows(h)).toHaveLength(0);
    expect(JSON.stringify(h.logger.warn.mock.calls)).toContain('user-252');
  });
});

describe("GuardedRunService — a Workflow's next node (spec 261 FR-009, rules 32 and 33)", () => {
  const nextNode = (h: Harness): GuardedScheduleRequest => ({
    description: 'next node',
    scheduledAt: h.clock.now(),
    via: 'webview',
    continuesWorkflow: true
  });

  const firstAdmission = (h: Harness): GuardedScheduleRequest => ({
    description: 'first admission',
    scheduledAt: h.clock.now(),
    via: 'webview'
  });

  async function setLifecycle(h: Harness, queueLifecycle: QueueLifecycle): Promise<void> {
    await h.store.setQueue({
      ...h.store.getQueue('default'),
      queueLifecycle,
      pauseSource: null,
      scheduledStartAt: null,
      scheduledStartSource: null,
      updatedAt: h.clock.now()
    });
  }

  it('leaves a queue the last leaf ran dry unheld, so the funnel can start the node', async () => {
    const h = await makeHarness();
    await setLifecycle(h, 'active-empty');

    const result = await h.service.scheduleOrEnqueue(nextNode(h));

    expect(result).toMatchObject({ outcome: 'enqueued', lifecycleAfter: 'active-empty' });
    expect(h.store.getQueue('default').queueLifecycle).toBe('active-empty');
    expect(h.store.getQueue('default').requests).toHaveLength(1);
    expect(h.audit.append).not.toHaveBeenCalled();
  });

  it('reports the lifecycle it found on a queue already working, and changes nothing', async () => {
    const h = await makeHarness();
    await setLifecycle(h, 'running');

    const result = await h.service.scheduleOrEnqueue(nextNode(h));

    expect(result).toMatchObject({ outcome: 'enqueued', lifecycleAfter: 'running' });
    expect(h.audit.append).not.toHaveBeenCalled();
  });

  it('never moves a queue held for its Start: the node waits with everything else', async () => {
    const h = await makeHarness();
    await setLifecycle(h, 'idle-pending');

    const result = await h.service.scheduleOrEnqueue(nextNode(h));

    expect(result).toMatchObject({ outcome: 'enqueued', lifecycleAfter: 'idle-pending' });
    expect(h.store.getQueue('default').queueLifecycle).toBe('idle-pending');
    expect(h.audit.append).not.toHaveBeenCalled();
  });

  it('waits behind a queue pause, where new work is refused and the pause stays', async () => {
    const h = await makeHarness();
    await h.queue.setQueuePausedState(true, undefined, 'operator-paused', 'operator');

    await expect(h.service.scheduleOrEnqueue(firstAdmission(h))).resolves.toMatchObject({
      outcome: 'rejected-paused'
    });
    expect(h.store.getQueue('default').requests).toHaveLength(0);

    const result = await h.service.scheduleOrEnqueue(nextNode(h));

    expect(result).toMatchObject({ outcome: 'enqueued', lifecycleAfter: 'operator-paused' });
    expect(h.store.getQueue('default').queueLifecycle).toBe('operator-paused');
    expect(h.store.getQueue('default').requests).toHaveLength(1);
  });

  it('leaves a first admission on an empty queue behind the Start hold (feature 065)', async () => {
    const h = await makeHarness();
    await setLifecycle(h, 'active-empty');

    const result = await h.service.scheduleOrEnqueue(firstAdmission(h));

    expect(result).toMatchObject({ outcome: 'enqueued', lifecycleAfter: 'idle-pending' });
    expect(h.store.getQueue('default').queueLifecycle).toBe('idle-pending');
  });

  it('still answers to every other gate: an untrusted workspace refuses it', async () => {
    const h = await makeHarness({ trusted: false });
    await setLifecycle(h, 'active-empty');

    const result = await h.service.scheduleOrEnqueue(nextNode(h));

    expect(result.outcome).toBe('rejected-untrusted');
    expect(h.store.getQueue('default').requests).toHaveLength(0);
  });

  it('places a continuing node ahead of other pending rows so peekNextPending starts it before a queued sibling (BUG-001 / BUG-002)', async () => {
    const h = await makeHarness();
    await setLifecycle(h, 'running');

    const a1 = await h.service.scheduleOrEnqueue({ ...firstAdmission(h), description: 'workflow-A node-1' });
    const b1 = await h.service.scheduleOrEnqueue({ ...firstAdmission(h), description: 'workflow-B node-1' });
    expect(a1.outcome).toBe('enqueued');
    expect(b1.outcome).toBe('enqueued');
    if (a1.outcome !== 'enqueued' || a1.queueItemId === undefined) throw new Error('expected a1 id');
    if (b1.outcome !== 'enqueued' || b1.queueItemId === undefined) throw new Error('expected b1 id');

    await h.queue.markInFlight(a1.queueItemId, 'run-a1');
    await h.queue.finish(a1.queueItemId, 'completed');

    const a2 = await h.service.scheduleOrEnqueue({ ...nextNode(h), description: 'workflow-A node-2' });
    expect(a2.outcome).toBe('enqueued');
    if (a2.outcome !== 'enqueued' || a2.queueItemId === undefined) throw new Error('expected a2 id');

    expect(h.queue.peekNextPending('default')?.id).toBe(a2.queueItemId);
    const pendingIds = h.store
      .getQueue('default')
      .requests.filter((request) => request.status === 'pending')
      .sort((left, right) => left.position - right.position)
      .map((request) => request.id);
    expect(pendingIds).toEqual([a2.queueItemId, b1.queueItemId]);
  });

  it('places a continuing node ahead of pending siblings behind an operator pause, and starts it first once resumed', async () => {
    const h = await makeHarness();
    await setLifecycle(h, 'running');

    const b1 = await h.service.scheduleOrEnqueue({ ...firstAdmission(h), description: 'workflow-B node-1' });
    if (b1.outcome !== 'enqueued' || b1.queueItemId === undefined) throw new Error('expected b1 id');

    await h.queue.setQueuePausedState(true, undefined, 'operator-paused', 'operator');
    const a2 = await h.service.scheduleOrEnqueue({ ...nextNode(h), description: 'workflow-A node-2' });
    expect(a2).toMatchObject({ outcome: 'enqueued', lifecycleAfter: 'operator-paused' });
    if (a2.outcome !== 'enqueued' || a2.queueItemId === undefined) throw new Error('expected a2 id');

    expect(h.queue.peekNextPending('default')).toBeNull();
    await h.queue.setQueuePausedState(false, undefined, undefined, 'operator');
    expect(h.queue.peekNextPending('default')?.id).toBe(a2.queueItemId);
  });

  it('places a continuing node ahead of pending siblings behind an idle-pending Start hold, and starts it first once released (rules 32 and 33)', async () => {
    const h = await makeHarness();
    await setLifecycle(h, 'idle-pending');

    const b1 = await h.service.scheduleOrEnqueue({ ...firstAdmission(h), description: 'workflow-B node-1' });
    if (b1.outcome !== 'enqueued' || b1.queueItemId === undefined) throw new Error('expected b1 id');
    expect(h.store.getQueue('default').queueLifecycle).toBe('idle-pending');

    const a2 = await h.service.scheduleOrEnqueue({ ...nextNode(h), description: 'workflow-A node-2' });
    expect(a2).toMatchObject({ outcome: 'enqueued', lifecycleAfter: 'idle-pending' });
    if (a2.outcome !== 'enqueued' || a2.queueItemId === undefined) throw new Error('expected a2 id');
    expect(h.store.getQueue('default').queueLifecycle).toBe('idle-pending');

    const started = await h.service.applyStartQueueIntent(
      { startMode: 'now', source: 'operator-restart' },
      { queueId: 'default' }
    );
    expect(started).toMatchObject({ outcome: 'applied', lifecycleAfter: 'running' });
    expect(h.queue.peekNextPending('default')?.id).toBe(a2.queueItemId);
  });

  it('honors an explicit position even when continuesWorkflow is set', async () => {
    const h = await makeHarness();
    await setLifecycle(h, 'running');

    const b1 = await h.service.scheduleOrEnqueue({ ...firstAdmission(h), description: 'workflow-B node-1' });
    const c1 = await h.service.scheduleOrEnqueue({ ...firstAdmission(h), description: 'workflow-C node-1' });
    if (b1.outcome !== 'enqueued' || b1.queueItemId === undefined) throw new Error('expected b1 id');
    if (c1.outcome !== 'enqueued' || c1.queueItemId === undefined) throw new Error('expected c1 id');

    const a2 = await h.service.scheduleOrEnqueue({
      ...nextNode(h),
      description: 'workflow-A node-2 at explicit position',
      position: 2
    });
    if (a2.outcome !== 'enqueued' || a2.queueItemId === undefined) throw new Error('expected a2 id');

    const pendingIds = h.store
      .getQueue('default')
      .requests.filter((request) => request.status === 'pending')
      .sort((left, right) => left.position - right.position)
      .map((request) => request.id);
    expect(pendingIds).toEqual([b1.queueItemId, c1.queueItemId, a2.queueItemId]);
  });
});

describe('Round 10 H14 / M068 / M113 — default-queue admission, atomic refusal parity, and spend-cap gate', () => {
  const dummyConnectedRun = {
    id: 'crun-1',
    workflowId: 'wf-1',
    queueId: 'default'
  } as unknown as import('../../../src/state/connected-workflow-run').ConnectedWorkflowRun;

  function atomicInput(req: GuardedScheduleRequest) {
    return {
      req,
      connectedRun: dummyConnectedRun,
      mutateControlLedger: async (rawLedger: unknown) => ({
        ok: true as const,
        nextLedger: rawLedger
      })
    };
  }

  async function configureSecondDefaultQueue(h: Harness): Promise<string> {
    const created = await h.queue.createQueue('Secondary');
    expect(created.ok).toBe(true);
    const q2Id = created.queueId!;
    await h.store.setDefaultQueueId(q2Id);
    return q2Id;
  }

  it('H14(a) — when configured default is Q2 and default is paused while Q2 is open, enqueue without queueId accepts on Q2', async () => {
    const h = await makeHarness();
    const q2Id = await configureSecondDefaultQueue(h);
    await h.queue.setQueuePausedState(true, 'default', 'operator-paused', 'operator');

    const res = await h.service.scheduleOrEnqueue({
      description: 'task for configured default',
      scheduledAt: h.clock.now(),
      via: 'webview',
      startIntent: { startMode: 'now', source: 'operator-chooser' }
    });

    expect(res).toMatchObject({ outcome: 'enqueued', queueId: q2Id, lifecycleAfter: 'running' });
    expect(h.store.getQueue(q2Id).requests).toHaveLength(1);
    expect(h.store.getQueue(q2Id).queueLifecycle).toBe('running');
    expect(h.store.getQueue('default').requests).toHaveLength(0);
    expect(h.store.getQueue('default').queueLifecycle).toBe('operator-paused');
  });

  it('H14(b) — when configured default is Q2 and Q2 is paused while default is idle, enqueue without queueId refuses', async () => {
    const h = await makeHarness();
    const q2Id = await configureSecondDefaultQueue(h);
    await h.queue.setQueuePausedState(true, q2Id, 'operator-paused', 'operator');

    const res = await h.service.scheduleOrEnqueue({
      description: 'blocked by Q2 pause',
      scheduledAt: h.clock.now(),
      via: 'webview'
    });

    expect(res).toMatchObject({ outcome: 'rejected-paused', reason: 'queue-paused' });
    expect(h.store.getQueue(q2Id).requests).toHaveLength(0);
    expect(h.store.getQueue('default').requests).toHaveLength(0);
  });

  it('H14(c) — horizon rejection audits the configured default queueId on both scheduleOrEnqueue and atomic composable launch', async () => {
    const h = await makeHarness();
    const q2Id = await configureSecondDefaultQueue(h);
    const overHorizon = h.clock.now() + SCHEDULED_START_MAX_HORIZON_MS + 60_000;
    const req: GuardedScheduleRequest = {
      description: 'too far out',
      scheduledAt: h.clock.now(),
      via: 'webview',
      startIntent: {
        startMode: 'scheduled',
        scheduledStartAt: overHorizon,
        source: 'programmatic-scheduled'
      }
    };

    await expect(h.service.scheduleOrEnqueue(req)).rejects.toBeInstanceOf(
      ScheduledStartHorizonError
    );
    await expect(
      h.service.admitComposableWorkflowLaunchAtomically(atomicInput(req))
    ).rejects.toBeInstanceOf(ScheduledStartHorizonError);

    const horizonEvents = (h.audit.append.mock.calls as unknown[][])
      .map((call) => call[0] as { eventType: string; payload: { queueId?: string } })
      .filter((e) => e.eventType === 'scheduled-start-horizon-rejected');
    expect(horizonEvents).toHaveLength(2);
    expect(horizonEvents[0].payload.queueId).toBe(q2Id);
    expect(horizonEvents[1].payload.queueId).toBe(q2Id);
  });

  it('M113 — refuses Run admission with invalid-spend-cap when a spend cap setting is non-numeric', async () => {
    const h = await makeHarness({
      checkSpendCapConfig: () => 'schegent.spendCap.perRunUsd'
    });
    const req: GuardedScheduleRequest = {
      description: 'blocked by invalid spend cap',
      scheduledAt: h.clock.now(),
      via: 'command-palette'
    };

    const res = await h.service.scheduleOrEnqueue(req);
    expect(res).toEqual({
      outcome: 'rejected-validation',
      reason: 'invalid-spend-cap: schegent.spendCap.perRunUsd'
    });
    const atomicRes = await h.service.admitComposableWorkflowLaunchAtomically(atomicInput(req));
    expect(atomicRes).toEqual(res);
  });

  it('M068 — scheduleOrEnqueue and admitComposableWorkflowLaunchAtomically produce identical refusals and audits across every admission check', async () => {
    type Case = {
      name: string;
      setup: () => Promise<{ h: Harness; req: GuardedScheduleRequest }>;
      expectedOutcome: string;
    };
    const cases: Case[] = [
      {
        name: 'untrusted workspace',
        setup: async () => ({
          h: await makeHarness({ trusted: false }),
          req: { description: 'ok', scheduledAt: 1_000_000, via: 'webview' }
        }),
        expectedOutcome: 'rejected-untrusted'
      },
      {
        name: 'empty description',
        setup: async () => ({
          h: await makeHarness(),
          req: { description: '   ', scheduledAt: 1_000_000, via: 'webview' }
        }),
        expectedOutcome: 'rejected-validation'
      },
      {
        name: 'invalid rerun pair',
        setup: async () => ({
          h: await makeHarness(),
          req: {
            description: 'ok',
            scheduledAt: 1_000_000,
            via: 'rerun-from-history',
            rerun: { sourceRunId: '', startPhase: 'specify', mode: 'from-phase' } as unknown as NonNullable<GuardedScheduleRequest['rerun']>
          }
        }),
        expectedOutcome: 'rejected-validation'
      },
      {
        name: 'unknown pipeline',
        setup: async () => ({
          h: await makeHarness({ catalog: makeCatalog(['speckit-default']) }),
          req: {
            description: 'ok',
            scheduledAt: 1_000_000,
            via: 'webview',
            pipelineId: 'missing-pipeline'
          }
        }),
        expectedOutcome: 'rejected-validation'
      },
      {
        name: 'invalid spend cap',
        setup: async () => ({
          h: await makeHarness({ checkSpendCapConfig: () => 'schegent.spendCap.perPhaseUsd' }),
          req: { description: 'ok', scheduledAt: 1_000_000, via: 'webview' }
        }),
        expectedOutcome: 'rejected-validation'
      },
      {
        name: 'foreign primacy lock',
        setup: async () => {
          const h = await makeHarness();
          await h.store.setLock({
            ownerId: 'other-window',
            acquiredAt: h.clock.now(),
            heartbeatAt: h.clock.now()
          });
          return {
            h,
            req: { description: 'ok', scheduledAt: h.clock.now(), via: 'webview' }
          };
        },
        expectedOutcome: 'rejected-foreign-lock'
      },
      {
        name: 'paused queue',
        setup: async () => {
          const h = await makeHarness();
          await h.queue.setQueuePausedState(true, 'default', 'operator-paused', 'operator');
          return {
            h,
            req: { description: 'ok', scheduledAt: h.clock.now(), via: 'webview' }
          };
        },
        expectedOutcome: 'rejected-paused'
      }
    ];

    for (const c of cases) {
      const a = await c.setup();
      const b = await c.setup();
      const resA = await a.h.service.scheduleOrEnqueue(a.req);
      const resB = await b.h.service.admitComposableWorkflowLaunchAtomically(atomicInput(b.req));
      expect(resA, `${c.name}: scheduleOrEnqueue`).toEqual(resB);
      expect(resA.outcome, `${c.name}: outcome`).toBe(c.expectedOutcome);
      expect(a.h.audit.append.mock.calls.length, `${c.name}: audit count`).toBe(
        b.h.audit.append.mock.calls.length
      );
      expect((a.h.audit.append.mock.calls as unknown[][])[0]?.[0], `${c.name}: audit entry`).toEqual(
        (b.h.audit.append.mock.calls as unknown[][])[0]?.[0]
      );
    }
  });
});
