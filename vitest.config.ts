import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';

export default defineConfig({
  // Feature 059 — alias the bare `vscode` specifier to a default stub so
  // modules that statically import `vscode` (e.g.
  // `src/state/capability-trust-resolver.ts`) can be loaded by tests that
  // do not supply their own `vi.mock('vscode', …)`. Tests that need real
  // VS Code semantics continue to override the alias via `vi.mock` at
  // module scope.
  resolve: {
    alias: {
      vscode: fileURLToPath(new URL('./tests/__stubs__/vscode.ts', import.meta.url))
    }
  },
  test: {
    include: [
      'tests/unit/**/*.test.ts',
      // FR-R3-042 — `tests/perf/**` is deliberately absent.
      //
      // It used to be here AND invoked separately as `test:perf` in the `ci`
      // chain, so every wall-clock budget was asserted twice per gate for one
      // signal: double the flake exposure, no extra information. It is now run
      // once, by `test:perf`, which both `ci` and `ci:fast` name explicitly.
      //
      // Excluding it here rather than dropping `test:perf` from the chain is the
      // choice that keeps timing assertions out of `test:host`. That suite is
      // the one FR-R3-033 made hermetic, and a wall-clock assertion inside it is
      // an environment-dependent failure in a suite whose whole value is that it
      // is not. Naming perf explicitly also makes it visible in the chain rather
      // than an invisible passenger of the default include.
      'tests/integration/**/*.test.ts',
      'tests/parity/**/*.test.ts',
      'tests/lint/**/*.test.ts',
      'tests/contract/**/*.test.ts'
    ],
    exclude: [
      '**/node_modules/**',
      '**/dist/**',
      'tests/integration/**/*.host.test.ts',
      'tests/integration/runTest.ts',
      'tests/integration/index.ts'
    ],
    environment: 'node',
    // FR-R3-137 (T1531b) — the descriptor-leak detector.
    //
    // Registers one `process.on('warning')` listener per worker and exposes an
    // OPT-IN `expectNoDescriptorWarnings()` a file calls in its own `afterAll`.
    // Opt-in rather than global on purpose: a listener that failed the run on any
    // descriptor warning would fail on a leak an unrelated suite has been
    // emitting all along, which is a different item's defect arriving as this
    // one's red tree. The module's header carries the rest.
    //
    // Not added to `vitest.perf.config.ts`: that config is FR-R3-042's, and the
    // perf suite asserts `openDescriptorCount` returning to baseline, which is a
    // stronger claim than the absence of a GC warning.
    setupFiles: ['./tests/setup/descriptor-warnings.ts'],
    // Vitest's default is 5s for both, and 5s was never a number anyone chose
    // for this suite — it is what you get by not setting it.
    //
    // What this suite actually contains: `tests/integration/**` spawns real
    // processes, writes real files and drains real queues. On an IDLE machine
    // `concurrent-run-execution.test.ts` runs 21 tests in 22.1s and
    // `concurrency-cap.test.ts` runs 5 in 7.4s. Those averages sit against a 5s
    // per-test ceiling, so the margin is near zero before anything goes wrong.
    //
    // Measured 2026-08-23: with an unrelated 10-worker build running on this
    // 10-core machine, `npm run test:host` failed 14-17 tests, every one of them
    // `Test timed out in 5000ms`, and always from the same six integration
    // files. The identical commit had passed `npm run ci` end to end 40 minutes
    // earlier on an idle machine. Nothing about the code changed between the
    // two runs; only what else the CPU was doing.
    //
    // That is not a flaky suite, it is a suite measuring the machine — the same
    // defect FR-R3-033 fixed in `drainUntil`, which bounded a wait in
    // event-loop rounds rather than elapsed time and so failed under load for
    // exactly this reason. A timeout that a passing test approaches on an idle
    // box reports load, not correctness.
    //
    // 30s is chosen as roughly 4x the slowest observed single-file average, not
    // to paper over a hang: a genuine deadlock still fails, 25s later. The
    // wall-clock cost of the raise is zero on a green run, because a passing
    // test never reaches its timeout.
    //
    // Re-measured 2026-11-24 (`FR-R7-18` / `N06`, darwin/arm64, 16-core Apple
    // M4 Max, Node v24.22.2) after splitting multi-invariant quota/candidate/
    // availability mega-tests (26 -> 56 cases, 213 -> 261 assertions), removing
    // avoidable fixed sleeps across unit/integration/visual/webview suites, and
    // expanding `tests/lint/waits-are-bounded-by-time.test.ts` to cover sleep
    // wrappers, step-sum deadline loops, and `tests/integration/`:
    //   - 3 isolated runs of the 19-file async/contention suite (147 tests):
    //     6.51s, 6.53s, 6.55s; 147/147 passed, 0 timeouts (slowest single test
    //     3.14s in `shutdown-teardown-order.test.ts` real SIGTERM->SIGKILL ladder).
    //   - 1 loaded run under 16 saturated CPU workers (1m load avg 5.37 -> 12.95):
    //     16.87s (2.58x isolated wall time); 147/147 passed, 0 timeouts
    //     (`concurrent-run-execution.test.ts` stretched 2.74x from 4.79s to 13.14s;
    //     `concurrency-cap.test.ts` stretched 2.12x from 1.55s to 3.29s; slowest
    //     single test 2.91s).
    // Keeping `testTimeout: 30_000` and `hookTimeout: 30_000` preserves ~9.6x
    // headroom over the slowest real-process test under single-host contention
    // (and accommodates full `test:coverage` V8 + disk overhead) without masking
    // genuine hangs or costing green runs any wall time. Full record:
    // `docs/operations/async-test-flakiness-measurement.md`.
    testTimeout: 30_000,
    hookTimeout: 30_000,
    // Gives the run its own temp root rather than the shared system one, so a
    // saturated `$TMPDIR` cannot turn filesystem-heavy suites into timeouts.
    // Reasoning in the file.
    globalSetup: ['./tests/global-temp-root.ts'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json', 'html', 'lcov'],
      reportsDirectory: 'coverage',
      include: ['src/**/*.ts'],
      // One exclusion, and it is a measured one.
      //
      // `src/ui/sidebar/messages.ts` is a nine-line shim (`wc -l`, so ten
      // by the newline-split convention the LOC budget uses) holding
      // message literals and no executable statement worth measuring.
      // Check the claim rather than trusting the adjective.
      //
      // FR-R3-027 removed the other two. `src/extension.ts` was excluded
      // as an activation entry "exercised end-to-end via integration
      // tests, not unit tests" — and measurement showed that premise named
      // the wrong suite: the file is 74.64% statement-covered by the suite
      // that runs on every `npm run test`, while the `*.host.test.ts` files
      // the comment referred to are excluded at line 40 above and are
      // reached in CI only after the visual-regression step. Including it
      // costs 0.30 points of line coverage. `src/**/*.d.ts` was deleted
      // because it matched zero files under `src/`; an exclusion that
      // excludes nothing is a comment pretending to be a decision.
      exclude: ['src/ui/sidebar/messages.ts'],
      // Floors pinned below measured coverage, and deliberately not raised
      // to meet it: a floor set to what today's tree happens to hit makes
      // the next legitimate refactor red for nothing.
      //
      // Measured 2026-08-22 on darwin, branch
      // 110-coverage-and-budget-gate-completeness, with `src/extension.ts`
      // in the measured set (411 files): 89.64% statements (38720/43192) /
      // 88.11% branches (13088/14854) / 91.65% functions (2437/2659) /
      // 89.64% lines. Statements and functions reproduced exactly across
      // runs; branches moved 0.02 points (13081/14848 in one run), because
      // v8 attributes branch ranges from what actually executed. A floor
      // pinned to a measured number would be pinned to that noise too.
      //
      // The previous comment recorded a Linux branch-056 run (~88.7 /
      // ~84.1 / ~88.2 / ~88.7); its branches figure had drifted four points
      // from actual, which is why the platform and branch are named here
      // and the full run is recorded in
      // docs/development/coverage-measurements.md.
      //
      // The 80% line matches the service-level target in CLAUDE.md.
      //
      // FR-R3-100 (FR-016) — this comment used to end "CI fails on regression",
      // which was false in two directions at once: `ci` ran `test:host` (`vitest
      // run`, no coverage), so these thresholds were applied by nothing, and after
      // FR-R3-099 there is no CI to fail. Both halves are now true instead: `ci`
      // runs `test:coverage`, so the attested chain -- and therefore every release
      // -- is refused when any floor below regresses. A declared threshold no
      // command enforces is this round's signature defect; it was here.
      //
      // Review gap GC-17 (2026-11-12) — the floors had drifted 9 to 13 points below
      // measured coverage, so a regression of that size passed. Measured that day on
      // darwin, branch review-gap-closure: 89.07% statements / 86.28% branches /
      // 93.73% functions / 89.07% lines. Each floor now sits about five points below
      // its figure, still clear of the run-to-run noise above, and
      // `npm run coverage:headroom` (scripts/check-coverage-headroom.mjs) refuses a
      // floor that drifts more than five points under the measured value again.

      thresholds: {
        statements: 84,
        branches: 81,
        functions: 88,
        lines: 84
      }
    },
    pool: 'threads',
    // Cap concurrent worker threads at 40% of the host's logical CPUs (4 on a
    // 10-core host, 6 on a 16-core host) so V8 `--coverage` runs across 1,500+
    // test files (including child-process crash, ESLint type-aware lint-input,
    // and git-lane suites) do not saturate the single main thread or push
    // heavy suites past per-test or Birpc 60 s `onTaskUpdate` RPC timeouts.
    maxWorkers: '40%'
  }
});
