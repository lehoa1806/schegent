import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';

/**
 * FR-R9-05 (FR-003, FR-004, SC-002) — earlier, non-billable backend qualification warning reusing
 * `decideQualification` across age (including approaching-expiry), installed CLI versions,
 * source/build fingerprint, and commit reachability (explicitly covering a recent observation whose
 * recorded commit cannot resolve in Git).
 */
const REPO_ROOT = resolve(__dirname, '..', '..', '..');

async function loadQualification() {
  return import('../../../scripts/backend-qualification.mjs');
}

async function loadStatus() {
  return import('../../../scripts/qualification-status.mjs');
}

let qual: Awaited<ReturnType<typeof loadQualification>>;
let statusCli: Awaited<ReturnType<typeof loadStatus>>;

beforeAll(async () => {
  qual = await loadQualification();
  statusCli = await loadStatus();
});

const NOW = '2026-12-11T12:00:00.000Z';
const FRESH = '2026-12-09T12:00:00.000Z'; // 2 days old (12 days remaining)
const APPROACHING = '2026-11-29T12:00:00.000Z'; // 12 days old (2 days remaining <= 3d warning window)
const STALE = '2026-11-20T12:00:00.000Z'; // 21 days old (> 14d ceiling)
const FP = 'a'.repeat(64);
const HEAD = '1111111111111111111111111111111111111111';

const installed = {
  claude: '2.1.332 (Claude Code)',
  codex: 'codex-cli 0.171.0-alpha.13.2',
  agy: '1.5.18'
};

function makeRecord(overrides: Record<string, unknown> = {}) {
  return {
    version: 2,
    mode: 'live',
    qualifiedAt: FRESH,
    commit: HEAD,
    platform: 'darwin arm64 node 24.22.2',
    sourceFingerprint: FP,
    versions: { ...installed },
    states: { claude: 'ok', codex: 'ok', agy: 'ok' },
    transports: { claude: 'acp-stdio-bridge', codex: 'acp-stdio-bridge', agy: 'acp-native' },
    profiles: {
      claude: 'claude-acp-bridge',
      codex: 'codex-acp-bridge',
      agy: 'agy-acp-native'
    },
    ...overrides
  };
}

describe('FR-R9-05 (FR-003, FR-004) — evaluateQualificationAdvisory reuses decideQualification', () => {
  it('returns status=ok and billable=false for a fresh matching qualification record', () => {
    const advisory = qual.evaluateQualificationAdvisory({
      record: makeRecord(),
      head: HEAD,
      installedVersions: installed,
      changedPaths: [],
      expectedFingerprint: FP,
      now: NOW
    });
    expect(advisory.status).toBe('ok');
    expect(advisory.reason).toBe('qualified');
    expect(advisory.billable).toBe(false);
    expect(advisory.verdict.ok).toBe(true);
    expect(advisory.remainingMs).toBe(12 * 24 * 60 * 60 * 1000);
    expect(statusCli.formatCompactQualificationWarning(advisory)).toBeNull();
  });

  it('returns status=warn (approaching-expiry) within the 3-day warning window before the 14-day ceiling', () => {
    const boundaryBefore = new Date(
      Date.parse(NOW) - (qual.QUALIFICATION_MAX_AGE_MS - qual.QUALIFICATION_WARNING_WINDOW_MS) + 1
    ).toISOString();
    const boundaryAt = new Date(
      Date.parse(NOW) - (qual.QUALIFICATION_MAX_AGE_MS - qual.QUALIFICATION_WARNING_WINDOW_MS)
    ).toISOString();

    expect(
      qual.evaluateQualificationAdvisory({
        record: makeRecord({ qualifiedAt: boundaryBefore }),
        head: HEAD,
        installedVersions: installed,
        changedPaths: [],
        expectedFingerprint: FP,
        now: NOW
      }).status
    ).toBe('ok');

    const atEdge = qual.evaluateQualificationAdvisory({
      record: makeRecord({ qualifiedAt: boundaryAt }),
      head: HEAD,
      installedVersions: installed,
      changedPaths: [],
      expectedFingerprint: FP,
      now: NOW
    });
    expect(atEdge.status).toBe('warn');
    expect(atEdge.reason).toBe('approaching-expiry');
    expect(atEdge.verdict.ok).toBe(true);

    const approaching = qual.evaluateQualificationAdvisory({
      record: makeRecord({ qualifiedAt: APPROACHING }),
      head: HEAD,
      installedVersions: installed,
      changedPaths: [],
      expectedFingerprint: FP,
      now: NOW
    });
    expect(approaching.status).toBe('warn');
    expect(approaching.reason).toBe('approaching-expiry');
    expect(approaching.message).toContain('npm run canary');
    expect(statusCli.qualificationStatusExitCode(approaching)).toBe(0);
    expect(statusCli.qualificationStatusExitCode(approaching, { strict: true })).toBe(1);
    expect(statusCli.qualificationStatusExitCode(approaching, { warnOnly: true })).toBe(0);
  });

  it('surfaces attention for a RECENT observation whose recorded commit cannot resolve in Git', () => {
    // Key FR-R9-05 requirement: a recent record (2 days old) whose commit was rebased/pruned
    // produces `changedPaths: null` from `changedQualificationPaths`, which must surface
    // `unanswerable-path-check` rather than passing on timestamp freshness.
    const unresolvableSha = 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef';
    expect(qual.changedQualificationPaths(unresolvableSha, 'HEAD')).toBeNull();

    const advisory = statusCli.inspectQualificationStatus({
      now: NOW,
      head: HEAD,
      readRecord: () => makeRecord({ qualifiedAt: FRESH, commit: unresolvableSha }),
      probeInstalledVersions: () => installed,
      changedQualificationPaths: (commit, head) => qual.changedQualificationPaths(commit, head),
      computeQualificationSourceFingerprint: () => FP
    });

    expect(advisory.status).toBe('attention');
    expect(advisory.reason).toBe('unanswerable-path-check');
    expect(advisory.verdict.ok).toBe(false);
    expect(advisory.billable).toBe(false);
    expect(advisory.message).toContain(unresolvableSha);
    expect(statusCli.qualificationStatusExitCode(advisory)).toBe(1);
    expect(statusCli.qualificationStatusExitCode(advisory, { warnOnly: true })).toBe(0);
  });

  it('surfaces attention for stale age, installed CLI version drift, source fingerprint drift, and runner path changes', () => {
    const stale = qual.evaluateQualificationAdvisory({
      record: makeRecord({ qualifiedAt: STALE }),
      head: HEAD,
      installedVersions: installed,
      changedPaths: [],
      expectedFingerprint: FP,
      now: NOW
    });
    expect(stale.status).toBe('attention');
    expect(stale.reason).toBe('stale-qualification');

    const driftedCli = qual.evaluateQualificationAdvisory({
      record: makeRecord(),
      head: HEAD,
      installedVersions: { ...installed, codex: 'codex-cli 0.172.0' },
      changedPaths: [],
      expectedFingerprint: FP,
      now: NOW
    });
    expect(driftedCli.status).toBe('attention');
    expect(driftedCli.reason).toBe('version-drift');

    const driftedFp = qual.evaluateQualificationAdvisory({
      record: makeRecord(),
      head: HEAD,
      installedVersions: installed,
      changedPaths: [],
      expectedFingerprint: 'b'.repeat(64),
      now: NOW
    });
    expect(driftedFp.status).toBe('attention');
    expect(driftedFp.reason).toBe('fingerprint-mismatch');

    const changedSource = qual.evaluateQualificationAdvisory({
      record: makeRecord(),
      head: HEAD,
      installedVersions: installed,
      changedPaths: ['src/services/acp-runtime/acp-client.ts'],
      expectedFingerprint: FP,
      now: NOW
    });
    expect(changedSource.status).toBe('attention');
    expect(changedSource.reason).toBe('runner-changed-since-qualification');
  });

  it('parses CLI flags strictly, formats non-billable output, and wires package.json without touching gate', () => {
    expect(statusCli.parseQualificationStatusArgs(['--warn-only']).ok).toBe(true);
    expect(statusCli.parseQualificationStatusArgs(['--strict']).ok).toBe(true);
    expect(statusCli.parseQualificationStatusArgs(['--warn-only', '--strict']).ok).toBe(false);
    expect(statusCli.parseQualificationStatusArgs(['--now', 'not-a-date']).ok).toBe(false);
    expect(statusCli.parseQualificationStatusArgs(['--now', '2026-02-30T00:00:00Z']).ok).toBe(false);
    expect(statusCli.parseQualificationStatusArgs(['--now', '2026-12-11T12:00:00+02:00']).ok).toBe(false);
    expect(statusCli.parseQualificationStatusArgs(['--now', NOW]).ok).toBe(true);
    expect(statusCli.parseQualificationStatusArgs(['--head', '--output=/tmp/x']).ok).toBe(false);
    expect(statusCli.parseQualificationStatusArgs(['--unknown']).ok).toBe(false);

    // Invalid `now` fails closed even on a stale record rather than passing with NaN age.
    const invalidNow = qual.evaluateQualificationAdvisory({
      record: makeRecord({ qualifiedAt: STALE }),
      head: HEAD,
      installedVersions: installed,
      changedPaths: [],
      expectedFingerprint: FP,
      now: ''
    });
    expect(invalidNow.status).toBe('attention');
    expect(invalidNow.reason).toBe('invalid-now');
    expect(invalidNow.verdict.ok).toBe(false);

    // Absent/malformed records short-circuit CLI probing and fingerprinting, and explicit `head: null` is preserved.
    let probed = 0;
    let fingerprinted = 0;
    let headReads = 0;
    const missing = statusCli.inspectQualificationStatus({
      now: NOW,
      head: null,
      readRecord: () => null,
      readHeadCommit: () => {
        headReads += 1;
        return HEAD;
      },
      probeInstalledVersions: () => {
        probed += 1;
        return installed;
      },
      changedQualificationPaths: () => [],
      computeQualificationSourceFingerprint: () => {
        fingerprinted += 1;
        return FP;
      }
    });
    expect(missing.status).toBe('attention');
    expect(missing.reason).toBe('no-qualification');
    expect(probed).toBe(0);
    expect(fingerprinted).toBe(0);
    expect(headReads).toBe(0);

    const lines = statusCli.formatQualificationStatus(
      qual.evaluateQualificationAdvisory({
        record: makeRecord({ qualifiedAt: STALE }),
        head: HEAD,
        installedVersions: installed,
        changedPaths: [],
        expectedFingerprint: FP,
        now: NOW
      })
    );
    expect(lines[0]).toBe('qualification-status: attention (stale-qualification)');
    expect(lines[2]).toContain('non-billable check (0 live turns spent');

    const manifest = JSON.parse(readFileSync(resolve(REPO_ROOT, 'package.json'), 'utf8')) as {
      scripts: Record<string, string>;
    };
    expect(manifest.scripts['qualification:status']).toBe('node scripts/qualification-status.mjs');
    expect(manifest.scripts.gate).not.toContain('qualification:status');
    expect(manifest.scripts.ci).not.toContain('qualification:status');
  });

  it('runs CLI in --warn-only mode cleanly with exit 0 and zero live turns', () => {
    const res = spawnSync(
      process.execPath,
      [resolve(REPO_ROOT, 'scripts', 'qualification-status.mjs'), '--warn-only'],
      { cwd: REPO_ROOT, encoding: 'utf8', timeout: 30_000 }
    );
    expect(res.status).toBe(0);
    expect(res.stdout).toContain('qualification-status: ');
    expect(res.stdout).toContain('non-billable check (0 live turns spent');
  });

  it('FR-R9-05 — formats compact qualification warning on non-ok verdicts and surfaces non-blocking advisories in gate:distance and record-gate-run', () => {
    const okAdvisory = qual.evaluateQualificationAdvisory({
      record: makeRecord(),
      head: HEAD,
      installedVersions: installed,
      changedPaths: [],
      expectedFingerprint: FP,
      now: NOW
    });
    expect(statusCli.formatCompactQualificationWarning(okAdvisory)).toBeNull();

    const staleAdvisory = qual.evaluateQualificationAdvisory({
      record: makeRecord({ qualifiedAt: STALE }),
      head: HEAD,
      installedVersions: installed,
      changedPaths: [],
      expectedFingerprint: FP,
      now: NOW
    });
    const compact = statusCli.formatCompactQualificationWarning(
      staleAdvisory,
      'record-gate-run: qualification advisory'
    );
    expect(compact).not.toBeNull();
    expect(compact).toContain('record-gate-run: qualification advisory');
    expect(compact).toContain('stale-qualification');

    // `gate:distance` CLI always exits 0 and remains non-blocking while surfacing qualification status.
    const dist = spawnSync(
      process.execPath,
      [resolve(REPO_ROOT, 'scripts', 'gate-distance.mjs')],
      { cwd: REPO_ROOT, encoding: 'utf8', timeout: 30_000 }
    );
    expect(dist.status).toBe(0);
    expect(dist.stdout).toContain('gate attestation:');

    // `record-gate-run.mjs` calls `formatCompactQualificationWarning` non-blockingly on passing recordings.
    const recordSrc = readFileSync(resolve(REPO_ROOT, 'scripts', 'record-gate-run.mjs'), 'utf8');
    expect(recordSrc).toContain('formatCompactQualificationWarning');
    expect(recordSrc).toContain('record-gate-run: qualification advisory');
  });

  it('L054 — warns on approaching expiry using the earlier of the 14-day live bound and 30-day behaviorEvals bound', () => {
    const baseSummary = qual.summarizeBehaviorEvalManifest(qual.BEHAVIOR_EVAL_MANIFEST_PATH);
    if (!baseSummary) throw new Error('expected committed behavior-eval manifest summary');
    // Live qualification is brand new (1 day old, 13 days left), while embedded behaviorEvals
    // are 28 days old (2 days left <= 3-day warning window).
    const evalRecordedAt = new Date(Date.parse(NOW) - 28 * 86_400_000).toISOString();
    const advisory = qual.evaluateQualificationAdvisory({
      record: makeRecord({
        qualifiedAt: new Date(Date.parse(NOW) - 1 * 86_400_000).toISOString(),
        behaviorEvals: {
          ...baseSummary,
          recordedAt: evalRecordedAt,
          latestRecordedAt: evalRecordedAt
        }
      }),
      head: HEAD,
      installedVersions: installed,
      changedPaths: [],
      expectedFingerprint: FP,
      now: NOW
    });
    expect(advisory.status).toBe('warn');
    expect(advisory.reason).toBe('approaching-expiry');
    expect(advisory.remainingMs).toBe(2 * 86_400_000);
    expect(advisory.message).toContain('behavior-eval');
    expect(advisory.message).toContain('npm run canary');
  });
});
