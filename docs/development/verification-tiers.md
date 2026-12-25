# Verification tiers

**Added**: 2026-08-28 (`FR-R3-132`, T1503) · **Updated**: 2026-12-11 (`FR-R9-06`) · **Step list**: `repo/scripts/verification-steps.json` · **Generator**: `repo/scripts/generate-verification-scripts.mjs` · **Gate**: `repo/tests/lint/verification-tiers.test.ts`

Four commands, cheapest first. Each one runs everything the one before it runs, and `tests/lint/verification-tiers.test.ts` proves that independently as a set relation over `package.json` rather than trusting this page or sharing logic with the generator.

| Tier | Command | Roughly | Run it |
|---|---|---|---|
| Fast gates | `npm run test:gates` | lint, parity, and contract suites only (~27s) | after editing comments, docs, contracts, or lint rules |
| Edit loop | `npm run verify:edit` | fast gates + webview build + typechecks + both unit suites | after a small change, before you look away |
| Pre-push | `npm run verify:push` | the edit tier + lint, contracts, docs, security, licences | before the result matters to anyone else |
| Release | `npm run verify:release` | everything: coverage, evals, visual, a11y, perf, e2e, packaging, integration, and `verify:linux` | before a release |

## Single verification step list (`FR-R7-08`)

All seven aggregate scripts in `repo/package.json` (`verify:edit`, `verify:push`, `verify:release`, `verify:all`, `ci:fast`, `ci`, `gate`) are generated from one machine-readable step list: `repo/scripts/verification-steps.json`. Each step declares its `name`, `command`, `firstTier`, `requiresWebviewBuild`, and `category` (plus any runtime `precondition`).

- **Regenerate** after editing `scripts/verification-steps.json`: `node scripts/generate-verification-scripts.mjs` (rewrites only the seven generated aggregate entries in `package.json`).
- **Verify freshness**: `node scripts/generate-verification-scripts.mjs --check` (wired into `npm run docs:check`). Hand-editing any generated aggregate entry in `package.json` fails `--check`.
- **Independent proof**: `tests/lint/verification-tiers.test.ts` parses `package.json` directly and never reads `scripts/verification-steps.json` or `scripts/generate-verification-scripts.mjs`, so generator bugs cannot mask a missing lower-tier step.

### Measured `test:gates` duration and SC-002 transitive-target comparison (2026-11-19)

Measured on darwin/arm64 (Node `24.19.0`):

- `npm run test:gates` (`vitest run tests/lint tests/parity tests/contract`): **269 test files** (~27.0s vitest duration, 27.4s wall clock).
- `npm run test:host` (`vitest run`): **1,502 test files** (~180–240s wall clock).
- `tests/lint/test-gates-parity.test.ts` proves `test:gates` matches the exact lint, parity, and contract subset of `vitest.config.ts` and fails if a new gate directory is added without updating `test:gates`.

Transitive leaf-target comparison against the pre-`FR-R7-08` hand-maintained aggregates:

| Aggregate | Pre-FR-R7-08 leaves | Post-FR-R7-08 leaves | Deliberate delta and reason |
|---|---|---|---|
| `verify:edit` | 6 | 7 | `+test:gates` (lowest tier included in every higher tier so the subset proof holds) |
| `verify:push` | 13 | 14 | `+test:gates` (via `verify:edit`); `docs:check` also runs `generate-verification-scripts.mjs --check` |
| `verify:release` | 22 | 24 | `+test:gates` (via `verify:edit`) and `+verify:linux` (GC-18 local Linux container leg placed in the release tier) |
| `verify:all` | 13 | 13 | Exact match (0 leaf delta) |
| `ci:fast` | 17 | 17 | Exact match (0 leaf delta) |
| `ci` | 15 | 15 | Exact match (0 leaf delta) |
| `gate` | 20 | 20 | Exact match (0 leaf delta; `docs:check` now includes `--check`) |

## Why this exists

The full local gate is long, and a contributor facing a twenty-minute wait for a two-line change runs
it or skips it — mostly skips it. That is not a discipline problem; it is a missing tier. The audit of
2026-08-27 recommended the model and named the one caveat that makes it safe (below).

`ci:fast` was the evidence that somebody had already wanted this. Its name promises a fast loop and
its body runs the eval corpus, the visual suite, the perf suite, a host build and a VSIX smoke test.
`repo/tests/lint/lint-gates-are-hermetic.test.ts` had already recorded that the same script's
*description* drifted from what it runs. **`ci:fast` is not retired and it is not a tier**: it is the
CI-shaped route that skips the coverage instrumentation, and it is named here so nobody reaches for it
expecting the edit loop.

## What a tier is not

**A tier changes WHEN a gate runs. It never changes WHETHER a gate runs.** Every target named by a
lower tier is named by every higher one, and `verify:release` covers every leaf command the release
`gate` covers. `FR-R3-121`'s census of the governance surface found nothing retirable, and trading
visible friction for invisible regressions is the trade the audit warns against by name.

The gate compares **leaf commands**, not script names. A first draft compared names and failed:
`verify:release` does not invoke the name `ci` while running everything `ci` runs. A composite name is
a route to work; the set that matters is the work.

## No tier may reuse a build blindly (input-addressed build reuse, `FR-R9-06`)

This is the audit's one caching caveat and it is load-bearing. The strictness ratchets and the lint
baselines read **source**, so they cannot be stale. A build can: a tier that blindly reused a previous `dist/`
would pass a gate against code that is no longer in the tree, and unlike a source-reading ratchet,
nothing about a stale artifact announces itself. No tier carries blind cache flags (`--cache`,
`--no-clean`, `if [ -d dist`, `skip-build`), and `tests/lint/verification-tiers.test.ts` refuses the
flags that would introduce one.

To eliminate redundant compilations within aggregate runs without risking stale artifacts (`FR-R9-06`):

1. **Verification policy deduplication (`scripts/verification-steps.json`)**: Redundant explicit
   `build:webview`, `build:host`, and `build` steps were removed from `verify:release.extraSteps`
   (already built by `verify:push` → `verify:edit`), while standalone-capable suites (`test:visual`,
   `a11y`, `test:integration`) retain their own build steps so running any suite standalone always
   produces fresh outputs and both build-order gates remain green.
2. **Fail-closed input-addressed reuse (`scripts/build-reuse.mjs`)**: Both `esbuild.config.mjs`
   (`build:host`) and `scripts/build-webview.mjs` (`build:webview`) store freshness stamps outside
   packaged `dist/` at `.tmp/build-freshness/{host,webview}.json`. A build skips recompilation ONLY
   when all non-test source/config inputs, build mode (`NODE_ENV`), verified non-unknown Git build
   identity (`commit` + `dirty` from `scripts/build-identity.mjs`), `dist/module-graph/<half>.json`,
   every expected output file's SHA-256 digest, and `scripts/check-build-freshness.mjs` mtimes all
   match (`SCHEGENT_FORCE_REBUILD=1` forces an unconditional rebuild). Any source edit, mode toggle,
   commit change, clean ↔ dirty transition, missing/modified output, or unknown Git identity triggers
   a full rebuild.

### Measured `verify:release` build invocation and compilation counts (`FR-R9-06`)

| Chain & Metric | Before (`FR-R9-06`) | After (`FR-R9-06`) | Notes |
|---|---|---|---|
| `verify:release` expanded `build:webview` script calls | `6` | `4` | `1` in `verify:edit` + `3` in standalone-capable `test:visual`, `a11y`, `test:integration` |
| `verify:release` expanded `build:host` script calls | `4` | `2` | `1` in `verify:edit` + `1` in standalone-capable `test:integration` |
| `verify:release` actual Vite compilations (unchanged tree) | `6` | `1` | Remaining `3` script calls hit verified input/mode/Git-identity reuse |
| `verify:release` actual esbuild compilations (unchanged tree) | `4` | `1` | Remaining `1` script call hits verified input/mode/Git-identity reuse |
| `gate` / `ci` actual compilations (unchanged tree) | `5` Vite / `3` esbuild | `1` Vite / `1` esbuild | `ci` keeps explicit `build` before `package:smoke`; reuse eliminates redundant recompiles |

## What each tier establishes

### `test:gates` — structural, parity, and contract invariants hold

`vitest run tests/lint tests/parity tests/contract` (explicit path arguments checked against `vitest.config.ts` by `tests/lint/test-gates-parity.test.ts`).

**What this tier does NOT establish**: that the TypeScript compiler accepts the tree, that the webview builds, that unit or integration behaviour tests pass, that ESLint is clean, or anything requiring a browser or container runtime. A green `test:gates` run means *"none of the structural, parity, or contract gates broke"* — and because the LoC budget gates measure lexical code lines (`tests/lint/code-lines.ts`), adding explanatory comments or blank lines never trips them.

### `verify:edit` — the change compiles and behaves

`test:gates`, `build:webview`, `build:host`, `typecheck:webview`, `typecheck:tests`, `test:host:rest`, `test:webview` (`test:gates` ∪ `test:host:rest` equals `test:host` with only `webview-bundle-boundary.test.ts` re-run after `build:webview`, verified by `tests/lint/test-gates-parity.test.ts`; `typecheck:tests` covers both `src/` and `tests/` identically to `typecheck`, verified by `tests/unit/build/test-typecheck-gate.test.ts`).

**What this tier does NOT establish**: that the change is lint-clean, that the generated contracts
still match their sources, that the documentation links name files that exist and that the sections
live documents name in other files exist ([what that check reads](section-reference-check.md)), that
no secret was committed, or
anything a browser must render. A green edit tier means *"I have not broken behaviour I can see"*. It
supports no claim outside your own working tree.

### `verify:push` — the change is fit for someone else to read

The edit tier, plus `lint`, `lint:webview`, `contracts:check`, `docs:check`, `security:secrets`,
`security:actions`, `license:check`.

**What this tier does NOT establish**: coverage thresholds, visual stability, accessibility, perf
budgets, packaging, or that the extension activates. A green push tier supports *"this is reviewable"*
— it does not support a release note, a performance claim, or an accessibility claim.

### `verify:release` — everything the release gate covers, plus the local Linux leg

`build:webview`, `build:host`, `typecheck:webview`, `typecheck:tests`, `lint`, `lint:webview`, `contracts:check`, `docs:check`, `security:secrets`, `security:actions`, `license:check`, `test:coverage`, `coverage:headroom`, `test:webview:coverage`, `test:evals`, `test:visual`, `a11y`, `test:perf`, `test:e2e`, `package:smoke`, `test:integration`, `verify:linux` (`test:coverage` and `test:webview:coverage` replace the plain `verify:push` test runs under strict command-flag equivalence proven in `tests/lint/verification-tiers.test.ts`).

**What this tier does NOT establish**: conformance of any kind. A green a11y scan is not WCAG
conformance (see [`RELEASE.md`](../../RELEASE.md) and
[the AT matrix](../release/accessibility-at-matrix.md)), the perf figures support only the two claims
`RELEASE.md` bounds, and every platform except darwin/arm64 remains in the declared `unverified` tier
([platform observation record](../operations/platform-observation-record.md)).

## `verify:linux` is a release-tier platform step, not a standalone tier

Added 2026-11-12 (review gap GC-18), placed in `scripts/verification-steps.json` at tier `release`
on 2026-11-19 (`FR-R7-08`), and extended with optional `--with-host` Xvfb/Electron execution on
2026-12-11 (`FR-R9-05`). `npm run verify:linux` runs the install, the build, the SBOM,
`typecheck:tests`, lint, `contracts:check` and `test:host` in a Linux container
(`scripts/linux-leg/Dockerfile`) against a commit, `HEAD` by default, piped in with `git archive`. The
script refuses to run while its own files (`scripts/linux-leg.sh`, `scripts/linux-leg/`) differ from
`HEAD`, so neither the tree under test nor the harness can carry uncommitted work. It needs a running Docker daemon — on a machine without one, it fails immediately with `linux-leg: no Docker daemon answered; start Docker (or OrbStack) and run again.` It is the operator's local
replacement for the hosted Linux leg that `FR-R3-099` retired.

Passing `--with-host` (`sh scripts/linux-leg.sh --with-host [<commit>]`) builds the opt-in
`schegent-linux-leg:node-24.19.0-host` image (`WITH_HOST=1`, installing `xvfb` and Electron runtime
libraries) and runs `xvfb-run -a npm run test:integration` after `test:host`. Every container run
unconditionally prints `linux-leg: host-extension-run ran=false reason=not-requested` (default unit
leg), `ran=false reason=xvfb-missing` (fail-closed when requested without `xvfb-run`), or
`ran=true reason=executed rc=<n>` so unit-tier runs are never mistaken for Linux host runs.

It is a step of `verify:release` rather than a tier between `verify:push` and `verify:release`, because
on its own it is not a superset of `verify:push`: it skips the docs, security and licence checks and
every webview check, and runs part of the release gate on another platform instead. Default runs
establish the unit tier on Linux and nothing more: no extension host, browser or real CLI runs in it, so a green run
does not move Linux out of the `unverified` tier. What it has observed is recorded in the
[platform observation record](../operations/platform-observation-record.md#local-linux-leg-2026-11-12).

## Standalone local hardening commands (`FR-R9-05`)

These four commands complement the four tiers without altering the tier superset proof or wiring
report-only/billable steps into `npm run gate`:

- **`npm run verify:hooks`** (`scripts/verify-hooks-preflight.mjs`) — independently invokes the
  workspace's read-only `scripts/hooks-preflight.sh` (or checks `repo/`'s own `core.hooksPath` and
  `pre-commit` hook in a standalone clone), detecting disabled hooks in either repository even when
  `pre-push` never executes.
- **`npm run qualification:status`** (`scripts/qualification-status.mjs`) — non-billable (0 live
  turns) earlier warning reusing `decideQualification` across record age (including a 3-day
  approaching-expiry window), installed CLI versions, source/build fingerprint, and commit
  reachability (including recent observations whose commit cannot resolve). Supports `--warn-only`
  and `--strict`; `gate:record` and `gate:distance` also print its non-blocking advisory line.
- **`npm run verify:deterministic`** (`scripts/verify-deterministic.mjs`) — runs deterministic
  regression checks with the review calendar pinned to the checked-out commit
  (`SCHEGENT_DETERMINISTIC_CLOCK=commit`) and excludes wall-clock `test:perf`, so historical commits
  yield the same deterministic verdict on later dates.
- **`npm run test:calendar`** — runs the live-calendar review gates (`held-major-staleness`,
  `dated-review-records`, `at-matrix-honesty`, and `svelte-surface-reachability`) directly against
  the current wall clock (refusing deterministic clock env overrides) alongside `npm run review:due`
  and `npm run test:perf`.

## Run heavy tiers sequentially (avoid contention)

Run heavy verification suites and tiers **one at a time on a quiet machine** — do not launch them in parallel terminals or alongside another heavy build or test run. The aggregate scripts (`verify:edit`, `verify:push`, `verify:release`, `ci`, `gate`) sequence steps automatically; run standalone heavy suites sequentially for the same reasons:

- **`test:perf` and `test:soak`**: `vitest.perf.config.ts` sets `singleThread: true` and asserts wall-clock and event-loop delay budgets. Competing CPU or disk activity causes false timing failures unrelated to code regressions.
- **`test:visual` and `a11y`**: Both `playwright.config.ts` and `playwright.a11y.config.ts` run Chromium serially (`workers: 1`), rebuild `webview-ui` first, and share the fixture server on `127.0.0.1:4173` (`tests/visual/serve-built-webviews.mjs`). Running them concurrently races the built webview assets and port `4173`.
- **`test:host` and `test:coverage`**: `vitest.config.ts` executes 1,500+ host test files (including child-process and git-lane suites) across `maxWorkers: '40%'` worker threads. Running `test:coverage` (V8 instrumentation) alongside another heavy tier saturates CPU, disk, and Vitest's main-thread RPC.
- **`test:e2e`**: Spawns real child processes against the deterministic fake CLI fixture (`vitest.e2e.config.ts`) and depends on clean process scheduling.
- **`test:integration`**: Rebuilds both bundles (`dist/`), compiles `out/`, and launches a VS Code Electron Extension Development Host (`tests/integration/runTest.ts`), contending for build outputs and desktop/window resources.
- **`verify:linux`**: Streams `git archive HEAD` into a Docker or OrbStack Linux container (`scripts/linux-leg/Dockerfile`) to run a full Linux install, build, SBOM, typecheck, lint, contract check, and `test:host`, heavily competing for host CPU and disk I/O.

## The successor to `verify:edit`, and what it needs

Selecting tests by changed file is the better edit loop, and it is deliberately not what a tier is.
Git-based selection depends on which base ref exists locally, and a selector that silently resolves to
*nothing* is worse than a slow gate: it reports green over an empty set, which is the vacuity failure
this repository has a whole meta-gate family for.

This section named three conditions for such a selector: it **fails when it selects nothing**, what it
misses is **measured and recorded**, and **`verify:push` never uses it**. `npm run test:affected`
(added 2026-12-06, `scripts/test-affected.mjs`) meets them, and it is **not a tier and not evidence**:
no step of `scripts/verification-steps.json` names it, and `tests/unit/build/test-affected.test.ts`
fails if a step or another package script ever does. `verify:edit`, `gate` and the pre-push hook still
run the whole suite.

What it runs, against `HEAD` by default (`-- --base <ref>` to change it, `-- --plan` to print the plan
and run nothing):

- **The tests the changed host code reaches**: `vitest related` over each changed, non-deleted file
  under `src/`, `scripts/` or `tests/`, tracked or untracked. Vitest exits 0 when it selects nothing,
  so the script reads the count from Vitest's JSON report and **fails** when changed code reached no
  test file.
- **`test:gates`, every time.** Those suites read what they check as text, and no import graph sees a
  text read.
- **`test:host` instead of both**, when the change is one the graph cannot trace: `package.json`,
  `package-lock.json`, `.nvmrc`, `.npmrc`, a `tsconfig*.json` or `vitest*.config.*`, a
  non-TypeScript file under `tests/`, or a deleted file under `src/`, `tests/`, `scripts/` or
  `webview-ui/`.

A change under `webview-ui/` prints a reminder to run `npm run test:webview`, which it does not run.

**What it misses (measured 2026-12-06).** Of 1,575 host test files, 562 call `readFileSync`,
`readFile(`, `readdirSync`, `globSync` or `createProgram`. 229 of them are in the gate suites, which
always run. Of the other 333, 329 also name a `src/`, `docs/`, `scripts/` or `specs/` path,
`package.json` or the repository root. Those 329 are the files a text-reading dependency can hide from
`related`. That is an upper bound from a text scan, not a count of real misses: many of those reads are
of a test's own temporary directory. Two other things it does not see: a changed file that reaches some
tests but not every test that depends on it, and anything the webview suite would catch.

Measured cost on 2026-12-06: `related` for `src/lib/io-barrier.ts` ran 148 test files in 35 s, and
`test:gates` takes about 69 s. The unfiltered `test:host` took 261 s.
