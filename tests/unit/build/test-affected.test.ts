import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';

/**
 * `npm run test:affected` — the edit loop's partial host run.
 *
 * The planner is pure over the list of changed paths, so every rule is exercised here without git
 * and without starting Vitest. The rules exist because about 600 of the host test files read what
 * they check as text (a file read, a glob or a TypeScript program) rather than importing it, and
 * Vitest's import graph cannot see those reads: the lint, parity and contract suites therefore run
 * every time, and a change Vitest cannot trace at all (the manifest, a compiler or Vitest config, a
 * fixture read by path, a deleted module) runs the whole suite.
 *
 * Loaded dynamically for the same TS1479 reason `gate-attestation.test.ts` records.
 */
async function loadAffected() {
  return import('../../../scripts/test-affected.mjs');
}

let affected: Awaited<ReturnType<typeof loadAffected>>;

beforeAll(async () => {
  affected = await loadAffected();
});

const SCRIPT = resolve(__dirname, '../../../scripts/test-affected.mjs');
const MANIFEST = resolve(__dirname, '../../../package.json');
const STEP_LIST = resolve(__dirname, '../../../scripts/verification-steps.json');
const AFFECTED_NAMES = /test:affected|test-affected/;

const modified = (path: string) => ({ status: 'M', path });
const deleted = (path: string) => ({ status: 'D', path });

describe('planAffectedRun', () => {
  it('runs nothing when nothing changed', () => {
    expect(affected.planAffectedRun([])).toStrictEqual({ kind: 'none' });
  });

  it('runs the tests related to a changed source file, and the gate suites', () => {
    expect(affected.planAffectedRun([modified('src/audit/audit-log-writer.ts')])).toStrictEqual({
      kind: 'affected',
      related: ['src/audit/audit-log-writer.ts'],
      webviewChanged: false
    });
  });

  it('passes a changed test helper to the import graph, which follows it to its importers', () => {
    const plan = affected.planAffectedRun([modified('tests/unit/execution-lanes/lane-harness.ts')]);
    expect(plan.kind).toBe('affected');
  });

  it.each([
    'package.json',
    'package-lock.json',
    '.nvmrc',
    '.npmrc',
    'tsconfig.json',
    'tsconfig.tests.json',
    'vitest.config.ts',
    'vitest.perf.config.ts'
  ])('runs the whole suite when %s changes, which every test depends on', (path) => {
    expect(affected.planAffectedRun([modified('src/audit/audit-log-writer.ts'), modified(path)])).toStrictEqual({
      kind: 'full',
      trigger: path,
      reason: expect.stringContaining('every test') as unknown as string
    });
  });

  it('runs the whole suite when a fixture that tests read by path changes', () => {
    const plan = affected.planAffectedRun([modified('tests/fixtures/grace-termination-stub.mjs')]);
    expect(plan).toMatchObject({ kind: 'full', trigger: 'tests/fixtures/grace-termination-stub.mjs' });
  });

  it('runs the whole suite when a module is deleted, since a deleted file has no importers left to follow', () => {
    const plan = affected.planAffectedRun([deleted('src/audit/audit-log-writer.ts')]);
    expect(plan).toMatchObject({ kind: 'full', trigger: 'src/audit/audit-log-writer.ts' });
  });

  it('still runs the gate suites when only a document was deleted', () => {
    expect(affected.planAffectedRun([deleted('docs/development/verification-tiers.md')])).toStrictEqual({
      kind: 'affected',
      related: [],
      webviewChanged: false
    });
  });

  it('flags a webview change, whose own suite this command does not run', () => {
    const plan = affected.planAffectedRun([modified('webview-ui/package.json')]);
    expect(plan).toStrictEqual({ kind: 'affected', related: [], webviewChanged: true });
  });

  it('gives the import graph only host code, so a changed document reaches the gate suites alone', () => {
    const plan = affected.planAffectedRun([
      modified('docs/development/verification-tiers.md'),
      modified('scripts/test-affected.mjs'),
      modified('specs/250-trustworthy-audit-continuity/spec.md')
    ]);
    expect(plan).toStrictEqual({ kind: 'affected', related: ['scripts/test-affected.mjs'], webviewChanged: false });
  });

  it('lists each related path once, in a stable order', () => {
    const plan = affected.planAffectedRun([
      modified('src/lib/io-barrier.ts'),
      modified('src/audit/audit-log-writer.ts'),
      { status: '?', path: 'src/lib/io-barrier.ts' }
    ]);
    expect(plan).toMatchObject({ related: ['src/audit/audit-log-writer.ts', 'src/lib/io-barrier.ts'] });
  });
});

describe('reading git', () => {
  it('parses `git diff --name-status -z --no-renames`', () => {
    expect(affected.parseNameStatus('M\0src/lib/io-barrier.ts\0D\0docs/development/verification-tiers.md\0')).toStrictEqual([
      modified('src/lib/io-barrier.ts'),
      deleted('docs/development/verification-tiers.md')
    ]);
  });

  it('parses `git ls-files --others -z` as untracked changes', () => {
    expect(affected.parseUntracked('tests/unit/build/test-affected.test.ts\0')).toStrictEqual([
      { status: '?', path: 'tests/unit/build/test-affected.test.ts' }
    ]);
  });

  it('reads empty output as no changes', () => {
    expect(affected.parseNameStatus('')).toStrictEqual([]);
    expect(affected.parseUntracked('')).toStrictEqual([]);
  });
});

describe('the selection count', () => {
  it('counts the test files a Vitest JSON report ran', () => {
    const report = JSON.stringify({ testResults: [{ name: 'a' }, { name: 'b' }] });
    expect(affected.selectedFileCount(report)).toBe(2);
  });

  it('reads a report that ran nothing as an empty selection, which the command fails', () => {
    expect(affected.selectedFileCount(JSON.stringify({ testResults: [] }))).toBe(0);
    expect(affected.selectedFileCount(JSON.stringify({}))).toBe(0);
  });
});

describe('the base ref', () => {
  it.each(['', '-p', '--output=/tmp/x'])('refuses %j, which git would read as an option', (ref) => {
    expect(affected.isAcceptableBaseRef(ref)).toBe(false);
  });

  it.each(['HEAD', 'origin/develop', 'HEAD~3'])('accepts %j', (ref) => {
    expect(affected.isAcceptableBaseRef(ref)).toBe(true);
  });
});

describe('the command', () => {
  it('prints its plan and runs no test under --plan', () => {
    const run = spawnSync(process.execPath, [SCRIPT, '--plan'], { encoding: 'utf8' });
    expect(run.status).toBe(0);
    expect(run.stdout).toContain('not a tier');
    expect(run.stdout).toMatch(/plan: (none|full|affected)/);
  });

  it('refuses a base ref that starts with a dash, before running git', () => {
    const run = spawnSync(process.execPath, [SCRIPT, '--plan', '--base', '--output=x'], { encoding: 'utf8' });
    expect(run.status).toBe(2);
    expect(run.stderr).toContain('base ref');
  });
});

describe('outside every tier', () => {
  it('is no step of the declared step list, so no tier and no gate runs it', () => {
    expect(readFileSync(STEP_LIST, 'utf8')).not.toMatch(AFFECTED_NAMES);
  });

  it('is invoked by no other package script', () => {
    const manifest = JSON.parse(readFileSync(MANIFEST, 'utf8')) as { scripts: Record<string, string> };
    const scripts = Object.entries(manifest.scripts);
    const callers = scripts
      .filter(([name, command]) => name !== 'test:affected' && AFFECTED_NAMES.test(command))
      .map(([name]) => name);
    expect(callers).toStrictEqual([]);
    expect(new Map(scripts).get('test:affected')).toBe('node scripts/test-affected.mjs');
  });
});
