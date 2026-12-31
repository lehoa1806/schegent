# Reference Documentation

Authoritative tables and schemas derived directly from Schegent's manifest, TypeScript contracts, and verification scripts.

<!-- Source: ../../package.json -->
<!-- Source: ../../src/contracts/audit-events.ts -->
<!-- Source: ../../src/contracts/sidebar-ipc.ts -->

## Command, configuration, and schema references

| Document | Scope |
|---|---|
| [Command Palette reference](commands.md) | All 39 contributed VS Code Command Palette commands, guards, and effects. |
| [API and IPC command reference](api-and-cli.md) | All 71 inbound webview `CMD_*` IPC commands, 3 outbound host messages, 11 registered-only commands, confirmation action keys, general settings allowlist, and test-only headless parity facades. |
| [Settings reference](settings.md) | All 61 `schegent.*` settings grouped to match the Settings UI, plus workspace-state queue defaults and trust-precedence examples. |
| [Environment variables](environment-variables.md) | Child-process bootstrap allowlist, host-injected variables, `seatbelt-darwin` sandbox overrides, Git subprocess scrubbing, and build/test variables. |
| [Process YAML grammar](process-yaml.md) | Strict `schegent/v1` YAML subset specification for `Phase`, `Workflow`, and `ModelCatalog`, bounds, export modes, and refusal codes. |
| [File layout](file-layout.md) | On-disk workspace `.schegent/` evidence tree and `<globalStorageUri>/sqlite/<scope>/` Schema 10 database layout. |
| [Audit events](audit-events.md) | Structured audit JSONL schema v3 envelope, hash chain, and closed event registry. |
| [Storage, retention, and autonomy bounds](storage-and-retention-bounds.md) | Code-derived local artifact retention table, autonomy/spend bounds, backend spend denominations, and runtime resource budgets. |
| [Glossary](glossary.md) | Canonical definitions of Schegent product and runtime terms. |

## Security, recovery, and qualification references

| Document | Scope |
|---|---|
| [Threat model](threat-model.md) | `T1`–`T31` local threat catalog, untrusted input classes, host verification defaults, and capability limits. |
| [Backend containment qualification](backend-containment-qualification.md) | Qualified OS containment tuples and capability enforcement effect matrix per backend and platform. |
| [SQLite rollback runbook](sqlite-rollback-runbook.md) | Online same-version restore and offline schema downgrade rollback procedure. |
| [Workflow control recovery runbook](workflow-control-recovery.md) | Recovery steps for `monitoring-expired`, `spend-unverifiable`, uncertain-effect handovers, `Counted try now`, and `held-uncertain` permits. |
| [Qualification matrix](qualification-matrix.md) | Observed vs. unobserved OS and Node runtime verification cells. |
| [Backend qualification log](backend-qualification-log.md) | Observed live shipped-transport backend connectivity results and qualified CLI versions. |
| [Assistive-technology matrix](accessibility-at-matrix.md) | Automated accessibility coverage and screen-reader observation status per platform. |
| [Current release controls](current-release-controls.md) | Tree-derived summary of active local verification, packaging, and security controls. |
| [Advisory dispositions](advisory-dispositions.md) | Schema and usage of tracked dependency advisory dispositions in [advisory-dispositions.json](advisory-dispositions.json). |
