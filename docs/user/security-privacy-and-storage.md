# Security, Privacy, and Storage

Schegent is designed around **risk reduction** through explicit trust ceilings, metadata-only auditing by default, best-effort secret-pattern redaction, owner-only file permissions, and out-of-workspace SQLite persistence. For the full threat catalog, see [Threat model](../reference/threat-model.md) and [SECURITY.md](../../SECURITY.md).

<!-- Source: ../../package.json -->
<!-- Source: ../../src/lib/logger.ts -->
<!-- Source: ../../src/services/sqlite-store/schema-bootstrap.ts -->
<!-- Source: ../../src/services/global-storage-purge.ts -->

## Workspace Trust ceiling

Schegent declares `capabilities.untrustedWorkspaces.supported: "limited"` in `package.json`: in an untrusted window, **8 commands stay available**, **42 commands refuse**, **16 restrictedConfigurations** ignore workspace-level overrides in favor of User settings, and **26 application-scoped keys** are always controlled at machine/user scope regardless of workspace trust.

## What stays available untrusted

In an untrusted window, Schegent activates Stage 1 only and serves read-only inspection of existing state, History, Audit Log, Runtime Log, and the 8 read-only commands:

| Command ID | Purpose |
|---|---|
| `schegent.showAuditLog` | Open `.schegent/audit.log` |
| `schegent.showActiveRun` | Reveal the active Run state |
| `schegent.openDashboard` | Open the Schegent Dashboard (read-only) |
| `schegent.verifyAuditChain` | Verify the audit log hash chain and external checkpoint |
| `schegent.redetectClaudeTransport` | Refresh transport detection readout |
| `schegent.reportFailedRowExits` | Summarize how failed rows were resolved |
| `schegent.verifyStoreBackup` | Verify a SQLite store backup manifest and checksum |
| `schegent.inspectExecutionLanes` | Inspect isolated execution lane status |

## What refuses untrusted

The 42 mutating commands and every mutating webview IPC message refuse with `untrusted-workspace`. Stage 2 activation does not run: no workspace lock is acquired, no terminal replay or scheduled wakeup fires, no watchdog polls, **no backend CLI is spawned**, and nothing is written under `.schegent/`. Granting trust runs Stage 2 activation once via `onDidGrantWorkspaceTrust`.

For backend permissions on repositories you do not fully trust, see [Backends and sandboxing](backends-and-sandboxing.md) and the [Settings reference](../reference/settings.md).

## Fine-grained trust scopes

Within a trusted workspace, two settings gate catalog mutations:
- `schegent.trust.allowCustomPhases` (default `null`)
- `schegent.trust.allowCustomRetryConditions` (default `null`)

Resolution ladder (evaluated after verifying the Workspace Trust ceiling):
1. Untrusted workspace → **always denied**.
2. Explicit `false` at **either** User or Workspace scope → **denied** (a repository `.vscode/settings.json` setting `true` can never override a User `false`).
3. Explicit `true` at either scope → **allowed**.
4. Both scopes unset (`null`) in a trusted workspace → **allowed by default**.

Denied mutations record a `trust.capability-denied` audit event. See the executable truth table in [Settings reference](../reference/settings.md).

## Canonical-path containment and redaction

- **Canonical-path containment:** Every workspace-relative input, declared output target, runtime log path, and evidence path is validated lexically first and then resolved via canonical-path containment (`src/lib/path-containment.ts`, `src/lib/safe-open.ts`) before I/O so symlinks and `..` traversals cannot escape the workspace root or reach protected `.schegent/` or SQLite storage files.
- **Best-effort secret-pattern redaction:** All structured logs, audit metadata, runtime logs, transport logs, failure records, and webview display projections pass through the single sanitization source of truth in `src/lib/logger.ts`.
  - Structured audit entries are **best-effort secret-pattern redacted** metadata-only records.
  - Runtime logs (`.schegent/syslog`) are **best-effort secret-pattern redacted** before writing.
  - Transport logs (`.schegent/sessions/<runId>/transport.log`) are **best-effort secret-pattern redacted** stream captures (capped at 5 MiB per Run, 20 MiB total).
  - Failure records (`.schegent/failure-records/`) are **best-effort secret-pattern redacted** and bounded before writing.
  - **What is NOT redacted:** Raw session transcripts (`raw-<runId>.log`) and verbose diagnostics (`schegent.logging.verbose: true`) are **deliberately unredacted** for developer debugging and must never be committed or pasted into public issues.

## Audit log, transcripts, and local evidence retention

- **Audit log (`.schegent/audit.log`):** Append-only, SHA-256 hash-chained JSONL (schema v3), owner-only `0600` on POSIX, with an out-of-workspace head checkpoint in global storage to detect truncation. Verify integrity anytime with **`Schegent: Verify Audit Chain`** (`schegent.verifyAuditChain`) or `npm run audit:verify`. Configure truncation response via `schegent.audit.lossPolicy` (`auto-reanchor`, `degrade`, or `block`).
- **Raw transcripts (`schegent.logging.rawTranscriptMode`):** Frozen at Run start. Defaults to **`errors-only`** (stages privately during execution and retains only if the Run fails, cancels, or pauses); set `always` to retain all Runs or `off` to disable capture.
- **Session retention sweeps:** Complete inactive-run transcripts, verbose diagnostic trees, and failure records are pruned on activation, after terminal Runs, and when retention settings change. Active and paused Runs and `.schegent/audit.log` are never pruned.

<!-- executable-example: session-retention-defaults -->

```
| setting                                     | default   | min | max        |
|---------------------------------------------|-----------|-----|------------|
| schegent.logging.sessionRetentionMaxAgeDays | 30        | 1   | 3650       |
| schegent.logging.sessionRetentionMaxBytes   | 536870912 | 1048576 | 10737418240 |
```

See [Storage, retention, and autonomy bounds](../reference/storage-and-retention-bounds.md) for the complete code-derived inventory of every retained artifact class and bound.

## Embedded SQLite operational store (Schema 10)

After the one-time trusted-primary cutover, all structured state lives outside the workspace in `<globalStorageUri>/sqlite/<scope>/schegent-state.db` (`scope` = first 16 hex chars of the canonical workspace root's SHA-256):

- **Schema version:** **Schema 10** (`min_reader_version = 10`, `STRICT` tables, `WAL`, `synchronous = FULL`, `foreign_keys = ON`, 250 ms busy timeout).
- **Refuses network mounts:** The location resolver refuses to open or relocate WAL databases on network filesystems (`NFS`, `SMB`, etc.) to avoid WAL corruption.
- **Per-entity operational tables:** Queues, Tasks, Runs, connected Workflows, control ledgers, History entries, and pending terminal intents use per-entity rows committed via serialized `BEGIN IMMEDIATE` transactions under live ownership fencing.
- **Live `steps` and `attempts` persistence:** Every live execution writes durable `steps` and `attempts` rows (recording backend, model, ACP profile, lane, status, exit code, and failure cause, plus dual-ID mirroring for composable Workflow leaf Runs). Orphaned `running` attempts are reconciled on startup; terminal rows prune automatically at **90 days / 100,000 rows** while protecting live Runs, pinned Runs, and active report exports.
- **Backups and restore:** Create, verify, and restore verified snapshots using **`Schegent: Back Up Store`**, **`Schegent: Verify Store Backup`**, and **`Schegent: Restore Store Backup`** (unpinned backups prune under `schegent.storage.backupRetentionMaxAgeDays` [30 days], `MaxCount` [10], and `MaxBytes` [2 GiB]). For schema downgrades, follow the [SQLite rollback runbook](../reference/sqlite-rollback-runbook.md).

## Exporting, deleting, and purging workspace data

- **Export metadata-only audit:** Run **`Schegent: Export Metadata-Only Audit`** (`schegent.exportAuditLog`).
- **Export or delete Run evidence:** Run **`Schegent: Export Run Evidence`** (`schegent.exportRunEvidence`) or **`Schegent: Delete Run Evidence`** (`schegent.deleteRunEvidence` — refuses while the Run is live; tombstones deleted artifacts so restores cannot resurrect deleted bytes).
- **Create a diagnostics bundle:** Run **`Schegent: Create Diagnostics Bundle`** (`schegent.createDiagnosticsBundle`) to package redacted state and logs safely for bug reports.
- **Purge global storage for a workspace:** Run **`Schegent: Purge Workspace Store Data`** (`schegent.purgeWorkspaceStoreData`) in a trusted primary window with no live Runs to remove the folder-keyed SQLite database, backups, and global storage entries for the active workspace cleanly.
- **Reset workspace state (last resort):** **`Schegent: Reset Workspace State`** (`schegent.reset`) requires unconditional host confirmation, clears operational queue/run state, and preserves `.schegent/audit.log` and raw session transcripts while recording a `workspace-state-reset` audit event.
