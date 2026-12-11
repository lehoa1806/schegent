#!/usr/bin/env node
// FR-R9-05 (FR-005, FR-006) — deterministic regression verification separated from wall-clock
// `test:perf` and live calendar-expiring wall-clock checks.
//
// Runs the deterministic host/webview/static regression steps with the calendar pinned to the
// checked-out Git commit (`SCHEGENT_DETERMINISTIC_CLOCK=commit`, or an explicit
// `--reference-time <ISO-8601 UTC>`). Wall-clock timing (`npm run test:perf`), live calendar
// expiry (`npm run test:calendar`), and advisory upcoming obligations (`npm run review:due`)
// stay independently runnable.
import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { invokedAsScript } from './invoked-as-script.mjs';
import {
  DETERMINISTIC_CLOCK_ENV,
  REFERENCE_TIME_ENV,
  assertLiveReviewClock,
  resolveReviewClock
} from './review-cadence.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const USAGE =
  'usage: node scripts/verify-deterministic.mjs [--print-plan] [--calendar] [--reference-time <ISO-8601 UTC>]';

/**
 * Calendar-expiring lint test files evaluated against live wall-clock time by `npm run test:calendar`
 * and against the pinned clock by `npm run verify:deterministic`.
 */
export const CALENDAR_TEST_FILES = Object.freeze([
  'tests/lint/held-major-staleness.test.ts',
  'tests/lint/dated-review-records.test.ts',
  'tests/lint/at-matrix-honesty.test.ts',
  'tests/lint/svelte-surface-reachability.test.ts'
]);

/**
 * Deterministic verification step sequence — explicitly excludes wall-clock `test:perf` and
 * never invokes report-only `review:due`.
 */
export const DETERMINISTIC_STEPS = Object.freeze([
  'contracts:check',
  'docs:check',
  'security:secrets',
  'security:actions',
  'license:check',
  'typecheck',
  'typecheck:webview',
  'typecheck:tests',
  'lint',
  'lint:webview',
  'build:webview',
  'build:host',
  'test:host',
  'test:webview'
]);

/**
 * Parse CLI arguments for `verify-deterministic.mjs`.
 */
export function parseDeterministicArgs(argv) {
  let printPlan = false;
  let calendar = false;
  let referenceTime = null;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--print-plan') {
      printPlan = true;
      continue;
    }
    if (arg === '--calendar') {
      calendar = true;
      continue;
    }
    if (arg === '--reference-time') {
      const value = argv[index + 1];
      if (value === undefined || value.length === 0 || value.startsWith('--')) {
        return { ok: false, error: USAGE };
      }
      referenceTime = value;
      index += 1;
      continue;
    }
    return { ok: false, error: USAGE };
  }
  if (calendar && (printPlan || referenceTime !== null)) {
    return { ok: false, error: `verify-deterministic: --calendar cannot be combined with --print-plan or --reference-time\n${USAGE}` };
  }
  return { ok: true, printPlan, calendar, referenceTime };
}

/**
 * Build the deterministic child environment and validate the resolved clock before spawning steps.
 */
export function buildDeterministicPlan({
  referenceTime = null,
  cwd = REPO_ROOT,
  baseEnv = process.env,
  readCommitTimestamp
} = {}) {
  const childEnv = { ...baseEnv };
  delete childEnv[DETERMINISTIC_CLOCK_ENV];
  delete childEnv[REFERENCE_TIME_ENV];

  if (referenceTime !== null && referenceTime !== undefined) {
    childEnv[REFERENCE_TIME_ENV] = referenceTime;
  } else {
    childEnv[DETERMINISTIC_CLOCK_ENV] = 'commit';
  }

  const clock = resolveReviewClock({
    env: childEnv,
    cwd,
    ...(readCommitTimestamp !== undefined ? { readCommitTimestamp } : {})
  });

  return {
    steps: [...DETERMINISTIC_STEPS],
    excludedSuites: ['test:perf'],
    clock,
    env: childEnv
  };
}

/**
 * Execute every deterministic step in order under the commit-pinned/explicit clock.
 */
export function runDeterministicVerification({
  referenceTime = null,
  cwd = REPO_ROOT,
  baseEnv = process.env,
  spawn = spawnSync,
  readCommitTimestamp,
  log = (line) => process.stdout.write(`${line}\n`)
} = {}) {
  const plan = buildDeterministicPlan({ referenceTime, cwd, baseEnv, readCommitTimestamp });
  log(
    `verify-deterministic: clock=${plan.clock.mode} (${plan.clock.source}) excluded=${plan.excludedSuites.join(',')}`
  );
  const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const executed = [];
  for (const step of plan.steps) {
    log(`verify-deterministic: running npm run ${step}`);
    const res = spawn(npmCmd, ['run', step], {
      cwd,
      env: plan.env,
      stdio: 'inherit'
    });
    const rc = res.status ?? 1;
    executed.push({ step, exitCode: rc });
    if (rc !== 0) {
      return { ok: false, exitCode: rc, failedStep: step, plan, executed };
    }
  }
  return { ok: true, exitCode: 0, failedStep: null, plan, executed };
}

/**
 * Execute live wall-clock calendar expiry checks (`npm run test:calendar`).
 * Refuses deterministic clock overrides so live calendar checks never silently run pinned.
 */
export function runCalendarVerification({
  cwd = REPO_ROOT,
  baseEnv = process.env,
  spawn = spawnSync,
  log = (line) => process.stdout.write(`${line}\n`)
} = {}) {
  assertLiveReviewClock(baseEnv, 'test:calendar');
  const childEnv = { ...baseEnv };
  delete childEnv[DETERMINISTIC_CLOCK_ENV];
  delete childEnv[REFERENCE_TIME_ENV];
  const vitestEntry = resolve(cwd, 'node_modules', 'vitest', 'vitest.mjs');
  log(`test:calendar: running live wall-clock calendar checks (${CALENDAR_TEST_FILES.join(', ')})`);
  const res = spawn(process.execPath, [vitestEntry, 'run', ...CALENDAR_TEST_FILES], {
    cwd,
    env: childEnv,
    stdio: 'inherit'
  });
  const exitCode = res.status ?? 1;
  return { ok: exitCode === 0, exitCode, files: [...CALENDAR_TEST_FILES] };
}

function main(argv) {
  const parsed = parseDeterministicArgs(argv);
  if (!parsed.ok) {
    process.stderr.write(`${parsed.error}\n`);
    return 2;
  }
  if (parsed.calendar) {
    try {
      const result = runCalendarVerification();
      return result.exitCode;
    } catch (error) {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      return 2;
    }
  }
  if (parsed.printPlan) {
    try {
      const plan = buildDeterministicPlan({ referenceTime: parsed.referenceTime });
      process.stdout.write(
        `${JSON.stringify(
          {
            steps: plan.steps,
            excludedSuites: plan.excludedSuites,
            clock: plan.clock
          },
          null,
          2
        )}\n`
      );
      return 0;
    } catch (error) {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      return 2;
    }
  }
  try {
    const result = runDeterministicVerification({ referenceTime: parsed.referenceTime });
    return result.exitCode;
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }
}

if (invokedAsScript(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
