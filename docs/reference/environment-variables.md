# Environment Variables Reference

This reference documents every environment variable read, forwarded, injected, or scrubbed by Schegent at runtime, inside the optional macOS Seatbelt OS sandbox, during Git subprocess execution, and in local build/verification scripts.

<!-- Source: ../../src/runner/spawn-env.ts -->
<!-- Source: ../../src/services/os-sandbox/os-sandbox-runtime.ts -->
<!-- Source: ../../src/services/acp-runtime/profiles.ts -->
<!-- Source: ../../src/runner/native-review-launch.ts -->
<!-- Source: ../../src/lib/host-git-config.ts -->
<!-- Source: ../../scripts/review-cadence.mjs -->

## Child-process environment forwarding policy

Backend CLI processes (`claude`, `codex`, `agy`) and the credit watchdog receive an environment constructed by `src/runner/spawn-env.ts` according to `schegent.cli.environmentMode`, `schegent.cli.environmentAllowlist`, and the deprecated `schegent.cli.inheritEnvironment` toggle:

- **`allowlist` (default):** Forwards only the required non-secret OS bootstrap variables below (`REQUIRED_PROCESS_ENV_NAMES` + `LC_*`), any variable **names** explicitly listed in `schegent.cli.environmentAllowlist`, and Schegent-controlled runtime overlays.
- **`minimal`:** Forwards only Schegent-controlled runtime overlays (no ambient host environment). Note: on macOS, omitting `USER` can prevent the Claude CLI from finding OAuth credentials in the macOS login Keychain (`Not logged in`).
- **`inherit`:** Copies the full VS Code extension-host `process.env` before applying Schegent-controlled overlays.
- **Precedence:** Setting the deprecated `schegent.cli.inheritEnvironment` to `false` (or a non-boolean invalid value) forces `minimal` regardless of `schegent.cli.environmentMode`.

<!-- executable-example: env-policy-precedence -->

```
| inheritEnvironment | environmentMode | environmentAllowlist | effectiveMode | inheritProcessEnv | forwardedAllowlist |
|--------------------|-----------------|----------------------|---------------|-------------------|--------------------|
| (unset)            | (unset)         | (unset)              | allowlist     | no                | (empty)            |
| true               | allowlist       | HTTPS_PROXY          | allowlist     | no                | HTTPS_PROXY        |
| true               | inherit         | HTTPS_PROXY          | inherit       | yes               | (omitted)          |
| true               | minimal         | HTTPS_PROXY          | minimal       | no                | (omitted)          |
| false              | inherit         | HTTPS_PROXY          | minimal       | no                | (omitted)          |
| false              | allowlist       | HTTPS_PROXY          | minimal       | no                | (omitted)          |
| "false"            | inherit         | HTTPS_PROXY          | minimal       | no                | (omitted)          |
| 1                  | inherit         | HTTPS_PROXY          | minimal       | no                | (omitted)          |
| true               | Inherit         | HTTPS_PROXY          | allowlist     | no                | HTTPS_PROXY        |
| true               | unexpected      | HTTPS_PROXY          | allowlist     | no                | HTTPS_PROXY        |
```

### Required bootstrap variables (`allowlist` mode)

The following non-secret variables are copied automatically from the extension host when present (`REQUIRED_PROCESS_ENV_NAMES` in `src/runner/spawn-env.ts`):

- **Executable & shell discovery:** `PATH`, `Path`, `PATHEXT`, `SHELL`, `TERM`, `COMSPEC`
- **Home, account identity & config dirs:** `HOME`, `USERPROFILE`, `USER`, `LOGNAME`, `USERNAME`, `APPDATA`, `LOCALAPPDATA`
- **Temp & OS roots:** `TMPDIR`, `TMP`, `TEMP`, `SystemRoot`, `SYSTEMROOT`, `WINDIR`
- **Locale:** `LANG`, `LC_ALL`, and any `LC_*` variable

To pass proxy or API variables (`HTTPS_PROXY`, `HTTP_PROXY`, `NODE_EXTRA_CA_CERTS`, `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, etc.), add their **names** (never values) to `schegent.cli.environmentAllowlist`.

## Host-injected variables for Phase invocations

| Variable | Set when | Purpose |
|---|---|---|
| `SCHEGENT_PHASE` | Every Phase invocation and backend probe (`runner-probe`) | Active Phase identifier. |
| `SCHEGENT_ITERATION` | Every Phase invocation (`1`-based; `0` during probe) | Current retry-loop iteration number. |
| `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` | `schegent.claude.autoCompactPctOverride` is set (`1`–`100`), or forced to `'1'` during session compaction/reuse | Overrides the Claude Code CLI auto-compaction threshold percentage. |

## macOS Seatbelt OS sandbox overrides (`seatbelt-darwin`)

When `schegent.backend.osSandboxMode` is `"seatbelt-darwin"` on local `darwin/arm64`, `src/services/os-sandbox/os-sandbox-runtime.ts` isolates the child environment:

| Action | Variables | Purpose |
|---|---|---|
| **Injected / overridden** | `HOME`, `TMPDIR`, `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_CACHE_HOME` | Pointed at the per-Run backend-isolated scratch directory outside the workspace. |
| **Injected / overridden** | `HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY` (`localhost,127.0.0.1`) | Routes outbound HTTPS traffic through Schegent's loopback allowlisting `CONNECT` proxy. |
| **Injected (Claude only)** | `CLAUDE_CODE_TMPDIR` | Redirects Claude Code temporary files into the per-Run scratch `TMPDIR`. |
| **Stripped** | `ALL_PROXY`, `CLAUDE_CONFIG_DIR` | Prevents proxy bypass or re-binding back to the operator's real `~/.claude` directory. |

## ACP bridge and standalone scanner loader scrubbing

Before launching the host-owned stdio ACP bridge (`src/services/acp-runtime/profiles.ts`) or the standalone `codex-security` native review scanner (`src/runner/native-review-launch.ts`), Schegent strips dynamic-linker and Node/OpenSSL preload injection variables from the child environment:

- **Stripped from bridge and scanner spawns:** `NODE_OPTIONS`, `NODE_COMPILE_CACHE`, `LD_PRELOAD`, `LD_LIBRARY_PATH`, `LD_AUDIT`, `OPENSSL_CONF`, `OPENSSL_MODULES`, `OPENSSL_ENGINES`, and any `DYLD_*` variable (case-insensitive).
- **Stripped on `codex` security-scanner launches:** `CODEX_SECURITY_PROJECT_CONFIG`.
- **Bridge Electron helper toggle:** `profiles.ts` strips ambient `ELECTRON_RUN_AS_NODE` and sets `ELECTRON_RUN_AS_NODE=1` on the host-owned bridge process; `src/services/acp-runtime/bridges/acp-stdio-bridge-helpers.ts` strips `ELECTRON_RUN_AS_NODE` again before spawning downstream provider CLIs.

## Host Git subprocess scrubbing

Every host-spawned `git` process (checkpoints, execution lanes, change review) builds its environment via `buildHostGitEnv` (`src/lib/host-git-config.ts`) and passes `-c core.hooksPath=/dev/null -c core.fsmonitor=false` on argv:

- **Injected:** `GIT_TERMINAL_PROMPT=0` (prevents interactive credential hangs).
- **Stripped:** All dangerous repository/hook/transport override variables in `HOST_GIT_STRIPPED_ENV` (including `GIT_DIR`, `GIT_WORK_TREE`, `GIT_COMMON_DIR`, `GIT_INDEX_FILE`, `GIT_OBJECT_DIRECTORY`, `GIT_ALTERNATE_OBJECT_DIRECTORIES`, `GIT_CONFIG`, `GIT_CONFIG_GLOBAL`, `GIT_CONFIG_SYSTEM`, `GIT_CONFIG_PARAMETERS`, `GIT_CONFIG_COUNT`, `GIT_CONFIG_KEY_*`, `GIT_CONFIG_VALUE_*`, `GIT_SSH`, `GIT_SSH_COMMAND`, `GIT_ASKPASS`, `GIT_EXEC_PATH`, `GIT_TEMPLATE_DIR`).

## Build, verification, and release script variables

These variables control repository scripts under `scripts/` (never read by the runtime extension host):

| Variable | Consumed by | Values & effect |
|---|---|---|
| `NODE_ENV` | `scripts/build-identity.mjs`, `esbuild.config.mjs`, Vite | `'production'` marks release build identity and invalidates cached development build stamps. |
| `SCHEGENT_FORCE_REBUILD` | `scripts/build-reuse.mjs` | Set to `'1'` to bypass build-stamp reuse and force fresh host/webview compilation. |
| `SCHEGENT_RELEASE_UNQUALIFIED` | `scripts/require-local-gate.mjs`, `scripts/prepare-release.mjs` | Set to `'1'` to prepare a private local candidate when backend qualification is stale or absent, explicitly recording unqualified posture in the release receipt. |
| `SCHEGENT_DETERMINISTIC_CLOCK` | `scripts/review-cadence.mjs`, `scripts/verify-deterministic.mjs` | Set to `'commit'` to evaluate dated review records against Git `HEAD`'s commit timestamp instead of wall-clock time (refused by `npm run gate:record`, which requires the live clock). |
| `SCHEGENT_REFERENCE_TIME` | `scripts/review-cadence.mjs`, `scripts/verify-deterministic.mjs` | Explicit ISO-8601 UTC timestamp for deterministic review-date evaluation (mutually exclusive with `SCHEGENT_DETERMINISTIC_CLOCK`; refused by `npm run gate:record`). |
