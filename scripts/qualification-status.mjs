#!/usr/bin/env node
// FR-R9-05 (FR-003, FR-004) — earlier, non-billable backend qualification warning CLI.
//
// Reuses `decideQualification` (via `evaluateQualificationAdvisory`) from
// `backend-qualification.mjs` to inspect `.backend-qualification.json`, installed CLI versions
// (`--version` only, never a live LLM turn), qualification source/build fingerprint, and Git commit
// diffability (including recent observations whose recorded commit cannot resolve).
import { resolve } from 'node:path';
import {
  QUALIFICATION_PATH,
  changedQualificationPaths,
  computeQualificationSourceFingerprint,
  evaluateQualificationAdvisory,
  probeInstalledVersions,
  readHeadCommit,
  readQualification
} from './backend-qualification.mjs';
import { invokedAsScript } from './invoked-as-script.mjs';
import { parseStrictUtcInstant } from './review-cadence.mjs';

const USAGE =
  'usage: node scripts/qualification-status.mjs [--warn-only] [--strict] [--record <path>] [--now <ISO-8601 UTC>] [--head <sha>]';
const COMMIT_SHA = /^[0-9a-f]{7,64}$/;

/**
 * Parse CLI flags for `qualification-status.mjs`.
 */
export function parseQualificationStatusArgs(argv) {
  let warnOnly = false;
  let strict = false;
  let recordPath = QUALIFICATION_PATH;
  let now = null;
  let head = null;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--warn-only') {
      warnOnly = true;
      continue;
    }
    if (arg === '--strict') {
      strict = true;
      continue;
    }
    if (arg === '--record' || arg === '--now' || arg === '--head') {
      const value = argv[index + 1];
      if (value === undefined || value.length === 0 || value.startsWith('--')) {
        return { ok: false, error: USAGE };
      }
      if (arg === '--record') {
        recordPath = resolve(value);
      } else if (arg === '--now') {
        if (parseStrictUtcInstant(value) === null) {
          return { ok: false, error: `qualification-status: invalid --now timestamp (${value})\n${USAGE}` };
        }
        now = value;
      } else {
        if (!COMMIT_SHA.test(value)) {
          return { ok: false, error: `qualification-status: invalid --head commit sha (${value})\n${USAGE}` };
        }
        head = value;
      }
      index += 1;
      continue;
    }
    return { ok: false, error: USAGE };
  }

  if (warnOnly && strict) {
    return { ok: false, error: `qualification-status: --warn-only and --strict cannot be combined\n${USAGE}` };
  }

  return { ok: true, warnOnly, strict, recordPath, now, head };
}

/**
 * Collect local non-billable inputs and evaluate qualification status.
 */
export function inspectQualificationStatus(deps = {}) {
  const readRecord = deps.readRecord ?? (() => readQualification(deps.recordPath ?? QUALIFICATION_PATH));
  const getHead = deps.readHeadCommit ?? readHeadCommit;
  const probeVersions = deps.probeInstalledVersions ?? probeInstalledVersions;
  const getChangedPaths = deps.changedQualificationPaths ?? changedQualificationPaths;
  const getFingerprint = deps.computeQualificationSourceFingerprint ?? computeQualificationSourceFingerprint;
  const now = deps.now ?? new Date().toISOString();

  const record = readRecord();
  const head = deps.head !== undefined ? deps.head : getHead();
  const hasReadableRecord = record !== null && record !== undefined && typeof record === 'object' && record.malformed !== true;
  const installedVersions = hasReadableRecord ? probeVersions() : {};
  const changedPaths = hasReadableRecord ? getChangedPaths(record.commit, head ?? 'HEAD') : [];
  const expectedFingerprint = hasReadableRecord ? getFingerprint() : null;

  return evaluateQualificationAdvisory({
    record,
    head,
    installedVersions,
    changedPaths,
    expectedFingerprint,
    now
  });
}

/**
 * Format multi-line stdout report for `qualification-status`.
 */
export function formatQualificationStatus(advisory) {
  return [
    `qualification-status: ${advisory.status} (${advisory.reason})`,
    `  ${advisory.message}`,
    '  non-billable check (0 live turns spent; authoritative release enforcement remains npm run release:preflight)'
  ];
}

/**
 * Compute process exit code for the given advisory and CLI mode.
 */
export function qualificationStatusExitCode(advisory, { warnOnly = false, strict = false } = {}) {
  if (warnOnly) return 0;
  if (advisory.status === 'attention') return 1;
  if (strict && advisory.status === 'warn') return 1;
  return 0;
}

/**
 * Format a compact single-line non-blocking advisory for `gate:record` / `gate:distance`, or
 * `null` when qualification is clean (`status === 'ok'`).
 */
export function formatCompactQualificationWarning(advisory, prefix = 'qualification-advisory') {
  if (advisory.status === 'ok') return null;
  return `${prefix}: ${advisory.status} (${advisory.reason}) — ${advisory.message}`;
}

function main(argv) {
  const parsed = parseQualificationStatusArgs(argv);
  if (!parsed.ok) {
    process.stderr.write(`${parsed.error}\n`);
    return 2;
  }
  const advisory = inspectQualificationStatus({
    recordPath: parsed.recordPath,
    now: parsed.now ?? new Date().toISOString(),
    head: parsed.head ?? undefined
  });
  for (const line of formatQualificationStatus(advisory)) {
    process.stdout.write(`${line}\n`);
  }
  return qualificationStatusExitCode(advisory, {
    warnOnly: parsed.warnOnly,
    strict: parsed.strict
  });
}

if (invokedAsScript(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
