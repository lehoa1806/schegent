// Feature 064 — T007 — exhaustive classifier test. Pins the
// `classifyAuditEvent` mapping for every literal in
// `ALL_AUDIT_EVENT_TYPES`, and uses a TS `never` exhaustiveness
// assertion so that adding a new audit-event literal without
// classifying it fails `tsc` (satisfies FR-014 and SC-006).
//
// The classification table mirrors
// specs/064-system-tab-audit-split/contracts/audit-event-classification.md.
// If that contract changes, this test MUST be updated in the same
// change.

import { describe, expect, it } from 'vitest';
import {
  ALL_AUDIT_EVENT_TYPES,
  SYSTEM_SCOPED_EVENT_TYPES,
  classifyAuditEvent,
  type AuditEventType,
  type AuditScope
} from '../../../src/contracts/audit-events';

const EXPECTED_SCOPE: Readonly<Record<AuditEventType, AuditScope>> = {
  // Phase lifecycle (task)
  'phase-start': 'task',
  'phase-end': 'task',
  // Runner-level work (task)
  'cli-invocation': 'task',
  'file-write': 'task',
  'runner-probe-failed': 'task',
  // Loop control (task)
  'loop-iteration': 'task',
  // Lifecycle — split between system (pause/resume) and task (warning/error/cancel)
  pause: 'system',
  resume: 'system',
  warning: 'task',
  error: 'task',
  cancel: 'task',
  // CLI monitor (task)
  'monitor-invocation-started': 'task',
  'monitor-stdout-line': 'task',
  'monitor-stderr-line': 'task',
  'monitor-progress': 'task',
  'monitor-stall': 'task',
  'monitor-rate-limited': 'task',
  'monitor-invocation-completed': 'task',
  'monitor-invocation-failed': 'task',
  'monitor-invocation-canceled': 'task',
  'monitor-invocation-summary': 'task',
  // Feature 093 BUG-001 (T102a) — task scope like every other monitor event:
  // both are statements about one Run's subprocesses, not about the host.
  'monitor-helper-invocation-exited': 'task',
  'monitor-chunk-declined': 'task',
  // Feature 211 — task scope: the bound belongs to one Run's invocation, not
  // to the host, even though the setting that sets it is host-wide.
  'monitor-deadline-approaching': 'task',
  // Audit pipeline housekeeping (system)
  'audit-rotated': 'system',
  'audit-retention-applied': 'system',
  'audit-hydration-warning': 'system',
  'audit-schema-warning': 'system',
  'session-retention-applied': 'system',
  // Feature 250 — the writer's own record about the history, with no run (system)
  'audit-integrity-condition': 'system',
  // Feature 251 — the operator's reset of their attribution pseudonym, with no run (system)
  'operator-pseudonym-reset': 'system',
  // Feature 304 — an artifact lifecycle mutation, with no run (system)
  'artifact-lifecycle-mutation': 'system',
  // FR-R7-03 — SQLite store backup and restore have no run; System tab only.
  'store-backup': 'system',
  'store-restore': 'system',
  // FR-R9-04 — out-of-workspace store purge has no run; System tab only.
  'workspace-store-purged': 'system',
  // Principal Review F5/F6 — standalone scanner consent and OTLP credential actions have no run; System tab only.
  'scanner-consent-changed': 'system',
  'telemetry-credential-changed': 'system',
  // Retry-condition decision (task)
  'phase.retry_evaluated': 'task',
  // Delayed retry (system)
  'retry-scheduled': 'system',
  'retry-manual': 'system',
  'retry-recovered': 'system',
  'queue-paused': 'system',
  // Phase control (task)
  'phase-pause-requested': 'task',
  'phase-paused': 'task',
  'phase-resumed': 'task',
  'phase-restarted': 'task',
  'phase-skipped': 'task',
  'phase-disabled': 'task',
  'phase-enabled': 'task',
  'phase-removed': 'task',
  // Queue control / task lifecycle / scheduling (system)
  'queue-created': 'system',
  'queue-renamed': 'system',
  'queue-deleted': 'system',
  'queue-resumed': 'system',
  'queue-settings-saved': 'system',
  'task-modified': 'system',
  'task-removed': 'system',
  'task-reordered': 'system',
  'task-moved': 'system',
  'task-canceled': 'system',
  'task-restarted-from-canceled': 'system',
  'task-enqueued': 'system',
  'schedule-set': 'system',
  'schedule-cleared': 'system',
  'schedule-fired': 'system',
  // Phase messaging (task)
  'phase-message-emitted': 'task',
  'phase-message-truncated': 'task',
  'phase-message-invalid': 'task',
  // Fatal signature (task)
  'fatal-signature-matched': 'task',
  // Auto-compact override (task)
  'auto-compact-override-applied': 'task',
  // Phase log IPC (task)
  'phase-log-read': 'task',
  'phase-log-tail-started': 'task',
  'phase-log-tail-stopped': 'task',
  // Phase breakpoints (task)
  'phase-breakpoint-set': 'task',
  'phase-breakpoint-cleared': 'task',
  'phase-breakpoint-fired': 'task',
  // State migration / repair (system)
  'state-migrated': 'system',
  'workflow-run-repaired': 'system',
  // Workspace / trust gates (system)
  'multi-root.warning-shown': 'system',
  'trust.capability-denied': 'system',
  // Queue full reset (system)
  'queue-cleared-all': 'system',
  // FR-R3-150 (T1620) — queue-scoped Clean All (system), same reasoning as
  // queue-cleared-all above.
  'queue-cleared': 'system',
  // Feature FR-R3-006 — the workspace-state reset transaction (system). Its
  // subject is the whole workspace state rather than any one Run, and it carries
  // no runId, so there is nothing for the Activity Feed to attach it to.
  'workspace-state-reset': 'system',
  // Feature 065 — scheduled-start lifecycle / idle-pending (system)
  'scheduled-start-armed': 'system',
  'scheduled-start-fired': 'system',
  'scheduled-start-canceled': 'system',
  'scheduled-start-superseded': 'system',
  'scheduled-start-horizon-rejected': 'system',
  'scheduled-start-past-timestamp-coerced-to-now': 'system',
  'idle-pending-entered': 'system',
  'idle-pending-exited': 'system',
  'automation-enqueue-no-start-mode': 'system',
  // Feature 065 / BUG-006 — system-armed scheduled-restore on retry-cap rate-limit
  'system-pause-scheduled-restore': 'system',
  'system-pause-restore-unavailable': 'system',
  // Feature 065 — v6 → v7 state migration (system)
  'state-migrated-v6-to-v7': 'system',
  // FR-R5-F09 — v9 → v10 and v12 → v13 state migrations (system)
  'state-migrated-v9-to-v10': 'system',
  'state-migrated-v12-to-v13': 'system',
  'queue-pause-divergence-resolved': 'system',
  // Feature 093 — v10 → v11 Run-record reshape and its repairs (system). The
  // reassign event names a Run, which normally reads as task scope; it is
  // system-scoped anyway because it is emitted during `initialize()`, before any
  // Run is driven, so there is no reachable Run for an Activity Feed entry to
  // hang off.
  'state-migrated-v10-to-v11': 'system',
  'run-reassigned-to-default-queue': 'system',
  'run-record-repaired': 'system',
  // FR-R3-010 — v11 → v12 history partition and its repairs (system). Same
  // reasoning as the reshape above, plus one more: a history entry describes a
  // Run that has already ended, so there is no live Run to hang it off even
  // after activation finishes.
  'state-migrated-v11-to-v12': 'system',
  'history-entries-unattributed': 'system',
  'history-record-repaired': 'system',
  // Feature 072 — task-level execution lifecycle (task)
  'task-execution-started': 'task',
  'task-execution-ended': 'task',
  'task-execution-paused': 'task',
  'phase-jumped': 'task',
  // Feature 076 — optional-phase continuation is task-scoped.
  'phase-optional-failure-continued': 'task',
  'backend-ping': 'system',
  // FR-R3-064 — task-scoped: it records which backend a specific Run was
  // admitted to and under what posture, so it belongs to that Run's story
  // rather than to the window's. `phase-start`, which it precedes, is task too.
  'backend-posture-admitted': 'task',
  // FR-R7-04 — task-scoped: records per-workspace repository agent config acknowledgement
  // for one Run (`backend`, `fileCount`, `decision` only — zero paths or values).
  'agent-config-acknowledged': 'task',
  // FR-R3-086 — task-scoped for the same reason its sibling is: it records what
  // one Run was allowed to do, not a workspace-level event. An operator
  // reconstructing why a phase never started reads it beside that Run's other
  // entries, not in the System tab.
  'capability-refused': 'task',
  'capability-applied': 'task',
  // FR-R3-083 / FR-R3-054 §5 — task-scoped. A process group that survived SIGKILL
  // is a fact about the Run whose phase spawned it: the operator reading it is
  // asking why a LATER phase of that Run saw foreign writes. Window-scoped would
  // put it in the system feed, where it would be true and unattributable.
  'process-tree-unconfirmed': 'task',
  // FR-R4-F06 (FR-023) -- task-scoped for the same reason: it is a fact about the Run whose tree
  // shutdown could not answer for, and the operator reading it is asking whether that Run's
  // backend is still alive after the window closed.
  'host-teardown-unconfirmed': 'task',
  // Feature 073 — Metrics Dashboard adoption tracking; not tied to a
  // specific workflow run (system)
  'metrics-view-opened': 'system',
  // Feature 084 — Phase exchange is a catalog operation, not part of any
  // workflow run (system). A refused import is recorded so a blocked import is
  // distinguishable from one that never happened (FR-049).
  'process-exchange-export': 'system',
  'process-exchange-import-refused': 'system',
  // Feature 085 — a committed package import is likewise a catalog write that
  // belongs to no run. It exists because a package lands in two layers that can
  // succeed independently, so the catalog alone no longer says what happened
  // (FR-061).
  'process-exchange-import-committed': 'system',
  // Feature 092 — a concurrency overlap is a workspace-level fact, not a
  // property of any one Run.
  'runs-overlapped': 'system',
  // FR-R3-077 / FR-R3-079 — both name a run, so both are task-scoped: the
  // decline is about one Run's record and the refusal is about one Run's
  // declared output.
  'run-snapshot-declined': 'task',
  'output-target-refused-at-dispatch': 'task',
  // Feature 100 (T513) — the three catalog lifecycle transitions. Catalog writes
  // the operator asked for, belonging to no Run: they carry no `runId`, and a run
  // holding a frozen plan is unaffected by them by construction (FR-010, FR-026).
  'definition-published': 'system',
  'definition-deactivated': 'system',
  'definition-restored': 'system',
  // FR-R3-127 — an operator removed or exported a Run's evidence. `task`: both
  // name a Run in the envelope, and a reader asking "what happened to this Run's
  // evidence?" is asking a per-Run question.
  'evidence-deleted': 'task',
  'evidence-exported': 'task',
  // FR-R3-103 — all three name a Run, so all three are task-scoped.
  //
  // `run-resume-declined-orphan-alive` is the one worth arguing about: it is a decision made
  // at ACTIVATION, which is window-scoped work, and it would be defensible to call it system.
  // Task wins because of who reads it. The operator's question is "why did MY Run not come
  // back", and a system-scoped entry would be true and unattributable — the same reasoning
  // `process-tree-unconfirmed` records above.
  'run-resumed': 'task',
  'run-resume-declined-orphan-alive': 'task',
  'run-invocation-aborted-on-supersession': 'task',
  // FR-R3-111 — task-scoped: it names the queue whose Run record was preserved, and the operator
  // reading it is asking what happened to THAT Run. System scope would put it in the window feed,
  // where it would be true and unattributable.
  'run-record-quarantined': 'task',
  // System, and it is the near-neighbour of the entry above that goes the other
  // way. `run-record-quarantined` is task-scoped because the operator asking
  // "what happened to THAT Run" still has a row to read the answer beside. Here
  // the row is precisely what is gone — that is the event — so a task-scoped
  // entry would hang off nothing, which is the failure mode both notes above
  // call true and unattributable.
  'run-canceled-task-row-removed': 'system',
  // FR-R5-F30 — control-flow audit events (task)
  'control-decision': 'task',
  'control-attempt-admitted': 'task',
  'control-wait': 'task',
  'control-return': 'task',
  'control-notice': 'task',
  'control-command': 'task'
};

function assertExhaustive(value: never): never {
  throw new Error(`Unclassified audit event type: ${String(value)}`);
}

describe('classifyAuditEvent (Feature 064 T007)', () => {
  it('classifies every literal in ALL_AUDIT_EVENT_TYPES', () => {
    for (const evt of ALL_AUDIT_EVENT_TYPES) {
      const expected = EXPECTED_SCOPE[evt];
      expect(classifyAuditEvent(evt)).toBe(expected);
    }
  });

  it('partitions ALL_AUDIT_EVENT_TYPES into task ∪ system with no overlap', () => {
    const taskEvents = new Set<string>();
    const systemEvents = new Set<string>();
    for (const evt of ALL_AUDIT_EVENT_TYPES) {
      const scope = classifyAuditEvent(evt);
      if (scope === 'task') taskEvents.add(evt);
      else systemEvents.add(evt);
    }
    const union = new Set<string>([...taskEvents, ...systemEvents]);
    expect(union.size).toBe(ALL_AUDIT_EVENT_TYPES.length);
    for (const evt of ALL_AUDIT_EVENT_TYPES) {
      expect(union.has(evt)).toBe(true);
    }
    // No overlap.
    for (const evt of taskEvents) {
      expect(systemEvents.has(evt)).toBe(false);
    }
  });

  it('SYSTEM_SCOPED_EVENT_TYPES equals the set of system-classified events', () => {
    const expectedSystem = new Set<string>();
    for (const evt of ALL_AUDIT_EVENT_TYPES) {
      if (EXPECTED_SCOPE[evt] === 'system') expectedSystem.add(evt);
    }
    for (const evt of expectedSystem) {
      expect(SYSTEM_SCOPED_EVENT_TYPES.has(evt as AuditEventType)).toBe(true);
    }
    expect(SYSTEM_SCOPED_EVENT_TYPES.size).toBe(expectedSystem.size);
  });

  it("defaults unknown event types to 'task' (FR-011)", () => {
    expect(classifyAuditEvent('definitely-not-a-known-event-type')).toBe('task');
    expect(classifyAuditEvent('')).toBe('task');
  });

  it('queue-cleared-all is always system-scoped (FR-015)', () => {
    expect(classifyAuditEvent('queue-cleared-all')).toBe('system');
  });

  it('build-time exhaustiveness: switch over AuditEventType covers every literal', () => {
    // Adding a new entry to ALL_AUDIT_EVENT_TYPES without classifying it
    // here MUST cause `tsc` to fail because the default branch would
    // receive a non-`never` type. The runtime assertion serves as a
    // belt-and-suspenders backstop if a non-literal value sneaks past
    // tsc (it cannot, but the runtime check documents intent).
    const all: readonly AuditEventType[] = ALL_AUDIT_EVENT_TYPES;
    for (const evt of all) {
      switch (evt) {
        case 'phase-start':
        case 'phase-end':
        case 'cli-invocation':
        case 'file-write':
        case 'loop-iteration':
        case 'pause':
        case 'resume':
        case 'warning':
        case 'error':
        case 'cancel':
        case 'monitor-invocation-started':
        case 'monitor-stdout-line':
        case 'monitor-stderr-line':
        case 'monitor-progress':
        case 'monitor-stall':
        case 'monitor-rate-limited':
        case 'monitor-invocation-completed':
        case 'monitor-invocation-failed':
        case 'monitor-invocation-canceled':
        case 'monitor-invocation-summary':
        case 'monitor-helper-invocation-exited':
        case 'monitor-chunk-declined':
        case 'monitor-deadline-approaching':
        case 'audit-rotated':
        case 'audit-retention-applied':
        case 'audit-hydration-warning':
        case 'audit-schema-warning':
        case 'session-retention-applied':
        case 'audit-integrity-condition':
        case 'operator-pseudonym-reset':
        case 'artifact-lifecycle-mutation':
        case 'phase.retry_evaluated':
        case 'retry-scheduled':
        case 'retry-manual':
        case 'retry-recovered':
        case 'queue-paused':
        case 'phase-pause-requested':
        case 'phase-paused':
        case 'phase-resumed':
        case 'phase-restarted':
        case 'phase-skipped':
        case 'phase-disabled':
        case 'phase-enabled':
        case 'phase-removed':
        case 'queue-created':
        case 'queue-renamed':
        case 'queue-deleted':
        case 'queue-resumed':
        case 'queue-settings-saved':
        case 'task-modified':
        case 'task-removed':
        case 'task-reordered':
        case 'task-moved':
        case 'task-canceled':
        case 'task-restarted-from-canceled':
        case 'task-enqueued':
        case 'schedule-set':
        case 'schedule-cleared':
        case 'schedule-fired':
        case 'phase-message-emitted':
        case 'phase-message-truncated':
        case 'phase-message-invalid':
        case 'fatal-signature-matched':
        case 'auto-compact-override-applied':
        case 'phase-log-read':
        case 'phase-log-tail-started':
        case 'phase-log-tail-stopped':
        case 'phase-breakpoint-set':
        case 'phase-breakpoint-cleared':
        case 'phase-breakpoint-fired':
        case 'state-migrated':
        case 'workflow-run-repaired':
        case 'multi-root.warning-shown':
        case 'trust.capability-denied':
        case 'queue-cleared-all':
        case 'queue-cleared': // FR-R3-150 (T1620)
        case 'workspace-state-reset':
        case 'scheduled-start-armed':
        case 'scheduled-start-fired':
        case 'scheduled-start-canceled':
        case 'scheduled-start-superseded':
        case 'scheduled-start-horizon-rejected':
        case 'scheduled-start-past-timestamp-coerced-to-now':
        case 'idle-pending-entered':
        case 'idle-pending-exited':
        case 'automation-enqueue-no-start-mode':
        case 'system-pause-scheduled-restore':
        case 'system-pause-restore-unavailable':
        case 'state-migrated-v6-to-v7':
        case 'state-migrated-v9-to-v10':
        case 'state-migrated-v10-to-v11':
        case 'run-reassigned-to-default-queue':
        case 'run-record-repaired':
        case 'state-migrated-v11-to-v12':
        case 'history-entries-unattributed':
        case 'history-record-repaired':
        case 'state-migrated-v12-to-v13':
        case 'queue-pause-divergence-resolved':
        case 'task-execution-started':
        case 'task-execution-ended':
        case 'task-execution-paused':
        case 'runner-probe-failed':
        case 'phase-jumped':
        case 'phase-optional-failure-continued':
        case 'backend-ping':
        case 'backend-posture-admitted':
        case 'agent-config-acknowledged':
        case 'capability-refused':
        case 'capability-applied':
        case 'process-tree-unconfirmed':
        case 'host-teardown-unconfirmed':
        case 'metrics-view-opened':
        case 'process-exchange-export':
        case 'process-exchange-import-refused':
        case 'process-exchange-import-committed':
        case 'run-snapshot-declined':
        case 'output-target-refused-at-dispatch':
        case 'runs-overlapped':
        case 'definition-published':
        case 'definition-deactivated':
        case 'definition-restored':
        case 'run-resumed': // FR-R3-103 — activation's resume decision
        case 'run-resume-declined-orphan-alive': // FR-R3-103
        case 'run-invocation-aborted-on-supersession': // FR-R3-103 — the supersession abort
        case 'evidence-deleted': // FR-R3-127 — an operator action on a Run's evidence
        case 'evidence-exported': // FR-R3-127
        case 'run-record-quarantined': // FR-R3-111 — a corrupt record preserved, not destroyed
        case 'run-canceled-task-row-removed': // a Run ended at load, its Task row gone
        case 'control-decision':
        case 'control-attempt-admitted':
        case 'control-wait':
        case 'control-return':
        case 'control-notice':
        case 'control-command':
        case 'store-backup':
        case 'store-restore':
        case 'workspace-store-purged':
        case 'scanner-consent-changed':
        case 'telemetry-credential-changed': {
          const scope = classifyAuditEvent(evt);
          expect(scope === 'task' || scope === 'system').toBe(true);
          break;
        }
        default:
          assertExhaustive(evt);
      }
    }
  });
});
