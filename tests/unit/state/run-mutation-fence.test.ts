import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SanitizedLogger } from '../../../src/lib/logger';
import { unfencedCommit } from '../../../src/state/ownership-claim';
import { ExecutionLeaseManager } from '../../../src/state/execution-lease';
import { STALENESS_THRESHOLD_MS, WorkspaceLockManager } from '../../../src/state/lock';
import { QueueMutationRejected, WorkspaceStateStore } from '../../../src/state/workspace-state';
import { isSupersededRun, type WorkflowRun } from '../../../src/state/workflow-run';
import { queueResource } from '../../../src/state/ownership-registry';
import {
  createHosts,
  FakeMemento,
  ManualClock,
  ManualScheduler,
  OWNERSHIP_DIR,
  SharedOwnershipFs,
  type Host
} from '../../fixtures/state/ownership-harness';

/**
 * FR-R3-055 (H-06) — a Run that loses its lease mid-work must not commit its next
 * state mutation.
 *
 * This is the third of the item's three acceptance interleavings, and until now
 * there was nothing for it to gate: admission-time ownership was the only check,
 * so a Run whose lease had been reclaimed went on writing state that another
 * window's Run would then act on.
 *
 * The protocol chosen is (b), fence-stamped snapshots. Two halves, both asserted
 * here: the commit-point check refuses the write it can see, and the stamp lets a
 * reader disbelieve one that slipped past.
 */
let fs: SharedOwnershipFs;
let hosts: readonly Host[];
let clock: ManualClock;
let scheduler: ManualScheduler;

beforeEach(async () => {
  fs = new SharedOwnershipFs();
  hosts = await createHosts(2, fs);
  clock = new ManualClock();
  scheduler = new ManualScheduler();
});

/** A Run that satisfies `validateRunInvariants`; the fence is what varies. */
const run = (id: string): WorkflowRun =>
  ({
    id,
    featureId: 'feat-1',
    featureDir: 'specs/001-x',
    status: 'running',
    currentPhase: 'speckit-plan',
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
  }) as unknown as WorkflowRun;

describe('a Run mutation carries its fence to the commit point', () => {
  it('commits while the lease is still held', async () => {
    // The mechanism must not refuse a legitimate write, or it is indistinguishable
    // from breaking Run persistence.
    const host = hosts[0]!;
    const lease = new ExecutionLeaseManager(host.store, 'window-a', clock, scheduler);
    expect((await lease.tryAcquire('default')).acquired).toBe(true);
    const fence = lease.fenceOfRecord('default')!;

    await host.store.setRun('default', run('run-1'), {
      resource: queueResource('default'),
      ownerId: 'window-a',
      fence
    });
    expect(host.store.getRun('default')?.id).toBe('run-1');
  });

  it('refuses the mutation once the lease has been reclaimed', async () => {
    // The interleaving, forced rather than raced: window-a acquires, window-b
    // takes the queue over after the staleness threshold, and window-a then tries
    // to commit under the fence it still holds.
    const a = hosts[0]!;
    const b = hosts[1]!;
    const leaseA = new ExecutionLeaseManager(a.store, 'window-a', clock, scheduler);
    expect((await leaseA.tryAcquire('default')).acquired).toBe(true);
    const staleFence = leaseA.fenceOfRecord('default')!;

    // window-b reclaims: the generation moves on, and window-a's fence is history.
    clock.advance(10 * 60 * 1000);
    const leaseB = new ExecutionLeaseManager(b.store, 'window-b', clock, scheduler);
    expect((await leaseB.tryAcquire('default')).acquired).toBe(true);

    await expect(
      a.store.setRun('default', run('run-1'), {
        resource: queueResource('default'),
        ownerId: 'window-a',
        fence: staleFence
      })
    ).rejects.toThrow(QueueMutationRejected);
  });

  it('names the cause, so the record explains itself', async () => {
    const a = hosts[0]!;
    const leaseA = new ExecutionLeaseManager(a.store, 'window-a', clock, scheduler);
    await leaseA.tryAcquire('default');
    const staleFence = leaseA.fenceOfRecord('default')!;
    clock.advance(10 * 60 * 1000);
    const leaseB = new ExecutionLeaseManager(hosts[1]!.store, 'window-b', clock, scheduler);
    await leaseB.tryAcquire('default');

    try {
      await a.store.setRun('default', run('run-1'), {
        resource: queueResource('default'),
        ownerId: 'window-a',
        fence: staleFence
      });
      expect.unreachable('should have refused');
    } catch (error) {
      expect((error as QueueMutationRejected).reason).toBe('fence-superseded');
    }
  });

  it('writes nothing when it refuses', async () => {
    // FR-R3-001 envelope discipline: a rejected mutation mutates nothing.
    const a = hosts[0]!;
    const leaseA = new ExecutionLeaseManager(a.store, 'window-a', clock, scheduler);
    await leaseA.tryAcquire('default');
    const heldFence = leaseA.fenceOfRecord('default')!;
    await a.store.setRun('default', run('original'), {
      resource: queueResource('default'),
      ownerId: 'window-a',
      fence: heldFence
    });

    clock.advance(10 * 60 * 1000);
    await new ExecutionLeaseManager(hosts[1]!.store, 'window-b', clock, scheduler)
      .tryAcquire('default');

    await a.store
      .setRun('default', run('overwrite'), {
        resource: queueResource('default'),
        ownerId: 'window-a',
        fence: heldFence
      })
      .catch(() => undefined);
    expect(a.store.getRun('default')?.id).toBe('original');
  });

  it('leaves an unfenced mutation exactly as it was', async () => {
    // FR-R3-077 (T1039) corrected what this used to say. The claim is no longer
    // optional and "every existing caller passes no claim" is no longer true: a
    // caller now either fences its commit or names, from a closed set, why it
    // cannot. What is unchanged is the BEHAVIOUR of an unfenced commit — it
    // writes, and it carries no stamp, so nothing reads it as superseded.
    const host = hosts[0]!;
    await host.store.setRun('default', run('unclaimed'), unfencedCommit('test-fixture'));
    const stored = host.store.getRun('default');
    expect(stored?.id).toBe('unclaimed');
    expect(stored?.writtenAtFence).toBeUndefined();
  });
});

describe('the forced interleaving: verify, stall, reclaim, resume, commit', () => {
  it('refuses the resumed commit at the commit point', async () => {
    // The acceptance interleaving in its literal order. window-a holds the queue
    // and is mid-work; it stalls long enough for window-b to reclaim; it wakes up
    // and commits. Nothing about its own state told it anything had changed —
    // that is the point, and the fence is the only thing standing between the
    // stale holder and the record.
    const a = hosts[0]!;
    const leaseA = new ExecutionLeaseManager(a.store, 'window-a', clock, scheduler);
    expect((await leaseA.tryAcquire('default')).acquired).toBe(true);
    const claimA = leaseA.claimFor('default')!;

    // Mid-work: a legitimate commit under the live claim lands.
    await a.store.setRun('default', run('run-1'), claimA);
    expect(a.store.getRun('default')?.writtenAtFence).toBe(claimA.fence);

    // The stall, and the reclaim underneath it.
    clock.advance(10 * 60 * 1000);
    const leaseB = new ExecutionLeaseManager(hosts[1]!.store, 'window-b', clock, scheduler);
    expect((await leaseB.tryAcquire('default')).acquired).toBe(true);

    // window-a resumes holding the same claim object it always held.
    await expect(
      a.store.setRun('default', { ...run('run-1'), currentIteration: 1 }, claimA)
    ).rejects.toThrow(QueueMutationRejected);
    // And the record it would have overwritten is intact.
    expect(a.store.getRun('default')?.currentIteration).toBe(0);
  });

  it('lets the read side decline a write that slipped through the verify window', async () => {
    // The half the commit-point check cannot cover. `Memento` offers no
    // conditional write, so a reclaim that lands BETWEEN the verify and the
    // update leaves a record written by a superseded holder. The stamp is what
    // makes that record recognisable afterwards.
    const a = hosts[0]!;
    const leaseA = new ExecutionLeaseManager(a.store, 'window-a', clock, scheduler);
    await leaseA.tryAcquire('default');
    const claimA = leaseA.claimFor('default')!;

    // Force the interleaving precisely: the reclaim happens inside the verify.
    const registry = a.store.ownership as unknown as {
      verify: (...args: unknown[]) => Promise<unknown>;
    };
    const realVerify = registry.verify.bind(registry);
    let reclaimed = false;
    registry.verify = async (...args: unknown[]) => {
      const verdict = await realVerify(...args);
      if (!reclaimed) {
        reclaimed = true;
        clock.advance(10 * 60 * 1000);
        await new ExecutionLeaseManager(hosts[1]!.store, 'window-b', clock, scheduler).tryAcquire(
          'default'
        );
      }
      return verdict;
    };
    await a.store.setRun('default', run('slipped'), claimA);
    registry.verify = realVerify;

    // The write landed — that is the window, and it is real.
    expect(a.store.getRun('default')?.id).toBe('slipped');
    // And the reader refuses to act on it, naming both generations.
    const verdict = await a.store.readRunIfLive('default');
    expect(verdict.outcome).toBe('superseded');
    if (verdict.outcome === 'superseded') {
      expect(verdict.writtenAtFence).toBe(claimA.fence);
      expect(verdict.liveFence).toBeGreaterThan(claimA.fence);
    }
  });

  it('reads an unstamped record as live rather than as guilt', async () => {
    const a = hosts[0]!;
    await a.store.setRun('default', run('legacy'), unfencedCommit('test-fixture'));
    const verdict = await a.store.readRunIfLive('default');
    expect(verdict.outcome).toBe('live');
  });

  it('answers absent for a queue with no Run', async () => {
    expect((await hosts[0]!.store.readRunIfLive('default')).outcome).toBe('absent');
  });
});

describe('a stamped record lets a reader disbelieve a superseded write', () => {
  it('reports a record stamped below the live generation as superseded', () => {
    expect(isSupersededRun({ ...run('r'), writtenAtFence: 3 }, 4)).toBe(true);
  });

  it('does not report a record at the live generation', () => {
    expect(isSupersededRun({ ...run('r'), writtenAtFence: 4 }, 4)).toBe(false);
  });

  it('treats an unstamped record as NOT superseded', () => {
    // Deliberate. Records predating the field, and every write made without a
    // claim, carry no generation to compare; reading "no stamp" as guilt would
    // reject the entire existing corpus.
    expect(isSupersededRun(run('r'), 99)).toBe(false);
  });
});

describe('queueControlCommitClaim fences idle-queue lifecycle commits (239 BUG-001)', () => {
  function makeSpyLogger(): { logger: SanitizedLogger; warnCalls: Array<{ msg: string; meta?: unknown }> } {
    const warnCalls: Array<{ msg: string; meta?: unknown }> = [];
    const logger = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn((msg: string, meta?: unknown) => {
        warnCalls.push({ msg, meta });
      }),
      error: vi.fn(),
      sanitize: (s: string) => s
    } as unknown as SanitizedLogger;
    return { logger, warnCalls };
  }

  async function makePrimaryWindow(
    sharedFs: SharedOwnershipFs,
    ownerId: string,
    sharedClock: ManualClock,
    sharedScheduler: ManualScheduler
  ) {
    const spy = makeSpyLogger();
    const store = new WorkspaceStateStore(new FakeMemento(), spy.logger, sharedScheduler);
    await store.initialize();
    store.useOwnershipStorage(sharedFs, OWNERSHIP_DIR);
    const primacy = new WorkspaceLockManager(store, ownerId, sharedClock, sharedScheduler);
    const lease = new ExecutionLeaseManager(store, ownerId, sharedClock, sharedScheduler);
    store.bindRunClaimSource(lease);
    return { store, primacy, lease, warnCalls: spy.warnCalls };
  }

  it('commits an idle-queue lifecycle update in a primary window without emitting lease-not-held', async () => {
    const winA = await makePrimaryWindow(fs, 'window-a', clock, scheduler);
    expect((await winA.primacy.tryAcquire()).acquired).toBe(true);

    await winA.store.updateQueue(
      (q) => ({ queue: { ...q, queueLifecycle: 'running' }, result: undefined }),
      'default',
      winA.store.queueControlCommitClaim('default', clock.now())
    );

    expect(winA.store.getQueue('default').queueLifecycle).toBe('running');
    expect(
      winA.warnCalls.filter((c) => c.msg.includes('state commit carries no execution fence'))
    ).toHaveLength(0);

    // Unleased Run-scoped commits via runCommitClaim MUST still emit lease-not-held.
    const runClaim = winA.store.runCommitClaim('default');
    expect(runClaim).toEqual({ kind: 'unfenced', reason: 'lease-not-held' });
    expect(
      winA.warnCalls.filter((c) => c.msg.includes('state commit carries no execution fence'))
    ).toHaveLength(1);
  });

  it('refuses with ownership-lost when a rival window holds a fresh queue lease', async () => {
    const winA = await makePrimaryWindow(fs, 'window-a', clock, scheduler);
    const winB = await makePrimaryWindow(fs, 'window-b', clock, scheduler);
    expect((await winA.primacy.tryAcquire()).acquired).toBe(true);
    expect((await winB.lease.tryAcquire('default')).acquired).toBe(true);

    await winA.store.setQueue({ ...winA.store.getQueue('default'), queueLifecycle: 'idle-pending' }, 'default');

    await expect(
      winA.store.updateQueue(
        (q) => ({ queue: { ...q, queueLifecycle: 'running' }, result: undefined }),
        'default',
        winA.store.queueControlCommitClaim('default', clock.now())
      )
    ).rejects.toMatchObject({ reason: 'ownership-lost' });

    expect(winA.store.getQueue('default').queueLifecycle).toBe('idle-pending');
  });

  it('refuses with ownership-lost when workspace primacy is lost or queue tenure is lost', async () => {
    const winA = await makePrimaryWindow(fs, 'window-a', clock, scheduler);
    const winB = await makePrimaryWindow(fs, 'window-b', clock, scheduler);
    expect((await winA.primacy.tryAcquire()).acquired).toBe(true);
    await winA.store.setQueue({ ...winA.store.getQueue('default'), queueLifecycle: 'idle-pending' }, 'default');

    // Rival reclaims workspace primacy after staleness.
    clock.advance(STALENESS_THRESHOLD_MS + 1);
    expect((await winB.primacy.tryAcquire()).acquired).toBe(true);

    await expect(
      winA.store.updateQueue(
        (q) => ({ queue: { ...q, queueLifecycle: 'running' }, result: undefined }),
        'default',
        winA.store.queueControlCommitClaim('default', clock.now())
      )
    ).rejects.toMatchObject({ reason: 'ownership-lost' });
    expect(winA.store.getQueue('default').queueLifecycle).toBe('idle-pending');

    // Restore primacy to winA, then lose queue tenure on 'default'.
    await winB.primacy.release();
    expect((await winA.primacy.tryAcquire()).acquired).toBe(true);
    expect((await winA.lease.tryAcquire('default')).acquired).toBe(true);
    clock.advance(STALENESS_THRESHOLD_MS + 1);
    expect((await winB.lease.tryAcquire('default')).acquired).toBe(true);
    await winA.lease.heartbeat();
    expect(winA.lease.tenureOf('default').state).toBe('lost');

    expect(() => winA.store.queueControlCommitClaim('default', clock.now())).toThrowError(
      QueueMutationRejected
    );
    expect(() => winA.store.runCommitClaim('default')).toThrowError(QueueMutationRejected);
  });

  it('refuses with fence-unverifiable when ownership storage read fails', async () => {
    const winA = await makePrimaryWindow(fs, 'window-a', clock, scheduler);
    expect((await winA.primacy.tryAcquire()).acquired).toBe(true);
    await winA.store.setQueue({ ...winA.store.getQueue('default'), queueLifecycle: 'idle-pending' }, 'default');

    // Make list() fail only on the queue-ownership read (after primacy verify succeeds).
    const realReadStatus = winA.store.ownership.readStatus.bind(winA.store.ownership);
    vi.spyOn(winA.store.ownership, 'readStatus').mockImplementation(async (resource) => {
      if (resource === queueResource('default')) {
        return { outcome: 'unavailable' };
      }
      return realReadStatus(resource);
    });

    await expect(
      winA.store.updateQueue(
        (q) => ({ queue: { ...q, queueLifecycle: 'running' }, result: undefined }),
        'default',
        winA.store.queueControlCommitClaim('default', clock.now())
      )
    ).rejects.toMatchObject({ reason: 'fence-unverifiable' });
    expect(winA.store.getQueue('default').queueLifecycle).toBe('idle-pending');
  });
});
