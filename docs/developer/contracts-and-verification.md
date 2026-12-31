# Contracts and Verification

This guide documents Schegent's declarative contract generation pipeline, the four ordered verification tiers, ESLint/typecheck rules, and the scanning-gate non-vacuity rules enforced in `tests/lint/`.

<!-- Source: ../../scripts/generate-contract-schemas.mjs -->
<!-- Source: ../../scripts/verification-steps.json -->
<!-- Source: ../../scripts/lint-config.mjs -->
<!-- Source: ../../package.json -->

## Declarative IPC and snapshot contracts

Host TypeScript IPC types, runtime validators, JSON schemas, and webview mirror types are generated from single-source descriptors under `scripts/contracts/ipc-descriptors/`, `scripts/contracts/snapshot-descriptors.mjs`, and `scripts/contracts/canonical-enums.mjs`:

```bash
npm run contracts:generate
npm run contracts:check
```

- **Generated & mirrored artifacts (never hand-edit):**
  - Host generated types & contracts: `src/contracts/generated/sidebar-ipc-types.ts`, `src/contracts/generated/snapshot-types.ts`, `src/contracts/generated/boundary-contracts.ts`
  - Host generated validators: `src/contracts/generated/validators/*.ts` (9 domain modules)
  - Host generated JSON schemas: `src/contracts/generated/schemas/*.schema.json` (6 schemas) + `src/contracts/generated/schemas/contract-families.json`
  - Webview generated mirrors: `webview-ui/src/lib/generated/action-keys.ts`, `webview-ui/src/lib/generated/backend-descriptors.ts`, `webview-ui/src/lib/generated/backend-kinds.ts`, `webview-ui/src/lib/generated/queue-failure-policy.ts`, `webview-ui/src/lib/generated/snapshot-mirror.ts`
  - Whole-file host→webview mirrors outside `generated/`: `webview-ui/src/lib/retry-condition.ts` and `webview-ui/src/lib/fatal-signature-registry.ts`
- `contracts:check` runs in `verify:push` and `gate` and fails immediately if any generated or mirrored file drifts from its source descriptor.

## Verification tiers

Verification is organized into four ordered tiers, cheapest first (`scripts/verification-steps.json`, verified independently by `tests/lint/verification-tiers.test.ts`). Tiers change **when** checks run, never **whether** they run: each higher tier is a strict superset of the lower tier, and no tier may reuse a build artifact across edits (`--cache`, `--no-clean`, or skipping compilation is forbidden).

### Tier 0: `npm run test:gates`
Runs `vitest run tests/lint tests/parity tests/contract`.
- **What this tier establishes:** Architectural invariants, import acyclicity, contract parity, and doc/manifest consistency.
- **What this tier does NOT establish:** Does not build bundles, run TypeScript or Svelte typechecks, run ESLint, run host/webview unit or integration suites, or exercise browser/Electron runtimes.

### Tier 1: `npm run verify:edit`
Runs `test:gates`, `build:webview`, `build:host`, `typecheck:webview`, `typecheck:tests`, `test:host:rest`, and `test:webview`.
- **What this tier establishes:** Clean host + webview compilation, type safety, and all host + webview unit/integration/contract/lint Vitest suites.
- **What this tier does NOT establish:** Does not run ESLint, `contracts:check`, `docs:check`, `security:secrets`, `security:actions`, `license:check`, coverage headroom, evals, visual/a11y Playwright suites, perf/E2E suites, VSIX packaging smoke, or live Electron integration.

### Tier 2: `npm run verify:push`
Runs `verify:edit` plus `lint`, `lint:webview`, and all five repository checks (`contracts:check`, `docs:check`, `security:secrets`, `security:actions`, `license:check`).
- **What this tier establishes:** Full pre-push code, lint, contract, documentation link/section/citation, secret, and license hygiene.
- **What this tier does NOT establish:** Does not run coverage headroom, evals, Playwright visual/a11y suites, performance/E2E suites, VSIX packaging smoke, Electron host integration, or the container Linux leg.

### Tier 3: `npm run gate` and `npm run verify:release`
`npm run gate` runs the five repository checks followed by `npm run ci` (typechecks, lints, builds, host & webview coverage + headroom, evals, visual, a11y, perf, E2E, `package:smoke`, and live VS Code Electron `test:integration`). `npm run verify:release` runs the complete `gate` target set plus `npm run verify:linux` (container Linux arm64 leg).
- **What this tier does NOT establish:** Does not execute live billable backend provider turns (use `npm run canary`), native Linux/Windows desktop editor qualification, or human screen-reader verification.

### What `ci:fast` is
`npm run ci:fast` is a legacy composite alias (`verify:all` + `test:evals` + `test:visual` + `test:perf` + `build:host` + `package:smoke`)—it is **not** a fast edit loop and omits `a11y`, `test:e2e`, and `test:integration`. Prefer `verify:edit` while iterating, `verify:push` before pushing, and `gate` before opening a PR.

## Documentation checks (`npm run docs:check`)

`docs:check` runs five scripts:
1. `scripts/check-docs.mjs` — manifest/webview version parity, required docs presence, Command Palette freshness, `RELEASE.md` `GATE_COMMAND` agreement, and `ACTION_KEYS` parity in `docs/reference/api-and-cli.md`.
2. `scripts/check-doc-links.mjs` — relative Markdown link existence, cross-file `#heading` / `§` section reference resolution in live docs, and `src/` / `scripts/` / `tests/` / `webview-ui/` source-path citation liveness across `README.md`, `ARCHITECTURE.md`, `CONTRIBUTING.md`, `docs/user/`, `docs/reference/`, and `docs/developer/`.
3. `scripts/check-gate-coverage-parity.mjs` — ensures `RELEASE.md`'s listed gate coverage matches the executable script closure.
4. `scripts/generate-verification-scripts.mjs --check` — ensures `package.json` verification scripts match `scripts/verification-steps.json`.
5. `scripts/check-release-evidence-provenance.mjs` — verifies commit pins cited across `README.md`, `RELEASE.md`, and `docs/reference/` resolve in Git history, checks `docs/reference/current-release-controls.md` parity, and enforces review-cadence freshness.

## ESLint, type-aware rules, and scanning-gate non-vacuity

- **ESLint 9 flat config (`scripts/lint-config.mjs`):** Enforces strict type-aware TypeScript and Svelte rules across host and webview, with a ratcheted baseline (`tests/lint/eslint-baseline.json`) that can only shrink.
- **Scanning-gate non-vacuity (`tests/lint/scanning-gates-prove-they-scanned.test.ts`):** Any lint gate under `tests/lint/` that walks files and asserts `expect(offenders).toEqual([])` must also assert a non-empty scan (such as a minimum file count, a known anchor file, or a seeded positive case) so a path typo cannot turn a gate silently vacuous.
