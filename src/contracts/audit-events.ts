import type { CapabilityEnforcement, CapabilityResidual, PhaseCapability } from './phase-capabilities';
import type { BackendRunnerKind } from './backend-kinds';
import type { TeardownOutcome, TeardownResidual } from './containment-qualification';
import type {
  BackendContainment,
  BackendContainmentMechanism
} from './backend-containment-policy';
import type { TerminationReason } from '../state/workflow-run';
import type { FailureCause } from './failure-cause';
import type { RunnerLabel, TreeEscalation } from './backend-runner';
import type { PromptIdentity } from './prompt-identity';
// Feature FR-R3-006 — the reset transaction's phase and refusal literals are
// declared once, in a module that imports nothing, and the audit payload reuses
// them rather than restating them. A restated copy is a second source of truth
// for a closed union, and the way it goes wrong is that the audit records a
// phase name the transaction can no longer reach.
import type { ResetPhase, ResetRefusalReason } from './reset-transaction-types';
// Feature 100 (T513) — `CatalogLifecyclePayload.resourceKind` reuses the store's
// own closed union for the same reason the reset literals above are reused: a
// restated copy would be a second source of truth, and the way it goes wrong is
// that the audit records a kind the store can no longer produce.
import type { CatalogKind } from './catalog-store';

// Wake-up withdrawal — the `wakeup-runner-invocation` and
// `wakeup-daemon-*` event types were removed with the capability that
// emitted them. Historical entries in existing audit logs are NOT
// rewritten: the parser at `src/parser/audit-log-parser.ts` preserves
// entries whose type it does not recognize (warning + preserve, per the
// CLAUDE.md hard rule "Never drop unknown audit event types from the
// parser"), so a log written by an earlier release still reads. Nothing
// in this release emits them, and no on-disk migration is required.
//
// Feature 034 — additive boolean `sessionCleaned: boolean` on the
// `task-removed` payload. Reflects the best-effort on-disk cleanup
// outcome at task deletion: `true` iff `runId` was non-null AND
// `cleanupSessionArtifacts` resolved `true`; `false` otherwise. The
// payload remains paths-free (no `path`, `filePath`, `workspaceRoot`,
// `sessionLogPath`, etc.) — the actual paths removed are recorded
// only in the runtime-log WARN line on cleanup failure. Additive — no
// `AUDIT_SCHEMA_VERSION` bump (follows 028 / 030 / 031 / 032 precedent).
// Historical records lack the field and are backwards-compatible per
// the warn-and-preserve parser discipline.
//
// Feature 242 (FR-R4-F14) — additive `failureCause?` on `task-execution-ended`: the closed code (nine
// members, `./failure-cause`) of why a Run failed. Present only when `terminalStatus` is `failed` and the
// Run recorded one; absent on completion and on every earlier record ("cause not recorded"). The
// projection admits it by identity, and `phase-end` with its two causes is untouched. Additive — no
// `AUDIT_SCHEMA_VERSION` bump (028 / 030 / 031 / 032 precedent).
//
// Feature 244 (FR-R4-F16) — additive `completionProvenance?` on `task-removed`, in the payload and in
// `stateTransition.newState`: `'operator-attested'` when the removed row carried it, `null` otherwise
// (`./completion-provenance`). Absence means "not recorded": written before this feature, or a value the
// projection refused. The projection admits the field by identity in both copies, each on its own value,
// and a refused value costs the field, never the entry. Additive — no `AUDIT_SCHEMA_VERSION` bump
// (028 / 030 / 031 / 032 / 242 precedent).
//
// Feature 250 (FR-R4-F03) — additive event type `audit-integrity-condition`, written only by the audit
// writer itself (never by a caller): a diagnosed damaged tail and the first row after a deliberate
// history reset. The payload is versioned and sits in `./audit-integrity-condition`; the projection
// admits it by identity. A reader that does not know it preserves the row (warn-and-preserve).
// Additive — no `AUDIT_SCHEMA_VERSION` bump (028 / 030 / 031 / 032 / 242 precedent).
//
// Feature 251 (FR-R4-F04) — additive event type `operator-pseudonym-reset`, written by the reset command
// only. Its payload is empty (`{}`): neither the old nor the new pseudonym is in the row, and no path,
// actor or content can be. Its `runId` is `''`, so it is `system` scope. `evidence-exported`, already
// registered by feature 249, is now written for the first time, with a closed payload of its own
// (`../audit/evidence-lifecycle-payload`). A reader that does not know either preserves the row
// (warn-and-preserve). Additive — no `AUDIT_SCHEMA_VERSION` bump (same precedent).
//
// Feature 253 (FR-R4-F06) — additive event type `host-teardown-unconfirmed`, written at shutdown, before
// ownership is released, for a backend tree the host could not answer for (`platform-unanswerable`, or
// `bound-elapsed` at the teardown bound); Run-scoped, with a closed payload below. Additive value
// `orphaned-group` in `RunResumePayload.liveness`; additive `enforcement` and `residuals` on
// `capability-applied` and `unqualified` on `capability-refused` (closed unions from `./phase-capabilities`).
// A reader that does not know either preserves the row (warn-and-preserve). Additive — no
// `AUDIT_SCHEMA_VERSION` bump (same precedent).
//
// Feature 304 (FR-R6-F05) — additive system-scoped `artifact-lifecycle-mutation`; metadata-only payload
// in `./artifact-lifecycle/audit-payload`. Additive — no `AUDIT_SCHEMA_VERSION` bump (same precedent).
//
// Feature 318 (FR-R7-04) — additive task-scoped `agent-config-acknowledged`; closed metadata-only payload
// (`backend`, `fileCount`, `decision`) in `./agent-config-acknowledgement`. Additive — no schema bump.
//
// Principal Review F5/F6 — additive system-scoped `scanner-consent-changed` and
// `telemetry-credential-changed`; closed metadata-only payloads in
// `../audit/operator-security-audit-payload` (zero paths, zero secret values or raw key names).
// Additive — no `AUDIT_SCHEMA_VERSION` bump.
export const AUDIT_SCHEMA_VERSION = 3 as const;

export type {
  AuditPermissionMode,
  CliInvocationPayloadV3,
  PhaseEndPayloadV3
} from '../audit/audit-payload';

export const PHASE_EVENT_TYPES = ['phase-start', 'phase-end'] as const;

// Feature 026 — type-only contract for the `phase-start` audit payload.
// The runtime emission lives at src/controller/phase-runner.ts (it reads
// the immutable `WorkflowRun.pipeline` snapshot's PhaseDef; `model` and
// `effort` are omitted entirely when absent — no empty strings, no
// `null`). This shape is the schema downstream consumers (tests,
// dashboards, lint) match against; it must NOT be re-derived from a
// live catalog at emit time (FR-013, immutable-run-snapshot invariant).
//
// Feature 032 — extended with `isContinue: boolean`. The field is
// MANDATORY (always present on the payload); `undefined` on
// `PhaseRunInputs.isContinue` records `false`. Matches the strict
// `=== true` gate used by `ClaudeCliRunner.invoke` for the `-c` argv
// append so the audit record and the spawned argv stay in lock-step.
// Additive — no `AUDIT_SCHEMA_VERSION` bump (follows 028 / 030
// precedent). Historical records lack the field and are
// backwards-compatible per the warn-and-preserve parser discipline.
//
// Session reuse — extended with `sessionReuse: boolean`. The field is
// MANDATORY (always present on the payload); `undefined` on
// `PhaseRunInputs.sessionReuse` records `false`. Indicates the
// invocation reused a prior CLI session via `--resume <id>` for cost
// optimization (prompt cache preservation). Semantically distinct
// from `isContinue`. Additive — no `AUDIT_SCHEMA_VERSION` bump.
/**
 * Feature 098 (T045, FR-034) — `pipelineId` is optional on the four payloads an
 * invocation can reach without one. It used to be mandatory, and the emitters
 * kept it so by substituting the built-in Pipeline id whenever the invocation
 * supplied none. That id named a Pipeline the product no longer ships, so the
 * guarantee the mandatory field offered was that a reader always found *an*
 * attribution — not that the attribution was true. Absent is the honest shape:
 * a reader that finds no id knows none was claimed.
 */
export interface PhaseStartPayload {
  readonly pipelineId?: string;
  readonly phaseId: string;
  readonly runner: BackendRunnerKind;
  readonly model?: string;
  readonly effort?: string;
  readonly timeoutMs?: number;
  readonly isContinue: boolean;
  readonly sessionReuse: boolean;
  // FR-R4-F12: additive, optional; absent on every earlier row and read as not recorded; no
  // `AUDIT_SCHEMA_VERSION` bump (028 / 030 / 031 / 032 / 242 precedent).
  readonly promptIdentity?: PromptIdentity;
}

export const RUNNER_EVENT_TYPES = ['cli-invocation', 'file-write', 'runner-probe-failed'] as const;

export const LOOP_EVENT_TYPES = ['loop-iteration'] as const;

export const LIFECYCLE_EVENT_TYPES = [
  'pause',
  'resume',
  'warning',
  'error',
  'cancel'
] as const;

export const MONITOR_EVENT_TYPES = [
  'monitor-invocation-started',
  // Feature FR-R3-007 (T360) — READ-ONLY. Nothing writes these two any more.
  //
  // `monitor-stdout-line` was one entry per line of CLI stdout and accounted
  // for 93.2% of `audit.log`'s bytes while being read by nothing, which capped
  // the metrics horizon at roughly forty runs. Both writers were removed from
  // `src/monitor/claude-cli-monitor.ts`; the line content now goes to the
  // bounded sink in `src/monitor/cli-transport-sink.ts` and the volume is
  // carried once per invocation by `monitor-invocation-summary`.
  //
  // They stay in this list forever, and that is not politeness toward old
  // files — it is the warn-and-preserve rule. Live logs and archives on
  // operator disks hold thousands of these entries (1,839 in the workspace
  // that produced the measurement), and a type absent from the registry is a
  // type the parser reports as unknown on every cold-start scan. Removing
  // either name would turn a clean read of an existing archive into a stream
  // of `audit-schema-warning`s, which is exactly the outcome the rule forbids.
  // `AUDIT_SCHEMA_VERSION` did not bump for the same reason: removing a writer
  // is not an envelope change.
  'monitor-stdout-line',
  'monitor-stderr-line',
  'monitor-progress',
  'monitor-stall',
  'monitor-rate-limited',
  'monitor-invocation-completed',
  'monitor-invocation-failed',
  'monitor-invocation-canceled',
  'monitor-invocation-summary',
  // Feature 093 BUG-001 (T102a) — the two events the fix needs, both of them
  // records of something the monitor previously did in silence.
  //
  // `monitor-helper-invocation-exited`: a host-internal helper spawned on the
  // Run's behalf — today only the pre-phase compaction — has ended. It is NOT
  // one of the three invocation-terminal events above, and that distinction is
  // the whole fix: the compaction's exit used to be written as the Run's, which
  // ended the Run's monitoring while its phase child had six hours left to run.
  // A helper that dies badly is still a fact about the Run, so it is reported
  // here rather than dropped, with `outcome: 'failure'` when it exits unclean —
  // the audit tail renders that as an error line, which is what a compaction
  // crash deserves.
  //
  // `monitor-chunk-declined`: output arrived for a Run that cannot accept it.
  // The handlers used to `return` on that condition without leaving a trace,
  // which is why BUG-001 read as "the phase produced nothing" for six hours
  // instead of "the monitor refused 4,000 chunks". Emitted once per (run,
  // cause) on the sink's warn-once pattern, and the running total rides on the
  // Run's monitor state.
  //
  // Additive — no `AUDIT_SCHEMA_VERSION` bump (follows 028 / 030 / 031 / 032
  // precedent). Neither payload carries a path, and both are scalars.
  'monitor-helper-invocation-exited',
  'monitor-chunk-declined',
  // Feature 211 — the invocation has crossed `APPROACH_THRESHOLD_FRACTION` of
  // its absolute wall-clock bound and is still running.
  //
  // The three bounds on an invocation are all terminal-or-nothing: the idle
  // window, the stall detector, and `maxDurationSeconds`. A phase that keeps
  // producing output trips none of the first two, so the wall-clock cap used to
  // kill it with nothing written first — the operator saw a six-hour silence
  // and a SIGTERM, and read it as a hang. This is the record that makes the
  // distance to the bound answerable from the audit log alone.
  //
  // `outcome: 'info'` — an approach is not a failure, and `'failure'` renders
  // as an error line in the audit tail. The tail's `categorize` is given an
  // explicit `warning` branch for this type rather than letting it fall to the
  // `system` default.
  //
  // Additive — no `AUDIT_SCHEMA_VERSION` bump (028 / 030 / 031 / 032 and 093
  // BUG-001 above are the precedent). The payload is four scalars: elapsed,
  // the bound, the invocation id, and whether it was a helper. No path.
  'monitor-deadline-approaching'
] as const;

export const AUDIT_PIPELINE_EVENT_TYPES = [
  'audit-rotated',
  'audit-retention-applied',
  'audit-hydration-warning',
  'audit-schema-warning'
] as const;

// Sensitive local session-artifact lifecycle. Payloads contain aggregate
// counts/bytes and policy values only — never run ids, filenames, or paths.
export const SESSION_ARTIFACT_EVENT_TYPES = ['session-retention-applied'] as const;

// Feature 010 — retry-condition decision records.
// Uses dot-style identifier deliberately to avoid colliding with the
// existing phase-* dash-style naming (see specs/010-pipeline-resilience/research.md R3).
export const RETRY_CONDITION_EVENT_TYPES = ['phase.retry_evaluated'] as const;

// Feature 011 — delayed-retry resilience audit events. Emitted by the
// workflow-controller when a non-fatal failure is classified as
// `transient_error` (15-min backoff) or `rate_limit` (60-min backoff),
// when a manual retry overrides the scheduled timer, when a previously
// failing phase recovers via clean exit, and when the cap is exhausted
// (5 consecutive delayed retries) and the queue is paused.
export const DELAYED_RETRY_EVENT_TYPES = [
  'retry-scheduled',
  'retry-manual',
  'retry-recovered',
  'queue-paused'
] as const;

// Feature 017 — operator phase-control audit events.
export const PHASE_CONTROL_EVENT_TYPES = [
  'phase-pause-requested',
  'phase-paused',
  'phase-resumed',
  'phase-restarted',
  'phase-skipped',
  'phase-disabled',
  'phase-enabled',
  'phase-removed'
] as const;

export const QUEUE_CONTROL_EVENT_TYPES = [
  'queue-created',
  'queue-renamed',
  'queue-deleted',
  'queue-resumed',
  'queue-settings-saved',
  'task-modified',
  'task-removed',
  'task-reordered',
  'task-moved',
  // Feature 017 — BUG-001. Operator-driven task lifecycle transitions
  // distinct from the controller-side `cancel` lifecycle event. Both
  // payloads carry `{ taskId, runId? }` and route through the existing
  // `appendAudit()` sanitization point.
  'task-canceled',
  'task-restarted-from-canceled',
  // Feature 017 — BUG-003. Operator submission accepted as a pending
  // task. Distinct from `task-modified` / `task-reordered` because it
  // marks the queue-entry creation moment. Payload: `{ taskId,
  // queueId, via }` where `via` is one of `'dashboard-submit'` or
  // `'command-palette'`. Flows through the existing `appendAudit()`
  // sanitization point.
  'task-enqueued',
  'schedule-set',
  'schedule-cleared',
  'schedule-fired'
] as const;

export const PHASE_MESSAGE_EVENT_TYPES = [
  'phase-message-emitted',
  'phase-message-truncated',
  'phase-message-invalid'
] as const;

// Feature 010 — fatal-signature classification event. Feature 011 extends
// the payload with `source: 'built-in' | 'operator-defined'`; the event
// type itself was already known.
export const FATAL_SIGNATURE_EVENT_TYPES = ['fatal-signature-matched'] as const;

// Feature 012 — emitted by PhaseRunner when `schegent.claude.autoCompactPctOverride`
// is set and `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` has been merged into the
// CLI invocation env. Payload: { runId, phaseId, value }.
export const AUTO_COMPACT_OVERRIDE_EVENT_TYPES = ['auto-compact-override-applied'] as const;


// Feature 020 — phase log IPC events. Emitted by the sidebar message
// router after each `CMD_READ_PHASE_LOG` / `CMD_START_PHASE_LOG_TAIL` /
// `CMD_STOP_PHASE_LOG_TAIL` handler runs. Payloads are paths-free:
// they carry the selection tuple plus outcome/counts only. See
// specs/020-phase-level-logs/contracts/phase-log-ipc.md.
export const PHASE_LOG_EVENT_TYPES = [
  'phase-log-read',
  'phase-log-tail-started',
  'phase-log-tail-stopped'
] as const;

// Feature 028 — phase breakpoint lifecycle events. Emitted by the
// workflow controller on set/clear and by the phase runner on fire.
// Additive — no `AUDIT_SCHEMA_VERSION` bump (follows 010/011 precedent).
// See specs/028-advanced-phase-pausing/contracts/audit-events.md.
export const PHASE_BREAKPOINT_EVENT_TYPES = [
  'phase-breakpoint-set',
  'phase-breakpoint-cleared',
  'phase-breakpoint-fired'
] as const;

// Feature 030 — forward-only state migration audit events. Emitted by
// `WorkspaceStateStore.initialize()` (via extension.ts) after a v5 → v6
// coalesce so an operator can reconcile the single-queue collapse from
// the audit log alone. The payload is structural (counts + booleans +
// enum literals); it passes `SECRET_PATTERNS` unchanged. Additive — no
// `AUDIT_SCHEMA_VERSION` bump (follows 028 precedent).
export const STATE_MIGRATION_EVENT_TYPES = ['state-migrated', 'workflow-run-repaired'] as const;

// Feature 058 — multi-root workspace activation lifecycle audit event.
// Emitted by `extension.ts` at activation when the workspace contains more
// than one folder AND the `schegent.multiRoot.suppressWarning` setting is
// not `true`. The payload is bounded to `folderCount` (number) and
// `canonicalFolderName` (string — folder `.name` only, NEVER `.uri.fsPath`).
// Hard rule: NEVER serialize workspace root paths into the structured audit
// log. Additive — no `AUDIT_SCHEMA_VERSION` bump (follows 028 / 030 / 031 /
// 032 precedent). Historical records lack the event entirely and are
// backwards-compatible per the warn-and-preserve parser discipline.
export const WORKSPACE_LIFECYCLE_EVENT_TYPES = ['multi-root.warning-shown'] as const;

// Feature 059 — per-capability trust scope denial events. Emitted by
// the save-command handlers when an `isCapabilityAllowed(capability)`
// check returns `false` for a non-default payload. The payload is
// bounded to four primitives (capability/resolvedScope/reason from
// closed enums; `workspaceBasename` derived via `path.basename`). No
// operator-supplied string flows through this event, so
// `SECRET_PATTERNS` is unchanged. Additive — no `AUDIT_SCHEMA_VERSION`
// bump (follows 028 / 058 precedent). Historical records lack the
// event entirely and are backwards-compatible per the warn-and-preserve
// parser discipline.
export const TRUST_GATE_EVENT_TYPES = ['trust.capability-denied'] as const;

// Feature 063 — atomic queue full-reset event. Emitted by the
// `CMD_CLEAR_ALL` handler after the batched memento write completes
// and the runner has either acked the cancel signal or the 2s window
// has elapsed (FR-007). Payload is structural counts + a boolean +
// a closed-enum runner-state literal, so `SECRET_PATTERNS` is
// unchanged. Additive — no `AUDIT_SCHEMA_VERSION` bump (follows 058 /
// 059 precedent). No event is emitted when the operation is a no-op
// (FR-018 cancel path AND the idempotency rule from
// contracts/cmd-clear-all.md §Idempotency).
export const QUEUE_FULL_RESET_EVENT_TYPES = ['queue-cleared-all'] as const;

// FR-R3-150 (T1620) — queue-scoped Clean All, distinct from the
// workspace-wide `queue-cleared-all` above. Emitted by the queue-scoped
// orchestrator (`src/commands/clear-queue.ts`) once per confirmed,
// non-no-op `CMD_CLEAR_QUEUE`. Payload is structural counts + the addressed
// `queueId` + a closed-enum runner-state literal, so `SECRET_PATTERNS` is
// unchanged. Additive — no `AUDIT_SCHEMA_VERSION` bump (follows the 063
// precedent). No event is emitted when `ClearQueueResult.wasNoop` is `true`.
export const QUEUE_SCOPED_RESET_EVENT_TYPES = ['queue-cleared'] as const;

// Feature FR-R3-006 (T348) — the workspace-state reset transaction, recorded
// once per attempt. Deliberately one event rather than one per phase: a reset
// either happened or it did not, and six entries describing the same operator
// action would make the audit longer without making it more answerable.
//
// The event is emitted for a refusal and a failure as well as a success, which
// is the point — before this feature a reset that quietly did nothing left the
// same trace as one that did everything, namely none. It is also the event the
// audit log itself survives: reset never touches `.schegent/audit.log`, so the
// entry sits directly after the state it describes clearing.
//
// Additive — no `AUDIT_SCHEMA_VERSION` bump (follows the 058 / 059 / 063
// precedent). Historical records lack the event entirely, which the
// warn-and-preserve parser discipline already handles.
export const RESET_TRANSACTION_EVENT_TYPES = ['workspace-state-reset'] as const;

// Feature 065 — scheduled-start lifecycle and idle-pending transition events.
// Emitted by `ScheduledStartCoordinator`, the sidebar message router (intent
// validation), and `GuardedRunService` (horizon rejection / past-timestamp
// coercion / no-start-mode automation default). All payloads are structural
// (timestamps, queue id, source enums, counts) and pass `SECRET_PATTERNS`
// unchanged. Additive — no `AUDIT_SCHEMA_VERSION` bump (follows the
// 028/030/031/032/034 additive precedent). See
// specs/065-enqueue-start-separation/contracts/audit-events.diff.md.
export const SCHEDULE_EVENT_TYPES = [
  'scheduled-start-armed',
  'scheduled-start-fired',
  'scheduled-start-canceled',
  'scheduled-start-superseded',
  'scheduled-start-horizon-rejected',
  'scheduled-start-past-timestamp-coerced-to-now',
  'idle-pending-entered',
  'idle-pending-exited',
  'automation-enqueue-no-start-mode',
  // BUG-006 / FR-026: emitted when the retry handler converts a
  // retry-cap-exhausted rate-limit pause into a system-armed scheduled
  // restore via `GuardedRunService.transitionToScheduledRestore`.
  'system-pause-scheduled-restore',
  // BUG-006 / FR-027: emitted when the retry handler falls back to the
  // legacy `operator-paused` lifecycle because the reset timestamp could
  // not be parsed or is outside the 7-day horizon.
  'system-pause-restore-unavailable'
] as const;

// Feature 065 — emitted by `WorkspaceStateStore.initialize()` (via
// extension.ts) after a v6 → v7 lift completes. The payload is structural
// (counts + version literals + timestamp) and passes `SECRET_PATTERNS`
// unchanged. Additive — no `AUDIT_SCHEMA_VERSION` bump.
export const MIGRATION_V7_EVENT_TYPES = ['state-migrated-v6-to-v7'] as const;

// Feature 093 — emitted by `WorkspaceStateStore.initialize()` (via
// `migration-audit-forwarder.ts`) when the v10 → v11 reshape turns the singular
// `KEYS.run` record into the per-queue map, plus one event per repair the
// migrator had to make on the way. Three types rather than one: the reshape is
// the record an auditor correlates on, and a Run that had to be reassigned or a
// record that had to be repaired are separate facts about that same reshape —
// folding them into the reshape's payload would make "what happened to my Run"
// depend on parsing a count.
//
// Every payload is identifiers, counts and closed reason codes. A queue name is
// operator-authored content and never reaches the audit log, so `SECRET_PATTERNS`
// is unchanged. Additive — no `AUDIT_SCHEMA_VERSION` bump (follows the 030 / 065
// migration-event precedent); historical records lack these events entirely and
// stay readable under the warn-and-preserve parser discipline.
/**
 * FR-R3-103 — what activation decided about a persisted `running` Run, and what a lost fence
 * did to its child.
 *
 * WHY THREE EVENTS AND NOT ONE FIELD. These are three different histories and an operator
 * chasing "why did my Run not come back" needs to tell them apart:
 *
 *   - `run-resume-declined-orphan-alive` — the previous host's process tree is still running,
 *     so activation did NOT resume into it. Nothing failed; the Run is executing somewhere and
 *     this window is deliberately staying out of the worktree.
 *   - `run-invocation-aborted-on-supersession` — this window lost the execution fence while
 *     holding a live child, so the host terminated the invocation. The operator did not cancel
 *     it, which is precisely why it needs a record: without one, a Run that stops mid-phase
 *     looks like a crash.
 *   - `run-resumed` — the ordinary case, written by the activation sweep so the OTHER two are
 *     legible as exceptions rather than as the only entries that exist. A trail that logs only the
 *     unusual path cannot distinguish "nothing happened" from "nothing was checked".
 *
 * Every payload is ids, a closed liveness verdict, and nothing else. No paths, no
 * operator-authored content. Additive, so no `AUDIT_SCHEMA_VERSION` bump — the same
 * warn-and-preserve reasoning the migration families above record.
 */
/**
 * FR-R3-111 (FR-112) — an unparseable Run record was preserved rather than destroyed.
 *
 * WHY THIS EVENT EXISTS. The load path did `changed = true; continue;` — the record was dropped,
 * written over, and left no trace. An operator whose Run vanished had nothing to read, and no
 * reader could tell a corrupt record from one that never existed. Meanwhile an unparseable QUEUE
 * entry had been preserved for inspection since the v9 -> v10 migrator. The asymmetry was
 * unexplained, and the silence was the worse half of it.
 *
 * PAYLOAD DISCIPLINE. `queueId` and a closed reason code, plus the resulting depth so a reader can
 * see whether the cap is being approached. The rejected value itself is kept in the Memento
 * quarantine, NOT here: it is arbitrary persisted data and could carry anything, and the audit log
 * is not the place for content nobody has validated.
 */
export const RUN_QUARANTINE_EVENT_TYPES = ['run-record-quarantined'] as const;
export type RunQuarantineEventType = (typeof RUN_QUARANTINE_EVENT_TYPES)[number];

export interface RunRecordQuarantinedPayload {
  readonly queueId: string;
  readonly reason: 'unparseable' | 'migration-failed';
  readonly quarantineDepth: number;
}

/**
 * A preserved record, as stored.
 *
 * `raw` is the value that failed to parse. It lives in the Memento rather than in the audit log
 * precisely because it is unvalidated — see the payload note above.
 */
export interface RunQuarantineEntry {
  readonly queueId: string;
  readonly capturedAtMs: number;
  readonly reason: 'unparseable' | 'migration-failed';
  readonly raw: unknown;
}

/**
 * How many quarantined Run records to keep.
 *
 * Bounded oldest-out, in the same shape the queue quarantine uses: a corruption loop must not be
 * able to fill the Memento. Small on purpose — these exist to be looked at once, and twenty is
 * already more than anyone will read.
 */
export const RUN_QUARANTINE_CAP = 20;

export const RUN_RESUME_EVENT_TYPES = [
  'run-resumed',
  'run-resume-declined-orphan-alive',
  'run-invocation-aborted-on-supersession'
] as const;
export type RunResumeEventType = (typeof RUN_RESUME_EVENT_TYPES)[number];

/**
 * The payload for all three.
 *
 * `liveness` is carried on the declined and resumed arms because it is the reason for the
 * decision, and an operator reading `run-resumed` on a Run whose previous tree could not be
 * checked should be able to see that `unanswerable` — not infer it from an ordinary-looking
 * resume. Absent on the supersession arm, where no liveness question was asked.
 */
export interface RunResumePayload {
  readonly queueId: string;
  readonly runId: string;
  readonly liveness?: 'alive' | 'dead' | 'unrecorded' | 'unanswerable' | 'orphaned-group';
}

/**
 * A non-terminal Run whose Task row no longer exists in any queue, ended at
 * load.
 *
 * WHY THERE IS AN EVENT AT ALL. This is a repair the operator did not ask for,
 * made to state they can no longer see — the row that named the Run is gone, so
 * nothing on any surface says the Run was ever there. A repair nobody can read
 * about is indistinguishable from the deadlock it fixes, which is the whole
 * complaint the `run-record-quarantined` family answers one key over.
 *
 * PAYLOAD DISCIPLINE. Queue id, run id, and the closed status the Run carried
 * before it was ended. No task description, no feature directory, no phase
 * name: the first is operator-authored and the other two can carry a path.
 * `priorStatus` is a `WorkflowRunStatus` literal, so it is a closed code by
 * construction rather than by review.
 *
 * A DISTINCT TYPE, not `run-record-repaired` with a widened reason — the same
 * choice, for the same stated reason, as `history-record-repaired` below: one
 * type covering both repairs would make "which half of the pair was missing" a
 * question the payload could not answer. That is also why there is no `reason`
 * field here; its only value would repeat the event type.
 */
export const RUN_RECONCILIATION_EVENT_TYPES = ['run-canceled-task-row-removed'] as const;
export type RunReconciliationEventType = (typeof RUN_RECONCILIATION_EVENT_TYPES)[number];

export interface RunCanceledTaskRowRemovedPayload {
  readonly queueId: string;
  readonly runId: string;
  readonly priorStatus: 'running' | 'paused';
}

export const MIGRATION_V10_EVENT_TYPES = [
  'state-migrated-v9-to-v10'
] as const;

export const MIGRATION_V11_EVENT_TYPES = [
  'state-migrated-v10-to-v11',
  'run-reassigned-to-default-queue',
  'run-record-repaired'
] as const;

export const MIGRATION_V13_EVENT_TYPES = [
  'state-migrated-v12-to-v13',
  'queue-pause-divergence-resolved'
] as const;

// FR-R3-010 — emitted by `WorkspaceStateStore.initialize()` (via
// `migration-audit-forwarder.ts`) when the v11 → v12 reshape partitions the flat
// `KEYS.history` array into the per-queue map. Same three-shape structure as the
// v11 family above and for the same reason: the reshape is what an auditor
// correlates on, and entries that could not be attributed to a queue are a
// separate fact about that reshape rather than a count buried in its payload.
//
// `history-record-repaired` is deliberately a distinct type from v11's
// `run-record-repaired` — the two migrations repair different keys, and one type
// covering both would make "which record was unreadable" a question the payload
// could not answer.
//
// Every payload is queue identifiers, counts and closed reason codes. A history
// entry carries a task description, an error summary and a feature id; none of
// the three reaches the log, so `SECRET_PATTERNS` is unchanged. Additive — no
// `AUDIT_SCHEMA_VERSION` bump, following the 030 / 065 / 093 migration-event
// precedent.
export const MIGRATION_V12_EVENT_TYPES = [
  'state-migrated-v11-to-v12',
  'history-entries-unattributed',
  'history-record-repaired'
] as const;

// Feature 072 — task-level execution lifecycle events. Bridges the gap
// between operator-driven queue events (task-enqueued, task-removed, etc.)
// and system-driven phase events (phase-start, phase-end). Enables the
// Metrics Dashboard (073) to derive task-level timing, counts, and terminal
// status directly from the append-only audit log. `phase-jumped` is grouped
// here because it co-ships and is a task lifecycle concern (prevents task
// failure metric corruption when Feature 071 "Jump to Next Step" fires).
// Additive — no `AUDIT_SCHEMA_VERSION` bump.
export const TASK_EXECUTION_EVENT_TYPES = [
  'task-execution-started',
  'task-execution-ended',
  'task-execution-paused',
  'phase-jumped'
] as const;

// Feature 076 — emitted after an optional phase reaches a terminal failed or
// timed-out outcome and the sequencer continues to the next phase. The
// payload is deliberately structural and paths-free: no configured CLI path,
// stdout/stderr, environment value, operator-authored instruction, or stack
// trace is permitted. The ordinary `phase-end` remains the authoritative
// failure evidence; this event records only the continuation decision.
export const OPTIONAL_PHASE_EVENT_TYPES = [
  'phase-optional-failure-continued'
] as const;

// Feature 075 — operator-requested backend diagnostics. Payloads are bounded
// structural data only: runner, status, timing, generic cause, and numeric
// exit code. Paths, environment values, output, and stack traces are forbidden.
export const BACKEND_PING_EVENT_TYPES = ['backend-ping'] as const;

// Feature 073 — Metrics Dashboard adoption tracking (FR-022). Emitted at
// most once per session on first Metrics tab activation. Additive — no
// `AUDIT_SCHEMA_VERSION` bump.
export const METRICS_EVENT_TYPES = ['metrics-view-opened'] as const;

// FR-R3-064 — the per-run record of which backend a run was admitted to and
// under what containment posture. Additive — no `AUDIT_SCHEMA_VERSION` bump
// (follows the 028 / 030 / 031 / 032 precedent recorded above). Historical logs
// lack the event entirely, which the warn-and-preserve parser already tolerates.
//
// WHY THIS EXISTS
//
// `schegent.backend.allowUncontainedBackends`' shipped description promised that
// "every run that uses an uncontained backend records the fact in the audit log"
// and nothing recorded it. FR-R3-056 shipped the refusal at
// `createBackendRunner` and filed the missing per-run record as outstanding in
// `docs/architecture/agent-capability-posture.md`; this closes it (shape B).
//
// WHAT IT IS NOT
//
// It is not the enforcement. `createBackendRunner` still refuses at the last
// point before an uncontained backend exists as an object, and this event does
// not move, weaken, or duplicate that. It is not a consent *prompt* either — the
// setting is the consent surface, which is shape 3's recorded decision.
//
// ONE EVENT, BOTH CLASSIFICATIONS
//
// A `codex` run records `containment: 'os-enforced'`. That is deliberate: the
// absence of an entry has to mean "not recorded", so the contained case is
// recorded evidence rather than silence. Consent is the `containment: 'none'`
// case, which is a property of the payload rather than of a second event type.
export const BACKEND_POSTURE_EVENT_TYPES = ['backend-posture-admitted'] as const;

// Feature 318 (FR-R7-04, FR-005) — per-workspace repository agent configuration acknowledgement decision.
export const AGENT_CONFIG_ACK_EVENT_TYPES = ['agent-config-acknowledged'] as const;

/**
 * FR-R3-086 (H-01 / SEC-08) — a phase refused because its declared capability
 * set cannot be enforced.
 *
 * DECLARED HERE BEFORE ANY OPERATOR-FACING TEXT CLAIMS IT. `D2` exists because a
 * manifest promised a record the contract did not declare, and
 * `tests/lint/capability-text-contract-parity.test.ts` fails when a document
 * names an event this contract does not carry. The order is the point: contract
 * first, prose second.
 *
 * WHAT THIS IS NOT. It is not a tool-call denial. The host does not observe tool
 * calls — it narrows the authority the backend grants itself and the backend's
 * own permission engine refuses at the attempt. This event records the case where
 * the backend has NO surface that can express a withheld capability, so the phase
 * is refused before it starts rather than run with the declared set ignored.
 *
 * That distinction is the honest half of this mechanism and it is repeated in
 * `docs/security/threat-model.md` in the same section that states what the
 * mechanism does bound.
 */
export const CAPABILITY_REFUSAL_EVENT_TYPES = [
  'capability-refused',
  // FR-R3-086 — the OTHER half, and it was missing.
  //
  // The refusal was recorded and the grant was not, so a Run whose phase declared
  // a narrowed set and ran successfully left nothing in evidence saying which
  // bound applied. Argv is where the bound actually lives and argv is an OMITTED
  // key in `audit-payload.ts` — deliberately, because it carries paths — so there
  // was no second place to look either.
  //
  // The point of this mechanism is a bound an operator approved, and evidence is
  // where approval gets checked after the fact. A control whose effect cannot be
  // observed is the exact shape this round exists to refuse, so the applied set
  // is recorded with the same closed-union payload discipline as the refusal.
  'capability-applied'
] as const;
export type CapabilityRefusalEventType = (typeof CAPABILITY_REFUSAL_EVENT_TYPES)[number];

/**
 * The payload, and every field is a closed union, a number, or an array of
 * closed-union members.
 *
 * NO PATHS, no task description, no operator-authored content — the standing
 * rules for every audit payload in this contract. `phaseIndex` addresses the
 * phase by position because a sequence may repeat a phase, which is the same
 * reason pipeline bindings address by index rather than by id.
 */
export interface CapabilityRefusedPayload {
  readonly kind: BackendRunnerKind;
  readonly unenforceable: readonly PhaseCapability[];
  /** FR-R4-F06 (K3) -- the subset whose flag exists in the planner but no capture confirmed. */
  readonly unqualified: readonly PhaseCapability[];
  readonly phaseIndex: number;
}

/**
 * The set a phase actually ran under, recorded only when the phase DECLARED one.
 *
 * A phase that declares nothing runs with today's argv byte for byte, and
 * recording a default that changed nothing would put a line in every Run's
 * evidence that says only "unchanged". The event exists to make a NARROWING
 * observable, so it is emitted exactly when there is a narrowing to observe.
 *
 * Same payload discipline as the refusal above: a closed union, an array of
 * closed-union members, and a number. No paths, no operator-authored content.
 */
export interface CapabilityAppliedPayload {
  readonly kind: BackendRunnerKind;
  readonly granted: readonly PhaseCapability[];
  readonly phaseIndex: number;
  /** FR-R4-F06 (K5) -- how the withheld capabilities are enforced. */
  readonly enforcement: CapabilityEnforcement;
  /** FR-R4-F06 (K5) -- what the restriction still leaves open. Sorted; empty when nothing is. */
  readonly residuals: readonly CapabilityResidual[];
  /**
   * FR-R3-105 (FR-066) — what the backend's own configuration said, observed.
   *
   * WHY EVIDENCE OF A BOUND IS NOT ENOUGH WITHOUT THIS. A narrowed argv defers to
   * whatever the CLI's ambient configuration says. The host does not pin that file,
   * so `granted` above answered "which bound did the host apply" while `PhaseRunner`
   * wires `observeHostAmbientConfig` (`src/services/ambient-config-observer.ts`) to
   * record the user-level config digest. The threat model discloses the trust anchor
   * and that a *local config file* can widen a narrowed set with every flag honoured.
   *
   * `null` when no configuration was found, which is itself an answer.
   *
   * NO PATH, deliberately, and this is the hard rule rather than a preference:
   * workspace paths may not be serialized into the structured audit log, and a
   * home-directory path is worse — it carries the operator's username. So the
   * observation is a digest of the values plus the NAMES of the keys read. A
   * reader comparing two Runs can tell whether the ambient configuration changed
   * between them, which is the question evidence needs to answer, without the log
   * carrying the configuration itself.
   */
  readonly ambientConfig: AmbientConfigObservation | null;
}

/**
 * An observation of the backend CLI's own configuration at the moment a bound was
 * applied.
 *
 * Deliberately not the configuration. `digest` is a hex digest over the observed
 * values, so two Runs can be compared for sameness; `keysObserved` names which keys
 * were read, so a reader knows the digest's scope rather than trusting it. Neither
 * carries a path, a value, or anything operator-authored.
 */
export interface AmbientConfigObservation {
  readonly digest: string;
  readonly keysObserved: readonly string[];
}

/**
 * FR-R3-083 / FR-R3-054 §5 — a terminal state that does not lie, in EVIDENCE.
 *
 * When the backend's process group cannot be proven gone within the grace window
 * after SIGKILL, the runner logs a warning. `FR-R3-054`'s acceptance asks for the
 * degraded path to be "visibly recorded in evidence", and a runtime-log line is not
 * evidence: it is not in the audit record, so an operator reconstructing why a
 * later phase saw foreign writes has nothing to read.
 *
 * SIGKILL is not catchable, so a group that survives it is a group Schegent does
 * not own. That is a fact about a Run and belongs in the Run's record.
 *
 * WHY AN EVENT AND NOT A `TerminationReason`
 *
 * `FR-R3-054` §5 named the reason it did not ship one: that union is closed and
 * persisted in `WorkflowRun`, so extending it is a state-schema change with its own
 * migration story. `FR-R3-064` established the shape used instead — an audit event
 * carrying the Run's identity, needing no migration — and this follows it.
 *
 * ABSENCE IS THE SIGNAL. No event is emitted when the tree is confirmed gone, so a
 * Run with no such entry is a Run whose descendants were accounted for.
 */
export const PROCESS_TREE_EVENT_TYPES = ['process-tree-unconfirmed'] as const;

/**
 * The closed payload for a `process-tree-unconfirmed` entry.
 *
 * Identifiers and a bounded classification, and nothing else. No path, no argv, no
 * operator-authored content, no message — the same discipline
 * `BackendPostureAdmittedPayload` states for itself, and for the same reason: a
 * payload with nowhere to put a secret needs no redaction to be safe.
 *
 * `pid` is the direct child's, and is present because an operator with a surviving
 * process to find needs somewhere to start. It is a runtime identifier of a process
 * this product spawned, not a property of the workspace.
 */
export interface ProcessTreeUnconfirmedPayload {
  /**
   * Which adapter's tree it was. A closed union, so this payload's "nowhere to put
   * a secret" claim is enforced by the type rather than asserted by a comment.
   */
  readonly runner: RunnerLabel;
  /** The direct child's pid, or `null` when the child never had one. */
  readonly pid: number | null;
  /**
   * WHICH RUNGS ACTUALLY RAN before the group was found alive.
   *
   * One member today — `sigterm-then-sigkill` — because the ladder escalates on the
   * GROUP, so a report is only reachable after a delivered SIGKILL. See
   * `TreeEscalation` for the arm that existed briefly and was removed, and why.
   *
   * Carried from the runner rather than stamped here: if a rung is ever added, it
   * reaches the audit record without an edit to the recorder.
   */
  readonly escalation: TreeEscalation;
}

/**
 * FR-R4-F06 (FR-023) -- shutdown released ownership with a tree it could not answer for. Its own
 * family rather than a member of `PROCESS_TREE_EVENT_TYPES`: that event means a delivered SIGKILL and
 * a surviving group, which neither Windows nor a ladder cut off by the bound is.
 */
export const HOST_TEARDOWN_EVENT_TYPES = ['host-teardown-unconfirmed'] as const;

/**
 * FR-R4-F06 (FR-023) -- the closed payload for a `host-teardown-unconfirmed` entry: shutdown released
 * ownership while a tree could not be confirmed gone. `platform-unanswerable` is Windows (`taskkill`
 * was sent, no tree can be confirmed); `bound-elapsed` is a ladder still pending at the teardown
 * bound, which `boundMs` records. Run, phase and iteration ride on the entry's envelope. Identifiers
 * and a bounded class only: no path, argv, environment value or message (hard rule 22).
 */
export interface HostTeardownUnconfirmedPayload {
  readonly runner: RunnerLabel;
  /** The direct child's pid, or `null` when the child never had one. */
  readonly pid: number | null;
  readonly result: 'platform-unanswerable' | 'bound-elapsed';
  readonly boundMs: number;
  /** FR-R6-F09 (FR-009, research R12) -- `result` in the qualification vocabulary. */
  readonly teardownOutcome: TeardownOutcome;
  readonly residuals: readonly TeardownResidual[];
}

/**
 * FR-R3-064 — the closed payload for a backend-posture audit entry.
 *
 * Three bounded primitives and nothing else. No argv, no CLI path, no cwd, no
 * workspace root, no message, no free-form text. `SECRET_PATTERNS` is unchanged
 * because the payload has nowhere to put a secret — the same discipline
 * `ProcessExchangePayload` states for itself, and for the same reason: keeping
 * a value out is more reliable than filtering it on the way through.
 */
export interface BackendPostureAdmittedPayload {
  /** The backend this run was admitted to. */
  readonly runner: BackendRunnerKind;
  /**
   * The classification that backend's own argv carries, from
   * `services/backend-containment-policy`. Derived at emission from the runner
   * kind — never passed in, so it cannot disagree with the policy.
   */
  readonly containment: BackendContainment;
  /**
   * FR-R3-125 (FR-002) — WHICH boundary, where `containment` says only whether
   * there is one.
   *
   * ADDITIVE. No `AUDIT_SCHEMA_VERSION` bump, on the same reasoning FR-R3-064
   * recorded for this payload's original three fields: the warn-and-preserve
   * parser tolerates a payload without it, and a historical entry that lacks it is
   * a pre-FR-R3-125 log rather than a malformed one.
   *
   * `'none'` IS A VALUE. An absent field means "not recorded"; `'none'` means
   * "recorded, and there was no boundary". Collapsing the two would make the
   * uncontained case indistinguishable from the un-instrumented one, which is the
   * distinction FR-R3-064 built this event to preserve.
   *
   * The value set is closed and comes from one table in
   * `services/backend-containment-policy`, which `containmentOf` also derives
   * from; `tests/lint/containment-qualification-parity.test.ts` asserts the
   * qualification record names the same mechanism for every backend.
   */
  readonly containmentMechanism: BackendContainmentMechanism;
  /**
   * Whether `schegent.backend.uncontainedBackends` named THIS backend at THIS
   * emission.
   *
   * Never a cached value. `extension.ts` reads the setting once at activation
   * for the registry's construction-time refusal; reusing that would record an
   * activation-time posture for a run happening now, which is the cached-verdict
   * defect FR-R3-056 finding 1 removed.
   */
  readonly uncontainedAllowed: boolean;
}

// Feature 084 — Phase exchange (FR-047, FR-049). The payload records the
// operation, the resource ids, the scope, the per-resource outcomes, and the
// counts, and nothing else. Document contents, instruction or skill text, file
// names, absolute paths, and workspace roots are forbidden (FR-048) — see
// `ProcessExchangePayload` below, which has no field that could carry them.
//
// `process-exchange-import-refused` is what makes FR-049 hold on the read side:
// a document this build declined leaves a record, so a blocked import is
// distinguishable from an import that never happened. A refusal that a
// capability gate produced is audited by the trust gate at commit instead, under
// `trust.capability-denied` — the two are separate events because they are
// separate decisions, taken at different times, about different things.
//
// Feature 085 adds `process-exchange-import-committed`, and only because a
// package can land in pieces (FR-042a). 084 audited no write at all: one Phase
// either landed or it did not, and the catalog was the record. A package writes
// two layers that can succeed independently, so two layers agreeing with each
// other no longer says anything about the document that produced them — the
// commit record is what makes a partial import distinguishable from an operator
// who imported the Phases alone (FR-061).
// Additive — no `AUDIT_SCHEMA_VERSION` bump.
export const PROCESS_EXCHANGE_EVENT_TYPES = [
  'process-exchange-export',
  'process-exchange-import-refused',
  'process-exchange-import-committed'
] as const;

// Feature 092 (T066, FR-038, FR-038a) — one record per overlap *episode*, not
// per drain tick: emitted the moment the workspace's in-flight count crosses
// from one to two, and not again until it has dropped back below two. The
// payload carries the FR-023a core fields plus `queueIds`, the identifiers of
// the queues in flight at that instant. Identifiers only — a queue name is
// operator-authored content and the audit log never learns one; the UI resolves
// ids to names at display time.
export const CONCURRENCY_EVENT_TYPES = ['runs-overlapped'] as const;

// FR-R3-077 / FR-R3-079 (feature 153) — the two point-of-effect refusals this
// round added, as evidence rather than as log lines.
//
// `run-snapshot-declined` is the read side of the execution fence: a driver
// loaded a Run record stamped at a generation the ownership registry has since
// superseded, and refused to act on it. `output-target-refused-at-dispatch` is
// the output target's second verdict, taken immediately before the frozen plan
// reaches the runner, when a component of the target's path stopped resolving
// inside the workspace after the operator confirmed it.
//
// Both record a refusal (`failure` in the three-arm outcome vocabulary) and both are additive — no `AUDIT_SCHEMA_VERSION`
// bump. A refusal nobody can see afterwards is a refusal nobody can act on.
export const POINT_OF_EFFECT_EVENT_TYPES = [
  'run-snapshot-declined',
  'output-target-refused-at-dispatch'
] as const;

// Feature 100 (T513, FR-052, FR-053, FR-054, FR-055) — the three catalog
// lifecycle transitions that move a definition's pointers. Three event types
// rather than one with an `operation` field, because FR-052 asks for exactly
// that: an operator reading the log filters on the event type, and three
// literals make "what publications happened" a selection rather than a scan
// with a predicate.
//
// The three that are here are the three that move a pointer. `saveDraft` and
// `discardDraft` are deliberately absent (FR-054, SC-010): a draft is work in
// progress, its record is the store's own version history, and auditing every
// keystroke-adjacent save would turn the log into a second copy of that history
// — 085's rule for `import`, applied to the operations it applies to.
//
// The payload is `CatalogLifecyclePayload` below, which has no field a body, a
// note, or a workspace root could ride out in. Additive — no
// `AUDIT_SCHEMA_VERSION` bump: `isKnownAuditEventType` already skips a literal
// it does not recognize and the parser's warn-and-preserve discipline carries an
// unknown one through, so no existing consumer breaks on these (FR-055, and the
// same reasoning 084/085/092 recorded above).
export const CATALOG_LIFECYCLE_EVENT_TYPES = [
  'definition-published',
  'definition-deactivated',
  'definition-restored'
] as const;

/**
 * FR-R3-127 (FR-006) — an operator removed or exported evidence.
 *
 * ADDITIVE. No `AUDIT_SCHEMA_VERSION` bump, on the FR-R3-064 precedent: the
 * warn-and-preserve parser tolerates an unknown type, and no historical log
 * contains these.
 *
 * WHY THEY ARE AUDITED AT ALL, since `FR-R3-085` shipped the services without an
 * audit dependency. Deleting a Run's evidence removes the artifacts an
 * investigation would read. It does NOT remove `.schegent/audit.log` — that is a
 * different artifact with its own retention — so a record of the removal survives
 * the removal, which is the only arrangement under which "evidence was deleted" is
 * answerable later. An operator action on evidence that leaves no trace is the gap,
 * not the audit.
 *
 * WHAT THE PAYLOADS MAY NOT CARRY: a path inside the evidence store, a run id
 * beyond the envelope's own, an artifact name, or a destination directory. The
 * envelope already names the run; a destination is an operator's filesystem layout
 * and is not this log's business. Counts and a refusal reason are the whole
 * payload, on the `CATALOG_LIFECYCLE` closure discipline.
 */
export const EVIDENCE_LIFECYCLE_EVENT_TYPES = ['evidence-deleted', 'evidence-exported'] as const;

/** FR-R4-F04 (FR-028) — the operator reset their attribution pseudonym; the row carries neither value. */
export const OPERATOR_ATTRIBUTION_EVENT_TYPES = ['operator-pseudonym-reset'] as const;

/** FR-R6-F05 (FR-022) — one artifact lifecycle mutation: kind, operation id, counts and result only. */
export const ARTIFACT_LIFECYCLE_EVENT_TYPES = ['artifact-lifecycle-mutation'] as const;

/** FR-R7-03 (FR-004, FR-005) — metadata-only SQLite backup and restore events; zero raw paths. */
export const STORE_BACKUP_RESTORE_EVENT_TYPES = ['store-backup', 'store-restore', 'workspace-store-purged'] as const;

/** Principal Review F5/F6 — metadata-only standalone scanner consent and telemetry credential events. */
export const OPERATOR_SECURITY_EVENT_TYPES = [
  'scanner-consent-changed',
  'telemetry-credential-changed'
] as const;

/** FR-R5-F30 (SPEC-08, D7) — metadata-only workflow control-flow events (IDs, enums, counts, generation, timestamps only). */
export const CONTROL_FLOW_EVENT_TYPES = [
  'control-decision',
  'control-attempt-admitted',
  'control-wait',
  'control-return',
  'control-notice',
  'control-command'
] as const;

export const ALL_AUDIT_EVENT_TYPES = [
  ...PHASE_EVENT_TYPES,
  ...RUNNER_EVENT_TYPES,
  ...LOOP_EVENT_TYPES,
  ...LIFECYCLE_EVENT_TYPES,
  ...MONITOR_EVENT_TYPES,
  ...AUDIT_PIPELINE_EVENT_TYPES,
  ...SESSION_ARTIFACT_EVENT_TYPES,
  ...RETRY_CONDITION_EVENT_TYPES,
  ...DELAYED_RETRY_EVENT_TYPES,
  ...PHASE_CONTROL_EVENT_TYPES,
  ...QUEUE_CONTROL_EVENT_TYPES,
  ...PHASE_MESSAGE_EVENT_TYPES,
  ...FATAL_SIGNATURE_EVENT_TYPES,
  ...AUTO_COMPACT_OVERRIDE_EVENT_TYPES,
  ...PHASE_LOG_EVENT_TYPES,
  ...PHASE_BREAKPOINT_EVENT_TYPES,
  ...STATE_MIGRATION_EVENT_TYPES,
  ...WORKSPACE_LIFECYCLE_EVENT_TYPES,
  ...TRUST_GATE_EVENT_TYPES,
  ...QUEUE_FULL_RESET_EVENT_TYPES,
  ...QUEUE_SCOPED_RESET_EVENT_TYPES,
  ...RESET_TRANSACTION_EVENT_TYPES,
  ...SCHEDULE_EVENT_TYPES,
  ...MIGRATION_V7_EVENT_TYPES,
  ...MIGRATION_V10_EVENT_TYPES,
  ...MIGRATION_V11_EVENT_TYPES,
  ...MIGRATION_V12_EVENT_TYPES,
  ...MIGRATION_V13_EVENT_TYPES,
  ...TASK_EXECUTION_EVENT_TYPES,
  ...OPTIONAL_PHASE_EVENT_TYPES,
  ...BACKEND_PING_EVENT_TYPES,
  ...BACKEND_POSTURE_EVENT_TYPES,
  ...CAPABILITY_REFUSAL_EVENT_TYPES,
  // FR-R3-103 — activation's resume decision and the supersession abort.
  ...RUN_RESUME_EVENT_TYPES,
  // FR-R3-111 — a corrupt Run record preserved rather than destroyed.
  ...RUN_QUARANTINE_EVENT_TYPES,
  // A Run whose Task row was deleted out from under it, ended at load.
  ...RUN_RECONCILIATION_EVENT_TYPES,
  ...PROCESS_TREE_EVENT_TYPES,
  ...HOST_TEARDOWN_EVENT_TYPES,
  ...METRICS_EVENT_TYPES,
  ...PROCESS_EXCHANGE_EVENT_TYPES,
  ...CONCURRENCY_EVENT_TYPES,
  ...POINT_OF_EFFECT_EVENT_TYPES,
  ...CATALOG_LIFECYCLE_EVENT_TYPES,
  // FR-R3-127 — an operator removed or exported a Run's evidence.
  ...EVIDENCE_LIFECYCLE_EVENT_TYPES,
  // FR-R4-F03 — the audit writer's own record of a damaged tail or a history reset.
  'audit-integrity-condition',
  // FR-R4-F04 — the operator reset their attribution pseudonym.
  ...OPERATOR_ATTRIBUTION_EVENT_TYPES,
  // FR-R5-F30 — metadata-only workflow control-flow events.
  ...CONTROL_FLOW_EVENT_TYPES,
  // FR-R6-F05 — an artifact lifecycle mutation (deletion, quarantine, archival, policy adoption).
  ...ARTIFACT_LIFECYCLE_EVENT_TYPES,
  // FR-R7-04 — per-workspace repository agent config acknowledgement (backend, fileCount, decision).
  ...AGENT_CONFIG_ACK_EVENT_TYPES,
  // FR-R7-03 — SQLite store backup and restore operator actions (metadata-only, zero paths).
  ...STORE_BACKUP_RESTORE_EVENT_TYPES,
  // Principal Review F5/F6 — standalone scanner consent and OTLP credential actions (metadata-only).
  ...OPERATOR_SECURITY_EVENT_TYPES
] as const;

export type PhaseEventType = (typeof PHASE_EVENT_TYPES)[number];
export type RunnerEventType = (typeof RUNNER_EVENT_TYPES)[number];
export type LoopEventType = (typeof LOOP_EVENT_TYPES)[number];
export type LifecycleEventType = (typeof LIFECYCLE_EVENT_TYPES)[number];
export type MonitorAuditEventType = (typeof MONITOR_EVENT_TYPES)[number];
export type AuditPipelineEventType = (typeof AUDIT_PIPELINE_EVENT_TYPES)[number];
export type SessionArtifactEventType = (typeof SESSION_ARTIFACT_EVENT_TYPES)[number];
export type RetryConditionEventType = (typeof RETRY_CONDITION_EVENT_TYPES)[number];
export type DelayedRetryEventType = (typeof DELAYED_RETRY_EVENT_TYPES)[number];
export type PhaseControlEventType = (typeof PHASE_CONTROL_EVENT_TYPES)[number];
export type QueueControlEventType = (typeof QUEUE_CONTROL_EVENT_TYPES)[number];
export type PhaseMessageEventType = (typeof PHASE_MESSAGE_EVENT_TYPES)[number];
export type FatalSignatureEventType = (typeof FATAL_SIGNATURE_EVENT_TYPES)[number];
export type AutoCompactOverrideEventType = (typeof AUTO_COMPACT_OVERRIDE_EVENT_TYPES)[number];
export type PhaseLogEventType = (typeof PHASE_LOG_EVENT_TYPES)[number];
export type PhaseBreakpointEventType = (typeof PHASE_BREAKPOINT_EVENT_TYPES)[number];
export type StateMigrationEventType = (typeof STATE_MIGRATION_EVENT_TYPES)[number];
export type WorkspaceLifecycleEventType = (typeof WORKSPACE_LIFECYCLE_EVENT_TYPES)[number];
export type TrustGateEventType = (typeof TRUST_GATE_EVENT_TYPES)[number];
export type QueueFullResetEventType = (typeof QUEUE_FULL_RESET_EVENT_TYPES)[number];
export type QueueScopedResetEventType = (typeof QUEUE_SCOPED_RESET_EVENT_TYPES)[number];
export type ResetTransactionEventType = (typeof RESET_TRANSACTION_EVENT_TYPES)[number];
export type ScheduleAuditEventType = (typeof SCHEDULE_EVENT_TYPES)[number];
export type MigrationV7EventType = (typeof MIGRATION_V7_EVENT_TYPES)[number];
export type MigrationV10EventType = (typeof MIGRATION_V10_EVENT_TYPES)[number];
export type MigrationV11EventType = (typeof MIGRATION_V11_EVENT_TYPES)[number];
export type MigrationV12EventType = (typeof MIGRATION_V12_EVENT_TYPES)[number];
export type MigrationV13EventType = (typeof MIGRATION_V13_EVENT_TYPES)[number];
export type TaskExecutionEventType = (typeof TASK_EXECUTION_EVENT_TYPES)[number];
export type BackendPingEventType = (typeof BACKEND_PING_EVENT_TYPES)[number];
export type BackendPostureEventType = (typeof BACKEND_POSTURE_EVENT_TYPES)[number];
export type ProcessTreeEventType = (typeof PROCESS_TREE_EVENT_TYPES)[number];
export type OptionalPhaseEventType = (typeof OPTIONAL_PHASE_EVENT_TYPES)[number];
export type MetricsEventType = (typeof METRICS_EVENT_TYPES)[number];
export type ProcessExchangeEventType = (typeof PROCESS_EXCHANGE_EVENT_TYPES)[number];
export type CatalogLifecycleEventType = (typeof CATALOG_LIFECYCLE_EVENT_TYPES)[number];
export type EvidenceLifecycleEventType = (typeof EVIDENCE_LIFECYCLE_EVENT_TYPES)[number];
export type ControlFlowEventType = (typeof CONTROL_FLOW_EVENT_TYPES)[number];

export interface ControlFlowAuditPayload {
  readonly rootRunId: string;
  readonly invocationId: string;
  readonly frameKey?: string;
  readonly generation: number;
  readonly candidateId?: string;
  readonly attemptId?: string;
  readonly attemptOrdinal?: number;
  readonly backend?: BackendRunnerKind;
  readonly reasonCode?: string;
  readonly commandKind?: string;
  readonly returnCommitId?: string;
  readonly timestampMs: number;
}

/**
 * FR-R3-127 — the closed payload for both evidence-lifecycle events.
 *
 * Counts and one refusal reason. No path, no artifact name, no destination: see the
 * docblock on `EVIDENCE_LIFECYCLE_EVENT_TYPES` for why each is absent, and note
 * that the way to keep them out is to give the payload nowhere to put them.
 */
export interface EvidenceLifecyclePayload {
  /** Artifacts removed or carried. */
  readonly artifacts: number;
  /** Artifacts the operation could not touch, and why it stopped, if it did. */
  readonly retained?: number;
  readonly refusedReason?: string;
}

/**
 * Feature 084 — the closed payload for a process exchange audit entry, widened
 * by feature 085 to name the Pipeline kind as well. Closed on purpose: FR-048
 * forbids document contents, authored text, file names, absolute paths, and
 * workspace roots, and the way to keep them out is to give the payload nowhere
 * to put them.
 *
 * Widening `resourceKind` adds a second literal and nothing else. A Pipeline
 * document carries strictly more operator-authored text than a Phase one — port
 * labels, binding keys, a whole referenced sequence — so the way the envelope
 * holds is that it still has no field any of that could go in. Feature 096's
 * `'modelCatalog'` literal holds for the same reason: a model id and a backend
 * name are still just declared identifiers, and the envelope has nowhere to
 * put either beyond `resourceIds`.
 *
 * `import-commit` is the third and last operation: what a confirmed package
 * write did to one catalog layer. It reuses this envelope rather than getting
 * one of its own (research R10), so the fields a package import can record stay
 * the fields a Phase export could record, which is the property FR-060 rests on.
 */
export interface ProcessExchangePayload {
  readonly operation: 'export' | 'import-preflight' | 'import-commit';
  /** Feature 086 adds `'workflow'`; feature 096 adds `'modelCatalog'`. */
  readonly resourceKind: 'phase' | 'pipeline' | 'workflow' | 'modelCatalog';
  /**
   * Empty for a document-level refusal: a refused document named no resource,
   * which is itself the fact worth recording (FR-027).
   */
  readonly resourceIds: readonly string[];
  // Feature 099 (T490b, FR-043) — `scope: PhaseDefinitionScope | null` stood here,
  // recording which layer an exported definition resolved from. There is one layer,
  // so the field's only remaining value would have been `null` on every event, and a
  // field that is always null is a layer tier that has been hidden rather than
  // removed. Deleted, not narrowed.
  //
  // No `AUDIT_SCHEMA_VERSION` bump follows (FR-060): nothing reads this field back
  // — `audit-log-parser.ts` never projected it — so no reader of a historical log
  // loses information it was using, and pre-release there is no installed base of
  // logs to stay shape-compatible with. This feature still emits zero audit events;
  // it only narrows what an existing one carries.
  /**
   * For an export, the result outcome. For a refusal, the refusal code — one of a
   * closed set of seven literals, never document-derived text (FR-048). For a
   * commit, `'imported'` or the rejection reason the save gate returned, which is
   * likewise a literal this build chose.
   */
  readonly outcomes: readonly string[];
  readonly counts: Readonly<Record<string, number>>;
}

/**
 * Feature 100 (T513, FR-053, FR-054) — the closed payload shared by all three
 * `CATALOG_LIFECYCLE_EVENT_TYPES`.
 *
 * Three fields, and the closure is the requirement rather than an economy. FR-054
 * forbids a definition body, operator-authored description text, and a workspace
 * root path, and the way to keep them out is to give the payload nowhere to put
 * them — 084's envelope discipline, applied to a different write. There is no
 * `body`, no `draftBody`, no `note`, no `name`, no `workspaceRoot`, and no `path`.
 *
 * FR-053's fourth item — "the time it occurred" — is the audit entry's own
 * `timestamp` and is deliberately NOT a payload field. Every entry carries one,
 * so a `publishedAt` here would be a second clock reading of the same instant,
 * and two timestamps that can disagree is worse than one that cannot.
 *
 * `versionId` names a different version per event, because each operation is
 * about a different one, and the event type is what says which:
 *
 *   definition-published    → the version that BECAME active.
 *   definition-deactivated  → the version that WAS active and is now held as the
 *                             definition's draft (FR-024a). Deactivation writes no
 *                             new record, so this is the version that stopped
 *                             being live, which is the fact worth recording.
 *   definition-restored     → the version restored FROM — the operator's
 *                             selection, and the only thing that distinguishes one
 *                             restore from another. The draft it produced is
 *                             bookkeeping the store already holds.
 *
 * One envelope with a per-event reading, rather than three payload types or three
 * differently-named fields: the union of a `fromVersionId`, an `activeVersionId`,
 * and a `deactivatedVersionId` would be three optional fields of which exactly one
 * is ever set, which is a discriminated union spelled badly.
 */
export interface CatalogLifecyclePayload {
  readonly resourceKind: CatalogKind;
  /** The definition's id — sanitized and length-bounded by the emitter. */
  readonly resourceId: string;
  /** A store-assigned `v<N>`; see the per-event reading above. */
  readonly versionId: string;
}

export type AuditEventType = (typeof ALL_AUDIT_EVENT_TYPES)[number];

/**
 * FR-R3-077 (T1040) — both generations, never a bare "declined".
 *
 * An operator reading this needs to know which generation wrote the record and
 * which one is live; the difference between them is the whole finding.
 */
export interface RunSnapshotDeclinedPayload {
  readonly runId: string;
  readonly writtenAtFence: number;
  readonly liveFence: number;
}

/**
 * FR-R3-079 (T1058) — which output port was refused, and what the checked walk
 * refused it for. The path itself is deliberately absent: workspace paths are
 * not serialized into the structured audit log.
 */
export interface OutputTargetRefusedAtDispatchPayload {
  readonly runId: string;
  readonly portId: string;
  readonly reason: string;
}

export interface OptionalPhaseFailureContinuedPayload {
  readonly runId: string;
  readonly pipelineId?: string;
  readonly phaseId: string;
  readonly runner: BackendRunnerKind;
  readonly iteration: number;
  readonly terminationReason: TerminationReason;
}

// Feature 072 — payload interfaces for task-level execution lifecycle events.

// Emitted by `QueueManager.markInFlight()` when a pending task transitions
// to `in-flight`. `isResume` is `true` when the entry is via restart or
// resume (derived from `FeatureRequest.status` at call time).
export interface TaskExecutionStartedPayload {
  readonly taskId: string;
  readonly runId: string;
  readonly queueId: string;
  readonly pipelineId: string;
  readonly isResume: boolean;
  readonly scheduledStartAt?: number;
}

// Emitted by `RunDriver.drive()` when a task reaches a terminal state.
// `terminalStatus` mirrors `HistoryEntry.terminalStatus`. `durationMs` is
// wall-clock time: `Date.now() - WorkflowRun.startedAt`, consistent with
// `buildHistoryEntry()`. `lastErrorSummary` is already sanitized by
// `SanitizedFailureMetadata`. Feature 242: `failureCause` is copied from the Run, for `failed` only.
export interface TaskExecutionEndedPayload {
  readonly taskId: string;
  readonly runId: string;
  readonly terminalStatus: 'completed' | 'failed' | 'canceled';
  readonly durationMs: number;
  readonly phasesTotal: number;
  readonly phasesCompleted: number;
  readonly phasesSkipped: number;
  readonly lastErrorSummary?: string;
  readonly failureCause?: FailureCause;
}

// Emitted by `WorkflowController.pauseActivePhase()` when a task stops
// making forward progress. Separate from `phase-pause-requested` (which
// describes what is being paused) and `queue-paused` (queue-level impact).
export interface TaskExecutionPausedPayload {
  readonly taskId: string;
  readonly runId: string;
  readonly pauseCause:
    | 'operator-paused'
    | 'breakpoint-paused'
    | 'queue-paused-mid-run'
    | 'rate-limit'
    | 'retry-cap-exhausted';
}

// Emitted at the jump cancellation boundary when Feature 071's "Jump to
// next step" cancels a running or paused phase. REPLACES what would
// otherwise be a `phase-end { outcome: 'failed' }` emission for the
// jumped phase — `phase-jumped` and `phase-end` are mutually exclusive
// for a given phase execution. Must NOT trigger `RetryCoordinator`
// delayed-retry logic or contribute to `DELAYED_RETRY_CAP` exhaustion.
export interface PhaseJumpedPayload {
  readonly phaseId: string;
  readonly runId: string;
  readonly pipelineId: string;
  readonly durationMs: number;
  readonly iterationN: number;
  readonly reason: 'operator-jump';
}

// Feature 058 — payload for the `multi-root.warning-shown` audit event.
// Bounded to two primitives: `folderCount` (the workspace folder count,
// always >= 2 when emitted) and `canonicalFolderName` (the canonical
// folder's `.name`). NEVER includes `folder.uri.fsPath` or any other
// path-bearing field — see workspace root path serialization hard rule.
export interface MultiRootWarningShownPayload {
  readonly folderCount: number;
  readonly canonicalFolderName: string;
}

// Feature 059 — payload for the `trust.capability-denied` audit event.
// Bounded to four primitives sourced from closed enums and a basename:
//   - `capability` (TrustCapability literal — closed enum).
//   - `resolvedScope` (ResolvedScope literal — closed enum).
//   - `workspaceBasename` (the canonical folder's `path.basename(...)`;
//     MUST NOT contain `/` or `\\`; never the full `.uri.fsPath`).
//   - `reason` (TrustDeniedReason literal from `TRUST_DENIED_REASONS`).
// NEVER includes workspace root paths, operator-authored phase prompts,
// or any other free-form text. See contracts/trust-capability-denied-
// audit-contract.md (I-1..I-6) and the workspace-root-serialization
// hard rule.
export interface TrustCapabilityDeniedPayload {
  // Feature 099 (T492, FR-046) — the two layer-override capabilities are gone;
  // these two gate document content and stay.
  readonly capability: 'phases' | 'retryConditions';
  readonly resolvedScope: 'user' | 'workspace' | 'workspace-trust';
  readonly workspaceBasename: string;
  readonly reason: string;
  readonly rowIndex?: number;
}

// Feature 063 — payload for the `queue-cleared-all` audit event. Bounded
// to structural counts + a boolean + closed-enum runner-state literal.
// NEVER includes operator descriptions, task ids, queue names, or any
// free-form text — operator input MUST NOT flow through this event so
// `SECRET_PATTERNS` invariants are preserved.
//
//   - `removedPending` — count of pending tasks dropped (≥0).
//   - `removedInFlight` — 0 or 1 (single-queue single-runner mode).
//   - `pauseStateCleared` — `true` if a paused-queue flag was cleared
//     by the operation, `false` otherwise.
//   - `runnerState` — the runner's terminal acknowledgement state in
//     the bounded 2s window (FR-007):
//       * `'acked'`       — runner acknowledged cancel within window.
//       * `'timed-out'`   — 2s window elapsed without ack; state was
//         still flipped atomically and operator was toast-warned.
//       * `'no-active-run'` — no `WorkflowRun` existed; the cancel
//         signal was a no-op.
//   - `watchdogBackoffCleared` — `true` if a non-default watchdog
//     backoff window was reset by the operation.
//
// Emitted only when the Clean All operation actually mutated state.
// Per the idempotency rule (contracts/cmd-clear-all.md §Idempotency),
// no event is emitted when the queue was already empty AND there was
// no active run AND no watchdog backoff and no pause state.
export interface QueueClearedAllPayload {
  readonly removedPending: number;
  readonly removedInFlight: number;
  readonly pauseStateCleared: boolean;
  readonly runnerState: 'acked' | 'timed-out' | 'no-active-run';
  readonly watchdogBackoffCleared: boolean;
  // FR-R3-150 (T1619c) — `true` when the reset disarmed at least one queue's
  // scheduled start. Additive and boolean: it names no queue, because this
  // event is the workspace-wide one and the per-queue record is
  // `scheduled-start-canceled`, which the coordinator's own `cancel()` emits
  // per id. FR-009 requires the recorded history to state what this action
  // affected, and before this field a disarmed timer left no trace here at all.
  readonly scheduleCleared: boolean;
}

// FR-R3-150 (T1620) — payload for the queue-scoped `queue-cleared` audit
// event. Bounded to the addressed `queueId` plus structural counts and
// closed-enum literals, mirroring `QueueClearedAllPayload` above. NEVER
// includes operator descriptions, task ids, or queue names — only the id,
// which is the same shape `queue-created`/`queue-deleted` already carry.
export interface QueueClearedPayload {
  readonly queueId: string;
  readonly removedPending: number;
  readonly removedCompleted: number;
  readonly removedFailed: number;
  readonly removedCanceled: number;
  readonly removedInFlight: number;
  readonly pauseCleared: boolean;
  readonly scheduleCleared: boolean;
  readonly runnerState: 'acked' | 'timed-out' | 'no-active-run';
}

// Feature FR-R3-006 (T348) — payload for `workspace-state-reset`. Five fields,
// every one of them either a counter this build produced or a literal from a
// closed union declared in `reset-transaction.ts`. Nothing operator-authored
// can reach it, which is how the "no paths, no task descriptions" constraint is
// kept: the envelope has nowhere to put either.
//
// `phaseReached` is the interesting field on a failure. The six phases exist in
// one order for a reason, so naming the one the transaction stopped at says
// what did and did not happen — a stop at `quiesce` cleared nothing and left
// the wiring up, a stop at `clear` means producers were already torn down and
// the marker is `in-progress`. A boolean success flag could not distinguish
// those, and they need different operator responses.
//
// `generation` is null only when the transaction never reached the mark, so a
// refusal reads as "no reset happened" rather than as generation 0.
export interface WorkspaceStateResetPayload {
  readonly outcome: 'completed' | 'refused' | 'failed';
  readonly phaseReached: ResetPhase;
  readonly generation: number | null;
  /** Null on success; one of the closed refusal reasons otherwise. */
  readonly refusalReason: ResetRefusalReason | null;
  /**
   * How many Runs the quiesce phase cancelled. A count, never an id — which
   * Run it was is a task-scoped fact and this is a workspace-scoped event.
   */
  readonly canceledRunCount: number;
}

export interface RetryEvaluatedPayload {
  readonly pipelineId?: string;
  readonly phaseId: string;
  readonly expression: string;
  readonly metrics: Readonly<Record<string, number>>;
  readonly decision: boolean;
  readonly missingKeys?: ReadonlyArray<string>;
  readonly evaluationError?: true;
  readonly errorMessage?: string;
}

// Feature 028 — phase breakpoint audit payloads. The runtime emissions
// live at src/controller/workflow-controller.ts (set/clear) and
// src/controller/phase-runner.ts (fired). All fields are structural —
// enum literals, catalog ids, numbers. No free-form text flows through
// these events, so they pass `SECRET_PATTERNS` redaction unchanged.
export interface PhaseBreakpointSetPayload {
  readonly runId: string;
  readonly phaseId: string;
  readonly actor: 'operator' | 'system';
}

export type PhaseBreakpointClearedCause =
  | 'operator'
  | 'consumed-by-fire'
  | 'override-applied'
  | 'run-ended';

export interface PhaseBreakpointClearedPayload {
  readonly runId: string;
  readonly phaseId: string;
  readonly cause: PhaseBreakpointClearedCause;
}

export interface PhaseBreakpointFiredPayload {
  readonly runId: string;
  readonly phaseId: string;
  readonly pipelineId?: string;
  readonly iterationN: number;
}

// Feature 028 — additive `source` discriminator on `queue-paused` /
// `queue-resumed`. Existing readers ignore unknown fields; the additive
// field has no schema-version impact.
export type QueuePauseSource = 'operator' | 'cascade';

// Feature 030 — payload contract for the unified `task-reordered` audit
// event. Single-queue mode collapses the prior multi-queue reorder
// surface into a single position-only mutation against the canonical
// `'default'` queue. The runtime emission lives at the sidebar message
// router; the `source` discriminates which UI affordance fired the
// command (drag-and-drop drop event vs. up/down arrow). Sanitized
// through `SanitizedLogger.sanitize` like every other audit payload.
export type TaskReorderedSource = 'drag' | 'arrow';
export type TaskReorderedRejectCause =
  | 'secondary-host'
  | 'task-not-pending'
  | 'invalid-position'
  | 'no-op';
export interface TaskReorderedPayload {
  readonly queueId: 'default';
  readonly taskId: string;
  readonly fromPosition: number;
  readonly toPosition: number;
  readonly source: TaskReorderedSource;
  readonly outcome: 'success' | 'rejected';
  readonly cause?: TaskReorderedRejectCause;
}

// Feature 194 code review (FR-004, 2026-09-04) — `PhaseEndCauseExtension
// { readonly cause?: string }` stood here with zero readers repo-wide, and
// feature 194 is what made it contradictory: `PhaseEndPayloadV3` — re-exported
// from THIS module at the top of the file — now declares the same field on the
// same event as a closed set of code-resident literals, and the whole delta rests
// on that vocabulary being closed to it. A consumer reaching for the type named
// after the field got `string` and could write a fatal-signature branch the
// projection guarantees is dead. Nothing referenced it and no gate compared the
// two, so it is deleted rather than narrowed: one declaration, in the module
// that owns the projection.
//
// Feature 212 (FR-004, 2026-09-13) — that set gains a second member,
// `pre_spawn_refusal`, and the re-export is what keeps this module in step: the
// vocabulary is widened once, where the projection matches it by identity against
// an exported constant. Closed is the property that matters here, not the count;
// a passthrough would break the argument above whatever its arity.

// Feature 073 — payload for `metrics-view-opened` (FR-022 adoption tracking): one session id, no
// workspace root path, no operator-authored content (contracts/metrics-view-opened-event.md).
// Not `sessionId` since 284: the FR-R5-F14 sanitizer redacts that key, so the writer refused it.
export interface MetricsViewOpenedPayload {
  readonly viewCorrelationId: string;
}

export type AuditOutcome = 'success' | 'failure' | 'info';

export const KNOWN_AUDIT_EVENT_TYPE_SET: ReadonlySet<string> = new Set<string>(ALL_AUDIT_EVENT_TYPES);

export function isKnownAuditEventType(value: string): value is AuditEventType {
  return KNOWN_AUDIT_EVENT_TYPE_SET.has(value);
}

// Feature 064 — closed-union audit scope for the snapshot projection. Each
// `AuditTailEntry` carries a scope literal so the webview can split the
// audit tail into the Activity Feed (task-scoped + reachable runId) and
// the System tab (system-scoped, always visible). See
// specs/064-system-tab-audit-split/contracts/audit-event-classification.md.
export type AuditScope = 'task' | 'system';

// Feature 064 — frozen set of event-type literals that are classified as
// `'system'` scope. Mirrors the authoritative classification table at
// specs/064-system-tab-audit-split/contracts/audit-event-classification.md.
// Event types not present here resolve to `'task'` scope (FR-011), which
// preserves the warn-and-preserve parser discipline for unknown event
// types (CLAUDE.md hard rule).
export const SYSTEM_SCOPED_EVENT_TYPES: ReadonlySet<AuditEventType> = Object.freeze(
  new Set<AuditEventType>([
    // Queue mutation
    'queue-cleared-all',
    'queue-cleared',
    'queue-created',
    'queue-renamed',
    'queue-deleted',
    'queue-resumed',
    'queue-settings-saved',
    'task-enqueued',
    'task-modified',
    'task-removed',
    'task-reordered',
    'task-moved',
    'task-canceled',
    'task-restarted-from-canceled',
    'schedule-set',
    'schedule-cleared',
    'schedule-fired',
    // Pause / queue-level lifecycle (LIFECYCLE_EVENT_TYPES subset)
    'pause',
    'resume',
    // Delayed-retry / runner-level scheduling (DELAYED_RETRY_EVENT_TYPES)
    'retry-scheduled',
    'retry-manual',
    'retry-recovered',
    'queue-paused',
    // Audit pipeline housekeeping
    'audit-rotated',
    'audit-retention-applied',
    'audit-hydration-warning',
    'audit-schema-warning',
    'session-retention-applied',
    // FR-R4-F03 — run-independent: the writer's own record about the history, with no run.
    'audit-integrity-condition',
    // FR-R4-F04 — run-independent: an operator act on this workspace's attribution, with no run.
    'operator-pseudonym-reset',
    // FR-R6-F05 — a lifecycle mutation has no run; it belongs on the System tab.
    'artifact-lifecycle-mutation',
    // FR-R7-03 / FR-R9-04 — workspace SQLite store backup/restore/purge has no run; System tab only.
    'store-backup',
    'store-restore',
    'workspace-store-purged',
    // Principal Review F5/F6 — installation/workspace security & credential changes have no run; System tab only.
    'scanner-consent-changed',
    'telemetry-credential-changed',
    // State migration / repair
    'state-migrated',
    'workflow-run-repaired',
    'state-migrated-v6-to-v7',
    'state-migrated-v9-to-v10',
    'state-migrated-v12-to-v13',
    'queue-pause-divergence-resolved',
    // Feature FR-R3-006 — the reset transaction. System-scoped without
    // qualification: it is the one event whose subject is the whole workspace
    // state rather than any Run, and it carries no runId to resolve against a
    // Run that, by the time the entry lands, no longer exists.
    'workspace-state-reset',
    // Feature 093 — the v10 → v11 reshape and its repairs. System-scoped even
    // though `run-reassigned-to-default-queue` names a Run: it is emitted before
    // any Run is driven, so the runId it carries has no reachable Run behind it
    // yet and an Activity Feed entry would hang off nothing.
    'state-migrated-v10-to-v11',
    'run-reassigned-to-default-queue',
    'run-record-repaired',
    // FR-R3-010 — the v11 → v12 history partition and its repairs. System-scoped
    // on the same reasoning: emitted before any Run is driven, and the entries it
    // reshapes belong to Runs that have already ended, so there is no live Run for
    // an Activity Feed entry to hang off.
    'state-migrated-v11-to-v12',
    'history-entries-unattributed',
    'history-record-repaired',
    // A Run ended at load because its Task row was gone. System-scoped on the
    // same reasoning as `run-reassigned-to-default-queue` above, and with one
    // more besides: the Task this Run named has been deleted, so the Activity
    // Feed has no row to file the entry against even after Runs start.
    'run-canceled-task-row-removed',
    // Feature 065 — scheduled-start lifecycle / idle-pending transitions
    'scheduled-start-armed',
    'scheduled-start-fired',
    'scheduled-start-canceled',
    'scheduled-start-superseded',
    'scheduled-start-horizon-rejected',
    'scheduled-start-past-timestamp-coerced-to-now',
    'idle-pending-entered',
    'idle-pending-exited',
    'automation-enqueue-no-start-mode',
    // Feature 092 — a concurrency overlap is a property of the workspace, not
    // of any one Run, so it belongs in the System tab rather than an Activity
    // Feed entry that would have to pick a run to hang off.
    'runs-overlapped',
    // BUG-006 — system-armed scheduled restore after retry-cap-exhausted
    // rate-limit pause (FR-026); fallback when reset is unparseable or
    // outside the 7-day horizon (FR-027).
    'system-pause-scheduled-restore',
    'system-pause-restore-unavailable',
    // Workspace / trust gates
    'multi-root.warning-shown',
    'trust.capability-denied',
    // Feature 073 — Metrics Dashboard adoption tracking; not tied to a
    // specific workflow run.
    'backend-ping',
    'metrics-view-opened',
    // Feature 084 — Phase exchange is a catalog operation, not part of any
    // workflow run, so it belongs in the System scope alongside the other
    // run-independent events above.
    'process-exchange-export',
    'process-exchange-import-refused',
    // Feature 085 — a package import commit is the same kind of thing: a
    // catalog write the operator asked for, belonging to no run.
    'process-exchange-import-committed',
    // Feature 100 (T513) — the three lifecycle transitions are catalog writes on
    // the same footing: the operator asked for them, they belong to no run, and
    // they carry no `runId` an Activity Feed entry could hang off. A run holding a
    // frozen plan is unaffected by them by construction (FR-010, FR-026), so there
    // is not even an indirect run for the task scope to claim.
    'definition-published',
    'definition-deactivated',
    'definition-restored'
  ])
);

// Feature 064 — pure classifier mapping an event-type literal to the
// snapshot scope. Unknown event types default to `'task'` scope (FR-011).
// O(1), side-effect free.
export function classifyAuditEvent(eventType: string): AuditScope {
  return SYSTEM_SCOPED_EVENT_TYPES.has(eventType as AuditEventType) ? 'system' : 'task';
}
