# Backends and Sandboxing

Schegent drives installed local CLI coding agents over a host-owned stdio **Agent Client Protocol (ACP v1 JSON-RPC)** boundary (`AcpBackedRunner`). This guide covers backend capabilities, permission grants, ACP profiles, the optional macOS Seatbelt OS sandbox, environment forwarding, and process liveness/resume rules.

<!-- Source: ../../src/runner/acp-backed-runner.ts -->
<!-- Source: ../../src/runner/backend-runner-factory.ts -->
<!-- Source: ../../src/services/os-sandbox/os-sandbox-runtime.ts -->

## Supported backends comparison

| Backend | Default executable | ACP profile (`auto`) | Permission posture | Spend denomination | Native OS sandbox |
|---|---|---|---|---|---|
| `claude` (**Claude Code**, default) | `claude` (`schegent.cli.path`) | `claude-acp-bridge` | `--dangerously-skip-permissions` (approval prompts are off; acts without asking) | USD + tokens | None (`uncontainedBackends` opt-in required; optional `seatbelt-darwin` on macOS arm64) |
| `codex` (**Codex**) | `codex` (`schegent.codex.path`) | `codex-acp-bridge` | `exec --json --sandbox workspace-write` (OS-enforced workspace-write sandbox; `.git` read-only) | Tokens only | Native `workspace-write` sandbox on qualified tuples (see [Backend containment qualification](../reference/backend-containment-qualification.md)) |
| `agy` (**Agy**) | `agy` (`schegent.agy.path`) | `agy-acp-native` | `--dangerously-skip-permissions --output-format stream-json` (approval prompts are off; acts without asking) | Tokens only | None (`uncontainedBackends` opt-in required; optional `seatbelt-darwin` on macOS arm64) |

Prompts are always delivered over **stdin** (never CLI argv) for every backend, preventing prompt exposure in OS process listings (`ps`). Because `codex` keeps `.git` read-only under `--sandbox workspace-write`, any Phase declaring `sideEffects: git` is **refused** on `codex` and requires a Git-capable runner (`claude` or `agy`).

### ACP profile qualification matrix

Schegent's `schegent.acp.profile` setting (`application`-scoped, default `auto`) maps each backend to its built-in stdio ACP profile. Specifying an explicit profile pins dispatch and refuses mismatched backend capability tuples (`profile-unqualified`).

Qualified profiles on `darwin/arm64`: 3

| Profile ID | Kind | Status (`darwin/arm64`) | Target backend | Notes |
|---|---|---|---|---|
| `claude-acp-bridge` | `bridge` | `qualified` | `claude` | Host-shipped `dist/acp-stdio-bridge.js` stdio JSON-RPC bridge. |
| `codex-acp-bridge` | `bridge` | `qualified` | `codex` | Host-shipped `dist/acp-stdio-bridge.js` stdio JSON-RPC bridge. |
| `agy-acp-native` | `native` | `qualified` | `agy` | Native stdio ACP v1 JSON-RPC transport. |

**Unqualified platform & remote boundary:** On remote VS Code extension hosts (Remote SSH, Dev Containers, WSL), Schegent's host locality classifier refuses ACP launch before spawning any process (`profile-unqualified` / remote-host refusal). Linux desktop and Windows tuples ship unqualified.

**ACP transport limits:**
- Handshake (`initialize`), `session/new`, and `session/load` timeout: **5 seconds** each.
- Maximum JSON-RPC frame and encoded prompt size: **2 MiB** (`frame-oversized`); undecoded buffer cap: **8 MiB**; max outstanding requests: **64**.
- Cancellation timeout: **5 seconds** before POSIX process-tree escalation (`SIGTERM` → `SIGKILL`).
- The host advertises neither ACP filesystem nor terminal RPC methods; stderr is never parsed as protocol and its retained tail is sanitized of control escapes.

## Uncontained backend consent (`schegent.backend.uncontainedBackends`)

Because `claude` and `agy` execute with approval prompts disabled and no native OS sandbox, model-generated tool calls run with **your local user authority** (your files, credentials, and network). Untrusted repository content can influence the model through files, instructions, or tool output.

- `schegent.backend.uncontainedBackends` defaults to `[]` and is `application`-scoped (User settings only—a workspace `.vscode/settings.json` cannot grant it).
- Grants are **per backend**: allowing `agy` never allows `claude`.
- Unqualified `codex` versions or platforms are refused like uncontained backends until explicitly named.
- Updating a CLI binary at the same path invalidates its observed version probe; the next launch re-verifies the binary identity and containment tuple.

<!-- executable-example: uncontained-grant-scope -->

```
| backend | version minor | granted    | outcome |
|---------|---------------|------------|---------|
| claude  | 2.1           | (none)     | refused |
| agy     | 1.4           | (none)     | refused |
| codex   | 0.163         | (none)     | admitted |
| claude  | 2.1           | agy        | refused |
| agy     | 1.4           | agy        | admitted |
| claude  | 2.1           | claude     | admitted |
| agy     | 1.4           | claude     | refused |
| codex   | 0.164         | claude     | refused |
| codex   | 0.164         | codex      | admitted |
| claude  | 2.1           | claude,agy | admitted |
```

These examples assume a trusted primary macOS arm64 window, a resolved executable, and first use with no prior binding (`src/services/containment-qualification/admission.ts`).

### Native review scanner consent (`codex-security`)

`codex` Phases declaring `nativeReview: security` execute the standalone uncontained `codex-security` review scanner (`mechanism: 'none'`). Granting `codex` in `uncontainedBackends` **never** admits `codex-security`. Launching requires both:
1. Adding `codex-security` to `schegent.backend.uncontainedScanners` (application-scoped, default `[]`), **and**
2. Binding the resolved executable fingerprint for the workspace via **Command Palette → `Schegent: Grant Native Review Scanner`** (`schegent.grantNativeReviewScanner`).

Revoke both at any time via **`Schegent: Revoke Native Review Scanner`** (`schegent.revokeNativeReviewScanner`).

## macOS Seatbelt OS sandbox (`seatbelt-darwin`)

On local macOS arm64 with `/usr/bin/sandbox-exec`, you can opt into host-enforced OS containment for uncontained backends (`claude` and `agy`) by setting:

```json
{
  "schegent.backend.osSandboxMode": "seatbelt-darwin"
}
```

(`codex` continues to use its native `--sandbox workspace-write`.)

What `seatbelt-darwin` enforces:
1. **Default-deny Seatbelt profile (`(deny default)`):** Denies reads/writes to sensitive real-home credential roots (`~/.ssh`, `~/.aws`, `~/.gnupg`, etc.) and protects `.schegent/` evidence and SQLite storage files.
2. **Phase-effect write narrowing:** Restricts filesystem writes based on the Phase's declared `sideEffects` (`none` vs. `workspace` vs. `git`) and narrows arbitrary-depth `.git` access and linked-worktree `gitdir`/`commondir` paths.
3. **Per-Run isolated scratch `HOME` & `TMPDIR`:** Creates a backend-isolated scratch `HOME`, `TMPDIR`, `XDG_*`, and immutable read-only `control` directory outside the workspace, setting `CLAUDE_CODE_TMPDIR` and pinning Claude `--settings` while stripping `ALL_PROXY` and `CLAUDE_CONFIG_DIR`.
4. **Loopback HTTPS `CONNECT` egress proxy:** Injects `HTTP_PROXY`, `HTTPS_PROXY`, and `NO_PROXY=localhost,127.0.0.1` pointing to a host-owned loopback allowlist proxy so outbound network traffic is constrained to authorized endpoints.
5. **Fail-closed:** On unsupported platforms or if `/usr/bin/sandbox-exec` is unavailable, launch fails closed rather than silently falling back to unwrapped execution. Explicit `schegent.backend.uncontainedBackends` acceptance is still required.

## Environment forwarding and ephemeral vendor sessions

- **Environment forwarding (`schegent.cli.environmentMode`):** Defaults to `allowlist` with an empty `schegent.cli.environmentAllowlist`. Only non-secret OS bootstrap variables (`PATH`, `HOME`, `USER`, `TMPDIR`, locale, etc.) are forwarded so ambient cloud, npm, and signing tokens in your shell do not leak to the agent. Add explicit variable **names** (like `HTTPS_PROXY`, `NODE_EXTRA_CA_CERTS`, `ANTHROPIC_API_KEY`) to `schegent.cli.environmentAllowlist`, or choose `minimal` / `inherit`. See [Environment variables](../reference/environment-variables.md).
- **Ephemeral vendor sessions (`schegent.privacy.ephemeralVendorSessions`):** Opt-in risk-reduction toggle (default `false`, read dynamically per invocation) requesting CLI no-persistence flags where supported:
  - `claude`: passes `--no-session-persistence` and disables `-c`, `--resume`, and pre-phase session compaction.
  - `codex`: passes `exec --ephemeral`.
  - `agy`: exposes no equivalent no-persistence flag in observed CLI builds (documented honestly in [Storage, retention, and autonomy bounds](../reference/storage-and-retention-bounds.md)).

## Per-phase capability sets

A Phase's `capabilities` list (`workspace-write`, `outside-workspace-write`, `process-spawn`, `network`) expresses **tool-access restriction, not OS isolation**. When a Phase requests a narrower capability set than the backend's enforcement plan can uphold, Schegent refuses dispatch before spawning and emits a `capability-refused` audit event.

## Process liveness, resume policy, and shutdown

Before resuming an interrupted Run after a reload or crash, Schegent inspects the recorded spawn identity and classifies process liveness into one of five verdicts:

<!-- resume-on:start -->
Permits a resume: `dead`, `unrecorded`, `unanswerable`
<!-- resume-on:end -->

<!-- liveness-verdicts:start -->
All verdicts: `alive`, `dead`, `unrecorded`, `unanswerable`, `orphaned-group`
<!-- liveness-verdicts:end -->

**What `orphaned-group` requires from the operator:** The original backend process exited, but child processes it spawned are still alive in its process group. Starting a new attempt beside them would risk concurrent writes to the same workspace. Schegent declines automatic resume, logs a `run-resume-declined-orphan-alive` audit event with `liveness: 'orphaned-group'`, and waits until you terminate those lingering processes and click **Resume**.

**Ordered shutdown:** On window close, Schegent closes queue admission first, cancels active ACP turns (waiting up to 5 seconds before POSIX process-tree escalation), drains evidence writers, and releases execution leases and window primacy.

### Permanent OS-level residuals (pure Node.js runtime)

Because Schegent uses Node.js built-ins without shipping compiled native C/Rust addons:
- POSIX directory-descriptor-relative atomic syscalls (`openat` / `renameat`) are approximated via canonical path resolution and `O_NOFOLLOW` open guards (`src/lib/safe-open.ts`), leaving narrow TOCTOU windows against hostile concurrent local symlink racers.
- Windows process-tree termination relies on `taskkill /T /F` rather than native Win32 Job Objects, and Windows reparse-tag inspection uses Node filesystem primitives.
- macOS SQLite runs with `WAL` and `synchronous = FULL` (not `PRAGMA fullfsync = ON`), so sudden OS power loss can lose recent transactions on macOS disk caches.
