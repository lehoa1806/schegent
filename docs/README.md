# Schegent Documentation

Schegent's documentation is organized for two distinct audiences — **Users & Operators** and **External Developers & Contributors** — plus an exhaustive **Reference** section. Start with the track that matches your goal rather than reading top to bottom.

<!-- Source: ../README.md -->
<!-- Source: user/quickstart.md -->
<!-- Source: developer/README.md -->

## Choose your path

| Goal | Audience | Start here | Done when |
|---|---|---|---|
| Install, configure, and run Workflows | End User / Operator | [Quickstart guide](user/quickstart.md) | A Task is queued, a Workflow Run completes, and its logs and audit evidence are visible. |
| Author custom Phases, Workflows, and control flows | Process Author | [Authoring Phases and Workflows](user/authoring-phases-and-workflows.md) | Custom definitions are validated, published in Builder, and exported as portable YAML. |
| Recover from a failed store, stuck lane, or paused Run | Operator | [Troubleshooting and recovery](user/troubleshooting-and-recovery.md) | The symptom is triaged and the workspace or Run is cleanly recovered. |
| Set up locally, understand the codebase, and contribute | External Developer | [Contributing](../CONTRIBUTING.md), then [Developer hub](developer/README.md) | A scoped change passes `npm run gate` and matches codebase invariants. |
| Package a local VSIX or audit release controls | Maintainer | [Packaging and release](developer/packaging-and-release.md) and [RELEASE.md](../RELEASE.md) | A verified VSIX, SBOM, third-party notices, and local gate record are produced. |
| Review security boundaries and privacy posture | Security Reviewer | [Threat model](reference/threat-model.md) and [Security, privacy, and storage](user/security-privacy-and-storage.md) | Backend authority, trust ceilings, redaction limits, and retention bounds are understood. |

## Local packaging note

Schegent currently ships from source via `npm run build` followed by `npm run package` (after installing both package trees via `npm ci` and `npm --prefix webview-ui ci`; see [Contributing](../CONTRIBUTING.md#prepare-a-checkout)). No remote release pipeline publishes prebuilt VSIX files; see [RELEASE.md](../RELEASE.md) for local candidate preparation and verification.

## Complete index

Every Markdown page under `docs/` is listed below so no page is orphaned or unreachable. This section is verified by `tests/lint/doc-orphan-pages.test.ts`, which fails if any page under `docs/` is missing from this index.

### User and operator guides (`docs/user/`)

- [Quickstart guide](user/quickstart.md) — prerequisites, local VSIX build/install, backend consent, importing an example Workflow, and running your first Task
- [Concepts and capabilities](user/concepts-and-capabilities.md) — Phases, composable Workflows, Queues, Runs, Execution Envelopes, local-first vs. external egress, and workspace ownership/execution leases
- [Authoring Phases and Workflows](user/authoring-phases-and-workflows.md) — Builder draft/publish lifecycle, complete Phase field reference, Workflow graphs, `Repeat`, `ForEach`, `CandidateBlock`, context handoffs, and migrating legacy Pipelines
- [Workflows and use cases](user/workflows-and-use-cases.md) — goal-oriented recipes with copy-pasteable YAML: multi-queue concurrency, schedules, Phase controls (including Disable/Enable outcomes), `strict-usd` candidate recovery, `Counted try now`, shared quota permits, History reruns, Historical Reports, and opt-in OTLP export
- [Execution lanes and Change Review](user/execution-lanes-and-review.md) — opt-in per-Run Git worktree provisioning, candidate freeze, provisioning refusals, lane recovery commands, and 0.2.0 scope boundaries
- [Backends and sandboxing](user/backends-and-sandboxing.md) — `claude`, `codex`, `agy`, ACP profiles, per-backend uncontained consent, `codex-security` native scanner grant, macOS `seatbelt-darwin` OS sandbox, environment modes, ephemeral sessions, and liveness/resume policy
- [Security, privacy, and storage](user/security-privacy-and-storage.md) — Workspace Trust, fine-grained trust scopes, secret-pattern redaction, hash-chained audit logs, raw transcripts, SQLite Schema 10 store, online backups, and workspace purge
- [Troubleshooting and recovery](user/troubleshooting-and-recovery.md) — symptom-first triage for SQLite schema refusals, quarantined Memento writes, stuck execution lanes, workflow-control pauses, `held-uncertain` quota permits, CLI auth/PATH errors, and manual Git checkpoint restoration

### Reference (`docs/reference/`)

- [Reference overview](reference/README.md) — guide to the authoritative reference tables
- [Command Palette reference](reference/commands.md) — all 39 contributed VS Code Command Palette commands with guards and effects
- [API and IPC command reference](reference/api-and-cli.md) — all 71 inbound webview `CMD_*` commands, 3 outbound host messages, 11 registered-only commands, action keys, general settings allowlist, and test-only headless parity facades
- [Settings reference](reference/settings.md) — all 61 `schegent.*` settings grouped to match the Settings UI, plus workspace-state queue defaults and trust-precedence worked examples
- [Environment variables](reference/environment-variables.md) — child bootstrap allowlist, host-injected variables, `seatbelt-darwin` sandbox overrides, Git subprocess scrubbing, and build/test variables
- [Process YAML grammar](reference/process-yaml.md) — strict `schegent/v1` YAML subset specification for `Phase`, `Workflow`, and `ModelCatalog`, bounds, export modes, and refusal codes
- [File layout](reference/file-layout.md) — workspace `.schegent/` evidence tree and `<globalStorageUri>/sqlite/<scope>/` Schema 10 database layout
- [Audit events](reference/audit-events.md) — audit JSONL schema v3 envelope, hash chaining, and closed event registry
- [Storage, retention, and autonomy bounds](reference/storage-and-retention-bounds.md) — code-derived local artifact retention table, autonomy/spend bounds, backend spend denominations, and runtime resource budgets
- [Glossary](reference/glossary.md) — shared terminology for authored definitions, queues, runs, evidence, and recovery
- [Threat model](reference/threat-model.md) — `T1`–`T31` local threat catalog, untrusted input classes, host verification defaults, and capability limits
- [Backend containment qualification](reference/backend-containment-qualification.md) — qualified OS containment tuples and capability enforcement effect matrix per backend and platform
- [SQLite rollback runbook](reference/sqlite-rollback-runbook.md) — step-by-step online restore and offline schema downgrade rollback procedure
- [Workflow control recovery runbook](reference/workflow-control-recovery.md) — step-by-step recovery for `monitoring-expired`, `spend-unverifiable`, uncertain-effect handovers, `Counted try now`, and `held-uncertain` quota permits
- [Qualification matrix](reference/qualification-matrix.md) — observed vs. unobserved platform and Node runtime verification cells
- [Backend qualification log](reference/backend-qualification-log.md) — observed live shipped-transport backend connectivity results and qualified CLI versions
- [Assistive-technology matrix](reference/accessibility-at-matrix.md) — automated accessibility scan coverage and screen-reader observation status per platform
- [Current release controls](reference/current-release-controls.md) — tree-derived table of active local verification and packaging controls
- [Advisory dispositions](reference/advisory-dispositions.md) — schema and usage of tracked dependency advisory dispositions in [advisory-dispositions.json](reference/advisory-dispositions.json)

### External developer guides (`docs/developer/`)

- [Developer hub](developer/README.md) — contributor orientation and reading map
- [Codebase architecture](developer/architecture.md) — module map, runtime execution flows, SQLite Schema 10 transactions, ACP dispatch, and webview projections (paired with root [ARCHITECTURE.md](../ARCHITECTURE.md))
- [Local development and testing](developer/local-development-and-testing.md) — environment setup, F5 debugging, all 60 `npm run` scripts, browser/Electron/Linux test legs, and built-route diagnostics
- [Extending Schegent](developer/extending-schegent.md) — exact file touchpoints for adding settings, commands, IPC messages, Phase/Workflow fields, CLI backends, SQLite migrations, and tests
- [Coding standards and invariants](developer/coding-standards-and-invariants.md) — single-source architectural and safety invariants enforced by the test and lint suites
- [Contracts and verification](developer/contracts-and-verification.md) — declarative IPC/snapshot contract generation, 4 verification tiers, ESLint/typecheck rules, and scanning-gate non-vacuity
- [Packaging and release](developer/packaging-and-release.md) — VSIX allowlist ceilings, SBOM and third-party notices, license verification, local gate recording, backend canaries, and dependency advisory diffing

<!-- Source: ../package.json -->
<!-- Source: ../RELEASE.md -->
<!-- Source: ../CONTRIBUTING.md -->

Return to the [project README](../README.md).
