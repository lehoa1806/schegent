# Coding Standards and Architectural Invariants

This document is the single source of truth inside this repository for the engineering and safety invariants enforced across the host, webview, state, runner, and catalog subsystems. Every rule below is backed by automated gates under `tests/lint/`, `tests/parity/`, and `tests/contract/`.

<!-- Source: ../../src/lib/logger.ts -->
<!-- Source: ../../src/ui/sidebar/message-router.ts -->
<!-- Source: ../../src/state/workspace-state.ts -->
<!-- Source: ../../src/lib/safe-open.ts -->

## Redaction, logging, and evidence

- **Single redaction source of truth:** Keep all secret redaction patterns and label sets centralized in `src/lib/logger.ts` (`SECRET_PATTERNS`); do not weaken patterns or fork a parallel sanitizer.
- **Append-only audit log:** Write all audit entries through `appendAudit` (`src/audit/audit-log-writer.ts`), preserve unknown audit event types with warnings on read, omit raw workspace root paths from structured audit payloads, and claim a once-per-attempt `phase-end` token so an attempt cannot emit contradictory terminal rows.
- **Owner-only evidence file modes:** Open every evidence path with an explicit mode declaration via `src/lib/safe-open.ts` and narrow directory/file permissions exclusively through `src/lib/narrow-mode.ts` (`0600` files, `0700` directories on POSIX).
- **Dynamic uncached settings:** Re-read `schegent.logging.runtimeLog*`, `schegent.logging.verbose`, `schegent.fatalSignatures`, `schegent.claude.autoCompactPctOverride`, and `schegent.privacy.ephemeralVendorSessions` dynamically at each emit/invocation boundary rather than caching them on long-lived instances.
- **Pre-sanitized phase-log tool arguments:** Do not re-stringify or re-sanitize `toolArguments` in the phase-log reader after storage; sanitize once at capture/projection.

## Workspace Trust, locks, and window primacy

- **Trust ceiling first:** Evaluate VS Code Workspace Trust before window primacy so an untrusted window cannot learn primacy state and never spawns backend CLIs or writes under `.schegent/`.
- **Window primacy vs. per-Run lease release:** `WorkspaceLockManager` acquires window primacy once during trusted Stage 2 activation and holds it for the lifetime of the VS Code window until `dispose()` — **never** release `WorkspaceLockManager` per-Run. Per-queue `ExecutionLeaseManager` leases (`src/state/execution-lease.ts`) are what acquire at Run admission and always release on pre-admission refusal, terminal transition, and shutdown (`RunDriver.drive()`, `TerminalTransitionCoordinator`, and `AutoDrainCoordinator`).
- **Live ownership fencing at the point of effect:** Verify current primacy and ownership generation inside serialized state writes and ACP authority callbacks—never rely solely on UI disabled state.

## State persistence, SQLite, and frozen plans

- **SQLite strictly outside the workspace:** Never open the operational SQLite database or its `-wal`/`-shm` sidecars inside the workspace tree; store them under `<globalStorageUri>/sqlite/<scope>/` (refusing network mounts in WAL mode).
- **Forward-only migrations:** Preserve all forward-only Memento (`STATE_SCHEMA_VERSION = 15`) and SQLite (`SQLITE_SCHEMA_CURRENT_VERSION = 10`, `min_reader_version = 10`) migrations and bounded `unsupported-run-schema-version` diagnostics.
- **Immutable in-flight plans:** Never mutate or retarget an admitted `ExecutionEnvelope` / `FrozenWorkflowClosure` / `WorkflowRun.pipeline` snapshot; continuation edits append an `InvocationInputEnvelope` (`acceptedAt`) without mutating frozen definitions.
- **Queue-addressed writes & paired markers:** Address every Run record by explicit `queueId`, commit operational changes through the serialized `SqliteOperationalBacking` / `AtomicTransactionUnitsService` (`BEGIN IMMEDIATE`), and always keep manual-pause timestamp/cause and retry timestamp/cause paired.
- **Checkpoint attribution & isolated lanes:** Never offer a recovery checkpoint that cannot be attributed to a single Run, and never silently fall back from an opted-in isolated execution lane to the shared checkout (`isolated-lane-fallback-forbidden`).

## Webview and IPC boundary

- **Strict CSP & output sanitization:** Never weaken webview CSP or load remote fonts, stylesheets, or scripts; sanitize all untrusted strings crossing into the webview.
- **Typed IPC wrappers & mutating registration:** Use dedicated client wrappers under `webview-ui/src/lib/` rather than ad-hoc inline `postCommand(...)`, register every new mutating command in `MUTATING_COMMANDS` (`src/contracts/sidebar-command-metadata.ts`), and await `useConfirm` for destructive actions (`NEVER_SUPPRESSIBLE` actions cannot be silenced).
- **Host-owned authority:** Never let raw filesystem paths cross the Process-YAML IPC boundary, never accept `catalogVersion` from the webview, and keep legacy retired surfaces (`WorkflowRun.svelte`) out of reachability allowlists.
- **Surrogate-pair escaping:** Decide UTF-16 surrogate-pair escaping exclusively at the single escape site in the YAML/string emitter.

## Queues, scheduling, and auto-drain

- **Closed status & lifecycle vocabularies:** Keep `QueueLifecycle` and Task status transitions on their single closed transition tables (`src/queue/`); never introduce ad-hoc `"running"` status literals outside pinned allowlists.
- **Derived failure halts:** Compute `halt-on-failure` dynamically on each drain from failed Task rows rather than persisting a separate halt flag.
- **`idle-pending` & schedules:** Keep a single `idle-pending` enforcement site and never auto-promote an `idle-pending` queue without explicit operator intent; always persist `scheduledStartAt` alongside its schedule metadata and emit matching schedule audit events.
- **Queue bounds & cleanup:** Never raise `MAX_QUEUES` (`20`) without a migration and scheduler design; never roll back a queue removal if secondary session-cleanup I/O fails; never resolve a composed Run's process at drain time or enqueue an unvalidated raw `RunRequest`.

## Runner, retries, and fatal signatures

- **Safe `retryCondition` evaluation:** Evaluate operator-authored `retryCondition` expressions exclusively through the bounded DSL evaluator (`src/lib/retry-condition.ts`)—never `eval` or `Function`.
- **Fatal signatures:** Keep the code-resident fatal-signature floor immutable at runtime (additive operator signatures only) and scan strictly within candidate diagnostic lines.
- **Timeouts, backoff, and `-c` continuation:** Never shorten a host-spawned child's idle bound below the configured floor, never cap dynamic rate-limit backoff below the CLI-reported reset time, never apply the dynamic-backoff floor (`RETRY_FLOOR_MS`) to non-rate-limit retries, and append `-c` exclusively inside `src/runner/claude-cli.ts` under its strict `request.isContinue === true` gate.

## Catalog, Workflows, Process YAML, and output containment

- **Empty built-in catalog:** Never ship built-in Phase or Workflow definitions inside the compiled extension binary; examples live strictly under `examples/`.
- **Effective catalog & optimistic concurrency:** Resolve Workflow bindings against the effective catalog only, require a matching `expectedRevision` on every catalog layer write, and run staleness checks before capability trust gates.
- **Closed Workflow graph & YAML subset:** Reject index addressing (`index-addressing-forbidden`) and storable derived ports (`derived-ports-not-storable`), keep Workflow conditions strictly structured (no string expression parser), parse `schegent/v1` YAML (`PROCESS_YAML_RESOURCE_KINDS`: `['phase', 'workflow', 'modelCatalog']`, YAML header `kind: ModelCatalog`, rejecting `kind: Pipeline` with `unsupported-kind`) using only the bounded 2-space block parser (never add a general YAML library), write package layers topologically in order without compensating deletes, and plan already-landed drafts as `skip` on re-inspection.
- **Output containment:** Always validate lexical workspace containment before any filesystem probe, and give each declared output target its own independent timeout budget.

## Module isolation, style, and UI language

- **Zero `vscode` imports in isolated layers:** Never import `'vscode'` (direct or transitive) from `src/headless/` or `src/telemetry/`.
- **Acyclic imports & layer direction:** Zero multi-file combined (`value + typeOnly`) import cycles in `src/` and `webview-ui/src/`, and zero reverse imports from `src/contracts/` into acting layers.
- **LoC ceilings & formatting:** Respect the four LoC budget regimes: `<= 500` physical lines on `.svelte` components (`tests/lint/svelte-component-loc-budget.test.ts`), `< 800` physical lines in `src/queue/*.ts` (`queue-module-loc-budget.test.ts`), a `1,000`-code-line entry condition on `src/**/*.ts` plus a hard `< 1,000`-code-line cap on production `webview-ui/src/**/*.ts` (`source-loc-budget.test.ts`), and per-file caps (`phase-runner-loc-budget.test.ts`). There is no checked-in Prettier config or `format` script; match surrounding file style and satisfy `npm run lint`, `npm run lint:webview`, and all three typechecks.
- **English-only strings:** Write literal English UI strings directly where rendered; do not introduce an i18n or localization wrapper.
