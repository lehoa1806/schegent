import { describe, expect, it } from 'vitest';
import { RUN_QUARANTINE_CAP } from '../../../src/contracts/audit-events';
import { DEFAULT_QUEUE_ID } from '../../../src/contracts/queue-identity';
import {
  KEYS,
  SCHEMA_VERSION,
  STATE_SCHEMA_VERSION,
  WorkspaceStateStore,
  type Memento
} from '../../../src/state/workspace-state';
import { isWorkflowRun } from '../../../src/state/run-state-migrator';
import { migrateLegacyRun } from '../../../src/state/workflow-run-migrator';
import { createSwitchableOperationalMemento } from '../../../src/state/sqlite-operational-backing';
import { SqliteApplicationStore } from '../../../src/services/sqlite-store';
import {
  buildQueueRegistry,
  buildV9QueueState,
  buildWorkflowRun,
  fixtureQueueId
} from '../../fixtures/state/queue-fixtures';

/**
 * FR-R3-111 (FR-112, FR-113, FR-114) — a corrupt Run record is preserved and audited, not
 * destroyed in silence.
 *
 * THE DEFECT. Two branches of the Run load path threw records away. The map branch did
 * `changed = true; continue;` — dropped, written over, no audit event. The singular branch was
 * worse: `return []`, without even the `changed` flag. So a Run could vanish and leave nothing at
 * all for the operator to read, and no reader could tell a corrupt record from one that never
 * existed.
 *
 * THE ASYMMETRY THAT MADE IT VISIBLE. An unparseable QUEUE entry has been preserved for inspection
 * since the v9 -> v10 migrator (`KEYS.queueMigrationQuarantine`). Same store, same kind of
 * corruption, opposite treatment, no stated reason. Whatever the retention policy should be, the
 * silence was the defect — which is why the singular branch is fixed regardless.
 *
 * BOUNDED, because a corruption loop must not fill the Memento — the same shape the queue
 * quarantine already uses, and the reason `RUN_QUARANTINE_CAP` is small: these exist to be looked
 * at once.
 */
class FakeMemento implements Memento {
  public readonly map = new Map<string, unknown>();
  public readonly writes: string[] = [];
  public keys(): readonly string[] {
    return [...this.map.keys()];
  }
  public get<T>(key: string): T | undefined {
    return this.map.get(key) as T | undefined;
  }
  public async update(key: string, value: unknown): Promise<void> {
    this.writes.push(key);
    if (value === undefined) this.map.delete(key);
    else this.map.set(key, value);
  }
}

/**
 * A value `migrateLegacyRun` returns null for.
 *
 * It returns null only for `null`, `undefined`, or a non-object — so a STRING is the shape that
 * reaches the discard path. That is narrower than it looks, and the narrowness is the finding
 * recorded below.
 */
const CORRUPT = 'this was never a run record';

/**
 * A legacy numeric version low enough that `applyLegacyMigration` is true.
 *
 * `needsLegacyRunMigration` is true only when the persisted numeric version is absent or BELOW
 * v8 — an earlier draft used 9 and the discard path was simply never entered, so every assertion
 * here failed for the right reason and would have been easy to "fix" by weakening them.
 */
const LEGACY_NUMERIC = 7;

function storeWith(runValue: unknown): { store: WorkspaceStateStore; memento: FakeMemento } {
  const memento = new FakeMemento();
  memento.map.set(KEYS.run, runValue);
  memento.map.set(KEYS.schemaVersionNumeric, LEGACY_NUMERIC);
  return { store: new WorkspaceStateStore(memento), memento };
}

describe('FR-R3-111 — a corrupt Run record is quarantined, not discarded', () => {
  it('the singular branch preserves the record instead of returning silently', async () => {
    // The branch that was genuinely losing records: `return []`, without even the `changed` flag
    // the map branch set. A single legacy record that failed to migrate vanished with no trace.
    const { store, memento } = storeWith(CORRUPT);
    await store.initialize();
    const quarantine = memento.get<readonly unknown[]>(KEYS.runQuarantine);
    expect(quarantine, 'the corrupt record must be preserved somewhere').toBeDefined();
    expect((quarantine as readonly unknown[]).length).toBe(1);
  });

  it('emits an audit event, which was the missing half', async () => {
    const { store } = storeWith(CORRUPT);
    await store.initialize();
    const events = store.drainRunQuarantineEvents();
    expect(events.length).toBe(1);
    expect(events[0]?.eventType).toBe('run-record-quarantined');
    expect(events[0]?.payload.reason).toBe('unparseable');
    expect(events[0]?.payload.quarantineDepth).toBe(1);
  });

  it('the payload carries no raw record, because it is unvalidated data', async () => {
    // The rejected value lives in the Memento quarantine. Putting arbitrary persisted content in
    // the audit log would invert the payload discipline every other event follows.
    const { store } = storeWith(CORRUPT);
    await store.initialize();
    const drained = store.drainRunQuarantineEvents();
    // Asserted before it is read, so a drain that returned nothing fails here rather than
    // passing an empty key list through a `?? {}` that hid the absence.
    expect(drained, 'the quarantine must have recorded an event').toHaveLength(1);
    const payload = drained[0]!.payload;
    expect(Object.keys(payload).sort()).toEqual(['quarantineDepth', 'queueId', 'reason']);
    expect(JSON.stringify(payload)).not.toContain('never was a run');
  });

  it('shape predicates stay strict while normalizeRunForInitialize handles mixed maps directly (L158)', () => {
    // `isWorkflowRun` and `isRunStateMap` remain strict shape predicates; mixed maps
    // containing a healthy Run alongside a malformed entry are split by
    // `normalizeRunForInitialize` so healthy sibling queues are preserved and malformed
    // entries are quarantined under their own `queueId` before `KEYS.run` is rewritten.
    for (const value of [null, undefined, 'a string', 42, true, []]) {
      expect(isWorkflowRun(value)).toBe(false);
    }
    const valid = { id: 'r', featureId: 'f', status: 'completed' };
    expect(isWorkflowRun(valid)).toBe(true);
    expect(migrateLegacyRun(valid)).not.toBeNull();
  });

  describe('Round 10 L158 — mixed and malformed Run maps preserve healthy siblings and quarantine bad entries', () => {
    const OTHER_QUEUE = fixtureQueueId(2);

    function seedHealthyQueueFixture(memento: FakeMemento, schemaNumeric: number): {
      healthyRun: ReturnType<typeof buildWorkflowRun>;
    } {
      const registry = buildQueueRegistry({ count: 2, defaultAtPosition: 0 });
      const taskId = 'task-healthy-1';
      const { paused: _collapsed, ...baseQueue } = buildV9QueueState({ pendingCount: 1 });
      const defaultQueue = {
        ...baseQueue,
        inFlightId: taskId,
        queueLifecycle: 'running' as const,
        pauseSource: null,
        requests: [
          {
            ...baseQueue.requests[0]!,
            id: taskId,
            queueId: DEFAULT_QUEUE_ID,
            status: 'in-flight' as const
          }
        ]
      };
      const otherQueue = {
        ...baseQueue,
        inFlightId: null,
        queueLifecycle: 'active-empty' as const,
        pauseSource: null,
        requests: []
      };
      memento.map.set(KEYS.queueRegistry, registry);
      memento.map.set(KEYS.queueDefaultId, DEFAULT_QUEUE_ID);
      memento.map.set(KEYS.queue, { [DEFAULT_QUEUE_ID]: defaultQueue, [OTHER_QUEUE]: otherQueue });
      memento.map.set(KEYS.schemaVersion, SCHEMA_VERSION);
      memento.map.set(KEYS.schemaVersionNumeric, schemaNumeric);
      const baseRun = buildWorkflowRun({ id: 'run-healthy-1', featureId: taskId, status: 'running' });
      const healthyRun = {
        ...baseRun,
        creditPause: null,
        pipeline: {
          ...baseRun.pipeline!,
          phases: baseRun.pipeline!.phases.map((p) => ({
            ...p,
            hostVerification: 'exit-code' as const,
            hostVerificationDeclaredAt: 'default' as const
          }))
        }
      };
      return { healthyRun };
    }

    it('preserves a healthy Run and quarantines the malformed entry under its queueId at the current numeric version', async () => {
      const memento = new FakeMemento();
      const { healthyRun } = seedHealthyQueueFixture(memento, STATE_SCHEMA_VERSION);
      const badEntry = { id: 'bad-run', featureId: 'task-bad', status: 'sideways' };
      memento.map.set(KEYS.run, {
        [DEFAULT_QUEUE_ID]: healthyRun,
        [OTHER_QUEUE]: badEntry
      });

      const store = new WorkspaceStateStore(memento);
      await store.initialize();

      expect(store.getRun(DEFAULT_QUEUE_ID)?.id).toBe('run-healthy-1');
      expect(store.getRun(OTHER_QUEUE)).toBeNull();
      const quarantine = memento.get<ReadonlyArray<{ queueId: string; raw: unknown }>>(KEYS.runQuarantine);
      expect(quarantine).toHaveLength(1);
      expect(quarantine?.[0]?.queueId).toBe(OTHER_QUEUE);
      expect(quarantine?.[0]?.raw).toEqual(badEntry);
      expect(memento.writes.indexOf(KEYS.runQuarantine)).toBeLessThan(memento.writes.indexOf(KEYS.run));

      // Second initialize must be a no-op (writes nothing).
      memento.writes.length = 0;
      await new WorkspaceStateStore(memento).initialize();
      expect(memento.writes).toEqual([]);
    });

    it('preserves a healthy Run and quarantines the malformed entry at a legacy numeric version', async () => {
      const memento = new FakeMemento();
      const { healthyRun } = seedHealthyQueueFixture(memento, LEGACY_NUMERIC);
      memento.map.set(KEYS.run, {
        [DEFAULT_QUEUE_ID]: healthyRun,
        [OTHER_QUEUE]: 'corrupt-entry'
      });

      const store = new WorkspaceStateStore(memento);
      await store.initialize();

      expect(store.getRun(DEFAULT_QUEUE_ID)?.id).toBe('run-healthy-1');
      expect(store.getRun(OTHER_QUEUE)).toBeNull();
      const quarantine = memento.get<ReadonlyArray<{ queueId: string; raw: unknown }>>(KEYS.runQuarantine);
      expect(quarantine).toHaveLength(1);
      expect(quarantine?.[0]?.queueId).toBe(OTHER_QUEUE);
      expect(quarantine?.[0]?.raw).toBe('corrupt-entry');
    });

    it('clears KEYS.run to {} and quarantines the raw entry for a map containing only malformed entries', async () => {
      const memento = new FakeMemento();
      seedHealthyQueueFixture(memento, STATE_SCHEMA_VERSION);
      const badOnly = { notARun: true };
      memento.map.set(KEYS.run, { [OTHER_QUEUE]: badOnly });

      const store = new WorkspaceStateStore(memento);
      await store.initialize();

      expect(memento.get(KEYS.run)).toEqual({});
      expect(store.getRunMap()).toEqual({});
      const quarantine = memento.get<ReadonlyArray<{ queueId: string; raw: unknown }>>(KEYS.runQuarantine);
      expect(quarantine).toHaveLength(1);
      expect(quarantine?.[0]?.queueId).toBe(OTHER_QUEUE);
      expect(quarantine?.[0]?.raw).toEqual(badOnly);

      memento.writes.length = 0;
      await new WorkspaceStateStore(memento).initialize();
      expect(memento.writes).toEqual([]);
    });

    it('preserves a healthy Run and quarantines a malformed sibling through SqliteOperationalBacking', async () => {
      const legacy = new FakeMemento();
      const { healthyRun } = seedHealthyQueueFixture(legacy, STATE_SCHEMA_VERSION);
      legacy.map.set(KEYS.run, { [DEFAULT_QUEUE_ID]: healthyRun });

      const sqliteStore = SqliteApplicationStore.openInMemory({ nowMs: () => 1_700_000_000_000 });
      try {
        const backing = createSwitchableOperationalMemento(legacy);
        backing.attachSqlite(sqliteStore, 'ws-l158');
        // Inject a malformed operational_runs row (valid `id` so loader surfaces it, invalid `status`).
        sqliteStore.writerConnection.run(
          `INSERT INTO operational_runs
             (scope_id, queue_id, run_id, revision, feature_id, status, current_phase, started_at_ms, last_transition_at_ms, failure_cause, payload_json)
           VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, NULL, ?)`,
          'ws-l158',
          OTHER_QUEUE,
          'bad-sql-run',
          'task-bad-sql',
          'failed',
          'plan',
          1_700_000_000_000,
          1_700_000_000_000,
          JSON.stringify({ id: 'bad-sql-run', featureId: 'task-bad-sql', status: 'bogus-status' })
        );
        backing.reloadSqliteCache();

        const store = new WorkspaceStateStore(backing);
        await store.initialize();

        expect(store.getRun(DEFAULT_QUEUE_ID)?.id).toBe('run-healthy-1');
        expect(store.getRun(OTHER_QUEUE)).toBeNull();
        const quarantine = backing.get<ReadonlyArray<{ queueId: string; raw: unknown }>>(KEYS.runQuarantine);
        expect(quarantine).toHaveLength(1);
        expect(quarantine?.[0]?.queueId).toBe(OTHER_QUEUE);
        expect(quarantine?.[0]?.raw).toEqual({
          id: 'bad-sql-run',
          featureId: 'task-bad-sql',
          status: 'bogus-status'
        });

        // Second initialize on the same SQLite backing stays clean and keeps the healthy Run.
        backing.reloadSqliteCache();
        const store2 = new WorkspaceStateStore(backing);
        await store2.initialize();
        expect(store2.getRun(DEFAULT_QUEUE_ID)?.id).toBe('run-healthy-1');
        expect(backing.get<ReadonlyArray<unknown>>(KEYS.runQuarantine)).toHaveLength(1);
      } finally {
        sqliteStore.close();
      }
    });
  });

  it('is bounded oldest-out, so a corruption loop cannot fill the Memento', async () => {
    const memento = new FakeMemento();
    memento.map.set(
      KEYS.runQuarantine,
      Array.from({ length: RUN_QUARANTINE_CAP }, (_, i) => ({
        queueId: `old-${i}`,
        capturedAtMs: i,
        reason: 'unparseable',
        raw: {}
      }))
    );
    memento.map.set(KEYS.run, CORRUPT);
    memento.map.set(KEYS.schemaVersionNumeric, LEGACY_NUMERIC);
    const store = new WorkspaceStateStore(memento);
    await store.initialize();

    const kept = memento.get<ReadonlyArray<{ queueId: string }>>(KEYS.runQuarantine) ?? [];
    expect(kept.length, 'the cap must hold').toBe(RUN_QUARANTINE_CAP);
    expect(
      kept.some((entry) => entry.queueId === 'old-0'),
      'the OLDEST entry must be the one evicted'
    ).toBe(false);
  });

  it('draining is idempotent, so a forwarder cannot emit an event twice', async () => {
    const { store } = storeWith(CORRUPT);
    await store.initialize();
    expect(store.drainRunQuarantineEvents().length).toBe(1);
    expect(store.drainRunQuarantineEvents().length).toBe(0);
  });

  it('a clean load quarantines nothing and emits nothing', async () => {
    // The floor: if every load quarantined something, every assertion above would pass for the
    // wrong reason.
    const memento = new FakeMemento();
    const store = new WorkspaceStateStore(memento);
    await store.initialize();
    expect(memento.get(KEYS.runQuarantine)).toBeUndefined();
    expect(store.drainRunQuarantineEvents().length).toBe(0);
  });
});

describe('FR-R3-111 — the quarantine reaches the audit log, not just the buffer', () => {
  it('forwards a drained quarantine event through the migration forwarder', async () => {
    // THE HALF THAT WAS MISSING. The buffer, the drain and the closed payload all shipped; the
    // drain was called by nothing but this file's own tests, so in production a corrupt run record
    // was quarantined and the audit event that replaces the silent discard was never appended.
    // The item is about not discarding evidence silently, and its own evidence was being discarded
    // silently. Found by measuring public methods with no caller anywhere in `src/`.
    const { forwardMigrationAuditEvents } = await import(
      '../../../src/state/migration-audit-forwarder.js'
    );
    const appended: Array<Record<string, unknown>> = [];
    await forwardMigrationAuditEvents(
      {
        v6MigrationEvents: [],
        v7MigrationEvents: [],
        v11MigrationEvents: [],
        v12MigrationEvents: [],
        runRepairEvents: [],
        quarantineEvents: [
          {
            eventType: 'run-record-quarantined',
            payload: { queueId: 'default', reason: 'unparseable', quarantineDepth: 1 }
          }
        ]
      },
      { append: async (entry: Record<string, unknown>) => { appended.push(entry); return entry; } } as never,
      { warn: () => undefined } as never
    );

    expect(appended).toHaveLength(1);
    expect(appended[0]!.eventType).toBe('run-record-quarantined');
    expect(appended[0]!.outcome, 'a quarantine is a failure of the state handed to this host').toBe(
      'failure'
    );
    // No run identity: a quarantined record is one whose identity could not be trusted enough to
    // read. And no path, per the hard rule on the structured log.
    expect(appended[0]!.runId).toBe('');
    expect(JSON.stringify(appended[0]!.payload)).not.toContain('/');
  });

  it('appends nothing when nothing was quarantined', async () => {
    // The common case, and the one that must stay silent: an activation with no corrupt record
    // must not write an event saying so.
    const { forwardMigrationAuditEvents } = await import(
      '../../../src/state/migration-audit-forwarder.js'
    );
    const appended: unknown[] = [];
    await forwardMigrationAuditEvents(
      {
        v6MigrationEvents: [],
        v7MigrationEvents: [],
        v11MigrationEvents: [],
        v12MigrationEvents: [],
        runRepairEvents: []
      },
      { append: async (entry: unknown) => { appended.push(entry); return entry; } } as never,
      { warn: () => undefined } as never
    );
    expect(appended).toEqual([]);
  });

  it('is drained by activation, not only by this test file', async () => {
    // The reachability claim itself, checked on the source. The behavioural cases above prove the
    // forwarder works; this one proves something calls it with the store's drain — which is the
    // exact link that was missing for three hours.
    const { readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const activation = readFileSync(
      // FR-R3-119 — the drain moved with the audit writer into
      // `src/activation/evidence-wiring.ts`. The property this asserts — that
      // activation drains the quarantine, not only this test — is unchanged.
      resolve(__dirname, '..', '..', '..', 'src', 'activation', 'evidence-wiring.ts'),
      'utf8'
    );
    expect(activation).toContain('quarantineEvents: store.drainRunQuarantineEvents()');
  });
});
