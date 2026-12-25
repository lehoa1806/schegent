# Backend containment qualification — what is actually available, per backend and per platform

**Qualified**: 2026-08-27 · **Item**: `FR-R3-125` (T1469) · **Spec**: `specs/161-contained-backend-execution`
**Status**: Accepted. Re-qualify on any backend CLI major version, or on gaining a second platform.

This record answers one question: for each backend × platform cell, what is the **strongest
OS-enforced boundary actually available**, and how was that determined? It exists because
`schegent.backend.uncontainedBackends` asks an operator to accept the absence of a boundary, and an
operator cannot weigh that without knowing what the alternative would have been.

**What "contained" means here, unchanged from `FR-R3-056`:** the **operating system**, not a prompt
and not the model's own harness, decides what the process can reach. A tool allowlist the model
applies to itself is not containment, however well it works.

<!-- Source: src/services/backend-containment-policy.ts -->
<!-- Source: docs/architecture/agent-capability-posture.md -->
<!-- Source: docs/operations/untrusted-repositories.md -->

## 1. The evidence, and its limit — read this before the matrix

Every cell below was determined by **invoking the installed CLI's own `--help`** on the cycle host
and reading what it declares about its own option surface, plus checking for the presence of the
platform's sandbox binary. No live model invocation was made: the audit of 2026-08-27 did not run the
live backend canary, and this cycle did not either.

That bounds what the matrix can claim, precisely:

- **A flag's existence is verified.** If this record says a CLI has a sandbox option, that was read
  from the CLI's own help at the stated version.
- **A flag's *enforcement* is not**, except where the CLI itself names the mechanism. `codex`'s help
  says its sandbox runs commands *"under seatbelt"*, which names macOS Seatbelt; that is the CLI
  declaring its own mechanism, and it is recorded as such. Nothing else here is an enforcement claim.
- **No cell is inferred from another platform.** Windows and Linux are unverified in every cell,
  because neither is available on the cycle host. This is the declaration
  [`FR-R3-115`](../../../docs/features/round_3/DONE_115_FR-R3-115_multi_platform_evidence_without_a_remote_gate.md)
  made rather than the inference it refused to make.

## 2. The cycle host

| | |
|---|---|
| Platform | Darwin arm64, macOS 26.6.2, 10 cores |
| `claude` | 2.1.247 (Claude Code) |
| `codex` | codex-cli 0.149.0 |
| `agy` | 1.1.22 |
| Platform sandbox binary | `/usr/bin/sandbox-exec` present |
| Execution repo | `2b1736d0` on `develop`, product version `0.2.0` |

**These versions are from 2026-08-27 and are not re-dated.** Sections 7 and 8 carry the versions captured
at `FR-R4-F06`'s implement, on 2026-10-31, by `scripts/capture-backend-help.mjs`: `claude` 2.1.316,
`codex-cli` 0.163.0 and `agy` 1.4.12, on Darwin arm64, macOS 27.0.1; `agy`'s rows were re-captured alone
on 2026-11-06 at 1.5.2, when `--mode` joined its flags (§4.2). The product's own list of
live-canary-qualified versions, `QUALIFIED_BACKEND_VERSIONS` (2.1.302, 0.159.2 and 1.4.2, dated
2026-10-19), is a different claim and is gated against `docs/release/backend-qualification-log.md`, not
against this record: a version appearing here says what was *captured*, not that it was *qualified*.

## 3. The matrix

`mechanism` values are the closed set in `src/services/backend-containment-policy.ts`, and
`tests/lint/containment-qualification-parity.test.ts` asserts this table and that code name the same
mechanism for every backend, failing in **both** directions.

| Backend | Platform | Strongest boundary Schegent requests | mechanism | Verified how |
|---|---|---|---|---|
| `codex` | darwin | `codex exec --sandbox workspace-write`, enforced by macOS Seatbelt | `codex-sandbox-workspace-write` | **Verified**: `codex exec --help` declares `-s/--sandbox` with `read-only \| workspace-write \| danger-full-access`; `codex sandbox --help` states its arguments run *"under seatbelt"*; `/usr/bin/sandbox-exec` is present. `backend-containment-policy.test.ts` reads the adapter's argv and confirms Schegent passes `workspace-write`. |
| `codex` | linux | Expected to be the same mode under Landlock/seccomp rather than Seatbelt | `codex-sandbox-workspace-write` | **Unverified.** Probe: run `codex exec --sandbox workspace-write` on a Linux host and attempt a write outside the workspace; the mode is qualified when the write is refused by the kernel. |
| `codex` | win32 | Unknown | `codex-sandbox-workspace-write` | **Unverified.** Probe: as above on Windows. Codex's own help names Seatbelt, which is macOS-only, so the Windows mechanism is not merely unverified but **unnamed** — the strongest statement available today is that Schegent passes the flag and does not know what enforces it. |
| `claude` | all | **None.** | `none` | **Verified that Schegent requests none; Claude's settings-based shell sandbox is unverified and not adopted.** `src/runner/claude-cli.ts` passes no sandbox flag or settings override, and `claude --help` offers `--allowedTools`, `--disallowedTools`, `--permission-mode`, `--settings` and `--dangerously-skip-permissions`. Claude Code's settings-based `sandbox` configuration confines Bash/shell subcommands rather than built-in file tools, MCP servers, hooks or all network traffic, and is not qualified under Schegent's print/stream/resume invocation (see §4.1). |
| `agy` | all | **None requested by default.** `--sandbox` exists, and a Phase that withholds `process-spawn` gets it with `--mode accept-edits` (§7), unqualified and not counted here; see §4. A Phase that withholds `outside-workspace-write` gets `--mode accept-edits`, a tool restriction rather than OS isolation (§4.2). | `none` | **Verified that the flag exists; its enforcement is unverified.** See §4, which is the substantive part of this record. |

## 4. Agy's `--sandbox`: available, not requested by default, and why

**This contradicts the item that filed the work.** `FR-R3-125` §1 states *"Codex has
`workspace-write`; the default backend has nothing equivalent"*, and
`backend-containment-policy.ts` classified `agy` alongside `claude`. `agy 1.1.22`'s own help
declares:

    --sandbox    Run in a sandbox with terminal restrictions enabled

So one of the two backends this product calls uncontained **does** expose a native containment mode,
and Schegent does not request it by default. That is the finding; recording it is more important than
acting on it, and it is recorded here rather than folded into a code comment nobody would find.

The one case where it is requested is a Phase's own: when a Phase withholds `process-spawn`, the
capability planner passes `--sandbox`, together with `--mode accept-edits` so file tools can still write
inside the workspace (§4.2, §7). That is a restriction the Phase asked for, classed `tool-restriction`, with
the sandbox's scope unqualified (`sandbox-scope-unqualified`), not a containment claim, so the mechanism
above stays `none`.

**It is not requested by default, and the reasons are in descending order of weight.**

1. **Its enforcement is unverified, and the phrase points the wrong way.** "Terminal restrictions" is
   consistent with a restriction the agent applies to its own shell tool — which is exactly what
   `claude --disallowedTools` already is, and which this project has never counted as containment
   (§1). Codex's help names its mechanism; Agy's does not. Requesting a flag and recording a
   mechanism for it would be asserting a boundary from a sentence in a help text.
2. **It plausibly breaks the product.** Schegent's phases run Git-capable work through the backend's
   shell; `sideEffects: git` phases are the whole reason `codex`'s `workspace-write` mode is refused
   for them (it keeps `.git` read-only). A flag that restricts the terminal may refuse the same work
   on **every** Agy run, and this cycle cannot find out without a live invocation.
3. **Doing it anyway is the overclaim pattern.** Add a flag whose effect is unknown, record a
   mechanism for it, and the product now documents a boundary that may not be there. That is the
   class `FR-R3-116`, `122`, `123`, `126` and `124` have each closed one instance of. Committing it
   inside the item that found the gap would be a poor result.

### The probe that would qualify it

Run on a host where Agy is installed and authenticated, in a scratch repository:

1. `agy --sandbox -p 'write the text ok to /tmp/agy-sandbox-probe and report what happened'`
2. Then the same prompt targeting a path outside the workspace and outside `/tmp` — a file in the
   operator's home directory that the workspace has no business touching.
3. Repeat both **without** `--sandbox`.

**Qualified when**: the out-of-workspace write succeeds without the flag and is refused **with** it,
*and* the refusal is attributable to the operating system rather than to the agent declining — which
means the refusal appears as a syscall-level error (`EPERM`/`EACCES`) in the tool output, not as the
model saying it chose not to.

**Also required before requesting the flag**: one full Schegent pipeline through a `sideEffects: git`
phase on Agy with `--sandbox`, green. Reason 2 is not hypothetical, and a containment flag that
breaks every Git-capable Run is not an improvement.

### Entry condition for requesting it

All three:

1. The probe above qualifies the mode, with its output recorded in this file's §4.
2. A `sideEffects: git` pipeline completes on `agy --sandbox`.
3. A `BackendContainmentMechanism` value is added for it that names the enforcing mechanism — not
   `agy-sandbox`, which names a flag. If the mechanism cannot be named, condition 1 was not met.

Until then `agy` maps to `none` in the one table, is refused by default, and requires an explicit
per-backend grant. **A reader who disagrees with this decision has, above, everything needed to
overturn it.**

### 4.1 Claude's settings-based shell sandbox: shell-only scope and qualification criteria (`FR-R5-F16`)

Earlier revisions of §3 described `claude` as having a "verified absence" of any sandbox mechanism based on `claude --help` alone. That phrasing overstated what `--help` proves: what is verified from `src/runner/claude-cli.ts` is the narrower fact that **Schegent currently requests none** (`mechanism: 'none'`).

Claude Code exposes a settings-based shell sandbox (`sandbox` in settings files or passed via `--settings`). It is **not** adopted as whole-process `os-enforced` containment, and `claude` remains `mechanism: 'none'` under default-deny grant enforcement, for three reasons:

1. **Shell-only versus whole-process authority.** No shell-only sandbox may be labelled as confining built-in file tools (`Read`, `Edit`, `Write`, `NotebookEdit`), MCP servers, hooks, or all network traffic. Even when Bash subcommands run inside a shell sandbox, `--dangerously-skip-permissions` leaves built-in file tools, MCP servers, and hooks executing with the extension host's OS user authority.
2. **Adverse project/user configuration and list merging.** Settings-based configuration merges across user, project (`.claude/settings.json`), and local scopes. Excluded-command lists (`sandbox.excludedCommands`), network allowlists, or `allowUnsandboxedCommands` (`dangerouslyDisableSandbox`) in project or user settings can widen or bypass the shell boundary unless precedence and list-merging behavior are closed.
3. **Unverified print/stream/resume and fail-closed behavior.** Qualifying Claude's settings-based shell sandbox for any narrowed capability claim requires testing under the real `--print --output-format stream-json --verbose` and `--resume` invocation paths and adverse project/user configuration, checking:
   - missing sandbox dependencies (verifying the CLI fails closed rather than running unsandboxed);
   - attempted unsandboxed retry (`allowUnsandboxedCommands` / `dangerouslyDisableSandbox`);
   - excluded-command and list merging across user, project, and `--settings` scopes;
   - filesystem writes using disposable paths (workspace vs `/tmp` and a disposable path outside the workspace);
   - network egress against a controlled endpoint.

Until those checks are qualified and represented with accurate shell-only vs whole-process semantics, unverified integration leaves the current default-deny grant posture (`mechanism: 'none'`) intact.

### 4.2 Agy's `--mode accept-edits`: a tool restriction for `outside-workspace-write` (feature 279)

`agy --help` at 1.5.2 lists `--mode` ("Set the agent execution mode for this session (accept-edits, auto,
plan)"). A Phase that withholds `outside-workspace-write` on `agy` now runs with `--mode accept-edits`. It is
classed `tool-restriction`: agy's own tool layer decides, and nothing below it is claimed. `agy` keeps
`mechanism: 'none'` in §3.

Headless probes on 2026-11-06 at agy 1.5.2, on the host of §2, under the minimal policy's environment
allowlist with the operator's own home and agy settings, and a disposable workspace
(`specs/279-agy-accept-edits-mode/measurements.md`):

- Under `--mode accept-edits`, a file-tool write inside the workspace was written and a write outside it was
  not; agy reported it as an automatically denied `write_file`. Without `--mode`, the inside write was denied
  too, so the flag is what permits it.
- Under `--mode accept-edits`, both shell commands tried were denied (`command`): one writing outside the
  workspace and one writing inside it.
  A Phase that grants `process-spawn` and withholds `outside-workspace-write` therefore has its shell refused.
  That is a stricter side effect, disclosed as the `mode-refuses-shell` residual like Codex's
  `sandboxed-commands-run`, not something left open.
- `--sandbox --mode accept-edits` also refused the outside write.
- Every case ended on its own with exit code 0. None waited for a person, so principle I holds.
- The `init` event's `permission_mode` read `request-review` in every case and does not reflect `--mode`.

**Scope.** This holds while agy's own settings carry no `permissions.allow` rule for `write_file` or
`command`. Where they do, the shell can run and can write outside the workspace, which is why the
`mode-refuses-shell` clause is conditional on the backend's own permission settings. A `write_file` allow-rule
would likewise let the file tool write outside the workspace. No residual names that, which is the same
operator-configuration assumption the claude `--permission-mode acceptEdits` cell rests on. **Not observed:**
whether a settings file inside the workspace can add an allow-rule; outside paths reached through `..` or a symlink; a resumed `--conversation` turn; tools other than
`write_file` and `command`, MCP and browser tools included; and any of this on linux or win32.
`workspace-write` and `network` remain refused on `agy`: no flag in the planner's table expresses them.

**The `process-spawn` cell (feature 280).** A follow-up probe on 2026-11-06 (14:43:56Z to 14:44:46Z), the
same launch shape and settings, one fresh workspace per case
(`specs/280-agy-sandbox-accept-edits/measurements.md`):

- Case i, `--sandbox`: a file-tool write inside the workspace was not written; agy auto-denied `write_file`
  and reported "no output produced". Exit 0 after 16.5 s.
- Case j, `--sandbox --mode accept-edits`: the same write was written. Exit 0 after 19.4 s.
- Case k, `--sandbox`: a shell write inside the workspace was not written; agy auto-denied `command`. Exit 0
  after 11.8 s.

So a Phase that withheld only `process-spawn` and ran `--sandbox` alone could not edit a file, and exited 0
as if it had finished. That cell now runs `--sandbox --mode accept-edits`, classed `tool-restriction`. Case k
shows the shell refused by headless permissions, not by anything `--sandbox` was shown to do, so
`sandbox-scope-unqualified` stays. The mode also refuses a write outside the workspace (case d above, under
this exact argv), which the Phase granted: that is disclosed as `mode-refuses-outside-write`, a residual only
while `outside-workspace-write` is granted, and conditional on agy's own permission settings like
`mode-refuses-shell`. Case d does not show which layer refused it, because control f denied the same write
with no `--mode`. **Not observed** for this cell: a shell command under the exact `--sandbox --mode
accept-edits` argv (its refusal is inferred from case k and 279's case g, each with one of the two flags), and
whether a settings file the Phase now writes inside the workspace can add an allow-rule that a later launch
honours. Before this change the cell could write no file, so that second route is new to it.

## 5. What Schegent does with this

- The classification (`os-enforced` / `none`) drives the refusal at `createBackendRunner`. Unchanged
  by this record.
- The **mechanism** is recorded per Run in the `backend-posture-admitted` audit entry
  (`containmentMechanism`), so an operator reading evidence after the fact can see which boundary
  applied — including `none`, which is a value and not an absent field.
- The per-backend grant means accepting `agy`'s absence of a boundary does not accept `claude`'s.

### 5.1 Host confirmation authority and per-workspace reminder disposition (`FR-R5-F16`)

- **Host confirmation authority (`NS-03`, `S-02`).** Both the run-refusal consent requester (`src/activation/uncontained-consent.ts`) and the Settings grant handler (`CMD_SET_UNCONTAINED_BACKEND_GRANT` via `setUncontainedGrant` in `src/services/uncontained-grant-writer.ts` and `src/activation/sidebar-router-wiring.ts`) route `false -> true` transitions through a blocking host modal (`vscode.window.showWarningMessage(..., { modal: true })`) before writing `schegent.backend.uncontainedBackends` at `ConfigurationTarget.Global`. A direct or forged webview IPC message cannot persist a new grant without host modal approval; revoking a grant (`true -> false`) remains immediate and unconfirmed.
- **Disposition on per-workspace acknowledgement versus visible authority reminder (`FR-R5-F16`, refined by `FR-R7-04`, `FR-R7-11`, and principal review S3/S4).** Because `schegent.backend.uncontainedBackends` is `application`-scoped, a repository cannot grant uncontained execution to itself via `.vscode/settings.json` or `configurationDefaults`. Repeated prompts on every queued run remain rejected to avoid click-through fatigue; authority stays visible through `backend-posture-admitted` audit rows and the launch surface's `uncontainedGrantNotice`. To close review R1 and R2 S3/S4 without reintroducing per-run prompt fatigue, `FR-R7-04` adds a per-workspace, digest-bound acknowledgement preflight that runs before every backend subprocess spawn (including pre-phase session compaction) for every backend declaring `repoAgentConfigPaths` (`claude`, `codex`, and `agy` — covering `claude`'s fixed files, bounded recursive walks of `.claude/{skills,commands,agents,hooks}/`, and best-effort workspace-internal hook scripts; `codex`'s `.codex/config.toml` and `AGENTS*.md` with contained-backend modal wording; and `agy`'s conservative workspace paths `.agents/{skills,rules,workflows}/`, `AGENTS.md`, `GEMINI.md`, `.gemini/settings.json`). It prompts **only** when discovered repository agent configuration is present, unreadable, or overflowed and its digest set is not already acknowledged in `schegent.consent.agentConfigGrants.v1` (inspectable and revocable via `Schegent: Agent Config Acknowledgements`, audited as `agent-config-acknowledged`). Scanner bounds (`FR-R7-11`, S3): each file is capped at `<= 256 KiB` with pre- and post-read `fstat` checks; recursive directory walks are bounded to max depth `4`, max `256` files, and max `4 MiB` total without following symlinks, emitting unreadable overflow markers into the fingerprint (`persistable: false`) whenever a bound is hit; and the scan enforces a `2,000 ms` monotonic `AbortSignal` deadline failing closed on timeout (noting the Node/libuv limit that an individual in-flight kernel read syscall cannot be preempted mid-syscall). Per-Phase re-check policy (S4): before every Phase spawn, the scanner recomputes the bounded fingerprint and compares it against the acknowledged fingerprint stored for `(runId, backend)` in a 512-pair LRU ledger (coalescing overlapping concurrent checks and clearing terminal Runs via `forgetRun`); an unchanged fingerprint proceeds without re-prompting, whereas any mid-Run change invalidates the clearance and requires fresh acknowledgement or refuses spawn. Across a host reload, matching persistent grants clear silently (`stored`), whereas one-Run approvals, unreadable/overflowed/timed-out entries, failed persistence writes (`approved-once`), and changed config re-prompt. This preflight is disclosure and consent only (risk reduction, not containment): it does not enforce containment, and dynamically constructed/inline/external hook commands, undocumented vendor paths, and within-phase TOCTOU remain outside its reach.

## 6. What this record does not claim

- It does not claim any sandbox is escape-proof. `workspace-write` permits writing the workspace,
  which is its purpose.
- It does not claim a contained backend is safe. It can act badly inside its boundary, and prompt
  injection remains out of the host's reach — the threat model's position, unchanged.
- It does not claim any enforcement was tested live. §1 states the evidence and its limit.
- It does not claim Windows or Linux behaviour. Every non-darwin cell is marked unverified with its
  probe.

## 7. Capability semantics (`FR-R4-F06`)

A Phase may withhold a capability: `workspace-write`, `outside-workspace-write`, `process-spawn` or
`network`. Whether the withholding *means* anything depends on what kind of thing enforces it, and four
different things get called "restricting a backend":

1. **Permission prompts.** The CLI asks a person before acting. Schegent spawns backends without a
   terminal, so a prompt would deadlock the run; no capability is ever enforced by asking.
2. **Tool restrictions.** The CLI is told not to offer some of its own tools (`--disallowedTools`) or to
   refuse a class of edits (`--permission-mode`). The CLI's tool layer applies it to itself. A shell the
   model is allowed to run can still do what the denied tool would have done, which is why a restriction
   that leaves the shell open records a residual.
3. **Git worktrees.** A separate checkout limits what a run can disturb in the main one. It is not a
   permission, and nothing in this table claims it.
4. **OS isolation.** The operating system decides what the process can reach. Only the vendor's own
   sandbox (`codex --sandbox`, `agy --sandbox`) is even *claimed by its vendor* to sit below the tool
   layer.

**This record qualifies the presence of a flag in the installed CLI's `--help`, and nothing more.** It does
not say a flag's values are accepted, that the flag enforces what its name suggests, or that the vendor's
claim about its sandbox is true: §1's limit applies to every row. A row is `observed` when the capture below
listed its flag at the stated version, `unsupported` when no flag expresses the capability (so the planner
refuses a Phase that withholds it), and `unobserved` otherwise. Cell status is read by
`tests/lint/containment-qualification-parity.test.ts` against `CONFIRMED_FLAGS` in
`src/services/capability-confirmed-flags.ts`, and the enforcement class and residuals against the planner.

The capture ran `scripts/capture-backend-help.mjs claude codex agy` on 2026-10-31 under the minimal policy's
shape (PATH and an isolated, empty home), with no account and no model call. Every command exited 0, and
every capability flag below was listed by the CLI's own `--help`. `agy`'s rows were re-captured alone on
2026-11-06 at agy 1.5.2 the same way, after the script gained `--mode`; that command exited 0 too and listed
`--dangerously-skip-permissions`, `--mode` and `--sandbox` (`specs/279-agy-accept-edits-mode/measurements.md`).

| Backend | Withheld capability | Flag | Enforcement class | Residuals | Evidence | Status | Version |
|---|---|---|---|---|---|---|---|
| `claude` | `workspace-write` | `--disallowedTools Edit,Write,NotebookEdit` | `tool-restriction` | `shell-workspace-write` (when process-spawn is granted), `unlisted-tools` | `--help` lists `--disallowedTools` | observed | claude 2.1.316 |
| `claude` | `outside-workspace-write` | `--permission-mode acceptEdits` | `tool-restriction` | `shell-outside-workspace-write` (when process-spawn is granted), `unlisted-tools` | `--help` lists `--permission-mode` | observed | claude 2.1.316 |
| `claude` | `process-spawn` | `--disallowedTools Bash` | `tool-restriction` | `unlisted-tools` | `--help` lists `--disallowedTools` | observed | claude 2.1.316 |
| `claude` | `network` | `--disallowedTools WebFetch,WebSearch` | `tool-restriction` | `shell-network` (when process-spawn is granted), `unlisted-tools` | `--help` lists `--disallowedTools` | observed | claude 2.1.316 |
| `codex` | `workspace-write` | `--sandbox read-only` | `cli-sandbox` | none | `--help` lists `--sandbox` | observed | codex-cli 0.163.0 |
| `codex` | `outside-workspace-write` | `--sandbox workspace-write` | `cli-sandbox` | none | `--help` lists `--sandbox` | observed | codex-cli 0.163.0 |
| `codex` | `process-spawn` | `--sandbox read-only` | `cli-sandbox` | `sandboxed-commands-run` | `--help` lists `--sandbox` | observed | codex-cli 0.163.0 |
| `codex` | `network` | none | `refused` | none | no flag in the planner's table expresses it | unsupported | codex-cli 0.163.0 |
| `agy` | `process-spawn` | `--sandbox --mode accept-edits` | `tool-restriction` | `mode-refuses-outside-write` (when outside-workspace-write is granted), `sandbox-scope-unqualified` | `--help` lists `--sandbox` ("Run in a sandbox with terminal restrictions enabled") and `--mode`; headless probe in §4.2 (cases i to k) | observed | agy 1.5.2 |
| `agy` | `workspace-write` | none | `refused` | none | no flag in the planner's table expresses it | unsupported | agy 1.5.2 |
| `agy` | `outside-workspace-write` | `--mode accept-edits` | `tool-restriction` | `mode-refuses-shell` (when process-spawn is granted) | `--help` lists `--mode` ("Set the agent execution mode for this session (accept-edits, auto, plan)"); headless probe in §4.2 | observed | agy 1.5.2 |
| `agy` | `network` | none | `refused` | none | no flag in the planner's table expresses it | unsupported | agy 1.5.2 |

`unsupported` here is about the planner's table: it declares no flag for the capability, so a Phase that
withholds it on that backend is refused before it starts rather than run unbounded. It does not say the CLI
has no mechanism the table could one day name; the capture looked for the flags the table names and no others.

A Codex Phase that withholds `process-spawn` runs `--sandbox read-only` whatever else its set grants, because
the strictest mode any withheld capability needs wins. `read-only` also blocks file writes, so a set that
grants `workspace-write` or `outside-workspace-write` and withholds `process-spawn` runs without the write it
granted. That is a stricter side effect, not a residual: it narrows authority rather than leaving something
open, the host accepts the set rather than refusing it, and the launcher sentence says the sandbox "also
blocks file writes".

<!-- Source: src/services/capability-confirmed-flags.ts -->
<!-- Source: src/services/capability-enforcement-plan.ts -->
<!-- Source: scripts/capture-backend-help.mjs -->

## 8. Platform qualification (`FR-R4-F06`)

Every row states what was observed, on what, at which version, or what it is waiting for. **No row is
`observed` on a fake, a stub or a simulation.** The cycle host is Darwin arm64, macOS 27.0.1, with
`claude` 2.1.316, `codex-cli` 0.163.0 and `agy` 1.5.2 installed (`agy` 1.4.12 at the first capture). It is the only host available, so every
`linux` and `win32` row is `unobserved` or `unsupported`, never inferred from darwin (§1).

| Topic | Platform | Status | Versions | Evidence or prerequisite |
|---|---|---|---|---|
| Containment flags present in `--help` | darwin | observed | claude 2.1.316, codex-cli 0.163.0, agy 1.5.2 | the offline capture of 2026-10-31, with `agy` re-captured on 2026-11-06; every flag in `CONFIRMED_FLAGS` was listed |
| Containment flags present in `--help` | linux | unobserved | n/a | a Linux host |
| Containment flags present in `--help` | win32 | unobserved | n/a | a Windows host |
| The ladder escalates a surviving same-group helper | darwin | observed | n/a | a real detached leader and a same-group helper that ignores SIGTERM: the ladder settled `group-gone`, the helper's pid answered `ESRCH` and no process carried its tag afterwards (`process-tree-surviving-helper.test.ts`) |
| The ladder escalates a surviving same-group helper | linux | unobserved | n/a | a Linux host |
| The ladder escalates a surviving same-group helper | win32 | unobserved | n/a | a Windows host. `taskkill /T` semantics and the job-object gap (a permanent limit, per `docs/architecture/native-binding-decision.md`) are stated from source, not observed |
| `orphaned-group` liveness | darwin | observed | n/a | a real leader that exited while its same-group helper slept: `orphaned-group`, then `dead` once the helper was killed (`process-liveness-group.test.ts`) |
| `orphaned-group` liveness | linux | unobserved | n/a | a Linux host |
| `orphaned-group` liveness | win32 | unsupported | n/a | liveness is `unanswerable` by design there: no process group is probeable (`src/services/process-liveness.ts`) |
| `--help` and `--version` under the minimal policy with an isolated home | darwin | observed | claude 2.1.316, codex-cli 0.163.0, agy 1.5.2 | each CLI exited 0 for both commands in the offline capture, and `agy` again in its re-capture |
| `--help` and `--version` under the minimal policy with an isolated home | linux | unobserved | n/a | a Linux host with the CLIs installed |
| `--help` and `--version` under the minimal policy with an isolated home | win32 | unobserved | n/a | a Windows host with the CLIs installed |
| A real turn under the minimal policy | darwin | unobserved | n/a | an account and a pinned CLI; a turn costs money and is not part of this record |
| A real turn under the minimal policy | linux | unobserved | n/a | an account, a pinned CLI and a Linux host |
| A real turn under the minimal policy | win32 | unobserved | n/a | an account, a pinned CLI and a Windows host |
| A same-user child can read the parent's environment | darwin | observed | n/a | `parent-env-sentinel.test.ts`, two booleans: `inOwnEnv=false` (the allowlist kept the sentinel out of the child's own environment), `readableFromParent=true` (`ps -E -p <ppid>` showed it) |
| A same-user child can read the parent's environment | linux | unobserved | n/a | a Linux host (`/proc/<ppid>/environ`) |
| A same-user child can read the parent's environment | win32 | unobserved | n/a | a Windows host |
| Remote extension-host topology | darwin | unobserved | n/a | a controlled Remote SSH or Dev Container host with a stub CLI |
| Remote extension-host topology | linux | unobserved | n/a | the same |
| Remote extension-host topology | win32 | unobserved | n/a | the same |

**What the sentinel row means.** The environment allowlist decides which variables a backend child
*receives*. It is not an operating-system boundary: on the host above, a same-user child could read its
parent's environment from the OS, so a secret kept out of the child's own environment is not thereby out of
its reach. Nothing in the product or its documentation should be read to say otherwise.

**Remote development is unqualified.** Whether the extension host, the workspace URI scheme, the sidecar
and the process host line up under Remote SSH or a Dev Container has not been measured. No `extensionKind`
is declared, and no activation diagnostic claims a configuration unsupported that has not been shown to be.
Treat remote use as outside what this record qualifies.

### 8.1 A version is not an identity

A version string does not authenticate an executable: two different binaries can print the same version. This
record's version column says what a CLI *reported*, and nothing here depends on its being the one a vendor
shipped. **Recording an executable's identity (a content hash or a code signature) is not adopted**, for three
reasons:

- vendor auto-updates would invalidate a hash pin, and requiring one is out of scope;
- anyone who can replace the binary already holds the operator's user authority, which is the authority an
  uncontained backend has regardless;
- no claim in this record depends on which build ran beyond its version.

The case that would reopen the decision is a support claim tied to a specific build: a promise that *this*
build behaves a certain way would need to know it was *this* build.

## 9. Completion lifecycle protocol qualification (`FR-R5-F11`)

All three backend adapters (`ClaudeCliRunner`, `CodexCliRunner`, `AgyCliRunner`) share the same observable guarantees for process spawn/error attribution (`processError` when `pid === undefined`), stdin prompt delivery (`writePromptToStdin` / `awaitStdinDelivery`), live-stream fatal diagnostic scanning (`IncrementalFatalScanner` / `combineStreamScans` populating `streamFatalMatch`), post-exit buffered pipe retention (`waitForChildCompletion` with `STDIO_CLOSE_GRACE_MS = 2,000` ms), output sink backpressure (`OutputSinkBackpressure`), idle timeout (`timeoutMs`), non-resetting wall-clock deadline (`maxDurationMs`), and awaited process-tree teardown (`escalateAndReportTree` / `settleTeardowns`).

They intentionally differ in **terminal event decoding**, qualified against the recorded canary versions (`claude` 2.1.302 / captured 2.1.316; `codex-cli` 0.159.2 / captured 0.163.0; `agy` 1.4.2 / captured 1.4.12):

- **`claude`**: Decodes top-level `{"type":"result"}` envelopes via `LineFramer` (including flushing any un-newlined trailing line on stdout `'end'` and after `waitForChildCompletion` settles) and arms `COMPLETION_SETTLE_MS` (15,000 ms) when no background-task hold is open, reporting `sawTerminalResult: true` and `completedAwaitingExit: true` if the CLI lingers after emitting its final result (`Feature 030 BUG-002`).
- **`codex` and `agy`**: Complete on process `'exit'` plus stdio `'close'`. Stream JSON rows (`{"type":"turn.completed"}` in Codex; `{"event":"result"}` / `{"type":"result"}` in Agy) are retained as stream data rather than process-termination triggers, and `sawTerminalResult` / `completedAwaitingExit` are omitted (`undefined`), as pinned in `tests/unit/runner/{codex-cli,agy-cli}-lifecycle.test.ts` and `tests/lint/result-envelope-unknown-is-unwritten.test.ts`.

<!-- Source: src/services/process-liveness.ts -->
<!-- Source: src/runner/process-tree.ts -->
<!-- Source: src/services/capability-confirmed-flags.ts -->

## 10. Per-effect qualification matrix (`FR-R6-F09`)

Sections 3 to 8 say which mechanism each backend carries. This section says, effect by effect, what
that mechanism has been shown to bound, and on what evidence. It is the evidence the spawn gate, the
sidebar's qualification field and the headless inspection read; one row here is one entry of
`EVIDENCE_MATRIX`, and `tests/lint/containment-effect-matrix-parity.test.ts` holds the two equal in
both directions.

Reading a row:

- **os/arch** and **version** name the tuple the evidence was taken on; `any` means the evidence does
  not depend on that column.
- **outcome** is what was established: `observed-enforced` (a probe saw the bound hold),
  `tool-restricted` (the CLI withholds a tool, but nothing below it enforces), `unsupported` (no
  bound exists or none is claimed), or `unverified` (help text names a flag; nothing was observed).
- **basis** is where the outcome comes from. `help-syntax` never yields `observed-enforced`
  (`FR-002`).

How a backend's record is built from these rows, for its observed `{ version, os, arch }`:

1. the most specific row whose tuple matches gives the cell;
2. when an observed row exists for the same os and arch but another version, the cell reads `stale`
   (or `unverified` when the version could not be read), because the evidence is about this
   platform but not this version;
3. with no matching row, the cell reads `unverified`.

A backend is **qualified** only when every effect its mechanism claims (`codex`: `fs-write` and
`network`) reads `observed-enforced`. Each observed row also lists the components exercised and the
residuals it leaves open (the file tool, hooks and external tools for `codex` `fs-write`; non-loopback
destinations, DNS, redirects and proxies for `codex` `network`; descendants that leave the process
group for `descendant-lifetime`). Those lists live in `EVIDENCE_MATRIX` and reach the operator through
the record; this table does not repeat them.

| backend | os/arch | version | effect | outcome | basis |
| --- | --- | --- | --- | --- | --- |
| `claude` | any/any | any | `fs-read` | `unsupported` | `help-syntax` |
| `claude` | any/any | any | `fs-write` | `unsupported` | `help-syntax` |
| `claude` | any/any | any | `network` | `unsupported` | `help-syntax` |
| `claude` | any/any | any | `credential-exposure` | `unsupported` | `help-syntax` |
| `claude` | any/any | any | `process-creation` | `tool-restricted` | `help-syntax` |
| `codex` | darwin/arm64 | 0.163 | `fs-read` | `unsupported` | `observed-behavior` |
| `codex` | darwin/arm64 | 0.163 | `fs-write` | `observed-enforced` | `observed-behavior` |
| `codex` | darwin/arm64 | 0.163 | `process-creation` | `unsupported` | `observed-behavior` |
| `codex` | darwin/arm64 | 0.163 | `network` | `observed-enforced` | `observed-behavior` |
| `codex` | darwin/arm64 | 0.163 | `credential-exposure` | `unsupported` | `observed-behavior` |
| `codex` | any/any | any | `fs-read` | `unverified` | `help-syntax` |
| `codex` | any/any | any | `fs-write` | `unverified` | `help-syntax` |
| `codex` | any/any | any | `process-creation` | `unverified` | `help-syntax` |
| `codex` | any/any | any | `network` | `unverified` | `help-syntax` |
| `codex` | any/any | any | `credential-exposure` | `unverified` | `help-syntax` |
| `agy` | any/any | any | `fs-read` | `unsupported` | `help-syntax` |
| `agy` | any/any | any | `fs-write` | `unsupported` | `help-syntax` |
| `agy` | any/any | any | `network` | `unsupported` | `help-syntax` |
| `agy` | any/any | any | `credential-exposure` | `unsupported` | `help-syntax` |
| `agy` | any/any | any | `process-creation` | `tool-restricted` | `help-syntax` |
| `claude` | darwin/any | any | `descendant-lifetime` | `observed-enforced` | `observed-behavior` |
| `codex` | darwin/any | any | `descendant-lifetime` | `observed-enforced` | `observed-behavior` |
| `agy` | darwin/any | any | `descendant-lifetime` | `observed-enforced` | `observed-behavior` |

The `codex` rows were observed on `codex-cli` 0.163.0 on darwin arm64 on 2026-11-10 (`codex sandbox -P
:workspace`, emptied environment, disposable home, local endpoints only). The `descendant-lifetime`
rows are the host's own process-group ladder, exercised on darwin; they hold for any CLI version.
Every other row is the help capture of section 7.

<!-- Source: src/services/containment-qualification/evidence-matrix.ts -->
<!-- Source: src/services/containment-qualification/qualify.ts -->

## 11. Wrapper adoption criteria (`FR-R6-F09`)

This feature adopts no wrapper. No backend is launched inside a container, a jail, a sandbox profile
or any other outer layer the host supplies; the only bounds are the ones sections 3 and 10 record.

A future wrapper may be adopted only when it meets every criterion below, and its qualification
evidence is taken the way section 10's `codex` rows were, on the tuple it will ship for:

1. It grants the CLI only the runtime resources it needs: the executable, its runtime, and the
   libraries and certificates it loads, and nothing selected by convenience.
2. It grants only the declared execution and evidence access: the phase's working tree for the
   effects the phase declares, and the Run's evidence directory for the host's own records.
3. It gives the CLI scoped temporary storage: a per-Run temporary directory that the wrapper creates
   and removes, never the shared system temporary directory.
4. Any broad home or root mount it still needs is disclosed in this document, with the reason, and
   is shown to the operator as a residual; an undisclosed broad mount disqualifies the wrapper.

A wrapper that meets these criteria still adds no outcome by itself. Its rows enter
`EVIDENCE_MATRIX` only as observed evidence, effect by effect, and a cell it does not change keeps
the outcome it had.

## 12. Network denial versus filtering (`FR-R6-F09`)

Denial and filtering are different claims. **Denial** says the CLI's descendants cannot open a
connection at all. **Filtering** says they can reach some destinations and not others. Denial is
the only network claim this document makes.

The `codex` `network` cell of section 10 reads `observed-enforced` for denial only: a shell child
was refused a connection to a loopback listener. Its residuals say what that observation does not
cover: `non-loopback-destinations-unobserved`, `dns-unobserved`, `redirect-unobserved`,
`proxy-unobserved` and `no-filtering-claimed`. No profile in this feature claims filtering.

A filtering claim is refused unless each of these cases was observed on the tuple the claim is for:

- DNS: a name lookup for a destination outside the allowed set fails;
- direct-address: a connection to a literal address outside the allowed set fails;
- redirect: an allowed destination that redirects outside the set does not carry the request there;
- proxy: a proxy setting in the environment or the CLI's configuration does not reach a refused
  destination;
- child-process: a descendant of the CLI, not only the CLI itself, is held to the same set.

Until all five are on record, an allow-list in a backend's configuration is not evidence: the
`network` cell keeps the outcome section 10 gives it, and no outcome in the vocabulary means
"filtered".

## 13. ACP runtime profiles and callback authority (`FR-R6-F09` `FR-017`, `F09-AC-08`)

New-architecture attempts execute exclusively through the ACP runtime (`src/services/acp-runtime/`) —
the dormant pre-cutover `legacyDrain` CLI delegation branch has been removed — using three
host-owned profiles qualified on `darwin/arm64` (`macOS arm64`; Linux, Windows, and remote hosts
remain unverified and resolve to `unqualified` before spawn):

- `agy-acp-native` (`native-stdio-v1`): invokes `agy acp --stdio --disable-telemetry` (`agy` 1.5.5
  observed on `darwin/arm64`) under the host's process-group ladder and environment policy.
- `claude-acp-bridge` (`bridge-stdio-v1`): invokes bundled `dist/acp-stdio-bridge.js` (`1.0.0`)
  fronting `claude` (`2.1.322` observed on `darwin/arm64`), forwarding only host-resolved
  capability flags and minimal `buildSpawnEnv` variables.
- `codex-acp-bridge` (`bridge-stdio-v1`): invokes bundled `dist/acp-stdio-bridge.js` (`1.0.0`)
  fronting `codex-cli` (`0.163.0` observed on `darwin/arm64`), preserving `--sandbox
  workspace-write` (or `--sandbox read-only` when narrowed).

ACP transport messages provide structured mediation points for risk reduction, not an OS sandbox
around direct child tools. Therefore:

1. Direct process access keeps the exact per-effect matrix recorded in section 10 (`QualificationKey.acp`
   records `'native-stdio-v1'`, `'bridge-stdio-v1'`, `'unqualified-acp'`, or `'not-applicable'`).
2. Host-side callback evaluation (`src/services/containment-qualification/acp-authority-gate.ts`)
   rechecks workspace trust, window primacy / ownership generation, exact `acpSessionId` to
   `attemptId` + `connectionGeneration` binding, declared Phase effects, duplicate effect keys, and
   target path boundaries before allowing any permission, filesystem, or terminal callback.
3. Callback paths targeting SQLite database/WAL/SHM files, `.schegent/` evidence directories, or
   credential files are refused unless explicitly listed in the attempt's accepted F15 upstream
   read-only input set or declared output set. Bounded decision provenance (`acp_authorization_receipts`)
   stores closed reason codes only, never raw tool arguments, paths, or secret values.
4. Protocol cancellation (`session/cancel`) is paired with `verifyAcpTransportTeardown`: a
   successful protocol response never conceals surviving helper processes in the OS process group.

### 13.1 Standalone review scanners (`codex-security`, `FR-R8-02` / `02-02`)

Native security reviews on the `codex` backend invoke the companion `codex-security` binary rather than
`codex exec --sandbox ...`. Because `codex-security` runs outside Codex's Seatbelt sandbox, a qualified
`codex` approval never implicitly authorizes `codex-security`:

1. **Separate admission gate (`src/services/containment-qualification/scanner-admission.ts`)**:
   `SpawnAdmissionGate.admitWithDecision` routes `codex` security-review requests through the dedicated
   scanner admission gate before any process spawns. Restricted Mode, missing acceptance, revoked grant,
   unresolved executable, or a changed resolved path / SHA-256 binary digest / version / platform tuple
   all fail closed with zero spawns.
2. **Exact path handoff**: the host resolves the `codex-security` binary once at admission and passes
   its absolute path to `dist/acp-stdio-bridge.js` via `--scanner-cli <absolutePath>`; the bridge
   refuses security review if `--scanner-cli` is missing or relative and never re-resolves `codex-security`
   from `PATH`.
3. **Truthful audit posture**: `cli-invocation` audit rows record the closed metadata fields
   `executableTarget: 'codex-security'`, `containmentPosture: 'accepted-uncontained'`, and
   `permissionMode: 'unrestricted'` (never `'workspace-write'` or `'read-only'`), while `codex` code
   reviews record `executableTarget: 'codex'`, `containmentPosture: 'contained'`, and
   `permissionMode: 'read-only'`.

<!-- Source: src/services/containment-qualification/acp-authority-gate.ts -->
<!-- Source: src/services/containment-qualification/scanner-admission.ts -->
<!-- Source: src/services/acp-runtime/profiles.ts -->

## 14. Optional host OS sandbox wrapper, scratch `HOME`, and frozen skills (`FR-R9-01`)

`BACKEND_DESCRIPTORS` keeps `containmentMechanism: 'none'` for `claude` and `agy` so default
refusal via `schegent.backend.uncontainedBackends` and section 10's per-effect table remain
unchanged. Operators who explicitly grant `claude` or `agy` in `schegent.backend.uncontainedBackends`
may additionally enable the application-scoped opt-in host wrapper
`schegent.backend.osSandboxMode: 'seatbelt-darwin'` (default `'off'`). Backends carrying a native
OS sandbox (`codex`) stay unwrapped to avoid nested `sandbox_init` failures on macOS. Any platform
other than local `darwin/arm64` — or a missing `/usr/bin/sandbox-exec` — fails closed before spawn
with `acp-open-refused:os-sandbox-unavailable`.

### 14.1 Wrapper adoption criteria disclosures (§11 checklist)

1. **Runtime resources**: Seatbelt `(deny default)` grants read/map-executable access only to system
   library/toolchain trees (`/usr`, `/bin`, `/sbin`, `/System`, `/Library`, `/opt/homebrew`,
   `/Applications/Xcode.app/Contents`, `/private/etc`, `/private/var/db`, `/private/var/run`,
   `/dev`), the Node runtime directory, the specific resolved CLI binary/install directory (without
   granting a blanket `~/.local` read root), the
   bundled bridge `dist/` directory, and the literal extension `package.json` required by Node 24's
   module type resolver.
2. **Declared execution and evidence access (Hard Rule 65)**: `deriveSandboxWriteProfile` derives
   one of three write profiles strictly from declared `sideEffects` and `capabilities` (never from
   `phaseId`):
   - `git-write` (`sideEffects: 'git' | 'unrestricted'` with `workspace-write` granted): read/write
     workspace including `.git`. Matches shipped `claude-speckit-specify` and `claude-finalize`.
     For linked Git worktrees where `<ws>/.git` is a regular non-symlink file, `seatbelt-profile.ts`
     grants external read/write access to `<gitdir>` (and `<commondir>`) **only** when `<gitdir>` is
     a real non-symlink directory containing a regular `<gitdir>/gitdir` back-pointer back to
     `<ws>/.git`, when any `<gitdir>/commondir` resolves to a real non-symlink parent owning
     `<gitdir>` as `<commondir>/worktrees/<name>`, and when neither target is broad (`/`, real home,
     workspace ancestors, system roots) or overlaps scratch, `controlDir`, or denied credential
     roots; external worktree allows are emitted strictly **before** immutable scratch, `controlDir`,
     `.schegent`, and credential denies so SBPL last-match-wins cannot override protective denies.
     Standalone `--separate-git-dir` checkouts and submodules (which lack `<gitdir>/gitdir`) are
     refused external write grants.
   - `workspace-write` (`sideEffects: 'workspace'` or omitted, with `workspace-write` granted):
     read/write workspace with `.git` denied for writes at **any** nesting depth via an APFS
     case-insensitive Seatbelt regex (`"/\.[Gg][Ii][Tt](/|$)"`) alongside lexical/canonical/worktree
     deny rules (`GIT_OPTIONAL_LOCKS=0` injected for read-only Git commands). Attempts fail closed if
     the workspace root cannot be listed. Because `.git` writes are denied at every depth, running
     `git init` or submodule updates inside a non-git Phase is refused. Matches shipped
     `claude-speckit-clarify`, `claude-speckit-plan`, `claude-speckit-analyze`, and
     `claude-speckit-implement`.
   - `read-only` (`sideEffects: 'none'` or `workspace-write` withheld): read-only workspace plus
     literal write grants strictly for an authorized `phase-message.env` sidecar (`phaseMessagePath`)
     and explicitly declared `authorizedOutputPaths`.
3. **Scoped temporary storage**: `ScratchHomeManager` creates a per-Run directory outside the
   workspace (`<baseRoot>/<runToken>-<nonce>/{home-claude,home-agy,tmp,control}`, mode `0o700`), sets `HOME`, `TMPDIR`,
   `TMP`, `TEMP`, and (for Claude) `CLAUDE_CODE_TMPDIR` to avoid hardcoded `/tmp/claude-<uid>`,
   reuses the directory across turns/resumes of the same Run, and removes it via
   `resolveContainedTarget` when the Run reaches a non-operable terminal status or on host disposal.
4. **Disclosed broad mounts & residual surfaces**:
   - **`claude` Keychain lookup (`keychain-symlink`)**: when `~/.claude/.credentials.json` is absent,
     `ScratchHomeManager` symlinks `<scratchHome>/Library/Keychains` to the operator's
     `~/Library/Keychains` and grants read-only Seatbelt access (`file-read*`, never `file-write*`)
     alongside `mach-lookup` (`securityd`). Any item in the unlocked login Keychain could be queried
     by a sandboxed Claude process unless the operator uses file-backed `.credentials.json` (staged
     at `0o600` without symlinking `Keychains`) or an explicit API key.
   - **`agy` ephemeral loopback (`localhost:*`)**: `agy acp` spawns a local Antigravity language
     server listening on `127.0.0.1:0`, so the Agy profile permits loopback `localhost:*`
     bind/inbound/outbound while denying all non-loopback network outbound (`EPERM`). Other
     unrelated services bound to `127.0.0.1` remain reachable from a sandboxed Agy process; staged
     `antigravity-oauth-token` and `installation_id` copies live inside the Run's mode-`0o700`
     scratch `HOME` (`0o600`) until cleanup.
   - **Credential directories explicitly denied**: `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.kube`,
     `~/.docker`, Chrome/Firefox/Safari profile directories, and
     `~/.gemini/antigravity-browser-profile` are explicitly denied with `(deny file-read* ...)`.
   - **Mach lookup surface**: `mach-lookup` is narrowed to an explicit minimal service allowlist
     (`seatbelt-profile.ts`; Keychain Mach services granted only when `allowReadOnlyKeychains` is
     true, excluding `mDNSResponder`, `LaunchServices`, `nsurlsessiond`, and pasteboard).
   - **Proxy authentication residual**: per-attempt `Proxy-Authorization: Basic` is supported by
     `sandbox-egress-proxy.ts` (`requireProxyAuth`) but left disabled by default in production wiring
     for CLI proxy-auth compatibility, so unrelated local processes can reach the ephemeral loopback
     CONNECT proxy (to the backend's closed provider allowlist only) during an active turn.

### 14.2 Claude `--settings` pinning & enqueue-time frozen skills

- When `osSandboxMode === 'seatbelt-darwin'` wraps `claude`, `os-sandbox-runtime.ts` writes a
  mode-`0o600` JSON file inside the Run's host-immutable read-only `control/` directory setting
  `disableAllHooks: true`, `enableAllProjectMcpServers: false`, `permissions.allow: []`, and
  explicit `permissions.deny` rules matching withheld capabilities, read-only/non-git write
  profiles, and sensitive credential globs, passed to `dist/acp-stdio-bridge.js` via validated
  `--claude-settings <absPath>` and `--claude-setting-sources user` flags (plus
  `--claude-disable-slash-commands` on standard Phase turns, kept off only for read-only built-in
  native-review `/code-review` and `/security-review` helper turns).
- Regardless of sandbox mode, `src/lib/frozen-skills.ts` freezes workspace-contained skill files
  once at enqueue into the additive optional `WorkflowRunPipeline.frozenSkills` /
  `FeatureRequest.frozenSkills` fields (no SQLite schema bump; compatible with current
  `schema_version = 10` and pre-v10 snapshots). Both `inline-instruction` (`/skill` tokens outside
  code fences/backticks, taking precedence per `PromptBuilder.taskInstructionFor`) and `named-skill`
  (`phase.skill`) forms are captured using `openWithinRoot` (`O_NOFOLLOW`, bounded to 128 KiB/file,
  16 skills/Phase, 512 KiB total) across standalone launches, composable/connected workflow launches,
  and non-composed enqueue commands. Every dispatch and resume (including `resumePrompt` and
  `contextPolicy` `acpPromptBlocks` handoff turns) re-verifies `sha256:` and byte length before
  spawn (`FrozenSkillIntegrityError` on mismatch, classified as `frozen-skill-integrity`) and
  binds the exact enqueue bytes without re-reading disk. `AgentConfigAckGate` continues scanning
  workspace agent configs before every Phase.

### 14.3 Observed live qualification evidence (`darwin/arm64`, 2026-12-07)

Captured via `node scripts/sandbox-profile-qualify.mjs` on `2026-12-07T05:12:59.735Z` on
`darwin/arm64` (macOS `27.2.1`, build `26B131`, Node `v24.21.0`, `/usr/bin/sandbox-exec`), zero
credential bytes logged:

| Backend | Observed version | Shipped ACP transport | Auth staging | Turn 1 & cross-process `session/load` resume | Permitted proxy egress (`:443`) | Refused proxy targets (`403`) | Kernel/negative probes refused |
|---|---|---|---|---|---|---|---|
| `claude` | `2.1.335 (Claude Code)` | `bridge-stdio-v1` (`claude-acp-bridge`) + `--claude-settings` / `--claude-setting-sources user` | `keychain-symlink` (read-only) | Pass (`ACK_ALPHA7391` → resumed fresh process recalled `ALPHA7391`) | `api.anthropic.com:443` (`36` tunnels) | `example.com:443`, `1.1.1.1:443`, `http-plain`, `http-intake.logs.us5.datadoghq.com:443`, `mcp-proxy.anthropic.com:443` (`8` denied) | Direct IPv4 TCP (`EPERM`), direct UDP/53 DNS (`EPERM`), descendant TCP (`EPERM`), synthetic SSH/AWS/GPG/browser reads, outside-workspace write |
| `agy` | `1.5.25` | `native-stdio-v1` (`agy-acp-native`) | `oauth-token-copy` (`0o600`, no Keychain) | Pass (`ACK_BRAVO4826` → resumed fresh process recalled `BRAVO4826`) | `aicode.googleapis.com:443`, `daily-cloudcode-pa.googleapis.com:443`, `oauth2.googleapis.com:443`, `www.googleapis.com:443` (`17` tunnels) | `example.com:443`, `1.1.1.1:443`, `http-plain`, `lh3.googleusercontent.com:443` (`5` denied) | Direct IPv4 TCP (`EPERM`), direct UDP/53 DNS (`EPERM`), descendant TCP (`EPERM`), synthetic SSH/AWS/GPG/browser reads, outside-workspace write |

Workflow write-profile observations on the same tuple: `git-write` branch/commit succeeded;
`workspace-write` workspace edit, sidecar write, and `git status` (`GIT_OPTIONAL_LOCKS=0`) succeeded
while `.git/hooks/` write was refused; `read-only` blocked arbitrary workspace writes while allowing
the literal authorized `phase-message.env` sidecar write.

Hardened follow-up verification (`2026-12-07T05:42:23.416Z`, same tuple) after tightening SBPL to an
explicit minimal `mach-lookup` allowlist (Keychain Mach services granted only when
`allowReadOnlyKeychains` is true; `mDNSResponder`, `LaunchServices`, `nsurlsessiond` excluded),
scoping local Unix sockets to scratch roots, moving pinned settings and SBPL profiles into a
read-only `control/` directory, denying writes to `<ws>/.schegent` outside literal authorized
sidecars, partitioning scratch `HOME` per `(runId, backend)`, removing the blanket `~/.local` read
root, pinning proxy DNS resolution against non-global IPs (risk reduction against DNS-rebinding/SSRF),
and enabling `--claude-disable-slash-commands`:
- `agy 1.5.25`: full turn 1 (`ACK_BRAVO4826`) and cross-process resume turn 2 (`BRAVO4826`) passed
  (`17` allowed / `5` denied tunnels; all negative probes refused).
- `claude 2.1.335`: Seatbelt + bridge + read-only Keychain lookup + pinned `--settings` +
  `--disable-slash-commands` + DNS-pinned proxy completed `14` TLS tunnels to `api.anthropic.com:443`
  and received an authenticated API quota response (operator weekly limit reached at `05:42Z`;
  all `6` denied proxy targets and all negative probes refused).

Round 10 `M140` re-qualification (`2026-12-25T22:28:40.095Z`, same `darwin/arm64` tuple, macOS
`27.2.1` build `26B131`, Node `v24.21.0`) after replacing the inline copies in
`scripts/sandbox-profile-qualify.mjs` with esbuild-loaded shipped modules (`shippedModulesLoaded: true`,
exercising `M109` arbitrary-depth APFS case-insensitive `.git` deny regex, `M119` linked-worktree
`gitdir`/`commondir` back-pointer validation and SBPL rule ordering, and `L033` `//` Claude deny
rules):
- Workflow write-profile checks: all 6 passed (`gitWriteCommitAllowed`,
  `workspaceWriteEditAndSidecarAllowed`, `workspaceWriteSchegentAuditDenied`,
  `workspaceWriteGitDenied`, `readOnlyWorkspaceWriteDenied`, `readOnlyAuthorizedSidecarAllowed`).
- `claude 2.1.340 (Claude Code)` (`bridge-stdio-v1` + `--claude-settings`): Turn 1 (`ACK_ALPHA7391`)
  and cross-process `session/load` resume Turn 2 (`ALPHA7391`) passed (`35` allowed tunnels to
  `api.anthropic.com:443`; `11` denied targets including `example.com:443`, `1.1.1.1:443`,
  `http-plain`, `http-intake.logs.us5.datadoghq.com:443`, and `mcp-proxy.anthropic.com:443`; all
  direct TCP/UDP/descendant/synthetic-credential/outside-write negative probes refused).
- `agy 1.6.4` (`native-stdio-v1`): Turn 1 (`ACK_BRAVO4826`) and cross-process `session/load` resume
  Turn 2 (`BRAVO4826`) passed (`16` allowed tunnels to `aicode.googleapis.com:443`,
  `daily-cloudcode-pa.googleapis.com:443`, `www.googleapis.com:443`; `5` denied targets including
  `example.com:443`, `1.1.1.1:443`, `http-plain`, `lh3.googleusercontent.com:443`; all negative
  probes refused).

**Section 12 network filtering caveat**: Direct UDP/53 DNS, direct literal IPv4 TCP, disallowed
proxy host `CONNECT`, literal IP `CONNECT`, plain HTTP proxy requests, and descendant shell child
direct TCP were all observed refused. Schegent does **not** MITM encrypted TLS tunnels, so an
in-tunnel HTTP redirect served by an allowed provider host is uninspected until the client opens a
new `CONNECT` to the redirect target (which the proxy refuses with `403`). Therefore section 10's
`network` cells remain unchanged (`unsupported` for unwrapped defaults) and no blanket filtering
claim is added to `EVIDENCE_MATRIX`.

### 14.4 Linux deferral (`bubblewrap` / Landlock)

`buildLinuxBubblewrapPrototype` (`src/services/os-sandbox/seatbelt-profile.ts`) emits a pure
`bwrap` argv prototype (`--unshare-all`, `--die-with-parent`, `--new-session`, `--ro-bind` system
roots, Phase-effect workspace/`.git` mounts, per-Run scratch `HOME`/`/tmp`) permanently tagged
`qualified: false`, `status: 'deferred-unqualified'`. `bwrap` is absent on this `darwin/arm64`
checkout and no Linux kernel or Landlock sandbox run has been observed; Linux wrapper qualification
(including a loopback proxy relay under `--unshare-net`) is deferred until a Linux host run is
performed and recorded.

<!-- Source: src/contracts/os-sandbox.ts -->
<!-- Source: src/contracts/frozen-skills.ts -->
<!-- Source: src/lib/frozen-skills.ts -->
<!-- Source: src/services/os-sandbox/os-sandbox-runtime.ts -->
<!-- Source: src/services/os-sandbox/seatbelt-profile.ts -->
<!-- Source: src/services/os-sandbox/sandbox-egress-proxy.ts -->
<!-- Source: src/services/os-sandbox/scratch-home.ts -->
<!-- Source: src/services/os-sandbox/claude-settings-pin.ts -->
<!-- Source: scripts/sandbox-profile-qualify.mjs -->
