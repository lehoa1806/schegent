# Settings reference

Schegent contributes the settings below to VS Code under the `schegent.*` namespace. Application settings follow the user across workspaces, resource settings belong to a workspace, and window settings apply to the current VS Code window. The typed host schema and the manifest are held in bidirectional parity by a test; this page reports the manifest defaults and bounds rather than inventing another configuration contract.

<!-- Source: package.json -->
<!-- Source: src/config/settings-schema.ts -->
<!-- Source: tests/unit/config/settings-schema-parity.test.ts -->

## Backend and process environment

| Setting | Type and accepted values | Default | Scope | Purpose |
|---|---|---|---|---|
| `schegent.cli.path` | string | `claude` | application | Claude executable path. |
| `schegent.cli.inheritEnvironment` | boolean | `true` | application | **Deprecated** legacy compatibility switch, superseded by `schegent.cli.environmentMode`. When absent (`undefined`), defaults to `true`. Explicit `false` — or any defined non-boolean value (fail-closed) — overrides `schegent.cli.environmentMode` to `minimal` and ignores `schegent.cli.environmentAllowlist`. |
| `schegent.cli.environmentMode` | `inherit`, `minimal`, or `allowlist` | `allowlist` | application | Selects how much of the extension-host environment reaches backend processes when `schegent.cli.inheritEnvironment` is `true` (or unset). A value that is not one of the three modes is treated as `allowlist`; only the exact, case-sensitive string `inherit` inherits the whole environment. |
| `schegent.cli.environmentAllowlist` | array of names matching `^[A-Za-z_][A-Za-z0-9_]*$` | `[]` | application | Adds environment-variable names to the bootstrap set in `allowlist` mode; values are read at spawn time. Ignored when effective mode is `minimal` or `inherit`. |
| `schegent.backend.runner` | `claude`, `codex`, or `agy` | `claude` | application | Selects the default backend. Claude is the default and, like Agy, runs with approval prompts off and acts without asking via `--dangerously-skip-permissions`; Codex uses `exec --json --sandbox workspace-write`. |
| `schegent.backend.probeTimeoutSeconds` | integer, `1`–`30` | `5` | application | Bounds availability and model-discovery probes. |
| `schegent.codex.path` | string | `codex` | application | Codex executable path. |
| `schegent.agy.path` | string | `agy` | application | Agy executable path. |
| `schegent.backend.uncontainedBackends` | array of unique `claude`, `codex`, or `agy` | `[]` | application | Backends allowed to run with no OS-enforced bound on what they can reach, named one at a time. See [The capability posture setting](#the-capability-posture-setting). |
| `schegent.backend.uncontainedScanners` | array of unique `codex-security` | `[]` | application | Standalone native review scanners allowed to run with no OS-enforced containment sandbox (`mechanism: 'none'`). Defaults to `[]` (fail-closed, zero subprocess spawns) and requires both this setting and a matching workspace fingerprint binding recorded via `Schegent: Grant Native Review Scanner`. |
| `schegent.backend.osSandboxMode` | `off` or `seatbelt-darwin` | `off` | application | Optional host OS sandbox wrapper (`sandbox-exec` Seatbelt, per-Run scratch `HOME`/`TMPDIR`, loopback allowlisting HTTPS CONNECT proxy, and pinned Claude `--settings`) for uncontained backends (`claude`, `agy`) on local `darwin/arm64`. Fails closed on unsupported hosts; `codex` remains on its native sandbox. |
| `schegent.models` | object keyed by `claude`, `codex`, and `agy` | `{ "claude": [], "codex": [], "agy": [] }` | resource | Adds operator-supplied model identifiers to the Model Catalog. |

<!-- Source: package.json -->
<!-- Source: src/activation/uncached-settings-accessors.ts -->
<!-- Source: src/contracts/process-environment-policy.ts -->
<!-- Source: src/runner/spawn-env.ts -->
<!-- Source: src/runner/claude-cli.ts -->
<!-- Source: src/runner/codex-cli.ts -->
<!-- Source: src/runner/agy-cli.ts -->
<!-- Source: src/activation/backend-wiring.ts -->

<a id="schegentclienvironmentmode"></a>

**Environment-policy precedence** is evaluated once by `readProcessEnvironmentPolicy` (`src/activation/uncached-settings-accessors.ts`) and `resolveProcessEnvironmentPolicy` (`src/contracts/process-environment-policy.ts`), in strict order:

1. **`schegent.cli.inheritEnvironment` (deprecated) first**: if unset (`undefined`), it defaults to `true`. If explicitly `false` — or if defined as any non-boolean value (such as `"false"`, `1`, `null`, or `{}`) — it fails closed to `false`, forcing effective mode `minimal` (`inheritProcessEnv: false`) and dropping `schegent.cli.environmentAllowlist` regardless of `schegent.cli.environmentMode`.
2. **`schegent.cli.environmentMode` second**: when `inheritEnvironment` is `true`, `'minimal'` yields `minimal` (only Schegent-controlled overlays, no ambient or bootstrap variables, allowlist dropped); only the exact, case-sensitive string `'inherit'` yields `inherit` (full extension-host environment plus overlays); `'allowlist'` or any absent, malformed, misspelled, or mis-cased value resolves to `allowlist` (required bootstrap variables from `REQUIRED_PROCESS_ENV_NAMES`, every `LC_*` variable, valid allowlisted names from `schegent.cli.environmentAllowlist`, plus overlays). See the executable precedence table in [System configuration](system-config.md#backend-process-environment).
3. **Isolated-lane verification checks (`src/services/execution-lanes/verification-runner.ts`)**: read this same policy per check, except that under both `minimal` and `allowlist` a lane verification check retains the `REQUIRED_PROCESS_ENV_NAMES` bootstrap variables (including `PATH`, `HOME`, `USER`, `LOGNAME`, `USERNAME`, etc.) and `LC_*` so build and test executables can resolve on `PATH`, while still excluding non-allowlisted ambient secrets (and dropping operator allowlist entries under `minimal`; see [execution lanes](../operations/execution-lanes.md)).

The resolved policy reaches every backend process Schegent starts: the Phase runner (and its ACP stdio bridge / native ACP transport), the session compactor, the credit watchdog, the backend capability probe, and the CLI version probe.

The default backend and process-environment policy are resolved during workspace-bound activation. Reload the VS Code Extension Host after changing `schegent.backend.runner`, `schegent.cli.environmentMode`, `schegent.cli.environmentAllowlist`, or `schegent.cli.inheritEnvironment`. In contrast, the three CLI executable-path settings are read for each invocation and can take effect without a reload.

<!-- Source: src/extension.ts -->
<!-- Source: src/config/cli-path-accessor.ts -->

The backend choice is a privilege choice, not a cosmetic preference. A Phase's `sideEffects` declaration selects its mutation plan, consent, and rollback behavior; a Phase declaring `sideEffects: git` is refused unless its runner is Git-capable. It does not constrain what a spawned subprocess can access. See [Backend operations](../operations/backends.md) and [Unprompted agent, not contained agent](../concepts/unprompted-agent-not-contained.md).

<!-- Source: src/config/phase-runner-policy.ts -->
<!-- Source: src/activation/git-approval.ts -->

## Execution, queues, and retry

| Setting | Type and accepted values | Default | Scope | Purpose |
|---|---|---|---|---|
| `schegent.loop.maxIterations` | number, `1`–`50` | `10` | resource | Maximum iterations for every phase that has a retry condition. If the condition still holds at the cap, the run fails, unless the phase or `schegent.retry.forceContinueOnCap` is set to continue. |
| `schegent.loop.maxUnchangedComparisons` | integer, `0`–`49` | `0` | resource | Fails a retry loop below the iteration cap after this many consecutive comparisons in which the figures its retry condition reads did not change. `0` turns it off; any other value outside `0`–`49` is read as `0`. Applies only where the phase's cap outcome is to fail. See `docs/operations/retry-contract.md`. |
| `schegent.watchdog.pollIntervalMinutes` | number, minimum `1` | `30` | resource | Credit-watchdog polling interval in minutes. |
| `schegent.invocation.idleTimeoutSeconds` | number, minimum `30` | `5400` | resource | Idle window for one Phase invocation: terminated after this long with no output. Renamed from `schegent.invocation.timeoutSeconds`, which is still read as a fallback while unset. |
| `schegent.invocation.timeoutSeconds` | number, minimum `30` | `5400` | resource | Deprecated: renamed to `schegent.invocation.idleTimeoutSeconds`, because it was always an idle window, not a total-duration bound. An explicit value is still honored while the new key is unset. |
| `schegent.invocation.maxDurationSeconds` | number, minimum `60` | `21600` | resource | Absolute wall-clock bound on one Phase invocation, armed at spawn and never reset — bounds a chatty child the idle window cannot. Default is 4x the idle default and ~1.7x the longest legitimately long phase observed (3.6 h). At **80%** of whatever this is set to, the monitor appends one `monitor-deadline-approaching` audit record — elapsed, the bound, the invocation — so the termination is not the first evidence the bound exists. The record is informational: it changes no status and stops nothing. |
| `schegent.spend.maxUsdPerRun` | number (minimum `0.01`) or `null` | `null` | resource | Per-run spend bound in US dollars. `null` means **no bound**: the mechanism ships unset so no existing run changes behaviour on upgrade. Crossing it **pauses** the run through the ordinary operator-resumable pause (cause `spend-bound-reached`) — never a failure, never a cancellation. Applies to backends that report a cost (`claude`, in USD). The bound is a pause at a phase boundary and never a ceiling inside an invocation: the phase that crosses it always runs to completion, and one more phase can run when the pause lands after the Run reads its state, so a paused Run's total ends above the bound; a backend that reports no cost under this bound is reported once as not measurable and is never read as within budget, and no price is inferred or back-filled. After a restart the total is rebuilt from the audit log and its archives within an 8 MiB read, and a total that could not be rebuilt in full is shown as a lower bound, not as within budget. See `docs/operations/autonomy-bounds-disclosure.md`. A Phase may override it with `spendBoundUsd`. |
| `schegent.spend.maxTokensPerRun` | number (minimum `1`) or `null` | `null` | resource | Per-run spend bound in tokens, for backends that report tokens and no cost (`codex`, `agy`). `null` means **no bound**. Behaves identically to the dollar bound, including the pause, and is reported once as not measurable when the phase's backend reports no tokens. A Phase may override it with `spendBoundTokens`. |
| `schegent.spend.strictAttemptUpperBoundUsd` | number (minimum `0.01`) or `null` | `null` | application | Worst-case per-attempt spend upper bound in US dollars used for pre-dispatch reservations in Workflows declaring a `strict-usd` budget ceiling (`FR-R10-08` `S02`). Read strictly from User (`globalValue`) settings so a workspace cannot forge a lower bound; a Phase's `spendBoundUsd` may only raise the reserved bound above this floor. Applies only to USD-denominated backends (`claude`); token-only backends (`codex`, `agy`) remain `unavailable` under `strict-usd` (no invented rate card). `null` leaves no global floor configured. |
| `schegent.defaultWorkflowId` | empty string or `^[a-z][a-z0-9-]{0,63}$` | empty string | resource | The default Workflow. Only a Workflow id counts: a value that names no effective Workflow gives no default. The **Add work** composer preselects it when it is among the launchable Workflows and nothing is selected; preselecting opens and submits nothing. The Settings tab's **Default workflow** select lists Workflows only and saves here. Empty means no default; Schegent ships no definitions. |
| `schegent.defaultPipelineId` | empty string or `^[a-z][a-z0-9-]{0,63}$` | empty string | resource | Deprecated: renamed to `schegent.defaultWorkflowId`. Read only while the new key is unset at every scope, and only when its value names an effective Workflow; a stored Pipeline id is ignored. Schegent never writes it. See [Current limitations](../explanation/core-concepts.md#current-limitations). |
| `schegent.retry.maxAttempts` | integer, `1`–`5` | `5` | resource | Maximum delayed-retry attempts before the Run and Queue pause. |
| `schegent.retry.forceContinueOnCap` | boolean | `false` | resource | Workspace-wide **default** for what a Phase does when its `retryCondition` remains truthy at its final allowed iteration: `true` means advance and record a forced-continue runtime event, `false` means fail. A Phase's own `onRetryCap` overrides it — see below, including the third outcome this boolean cannot select. Failed and timed-out outcomes remain terminal. |
| `schegent.queue.haltOnTaskFailure` | `halt-on-failure` or `continue` | `halt-on-failure` | window | Workspace default for what a Queue does after one of its tasks ends `failed`. `halt-on-failure` starts no further task until the operator retries or removes the failed one; `continue` keeps starting the remaining tasks. A Queue that states its own policy overrides it. |

A workspace or folder value of `schegent.loop.maxIterations`, `schegent.loop.maxUnchangedComparisons`,
`schegent.spend.maxUsdPerRun`, `schegent.spend.maxTokensPerRun`, `schegent.retry.maxAttempts`,
`schegent.retry.forceContinueOnCap`, `schegent.invocation.idleTimeoutSeconds` or
`schegent.invocation.maxDurationSeconds` may only tighten the user's value (or the default): a lower
cap, a shorter timeout, a cap where none was set, or `false`. A value that would raise, clear or switch off the limit is
ignored, and activation logs a warning. An out-of-range user value for time, iteration, or retry limits falls back to the shipped default; an out-of-range numeric spend cap stays as written (never falling back to `null` / no bound), and a non-numeric user spend cap fails closed by refusing to start a Run and naming the setting. See [Autonomy bounds](../operations/autonomy-bounds-disclosure.md#where-each-limit-comes-from).

**Daily and workspace-wide cross-run aggregate spend caps do not exist today and remain an explicit open product decision** (alongside GC-10 tighten-only per-run caps above and GC-25 post-turn phase-end overshoot). `schegent.spend.maxUsdPerRun` and `schegent.spend.maxTokensPerRun` bound a single Run only; starting another Run begins a fresh per-run tally, and F06 historical usage accounting reports cross-run totals without enforcing a daily or workspace-wide stop. See [Autonomy bounds](../operations/autonomy-bounds-disclosure.md#open-product-decision-daily-and-workspace-wide-aggregate-spend-caps) and [Usage and Metrics Accounting](../operations/usage-accounting.md#three-spend-and-usage-mechanisms-and-when-each-enforces).

<!-- Source: src/config/tighten-only-limits.ts -->

### The retry-cap outcome is three-valued, and per Phase

`schegent.retry.forceContinueOnCap` answers for a Phase that says nothing. A Phase that says
something says it in `onRetryCap`, which admits three outcomes rather than two:

| `onRetryCap` | At the cap | What survives the run |
|---|---|---|
| `fail` | Ends the Phase failed, with the cap-exhausted cause. | The ordinary failure record. |
| `continue` | Advances with an explicit unverified warning. | Nothing durable. |
| `continue-degraded` | Advances, exactly as `continue` does. | A degraded mark on the **Task**, naming the Phase and the condition that was never satisfied. |

The workspace boolean maps onto the first two: `true` is `continue`, `false` is `fail`. It cannot
select `continue-degraded`, which is reachable only per Phase — a workspace-wide degraded default
would mark every task in the workspace and tell an operator nothing about any of them. Precedence
is most-specific-first: the Phase's `onRetryCap`, then the Phase's deprecated
`forceContinueOnRetryCap`, then this setting, then `fail`. A Phase that states anything wins over
the workspace default, including when it states the opposite of it.

The **Phase field** `forceContinueOnRetryCap` is deprecated by `onRetryCap` and **keeps loading
indefinitely**, under the same `true`/`false` mapping it has always had. No definition file already on
disk needs editing, now or later; a Phase declaring both is resolved by `onRetryCap`. The workspace
setting on the row above is not deprecated — it remains the default for every Phase that declares
neither.

**A degraded Phase does not fail, and so does not halt its queue.** Under the `halt-on-failure`
policy set by `schegent.queue.haltOnTaskFailure`, a Queue stops admitting work when one of its rows
ended `failed`; `continue-degraded` produces a Task that completed, so the Queue drains on and the
mark is how the unverified condition stays visible afterwards. Choose `fail` for a Phase whose
unsatisfied condition should stop the queue. See
[Failure policy](../operations/multi-queue-concurrency.md#failure-policy-halting-a-queue-on-a-failed-task)
and the Phase field reference in [Custom Phases](../features/custom-phases.md#phase-definition-reference).

<!-- Source: src/contracts/retry-cap-outcome.ts -->
<!-- Source: src/queue/queue-halt-policy.ts -->

**The workspace-wide concurrency cap is not on this page, because it is not a
`settings.json` key.** The maximum number of Runs that may execute at once — still
defaulting to `1`, still accepted only in `[1, 20]`, still refused rather than clamped
when out of range — is workspace state, set in the Settings page's **Queues** section and
saved through `CMD_SAVE_QUEUE_SETTINGS`. The key schegent.queue.globalConcurrencyCap is
written here without backticks deliberately, on the same rule as the removed
`allowUncontainedBackends` boolean below: a backticked setting key on a reference page is
a control an operator can reach in their settings, and this one is genuinely gone from the
manifest. It was declared there and read by nothing on any scheduling path, so a value
left behind in `settings.json` changes nothing and never did — it is not migrated, and a
workspace that never saved a cap from the Queues section keeps the cap of `1` it already
ran at. See [Multi-queue concurrency](../operations/multi-queue-concurrency.md) for the
operator guidance and
[the parallelism ratification](../architecture/local-queue-parallelism-ratification.md)
for why the memento is the one authority.

<!-- Source: package.json -->
<!-- Source: src/config/settings-schema.ts -->
<!-- Source: src/config/general-settings.ts -->
<!-- Source: src/controller/retry-handler.ts -->
<!-- Source: src/state/workspace-state.ts -->
<!-- Source: src/contracts/sidebar-ipc/queue.ts -->

## Audit, transcripts, and runtime logging

| Setting | Type and accepted values | Default | Scope | Purpose |
|---|---|---|---|---|
| `schegent.audit.rotation.sizeMB` | number, minimum `1` | `5` | resource | Audit-log rotation threshold in MiB. |
| `schegent.audit.rotation.maxAgeDays` | number, minimum `1` | `30` | resource | Age in days after which the active audit log rotates to a new file (`1`–`365`). Rotated archives follow fixed retention limits (up to 10 files or 90 days). |
| `schegent.audit.lossPolicy` | `auto-reanchor`, `degrade`, or `block` | `auto-reanchor` | application | User-only policy governing `history-missing` and intact `history-shorter` checkpoint divergence. `auto-reanchor` (default) records `history-reset` or `checkpoint-reanchored` (`trigger: 'auto'`) in the owner window and resumes tracking without blocking Runs; `degrade` marks `auditCheckpoint` degraded without advancing the checkpoint or blocking Runs; `block` fails closed on `audit` until manual Re-anchor or Reset. Never bypasses `chain-broken`, audit write failures, or unreadable checkpoints. Read strictly from User (`globalValue`) settings; invalid values fail conservatively to `block`. |
| `schegent.logging.verbose` | boolean | `false` | resource | For Claude, additionally writes unredacted debug, stream, and verbose artifacts. Codex and Agy also save their raw output stream unredacted. Changes apply to the next invocation. |
| `schegent.logging.rawTranscriptMode` | `always`, `errors-only`, or `off` | `errors-only` | resource | Raw-transcript policy frozen when a Run begins. Structured audit remains enabled in every mode. |
| `schegent.logging.transportCaptureMode` | `inherit`, `off`, `errors-only`, or `on` | `inherit` | resource | Whether the CLI's own stream lines (transport) are kept, per Run. `inherit` follows `rawTranscriptMode`; `off` keeps nothing; `errors-only` keeps a Run's transport only if it fails or is canceled; `on` keeps all of it. Read per line, so a change applies to a Run in progress. Restricted in untrusted workspaces. Bounds and what leaves when are in the [retention disclosure](../operations/evidence-retention-disclosure.md). |
| `schegent.logging.sessionRetentionMaxAgeDays` | integer, `1`–`3650` | `30` | resource | Age limit for complete, inactive, unredacted session artifacts, for the redacted, bounded failure records in `.schegent/failure-records/`, and for the CLI transport (see `schegent.logging.transportCaptureMode`). Complete inactive-run artifacts and failure records older than this are removed on activation, after terminal runs, when this setting changes, and once an hour in an idle trusted window that owns the workspace; transport records older than this are removed as lines are appended and in that hourly pass, and a legacy shared transport file whose newest record is older than this is removed whole in the hourly pass. The audit log is never pruned by it. |
| `schegent.logging.sessionRetentionMaxBytes` | integer, `1048576`–`10737418240` | `536870912` | resource | Total byte budget for complete, inactive, unredacted session artifacts. |
| `schegent.storage.handoffContentRetentionMaxAgeDays` | integer, `1`–`3650` | `30` | application | Maximum age in days for opted-in unredacted `phase_handoff_records` content payloads in the SQLite store. Active and paused Runs are protected; expired rows keep a metadata-only tombstone (`FR-R9-04`). |
| `schegent.storage.handoffContentRetentionMaxBytes` | integer, `1048576`–`1073741824` | `33554432` | application | Total byte budget (default 32 MiB) for opted-in `phase_handoff_records` content payloads in SQLite. Oldest non-live rows are tombstoned first (`FR-R9-04`). |
| `schegent.storage.backupRetentionMaxAgeDays` | integer, `1`–`3650` | `30` | application | Maximum age in days for unpinned SQLite store backups under `<globalStorage>/sqlite/<scope>/backups/`. Backups marked `pinned: true` in their manifest are exempt (`FR-R9-04`). |
| `schegent.storage.backupRetentionMaxCount` | integer, `1`–`500` | `10` | application | Maximum number of unpinned SQLite store backups kept per workspace. Backups marked `pinned: true` are exempt (`FR-R9-04`). |
| `schegent.storage.backupRetentionMaxBytes` | integer, `67108864`–`21474836480` | `2147483648` | application | Total byte budget (default 2 GiB) for unpinned SQLite store backups per workspace. Backups marked `pinned: true` are exempt (`FR-R9-04`). |
| `schegent.privacy.ephemeralVendorSessions` | boolean | `false` | resource | Opt-in risk-reduction switch requesting vendor CLI no-persistence flags where supported (`claude --no-session-persistence`, suppressing `-c`/`--resume`/pre-phase compaction; `codex exec --ephemeral`; `agy` exposes no equivalent flag at 1.4.12). Read dynamically per invocation (`FR-R9-04`). |
| `schegent.logging.runtimeLogLevel` | `DEBUG`, `INFO`, `WARN`, or `ERROR` | `INFO` | resource | Minimum severity appended to the runtime log; read on each emit. |
| `schegent.logging.runtimeLogFilePath` | string | empty string | resource | Empty resolves to `.schegent/syslog`. Workspace-relative paths are accepted. Absolute paths are accepted only inside the canonical workspace, extension `globalStorage`, or OS temp roots; the home directory is deliberately excluded. Relative traversal is rejected. On POSIX the log and its generations are `0600`, and every existing directory between the allowed root and the file, one you chose included, is narrowed to owner-only; the root itself is never changed. |
| `schegent.logging.runtimeLogMaxBytes` | integer, `65536`–`1073741824` | `5242880` | resource | Active runtime-log size before rotation. |
| `schegent.logging.runtimeLogMaxGenerations` | integer, `0`–`20` | `3` | resource | Number of numbered runtime-log generations retained. |
| `schegent.fatalSignatures` | array of strings | `[]` | resource | Operator-additive stdout/stderr substrings that fail an invocation immediately; code-resident signatures cannot be removed here. |

<!-- Source: package.json -->
<!-- Source: src/audit/audit-log-writer.ts -->
<!-- Source: src/audit/raw-transcript-writer.ts -->
<!-- Source: src/services/session-retention/session-artifact-retention-service.ts -->
<!-- Source: src/lib/runtime-log/runtime-log-path.ts -->
<!-- Source: src/lib/runtime-log/runtime-log-sink.ts -->
<!-- Source: src/activation/backend-wiring.ts -->
<!-- Source: src/lib/fatal-signature-registry.ts -->

Unredacted transcripts and verbose diagnostics can contain prompts, source code, and model output. The two session-retention settings prune only complete inactive-run artifacts; they do not prune the active Run or the structured audit log.

<!-- Source: src/services/session-retention/session-artifact-retention-service.ts -->
<!-- Source: src/audit/raw-transcript-writer.ts -->

## UI, trust, and Claude-specific behavior

| Setting | Type and accepted values | Default | Scope | Purpose |
|---|---|---|---|---|
| `schegent.claude.autoCompactPctOverride` | integer `1`–`100`, or `null` | `null` | resource | When non-null, exports `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` for Claude. |
| `schegent.multiRoot.suppressWarning` | boolean | `false` | window | Suppresses the activation warning that the first folder is Schegent's canonical workspace. |
| `schegent.ui.confirmations.enable` | boolean | `true` | window | Globally enables the sidebar's destructive-action confirmations; which actions those are is declared by the `ActionKey` union in `webview-ui/src/lib/action-copy.ts`. A small always-confirm set is outside this setting's reach and still prompts when it is `false` — the set is `NEVER_SUPPRESSIBLE` in `webview-ui/src/lib/use-confirm.ts`, and each member's reason is recorded beside it. Reset Workspace is confirmed host-side by its Command Palette command, outside this setting's reach by that route too. |
| `schegent.trust.allowCustomPhases` | boolean or `null` | `null` | window | Capability gate for saving custom Phase definitions; Workspace Trust is an upper bound. |
| `schegent.trust.allowCustomRetryConditions` | boolean or `null` | `null` | window | Capability gate for non-default retry-condition expressions; Workspace Trust is an upper bound. |

<!-- Source: package.json -->
<!-- Source: src/lib/auto-compact-override.ts -->
<!-- Source: src/state/multi-root-warning.ts -->
<!-- Source: src/host-services/confirmations-config.ts -->
<!-- Source: webview-ui/src/lib/action-copy.ts -->
<!-- Source: src/host-services/capability-trust-resolver.ts -->

`schegent.claude.autoCompactPctOverride` exports the variable; whether the CLI then compacts anything is the CLI's decision, and there are runs where it does not. The threshold governs a session Claude Code has accepted, so a session already too large to be admitted is refused before the threshold is consulted — on that run the override is exported and never fires. Schegent's own pre-phase compaction is the path that would otherwise bound such a session; when that invocation is refused, the phase starts cold with no prior context, and the audit log records a `warning` carrying `outcome: failure`. The reason code says which of two things happened: `session-too-large-to-compact-fresh-session` means the session was not admitted, refused in seconds with the compaction bound untouched, and no amount of time would have helped; `session-compaction-failed-fresh-session` means the compaction ran and did not finish, which is the case a bound is about. Both leave the phase cold, and starting cold is also what ends the condition — the fresh session the phase opens becomes the next boundary's compaction target, so the refusal is not expected to repeat at every later boundary of the same run. Tuning this value changes when an accepted session is compacted. It is not a bound on how large a session may grow, and a run that ends `clean` may still have begun with the override transported and inert.

Internal session compaction sets the same variable to `1` on its own invocation and does not read this setting; that invocation exists only where the host has already decided to compact, so an operator threshold would defeat it rather than tune it.

<!-- Source: src/controller/phase-runner.ts -->
<!-- Source: src/controller/session-compactor.ts -->

## Evidence privacy profiles

`FR-R3-127`. The evidence store's posture is four settings — `schegent.logging.verbose`,
`schegent.logging.rawTranscriptMode`, `schegent.logging.sessionRetentionMaxAgeDays` and
`schegent.logging.sessionRetentionMaxBytes`. Deriving a safe combination from them one at a time is
the problem the repository audit of 2026-08-27 named, so they are also published as **three named
profiles** in `src/contracts/privacy-profiles.ts`. The Settings page shows which profile the values
on the page are, or `custom` with the fields that differ; one press sets a profile's settings, and
Save writes them together.

| Profile | verbose | rawTranscriptMode | retention age | retention bytes | Who it is for |
|---|---|---|---|---|---|
| `ephemeral` | `false` | `off` | 1 day | 1 MiB | A shared account, a managed endpoint, or a home directory that is backed up or synchronized off the machine. Keeps the least unredacted evidence this product can keep. |
| `diagnostic` | *the shipped default* | *the shipped default* | *the shipped default* | *the shipped default* | A single informed local operator debugging their own Runs on a machine they control. **These are the defaults**, named so that keeping them is a decision rather than an absence of one. |
| `forensic` | `true` | `always` | 365 days | 4 GiB | An incident you expect to investigate later, on a machine whose disk you are willing to treat as holding the material. |

**`diagnostic`'s values are not written here on purpose.** They are read from the shipped defaults, so
a moved default moves the profile rather than leaving a second copy behind — the drift this project has
closed repeatedly. Look them up in the two retention rows above and in
[the retention disclosure](../operations/evidence-retention-disclosure.md), which derives every bound
from the constant that enforces it.

### What a profile does not change

Every profile carries these residuals, and they are stated on the profile rather than once here,
because an operator reads the profile they are choosing:

- **Recovery checkpoints keep unredacted binary Git diffs for 14 days and 256 MiB.** That bound is a
  constant, not a setting, and **no profile changes it** — `FR-R3-012` decided that deliberately,
  because a wrong value is silent data loss in a directory an operator never opens. To reduce it, run
  `Schegent: Delete Run Evidence`.
- **The structured audit log is retained, and is redacted.** A profile decides how much *unredacted*
  evidence is kept; it does not turn evidence off.
- **`.gitignore` keeps evidence out of commits and does nothing about backup, sync, or
  endpoint-management tooling** copying it off the machine. That is the reason to pick `ephemeral` at
  all.
- **A profile is not a permission boundary.** An uncontained backend runs under your local authority
  and can read the evidence store whatever profile is selected (`FR-R3-125`).
- **Backend CLIs write their own session stores under your home directory (`<home>/.claude/`, `<home>/.codex/`, `<home>/.gemini/antigravity/`).** Schegent does not pass `--no-session-persistence` or `exec --ephemeral` because session continuation, retry, compaction and manual resume require persisted backend session IDs (and `agy --help` exposes no no-persistence flag). Schegent's privacy profiles, retention sweeps, `Export Run Evidence` and `Delete Run Evidence` manage `.schegent/` and Schegent's checkpoints only — they never delete, redact or age vendor-owned home-directory files.

`ephemeral` also gives up the thing `diagnostic` exists for: with raw capture `off` and transport capture `off`, a failed Run leaves no transcript or Schegent transport log to diagnose from (though the backend CLI may still retain its own session history under `<home>/`). Under `diagnostic` (`errors-only`), a failed, canceled or paused Run retains an unredacted raw transcript (and a failed or canceled Run retains its redacted transport log, while a paused Run's transport stays in the temp stage), and resuming that same Run to `completed` removes both its promoted raw transcript and its promoted `errors-only` transport log.

Nothing here is encrypted at rest, and that is a recorded decision rather than an omission — see
[the evidence-encryption declination](../architecture/evidence-encryption-declination.md).

## The trust-capability ladder

`schegent.trust.allowCustomPhases` and `schegent.trust.allowCustomRetryConditions` are three-state:
`true`, `false`, or `null` (the declared default, meaning *follow Workspace Trust*). They resolve
against `vscode.workspace.isTrusted` through a four-step ladder, and the rule is **any deny wins** —
an explicit `false` at either scope decides before any `true` is consulted (`FR-R3-108`).

<!-- executable-example: trust-deny-precedence -->

```
| isTrusted | workspace | user      | allowed |
|-----------|-----------|-----------|---------|
| false     | true      | true      | no      |
| true      | (unset)   | (unset)   | yes     |
| true      | false     | true      | no      |
| true      | true      | false     | no      |
| true      | true      | (unset)   | yes     |
| true      | (unset)   | true      | yes     |
| true      | false     | (unset)   | no      |
| true      | (unset)   | false     | no      |
| true      | null      | null      | yes     |
```

These rows are read by `tests/lint/documented-defaults-are-executable.test.ts` and fed through
`resolveCapabilityDecision` in `src/state/capability-trust-decision.ts`. Rows 3 and 4 are the ones
`FR-R3-108` changed: before it, the ladder consulted the workspace scope first, so a repository's
checked-in `true` defeated an operator's explicit `false`. Row 1 is the ceiling — an untrusted
workspace denies regardless of overrides.

## The capability posture setting

`schegent.backend.uncontainedBackends` — array of backend ids, default **`[]`**, `application` scope.

The backends you allow to run with **no OS-enforced bound** on what they can reach, **named one at a
time**. `claude` and `agy` are spawned with `--dangerously-skip-permissions`; `codex` carries a
`workspace-write` sandbox and needs no entry on a platform, architecture and version where that
sandbox is qualified. On any other tuple it is refused like the others until it is named here, and
naming it accepts the unqualified sandbox (FR-R6-F09).

Because `schegent.backend.runner` defaults to `claude`, **a fresh install refuses its first run**
until `claude` is named here or a sandboxed backend is selected (FR-R3-056). Naming a backend is an
explicit acceptance of that authority **for that backend only** — allowing `agy` does not allow
`claude` (FR-R3-125).

There are two ways to name one, and they are the same grant reached from different moments:

- **Before the refusal** — the Settings tab shows each backend's posture on its card and, for a
  backend that has no OS-enforced bound and no grant, an **Allow running unsandboxed…** item in the
  card's actions menu. The confirmation quotes the refusal the enforcement itself would produce
  (FR-R3-144).
- **At the refusal** — the run stops and a modal asks about the backend it just refused, granting
  that backend on acceptance (FR-R3-146).

Both write this setting through the same writer, so a grant made in one place is the grant the other
one reads. Revoking is available from the same menu at any time (**Revoke permission to run
unsandboxed**); it takes effect for the next invocation, not for a run already in flight.

Entries are validated rather than filtered, and neither case throws: an id that is not a backend
names the ids that are. Anything that is not a list of strings grants nothing.

`application`-scoped on purpose: a workspace must not be able to grant itself the right to run an
unbounded agent, and the grant therefore applies to **every workspace you open in this
installation**, not only the one you granted it from.

It is also deliberately **not** one of the keys the general-settings write surface accepts. That
surface is a batched draft-save: several keys go in one transaction, and a value rejected on an
unrelated key takes the whole batch with it. A security grant does not belong in a transaction with
`schegent.logging.verbose`. The Settings control described above therefore writes through its own
confirmed command, which re-reads the current list at write time and changes one backend's entry —
so a Settings tab left open for an hour cannot post a stale list that silently revokes a grant
another window made in the meantime.

**Replaces the removed boolean schegent.backend.allowUncontainedBackends, and the migration fails
closed on purpose.** That old key is written here without backticks deliberately: a backticked
setting key on a reference page is a control an operator can reach, and
`reference-doc-claims.test.ts` refuses one that the manifest does not declare — which is correct, and
this key is genuinely gone. It is read by nothing, so a stale `true` grants nothing:
name the backends you actually want. Reading both keys was considered and rejected — two keys
answering one safety question is the duplicate-authority defect this project has removed repeatedly,
and the fallback branch that mishandles the old boolean is the one that fails *open*.

See [Agent capability posture](../architecture/agent-capability-posture.md),
[Backend containment qualification](../architecture/backend-containment-qualification.md) for what
containment is actually available per backend and platform, and
[Running Schegent on a repository you do not trust](../operations/untrusted-repositories.md) for when
naming a backend here is and is not acceptable.

## ACP agent profile

| Setting | Type and accepted values | Default | Scope | Purpose |
|---|---|---|---|---|
| `schegent.acp.profile` | `auto`, `agy-acp-native`, `claude-acp-bridge`, or `codex-acp-bridge` | `auto` | application | Selects the ACP agent profile. `auto` maps the selected backend (`claude`, `codex`, `agy`) to `claude-acp-bridge`, `codex-acp-bridge` or `agy-acp-native`. Naming a profile that does not match the Run's backend refuses with `acp-profile-mismatch`. The setting does not turn ACP dispatch on or off; dispatch is always on. Application scope keeps repository files from installing or replacing a profile. |

<!-- Source: package.json -->
<!-- Source: src/activation/acp-execution-wiring.ts -->
<!-- Source: src/runner/backend-runner-factory.ts -->

[The ACP runtime guide](../operations/acp-runtime.md) has the profiles and refusals.

## Isolated execution lanes

| Setting | Type and accepted values | Default | Scope | Purpose |
|---|---|---|---|---|
| `schegent.lanes.enabled` | boolean | `false` | resource | Opt-in per-Run isolated Git worktree execution. When `true`, each admitted Run gets its own working tree outside the workspace and is refused with a named reason, not run in the shared checkout, when the repository or capacity prevents it. A worktree is a working-tree boundary, not a permission boundary: hooks, configuration, credentials and the object store stay shared. |
| `schegent.lanes.liveCap` | integer, `1`-`20` | `1` | resource | Most live (`preparing`, `active` or `paused`) lanes allowed at once. |
| `schegent.lanes.provisioningDeadlineSeconds` | integer, `1`-`600` | `120` | resource | Wall-clock deadline in seconds for provisioning one lane. |

<!-- Source: package.json -->
<!-- Source: src/config/settings-schema.ts -->

## Optional telemetry export

Export is off unless `schegent.telemetry.export.enabled` is `true` and the destination is valid. All of these keys are application-scoped, so workspace and folder settings are never read for them. [The export guide](../operations/telemetry-export.md) has the refusal reasons and what is sent.

| Setting | Type and accepted values | Default | Scope | Purpose |
|---|---|---|---|---|
| `schegent.telemetry.export.enabled` | boolean | `false` | application | Opt-in for exporting metadata-only usage observations as OTLP metrics over HTTP. Opens no listener and reads no environment variable. |
| `schegent.telemetry.export.endpoint` | string | empty | application | Destination URL, for example `https://collector.example.com/v1/metrics`. Empty means unset. The URL is used as written; no path is appended. |
| `schegent.telemetry.export.protocol` | `otlp-http-json`, `otlp-http-protobuf`, or `otlp-grpc` | `otlp-http-json` | application | Declared protocol. Only `otlp-http-json` is supported; the other two refuse export and open no fallback channel. |
| `schegent.telemetry.export.allowPlaintextLoopback` | boolean | `false` | application | Allows plaintext `http://` only to a loopback destination (`localhost`, `127.0.0.0/8`, `[::1]`) whose resolved addresses are also loopback at connect time. |
| `schegent.telemetry.export.credentialSecretKey` | string | empty | application | Identifier of a VS Code `SecretStorage` entry sent as the credential header (managed interactively via `schegent.setTelemetryCredential` and `schegent.clearTelemetryCredential`, which rotate or clear the live exporter cache without reloading). Never put a token in a setting. Empty means unauthenticated export. |
| `schegent.telemetry.export.credentialHeaderName` | string | `Authorization` | application | Header that carries the credential when `credentialSecretKey` is set. It must be a valid header token and cannot be a header the transport owns. |
| `schegent.telemetry.export.contentPolicy` | `metadata-only` or `content` | `metadata-only` | application | Content selector. `metadata-only` sends no prompts, responses, tool arguments, transcripts, credentials or paths. `content` is refused with `content-export-unsupported`. Enabling export never changes local transcript retention. |

<!-- Source: package.json -->
<!-- Source: src/contracts/telemetry-export.ts -->
<!-- Source: src/services/telemetry-host/telemetry-host-service.ts -->

## Run request budgets (not configurable)

FR-R3-057. A run request is bounded at validation, **before** it is persisted, frozen, built into a
prompt, or written to stdin. These are fixed constants in
`src/contracts/validators/run-request-budgets.ts`, not settings: they exist so that one local input
cannot amplify into memory, persisted state, stdin volume, tokens and provider cost, and an operator
who could raise them could re-create exactly that.

Every budget counts **UTF-8 bytes**, not characters. A character budget under-counts by up to 4x on
non-ASCII input, which is the wrong direction for a resource bound.

| budget | limit | error code |
|---|---|---|
| one contract input's value | 1 MiB | `input-value-too-large` |
| one supplemental text or instruction item | 1 MiB | `supplemental-value-too-large` |
| one supplemental path | 4096 B (`PATH_MAX`) | `supplemental-value-too-large` |
| one supplemental URL | 2048 B | `supplemental-value-too-large` |
| one output target | 4096 B | `output-target-too-long` |
| number of inputs | 64 | `inputs-count-exceeded` |
| number of supplemental items | 256 | `supplemental-count-exceeded` |
| number of outputs | 64 | `outputs-count-exceeded` |
| **the whole request, summed** | **4 MiB** | `request-bytes-exceeded` |

The aggregate is the one that matters most, because per-field budgets do not compose: 256
supplemental items of 1 MiB each is 256 MiB with every individual field inside its limit.

A violation is reported as a typed `RunRequestFieldError` carrying `limit` and `actual`, alongside
every other failing field — an operator who pasted three oversized inputs learns all three at once.
A rejected request mutates nothing. The same budgets also refuse the payload at the transport
predicate, so a request this large does not reach the code that would report on it.

**Measured ceiling.** A request at exactly the 4 MiB aggregate produces 4,195,498 bytes of prompt
(1.0003x) — the prompt is the request text plus bounded framing. That number is the input to the
per-host memory arithmetic in FR-R3-052.

`schegent.*` settings have their own separate limits, listed above. The one overlap is
`instructions`, which additionally carries the pre-existing character-based
`instructions-too-long` limit shared with queue item descriptions; the aggregate above counts its
bytes regardless.

## Where writes go

The General Settings webview (`CMD_SAVE_GENERAL_SETTINGS`) does not accept arbitrary keys. Its host allowlist covers the 33 scalar settings declared in `KEY_SPECS` (`src/config/general-settings-keys.ts` — including `cli.path`, `codex.path`, `agy.path`, `cli.inheritEnvironment`, `cli.environmentMode`, `cli.environmentAllowlist`, `backend.runner`, `backend.probeTimeoutSeconds`, spend bounds, retry/loop/invocation limits, logging/retention settings, and queue failure policy; see [API and command reference](api-and-cli.md#webview-command-boundary)). The host validates the entire update batch before writing, persists each key at the target its manifest scope requires (`Global` for `application`-scoped keys and `Workspace` for `resource`- and `window`-scoped keys), and rolls back earlier writes at their written layer if a later write fails. Model entries (`CMD_SAVE_MODELS`), uncontained-backend posture grants (`CMD_SET_UNCONTAINED_BACKEND_GRANT`), uncontained native review scanner grants (`schegent.backend.uncontainedScanners`, managed via `schegent.grantNativeReviewScanner` / `schegent.revokeNativeReviewScanner`), host OS sandbox mode (`schegent.backend.osSandboxMode`), queue concurrency cap (`CMD_SAVE_QUEUE_SETTINGS`), trust gates (`schegent.trust.allowCustomPhases`, `schegent.trust.allowCustomRetryConditions`), ACP profile (`schegent.acp.profile`), execution lanes (`schegent.lanes.enabled`, `schegent.lanes.liveCap`, `schegent.lanes.provisioningDeadlineSeconds`), telemetry export (`schegent.telemetry.export.enabled` and sibling export keys), and deprecated read-only aliases use their own owning surfaces or VS Code Settings instead of that general-settings payload.

<!-- Source: src/config/general-settings.ts -->
<!-- Source: src/config/general-settings-keys.ts -->
<!-- Source: src/ui/sidebar/commands/cmd-save-general-settings.ts -->

Values may also be edited through VS Code's normal Settings UI or workspace JSON according to their declared scope. The supported environment-variable surface is documented separately in [System configuration](system-config.md); Schegent does not read a repository `.env` file.

<!-- Source: package.json -->
<!-- Source: src/config/settings-schema.ts -->
