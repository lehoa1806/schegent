# Troubleshooting and Recovery

Use the symptom triage table below to diagnose and recover from SQLite schema refusals, quarantined workspace-state writes, stuck execution lanes, paused workflow controls, backend CLI errors, and interrupted Runs.

<!-- Source: ../../src/services/sqlite-store/schema-bootstrap.ts -->
<!-- Source: ../../src/state/workspace-state.ts -->
<!-- Source: ../../src/commands/execution-lane-recovery.ts -->
<!-- Source: ../../src/services/run-checkpoint-service.ts -->

## Symptom triage

| Observed symptom or diagnostic | Likely cause | Recovery procedure |
|---|---|---|
| Empty **Add work** list or `pipeline '' is not in the effective catalog` (`start_failed`) | Schegent ships an empty catalog (no built-in Pipelines or Workflows), and `Schegent: Run Autonomous Workflow` targets retired legacy Pipelines rather than composable Workflows. | Import or publish a `kind: Workflow` in **Dashboard → Builder → Import…**, then launch it from **Queues → Default queue → Add work** (and click **Start queue → Start now** when the queue enters **Waiting to start**). |
| `secondary-window-readonly` or `"another window holds the workspace lock"` | A second VS Code window is open on the same folder; only the trusted primary window holds `.schegent/ownership/` primacy. | Switch to the primary window, or close the other window and wait for the 15-second lock staleness window before retrying. |
| `acp-profile-mismatch`, `profile-unqualified`, or remote/virtual workspace refusal | Running inside Remote SSH, Dev Containers, WSL, or a virtual filesystem, or pinning `schegent.acp.profile` to a profile that does not match the active backend. | Open the repository on a local desktop filesystem and set `schegent.acp.profile` to `auto` (or the profile matching your runner). |
| `os-sandbox-unavailable` | `schegent.backend.osSandboxMode` is set to `"seatbelt-darwin"` on a non-`darwin/arm64` host or without `/usr/bin/sandbox-exec`. | Set `schegent.backend.osSandboxMode` to `"off"` on non-macOS-arm64 platforms (or verify `/usr/bin/sandbox-exec` on local macOS arm64). |
| `capability-refused` | A Phase declared `sideEffects: git` on `codex` (which keeps `.git` read-only), withheld capabilities the runner cannot enforce (such as on `agy`), or targeted an unqualified CLI flag. | Assign a runner that can uphold the Phase's `sideEffects` and `capabilities` (for example `claude` for Git phases) or adjust the Phase definition. |
| YAML import preflight refusal (`multi-document`, `disallowed-syntax`, `unsupported-kind`, `unknown-field`) | Input YAML used `---` multi-document separators, anchors/aliases/flow syntax, retired `kind: Pipeline`, or Phase `capabilities` written as a list instead of a comma-separated string. | Use a single-document `schegent/v1` package with `included.phases` and comma-separated scalar `capabilities` (see [Process YAML grammar](../reference/process-yaml.md)). |
| `UNSUPPORTED_MIN_READER_VERSION: database requires a reader of schema <N> or later; this build reads up to <M>` or `UNSUPPORTED_MIN_READER_VERSION: database records an unreadable reader floor` or `UNSUPPORTED_FUTURE_SCHEMA_VERSION: database schema_version=<N> exceeds supported max=<M>` | Opening a workspace database created by a newer Schegent build, or a damaged `schema_meta` floor; in-place downgrade from schema 10 to schema 9 is impossible (and the same holds for any `N → N-1` bump). | Follow the [SQLite rollback runbook](../reference/sqlite-rollback-runbook.md) (update Schegent or restore a verified pre-upgrade backup offline). |
| `Schegent refused to open or relocate the operational SQLite database (<reason>). Update Schegent before opening this workspace.` or `EXTERNAL_DEPENDENCY_MISSING_OR_CORRUPT` during restore | Store opened on a newer schema, unwritable/network filesystem, or a backup references live external artifact bytes that are missing/corrupt on disk. | Follow the [SQLite rollback runbook](../reference/sqlite-rollback-runbook.md). |
| `workspace state write timed out; quarantining state writer`, `StorageWriteQuarantinedError`, `storage-write-timeout`, `storage-write-quarantined`, or `queue-state-unavailable` | VS Code `workspaceState` Memento failed to settle within `MEMENTO_WRITE_DEADLINE_MS = 5000` ms. | See [Quarantined Memento state writer](#quarantined-memento-state-writer) below. |
| Stuck execution lane (`lane-bound-reached`, `integration-busy`, `lane-busy`, `provisioning-interrupted`, `cleanup-interrupted`, `root-missing`, `containment-refused`, `freeze-failed:`, or `uncertain` landing with `expectedTarget` / `observedTip`) | Lane provisioning, candidate freeze, landing, or cleanup was interrupted or blocked by keep guards (`lane-pinned`, `lane-dirty`, `worktree-locked`). | See [Stuck execution lanes](#stuck-execution-lanes) below. |
| Workflow paused with `monitoring-expired`, `spend-unverifiable`, `strict-cost-unsupported`, uncertain-effect handover, or `held-uncertain` quota permit | Candidate availability monitoring timed out, `strict-usd` spend floor is missing/unverifiable, or a crash left an attempt/permit uncertain. | Follow the [Workflow control recovery runbook](../reference/workflow-control-recovery.md). |
| `Not logged in` / backend CLI fails immediately under default settings | Backend binary not on `PATH`, unauthenticated CLI session, or `minimal` environment mode stripped OS bootstrap variables (`USER` for macOS Keychain). | See [Backend CLI, authentication, and rate limits](#backend-cli-authentication-and-rate-limits) below. |
| Interrupted Run left partial workspace edits | VS Code crashed or a Run was aborted mid-Phase. | See [Restoring a checkpoint by hand](#restoring-a-checkpoint-by-hand) below. |

## Quarantined Memento state writer

When a VS Code Memento write does not settle within `MEMENTO_WRITE_DEADLINE_MS = 5000` ms, Schegent logs `workspace state write timed out; quarantining state writer`, emits `storage-write-timeout` and `storage-write-quarantined`, throws `StorageWriteQuarantinedError`, and refuses new mutations with `queue-state-unavailable` so stale writes cannot corrupt queue order.

**Recovery steps (safest first):**
1. **Wait for automatic late-settle recovery:** If the stalled VS Code Memento promise eventually resolves or rejects, Schegent automatically lifts quarantine and logs `workspace state write settled after its deadline; state writer resumed` (ignoring superseded write tokens).
2. **Non-destructive reload:** Run **Developer: Reload Window** in VS Code to acquire a fresh extension-host Memento handle without losing persisted SQLite state or `.schegent/` evidence.
3. **Last-resort reset:** Only if the workspace state remains wedged across reloads, run **Schegent: Reset Workspace State** (`schegent.reset`). Reset clears operational queue/run state, records a `workspace-state-reset` audit event, and preserves `.schegent/audit.log` and raw session transcripts.

## Stuck execution lanes

Use the built-in Command Palette recovery tools (in a trusted primary window) to inspect and resolve lane incidents without manually deleting Git metadata:

1. **Inspect state:** Run **`Schegent: Inspect Execution Lanes`** (`schegent.inspectExecutionLanes`) to view every lane's lifecycle state, keep guards (`lane-pinned`, `lane-dirty`, `worktree-locked`), and any failure diagnostics (`lane-bound-reached`, `integration-busy`, `lane-busy`, `provisioning-interrupted`, `cleanup-interrupted`, `root-missing`, `containment-refused`, `freeze-failed:`).
2. **Run guided recovery:** Run **`Schegent: Recover Execution Lane`** (`schegent.recoverExecutionLane`) to reconcile interrupted provisioning or cleanup, inspect an `uncertain` landing (`expectedTarget` vs. `observedTip` commit triple), or advance a verified lane cleanly through `completeLane` → `releaseLane` → `cleanupLanes`.
3. **Keep-guard preservation:** Cleanup automatically skips any lane marked `lane-pinned`, `lane-dirty`, or `worktree-locked`, and always preserves frozen `candidate` refs, unowned worktrees, your primary checkout, SQLite integration receipts, and the audit chain.

## Backend CLI, authentication, and rate limits

- **Binary not found or timed out:** Open **Dashboard → Settings**, check the backend health card, and verify `schegent.cli.path`, `schegent.codex.path`, or `schegent.agy.path`. Increase `schegent.backend.probeTimeoutSeconds` (default `5`, max `30`) if CLI startup is slow.
- **macOS Keychain `Not logged in` error:** `schegent.cli.environmentMode: "minimal"` omits `USER`/`LOGNAME`. Switch back to the default `allowlist` mode (which forwards required bootstrap variables including `USER`, `HOME`, and `PATH`) and add any required proxy/cert variable names (`HTTPS_PROXY`, `NODE_EXTRA_CA_CERTS`) to `schegent.cli.environmentAllowlist`.
- **Uncontained backend refusal:** Approve the first-run dialog or add the backend ID (`claude` or `agy`) to `schegent.backend.uncontainedBackends` in User settings.
- **Transient errors and rate limits:** Schegent retries transient failures and rate limits up to `schegent.retry.maxAttempts` (range `1`–`5`, default `5`), respecting CLI-reported reset times without capping backoff below the reported reset window. When credits are exhausted, the credit watchdog polls at `schegent.watchdog.pollIntervalMinutes` (default `30` minutes) and resumes automatically once credits recover.
- **Inspecting runtime logs:** Open **Dashboard → System Log** or inspect `<workspaceRoot>/.schegent/syslog` (level controlled dynamically via `schegent.logging.runtimeLogLevel`; content is **best-effort secret-pattern redacted** and rotated by `runtimeLogMaxBytes` / `runtimeLogMaxGenerations`).

## Restoring a checkpoint by hand

Schegent writes per-Phase recovery checkpoint patches outside the workspace under extension private storage (`<globalStorageUri>/checkpoints/<safeRunId>/`) when a single Run owns the checkout (or an isolated lane) and declines with a marker when concurrent shared-checkout edits cannot be attributed unambiguously. A primary window lease is considered abandoned once its heartbeat goes stale (15 seconds, `STALENESS_THRESHOLD_MS` in `src/state/lock.ts`). There is no destructive in-product auto-restore; apply a checkpoint patch in a disposable clone (`git clone --no-hardlinks`, never `git worktree`):

```bash
# 1. Clone the workspace into a disposable directory (no shared object hardlinks)
git clone --no-hardlinks <workspace> <tmp>
# 2. Check out the recorded base commit from the checkpoint manifest
git -C <tmp> checkout --detach <baseCommit>
# 3. Or, for an unborn repository without a base commit, initialize a fresh directory
git init <tmp>
# 4. Dry-run the binary patch before applying
git -C <tmp> apply --check --binary <patch>
# 5. Apply cleanly if the check passes
git -C <tmp> apply --binary <patch>
# 6. If the base drifted, attempt a three-way merge
git -C <tmp> apply --3way --binary <patch>
# 7. Last resort: apply with .rej files for manual conflict inspection
git -C <tmp> apply --reject --binary <patch>
```

Untracked files listed in the checkpoint manifest are recorded for audit visibility only and are not restored by `git apply`. Once verified in `<tmp>`, copy only the files you want back into `<workspace>`.

This manual restore command sequence is the exception to "no automated end-to-end test": it is verified automatically in throwaway repositories by `tests/integration/checkpoints/manual-restore-runbook.test.ts`.
