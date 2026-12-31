# Changelog

This file is maintained by hand: neither the version field nor any script can determine which source changes are operator-visible. A release is the manual, local procedure in [`RELEASE.md`](RELEASE.md) (`npm run gate:record`, then `npm run release`).
<!-- Source: package.json -->

## Unreleased — operator-visible changes awaiting the first release

Recorded as they land, so the first release note is assembled from evidence rather than
from memory.

### Security, sandbox, ACP authority, SQLite restore, and Workflow-only UX hardening (2026-12-31)

- **Unconditional Claude `--settings` pinning even under `osSandboxMode: 'off'`.** `claude` ACP launches now write an owner-only (`0600`) pinned settings file (`disableAllHooks: true`, `enableAllProjectMcpServers: false`, credential and capability denies) with `--claude-setting-sources user` and `--claude-disable-slash-commands` (omitted on native review phases) even when the macOS Seatbelt wrapper is off, reducing indirect prompt-injection risk from workspace `.claude/` hooks or MCP servers.
- **Seatbelt Homebrew config denial and proxy-auth enforcement.** macOS `seatbelt-darwin` profiles now also deny reads and writes under `/opt/homebrew/var` and `/opt/homebrew/etc`, host ACP wiring enables `requireProxyAuth: true`, and extension host `deactivate()` awaits `osSandbox.cleanupAll()` after child exit.
- **ACP permission policy location and kind enforcement.** `AcpAuthorityGate` now evaluates bounded `toolCall.locations[].path` against workspace containment and maps `toolCall.kind` (`execute`, `fetch`, `edit`/`delete`/`move`, `read`/`search`/`think`) to declared Phase capabilities (`process-spawn`, `network`, `workspace-write`).
- **Prompt envelope control-header quoting.** Multi-line continuation lines inside `REQUEST INPUTS:` / `SUPPLEMENTAL CONTEXT:` and control-header/delimiter lines inside `OPERATOR INSTRUCTIONS:` are quoted with `>` prefixes to mitigate prompt-boundary spoofing.
- **Single-thread SQLite backup-restore self-deadlock fix.** `executeAttachedRestoreAsync` temporarily lowers the primary connection's `PRAGMA busy_timeout` to `0` while the dedicated restore connection holds `BEGIN IMMEDIATE` across async fences, preventing `5,000 ms` extension-host stalls.
- **Workflow-only `schegent.auto` guidance and operational polish.** `Schegent: Run Autonomous Workflow` now reveals the Schegent view and guides Workflow-only workspaces to Queue **Add work** instead of enqueueing an empty legacy pipeline; multi-root workspace activation warnings now also react to dynamically added workspace folders (`onDidChangeWorkspaceFolders`); OTLP HTTPS transport blocks link-local/cloud-metadata/unspecified/multicast targets; `platform-ps` caps stdout at `64 KiB`; `SECRET_PATTERNS` adds `age`, DigitalOcean, and Linear token redaction.

### Rounds 9–10 operational store, sandbox, workflow-control, and containment milestones (2026-12-07 to 2026-12-31)

- **SQLite Schema v10 (`min_reader_version = 10`) & workspace purge.** Added durable `steps` and `attempts` persistence, `O(1)` `waiterId`-keyed control-ledger waiter diffs, microtask-coalesced ACP `display` observation writes, and the `Schegent: Purge Workspace Store Data` command (`VACUUM`-backed per-workspace store cleanup).
- **Opt-in macOS `seatbelt-darwin` OS sandbox (`schegent.backend.osSandboxMode`).** Added local `darwin/arm64` Seatbelt filesystem/network confinement (`sandbox-exec`), isolated per-Run scratch `HOME`, and loopback proxy containment alongside `schegent.backend.osSandboxMode: 'off'` default.
- **Workflow control, `strict-usd` spend enforcement, and legacy `Pipeline` retirement.** Retired legacy linear `Pipeline` authoring and `src/headless/pipeline-run-api.ts`, added shared quota permits and `strict-usd` accounting, enforced `MAX_YAML_NESTING_DEPTH = 64` in Process-YAML parsing, and relocated `examples/` into packaged VSIX reference assets.

### Default recorded recovery and User policy for audit history loss (250 issue, 2026-12-06)

After `250 issue` made in-place re-anchoring reachable, workspaces whose `.schegent/` folder was cleaned or
recreated still required manual per-workspace re-anchoring before any Run could start.

- **New `application`-scoped User setting `schegent.audit.lossPolicy`** (`'auto-reanchor'` | `'degrade'` |
  `'block'`, default `'auto-reanchor'`). Read strictly from VS Code User settings (`globalValue`), never from
  workspace `.vscode/settings.json`; invalid values fail conservatively to `'block'`.
- **Recorded automatic recovery by default (`auto-reanchor`).** When the trusted owner window finds
  `history-missing` or an intact `history-shorter` chain, it logs a `WARN`, appends a chained `history-reset`
  or `checkpoint-reanchored` row with additive `trigger: 'auto'` provenance and prior checkpoint metadata,
  advances the checkpoint in place without moving or deleting any file, and keeps Runs unblocked. Read-only
  `Schegent: Verify Audit Chain` before that append degrades `auditCheckpoint` rather than failing `audit`.
- **Non-blocking detection (`degrade`) and strict blocking (`block`).** Set `schegent.audit.lossPolicy` to
  `'degrade'` to keep the checkpoint pinned and surface loss via `auditCheckpoint` (`continue-degraded`)
  without blocking Runs, or `'block'` to retain the strict fail-closed posture. When blocked, the
  sidebar health tooltip also names the reason code and recovery command.
- **Hard security floors unchanged.** `chain-broken`, all audit write failures, and unreadable or
  unknown-version checkpoints are never auto-reanchored or bypassed under any policy. Manual
  `Schegent: Re-anchor Audit History Checkpoint` and `Schegent: Reset Audit History Checkpoint` remain
  available.

Compatibility:

- `AUDIT_SCHEMA_VERSION` stays `3`; `trigger?: 'operator' | 'auto'` is additive on `history-reset` and
  `checkpoint-reanchored` (`conditionVersion: 1`). `EXECUTABLE_AUTHORITY_PROPERTIES` grows from 18 to 19
  `application`-scoped User settings.

### A history-loss block names its way back, and the re-anchor is a palette command (250 issue, 2026-12-06)

A workspace whose `.schegent/` was removed, then started a new audit chain, failed every Run on start with
"Resolve the evidence sink and reload the workspace before resuming". A reload re-read the same
`history-shorter` finding, and the only way out the documentation gave was to move the new chain out of
`.schegent/` and reset the checkpoint.

- **The block stays.** A `history-shorter` or `history-missing` finding still fails the audit sink, and a Run
  still stops before its first Phase. Loss detection is unchanged.
- **Every loss surface names the reason code and the one command.** The run-start notice, the
  `structured evidence cannot be relied on` runtime-log warning and the `Schegent: Verify Audit Chain` result
  now name `history-shorter` or `history-missing` and the command that applies, and none advises a reload or
  a move.
- **`Schegent: Re-anchor Audit History Checkpoint` (`schegent.reanchorAuditCheckpoint`) is new in the
  palette.** While any `audit.log*` file is present it accepts the intact chain in place: after a modal
  confirmation it appends one `checkpoint-reanchored` row with the prior checkpoint status and position, sets
  the checkpoint to the verified head and clears the finding. It moves and deletes nothing, refuses a chain
  that is not intact (`chain-broken` stays fail-closed), and is mutating and owner-only. `Schegent: Reset
  Audit History Checkpoint` stays the command when no audit file is present.

Compatibility:

- The untrusted window refuses 41 commands, one more than before. `AUDIT_SCHEMA_VERSION` is unchanged; the
  `checkpoint-reanchored` condition already existed.

### The webview takes the redesign's look, and Settings becomes one page with one Save (webview redesign port, 2026-11-18)

The sidebar and the dashboard are redrawn after the two redesign mockups, one of the product's surfaces and
one of the Workflow builder. Colours still follow the VS Code theme. The main changes in behaviour are below.
The [webview README](webview-ui/README.md) describes the Svelte 5 webview surfaces and where the port departs from the mockups, with its reason.

- **Settings has one Save.** The page header counts the unsaved edits ("N unsaved changes") beside Revert and
  Save, which discard or write every edit on the page, in every section. No row, group or list has a Save or
  Reset of its own any more. A privacy profile now sets its five settings as unsaved edits, where its press
  used to write them at once. Allowing a backend to run unsandboxed still takes effect at once, after its own
  confirmation.
- **Settings shows one section at a time.** A "Settings sections" navigation lists Backends, Runs and retries,
  Queues, Logs and retention, Privacy and evidence, Trust and prompts and Failure signatures, in place of the
  General and Fatal Signatures tabs, and a section with an unsaved edit carries a dot. The rows are labelled
  in plain words, such as "Retry attempts per step" for Retry max attempts, a choice reads in words while the
  setting keeps its stored value, and a row's scope line reads "Applies to: this workspace", "you, all
  workspaces" or "default".
- **Settings can be searched.** "Search settings" in the page header shows, from every section, the settings
  whose label, note, key or description holds every word typed. A search changes only what is on screen: an
  edit it hides is still counted, saved and reverted.
- **The Queue Settings dialog is gone.** The concurrency cap ("Runs at the same time"), the default queue and
  each queue's failure policy ("When a task fails") are rows of the Settings page's Queues section, and save
  with the page. "Queue defaults", beside "New queue" on the queues list, opens that section with focus on the
  page's heading.
- **Each backend is a card.** A card shows the backend's tag ("In use", "Found" or "Not found"), its saved
  path and whether it may run unsandboxed, and the backend last tested shows the result. Details opens the
  path and the backend's settings. A Test whose result contradicts the tag makes the extension scan the
  backends again, so a CLI installed or removed since the last scan takes its tag without a window reload.
- **Failure signatures list your additions first.** "Your additions" is a table with "Add text" under it, and
  "Built in" follows as a read-only list. Where an addition and a built-in entry both match, the match is
  still recorded as built in.
- **Opening a run's details no longer crashes the History page.** The evidence and re-run panels asked the
  host again after each of their own requests until the framework stopped them. A failed row's last error
  could loop the same way. Each now asks once.
- **A connection returns only when its `to` endpoint has `kind: return`.** The Workflow checks used to take a
  connection to a node named `return` as a return when the Workflow declared no such node, and a run then sent
  the arm to that undeclared node. Such a connection is now reported as `unresolved-endpoint`, like any
  connection to an undeclared node. The summary of what publishing would change names a return "(return)",
  whatever node its endpoint still names.
- **The Builder says what a run does not apply, and offers what it does.** A Workflow's "Execution defaults"
  open on "Advisory: saved with the Workflow, not applied when it runs." A Phase that writes Git metadata and
  sets no backend is offered the models of Claude, the backend it runs on, whatever the default backend
  setting says. Unticking "Return from Workflow" now ends the return. A Workflow row in the list shows its
  name, its id and its two badges; its purpose and its ports are in the inspector.
- **The webview's sentences capitalise Phase and Workflow.** A hint, note, empty state, confirmation or error
  writes them as product terms, and a control's caption keeps its words. A sentence the host sends, such as a
  failed Run's cause, keeps the host's words.

### Review gap closure: limits, git calls, evidence and recovery (2026-11-12)

From the 2026-11-12 full repository review. Each item names its review gap (`GC-*`).

- **A repository can only tighten spend, retry and loop limits.** These settings used to take the
  innermost layer, so a repository's `.vscode/settings.json` could raise or clear the operator's spend cap,
  raise the retry or iteration cap, or set `retry.forceContinueOnCap`. The user value (else the default) is
  now the operator's limit. A workspace or folder value replaces it only when it is valid and strictly
  tighter. An ignored value is named in a warning. The idle and wall-clock invocation timeouts follow the same
  rule, and a Phase's authored spend bound applies only where it is tighter than the operator's.
- **Host git calls no longer run the repository's fsmonitor or hooks.** Every git call the extension
  makes passes `core.fsmonitor=false` and an empty hooks path. The checkpoint and mutation-ledger diffs
  also pass `--no-textconv`, so a repository textconv program no longer runs or replaces file content in a
  checkpoint patch. Clean and smudge filters still run.
- **A committed `.schegent/.gitignore` that does not ignore everything is repaired.** The file is
  replaced with the canonical body and a warning is logged, so transcripts and the audit log stay
  uncommitted.
- **Verification checks run under the process-environment policy.** A lane's checks used to inherit
  the whole extension-host environment. They now get the environment `schegent.cli.environmentMode` and
  `schegent.cli.environmentAllowlist` allow, like agent runs. A check that relied on an inherited variable,
  such as `JAVA_HOME`, needs that name on `schegent.cli.environmentAllowlist`.
- **Earlier agent output is labelled as data in the next prompt.** Previous Phase messages and
  carried issues open with a fixed line telling the model to treat them as data, and a line break inside an
  entry cannot open a new prompt section. The prompt composition version is now 2, so prompt identity
  digests differ from earlier builds. The label is advice to the model, not enforcement.
- **More secret formats are redacted from logs:** SendGrid keys, Twilio API key SIDs, PyPI tokens,
  HashiCorp Vault tokens, Azure SAS signatures and Azure Storage account keys.
- **A snapshot the view cannot read is shown, not swallowed.** The sidebar and the dashboard show a
  notice naming the state format and asking for a window reload, instead of freezing on the last state or on
  "Connecting".
- **An older build refuses a newer operational store by name.** Opening a SQLite store whose recorded
  minimum reader version is above this build's fails with `UNSUPPORTED_MIN_READER_VERSION`, naming both
  versions.
- **Bare program names resolve along PATH only on Windows.** On win32 the extension used to hand a
  bare name such as `git` or `claude` to the operating system, which looks in the workspace folder before
  PATH, so a `git.exe` committed to a repository could run in place of the installed one. A bare name is now
  resolved to its absolute path along PATH, trying `.com` and `.exe`, and a relative PATH entry is skipped.
  Lane verification checks are resolved the same way. A CLI installed only as a `.cmd` shim is still not
  found, as before. Untested on a real Windows host.
- **Host coverage floors are close to measured coverage.** The floors are now 84% statements, 81%
  branches, 88% functions and 84% lines, about five points under the 2026-11-12 measurement, and
  `npm run coverage:headroom` (part of `verify:release`) fails when a floor drifts more than five points
  below the measured figure again.
- **A missing webview install is named.** `npm run build:webview` first checks that `webview-ui/`
  dependencies are installed and, when they are not, prints the install command instead of a build error.
- **The settings reference and the services table are held to the code.** The
  architecture, security, settings and file-layout pages now describe the SQLite store, ACP, execution
  lanes and telemetry export. Two lint gates fail when a contributed setting has no row in
  `docs/reference/settings.md`, or a `src/services/` subsystem has no row in `ARCHITECTURE.md`, and in the
  other direction for a stale row.
- **The spend-bound settings state their overshoot.** `schegent.spend.maxUsdPerRun` and
  `schegent.spend.maxTokensPerRun` now say that the bound is checked only when a phase ends, so the phase
  that crosses it runs to completion, one more phase can run when the pause lands late, and a paused Run's
  total ends above the bound.
- **One folder opened two ways uses two databases.** The SQLite store sits under the window's
  `storageUri`, which VS Code keys by how the workspace was opened, so the same folder opened directly and
  through a `.code-workspace` file has two stores. The two windows are never primary at once, but state in
  one store is not in the other. Documented in the file-layout reference; behaviour unchanged.
- **The unit tier runs on Linux, locally.** `npm run verify:linux` runs the install, the build,
  the SBOM, both typechecks, lint, `contracts:check` and `test:host` in a Linux container against a
  commit, as the local replacement for hosted CI. Linux path case-sensitivity in output-target identity is
  now observed there. Linux stays in the `unverified` tier: no extension host, browser or real CLI runs in
  the container. It needs a running Docker daemon and refuses to run while its own files are
  uncommitted. Its first run had two reds from gates that read the workspace envelope; both now hold without it.
  Its fourth run, at `c1fa6239`, exited 0 at every step.
  See the platform observation record.
- **SC-003 measures arithmetic, not `fsync`.** The 100,000-addition exact-total case now runs in one
  outer transaction against the real file store. It took 245 s on macOS and timed out at 600 s in the
  Linux leg, where each of its 101,000 commits reached the disk; it now takes about 34 s on macOS.
- **The editor's Node is recorded at the VS Code floor.** A new extension-host module prints
  the VS Code, Electron and Node versions it runs on and checks that `node:sqlite` opens and writes a
  WAL database there. VS Code 1.107.0 runs the extension on Node 22.21.1. See the Node floor record.
- **A launch configuration debugs one host test file.** `Debug Current Host Test File` in
  `.vscode/launch.json` runs the open file under the debugger. The commit hook stays opt-in.
- **Internal robustness fixes with no setting or command change.** A failed
  workspace-lock heartbeat is logged instead of escaping as an unhandled rejection. Stage 2 wiring runs once
  even when two triggers race, and its listeners are disposed with it. The CLI path accessor refuses an
  unknown backend kind instead of answering with Claude's path. The run driver probes backends whatever
  `NODE_ENV` says, and in the extension a missing probe service fails the Run instead of skipping the probe.
  The ACP authority gate decides window primacy from the verified verdict alone: a session waits for that
  verdict before it registers its scope, and one it cannot get ends the attempt with
  `acp-ownership-unverified` before the prompt is sent. A receipt the gate could not record is now reported.
- **Recovery keeps going after one failure.** One failed recovery step at startup no
  longer skips the steps after it, and one Run that cannot be re-armed no longer strands the queues after
  it. A state write past its deadline no longer blocks writes until a reset: writing resumes when that write
  settles. Failed best-effort side effects (lane settlement, usage accounting and similar) log a warning
  instead of failing silently.
- **A telemetry spool after shutdown no longer rejects unhandled.** A retry-exhausted OTLP batch is
  spooled by a timer nobody awaits, so it could reach the database after the window had closed it. It
  now drops that batch and its file, and any other spool or spool-reconciliation failure logs a
  `telemetry-spool` warning, once, by error class only.

### A failed row can restart its Phase, and a drained Run can open its decision record

- **Restart on a failed row.** A failed row whose Run is still its queue's current Run now shows a restart
  control, labelled "Restart failed phase <phase> of '<task>'". It sends the same Restart the palette command
  `schegent.restartPhase` sends. The host already admitted that Restart for a failed Run, and the row offered no
  way to ask for it. A refusal shows its sentence beside the control. Like the Phase menu's Restart, it asks for
  no confirmation.
- **Open decision record works for drained Runs.** A Run admitted from the queue used to record no feature
  directory, so **Open decision record** refused every such Run as outside the workspace. The clarify Phase of
  `speckit-new-feature` (workflow version 8, `speckit-clarify` version 3) now reports the feature directory
  through its phase-message sidecar. The host accepts only a relative path of plain name segments, at most 256
  characters, and keeps the first one a Run reports. Import and publish the revised example to get it. Work
  queued earlier keeps its frozen plan and still refuses.
- **No Resume during a retry countdown, by decision.** The Phase menu offers **Retry now** during a
  delayed-retry countdown and no Resume, because both would end the same countdown and start the same Phase.
  Resume appears once the Run is paused.

### An older build can preview a current Workflow example as Invalid

A build older than the checkout reads a current example with its own, older rules. The Process Import preview
then marks a Workflow row Invalid, with a list of node-field defects, for a file that the current build accepts
with none. This records what the older build does, what to do about it, and the rule the format follows from now on.

- **A build that predates the unified node keys lists field defects on a valid Workflow.** `examples/` is the
  checkout's copy of the process content, and an installed build is a separate artifact. The node keys `kind`,
  `phaseId` and `workflowId` were added under `schegent/v1` on 2026-11-02, so an older reader finds them unknown.
  Measured with that reader on `speckit-new-feature.workflow.yaml`: 54 field defects (`unknown-field` on `kind`
  and `phaseId`, a `pipelineId` pattern message once per node, and endpoint and start-node lines). The preview
  lists the first twenty and ends "and 34 more not shown"; the twenty shown are all node lines, so the endpoint
  and start-node lines are not shown at all. The 11 Phase rows in the same document classify as valid, and the
  current build reads the whole file with no defects.
- **Install the matching build, then reload the window.** An open window keeps running the build it started
  with until it is reloaded, so a reinstall alone does not change what that window reads. Run Developer: Reload
  Window before importing. [The examples README](examples/README.md) now says this.
- **The Skip reason reads correctly.** A row already in the catalog was reported "as a effective row". The
  article now follows the status: "as a draft row", "as an effective row", "as an invalid row". Which rows are
  skipped is unchanged.

Compatibility:

- Format version: unchanged. `apiVersion` is `schegent/v1`.
- Until the first tagged release that contains the Process YAML exchange: the keys a document kind admits may
  change in place under `schegent/v1`. An older build then lists field defects (`unknown-field`) on a newer
  document, as above, instead of refusing it once.
- From that release on: adding, removing or renaming an admitted key of a document kind needs a new marker,
  `schegent/v2`. An older build then refuses the whole document in one line (`unsupported-version`: "Unsupported
  apiVersion 'schegent/v2'; this build reads schegent/v1"), and that release's notes carry a `Compatibility:`
  entry that says how an existing document is carried over.
  [The process YAML reference](docs/reference/process-yaml.md) states the same rule.
- Tagged builds: none contains the format. The only tag, `v0.1.0`, predates the process-YAML exchange, so no
  tagged build reads it, with either set of node keys.
- The examples: unchanged by this entry, and read with no defects under this checkout.
- Schema versions: none changes with this entry, which changes one webview sentence and documentation.

### Completion tokens without an audit block no longer advance a Phase

A completion token now counts only when it follows a complete audit block, as the prompt asks. A
token printed with no complete block before it, mid-prose, quoted from a file the model read or
echoed from a command, is reported in the Phase's warnings and no longer completes the Phase. Text
that reached the host only as tool output, a stream-json capture holding no model text, is never
read for a token, even after a complete block.

What happens to the turn depends on its shape. Each is what the same output without the token
already got:

- **Exit 0, the process still running when the turn ended:** the Phase reports issues and runs
  another iteration, told to print its audit block and then the token. The Run fails only at the
  iteration cap.
- **The turn settled (the host ended a process that had printed its result):** the Phase is an
  incomplete turn. It is resumed up to twice at once, each time told to end the turn with its
  contract block, and then halts as failed (`incomplete_turn_unresolved`).
- **A non-zero exit, not settled:** the existing delayed retry and its budget.
- **Tool-output text:** reported as in the first case.

Runs already in flight are classified under the new rule at their next invocation. No saved state
is rewritten.

If you want a Phase that completes on a token on its last non-empty line with no audit block, declare
`evidencePolicy: best-effort` or `none` on that Phase. The acceptance is then labelled as a degraded
read. A Phase that declares nothing, or `required`, does not.

A report that fences its audit block, as the constitution requires, no longer draws
`termination token inside a code fence` about the token that follows it: the fence that closes the
block is not counted as opening one around the token. Only the line directly above the block is read
for that: a token the model fences itself still draws the warning, and a fence further up the output
changes nothing, as before. The warning never decided whether the token advanced, so no Phase outcome
changes.

Each Phase attempt's `phase-start` audit row now also records a prompt identity: a digest of the
output-contract text and the task block, or a marker that a stored resume prompt was sent. It holds no
prompt text, and rows written before this release simply have none. See
[the `phase-start.promptIdentity` entry](docs/reference/audit-events.md) for what it covers and what it
does not.

### First-run, install and VSIX instructions corrected

The quickstart now says the first Run on the default backend is refused until you allow it in
`schegent.backend.uncontainedBackends`, a User setting that deleting the walkthrough folder does not
undo, and its rollback removes only the id the walkthrough added; the operator course installs with
`npm ci` and `npm --prefix webview-ui ci` and builds a VSIX locally with `npm run package`, since no
tag or GitHub Release publishes one.

### Credential protection at commit and runtime boundaries

A commit can now be scanned for the bytes it carries, the secret scan detects more, and the redaction of
runtime content covers the shapes it was found to miss. None of this is a guarantee: each control is
best-effort, and the documents say where it stops.

- **A staged scan, and an opt-in hook.** `npm run security:secrets:staged` scans what a commit would carry,
  read from the Git index and not from the working tree, so a secret staged and then edited out of the working
  copy is still found. It judges a renamed or copied file at its new path, never writes the index, and refuses
  rather than passes when it cannot answer; that includes a scanner package that cannot be loaded, which is
  reported by name (`engine-failed`) in the staged scan and in the tree scan. To make `git commit` run it,
  activate the tracked hook once, inside `repo/`, with `git config core.hooksPath scripts/hooks`. Nothing
  installs it for you. `git commit --no-verify` bypasses it, git does not run it for a conflict-free merge, and there is no server-side check, so the tree scan
  in the gate stays the check that covers what was merged.
- **The scan detects more.** A lone AWS access key id and an AWS account id, an Anthropic API key, a JSON web
  token, a password assignment (an unquoted value on an env-style line, or a quoted literal, of at least 8
  characters), and a dotenv file named `.env.<suffix>` other than `.env.example`, `.env.sample` and
  `.env.template`. Test literals the new families reported were rewritten to be built when the test runs. No file or
  directory was added to the exemptions. `SECURITY.md` lists every family and every shape it does not detect,
  including an Azure storage account key (the installed preset does not register its Azure rule). One run on
  2026-11-01 took 38 seconds over 2,933 tracked files; it is a single measurement and not a bound.
- **Runtime redaction covers more, and is called what it is.** The value is removed, and the key stays readable,
  for a password, secret or token key in text (`MY_DB_PASSWORD=`, `db_password=`, a JSON `client_secret`) and for a
  string under such a key in a structured record; the password in `scheme://user:password@host` is removed with the
  scheme, user and host kept; and GitHub `gho_`, `ghu_`, `ghs_` and `ghr_` tokens and `npm_` tokens are added. Four
  documents (the file layout, sessions and logs, glossary and runtime log pages) that said "sanitized" now say
  best-effort secret-pattern redacted, otherwise raw; other pages still use "sanitization" as the name of the
  mechanism, which is what they mean by it.
- **What stays raw.** Ordinary content, file paths and any secret format with no pattern stay in the clear. A keyed
  value shorter than 8 characters in text is not removed. An array or an object under a key that names a secret is
  not replaced as a whole, so a string inside it in a format no pattern knows stays, while a vendor token inside it
  is still removed by pattern. **The process-definition export is written without
  redaction:** its document body does not pass through the redactor, only its audit row does.
- **Redaction is bounded.** Two existing patterns (a JSON web token, and a service-account private key in JSON) cost
  time that grew with the square of a hostile line, about 10 seconds for a 128 Ki line in one case. Both are
  rewritten to linear forms; one sanitize call now takes under 250 ms at the 1 MiB line bound and under 4 seconds for
  a 16 MiB export, checked by a performance test.

### Reproducible release artifacts and qualification

Preparing a release now produces one candidate and one record that names it, and the documents that
describe the release controls say what each control actually checks.

- **`npm run release` builds and checks the candidate itself.** After the preflight it removes every
  existing build output, builds once, generates the SBOM from that build, packages once into
  `.release/`, inspects those exact bytes, and writes `.release/schegent-<version>.release.json`
  beside the candidate. The record names the candidate's SHA-256, the commit, the build mode, the
  advisory evidence it relied on and the gate record. It tags, publishes and uploads nothing, and every
  run says so on its last line. Output is never reused, so a stale or foreign `dist/` cannot become a
  candidate.
- **Release preparation takes two advisory captures.** Pass `--advisory-capture root=<path>` and
  `--advisory-capture webview-ui=<path>`, made by `security:advisory-diff -- capture`. It refuses a
  capture that is incomplete or unavailable, made for a different lockfile than the commit holds,
  from the future, or more than seven days old (seven exactly is accepted). Each finding is listed with
  its advisory id and link, severity, whether the package is in the shipped code, and its disposition;
  a finding without a covering disposition is shown, not refused. Dispositions live in
  `docs/reference/advisory-dispositions.json`, which needs a `rationale` on every entry.
- **The SBOM lists what ships.** The webview's bundled third-party code (the Svelte runtime today) is
  listed as shipping, beside zero declared runtime dependencies, where it used to be listed as
  excluded tooling. The SBOM is checked against the archive, and the smoke package now writes and
  checks its own.
- **Gate records say what they observed.** `npm run gate:record` writes version 3, which adds the Node
  the repository declares beside the one that ran, whether this repository was present, and each
  dependency tree's lockfile digest and install state. A version-2 record is refused with an
  instruction to record again. A difference is printed and carried; it does not refuse a release.
- **An installed build names its commit.** The diagnostics bundle's `host` item now shows the commit,
  whether the tree was dirty, and the build mode, or `unknown` for a build that was not made by the
  project's build. `RELEASE.md` describes how to install the exact candidate and compare.
- **Two pages are new.** The [qualification matrix](docs/reference/qualification-matrix.md) lists six
  platform cells and marks five of them unobserved. The
  [advisory dispositions page](docs/reference/advisory-dispositions.md) describes the list.
- **Descriptions now say what each check does.** The license check verifies three structural facts and
  reads no dependency, the workflow-pin check names its three outcomes, and the performance budgets are
  wall-clock, single-worker and unretried. The held-major review test now tests its 90-day boundary
  exactly, and two stale hold reasons were rewritten. A hold review date still moves only with
  registry evidence.

### Bounded and keyboard-accessible webview

A sidebar left open through a long Run now stays responsive, shows the current state when it is revealed,
works from the keyboard, and renders correctly under the content-security policy the extension ships.

- **A failing projection is logged once.** When a catalog or the trust capabilities cannot be resolved, the
  sanitized runtime log now records the failure once, when it starts, and not again until it recovers. Before,
  the log line itself triggered another refresh that failed and logged again, about ten times a second for as
  long as the failure lasted. A saved Connected Workflow Run that fails its checks and is skipped when state is
  read is named the same way, once for each distinct set of skipped records and not on every refresh. State is
  still refreshed on every real change.
- **The live phase log keeps the newest 500 rows.** A running phase's live tail now shows at most 500 rows:
  the newest 499 entries and one line saying how many earlier entries are not shown. While following, the
  newest entry stays in view. While paused, the pane does not move the view, and the "new entries" count keeps
  counting after the limit is reached. Whether the browser holds a paused reader's place when the limit removes
  rows above it has not been observed in a browser run yet.
- **A hidden sidebar is not sent state, and is updated when it is revealed.** The sidebar no longer receives
  state while it is hidden, and shows the current state as soon as it is revealed. Acknowledgements of your
  commands are unaffected.
- **The Run detail tabs work from the keyboard.** The three tabs are one Tab stop. The arrow keys move between
  them and wrap, Home and End go to the first and the last, and each tab names the panel it controls.
- **"Queue defaults" opens the Settings page from the keyboard.** It is a native button in the Tab order, and
  the page opens on its Queues section with focus on its heading. The Queue Settings dialog this item first
  described, which kept Tab inside it and returned focus when it closed, was removed on 2026-11-18 with the
  webview redesign port (see its entry above).
- **The webview was checked under its real content-security policy.** The sidebar and the dashboard raised no
  violation, and the Builder's thirteen static inline styles, which the policy reported, now come from
  stylesheet classes with the same appearance. The policy also now sets `base-uri` and `form-action` to
  `'none'`, after every form the webview mounts was shown to work under them. Nothing in the policy was
  loosened.
- **Costs are measured, and no broader change is made.** What a snapshot costs the host and the webview,
  how the stored records grow, and the retention options are recorded in
  webview snapshot cost measurements. A per-slice snapshot change is justified by size
  and is left as follow-up work; raw reactive state and list virtualization are not adopted. Nothing is
  deleted.

### Truthful process authoring and safe exchange

Several things the authoring and exchange surfaces said were not what they did. A Workflow condition could be
authored that could never match, the Runs launcher showed settings the Run would not use, a package import
could be refused after half of it had been written, and the catalog writer was described as safer than it was.
This makes each of them say what is true, and closes the gaps behind them.

- **A condition that can never match is refused.** An ordering comparison (`greaterThan`, `lessThan`, and the
  rest) or a comparison against a number or a boolean is now `condition-comparison-unsupported`, because the
  evaluator only compares text. A stored Workflow that uses one shows as invalid and cannot be launched; a Run
  that was already started finishes from its frozen plan. The Builder's operator list offers the four operators
  that can match text (`equals`, `notEquals`, `in`, `exists`), and its condition values are saved as text. Every other Workflow is unaffected.
- **The Runs launcher shows what the Run will use.** For each Phase it shows the backend, the model and effort
  (or "backend default"), and the idle limit, resolved by the host the way execution resolves them, and the Run
  time limit. A Pipeline's authored `executionDefaults` are shown on a separate line labelled advisory and not
  applied: nothing has ever applied them, and the launcher no longer presents them as the settings.
- **Package import validates the whole document before it writes.** One request now carries all the layers, and
  a document with a defect anywhere is refused before any layer is written. If a failure comes part-way, the
  result says which layers were published and which were left as drafts, and nothing is removed. A later import
  does not publish a draft an earlier one left: publish it from the Builder, then inspect the same document
  again for anything still missing.
- **A chosen document is size-checked before it is read.** A file over 1 MiB is refused as too large without its
  contents being read, and a failed read is logged with an error code and no path. Long runs of trailing spaces
  in a document no longer slow the reader down quadratically.
- **A Phase `model` is checked at preview.** A `model` that could not be passed to a backend as its own
  command-line argument (over 128 characters, or not starting with a letter or digit, or outside
  `A-Z a-z 0-9 . _ : / -`) is refused in the plan with the same reason the commit would give, instead of
  previewing clean and failing at the commit.
- **A capability list longer than the four capabilities is refused** as `too-many-members`, before any member is
  looked up. Every such list already held an unknown member or a repeat.
- **Exports quote what the reader would misread.** A sequence item that would read as the start of a key, such
  as the model identifier `ollama:llama3`, is written quoted, and so is a value that opens with a double quote.
  The unquoted form is still refused on import. A document exported by an earlier release that held such an item
  could not be imported and still cannot; re-export it.
- **The catalog writer says what it assumes, and flushes to disk.** Writes through one extension host now run
  one at a time, so two saves of different definitions no longer lose one of them. The writer assumes one
  extension host writes a catalog directory: the primary window. A second process writing the same catalog is
  unsupported, and the last manifest write would win: a definition's pointer update can be lost while its
  version record stays on disk as collectable. Nothing removes that record, and the next save of the
  definition that would create the same version is refused by the store. Catalog writes are flushed to disk on macOS and Linux (each save
  costs about 15 ms more, measured on APFS; the Linux path has not been run on a Linux host). Windows gets the file flush and no
  directory flush. Network mounts and remote workspaces are not claimed: the flush is attempted and nothing
  here observed it honoured. Power loss has not been observed.
- **Two failures now say why.** A catalog that is not writable logs its error code once, and an export that
  fails to write logs a code and no path.

Compatibility:

- Conditions: a Workflow with an ordering operator or a non-text literal in a condition is invalid after this
  release. Edit the condition to compare text, or leave the Run to finish from its frozen plan.
- The Builder: a stored numeric or boolean condition value still loads, and is then reported as above.
- Capabilities: a list over four members was already invalid; only the reason it is reported under is new.
- Quoting: the format version is unchanged (`apiVersion` is `schegent/v1`). The quoted forms were already
  accepted by the reader.
- Package import: no change to the document or the request shape the host accepts.
- The catalog writer: no storage-layout change and no migration. One host store per directory is enforced inside
  the extension host; a second store for the same directory is refused with a warning.
- The barrier: no format change; an older release reads the same files. A save is slower by the figure above.
- Schema versions: `SIDEBAR_IPC_SCHEMA_VERSION` is unchanged at 3, `AUDIT_SCHEMA_VERSION` is unchanged, and the
  process-YAML `apiVersion` is unchanged.

### Controllable evidence capture and lifecycle

What Schegent keeps of a Run, for how long, and how an operator takes it out or removes it were not under
the operator's control, and the exports left no trace. This changes the capture default, makes deletion
complete, audits exports, replaces the account name in audit rows, and adds a bundle for asking for help.

- **CLI transport is per Run, bounded, and chosen.** The shared `.schegent/cli-transport.log` is no longer
  written. Each Run's stream lines go to `.schegent/sessions/<runId>/transport.log`, kept according to the new
  `schegent.logging.transportCaptureMode` (`inherit`, `off`, `errors-only`, `on`; the default `inherit`
  follows the raw transcript mode, so `errors-only` keeps only a failed or canceled Run's lines). A file is at
  most 5 MiB and the workspace total 20 MiB; an `errors-only` Run waits in a stage in the OS temp area
  until it ends. Files an earlier release left expire whole at the session retention age. The privacy
  profiles set the mode and say so.
- **Delete Run Evidence now removes directories and the checkpoint.** It removes the Run's session directory
  (it used to leave the emptied directories), its failure records and its private recovery checkpoint, for a
  finished Run whose evidence is in this workspace. It keeps the shared audit log, the runtime log, the
  metrics rollup, Run history and any legacy transport file, and says so and when the legacy file ages out.
- **Exports are owner-only and audited.** Export Run Evidence and Export Metadata-Only Audit now record one
  `evidence-exported` row (a count, never a path), refuse a destination that is not a local file or that
  resolves into `.schegent/`, start their dialogs in your home directory and write `0600`. They are now
  mutating, owner-only commands, so an untrusted window or one that does not own the workspace refuses them;
  earlier releases had left them read-only.
- **Audit rows carry a pseudonym, not your account name.** New rows carry a random `pseudonym-` label kept in
  the extension's private workspace storage; `Schegent: Reset Operator Pseudonym` replaces it and records
  that it did, without either value. Older rows and stored overrides may still hold an OS username and are
  not rewritten. An audit file's age is now measured from its oldest usable row, so an existing log whose oldest
  row is older than `schegent.audit.rotation.maxAgeDays` rotates at the first append after you upgrade (its rows
  are kept, in an archive).
- **A diagnostics bundle for asking for help.** `Schegent: Create Diagnostics Bundle` builds one JSON file for
  one Run you pick, up to 10 MiB, showing every included and omitted item first. Raw conversation (the
  transcript, the transport and the verbose diagnostics) is left out unless you include it after a warning.
- **An hourly retention pass, Run context in the runtime log, and a complete inventory.** An idle owner window
  now removes expired inactive evidence once an hour; runtime-log lines for a Run carry its `runId` and
  `phase` (not yet the backend runners' own lines); and the retention disclosure lists every store with its
  bounds, how it is swept and what Delete and Export do with it. It also now says that the CLI sends the
  conversation to the model vendor whatever these settings say.

### Audit continuity and loss detection

The audit log's hash chain could be broken by nothing but ordinary operation, and could not notice the
end of the log being removed. This closes both, and says plainly what it still cannot see.

- **Both legacy transitions verify.** A history whose first chained row links to `genesis` after legacy
  rows, and one whose first row links to the last legacy row, both verify, and a retention prune of the
  transition is accounted for (a version 2 cut record). Verification reports which form it found and how
  many legacy rows retention removed. One history still fails: a prune of that transition recorded by an
  older release (a version 1 cut record) names a digest no retained byte produces, so it is reported as
  `broken-link` at that cut and the audit sink fails until the history is moved aside
  ([audit chain verification](docs/user/security-privacy-and-storage.md)).
- **A rejected append no longer forks the chain, and audit health recovers.** Each row links to the last
  row that landed, computed inside the serialized write step, so a refused, torn or queued write is never a
  predecessor. The audit sink is healthy again once an append lands; a broken link or a loss finding is
  not cleared by that. Permission refusal now reads as `permission-denied`, not `io-error`, and every
  rejected entry produces exactly one notice.
- **Damaged tails are diagnosed.** The owner reads the log's last line as bytes before it links. A final
  line that is not valid JSON is kept exactly as found, terminated, and followed by an
  `audit-integrity-condition` row naming it by file, line, length and digest. Verification reports it as
  diagnosed damage, recorded and not repaired, and it does not fail the audit sink.
- **Only the owner window writes, and nine palette commands are refused elsewhere.** The writer asks the
  workspace lock inside every step, so a window that does not own the workspace records nothing and notices
  each refusal. Nine commands that start or record work (`startQueue`, `restartCanceledTask`, `cancel`,
  `reset`, `pausePhase`, `resumePhase`, `restartPhase`, `deleteRunEvidence`, and the new reset below)
  refuse there, after the trust check, with the existing palette warning.
- **Untrusted activation changes nothing.** Constructing the audit writer is read-only. Archive
  maintenance (prune, narrow, cut record) runs once, after trust, in the owner window.
- **A head checkpoint, seven loss states and a reset command.** A small file in the extension's per-user
  storage, outside the workspace, records the digest and position of the newest landed row. `Schegent:
  Verify Audit Chain` reads the history against it and reports a history that is shorter than it was or
  missing, with the counts; both fail the audit sink. `Schegent: Reset Audit History Checkpoint` retires
  it after a deliberate removal, refuses while any audit file is present, and never deletes or moves
  evidence. `npm run audit:verify` cannot read the checkpoint and says so on every run. This reduces
  undetected loss. It does not stop the same OS user from editing both stores, and it says nothing about
  rows written after the checkpoint.

Compatibility:

- `AUDIT_SCHEMA_VERSION` is unchanged at 3.
- One new event type, `audit-integrity-condition`, with two versioned conditions. An older release preserves
  the row.
- A version 2 cut record is read by an older verifier as a no-op cut, so a form A history still verifies there.
- An older release reads a diagnosed damaged line as `malformed`, which is conservative.
- The checkpoint is new, with no migration of existing data: a workspace with history and no checkpoint
  starts one at the owner's first append, and loss before that is not checked.

### Advisory comparison against an explicit baseline, report-only

A candidate with dependency advisories is not necessarily one that made things worse, and
`npm run security:audit` cannot say which. `npm run security:advisory-diff` now compares a candidate
commit's advisories with those of an explicit base commit, for both npm trees, and reports which are
introduced, worsened, uncertain, pre-existing or resolved. It is a three-step, operator-run command:
`base` prints the base, `capture` audits one tree at one commit and is the only step that contacts the
registry, and `compare` reads the captures offline and prints the report.

- Report-only. It is not part of `npm run gate` or any verify tier, the release or the package, no Phase
  or pipeline runs it, it exits 0 whatever it finds, and it is neither a waiver nor permission to
  integrate. `npm run security:audit` is unchanged and still fails when it finds an advisory.
- An incomplete comparison never reads as clean: a missing, stale, mismatched or failed capture, a base
  that cannot be chosen, or captures that are not comparable is reported with its reason, and the counts
  are stated as not determined rather than zero.
- A disposition list, when one is named, is shown beside each finding and never changes a class or a count.
- `semver` 7.7.4, already resolved in the lockfile, is now declared as a development dependency. Nothing
  new is installed.
- No setting, event, status, field or schema version changed, and there is no migration.

### Skip is refused on a failed run, and the refusal is shown

If a run failed while Skip's confirmation was open, confirming revived the run: its failed task went
back to running, which lifted its queue's halt, and no operator had chosen that. Skip of a failed run
is now refused as `run-failed`. Nothing about the run, its task or the queue changes, and the queue
stays halted on the failed task. The exits for a failed task are Retry, Mark completed and Remove.

- A Skip names the run the operator confirmed. If the queue holds another run by the time the message
  arrives, it is refused as `no-run-in-flight` instead of being applied to the new run, and a Skip
  message without a run id is refused at the boundary.
- On a failed task's view, the disabled Skip control says why, in the sentence its refusal uses: "A
  failed task cannot be skipped: retry it, mark it completed, or remove it." A refused Skip now shows
  its reason beside the control, as Pause, Resume and Restart do.
- If the run fails after the Skip was applied, the Skip is still reported accepted: the skipped phase
  stays skipped, and nothing is revived, resumed or scheduled. Retry resumes the run with that override
  in force.
- Skip of a running or paused phase is unchanged.
- No setting, event, status, field or schema version changed, and there is no migration.

### Finalize commits only the feature's paths, and a new `integrate` Phase moves target branches without touching a checkout

The shipped `finalize` committed everything in the checkout, so another feature's half-done work went
into this feature's commit, and it merged by switching to `develop` in a checkout that other sessions
share. Finalization is now two Phases. `finalize` verifies, repairs and commits only this feature's
paths, in each repository a workspace declares. A new last Phase, `integrate`, merges the committed
work into each repository's target branch without switching, checking out or otherwise touching any
checkout, and reports how far it got.

- A changed path is owned, unrelated or ambiguous. An ambiguous path (claimed by two features, partially
  staged, a file that mixes changes, a rename with one side not owned, or claimed by none) is a
  `[needs-decision]` hand-off: never committed, and it withholds integration in every repository. That
  a path changed never makes it owned.
- `integrate` computes each merge with `git merge-tree --write-tree` (Git 2.38 or later), writes it
  with `git commit-tree`, and moves the target ref only by `git update-ref` with the old value, so a
  target that moved is not overwritten. It refuses, before any ref moves, a detached `HEAD`, a target
  that is not a local branch, a target checked out in another worktree, a conflict, and a Git that
  cannot merge without a working tree. It never fetches, pushes, resets, stashes or switches a branch.
- The guard is kept: every check green in every repository it integrates, and no
  `Status: needs-maintainer` decision. `integrate` runs each check set itself, so the checks run twice
  per feature. It also compares the `HEAD`s the workspace root records with the actual ones.
- It reports `Finalization record:` with one of four states (`integrated`, `partially integrated`,
  `committed, not integrated`, `nothing committed`) and one bullet per repository. After a partial
  integration the record holds the command that restores each ref that moved, and never runs it. Only
  `integrated` ends in `CLEAR`.
- Resuming a halted Run now runs `integrate` again, not `finalize`'s repair loop. Commit a fix you made
  by hand before resuming.
- Each changed or new definition has a version: `finalize` 5, `integrate` 1, and the pipeline
  `speckit-new-feature` 6. Version 6 is the first revision that adds a Phase: an import plans
  `integrate` as an **Import** row, and you publish `integrate`, `finalize` and then the pipeline. The
  steps are in
  [process YAML reference](docs/reference/process-yaml.md);
  the behavior is in
  [process YAML reference](docs/reference/process-yaml.md).
- No setting, event, field, schema version or host behavior changed, and there is no migration. Runs
  already created keep the text they were created with, and an item composed before the publish still
  merges the old way.

### The two review Phases read the repositories a workspace declares

`speckit-code-review` and `speckit-security-review` chose their repository by layout: `repo/` beside
`specs/`, otherwise the workspace root. In a workspace whose code lives in linked repositories that
picked the planning root, so a review could read an envelope diff with no source changes and report
nothing wrong. They now read the repositories a workspace declares, report them first under
`Review scope:`, and treat a scope they cannot resolve as a finding.

- A workspace owner declares the repositories in a section headed `## Implementation repositories`
  in the workspace root's `AGENTS.md`: one bullet per repository, in inline code, with an optional
  `(base: <ref>)` that defaults to `develop`. A declaration is the only source of targets; `CLAUDE.md`,
  plan files and agent memory never choose one. The three layouts, the entry form and what a linked
  repository the declaration omits does are in
  [process YAML reference](docs/reference/process-yaml.md).
- A workspace without a declaration keeps today's target in both supported layouts: the workspace
  root for a standalone repository, and `repo/` for the envelope, including a `repo/` that is a linked
  worktree. A planning root with linked repositories needs the declaration.
- An unresolved scope is a counted finding, tagged `[needs-decision]`: a declared path that does not
  exist, is outside the workspace, is not a repository top level or has no base, or a declaration that
  is broken. The review never reports clear while one stands, so the Phase retries to its iteration
  cap, or to the unchanged-metrics stop when `schegent.loop.maxUnchangedComparisons` is set. The
  remedy is the declaration.
- Each changed Phase is a new version: `speckit-code-review` 3, `speckit-security-review` 3, and the
  pipeline `speckit-new-feature` 5. An import skips ids a catalog already holds, so an existing
  catalog gets the new text by publishing the two Phases and composing queued items again; the steps
  are in
  [process YAML reference](docs/reference/process-yaml.md).
- No setting, event, field, schema version or host behavior changed, and there is no migration. Runs
  already created keep the text they were created with.

### A retry loop can fail early when its judged figures stop changing, off by default

A loop whose retry condition stayed true and whose figures did not move ran to its iteration cap, one
invocation after another. `schegent.loop.maxUnchangedComparisons` lets an operator fail it sooner. It
ships at `0`, which is off, so no existing run changes on upgrade.

- Set to a value from `1` to `49`, it fails a retry loop after that many consecutive comparisons in which
  the figures its retry condition reads did not change, below the iteration cap. `2` is a suggested
  starting value, not a default. A value outside the range is read as `0`. It applies only where the
  phase's cap outcome is to fail, and never at or past the cap.
- The failed run carries a new cause, `judged_metrics_unchanged`, labelled "Judged metrics unchanged",
  and a notice that says the figures were unchanged and that work the condition does not measure may
  still have happened. It advises resolving what blocks the condition first, and then names "Schegent:
  Resume Paused or Failed Workflow", which runs the phase again at the same iteration with the
  iterations left up to the cap. The cause is on the failed run, its `task-execution-ended` event, the
  metrics rollup, the failure record and History.
- The per-run limits view gains an "Unchanged-metrics stop" row: the value, the layer that set it, and
  whether it applies to the current phase. It reads "not applied" when the phase has no retry condition
  or continues at its cap.
- What it does not do: it adds no status, no audit event type and no `phase-end` cause; it never resumes
  a run by itself; it does not reset the cap; and it does not claim that no work happened. A figure the
  condition does not name, or a change to the working tree, does not reset the count.
- The settings reference, the retry contract's new section "Stopping a loop whose judged metrics stop
  changing" and the closed list of ten causes are in
  [workflows and use cases](docs/user/workflows-and-use-cases.md).

### Removing a row records whether the operator attested it, and a report counts how failed rows were resolved

After an attested row was removed, its audit line said `priorStatus: completed` and nothing more, so
it read as a normal completion. And nothing counted which exit a failed row took. Both are now
recorded, and neither changes what any queue, run or row does.

- Removing a row now writes `completionProvenance` on its `task-removed` audit line: `operator-attested`
  when the operator had marked the row completed, `null` otherwise. A line written before this change
  has no such field, and reads as "provenance not recorded", never as attested.
- "Schegent: Report Failed-Row Exits" counts how each failed row was resolved, by failure cause: resumed,
  started fresh, removed, attested, still failed and the other exits, with an unknown count and its
  reasons beside them. It opens an unsaved Markdown document, writes nothing, works in an untrusted
  window, and states what it cannot see: why a queue ran on under the `continue` policy, rows removed by
  Clear Failed or Clear Done, and why an operator chose an exit.
- It is the evidence for a decision, not the decision: no status, button or event was added, and the
  decision record stays pending.
- How to read the report is in
  [security, privacy, and storage](docs/user/security-privacy-and-storage.md).

### A failed run records its cause and says what to do next

A run that failed at its iteration cap told the operator to run "Schegent: Resume" to retry,
and a resume gave the phase one more attempt that failed the same way. Every failed run now carries
one cause from a closed list of nine, and each failure shows a notice built for that cause.

- The cause is on the failed run, on its `task-execution-ended` audit event and on its metrics rollup
  record. The rollup record is now version 2; version 1 records are still read, and cumulative totals are
  unchanged. A run that failed before this change reads as "Cause not recorded".
- The notices say what stopped and which action is worth taking, by its exact title. A cap failure says
  that "Schegent: Resume Paused or Failed Workflow" gives the phase one more attempt and that it fails the
  same way unless the blocker is resolved first, and names "Mark '…' as completed" for work finished by
  hand. A last-phase failure says to fix the open issues first. No notice offers a button that does not
  exist, and none carries agent output.
- History's run detail shows a failed run's cause as `{label} ({code})`.
- The `schegent.loop.maxIterations` description and the settings reference now say it bounds every phase
  that has a retry condition, and that the run fails at the cap unless the phase or
  `schegent.retry.forceContinueOnCap` says to continue. No behavior changed.
- The metadata-only audit export carries `failureCause`, value-checked against the nine codes.
- The new cause table, and how Resume, Retry and Restart differ, are in
  [workflows and use cases](docs/user/workflows-and-use-cases.md).

### The shipped new-feature pipeline decides, sets aside or reports instead of asking (version 3, 2026-10-28)

An unattended run has nobody to answer a question, and runs of this pipeline have stopped
on one. `speckit-implement` reported a task as needing a maintainer decision, went on
counting it in `pending_tasks`, and re-ran to its iteration cap. `finalize` left failing
dependency-audit checks alone because a lockfile bump was "outside this task" and "needs
your approval". `examples/speckit-new-feature.pipeline.yaml` is now version 3, and both
Phases say what they may settle alone, what they must set aside and what they must report.

- `speckit-implement` ranks the sources it settles a conflict by and records each decision
  in `<feature_dir>/decisions.md`. A task only a maintainer can answer is set aside as
  *blocked* (`Status: needs-maintainer`); a task only a person can finish is a *hand-off*.
  Neither counts toward `pending_tasks`. The Phase gains the metrics `blocked_tasks` and
  `user_run_tasks`, and its loop condition is still `pending_tasks > 0`.
- A task is a hand-off in three cases and no other: its own line carries the `USER-RUN`
  marker (outside inline code); its own line names a person's approval as the condition; or
  every other step is done and the only one left is pushing, opening or merging a pull
  request, watching CI or deploying outside the repository. A task with any implementation
  still undone stays pending, so difficulty, size and a failing test never make a hand-off.
  `speckit-implement` lists each open hand-off with its basis under
  `Hand-off tasks (for the user):`, outside `Remaining issues:`, and reports CLEAR when only
  hand-offs remain.
- `speckit-tasks` now writes the label `[USER-RUN]`, and only on work that needs a person:
  pushing, opening or merging a pull request, watching CI, deploying outside the repository,
  an explicit approval, or work that cannot start until one of those has happened. It splits
  a line that mixes headless work with a person's step, marks only the tasks the skill wrote
  and adds none of its own. `speckit-implement` never adds, removes or edits a marker.
- `finalize` may fix a failing dependency-audit check without asking: a patch or minor bump
  of at most three packages, whose advisory is in a dependency the feature did not change,
  in a `fix(deps)` commit of its own that is reverted if it turns a green check red. A major
  bump, a forced update, an overrides entry and any change to an audit's threshold or
  ignore list stay outside that authority. It merges to `develop` only when every check is
  green and no decision waits on a maintainer.

<!-- Source: examples/speckit-new-feature.workflow.yaml -->

**Who is affected**: anyone who runs the shipped pipeline, and whoever maintains a catalog
that holds an earlier copy of it.

**What you may need to do**: nothing for a fresh install. A catalog that already holds
`speckit-tasks`, `speckit-implement`, `finalize` or the pipeline `speckit-new-feature` keeps
its copy, because an import never overwrites an existing id: save a draft of each
changed definition with the new text and publish it. "Bring an existing catalog to a revised
example" in `docs/reference/process-yaml.md` gives the steps, and says what happens to items
already queued and to Runs already started.

**What happens to Runs you already have**: nothing. A Run keeps the pipeline snapshot it
was created with.

**What you gain, and what you do not**: a blocked task or an out-of-authority advisory no
longer loops the Phase to its cap or waits for an approval nobody can give. The Phase
reports it, and the Run ends at its last Phase with `Remaining issues:` listing what a
maintainer must decide. This reduces the risk of a stalled run; it does not remove it. The
authority is prose the backend follows, and the host does not enforce it.

### A window that loses the primacy election keeps contesting (2026-09-12)

Exactly one VS Code window per workspace drives Runs. That window used to be chosen once,
at activation, and a window that lost stayed passive for the rest of its life. When the
window holding primacy exited *without* releasing its lease — a crash, a force quit, a
machine suspended — the record it left behind still reads as live for fifteen seconds, so
a replacement window opened inside that span lost the election correctly and then never
asked again. The reported instance sat for 6h28m with persisted Runs untouched, and the
only recovery was restarting VS Code. A window now contests on every heartbeat until it
wins, and installs its recovery producers at the moment it wins rather than only at
activation.

**Who is affected**: anyone who opens more than one VS Code window on the same workspace,
and anyone whose primary window has ever exited uncleanly.

**What you may need to do**: nothing.

**The accepted consequence — closing the primary window hands the workspace to the
survivor.** With two windows open on one workspace, the second begins driving persisted
Runs within roughly 15–20 seconds of the first ceasing to beat: the fifteen-second
staleness threshold, rounded up to the next five-second heartbeat. This is the intended
behaviour rather than a side effect of the fix. The alternative considered was to contest
only while a Run is pending, and it was rejected because it makes takeover depend on state
the losing window cannot see. Operator decision, 2026-09-12: always contest. There is no
setting that pins a window as non-driving — primacy is a property of the workspace lease,
not a per-window rank.

**What happens to Runs you already have**: nothing changes on disk, and a takeover cannot
double-drive a Run. The resume path claims the queue's execution lease before it marks
anything in flight, so a window that gains primacy while another is still
executing declines rather than spawning a second process.

**What you gain**: a crashed or force-quit host no longer strands every persisted Run on
that workspace until somebody notices and restarts VS Code.

### BREAKING — a Phase is judged on its exit status by default

A Phase that declares nothing used to advance on the model's own report of its work. It
is now judged on its process's exit status, and a clean termination token cannot
override a non-zero exit or a timeout.

**Who is affected**: any Phase whose `sideEffects` is other than `none` — and because
`sideEffects` resolves to `workspace` when omitted, that is most Phases. A Phase
declaring `sideEffects: none` is unchanged.

**What you may need to do**: a Phase that legitimately exits non-zero (a linter used as
a probe, a diff check) now stops the Run. Add `hostVerification: model-token` to that
Phase's spec to keep the old behaviour. Nothing else is required.

**What happens to Runs you already have**: nothing. Persisted plan snapshots are
migrated (state schema 13 → 14) carrying the verdict basis they were frozen under, so
an existing Run keeps the meaning it was approved with.

**What you gain**: a failed build, a failed test run or a crashed tool can no longer
report success, and every completed Run's evidence names which basis judged each Phase
(`phase-end.verdictBasis`).

**Shipped documents affected, swept rather than left to discovery**: both example
pipelines — `examples/speckit-new-feature.pipeline.yaml` (nine Phases; six make a
verifiable claim) and `examples/speckit-bugfix.pipeline.yaml` (five Phases) — now write
`hostVerification: exit-code` out explicitly. They would resolve to it anyway; an
example is what an operator copies, so it should say what judges each Phase rather than
let it be inherited invisibly. `examples/model-catalog.yaml` declares no Phases and is
unaffected. No other pipeline or phase document ships in the tree.

Full reasoning: [`docs/developer/architecture.md`](docs/developer/architecture.md).

### A failed Run keeps a bounded failure record

- **A record that Remove does not delete.** When a Run fails, Schegent writes one redacted,
  path-free file of at most 32 KiB to `.schegent/failure-records/`, naming the failure cause, the
  phase context and up to 20 issue summaries the agent reported as still open. Remove deletes a
  row's session directory and raw transcript and leaves the record; a Run's Delete Evidence removes
  it, and the Run's evidence export includes it.
- **"Show last error" shows it.** The row's region now lists the cause, the phase and iteration, the
  issues with the agent's own labels, and the last metrics, and says so plainly when the record was
  removed by retention, is unavailable or could not be read.
- **The age setting now covers it.** `schegent.logging.sessionRetentionMaxAgeDays` ages failure
  records out with the session artifacts, and at most the newest 200 records per workspace are kept.
  `schegent.logging.sessionRetentionMaxBytes` does not apply to them.
- **Five phases ask for issue tags.** In the new-feature example (version 4), `speckit-analyze`,
  `speckit-implement`, `speckit-code-review`, `speckit-security-review` and `finalize` ask the agent
  to start each bullet under `Remaining issues:` with `[regression]`, `[pre-existing]`,
  `[environment]`, `[needs-approval]` or `[needs-decision]`, or no tag when none fits. The tags are
  the agent's labels: Schegent records them and does not check them, and no decision depends on
  one. An existing catalog reaches the new text by publishing each changed definition, as
  [process YAML reference](docs/reference/process-yaml.md)
  describes; a Run already started keeps the text it began with.
- **The two notices that named no action now point at the panel.** When a record was written, the
  `cap_exhausted` and `last_phase_issues_remain` failure notices end with the sentence
  `"Show last error" lists what was open.`; when none was written they read as before.

No audit event, field or schema version changed, and nothing about halts, counters, the iteration cap
or a Run's status changed. There is no migration. Rolling back leaves the records on disk: delete
`.schegent/failure-records/` by hand if you want them gone.

When adding an entry, name the affected command, setting, workflow, state transition or persisted
artifact exactly as it appears in the product, and state upgrade or rollback limits explicitly. Do
not infer a historical change list from the current code snapshot alone.

For each entry, name the affected command, setting, workflow, state transition, or persisted artifact exactly as it appears in the product. State upgrade or rollback limits explicitly. Do not infer a historical change list from the current code snapshot alone.
<!-- Source: src/contracts/state-schema.ts -->
<!-- Source: src/contracts/failure-record.ts -->
<!-- Source: src/services/failure-notice.ts -->
<!-- Source: examples/speckit-new-feature.workflow.yaml -->

## First release pending — 2026-08-26

**No release has shipped, and this is a dated statement rather than an empty section**. `release.yml` never ran: no `v*` tag was ever pushed, and the workflow
itself was deleted on 2026-08-26 when Actions were retired by operator decision
([terminal record](docs/reference/qualification-matrix.md)). So there are no operator-visible
changes to record because there has been no version for an operator to be visible to.

**Owner**: the repository operator, who is the only party who can cut a release.

**What must happen before the first entry exists**: a release goes out through the local path —
`npm run gate:record` then `npm run release`, which refuses unless a recorded gate PASS names
`HEAD` over a clean tree ([`RELEASE.md` §2a](RELEASE.md)). At that point this section is
replaced by a `## v<version>` heading with evidence-backed additions, changes, fixes, removals,
migration effects and security notes.

**Two limits worth stating now rather than discovering at release time**: the local path emits
**no provenance attestation, no GitHub Release and no `SHA256SUMS` file** — those were `release.yml`'s,
and they went with it (it does write the SBOM into the VSIX, and a local release record that names the
candidate's SHA-256, which a recipient has to be handed; see the "No longer happens" table in
[`RELEASE.md`](RELEASE.md)); and verification is single-platform, single-machine, permanently,
since the three-OS matrix is gone.
