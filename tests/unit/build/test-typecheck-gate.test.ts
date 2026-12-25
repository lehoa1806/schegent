import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';

const ROOT = resolve(__dirname, '../../..');

function readJson(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(resolve(ROOT, path), 'utf8')) as Record<string, unknown>;
}

/** Expand an npm script chain transitively into its ordered sequence of invoked script names. */
function expandScriptOrder(
  entry: string,
  scripts: Readonly<Record<string, string | undefined>>,
  seen: ReadonlySet<string> = new Set()
): string[] {
  if (seen.has(entry)) return [];
  const nextSeen = new Set([...seen, entry]);
  const body = scripts[entry] ?? '';
  const out: string[] = [];
  for (const match of body.matchAll(/npm run ([\w:-]+)/g)) {
    const target = match.at(1);
    if (target === undefined) continue;
    out.push(target);
    out.push(...expandScriptOrder(target, scripts, nextSeen));
  }
  return out;
}

describe('complete test-source typecheck gate', () => {
  it('includes the entire tests tree without per-test exclusions', () => {
    for (const configPath of ['tsconfig.json', 'tsconfig.tests.json']) {
      const config = readJson(configPath);
      expect(config.include).toContain('tests/**/*');
      expect(config.exclude).toEqual(
        expect.not.arrayContaining([expect.stringMatching(/^tests\//)])
      );
    }
  });

  it('M141 — tsconfig.json and tsconfig.tests.json compile the exact same program and options', () => {
    const parse = (relPath: string) => {
      const abs = resolve(ROOT, relPath);
      const read = ts.readConfigFile(abs, ts.sys.readFile);
      expect(read.error, `${relPath} read error`).toBeUndefined();
      const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, ROOT);
      expect(parsed.errors, `${relPath} parse errors`).toEqual([]);
      const normalizedOptions: Record<string, unknown> = { ...parsed.options, noEmit: true };
      delete normalizedOptions.configFilePath;
      return {
        fileNames: [...parsed.fileNames].sort(),
        options: normalizedOptions
      };
    };

    const rootCfg = parse('tsconfig.json');
    const testsCfg = parse('tsconfig.tests.json');
    expect(testsCfg.fileNames.length, 'vacuity control: program must be non-empty').toBeGreaterThan(500);
    expect(testsCfg.fileNames).toEqual(rootCfg.fileNames);
    expect(testsCfg.options).toEqual(rootCfg.options);
  });

  it('runs before lint in both local CI scripts, without running twice in ci:fast (M088)', () => {
    const pkg = readJson('package.json') as { scripts: Record<string, string> };
    for (const scriptName of ['ci', 'ci:fast']) {
      const expanded = expandScriptOrder(scriptName, pkg.scripts);
      const typecheckIdx = expanded.indexOf('typecheck:tests');
      const lintIdx = expanded.indexOf('lint');
      expect(typecheckIdx, `${scriptName} must reach typecheck:tests`).toBeGreaterThanOrEqual(0);
      expect(lintIdx, `${scriptName} must run lint after typecheck:tests`).toBeGreaterThan(typecheckIdx);
      expect(
        expanded.filter((s) => s === 'typecheck:tests'),
        `${scriptName} must run typecheck:tests exactly once`
      ).toHaveLength(1);
      expect(
        expanded.filter((s) => s === 'lint'),
        `${scriptName} must run lint exactly once`
      ).toHaveLength(1);
    }
  });

  // FR-R3-099 — this assertion named three workflow files until the Actions
  // retirement deleted all eight. What it was protecting is that the complete
  // test-source typecheck is actually RUN, not merely configured, so its subject
  // moves to the command a release is attested against. Narrower coverage, stated:
  // one machine, one platform, once. See docs/release/withdrawn-ci-controls.md.
  it('the attested chain runs the complete test typecheck', () => {
    const pkg = readJson('package.json') as { scripts: Record<string, string> };
    expect(pkg.scripts['gate'], 'the attested chain must exist').toBeTruthy();
    expect(pkg.scripts['gate']).toContain('npm run ci');
    expect(pkg.scripts['ci']).toContain('npm run typecheck:tests');
  });
});
