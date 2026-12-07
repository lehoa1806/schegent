/**
 * FR-R9-03 (`D8`) — `src/state/` MUST contain zero runtime value imports of `'vscode'`.
 *
 * Type-only imports (`import type * as vscode from 'vscode'`, e.g. `multi-root-warning.ts`)
 * erase at compile time and remain permitted; VS Code runtime adapters belong under
 * `src/host-services/` or `src/activation/` so every module in `src/state/` is directly
 * testable headless under Node/Vitest without mocking the VS Code host.
 */

import { readdirSync, readFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(__dirname, '..', '..');
const STATE_DIR = resolve(REPO_ROOT, 'src', 'state');

function collectTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = resolve(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectTsFiles(full));
    else if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) {
      out.push(full);
    }
  }
  return out.sort();
}

function findRuntimeVscodeImports(filePath: string): string[] {
  const sourceText = readFileSync(filePath, 'utf8');
  const sf = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, true);
  const rel = relative(REPO_ROOT, filePath).replaceAll('\\', '/');
  return findRuntimeVscodeImportsInSourceFile(sf, rel);
}

function findRuntimeVscodeImportsInSourceFile(sf: ts.SourceFile, rel: string): string[] {
  const hits: string[] = [];

  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      if (node.moduleSpecifier.text === 'vscode') {
        const clause = node.importClause;
        if (clause === undefined || !clause.isTypeOnly) {
          const allSpecifiersTypeOnly =
            clause !== undefined &&
            clause.name === undefined &&
            clause.namedBindings !== undefined &&
            ts.isNamedImports(clause.namedBindings) &&
            clause.namedBindings.elements.length > 0 &&
            clause.namedBindings.elements.every((el) => el.isTypeOnly);
          if (!allSpecifiersTypeOnly) {
            const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
            hits.push(`${rel}:${line} static runtime import of 'vscode'`);
          }
        }
      }
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier !== undefined && ts.isStringLiteralLike(node.moduleSpecifier)) {
      if (node.moduleSpecifier.text === 'vscode' && !node.isTypeOnly) {
        const allSpecifiersTypeOnly =
          node.exportClause !== undefined &&
          ts.isNamedExports(node.exportClause) &&
          node.exportClause.elements.length > 0 &&
          node.exportClause.elements.every((el) => el.isTypeOnly);
        if (!allSpecifiersTypeOnly) {
          const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
          hits.push(`${rel}:${line} static runtime re-export of 'vscode'`);
        }
      }
    } else if (ts.isImportEqualsDeclaration(node)) {
      if (
        !node.isTypeOnly &&
        ts.isExternalModuleReference(node.moduleReference) &&
        ts.isStringLiteralLike(node.moduleReference.expression) &&
        node.moduleReference.expression.text === 'vscode'
      ) {
        const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
        hits.push(`${rel}:${line} import-equals runtime import of 'vscode'`);
      }
    } else if (ts.isCallExpression(node)) {
      const firstArg = node.arguments.at(0);
      const isRequireCallee =
        (ts.isIdentifier(node.expression) && node.expression.text === 'require') ||
        (ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'require');
      const isRequire =
        isRequireCallee &&
        firstArg !== undefined &&
        ts.isStringLiteralLike(firstArg) &&
        firstArg.text === 'vscode';
      const isDynamicImport =
        node.expression.kind === ts.SyntaxKind.ImportKeyword &&
        firstArg !== undefined &&
        ts.isStringLiteralLike(firstArg) &&
        firstArg.text === 'vscode';
      if (isRequire || isDynamicImport) {
        const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
        hits.push(`${rel}:${line} dynamic/require runtime import of 'vscode'`);
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sf);
  return hits;
}

describe("FR-R9-03 (D8) — zero runtime 'vscode' imports in src/state/", () => {
  it('scans non-empty src/state/ and finds zero runtime vscode value imports', () => {
    const files = collectTsFiles(STATE_DIR);
    expect(files.length).toBeGreaterThan(20);
    const violations = files.flatMap(findRuntimeVscodeImports);
    expect(violations).toEqual([]);
  });

  it('flags static imports, runtime re-exports, template-literal require/import, and property require (negative controls)', () => {
    const check = (code: string): string[] => {
      const sf = ts.createSourceFile('src/state/__synthetic__.ts', code, ts.ScriptTarget.Latest, true);
      return findRuntimeVscodeImportsInSourceFile(sf, 'src/state/__synthetic__.ts');
    };
    expect(check("import type * as vscode from 'vscode';")).toEqual([]);
    expect(check("export type { Uri } from 'vscode';")).toEqual([]);
    expect(check("export { workspace } from 'vscode';")).toHaveLength(1);
    expect(check("export * from 'vscode';")).toHaveLength(1);
    expect(check("export * as v from 'vscode';")).toHaveLength(1);
    expect(check("export {} from 'vscode';")).toHaveLength(1);
    expect(check('const v = require(`vscode`);')).toHaveLength(1);
    expect(check('const v = await import(`vscode`);')).toHaveLength(1);
    expect(check("const v = createRequire(import.meta.url).require('vscode');")).toHaveLength(1);
  });
});
