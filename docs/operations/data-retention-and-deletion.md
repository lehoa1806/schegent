# Data retention and deletion

Schegent uses independent retention rules for independent artifact classes. Deleting or pruning one class does not imply that the others are removed.

<!-- Source: src/audit/audit-log-writer.ts -->
<!-- Source: src/services/session-retention/session-artifact-retention-service.ts -->
<!-- Source: src/services/run-checkpoint-retention.ts -->

## Retention matrix

| Artifact | Default bound | Protected data |
|---|---|---|
| Active structured audit log | rotates at 5 MiB or 30 days | current `audit.log` |
| Rotated audit archives | 10 archives and 90 days, with a 7-day minimum age policy | none beyond the configured archive rules |
| Raw transcripts and verbose diagnostic trees | 30 days and 512 MiB across complete inactive Runs | artifacts for active/protected Run IDs |
| Recovery checkpoints | 14 days and 256 MiB | ten most recent Run directories are protected from the size bound, but not the age bound |
| Run transport (and the legacy shared transport) | 5 MiB per Run, 20 MiB across the workspace, the session age; legacy files expire whole at that age | an active Run's file is not aged or removed to meet the total |
| History descriptions | coupled to retained history entries; one no history row refers to is removed once it is 24 hours old, at most 200 per activation, in the window that owns the workspace | removed best-effort when the owning history row is evicted |
| Failure records | 30 days (the session age setting) and the newest 200 per workspace | none |

<!-- Source: src/audit/audit-log-writer.ts -->
<!-- Source: package.json -->
<!-- Source: src/services/session-retention/session-artifact-retention-service.ts -->
<!-- Source: src/services/run-checkpoint-retention.ts -->
<!-- Source: src/monitor/cli-transport-sink.ts -->
<!-- Source: src/services/history/history-description-store.ts -->
<!-- Source: src/services/failure-record/failure-record-retention.ts -->

The full inventory of every store, with its location, bounds, what sweeps it and what Delete and Export do with it, is generated from the constants that enforce it in [what Schegent keeps on this machine](evidence-retention-disclosure.md); this page does not repeat those bounds beyond the matrix above.

## What Delete Run Evidence removes and keeps

`Schegent: Delete Run Evidence` removes, for one Run only: its session directory (its transport file included), its raw transcripts, its verbose diagnostics, its failure records and its private recovery checkpoint. It keeps the shared audit log, the runtime log, the metrics rollup, Run history (so the Run stays listed) and the Run's history description, the SQLite application store (`<globalStorageUri>/sqlite/<scope>/schegent-state.db`), SQLite backup files and manifests, externalized artifacts and handoffs, any spooled metadata-only telemetry batches, any shared legacy transport file until it ages out, and third-party backend CLI / remote provider stores; the notice lists every kept store and, for the legacy file, when it ages out. It refuses while the Run is active (including when an active `.pending/raw-<runId>.log` staging file exists), and for a Run with no evidence in this workspace. It reports what it could not remove rather than failing.

## Copy ownership, retention, recovery, and deletion boundary (`FR-R8-03` / `03-01`)

Before running sensitive work, review where copies of prompts, output, diffs, and metadata live, who owns each copy, what survives `Schegent: Delete Run Evidence`, and who is responsible for cleaning up surviving copies:

| Copy / Store | Owner | Typical Contents & Mode | Retention / Cleanup | Survives `Delete Run Evidence`? | Deletion Responsibility |
|---|---|---|---|---|---|
| `.schegent/sessions/.pending/raw-<runId>.log` (during active `errors-only` / `diagnostic` Runs) | Schegent host | Unredacted staged prompt + stdout/stderr (`0600` inside `0700`); promoted on failure/pause/cancel or unlinked on normal completion | Removed on normal Run completion; abandoned orphans pruned by retention sweep | Refuses deletion while active (`active-writer`) | Wait for Run end or cancel first; then `Delete Run Evidence` |
| `<temp>/schegent-raw-spool-<pid>-<suffix>/` and `<temp>/schegent-transport-<key>/<runId>.log` (during active `errors-only` / `always` invocations) | Schegent host | Unredacted per-invocation stdout/stderr spool and temporary redacted `errors-only` transport staging (`0700`/`0600`) | Unlinked at invocation/run end; dead-PID spools scavenged on next capture | No (transient per invocation/run) | Automatic; operator may inspect OS temp after hard host crash |
| `.schegent/sessions/raw-<runId>.log`, `<runId>/transport.log`, verbose diagnostics, `.schegent/failure-records/*`, `globalStorage/checkpoints/<runId>/` | Schegent host | Per-run raw transcripts (unredacted), redacted transport, verbose diagnostics, sanitized failure summaries, unredacted binary Git diff checkpoints (`0600`/`0700`) | Session age/byte bounds (`30d` / `512 MiB`, `20 MiB` transport, `200` failure records) and checkpoint bounds (`14d` / `256 MiB`) | **No — removed** | `Schegent: Delete Run Evidence` |
| `.schegent/audit.log*`, runtime log, `metrics-rollup.jsonl`, `.schegent/history/<runId>.txt` | Schegent host | Metadata-only hash-chained audit rows (`0600`), redacted runtime log, cumulative totals, Run history descriptions | Audit rotation/archive policy (`5 MiB` / `30d`, `10` archives / `90d`); runtime log rotation; history coupled to history rows | **Yes — disclosed** | Operator manual archive/removal outside `Delete Run Evidence` |
| `<globalStorageUri>/sqlite/<scope>/schegent-state.db` (`-wal`/`-shm`) and `backups/` | Schegent host | Authoritative structured state (Runs, Queue, catalogs, usage accounting, handoffs, lanes, reports) and SQLite backups (`0600`/`0700`) | Operational rows persist until purged (`phase_handoff_records` content tombstoned by `schegent.storage.handoffContentRetentionMaxAgeDays` / `handoffContentRetentionMaxBytes`; terminal `steps`/`attempts` rows pruned after 90 days or above 100,000 rows); unpinned backups expire automatically after 30 days, beyond 10 backups, or above 2 GiB (`schegent.storage.backupRetentionMaxAgeDays`, `backupRetentionMaxCount`, `backupRetentionMaxBytes`), including the last unpinned backup (`pinned: true` backups are exempt) | **Yes — disclosed** | Automatic retention sweep for unpinned backups and terminal `steps`/`attempts` rows, `Schegent: Purge Workspace Store Data` (removes store and all workspace backups including pinned), or manual deletion |
| Externalized artifacts, materialized handoffs, and exported reports outside `.schegent/` | Operator / Schegent host | Files written to operator-chosen export paths or workspace paths | Outside managed session retention (`outside-managed-retention`) | **Yes — disclosed** | Operator manual deletion |
| `<storageRoot>/telemetry-spool/` (only when OTLP export is enabled) | Schegent host | Metadata-only OTLP JSON metric batches (`0700`/`0600`, `32 MiB` cap, `24 h` expiry; zero prompt/output/credential bytes) | Replayed on recovery, expired at `24 h`, or dropped on disable/destination change | **Yes — disclosed** | Disable OTLP export or wait for replay/expiry |
| Backend CLI local stores (e.g. `<home>/.claude/`, `<home>/.codex/`, `<home>/.gemini/antigravity/`) and remote LLM provider retention | Backend CLI vendor / LLM provider | Unredacted prompts, responses, transcripts, and provider-side account retention/training policies | Controlled solely by the external CLI binary and the operator's provider account/plan | **Yes — disclosed** | **Operator + provider account controls**; Schegent cannot inspect, verify, or erase vendor CLI stores or remote provider retention (account-specific unknowns remain outside Schegent's visibility) |

**Automated drill evidence (`2026-11-24`, `repo/tests/integration/sensitive-run-retention-deletion-drill.test.ts`):** Verified with recognizable synthetic prompt, stdout, stderr, and secret markers across `ephemeral`, `diagnostic` (`errors-only`), and `forensic` (`always`) profiles through `completed`, `paused`, `failed`, and dead-PID interrupted-cleanup paths — confirming zero disallowed markers in `ephemeral`, `0700`/`0600` POSIX permissions, temporary `.pending/` staging and completion unlink in `diagnostic`, automatic dead-PID temp-spool scavenging in `forensic`, `active-writer` refusal on live `.pending/`, complete per-run removal via `deleteRunEvidence`, and explicit disclosure of all nine surviving store classes (`audit-log`, `runtime-log`, `metrics-rollup`, `run-history`, `sqlite-store`, `sqlite-backups`, `external-artifacts-and-handoffs`, `telemetry-spool`, `provider-cli-stores`).

<!-- Source: src/contracts/privacy-profiles.ts -->
<!-- Source: src/audit/raw-transcript-writer.ts -->
<!-- Source: src/services/evidence-delete.ts -->
<!-- Source: tests/integration/sensitive-run-retention-deletion-drill.test.ts -->

## When retention runs

Retention runs when the host starts, after a Run ends, when a retention setting changes, and now on a timer: once an hour, an idle window that owns the workspace and is trusted removes what has expired and is inactive (the session groups and the transport files), skipping every Run still executing. A pass that removes nothing writes no audit row. A window that does not own the workspace, or is untrusted, runs no pass. The timing is separate from each age bound: an age says when evidence becomes eligible, and these triggers say when it is looked at.

The session age setting covers raw transcripts, verbose diagnostic trees, failure records and the CLI transport (a Run's transport records older than it are removed, and so is a legacy shared transport file whose newest record is older than it); the session byte setting covers the first two only. Neither deletes structured audit entries, recovery checkpoints in extension `globalStorage`, runtime logs, or history descriptions.

<!-- Source: src/services/session-retention/session-artifact-retention-service.ts -->
<!-- Source: src/services/run-checkpoint-retention.ts -->
<!-- Source: src/services/failure-record/failure-record-retention.ts -->

## Failure records

A Run that fails leaves one small file that says what the agent reported as still open when it failed. Remove does not delete it.

1. **Where.** `.schegent/failure-records/`, beside `.schegent/sessions/` and outside the session tree that Remove clears. `.schegent/.gitignore` keeps it out of commits.
2. **Name.** `<stamp>_<suffix>_<runId>_<taskId>.json`, for example `20261028T143005123Z_0a1b2c3d_3f2504e0-4f89-11d3-9a0c-0305e82c3301_9b2e5f10-1c2d-4e3f-8a4b-5c6d7e8f9a0b.json`: the failure time in UTC, 8 hex characters that keep two failures in the same millisecond apart, the Run id and the task id. A Run that fails, is resumed and fails again has one file per failure. To find the records of a row you have removed, list the directory by the Run id or by the task id:

   ```sh
   ls .schegent/failure-records | grep -F '<runId>'
   ls .schegent/failure-records | grep -F '<taskId>'
   ```

3. **Contains.** The failure cause, the phase context when a phase produced output (phase, iteration, iteration cap, and the count of unchanged comparisons when it is known), whether the phase reported open issues, up to 20 issue summaries of at most 240 characters each with secrets redacted and absolute paths replaced, up to 16 metrics from the audit block, and how many issues and metrics were left out.
4. **Excludes.** Transcripts, the task's description, absolute paths and the workspace root.
5. **Bounds.** 32 KiB per record.
6. **Retention.** The session age setting, `schegent.logging.sessionRetentionMaxAgeDays`, and a cap of the newest 200 records per workspace. The same sweep that prunes session artifacts removes them: on activation, after a Run ends, and when the setting changes. The byte setting does not apply to them.
7. **Remove keeps them.** Remove deletes a row's session directory and raw transcript, and leaves its records. A Run's Delete Evidence removes that Run's records, and refuses while the Run is active. A Run's evidence export includes them.
8. **Tags are the agent's claims.** A summary may carry a label such as `regression` or `needs-approval`, which the agent chose. Schegent does not check a label and nothing it does depends on one. A record is diagnostic text for you to read, kept apart from the audit log, which holds no record text.
9. **Deleting by hand.** Delete the files. Nothing else references them. "Show last error" then says the diagnostics were removed by retention, or are unavailable.

<!-- Source: src/services/failure-record/failure-record-store.ts -->
<!-- Source: src/services/failure-record/failure-record-retention.ts -->
<!-- Source: src/services/failure-record/record-text.ts -->
<!-- Source: src/services/failure-record/record-builder.ts -->
<!-- Source: src/contracts/failure-record.ts -->
<!-- Source: src/services/evidence-export.ts -->
<!-- Source: src/services/evidence-delete.ts -->
<!-- Source: src/controller/task-deletion.ts -->
<!-- Source: package.json -->

## Safe operator procedure

1. Stop or cancel active Runs before manually removing evidence. Active session artifacts are deliberately protected from the normal sweep.
2. Use the Settings UI to reduce `schegent.logging.sessionRetentionMaxAgeDays` or `schegent.logging.sessionRetentionMaxBytes` when the intent is to prune inactive session artifacts; the sweep runs on activation, after terminal Runs, and when those settings change.
3. Treat `globalStorage/checkpoints` separately. Checkpoints may contain unredacted binary Git diffs and are managed by their fixed retention service rather than workspace settings.
4. Treat `.schegent/audit.log` as evidence, not a cleanup proxy for the whole `.schegent` directory. Host code rotates and prunes archives. Local processes can still modify or delete the log — the hash chain (`src/audit/audit-chain.ts`) makes that **evident, not impossible**: each entry carries the previous entry's digest, so `npm run audit:verify` names the first break, and a retention prune records a cut point rather than silently orphaning the chain. An actor who can edit the log can recompute every later digest; what they cannot do is edit one entry and leave the rest consistent.
5. If you manually delete a history description, its history row can remain but byte-identical rerun input becomes unavailable.
6. Deleting `.schegent/failure-records/`, or one Run's files in it, removes only failure diagnostics. "Show last error" then says they were removed by retention or are unavailable; the Run, its row and the audit log are unaffected.

<!-- Source: src/extension.ts -->
<!-- Source: src/services/session-retention/session-artifact-retention-service.ts -->
<!-- Source: src/services/run-checkpoint-service.ts -->
<!-- Source: src/services/run-checkpoint-retention.ts -->
<!-- Source: src/audit/audit-log-writer.ts -->
<!-- Source: src/services/history/history-description-store.ts -->
<!-- Source: src/services/failure-record/failure-record-store.ts -->

Schegent has no single “delete all retained data” command. `schegent.clearAll` clears Queue state and cancels active work; it is not documented in its implementation as an evidence eraser. Workspace Reset is a separate staged state operation and should not be inferred to remove extension-private checkpoints outside the workspace.

<!-- Source: src/commands/clear-all.ts -->
<!-- Source: src/commands/reset.ts -->
<!-- Source: src/services/run-checkpoint-service.ts -->
