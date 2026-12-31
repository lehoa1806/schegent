# External Developer Guide

Everything you need to understand the Schegent codebase, run and debug it locally, extend features safely, and verify changes before opening a pull request.

<!-- Source: ../../CONTRIBUTING.md -->
<!-- Source: ../../ARCHITECTURE.md -->
<!-- Source: ../../package.json -->

## Start here

| Guide | What you will learn |
|---|---|
| [Contributing](../../CONTRIBUTING.md) | Two-command install sequence, branch/commit conventions, and PR checklist. |
| [Codebase architecture](architecture.md) & [ARCHITECTURE.md](../../ARCHITECTURE.md) | Top-level directory map, host/webview/SQLite/ACP execution flows, schema versions, and layer boundaries. |
| [Local development and testing](local-development-and-testing.md) | Building, F5 Extension Development Host debugging, all 60 `npm run` scripts, browser/Electron/Linux legs, and route diagnostics. |
| [Extending Schegent](extending-schegent.md) | Step-by-step recipes and exact file touchpoints for adding settings, commands, IPC messages, Phase/Workflow fields, backends, SQLite migrations, and tests. |
| [Coding standards and invariants](coding-standards-and-invariants.md) | Single-source engineering and safety invariants enforced by the automated test and lint suites. |
| [Contracts and verification](contracts-and-verification.md) | Declarative IPC/snapshot contract generation (`contracts:generate`), the 4 verification tiers, ESLint/typecheck gates, and non-vacuity rules. |
| [Packaging and release](packaging-and-release.md) | Local VSIX allowlist, SBOM and third-party notices, gate attestation (`gate:record`), backend canaries, and dependency advisory diffing. |
| [Webview UI architecture](../../webview-ui/README.md) | Svelte 5 + Vite 7 sidebar and 6-route Dashboard module layout. |
