# Workflow Control Flow and Backend Recovery Runbook (`FR-R5-F35` / `SPEC-13`)

This runbook documents operating limits, backend availability checks versus counted execution trials, monitoring window renewal versus manual resume, strict monetary enforcement pauses, uncertain-effect recovery, and retained evidence for Schegent's workflow control-flow mechanisms:

1. **Standalone Phase Repetition & Exclusive Routing** (`SPEC-01`, `SPEC-02`)
2. **Candidate Recovery Blocks (`candidate-block`)** (`SPEC-03`–`SPEC-10`)
3. **Scoped Child-Workflow `Repeat` Loops** (`SPEC-11`)
4. **Sequential Child-Workflow `ForEach` Loops** (`SPEC-12`)

For importable Process YAML examples of each mechanism, see [`examples/workflow-control/README.md`](../../examples/workflow-control/README.md). For the IPC and headless command schemas, see [`docs/reference/api-and-cli.md`](../reference/api-and-cli.md).

---

## 1. Authoritative Bounds and Defaults (`D1`)

All workflow control-flow constructs enforce closed `version: 1` bounds validated at catalog save, import preflight, and launch freeze:

| Parameter / Resource | Bound / Default | Refusal / Runtime Behavior |
|---|---|---|
| Candidates per `candidate-block` | `1..8` | Rejected at validation (`invalid-candidate-count`) |
| `maxAttempts` per candidate | `1..20` (default `3`) | Candidate retires permanently for the block occurrence after `maxAttempts` |
| `maxDispatches` per `candidate-block` | `1..40` (default `min(40, sum(candidate.maxAttempts))`) | Block stops or pauses when dispatch cap is reached |
| Root Workflow Phase dispatches | `1..100` (default `100`, tighten-only via live host setting) | Counts all leaf Phase attempts across root, candidates, `Repeat`, and `ForEach` |
| Dynamic control nesting depth | `<= 2` | Refused at freeze (`control-nesting-depth-exceeded`); static closure limits (`depth <= 8`, `definitions <= 64`, `expandedNodes <= 256`) remain independent |
| `Repeat.maxIterations` | `1..25` (default `3`), `carry` `0..32` | Exhaustion follows `onExhausted: 'pause' \| 'fail'` (`repeat-exhausted`) |
| `ForEach.maxItems` | `1..100` (default `50`) | Collection `<= 262,144` bytes; item `<= 8,192` bytes and `<= 32` primitive fields |
| `ForEach` ordered `resultIndex` | `<= 262,144` bytes | Overflow pauses with `aggregate-result-too-large` without truncating slots |
| `structured-result` payload | `<= 262,144` bytes, `1..32` fields | Strings `<= 1,024` bytes, selector depth `1..5` segments, max `32` array elements |
| `diagnostic-result` record | `<= 65,536` bytes | Strings `<= 1,024` bytes, closed `DiagnosticEventKind` / `DiagnosticSeverity` enums |
| `RecoveryEnvelope` handover | `<= 16,384` bytes, `<= 100` paths | Excess paths set `truncated: true` and `coverage: 'partial'` while preserving workspace files |
| `monitoringWindowMs` | `60,000..172,800,000` ms (`1m..48h`, default `24h`) | Expiry transitions to `monitoring-expired` (pauses and notifies once) |
| Availability check execution | `10,000` ms timeout, max `3` concurrent checks | Readiness freshness `30,000` ms; minimum check interval `60,000` ms; `0..5,000` ms deterministic jitter |
| Live control roots / frames | Max `20` roots, `1,024` frames/root, `2,097,152` bytes/root (`16,384`-byte settlement reserve), `256` observations, `160` waiters | Terminal roots evict oldest-first; active overflow pauses for operator action |

---

## 2. Unsupported-Adapter Behavior and Check-Versus-Trial Accounting (`D7`, `D8`)

Backend adapters normalize their availability signals into a common observation contract (`ready`, `cooldown-known`, `cooldown-unknown`, `unreachable`, `top-up-required`, `check-unsupported`):

- **Qualified Non-Executing Status Checks (`check-now`)**:
  - Execute read-only status probes when the candidate carries a qualified quota or observation name supported by the backend adapter (extension candidate blocks default to `<backend>/default` when no explicit quota name is declared); adapters whose status check is unsupported or unqualified refuse with `candidate-ineligible` without modifying the ledger.
  - Consume **zero** Phase attempts (`dispatchedAttempts` is unchanged).
  - Sponsored check costs (`costMicrousd`) are recorded against the sponsoring root's usage rollup without consuming Phase attempt budgets.
  - Never shorten an active retry backoff or the 60-minute hard-credit fallback floor.
- **Counted Execution Trials (`try-now`)**:
  - When a candidate allows unverified trials (`allowUnverifiedTrial: true`), `try-now` dispatches a real counted trial (`TryNowDispatchService`) through full atomic admission (`ControlAttemptAdmissionService`) after a read-only capacity pre-check, consuming **one** Phase attempt (`dispatchedAttempts + 1`), acquiring required `<backend>/default` quota permits, and honoring unexpired `notBefore` deadlines and `strict-usd` spend bounds.
  - Ineligible candidates, active `notBefore` deadlines, exhausted capacity, or unsatisfied `strict-usd` bounds refuse (`candidate-ineligible`, `not-before`, `spend-unverifiable`, `spend-limit-reached`) without mutating counters or slot state.
  - Use **Resume** to resume a paused or monitoring-expired block through normal policy-governed admission.
- **Top-Up Required (`top-up-required`)**:
  - Treated as requiring manual operator recovery (`intervention-required`) unless another eligible candidate in the block can proceed; never coerced into an automatic timer reset.

---

## 3. Monitoring Window Renewal Versus Manual Resume (`D8`)

Automatic wake-up for waiting candidate blocks is wired in extension activation (`ControlWakeupPlanner` + `WaitingBlockWakeupCoordinator` in `src/activation/workflow-quota-wakeup-wiring.ts`) so frames in `waiting-availability` or `waiting-permit` re-evaluate automatically when readiness polls succeed or a shared `<backend>/default` permit is released; operators can also press **Resume** or **Renew Monitoring** explicitly.

Schegent separates **monitoring window renewal** from **execution resumption** and **uncertain-permit release** so operators retain explicit control over stalled, rate-limited, or uncertain runs:

| Control Action | Legal Frame States | Operational Effect |
|---|---|---|
| `renew-monitoring` | `selecting`, `retry-delayed`, `waiting-availability`, `intervention-required`, `monitoring-expired`, `paused` | Extends the automatic status-check window (`monitoringExpiresAt`) from the current wall clock and increments `monitoringRenewals`. Does **not** replenish retired candidate attempt counters or bypass `notBefore` deadlines. |
| `resume` | `paused`, `intervention-required`, `monitoring-expired` (when monitoring is active or a candidate is ready) | Clears manual pause or acknowledged intervention state and re-evaluates the current control frame. If the monitoring window is expired and no candidate is ready, `resume` is refused with `monitoring-expired` until the operator renews the window or selects a ready candidate. |
| `select-candidate` | `selecting`, `retry-delayed`, `waiting-availability`, `intervention-required`, `monitoring-expired`, `paused` | Appends a revision-fenced `ControlPolicyOverrideRecord` selecting an eligible non-retired candidate (`remainingAttempts > 0`). Never resets prior attempt counts or cumulative spend. |
| `set-policy` | `selecting`, `retry-delayed`, `waiting-availability`, `intervention-required`, `monitoring-expired`, `paused` | Switches between `first-ready`, `wait-for-selected`, and `stop-on-unavailability` via an append-only policy override. |
| `set-allowed-candidates` | `selecting`, `retry-delayed`, `waiting-availability`, `intervention-required`, `monitoring-expired`, `paused` | Restricts automatic selection to a non-empty subset of authored `candidateId`s (`1..8`). |
| `release-uncertain-permit` | `intervention-required`, `paused`, `waiting-permit`, `cancelled` (when `held-uncertain` permits exist) | Explicitly releases a `held-uncertain` shared quota permit after the operator confirms (`Hard Rule 30` destructive confirmation) that the underlying backend process has stopped, allowing waiting contenders to resume. |

---

## 4. Strict Monetary Bounds and Unknown-Price Pauses (`D6`)

When a Candidate Block or root Workflow configures `budget.mode: 'strict-usd'` (`limitMicrousd`):

1. **Authoritative Upper-Bound Cost Estimation & Launch-Time Refusal**: `AttemptCostEstimator` (`src/services/workflow-execution/attempt-cost-estimator.ts`) derives finite per-attempt USD upper bounds from `schegent.spend.strictAttemptUpperBoundUsd` and/or Phase `spendBoundUsd` strictly for USD-denominated backends (no invented provider price tables). Launching a `strict-usd` Workflow without a valid USD upper-bound estimate—or with any reachable non-USD backend—is refused closed at launch with `unsupported-capability` (`strict-cost-unsupported`) before storing any root, queue entry, or run record.
2. **Candidate-Block and Plain-Phase Coverage**: The strict USD cap checks **both** candidate-block attempts and plain Phases (`M118` / `S02`) using the same raise-only `AttemptCostEstimator` before admission and at launch validation.
3. **Pre-Dispatch Reservation**: Before admitting any candidate attempt, the admission service requires a verified or bounded upper-bound cost estimate (`upperBoundMicrousd`) and checks `settledMicrousd + reservedMicrousd + upperBoundMicrousd <= limitMicrousd`.
4. **Unverifiable Spend Pause (`spend-unverifiable`)**: If the selected backend/model lacks pricing telemetry or cannot bound the attempt's cost before dispatch, automatic admission pauses with `spend-unverifiable`. Switching to another candidate or backend cannot downgrade a `strict-usd` root into `count-only` mode.
5. **Post-Attempt Spend Limit (`spend-limit-reached` / `spend-bound-exceeded`)**: If settled usage reaches or exceeds `limitMicrousd` (or an attempt settles without verified USD telemetry under `strict-usd`), subsequent candidate dispatches pause before the next admission boundary.
6. **Explicit `count-only` Mode**: Enforces attempt/dispatch caps (`maxAttempts`, `maxDispatches`, root `100`-dispatch cap) and discloses in the UI (`CandidateBlockInspector`) that monetary enforcement is not active while still recording observed token/cost telemetry.

---

## 5. Uncertain Effects, Workspace Handover, and Crash Recovery (`D4`, `D5`, `D9`)

- **Attributable Workspace Handover (`RecoveryEnvelope`)**:
  - Before a fallback candidate starts, Schegent captures a bounded `RecoveryEnvelope` comparing the workspace against the pre-attempt checkpoint.
  - Preexisting dirty and untracked files are preserved byte-for-byte. Schegent **never** runs `git reset --hard`, `git checkout --`, `git clean`, or automatic stash/rollback during candidate handover.
  - Each candidate starts in a fresh backend session with its own Phase instruction contract.
- **Ambiguous Spawn or Uncertain External Effects (`uncertain-effect`)**:
  - If the host crashes after recording `spawn-intent` (`stage: 'spawn-intent'`) or after a process produces unattributed/non-idempotent side effects without a clean terminal marker, recovery transitions the frame to `intervention-required` (`pauseCause: 'uncertain-effect'`).
  - Held quota permits enter `held-uncertain` and are **never** released by fake-clock or wall-clock expiry alone; they release only after confirmed process teardown or explicit operator resolution.
- **`Repeat` and `ForEach` Recovery**:
  - **`Repeat`**: Evaluates `until` only on the current completed pass's validated `decisionResults`. Failed passes never reuse prior-pass `decisionResults`. Recovery resumes at the exact persisted pass boundary (`before-child-return`, `after-child-return-before-eval`, `after-eval-before-advance`, `after-advance-commit`) without replaying completed passes.
  - **`ForEach`**: Freezes the input collection bytes, SHA-256 digest, and item keys at invocation entry. Subsequent edits to the source file on disk do not alter remaining items. Under `onItemError: 'continue'`, terminal child failures are recorded in their slot (`state: 'failed'`) and never replayed on restart; authoritative host/uncertainty conditions (`uncertain-effect`, `trust-denied`, `manual-pause`, `spend-limit-reached`) still pause or halt immediately.

---

## 6. Retained Protected Evidence and Privacy Boundaries

- **Evidence File Modes**: All frozen collections, ordered `ForEach` result indexes, `RecoveryEnvelope` artifacts, and structured result files are written inside contained workspace roots using narrow permissions (`0600` for files, `0700` for directories).
- **Metadata-Only Audit by Default**: Ordinary audit events record occurrence IDs, workflow/node/candidate IDs, generation numbers, counters, and closed reason codes. Prompts, raw CLI transcripts, workspace file bodies, and raw error strings are excluded from ordinary audit payloads, and all operator-visible error summaries pass through `redactForAudit` with strict byte caps (`<= 512` UTF-8 bytes).

## 7. Unreadable workflow records

A stored control ledger with malformed JSON, excessive nesting, or a literal `null` blocks workflow admission and restart recovery with `control-ledger-corrupt`. Reopening the window leaves the SQLite row and its revision intact. Preserve a copy of the store before repair. Use a verified backup that predates the damage and follow the documented idle-workspace or offline procedure. [SQLite rollback runbook](sqlite-rollback-runbook.md)

For an unreadable connected workflow, recovery keeps its root, permits, and waiters. Sibling writes preserve up to 256 opaque payloads within 16 MiB and keep the exact IDs of additional or oversized records as compact tombstones. The tombstones have a separate limit of 512 IDs and 64 KiB. If even the identities cannot fit, the entire write fails with `CONNECTED_RUN_QUARANTINE_FULL` and the preceding durable state remains available. A tombstone preserves ownership evidence. Recover the original payload from a pre-quarantine backup if it is needed.

For the separate terminal-transition settlement journal (`KEYS.terminalTransitionIntent` in `operational_kv_documents`), `decodeTerminalTransitionJournal` partitions entries into readable v1 intents and preserved opaque sibling entries (`unsupported-schema-version` or `invalid-entry`). Independent healthy sibling saves, clears, migrations, and replays preserve opaque sibling entries verbatim (up to 256 payloads / 16 MiB, then up to 512 compact `null` identity tombstones / 64 KiB, failing closed with `terminal-journal-corrupt` if even tombstones overflow) and refuse overwriting or clearing a preserved entry's own Run ID. If the entire journal envelope is unreadable (corrupt SQLite JSON, non-object value, or an unsupported top-level single-intent `schemaVersion`), both primary and read-only SQLite views report `unreadable-envelope`, startup replay refuses with a warning, and journal writes fail closed with `terminal-journal-corrupt` leaving the original SQLite row and revision intact across restarts.

**Identifying and recovering an unreadable settlement intent:**
1. Check the runtime log (`syslog`) at startup or replay for `terminal-transition: preserved <N> unreadable or unsupported settlement journal` (which lists the affected Run IDs and refusal reasons while healthy siblings continue) or `terminal-transition: stored settlement journal envelope is unreadable` (whole-envelope refusal).
2. Before attempting repair or workspace reset, take or preserve a copy of the operational SQLite store (`<globalStorageUri>/sqlite/<scopeId>/schegent-state.db` and its `-wal`/`-shm` sidecars) so the raw `schegent.terminalTransitionIntent` row is not lost.
3. If the reason is `unsupported-schema-version` or `unsupported-envelope-version`, reopen the workspace with the Schegent version that wrote the journal so automatic replay can settle it cleanly. If the envelope is corrupt, restore a verified backup predating the damage via [SQLite rollback runbook](sqlite-rollback-runbook.md).

