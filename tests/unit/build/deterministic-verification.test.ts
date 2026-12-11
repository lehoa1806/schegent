import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';

/**
 * FR-R9-05 (FR-005, FR-006, SC-003) — separates wall-clock `test:perf` and calendar-expiring
 * checks (`held-major-staleness.test.ts`, `dated-review-records.test.ts`) from deterministic
 * regression runs via commit-pinned calendar evaluation (`SCHEGENT_DETERMINISTIC_CLOCK=commit`)
 * and `npm run verify:deterministic`, while keeping `test:perf`, `test:calendar`, and `review:due`
 * intact and runnable.
 */
const REPO_ROOT = resolve(__dirname, '..', '..', '..');

async function loadCadence() {
  return import('../../../scripts/review-cadence.mjs');
}

async function loadDeterministic() {
  return import('../../../scripts/verify-deterministic.mjs');
}

let cadence: Awaited<ReturnType<typeof loadCadence>>;
let deterministic: Awaited<ReturnType<typeof loadDeterministic>>;
const sandboxes: string[] = [];

beforeAll(async () => {
  cadence = await loadCadence();
  deterministic = await loadDeterministic();
});

afterEach(() => {
  while (sandboxes.length > 0) {
    rmSync(sandboxes.pop() as string, { recursive: true, force: true });
  }
});

function createHistoricalCommitRepo(commitIso: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'schegent-det-clock-')));
  sandboxes.push(dir);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: join(dir, 'empty-global-config'),
    GIT_AUTHOR_NAME: 'Test Author',
    GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'Test Committer',
    GIT_COMMITTER_EMAIL: 'test@example.invalid',
    GIT_AUTHOR_DATE: commitIso,
    GIT_COMMITTER_DATE: commitIso
  };
  writeFileSync(join(dir, 'empty-global-config'), '', 'utf8');
  execFileSync('git', ['-C', dir, 'init', '-q'], { env, stdio: 'ignore' });
  writeFileSync(join(dir, 'README.md'), 'historical commit fixture\n', 'utf8');
  execFileSync('git', ['-C', dir, 'add', 'README.md'], { env, stdio: 'ignore' });
  execFileSync('git', ['-C', dir, 'commit', '-q', '-m', 'historical snapshot'], {
    env,
    stdio: 'ignore'
  });
  return dir;
}

describe('FR-R9-05 (FR-005) — shared commit-pinned deterministic review clock', () => {
  it('defaults to live wall-clock time when no deterministic env var is set', () => {
    const fakeNow = Date.parse('2027-06-15T00:00:00Z');
    const resolved = cadence.resolveReviewClock({ env: {}, nowMs: () => fakeNow });
    expect(resolved).toEqual({
      mode: 'live',
      nowMs: fakeNow,
      source: 'wall-clock'
    });
  });

  it('produces the exact same deterministic verdict for an old Git commit across distant future wall clocks, while failing honestly in live mode', () => {
    const oldCommitIso = '2026-09-01T12:00:00Z';
    const repoDir = createHistoricalCommitRepo(oldCommitIso);
    const heldLastReviewed = '2026-08-25'; // 7 days old at commit; overdue >90d after 2026-11-23
    const reviewDate = '2026-11-27'; // future at commit; due on/after 2026-11-27

    const evaluateAtClock = (env: Record<string, string | undefined>, simulatedWallMs: number) => {
      const clock = cadence.resolveReviewClock({
        env,
        cwd: repoDir,
        nowMs: () => simulatedWallMs
      });
      return {
        mode: clock.mode,
        nowMs: clock.nowMs,
        holdOverdue: cadence.isOverdue(heldLastReviewed, clock.nowMs, cadence.INTERVAL_DAYS),
        reviewDue: cadence.reviewIsDue(reviewDate, new Date(clock.nowMs))
      };
    };

    const wall2026Dec = Date.parse('2026-12-11T00:00:00Z');
    const wall2028Jun = Date.parse('2028-06-01T00:00:00Z');

    const det2026 = evaluateAtClock({ [cadence.DETERMINISTIC_CLOCK_ENV]: 'commit' }, wall2026Dec);
    const det2028 = evaluateAtClock({ [cadence.DETERMINISTIC_CLOCK_ENV]: 'commit' }, wall2028Jun);

    expect(det2026).toEqual(det2028);
    expect(det2026.mode).toBe('commit');
    expect(det2026.nowMs).toBe(Date.parse(oldCommitIso));
    expect(det2026.holdOverdue).toBe(false);
    expect(det2026.reviewDue).toBe(false);

    // Control (non-vacuity): live wall clock on the exact same old fixture fails honestly.
    const live2028 = evaluateAtClock({}, wall2028Jun);
    expect(live2028.mode).toBe('live');
    expect(live2028.holdOverdue).toBe(true);
    expect(live2028.reviewDue).toBe(true);
  });

  it('supports explicit SCHEGENT_REFERENCE_TIME and fails closed on invalid, conflicting, or unresolvable inputs', () => {
    const explicit = cadence.resolveReviewClock({
      env: { [cadence.REFERENCE_TIME_ENV]: '2026-10-01T00:00:00Z' }
    });
    expect(explicit).toEqual({
      mode: 'explicit',
      nowMs: Date.parse('2026-10-01T00:00:00Z'),
      source: `env:${cadence.REFERENCE_TIME_ENV}`
    });

    // Conflicting env vars fail closed.
    expect(() =>
      cadence.resolveReviewClock({
        env: {
          [cadence.DETERMINISTIC_CLOCK_ENV]: 'commit',
          [cadence.REFERENCE_TIME_ENV]: '2026-10-01T00:00:00Z'
        }
      })
    ).toThrow(/not both/i);

    // Unsupported mode fails closed.
    expect(() =>
      cadence.resolveReviewClock({
        env: { [cadence.DETERMINISTIC_CLOCK_ENV]: 'yesterday' }
      })
    ).toThrow(/unsupported/i);

    // Impossible calendar dates and non-UTC formats fail closed.
    for (const bad of ['2026-02-30T00:00:00Z', '2026-10-01', 'not-a-date', '2026-10-01T00:00:00+02:00']) {
      expect(() =>
        cadence.resolveReviewClock({
          env: { [cadence.REFERENCE_TIME_ENV]: bad }
        })
      ).toThrow(/invalid/i);
    }

    // Unresolvable Git HEAD fails closed.
    const nonGit = realpathSync(mkdtempSync(join(tmpdir(), 'schegent-no-git-')));
    sandboxes.push(nonGit);
    expect(() =>
      cadence.resolveReviewClock({
        env: { [cadence.DETERMINISTIC_CLOCK_ENV]: 'commit' },
        cwd: nonGit
      })
    ).toThrow(/cannot resolve Git HEAD/i);
  });
});

describe('FR-R9-05 (FR-006) — verify:deterministic separates wall-clock test:perf while preserving perf & calendar evidence', () => {
  it('excludes test:perf and review:due from DETERMINISTIC_STEPS and wires package.json scripts', () => {
    expect(deterministic.DETERMINISTIC_STEPS).not.toContain('test:perf');
    expect(deterministic.DETERMINISTIC_STEPS).not.toContain('review:due');
    expect(deterministic.DETERMINISTIC_STEPS).toContain('test:host');
    expect(deterministic.DETERMINISTIC_STEPS).toContain('test:webview');

    const manifest = JSON.parse(readFileSync(resolve(REPO_ROOT, 'package.json'), 'utf8')) as {
      scripts: Record<string, string>;
    };
    expect(manifest.scripts['verify:deterministic']).toBe('node scripts/verify-deterministic.mjs');
    expect(manifest.scripts['test:calendar']).toBe('node scripts/verify-deterministic.mjs --calendar');
    expect(deterministic.CALENDAR_TEST_FILES).toEqual([
      'tests/lint/held-major-staleness.test.ts',
      'tests/lint/dated-review-records.test.ts',
      'tests/lint/at-matrix-honesty.test.ts',
      'tests/lint/svelte-surface-reachability.test.ts'
    ]);
    expect(manifest.scripts['test:perf']).toContain('vitest.perf.config.ts');
    expect(manifest.scripts['review:due']).toBe('node scripts/review-due-report.mjs');

    // Every calendar-expiring lint gate imports and consults `resolveReviewClock`.
    for (const relPath of deterministic.CALENDAR_TEST_FILES) {
      const source = readFileSync(resolve(REPO_ROOT, relPath), 'utf8');
      expect(source, `${relPath} must use resolveReviewClock()`).toContain('resolveReviewClock');
    }
  });

  it('refuses deterministic clock overrides in test:calendar and record-gate-run', () => {
    expect(() =>
      deterministic.runCalendarVerification({
        baseEnv: { [cadence.DETERMINISTIC_CLOCK_ENV]: 'commit' }
      })
    ).toThrow(/refuses deterministic clock override/i);
    expect(() =>
      deterministic.runCalendarVerification({
        baseEnv: { [cadence.REFERENCE_TIME_ENV]: '2020-01-01T00:00:00Z' }
      })
    ).toThrow(/refuses deterministic clock override/i);

    const recorderRes = spawnSync(
      process.execPath,
      [resolve(REPO_ROOT, 'scripts', 'record-gate-run.mjs')],
      {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        env: { ...process.env, [cadence.REFERENCE_TIME_ENV]: '2020-01-01T00:00:00Z' }
      }
    );
    expect(recorderRes.status).toBe(2);
    expect(recorderRes.stderr).toContain('refuses deterministic clock override');
  });

  it('builds a commit-pinned child environment and stops on first failing step', () => {
    const calls: Array<{ args: readonly string[]; env: NodeJS.ProcessEnv | undefined }> = [];
    const result = deterministic.runDeterministicVerification({
      cwd: REPO_ROOT,
      baseEnv: { PATH: process.env.PATH, [cadence.REFERENCE_TIME_ENV]: '2020-01-01T00:00:00Z' },
      readCommitTimestamp: () => '2026-09-01T12:00:00Z',
      log: () => {
        // Suppress console noise in unit test.
      },
      spawn: ((_cmd: string, args: readonly string[], opts: { env?: NodeJS.ProcessEnv }) => {
        calls.push({ args, env: opts.env });
        return { status: args[1] === 'docs:check' ? 1 : 0 };
      }) as unknown as typeof import('node:child_process').spawnSync
    });

    expect(result.ok).toBe(false);
    expect(result.failedStep).toBe('docs:check');
    expect(result.plan.excludedSuites).toEqual(['test:perf']);
    expect(result.plan.clock.mode).toBe('commit');
    expect(calls).toHaveLength(2);
    expect(calls[0]?.env?.[cadence.DETERMINISTIC_CLOCK_ENV]).toBe('commit');
    expect(calls[0]?.env?.[cadence.REFERENCE_TIME_ENV]).toBeUndefined();
  });

  it('parses CLI args strictly', () => {
    expect(deterministic.parseDeterministicArgs(['--print-plan']).ok).toBe(true);
    expect(deterministic.parseDeterministicArgs(['--calendar']).ok).toBe(true);
    expect(deterministic.parseDeterministicArgs(['--calendar', '--print-plan']).ok).toBe(false);
    expect(
      deterministic.parseDeterministicArgs(['--calendar', '--reference-time', '2026-10-01T00:00:00Z'])
        .ok
    ).toBe(false);
    expect(
      deterministic.parseDeterministicArgs(['--reference-time', '2026-10-01T00:00:00Z']).ok
    ).toBe(true);
    expect(deterministic.parseDeterministicArgs(['--reference-time']).ok).toBe(false);
    expect(deterministic.parseDeterministicArgs(['--unknown']).ok).toBe(false);
  });
});
