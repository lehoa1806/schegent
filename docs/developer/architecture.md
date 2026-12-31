# Codebase Architecture

This guide describes how the Schegent codebase is structured and how data flows at runtime. For the complete module/subsystem parity tables and pinned schema version table, see [ARCHITECTURE.md](../../ARCHITECTURE.md).

<!-- Source: ../../ARCHITECTURE.md -->
<!-- Source: ../../src/extension.ts -->
<!-- Source: ../../src/services/auto-drain-coordinator.ts -->
<!-- Source: ../../src/controller/workflow-controller.ts -->
<!-- Source: ../../src/runner/acp-backed-runner.ts -->

## Repository layout

```text
.
├── src/                      # VS Code extension host (TypeScript -> dist/extension.js)
│   ├── extension.ts          # Extension activate/deactivate entry point
│   ├── activation/           # Two-stage composition root (Stage 1 shell, Stage 2 trusted wiring)
│   ├── audit/                # Append-only SHA-256 hash-chained audit writer, parser, checkpoints
│   ├── catalog/              # Draft/publish/versioned Phase & Workflow catalog store
│   ├── commands/             # VS Code Command Palette & programmatic command handlers
│   ├── config/               # Settings schema, general settings allowlist, catalog validators
│   ├── contracts/            # Pure shared contracts, generated IPC types/validators/JSON schemas
│   ├── controller/           # WorkflowController, PhaseRunner, session compactor, posture recorder
│   ├── headless/             # VS Code-independent parity & production facades (zero vscode imports)
│   ├── host-services/        # 4 VS Code adapters (catalog-fs-adapter, capability-trust-resolver, confirmations-config, workspace-folder-picker)
│   ├── lib/                  # SanitizedLogger (single redaction SoT), safe-open, path-containment, narrow-mode, Git env
│   ├── metrics/              # Metrics rollup writer & aggregation helpers
│   ├── monitor/              # CLI liveness/progress monitors
│   ├── parser/               # Stdout termination/audit-block parser & outcome precedence
│   ├── queue/                # QueueManager, FIFO ordering, status transition decisions
│   ├── runner/               # AcpBackedRunner, Claude/Codex/Agy adapters, spawn-env, process-tree
│   ├── services/             # Application services (auto-drain, workflow-execution, sqlite-store, os-sandbox, acp-runtime, execution-lanes, change-review, process-yaml, phase-context, reporting, telemetry-export, etc.)
│   ├── state/                # WorkspaceStateStore, ownership/lease managers, forward-only migrators, SQLite cutover backing
│   ├── telemetry/            # Platform resource sampling (zero vscode imports)
│   ├── ui/                   # Sidebar/Dashboard webview providers, MessageRouter, StateProjector
│   └── watchdog/             # Credit exhaustion polling watchdog
├── webview-ui/               # Independent Svelte 5 + Vite 7 npm package (sidebar + 6-route Dashboard)
├── scripts/                  # Build, contract codegen, docs/link checks, secret/license checks, gate recording, release driver
├── examples/                 # Importable schegent/v1 YAML Workflow and ModelCatalog examples
└── tests/                    # Vitest unit/contract/lint/parity/perf/e2e/evals, Playwright visual/a11y, Electron integration
```

## Where responsibilities do NOT belong

Before adding a file or import, verify that it belongs in that layer (enforced by `tests/lint/layer-dependency-direction.test.ts`, `tests/lint/import-graph-acyclic.test.ts`, `tests/lint/no-vscode-import-in-headless.test.ts`, and `tests/lint/no-vscode-import-in-telemetry.test.ts`):

| Directory | Must NOT contain |
|---|---|
| `src/contracts/` | Any value or type-only import from upper acting layers (`services/`, `state/`, `controller/`, `runner/`, `queue/`, `ui/`, `activation/`), Node/VS Code side effects, or hand-edits under `src/contracts/generated/`. |
| `src/headless/` and `src/telemetry/` | Any direct or transitive `import 'vscode'`. |
| `src/state/` | Direct runtime `vscode` imports (moved into `src/host-services/`) or value imports from `src/services/sqlite-store/` (connect via `src/state/sqlite-operational-port.ts`). |
| `src/services/` | Direct `vscode` imports or new upward edges into `controller/`, `commands/`, or `ui/` (`LAYER_IMPORT_ALLOWLIST` in `tests/lint/architecture-layers.ts` is shrink-only). |
| `webview-ui/` | Direct runtime imports from `src/` outside `src/contracts/`, ad-hoc inline `postCommand` calls for wrapped IPC families, or authoritative business-state mutations (all mutations round-trip through host `CMD_*` → `STATE_SNAPSHOT`). |
| `src/services/execution-lanes/` | Forbidden destructive Git verb string literals (`--force`, `-f`, `reset`, `rebase`, `stash`, `push`, `checkout`, `clean`, `--hard`), enforced by `tests/lint/execution-lanes-git-verbs.test.ts`. |

## Diagram 1: System & Module Map

```mermaid
flowchart TD
    UI["Webview UI (webview-ui/ Sidebar + 6-Route Dashboard)"]
    IPC["IPC Router & Mutation Gate (src/ui/sidebar/message-router.ts + MutationCommandExecutor)"]
    ACT["Activation & Guarded Commands (src/extension.ts + src/activation/)"]
    QUEUE["Queue & Auto-Drain (src/queue/ + AutoDrainCoordinator)"]
    CTRL["Controller & Run Driver (WorkflowController + src/services/run-driver.ts)"]
    RUN["Phase Runner & ACP Runtime (PhaseRunner + AcpBackedRunner + dist/acp-stdio-bridge.js)"]
    WORKERS["Off-Thread Workers (4 dist/*.worker.js bundles)"]
    SQLITE["Authoritative SQLite Store (<globalStorageUri>/sqlite/<scopeId>/schegent-state.db Schema 10)"]
    PRIV["Out-of-Workspace Checkpoints & Lanes (<globalStorageUri>/checkpoints/ + lanes/)"]
    EV["Workspace Evidence & Locks (.schegent/audit.log, syslog, sessions/, ownership/)"]
    CLIS["External Local CLIs (claude, codex, agy)"]

    UI -->|"CMD_* IPC v3"| IPC
    IPC -->|"STATE_SNAPSHOT v4 / CMD_ACK / MSG_PHASE_LOG_BATCH"| UI
    ACT -->|"50 registerGuardedCommand entries"| QUEUE
    IPC -->|"57 M gated + 14 R read-only"| QUEUE
    QUEUE -->|"ExecutionLeaseManager + admitNew/admitResume"| CTRL
    CTRL -->|"RunDriver.drive()"| RUN
    RUN -->|"stdio ACP v1 JSON-RPC"| CLIS
    QUEUE <-->|"BEGIN IMMEDIATE + ownership fence"| SQLITE
    CTRL <-->|"steps, attempts, connected runs"| SQLITE
    WORKERS -->|"bounded read-only queries"| SQLITE
    RUN -->|"checkpoints & isolated worktrees"| PRIV
    RUN -->|"0600/0700 safe-open evidence"| EV
    ACT -->|"WorkspaceLockManager primacy"| EV
```

## Diagram 2: End-to-End Workflow Run Dataflow

```mermaid
sequenceDiagram
    participant U as Operator (Dashboard Webview)
    participant R as MessageRouter (message-router.ts)
    participant G as WorkflowLauncher & GuardedRunService
    participant D as AutoDrain & WorkflowController
    participant E as RunDriver & PhaseRunner
    participant A as AcpBackedRunner & CLI
    participant S as SQLite Store & .schegent/ Evidence

    U->>R: CMD_LAUNCH_WORKFLOW (workflowId, inputs, outputs)
    R->>R: validateInboundMessage + Workspace Trust + WorkspaceLockManager primacy
    alt Untrusted workspace or secondary window
        R-->>U: CMD_ACK rejected (untrusted-workspace / secondary-window-readonly)
    else Trusted primary window
        R->>G: Freeze FrozenWorkflowClosure & admitComposableWorkflowLaunchAtomically
        G->>S: BEGIN IMMEDIATE insert Task + ConnectedRun (empty queue -> idle-pending)
        R-->>U: CMD_ACK accepted + STATE_SNAPSHOT v4 ("Waiting to start")
    end
    U->>R: CMD_START_QUEUE (Start now / Start in / Start at)
    R->>D: Transition queue to running & wake AutoDrainCoordinator
    D->>S: ExecutionLeaseManager.tryAcquire (15s heartbeat)
    D->>E: WorkflowController.admitNew -> RunDriver.drive()
    E->>A: Capability & containment gate -> spawn ACP bridge/CLI (stdin prompt)
    A-->>E: JSON-RPC progress, stdout stream, exit code
    E-->>U: MSG_PHASE_LOG_BATCH (redacted live phase log)
    E->>S: Write .schegent/sessions/ & parse StdoutParser / AuditLogParser verdict
    alt Failure, timeout, or refusal
        E->>S: TerminalTransitionCoordinator marks failed + failure-record + chained audit.log
    else Completed cleanly
        E->>S: TerminalTransitionCoordinator commits steps/attempts/history + chained audit.log
    end
    D->>S: Release per-queue ExecutionLease (window primacy stays held)
    D-->>U: Broadcast updated STATE_SNAPSHOT v4
```

## Runtime execution flow

```text
VS Code Activation (src/extension.ts)
  ├─ Stage 1: Diagnostics, sidebar placeholder, guarded reset, read-only surfaces
  └─ Stage 2 (Trusted Primary Window only):
       WorkspaceLockManager (primacy fence held until window dispose) -> SQLite Schema 10 cutover & orphan reconciliation
       -> Catalog + Queue + WorkflowController + AutoDrainCoordinator + Webview StateProjector

Operator Submit (Dashboard Queues -> Default queue -> Add work)
  -> MessageRouter (IPC v3 validator + trust/primacy gate + correlationId dedupe)
  -> validateRunRequest() -> FrozenWorkflowClosure + ExecutionEnvelope (immutable plan)
  -> GuardedRunService.admitComposableWorkflowLaunchAtomically (atomic SQLite enqueue; empty queue parks in idle-pending)
  -> Operator clicks Start queue -> Start now / Start in / Start at (CMD_START_QUEUE)
  -> AutoDrainCoordinator (round-robin queues, checks idle-pending / pause / derived failure halt / concurrency cap)
  -> ExecutionLeaseManager (per-queue lease) -> WorkflowController.admitNew() / admitResume() -> RunDriver.drive()
  -> Connected Workflow Engine (nodes, child frames, Repeat, ForEach, CandidateBlock, QuotaPermitArbiter)
  -> PhaseRunner -> Capability & Containment Admission -> Optional macOS Seatbelt OS Sandbox
  -> AcpBackedRunner (stdio ACP v1 JSON-RPC -> claude-acp-bridge / codex-acp-bridge / agy-acp-native)
  -> Host Result Verification & Output Containment Check
  -> TerminalTransitionCoordinator -> Atomic SQLite Settlement (runs, connected_runs, steps, attempts, history, usage) + Hash-Chained Audit
  -> StateProjector -> STATE_SNAPSHOT (v4) / MSG_PHASE_LOG_BATCH -> Svelte Webviews
```

## Key architectural boundaries

1. **Strict layered dependency graph (acyclic):**
   - `src/contracts/` has **zero** value or type-only reverse imports into upper acting layers (`services/`, `state/`, `controller/`, `runner/`, `queue/`).
   - Both `src/` and `webview-ui/src/` have **zero** multi-file combined (`value + typeOnly`) import cycles (enforced by `tests/lint/import-graph-acyclic.test.ts` and `tests/lint/layer-dependency-direction.test.ts`).
   - `src/headless/` and `src/telemetry/` never import `'vscode'` (direct or transitive).
   - `webview-ui/` never imports runtime code from `src/`; shared IPC types and snapshot mirrors are generated into `webview-ui/src/lib/generated/` by `npm run contracts:generate`.
2. **Authority at the point of effect:**
   - All **57** gated webview IPC commands (`MUTATING_COMMANDS`) check Workspace Trust first and then live primary-window ownership at execution time. All **42** `mutating` VS Code commands re-read Workspace Trust via `registerGuardedCommand`; registration-level window primacy (`lock.hasPrimacy()`) guards the **20** `OWNER_ONLY_COMMAND_IDS` (`src/activation/guarded-command-registration.ts`), while queue/run handlers check primacy internally and trust-only commands (`gitApprovals`, `agentConfigAcknowledgements`, `setTelemetryCredential`, `clearTelemetryCredential`, `schedule`) enforce Workspace Trust without a primacy lock.
   - `CMD_CANCEL` and workflow-cancel `CMD_CONTINUE_WORKFLOW` payloads bypass the global serialized mutation chain while preserving trust, primacy, and correlation-ID replay protection.
3. **Storage & durability split:**
   - **Structured operational & catalog state:** Embedded `node:sqlite` (Schema 10 / `min_reader_version = 10`, 137 `STRICT` tables = 135 `AUTHORITATIVE_RESTORE_TABLES` + `schema_meta` + `schema_migrations`) outside the workspace at `<globalStorageUri>/sqlite/<scope>/schegent-state.db` (`WAL`, `synchronous = FULL`, `BEGIN IMMEDIATE` serialized transaction units, non-`runs.revision`-competing atomic `steps`/`attempts` persistence).
   - **Out-of-workspace private recovery & lanes:** `<globalStorageUri>/checkpoints/<safeRunId>/` (unredacted Git recovery patches), `<globalStorageUri>/lanes/<scopeId>/<laneId>/`, `<globalStorageUri>/audit-checkpoints/<key>.json`, and `<globalStorageUri>/telemetry-spool/<scopeId>/`.
   - **Append-only evidence & locks:** Workspace-local `.schegent/` (`audit.log`, `sessions/`, `failure-records/`, `syslog`, `results/`, `immutable-results/`, `handoff-materialized/`, `foreach-results/`, `ownership/`) using `safe-open.ts` and owner-only modes (`0600`/`0700`) via `narrow-mode.ts`.
   - **UI preferences & passthrough keys:** VS Code `workspaceState` (`lock`, `executionLeases`, `operatorPseudonym`, confirm suppression, and pre-cutover fallback).
4. **Composable Workflow execution & control flow:**
   - Launching a Workflow freezes its entire transitive closure (`FrozenWorkflowClosure`, max depth 8, max 64 definitions, max 256 expanded nodes) into `ExecutionEnvelope`.
   - Child Workflow calls push invocation frames on the root Queue; child terminal status never grants root terminal authority.
   - Candidate recovery blocks coordinate across Runs via `AttemptCostEstimator` (`strict-usd` pre-dispatch reservations without invented provider price tables), `QuotaPermitArbiter` (`waiting-permit` FIFO serialization and `held-uncertain` recovery), and `WaitingBlockWakeupCoordinator` (durable `frame-due` / `capacity-changed` wakeups).
   - Run status transitions obey one closed transition table (`src/state/run-transition-decision.ts`) with single-transaction atomic admission.

## Architectural decisions and declinations

Concise summaries of the core architectural and security trade-offs kept self-contained in this repository (full historical decision records live in the planning envelope under `docs/architecture/`):

### Local SQLite durability and the fullfsync boundary

Structured operational state persists in embedded `node:sqlite` (`journal_mode = WAL`, `synchronous = FULL`, verified on open via `SqlitePragmaVerificationError`). Enabling `PRAGMA fullfsync` on the synchronous Extension Host thread was measured at roughly `289x` the cost of a plain append on APFS (single-row WAL commit latency rising from ~63 µs to ~4,818 µs), so `PRAGMA fullfsync` stays unset (`0`). Committed transactions survive process and OS crashes on local filesystems, while a sudden macOS power loss or forced shutdown can lose the most recent commits. Streaming ACP `display` observations coalesce over a microtask batch (`recordObservationBatch`) with synchronous flushes at non-`display`, demotion, terminal, and purge boundaries.

### Pure-Node safe-open and the native-binding decision

Schegent deliberately ships zero native C/C++ addons (`DECIDED — no`, 2026-08-25) and relies on built-in `node:sqlite` and pure-Node containment (`src/lib/safe-open.ts`, `src/lib/path-containment.ts`, `src/lib/narrow-mode.ts`). Because Node does not expose handle-relative `openat(2)`, `renameat(2)`, or `unlinkat(2)` syscalls, Schegent closes no-race symlink escapes and descriptor-retains open file handles (`O_NOFOLLOW`, `fstat`, `handle.chmod` / `fchmod`), while documenting irreducible parent-directory cross-syscall TOCTOU windows as permanent pure-Node limits.

### Evidence-at-rest encryption declination

Workspace and `<globalStorageUri>` evidence (SQLite store, audit log, checkpoints, raw transcripts) is not encrypted at rest by the extension. Protection relies on owner-only filesystem modes (`0700` directories, `0600` files via `narrow-mode.ts`), out-of-workspace placement, `.gitignore` rules, privacy profiles (`ephemeral` / `diagnostic` / `forensic`), and host OS full-disk encryption (FileVault / BitLocker / LUKS). Reversal triggers are shared-account / multi-tenant expansion or explicit compliance mandates requiring application-layer encryption.

### Phase verdict basis (hostVerification)

Load-bearing Phases (any Phase whose resolved `sideEffects` is not `'none'`, or that produces a declared output) default to `hostVerification: 'exit-code'`, where a non-zero exit status, timeout, or deadline vetoes a model-emitted `[SCHEGENT_STATUS: CLEAR]` token. Only advisory Phases (`sideEffects: 'none'` with no declared output) or explicit `hostVerification: 'model-token'` opt-outs classify purely on the model token. Earlier shapes (pure model-token everywhere or heuristic-only classification) were rejected in favor of deterministic exit-code vetoing, with unconditional exit-code verification recorded as the long-term destination.

### Local multi-queue parallelism and shared checkout posture

`globalConcurrencyCap` (`1`–`20`, default `1`) is persisted as workspace state (`CMD_SAVE_QUEUE_SETTINGS`), not `settings.json`, so both drain predicates share one authority. Above `1`, concurrent Runs share one working tree by default and recovery checkpoints are attributed or declined (`run-checkpoint-service.ts`) unless opt-in per-Run Git worktree isolation (`schegent.lanes.enabled: true`) is enabled.

### Headless facade inventory and high-coupling boundaries

All 20 top-level `src/` directories are governed under an acyclic layer DAG in `tests/lint/architecture-layers.ts` (`LAYER_ALLOWED_VALUE_IMPORTS`), with only 4 shrink-only `LAYER_IMPORT_ALLOWLIST` reverse value edges remaining (`2 services/ -> controller/` and `2 contracts/ -> {config, lib}`). `src/headless/` contains 14 zero-`vscode` modules (including 6 source-only parity/harness facades listed in [API and CLI reference](../reference/api-and-cli.md#source-only-headless-adapters-and-test-only-registries)).
