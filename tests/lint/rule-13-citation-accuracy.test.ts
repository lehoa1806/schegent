/**
 * FR-R9-06 (FR-005–FR-007, Contract 3) — Prevents inaccurate `docs/hard-rules.md`
 * rule 13 citations outside the runtime transitive import closure of
 * `src/headless/` and `src/telemetry/`.
 */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { auditRule13Citations, computeRuntimeClosure } from './rule-13-runtime-closure';

const REPO_ROOT = resolve(__dirname, '..', '..');
const SRC_ROOT = resolve(REPO_ROOT, 'src');

describe('FR-R9-06 — Rule 13 citations match the headless/telemetry runtime import closure', () => {
  it('has zero Rule 13 citations in src/ files outside the headless/telemetry runtime closure and zero runtime vscode violations inside it', () => {
    const audit = auditRule13Citations(SRC_ROOT);
    expect(audit.roots).toEqual(['src/headless', 'src/telemetry']);
    expect(audit.runtimeClosure.size).toBeGreaterThan(100);
    expect(
      audit.runtimeVscodeViolations,
      `Runtime 'vscode' imports inside Rule 13 closure:\n${audit.runtimeVscodeViolations.join('\n')}`
    ).toEqual([]);
    expect(
      audit.outOfScopeCitations,
      `Files outside the headless/telemetry runtime closure must not cite Rule 13:\n${audit.outOfScopeCitations.join('\n')}`
    ).toEqual([]);
  });

  it('NON-VACUITY: flags an out-of-closure Rule 13 citation while permitting in-closure citations and accurate non-Rule-13 comments', () => {
    const dir = mkdtempSync(join(tmpdir(), 'rule13-citations-'));
    try {
      mkdirSync(join(dir, 'headless'), { recursive: true });
      mkdirSync(join(dir, 'services'), { recursive: true });
      writeFileSync(
        join(dir, 'headless', 'api.ts'),
        `// Zero vscode imports (docs/hard-rules.md rule 13).\nimport { inClosure } from '../services/in-closure';\nexport const run = () => inClosure();\n`,
        'utf8'
      );
      writeFileSync(
        join(dir, 'services', 'in-closure.ts'),
        `// Zero vscode imports (docs/hard-rules.md rule 13).\nexport const inClosure = () => 1;\n`,
        'utf8'
      );
      writeFileSync(
        join(dir, 'services', 'out-of-closure.ts'),
        `// Zero vscode imports (docs/hard-rules.md rule 13).\nexport const outOfClosure = () => 2;\n`,
        'utf8'
      );
      writeFileSync(
        join(dir, 'services', 'clean-outside.ts'),
        `// Zero vscode imports (host-agnostic service module).\nexport const cleanOutside = () => 3;\n`,
        'utf8'
      );

      const audit = auditRule13Citations(dir);
      expect(audit.runtimeVscodeViolations).toEqual([]);
      expect(audit.outOfScopeCitations).toEqual(['src/services/out-of-closure.ts:1']);

      // Relative path invocation must produce identical closure membership.
      const relDir = relative(process.cwd(), dir);
      const relAudit = auditRule13Citations(relDir);
      expect(relAudit.outOfScopeCitations).toEqual(['src/services/out-of-closure.ts:1']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('detects createRequire/require.resolve vscode calls, .mts transitive imports, and out-of-src boundary escapes', () => {
    const dir = mkdtempSync(join(tmpdir(), 'rule13-edge-'));
    const outside = mkdtempSync(join(tmpdir(), 'rule13-outside-'));
    try {
      mkdirSync(join(dir, 'headless'), { recursive: true });
      mkdirSync(join(dir, 'shared'), { recursive: true });
      writeFileSync(join(outside, 'escape.ts'), `export const escaped = 1;\n`, 'utf8');
      symlinkSync(join(outside, 'escape.ts'), join(dir, 'shared', 'linked.ts'));
      writeFileSync(
        join(dir, 'headless', 'entry.ts'),
        `import { a } from '../shared/mod.mjs';\nimport { b } from '../shared/linked';\nexport const x = [a, b];\n`,
        'utf8'
      );
      writeFileSync(
        join(dir, 'shared', 'mod.mts'),
        `import { createRequire } from 'node:module';\nconst v = createRequire(import.meta.url)('vscode');\nconst p = require.resolve('vscode');\nexport const a = [v, p];\n`,
        'utf8'
      );

      const closure = computeRuntimeClosure(dir, ['headless']);
      expect(closure.runtimeVscodeViolations).toEqual([
        'src/headless/entry.ts:2 runtime import "../shared/linked" escapes src/ boundary or uses symlink',
        "src/shared/mod.mts:2 require() of 'vscode'",
        "src/shared/mod.mts:3 require() of 'vscode'"
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });
});
