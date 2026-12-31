![Schegent banner](assets/banner.png)

# Schegent

Schegent is a local-first VS Code extension that queues development Tasks, executes versioned Workflows of AI-backed Phases, and projects Run evidence into a sidebar and dashboard. It orchestrates installed `claude`, `codex`, or `agy` CLIs inside your workspace over local stdio ACP transport; it does not provide a hosted control plane, ship built-in process definitions, or promise offline AI execution.

There are two authored definition kinds: a **Phase** is one AI-backed step with explicit prompt, verification, capability, and retry rules, and a **Workflow** is a composable graph whose nodes target Phases or child Workflows.

<!-- Source: package.json -->
<!-- Source: src/extension.ts -->
<!-- Source: src/runner/backend-runner-factory.ts -->
<!-- Source: src/config/pipeline-config.ts -->

## Technology and runtime requirements

- **Extension host:** VS Code extension written in TypeScript and bundled to CommonJS at `dist/extension.js` (plus `dist/acp-stdio-bridge.js` and typed read workers via esbuild).
- **Webview UI:** Svelte 5 + Vite 7 application providing the compact Activity Bar sidebar and the 6-route full-window Dashboard (`Queues`, `History`, `Metrics` with `Overview` and `Reports` tabs, `System Log`, `Builder`, `Settings`).
- **Node.js and VS Code floors:** Source builds require Node.js `^22.22.3` or `^24.15.0` (pinned development runtime in `.nvmrc`: `24.19.0`). The VSIX declares a **VS Code 1.107.0 API floor** (`engines.vscode: "^1.107.0"`, `@types/vscode` pinned exact to `1.107.0` with no range operator) and enforces a two-tier `node:sqlite` runtime policy before relocation or WAL writes:
  - Hosts below **SQLite `3.50.4`** or lacking `DatabaseSync.prototype.isTransaction` fail closed (`SqliteUnsupportedEngineError`).
  - Hosts on **SQLite `3.50.4`–`3.51.2`** with `db.isTransaction` (including VS Code `1.107.0`–`1.124.x` and compatible Electron 39 hosts) open with operational writes enabled and log a sanitized WAL-reset warning.
  - **VS Code `1.125.0` or newer** (observed Electron `42.2.0`, Node `24.15.0`, SQLite `3.51.3`) meets the recommended WAL-reset-fixed `3.51.3+` floor.
- **English-only UI:** Command titles, settings, dialogs, and webview text are authored in English only without a localization layer.
- **Local persistence:** After a one-time cutover in a trusted primary window, structured operational and catalog state (Queues, Tasks, Runs, connected Workflows, live `steps` and `attempts`, usage ledger, handoffs, lanes, and reports) is stored in embedded `node:sqlite` outside the workspace at `<globalStorageUri>/sqlite/<scope>/schegent-state.db` (**Schema 10 / `min_reader_version = 10`**, WAL mode, `synchronous = FULL`). Audit logs (SHA-256 hash-chained JSONL v3), raw transcripts, transport logs, failure records, and ownership fences stay in workspace-local `.schegent/` files. See [Security, privacy, and storage](docs/user/security-privacy-and-storage.md) and [SQLite rollback runbook](docs/reference/sqlite-rollback-runbook.md).
- **Testing:** Vitest for host, contract, lint, performance, eval, and webview suites; Playwright for visual and accessibility tests; `@vscode/test-electron` for live VS Code extension-host integration tests.

<!-- Source: package.json -->
<!-- Source: webview-ui/package.json -->
<!-- Source: esbuild.config.mjs -->
<!-- Source: src/contracts/sqlite-store/schema-types.ts -->
<!-- Source: src/services/sqlite-store/storage-location-resolver.ts -->

## Quickstart

Schegent is currently distributed from source as a local VSIX (no published GitHub Release or Marketplace listing; see [RELEASE.md](RELEASE.md)).

1. **Build and install the VSIX locally:**

   ```bash
   nvm use
   npm ci
   npm --prefix webview-ui ci
   npm run build
   npm run package
   code --install-extension schegent-0.2.0.vsix --force
   ```

2. **Authenticate at least one backend CLI** (`claude`, `codex`, or `agy`) and ensure it is available on `PATH` or configured in VS Code Settings (`schegent.cli.path`, `schegent.codex.path`, `schegent.agy.path`).
3. **Open a disposable, trusted Git workspace** containing `.specify/` or `.schegent/` (or run **Schegent: Open Dashboard** from the Command Palette).
4. **Approve backend permissions:** The default backend (`claude`) runs without an OS sandbox, so a fresh install refuses its first Run until you approve adding `claude` to `schegent.backend.uncontainedBackends` (an application-scoped User setting) or switch to a sandboxed backend (`codex`).
5. **Import definitions and launch a Workflow:** Schegent ships an empty catalog. Open **Dashboard → Builder**, click **Import…**, choose a `schegent/v1` Workflow YAML file (such as `examples/speckit-new-feature.workflow.yaml` in a Speckit-initialized repository, or paste the minimal starter Workflow from the [Quickstart guide](docs/user/quickstart.md) and click **Check**), then click **Confirm import**. Open **Queues → Default queue → Add work**, click your Workflow under **Workflows** to open its launch form, supply inputs, and click **Add task**. When an empty queue enters **Waiting to start** (`idle-pending`), click **Start queue → Start now** (and approve any pre-run Git mutation-plan or repository agent-config modal if prompted). Composable Workflows launch from a Queue's **Add work** drawer rather than `Schegent: Run Autonomous Workflow` (which starts legacy `Pipeline` catalogs when present, and in Workflow-only workspaces reveals the Schegent view and points to **Add work**).

Read [Quickstart guide](docs/user/quickstart.md) for the complete walkthrough, including egress disclosures before your first live Run.

<!-- Source: package.json -->
<!-- Source: RELEASE.md -->
<!-- Source: examples/speckit-new-feature.workflow.yaml -->
<!-- Source: src/services/backend-capability-service.ts -->

## Documentation

Choose your path based on your goal:

| Persona | Start here | Reference & deep dive |
|---|---|---|
| **End Users & Operators** | [Quickstart guide](docs/user/quickstart.md) | [Concepts](docs/user/concepts-and-capabilities.md), [Authoring Phases & Workflows](docs/user/authoring-phases-and-workflows.md), [Workflows & Use Cases](docs/user/workflows-and-use-cases.md), [Backends & Sandboxing](docs/user/backends-and-sandboxing.md), [Troubleshooting & Recovery](docs/user/troubleshooting-and-recovery.md) |
| **External Developers & Contributors** | [CONTRIBUTING.md](CONTRIBUTING.md) | [Codebase Architecture](ARCHITECTURE.md), [Developer Hub](docs/developer/README.md), [Local Development & Testing](docs/developer/local-development-and-testing.md), [Extending Schegent](docs/developer/extending-schegent.md), [Coding Standards & Invariants](docs/developer/coding-standards-and-invariants.md) |
| **Reference & Security** | [Documentation Hub](docs/README.md) | [Commands](docs/reference/commands.md), [Settings](docs/reference/settings.md), [API & IPC Reference](docs/reference/api-and-cli.md), [Process YAML](docs/reference/process-yaml.md), [Threat Model](docs/reference/threat-model.md), [SECURITY.md](SECURITY.md) |

<!-- Source: docs/README.md -->
<!-- Source: docs/user/quickstart.md -->
<!-- Source: docs/developer/README.md -->

## Support matrix

Distinguish three separate claims: **source buildability**, the **container Linux arm64 leg** (`npm run verify:linux` and `sh scripts/linux-leg.sh --with-host`), and **qualified editor/backend tuples** (an observed local VS Code extension host running real ACP backend transport). Only local **macOS arm64** has full editor-host and live ACP backend qualification evidence; Linux desktop editors, Windows editors, and Remote hosts ship **unqualified** (and remote extension hosts refuse ACP launch before spawn). See [Qualification matrix](docs/reference/qualification-matrix.md) and [Backend qualification log](docs/reference/backend-qualification-log.md) for full details.

| Platform | Status | Observed evidence & remaining gaps |
|---|---|---|
| Local macOS, arm64 | **observed** ([Backend qualification log](docs/reference/backend-qualification-log.md), [Backend containment qualification](docs/reference/backend-containment-qualification.md)) | Full local `npm run gate` exited 0 on both Node `v24.19.0` at `a3c839e4` and Node `v22.23.2` at `8aa3edab` on 2026-12-26 (VS Code `1.125.0`, SQLite `3.51.3`, all 23 extension-host modules). Live shipped-transport connectivity turns passed for `claude` `2.1.332`, `codex` `0.171.0-alpha.13.2`, and `agy` `1.5.18` on 2026-11-27 (`8306c78f` (pre-rewrite provenance unavailable); see [Backend qualification log](docs/reference/backend-qualification-log.md#2026-11-27--macos-270-arm64-node-24222)). Human VoiceOver recovery remains untested in [Assistive-technology matrix](docs/reference/accessibility-at-matrix.md). |
| Linux (desktop editor & backends) | **unqualified** | Source builds, unit/contract tests (`npm run verify:linux`), and container Xvfb/Electron 23-module extension-host integration (`sh scripts/linux-leg.sh --with-host` at `8aa3edab` on 2026-12-26) passed on Linux aarch64; native Linux desktop full gate, live Linux CLI backends, and Orca testing remain unobserved in [Qualification matrix](docs/reference/qualification-matrix.md). |
| Windows | **unqualified** | Unobserved in [Qualification matrix](docs/reference/qualification-matrix.md); NVDA/Narrator untested in [Assistive-technology matrix](docs/reference/accessibility-at-matrix.md). Windows path and process safety guards remain active in source. |
| Remote hosts (Remote SSH, Dev Container, WSL) | **unqualified (refused before ACP spawn)** | Host locality classifier refuses ACP launch on remote hosts before spawning any backend CLI; see [Backends and sandboxing](docs/user/backends-and-sandboxing.md) and [Backend containment qualification](docs/reference/backend-containment-qualification.md). |

<!-- Source: docs/reference/qualification-matrix.md -->
<!-- Source: docs/reference/accessibility-at-matrix.md -->
<!-- Source: docs/reference/backend-qualification-log.md -->
<!-- Source: docs/reference/backend-containment-qualification.md -->

## Backend permission posture

`claude` is the default backend. `claude` and `agy` run with CLI approval prompts disabled through `--dangerously-skip-permissions`; Schegent supplies neither with a native backend OS sandbox, so both are **refused by default** until explicitly granted in `schegent.backend.uncontainedBackends` (application-scoped, default `[]`), **one backend at a time** — allowing `agy` does not allow `claude`. When a Run is refused, Schegent prompts with a dialog naming the backend and writes only that ID to User settings if approved.

`codex` runs non-interactively with `--sandbox workspace-write`, keeping `.git` read-only, and is admitted without an uncontained grant only when the installed binary matches a containment-qualified `(backend, OS, architecture, CLI version)` tuple in [Backend containment qualification](docs/reference/backend-containment-qualification.md) (see [Backend qualification log](docs/reference/backend-qualification-log.md) for observed live connectivity turns); unqualified Codex builds are refused until explicitly granted. On local macOS arm64, you can optionally wrap `claude` or `agy` in the host Seatbelt OS sandbox (`schegent.backend.osSandboxMode = "seatbelt-darwin"`), which adds per-Run scratch `HOME`/`TMPDIR` isolation and an allowlisting loopback HTTPS `CONNECT` proxy while still requiring explicit `uncontainedBackends` consent. Point Schegent only at checkouts you can recover, and review [Backends and sandboxing](docs/user/backends-and-sandboxing.md) and the [Threat model](docs/reference/threat-model.md) before unattended runs.

<!-- Source: package.json -->
<!-- Source: src/runner/claude-cli.ts -->
<!-- Source: src/runner/codex-cli.ts -->
<!-- Source: src/runner/agy-cli.ts -->

## Development

New contributors should start with [CONTRIBUTING.md](CONTRIBUTING.md) and [Local development and testing](docs/developer/local-development-and-testing.md).

```bash
nvm use
npm ci
npm --prefix webview-ui ci
```

**Both install commands are required.** `.npmrc` sets `ignore-scripts=true` in both root and `webview-ui/`, so the root install never installs `webview-ui` dependencies. Without `npm --prefix webview-ui ci`, `npm run build` fails immediately at `scripts/check-webview-install.mjs`.

Then verify and build:

```bash
npm run gate
npm run build
```

`npm run gate` is the full verification. It runs the five repository checks (`contracts:check`, `docs:check`, `security:secrets`, `security:actions`, and `license:check`) followed by `npm run ci` (typechecks, lint, builds, coverage, headroom, evals, visual, accessibility, performance, E2E, package smoke, and VS Code extension-host integration). `npm run ci` omits the five repository checks, and `npm run verify:all` omits browser-backed, packaging, and integration suites.

<!-- Source: package.json -->

## License

Schegent is licensed under the [MIT License](LICENSE.md).

<!-- Source: LICENSE.md -->
<!-- Source: package.json -->
