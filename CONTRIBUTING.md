# Contributing to Schegent

Schegent accepts changes through pull requests targeting `develop`. No hosted CI runs on GitHub pull requests or tags (see [Current release controls](docs/reference/current-release-controls.md)), so local verification is the complete gate — run `npm run gate` before opening a pull request.

<!-- Source: package.json -->
<!-- Source: .npmrc -->
<!-- Source: .vscode/launch.json -->
<!-- Source: scripts/check-playwright-browser.mjs -->

## Before you edit code

1. **Read the architecture map:** [ARCHITECTURE.md](ARCHITECTURE.md) and [Codebase architecture](docs/developer/architecture.md).
2. **Read the coding standards and invariants:** [Coding standards and invariants](docs/developer/coding-standards-and-invariants.md) is the single source of truth for host, webview, state, IPC, redaction, lock, SQLite, runner, and catalog invariants enforced by `npm run test:gates`.
3. **Check extension touchpoints:** [Extending Schegent](docs/developer/extending-schegent.md) lists exact files and contract regeneration steps for common changes.

## Prepare a checkout

Use Node `24.19.0` (`.nvmrc`); both package manifests declare `^22.22.3 || ^24.15.0` (which include the SQLite `3.51.3` WAL-reset fix; note the macOS arm64 Node 24 crash note `Segmentation fault: 11` in [Qualification matrix](docs/reference/qualification-matrix.md)).

```bash
nvm use
npm ci
npm --prefix webview-ui ci
```

**Both install commands are required.** `.npmrc` sets `ignore-scripts=true` in both the root and `webview-ui/` trees, so the root install never populates `webview-ui/node_modules`. Without `npm --prefix webview-ui ci`, `npm run build` fails immediately at `scripts/check-webview-install.mjs`. Run `npm run selftest:install` (`scripts/clean-install-selftest.sh`) whenever you change `.npmrc`, `package-lock.json`, or `webview-ui/package-lock.json` to verify a clean two-command install end to end.

To run Playwright visual and accessibility tests, install Chromium explicitly:

```bash
npx playwright install chromium
```

### Optional local Git hooks

Activate the repository's staged secret-scanning pre-commit hook (`scripts/hooks/pre-commit`):

```bash
git config core.hooksPath scripts/hooks
npm run verify:hooks
```

## Build, run, and debug

```bash
npm run build
```

Press **F5** in VS Code and select **`Run Extension`** (defined in `.vscode/launch.json`, resolving compiled outputs strictly under `dist/**/*.js`, enforced by `tests/lint/launch-config-outfiles.test.ts`; use **`Debug Current Host Test File`** to debug a single Vitest file) to launch an Extension Development Host window. There is no checked-in `.vscode/tasks.json`; VS Code satisfies `preLaunchTask` from auto-detected npm tasks. Use `npm run dev:webview` for live webview rebuilds while iterating on Svelte components.

## Verification tiers

Verification runs in four ordered tiers, cheapest first (each higher tier includes every check from the lower tier — see [Contracts and verification](docs/developer/contracts-and-verification.md) for what each tier covers and does not establish):

| Tier | Command | When to run |
|---|---|---|
| Tier 0 (gates only) | `npm run test:gates` | Immediate feedback on lint, parity, and contract invariants. |
| Tier 1 (edit loop) | `npm run verify:edit` | While iterating on host or webview code and tests. |
| Tier 2 (pre-push) | `npm run verify:push` | Before pushing a branch (adds ESLint + all 5 repository checks). |
| Full local gate | `npm run gate` | Before opening a PR or recording a clean branch head (`npm run gate:record`). |
| Release + Linux leg | `npm run verify:release` | Full gate plus the container Linux arm64 leg (`npm run verify:linux`). |
| Local preflight shorthand | `npm run ci:fast` | Not a verification tier; runs `verify:all`, `test:evals`, `test:visual`, `test:perf`, `build:host`, and `package:smoke` (omits host VS Code integration, `a11y`, and `test:e2e`). |

See [Local development and testing](docs/developer/local-development-and-testing.md) for all 60 `npm run` scripts and [Qualification matrix](docs/reference/qualification-matrix.md) for observed platform cells.

### Structural license check

`npm run license:check` (`scripts/check-licenses.mjs`) verifies three structural facts: `LICENSE.md` exists, the license record in [Packaging and release](docs/developer/packaging-and-release.md) exists, and the `package.json` `license` field matches. Third-party dependency notices are generated at package time via `npm run notices`.

### Formatting and code style

There is no `format` script, `.prettierrc*` config, or `prettier` devDependency; match surrounding file formatting and satisfy `npm run lint`, `npm run lint:webview`, and all three typechecks (`typecheck`, `typecheck:tests`, `typecheck:webview`). LoC gates enforce four distinct regimes: `<= 500` physical lines on `.svelte` components (`svelte-component-loc-budget.test.ts`), `< 800` physical lines in `src/queue/*.ts` (`queue-module-loc-budget.test.ts`), a `1,000`-code-line entry condition on `src/**/*.ts` plus a hard `< 1,000`-code-line cap on production `webview-ui/src/**/*.ts` (`source-loc-budget.test.ts`), and per-file caps such as `phase-runner.ts` (`phase-runner-loc-budget.test.ts`).

## Branching, commits, and pull request checklist

- Target branch: `develop`.
- Commit style: [Conventional Commits](https://www.conventionalcommits.org/) (`feat`, `fix`, `refactor`, `perf`, `docs`, `test`, `build`, `ci`, `chore`).
- Contract edits: whenever you change `scripts/contracts/ipc-descriptors/` or `scripts/contracts/snapshot-descriptors.mjs`, run `npm run contracts:generate` and confirm `npm run contracts:check` exits `0`.
- Before opening a PR, complete the checklist in [.github/PULL_REQUEST_TEMPLATE.md](.github/PULL_REQUEST_TEMPLATE.md) and confirm `npm run gate` passes cleanly.
