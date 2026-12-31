# AGENTS.md

This file orients coding agents working in this repository. Architectural and
safety invariants are **not** duplicated here —
[`docs/developer/coding-standards-and-invariants.md`](docs/developer/coding-standards-and-invariants.md)
is their single source of truth. Read the sections your change touches before
editing host, webview, state, IPC, runner, or catalog code.

## What this repo is

**Schegent** is a local-first VS Code extension that orchestrates installed
local CLI backends (`claude`, `codex`, and `agy`) over stdio ACP transport to
drive catalog-authored Phases and composable Workflows. Extension host source
lives in `src/`, the Svelte 5 webview in `webview-ui/`, tests in `tests/`,
build/verification scripts in `scripts/`, and documentation in `docs/`.

## Orientation

- **Architecture and module boundaries:** [`ARCHITECTURE.md`](ARCHITECTURE.md) and [`docs/developer/architecture.md`](docs/developer/architecture.md)
- **Coding standards and safety invariants:** [`docs/developer/coding-standards-and-invariants.md`](docs/developer/coding-standards-and-invariants.md)
- **Extension touchpoints:** [`docs/developer/extending-schegent.md`](docs/developer/extending-schegent.md)
- **Setup and contribution rules:** [`CONTRIBUTING.md`](CONTRIBUTING.md)

## Verification

Run from this directory after installing both trees (`npm ci` and `npm --prefix webview-ui ci`). Prefer the tiered shortcuts while iterating instead of running overlapping commands sequentially:

```bash
npm run test:gates   # Tier 0: lint, parity, and contract gates
npm run verify:edit  # Tier 1: gates + host/webview builds, typechecks, and unit tests
npm run verify:push  # Tier 2: verify:edit + ESLint + contracts, docs, secrets, workflow-pin, and license checks
npm run gate         # Tier 3: full local gate (5 repo checks + npm run ci)
```

`npm run gate` runs the five repository checks (`contracts:check`, `docs:check`,
`security:secrets`, `security:actions`, `license:check`) and then `npm run ci`
(which already includes typechecks, lint, builds, coverage, evals, visual, `a11y`,
`test:perf`, `test:e2e`, `package:smoke`, and `test:integration`), and is the full
verification required before recording a merge gate (`npm run gate:record`).

## UI strings

Schegent is English-only by decision: write literal English strings directly
where they render and do not introduce a localization framework.
