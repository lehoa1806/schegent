#!/usr/bin/env node
// `npm run test:affected` — the host tests a change can reach, for the edit loop.
//
// NOT A TIER, AND NOT EVIDENCE. `docs/developer/contracts-and-verification.md` says a tier changes when a
// gate runs and never whether; this command is outside every tier, and `verify:edit`, `gate` and
// the pre-push hook still run the whole suite. It exists so the minutes between two edits are spent
// on the tests the edit can reach.
//
// WHAT IT RUNS. Vitest's `related` mode, which follows the import graph from the changed files to
// the tests that import them, and then `test:gates` (the lint, parity and contract suites), always.
// The gate suites run every time because about 600 of the host test files read what they check as
// text -- a file read, a glob, a TypeScript program -- and no import graph sees those reads: the
// source line budget and the forbidden-word checks read `src/` that way.
//
// IT FAILS ON AN EMPTY SELECTION. A changed source, script or test file that reaches no test file
// fails the run instead of reporting green over nothing: `vitest related` itself exits 0 when it
// selects nothing, so the count is read from its JSON report. Only code paths go to the graph; a
// changed document, spec or webview file reaches the gate suites only.
//
// WHEN IT RUNS EVERYTHING. A change the graph cannot trace runs `test:host` instead: the manifest,
// the lockfile, the Node pin, a compiler or Vitest config, a non-TypeScript file under `tests/`
// (fixtures read by path), or a deleted module (nothing imports a deleted file any more).
//
// The planner is pure over the changed paths (`tests/unit/build/test-affected.test.ts`). The CLI at
// the bottom binds it to git and to npm, and importing this module runs nothing.
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { REPO_ROOT } from './gate-attestation.mjs';
import { invokedAsScript } from './invoked-as-script.mjs';

/** Files every test depends on without importing them. */
const WHOLE_SUITE_FILES = new Set(['package.json', 'package-lock.json', '.nvmrc', '.npmrc']);
const WHOLE_SUITE_PATTERNS = [/^tsconfig[^/]*\.json$/, /^vitest[^/]*\.config\.[cm]?[jt]s$/];
const WHOLE_SUITE_REASON = 'every test depends on it without importing it';
const FIXTURE_REASON = 'tests read it by path, which the import graph does not follow';
const DELETED_REASON = 'a deleted module has no importers left to follow';

/** Trees whose deleted files may have been imported by a test. */
const MODULE_TREES = ['src/', 'tests/', 'scripts/', 'webview-ui/'];
/** The paths the host import graph can start from: host code and the tests that run it. */
const HOST_CODE_PATH = /^(src|scripts|tests)\/.+\.[cm]?[jt]s$/;
const DEFAULT_BASE = 'HEAD';
const USAGE_EXIT = 2;
const EMPTY_SELECTION_EXIT = 1;

/**
 * @param {readonly { status: string; path: string }[]} changes
 * @returns {{ trigger: string; reason: string } | null}
 */
function wholeSuiteTrigger(changes) {
  for (const { status, path } of changes) {
    if (WHOLE_SUITE_FILES.has(path) || WHOLE_SUITE_PATTERNS.some((pattern) => pattern.test(path))) {
      return { trigger: path, reason: WHOLE_SUITE_REASON };
    }
    if (status === 'D' && MODULE_TREES.some((tree) => path.startsWith(tree))) {
      return { trigger: path, reason: DELETED_REASON };
    }
    if (path.startsWith('tests/') && !path.endsWith('.ts')) {
      return { trigger: path, reason: FIXTURE_REASON };
    }
  }
  return null;
}

/**
 * Decides what to run for a set of changed paths, relative to the repository root.
 *
 * @param {readonly { status: string; path: string }[]} changes
 */
export function planAffectedRun(changes) {
  if (changes.length === 0) return { kind: 'none' };
  const whole = wholeSuiteTrigger(changes);
  if (whole !== null) return { kind: 'full', trigger: whole.trigger, reason: whole.reason };
  const related = [
    ...new Set(changes.filter((change) => change.status !== 'D' && HOST_CODE_PATH.test(change.path)).map((change) => change.path))
  ].sort();
  return {
    kind: 'affected',
    related,
    webviewChanged: changes.some((change) => change.path.startsWith('webview-ui/'))
  };
}

/** Parses `git diff --name-status -z --no-renames`: a status, then a path, each NUL-terminated. */
export function parseNameStatus(text) {
  const fields = text.split('\0').filter((field) => field !== '');
  const changes = [];
  for (let at = 0; at + 1 < fields.length; at += 2) {
    changes.push({ status: fields.at(at) ?? '', path: fields.at(at + 1) ?? '' });
  }
  return changes;
}

/** Parses `git ls-files --others --exclude-standard -z` as untracked changes. */
export function parseUntracked(text) {
  return text
    .split('\0')
    .filter((path) => path !== '')
    .map((path) => ({ status: '?', path }));
}

/** The number of test files a Vitest JSON report ran; zero when it names none. */
export function selectedFileCount(reportText) {
  const report = JSON.parse(reportText);
  return Array.isArray(report?.testResults) ? report.testResults.length : 0;
}

/** A base ref git cannot mistake for an option. Whether it names a commit is git's to answer. */
export function isAcceptableBaseRef(ref) {
  return ref.length > 0 && !ref.startsWith('-');
}

const BANNER =
  'test:affected: a partial host run for the edit loop. It is not a tier and not evidence; ' +
  'verify:edit, the gate and the pre-push hook run the whole suite.';

function git(args) {
  return execFileSync('git', args, { cwd: REPO_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

/** The changes against `base`, tracked and untracked. */
function readChanges(base) {
  git(['rev-parse', '--verify', '--quiet', '--end-of-options', `${base}^{commit}`]);
  return [
    ...parseNameStatus(git(['diff', '--name-status', '-z', '--no-renames', '--end-of-options', base])),
    ...parseUntracked(git(['ls-files', '--others', '--exclude-standard', '-z']))
  ];
}

/** Runs one command in the repository root with inherited output; returns its exit status. */
function run(command, args) {
  console.log(`\n> ${[command, ...args].join(' ')}`);
  const outcome = spawnSync(command, args, { cwd: REPO_ROOT, stdio: 'inherit' });
  return outcome.status ?? 1;
}

function describePlan(plan, base) {
  if (plan.kind === 'none') return [`plan: none -- no change against ${base}`];
  if (plan.kind === 'full') return [`plan: full -- ${plan.trigger} changed; ${plan.reason}`];
  const lines = [`plan: affected -- ${plan.related.length} changed code path(s) against ${base}, then test:gates`];
  if (plan.webviewChanged) lines.push('webview-ui/ changed: run `npm run test:webview` as well');
  return lines;
}

function parseArgs(argv) {
  const options = { base: DEFAULT_BASE, planOnly: false };
  for (let at = 0; at < argv.length; at += 1) {
    const arg = argv.at(at);
    if (arg === '--plan') options.planOnly = true;
    else if (arg === '--base') {
      options.base = argv.at(at + 1) ?? '';
      at += 1;
    } else return { error: `unknown argument: ${arg}` };
  }
  if (!isAcceptableBaseRef(options.base)) return { error: 'the base ref must be a ref or commit, not an option' };
  return options;
}

function main(argv) {
  const options = parseArgs(argv);
  if ('error' in options) {
    console.error(`test:affected: ${options.error}\nusage: npm run test:affected -- [--base <ref>] [--plan]`);
    return USAGE_EXIT;
  }
  let changes;
  try {
    changes = readChanges(options.base);
  } catch {
    console.error(`test:affected: git could not compare against ${options.base}`);
    return USAGE_EXIT;
  }
  const plan = planAffectedRun(changes);
  console.log(BANNER);
  for (const line of describePlan(plan, options.base)) console.log(line);
  if (options.planOnly || plan.kind === 'none') return 0;
  if (plan.kind === 'full') return run('npm', ['run', 'test:host']);
  const relatedStatus = plan.related.length === 0 ? 0 : runRelated(plan.related);
  const gatesStatus = run('npm', ['run', 'test:gates']);
  return relatedStatus !== 0 ? relatedStatus : gatesStatus;
}

/** Runs the tests the changed code paths reach; an empty selection is a failure, not a pass. */
function runRelated(paths) {
  const reportDir = mkdtempSync(join(tmpdir(), 'test-affected-'));
  const report = join(reportDir, 'related.json');
  try {
    const status = run(process.execPath, [
      'node_modules/vitest/vitest.mjs',
      'related',
      '--run',
      '--reporter=default',
      '--reporter=json',
      `--outputFile.json=${report}`,
      ...paths
    ]);
    if (status !== 0) return status;
    const selected = selectedFileCount(readFileSync(report, 'utf8'));
    if (selected > 0) return 0;
    console.error(`test:affected: the changed code reaches no test file; run \`npm run test:host\` instead`);
    return EMPTY_SELECTION_EXIT;
  } catch {
    console.error('test:affected: could not read the related run\'s report, so its selection is unknown');
    return EMPTY_SELECTION_EXIT;
  } finally {
    rmSync(reportDir, { recursive: true, force: true });
  }
}

if (invokedAsScript(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
