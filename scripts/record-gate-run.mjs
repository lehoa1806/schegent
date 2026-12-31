#!/usr/bin/env node
// FR-R3-095, corrected by FR-R3-135 — the CLI entry for the gate recorder.
//
// The mechanism lives in `gate-recorder.mjs`; this file is the shell that binds it to the real
// world and to the process exit code. That split is the correction FR-R3-135 made: the argv this
// spawns used to sit inside a top-level script that ran the real gate on import, so nothing
// could assert it, and it was `['run', 'ci']` under a `npm run gate` label for the ~32 hours
// between FR-R3-100 and this item.
import { spawnSync } from 'node:child_process';
import { closeSync, fsyncSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { envelopePresent } from './check-doc-links.mjs';
import { ATTESTATION_PATH, REPO_ROOT, readTreeState } from './gate-attestation.mjs';
import { observeGateEnvironment } from './gate-observation.mjs';
import { recordGateRun } from './gate-recorder.mjs';
import {
  formatCompactQualificationWarning,
  inspectQualificationStatus
} from './qualification-status.mjs';
import {
  DETERMINISTIC_CLOCK_ENV,
  REFERENCE_TIME_ENV,
  assertLiveReviewClock
} from './review-cadence.mjs';

/**
 * FR-R3-111 (FR-110) — an explicit durability barrier on the attestation.
 *
 * WHY HERE AND NOT EVERYWHERE. Measured 2026-08-26: an `fsync` costs **3.9 ms** against 0.014 ms
 * for a plain append — 289x. On the audit log's per-event appends that is a hot-path cost and the
 * decision went the other way (see docs/architecture/durability-decision.md). This file is written
 * **once per gate run**, immediately after a multi-minute gate, and a release is bound to it. 3.9 ms
 * against four minutes is free, and the failure it prevents is specific: a machine that loses power
 * between the gate finishing and the kernel flushing would leave a release bound to an attestation
 * that is absent or truncated — and a truncated JSON record is refused as `unreadable`, which reads
 * as "the gate never ran" for a gate that did.
 *
 * `writeFileSync` + `fsyncSync` rather than a single call, because Node offers no atomic
 * write-and-sync. The window between them is one syscall wide and closes on the same failure this
 * is about.
 *
 * It stays in the CLI rather than moving into the recorder because it is the real-filesystem half:
 * the recorder's tests inject a capture in its place, and a test that had to defeat an `fsync` to
 * observe an argv would be testing the barrier by accident.
 *
 * @param {object} attestation
 */
function writeAttestation(attestation) {
  const tmpPath = `${ATTESTATION_PATH}.tmp-${process.pid}`;
  try {
    unlinkSync(tmpPath);
  } catch {
    // Ignore absent stale temp file from an earlier process reusing this pid.
  }
  let handle = -1;
  try {
    handle = openSync(tmpPath, 'wx', 0o600);
    writeFileSync(handle, `${JSON.stringify(attestation, null, 2)}\n`, 'utf8');
    fsyncSync(handle);
    closeSync(handle);
    handle = -1;
    renameSync(tmpPath, ATTESTATION_PATH);
  } catch (err) {
    if (handle >= 0) {
      try {
        closeSync(handle);
      } catch {
        // Best-effort close before removing temp file.
      }
    }
    try {
      unlinkSync(tmpPath);
    } catch {
      // Best-effort cleanup of failed temp attestation.
    }
    throw err;
  }
}

try {
  assertLiveReviewClock(process.env, 'record-gate-run');
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(2);
}

const liveEnv = { ...process.env };
delete liveEnv[DETERMINISTIC_CLOCK_ENV];
delete liveEnv[REFERENCE_TIME_ENV];

const outcome = recordGateRun({
  spawn: (command, args, options) => {
    if (
      process.platform === 'win32' &&
      command === 'npm.cmd' &&
      typeof liveEnv.npm_execpath === 'string' &&
      liveEnv.npm_execpath.length > 0
    ) {
      return spawnSync(process.execPath, [liveEnv.npm_execpath, ...args], {
        ...options,
        env: liveEnv,
        shell: false
      });
    }
    return spawnSync(command, args, { ...options, env: liveEnv });
  },
  platform: process.platform,
  readTreeState,
  // FR-R4-F09 (GR3): the real filesystem and the real envelope predicate, bound here for the same
  // reason `writeAttestation` is: the recorder's tests inject captures in their place.
  observe: () =>
    observeGateEnvironment({
      root: REPO_ROOT,
      readFile: (path) => readFileSync(path),
      envelopePresent: () => envelopePresent(),
      nodeVersion: process.version
    }),
  writeAttestation,
  log: (message) => console.log(message),
  error: (message) => console.error(message),
  now: () => new Date().toISOString()
});

// The PASS line names the path, so an operator can see where the record landed. It is emitted
// here rather than in the recorder because `ATTESTATION_PATH` is the CLI's concern — the
// recorder is handed a write function and never learns where it writes.
if (outcome.reason === 'passed') {
  console.log(`record-gate-run: recorded a PASS at ${outcome.attestation.head} -> ${ATTESTATION_PATH}`);
  // FR-R9-05 (FR-004): surface an earlier, non-billable qualification advisory on passing gate
  // recordings without changing the recorder's exit code or running any live provider turn.
  try {
    const warning = formatCompactQualificationWarning(
      inspectQualificationStatus({ head: outcome.attestation.head }),
      'record-gate-run: qualification advisory'
    );
    if (warning !== null) console.log(warning);
  } catch {
    // Advisory lookup must never turn a passing gate recording into a failure.
  }
}

process.exit(outcome.exitCode);
