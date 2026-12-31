# Local Development and Testing

This guide covers setting up a local development environment, building and debugging the extension, running all verification suites, and diagnosing webview route issues.

<!-- Source: ../../package.json -->
<!-- Source: ../../.vscode/launch.json -->
<!-- Source: ../../scripts/check-playwright-browser.mjs -->

## Prerequisites and checkout setup

- **Node.js:** `^22.22.3` or `^24.15.0` (`.nvmrc` pins `24.19.0`; `node:sqlite` requires SQLite `3.51.3+` on source builds).
- **VS Code:** VS Code 1.107.0 or newer (`engines.vscode: "^1.107.0"`; `1.125.0+` recommended for SQLite `3.51.3+`).
- **Two-command install (required):** `.npmrc` sets `ignore-scripts=true` in both root and `webview-ui/`, so root `npm ci` does not install `webview-ui`. Always run both commands:

```bash
nvm use
npm ci
npm --prefix webview-ui ci
```

To run browser-backed visual and accessibility tests, install Playwright's Chromium binary once:

```bash
npx playwright install chromium
```

## Building and debugging locally

1. **Build host and webview bundles:**

   ```bash
   npm run build
   ```

   (`npm run build:webview` runs `scripts/check-webview-install.mjs` then Vite; `npm run build:host` runs `esbuild.config.mjs` producing `dist/extension.js`, `dist/acp-stdio-bridge.js`, and read workers.)
2. **Watch webview changes during UI work:**

   ```bash
   npm run dev:webview
   ```

3. **Launch Extension Development Host (F5) or debug a host test:**
   - Open this repository root in VS Code.
   - Press **F5** and select **`Run Extension`** (defined in `.vscode/launch.json`, resolving `dist/**/*.js` only) to launch an Extension Development Host window, or **`Debug Current Host Test File`** to step through the active Vitest file.
   - Open a disposable trusted folder in the Extension Development Host window.
   - Inspect webview logs via **Developer: Open Webview Developer Tools** and host logs via the **Schegent** Output channel or **Dashboard → System Log**.

## Complete npm scripts reference (all 60 scripts)

### Build and contract codegen

| Script | Purpose |
|---|---|
| `build` | Runs `build:webview && build:host`. |
| `build:host` | Bundles extension host, ACP bridge, and workers via `node esbuild.config.mjs`. |
| `build:webview` | Checks `webview-ui` install then runs Vite build (`dist/webview/`). |
| `dev:webview` | Runs Vite build watch for `webview-ui/`. |
| `contracts:generate` | Regenerates TypeScript IPC types, runtime validators, JSON schemas, and webview mirrors from `scripts/contracts/ipc-descriptors/`. |
| `contracts:check` | Fails if any generated contract file drifts from its descriptor. |

### Typechecking, linting, and repository policy checks

| Script | Purpose |
|---|---|
| `typecheck` | Typechecks extension host (`tsc --noEmit`). |
| `typecheck:tests` | Typechecks host test suites (`tsc -p tsconfig.tests.json --noEmit`). |
| `typecheck:webview` | Runs `svelte-check` on `webview-ui/`. |
| `lint` | Runs ESLint 9 flat config on host TypeScript (`node scripts/lint.mjs host`). |
| `lint:webview` | Runs ESLint 9 + Svelte rules on `webview-ui/` (`node scripts/lint.mjs webview`). |
| `docs:check` | Runs `check-docs.mjs`, `check-doc-links.mjs` (paths, section anchors, source citations), `check-gate-coverage-parity.mjs`, `generate-verification-scripts.mjs --check`, and `check-release-evidence-provenance.mjs`. |
| `security:secrets` | Runs `secretlint` across all tracked files (`git ls-files`). |
| `security:secrets:staged` | Runs `secretlint` on staged changes (invoked by `scripts/hooks/pre-commit`). |
| `security:actions` | Runs `scripts/check-workflow-pins.mjs`. |
| `security:audit` | Runs operator-invoked registry-backed npm audit (`scripts/security-audit.mjs`). |
| `security:advisory-diff` | Captures and compares lockfile advisories against a base commit (`scripts/advisory-diff.mjs`, report-only). |
| `license:check` | Verifies three structural facts: `LICENSE.md` exists, the license record in [Packaging and release](packaging-and-release.md) exists, and the manifest `license` field matches (does not audit transitive dependency licenses). |
| `audit:verify` | Verifies `.schegent/audit.log` SHA-256 hash chain via `scripts/verify-audit-chain.ts`. |
| `selftest:install` | Runs clean-install two-command self-test (`scripts/clean-install-selftest.sh`). |

### Unit, contract, lint, browser, perf, and integration tests

| Script | Purpose |
|---|---|
| `test` | Builds webview & host, then runs host Vitest and webview Vitest. |
| `test:gates` | Runs `vitest run tests/lint tests/parity tests/contract` (fast architectural & contract gates). |
| `test:affected` | Runs Vitest only for tests affected by uncommitted changes (`scripts/test-affected.mjs`). |
| `test:host` | Runs all host Vitest suites (`vitest run`). |
| `test:host:rest` | Runs host unit, integration, and `webview-bundle-boundary.test.ts` (used after `test:gates` in `verify:edit`). |
| `test:coverage` | Runs host Vitest with V8 coverage. |
| `coverage:headroom` | Checks host coverage against configured headroom ratchets. |
| `test:webview` | Runs Svelte component and lib Vitest suites in `webview-ui/`. |
| `test:webview:coverage` | Runs `webview-ui` Vitest with coverage. |
| `test:calendar` | Runs deterministic review-date calendar checks (`scripts/verify-deterministic.mjs --calendar`). |
| `test:perf` | Runs performance budget suites (`vitest.perf.config.ts`). |
| `test:soak` | Runs sustained evidence-path soak test (`tests/perf/sustained-evidence-path.test.ts`). |
| `test:e2e` | Runs end-to-end Vitest suite (`vitest.e2e.config.ts`). |
| `test:evals` | Runs backend outcome, behavior, sandbox, and artifact eval suites (`vitest.evals.config.ts`). |
| `canary` | Runs backend ACP transport canary (`npm run canary -- --fixture` for offline stub; live mode requires authenticated CLIs). |
| `canary:record` | Records live canary fixtures under `tests/fixtures/canary-live`. |
| `test:visual` | Checks Playwright browser, builds webview, and runs Playwright visual regression tests (`playwright.config.ts`). |
| `a11y` | Checks Playwright browser, builds webview, and runs axe-core accessibility scans (`playwright.a11y.config.ts`). |
| `test:integration:compile` | Compiles VS Code Electron integration tests (`tsconfig.integration.json`). |
| `test:integration` | Builds, compiles integration tests, and launches isolated VS Code Electron test host (`out/tests/integration/runTest.js`). |

### Aggregate verification tiers & release scripts

| Script | Purpose |
|---|---|
| `verify:edit` | Tier 1: `test:gates`, builds, typechecks, `test:host:rest`, and `test:webview`. |
| `verify:push` | Tier 2: `verify:edit` plus lints and the 5 repository checks (`contracts:check`, `docs:check`, `security:secrets`, `security:actions`, `license:check`). |
| `verify:all` | Lighter local sweep: typechecks, lints, 5 repository checks, builds, `test:host`, `test:webview:coverage` (no browser, packaging, or Electron suites). |
| `verify:deterministic` | Runs deterministic verification checks under commit-pinned clock (`scripts/verify-deterministic.mjs`). |
| `verify:hooks` | Checks whether local Git hooks (`scripts/hooks/`) are active (`scripts/verify-hooks-preflight.mjs`). |
| `verify:linux` | Runs container Linux arm64 unit/contract leg (`sh scripts/linux-leg.sh`; pass `--with-host` to include Xvfb/Electron extension-host integration). |
| `ci:fast` | `verify:all` + `test:evals` + `test:visual` + `test:perf` + `build:host` + `package:smoke`. |
| `ci` | Full code/test/packaging/integration suite (omits the 5 outer repository checks). |
| `gate` | **Full local gate:** 5 repository checks + `npm run ci`. |
| `verify:release` | `gate` equivalent plus `verify:linux`. |
| `gate:record` | Runs `npm run gate` on a clean `HEAD` and writes local `.gate-attestation.json`. |
| `gate:distance` | Reports commit distance from the newest `.gate-attestation.json` (read-only, always exits 0). |
| `qualification:status` | Reports freshness of `.backend-qualification.json` against source/build fingerprints. |
| `release:preflight` | Verifies local gate attestation, backend qualification, and manifest version agreement. |
| `review:due` | Lists upcoming/due dated review obligations (`scripts/review-due-report.mjs`, report-only). |
| `sbom` | Generates CycloneDX SBOM (`schegent-sbom.cdx.json`) from both lockfiles and build module graphs (requires `npm run build` first so `dist/module-graph/*.json` exists). |
| `notices` | Generates `THIRD-PARTY-NOTICES.md` from installed module graphs. |
| `package` | Runs `sbom`, `notices`, and `vsce package --no-dependencies` (local trial VSIX; requires `npm run build` first). |
| `package:smoke` | Inspects packaged VSIX allowlist, notices, SBOM, and size ceilings (2 MiB compressed / 8 MiB uncompressed). |
| `release` | Runs `release:preflight` then `scripts/prepare-release.mjs` to emit a verified candidate receipt under `.release/`; requires `-- --advisory-capture root=<path> --advisory-capture webview-ui=<path>`. |

## Diagnosing built webview routes

If a lazy-loaded Dashboard route fails to mount or times out in Playwright visual tests (`tests/visual/webview.visual.spec.ts`):
1. Run `npm run build:webview` and inspect `dist/webview/` to confirm `index.html`, `dashboard.html`, and lazy route chunks emitted cleanly.
2. Check that port `4173` is not held by another local process before running `npm run test:visual` or `npm run a11y`.
3. Inspect `webview-ui/src/dashboard/route-loader.ts` and `webview-ui/src/dashboard/__tests__/App.route-loading.test.ts` to verify the route chunk import resolves deterministically without host-side errors.
