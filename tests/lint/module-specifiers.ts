// Shared TypeScript AST relative-module specifier reader used by import-boundary and cycle gates
// (`import-graph-acyclic.test.ts`, `webview-host-import-direction.test.ts`, `dependency-direction.test.ts`).
// Handles single-line and multi-line `import`, `export ... from`, `import = require(...)`,
// `require(...)`, and dynamic `import(...)` across `.ts`, `.tsx`, `.cts`, `.mts`, and `.svelte` files.
import ts from 'typescript';

export interface ExtractedSpecifiers {
  readonly value: readonly string[];
  readonly typeOnly: readonly string[];
  readonly dynamicLazy: readonly string[];
}

export interface ExtractedSpecifierDetail {
  readonly specifier: string;
  readonly line: number;
  readonly kind: 'value' | 'typeOnly' | 'dynamicLazy';
}

const SVELTE_SCRIPT_BLOCK = /<script\b[^>]*>([\s\S]*?)<\/script>/gi;

interface ScriptSlice {
  readonly content: string;
  readonly startLine: number;
}

function lineNumberAt(text: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset; i += 1) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

function scriptSlicesForFile(filePath: string, body: string): readonly ScriptSlice[] {
  if (!filePath.endsWith('.svelte')) return [{ content: body, startLine: 1 }];
  const slices: ScriptSlice[] = [];
  for (const match of body.matchAll(SVELTE_SCRIPT_BLOCK)) {
    const content = match.at(1);
    if (content === undefined) continue;
    const openEnd = body.indexOf('>', match.index);
    const contentStart = openEnd >= 0 ? openEnd + 1 : match.index;
    slices.push({ content, startLine: lineNumberAt(body, contentStart) });
  }
  return slices;
}

/**
 * Parse one file's relative specifiers via the TypeScript AST (`ts.createSourceFile`),
 * returning each relative specifier with its 1-based line number and classification.
 */
export function extractModuleSpecifierDetails(
  body: string,
  filePath: string
): readonly ExtractedSpecifierDetail[] {
  const details: ExtractedSpecifierDetail[] = [];
  const scriptKind =
    filePath.endsWith('.tsx')
      ? ts.ScriptKind.TSX
      : filePath.endsWith('.svelte')
        ? ts.ScriptKind.TS
        : undefined;

  for (const slice of scriptSlicesForFile(filePath, body)) {
    const sf = ts.createSourceFile(filePath, slice.content, ts.ScriptTarget.Latest, false, scriptKind);
    const lineOf = (node: ts.Node): number =>
      slice.startLine + sf.getLineAndCharacterOfPosition(node.getStart(sf)).line;

    const visit = (node: ts.Node): void => {
      if (ts.isImportEqualsDeclaration(node)) {
        const ref = node.moduleReference;
        if (ts.isExternalModuleReference(ref) && ts.isStringLiteralLike(ref.expression)) {
          const spec = ref.expression.text;
          if (spec.startsWith('.')) {
            details.push({
              specifier: spec,
              line: lineOf(node),
              kind: node.isTypeOnly ? 'typeOnly' : 'value'
            });
          }
        }
        return;
      }

      if (ts.isImportDeclaration(node) && ts.isStringLiteralLike(node.moduleSpecifier)) {
        const spec = node.moduleSpecifier.text;
        if (spec.startsWith('.')) {
          const clause = node.importClause;
          if (clause === undefined) {
            details.push({ specifier: spec, line: lineOf(node), kind: 'value' });
          } else if (clause.isTypeOnly) {
            details.push({ specifier: spec, line: lineOf(node), kind: 'typeOnly' });
          } else {
            const isAllTypeNamed =
              clause.name === undefined &&
              clause.namedBindings !== undefined &&
              ts.isNamedImports(clause.namedBindings) &&
              clause.namedBindings.elements.length > 0 &&
              clause.namedBindings.elements.every((el) => el.isTypeOnly);
            details.push({
              specifier: spec,
              line: lineOf(node),
              kind: isAllTypeNamed ? 'typeOnly' : 'value'
            });
          }
        }
        return;
      }

      if (
        ts.isExportDeclaration(node) &&
        node.moduleSpecifier !== undefined &&
        ts.isStringLiteralLike(node.moduleSpecifier)
      ) {
        const spec = node.moduleSpecifier.text;
        if (spec.startsWith('.')) {
          if (node.isTypeOnly) {
            details.push({ specifier: spec, line: lineOf(node), kind: 'typeOnly' });
          } else {
            const isAllTypeNamed =
              node.exportClause !== undefined &&
              ts.isNamedExports(node.exportClause) &&
              node.exportClause.elements.length > 0 &&
              node.exportClause.elements.every((el) => el.isTypeOnly);
            details.push({
              specifier: spec,
              line: lineOf(node),
              kind: isAllTypeNamed ? 'typeOnly' : 'value'
            });
          }
        }
        return;
      }

      if (
        ts.isImportTypeNode(node) &&
        ts.isLiteralTypeNode(node.argument) &&
        ts.isStringLiteralLike(node.argument.literal)
      ) {
        const spec = node.argument.literal.text;
        if (spec.startsWith('.')) {
          details.push({ specifier: spec, line: lineOf(node), kind: 'typeOnly' });
        }
      }

      if (ts.isCallExpression(node)) {
        const firstArg = node.arguments.at(0);
        if (firstArg !== undefined && ts.isStringLiteralLike(firstArg) && firstArg.text.startsWith('.')) {
          if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
            details.push({ specifier: firstArg.text, line: lineOf(node), kind: 'dynamicLazy' });
          } else if (ts.isIdentifier(node.expression) && node.expression.text === 'require') {
            details.push({ specifier: firstArg.text, line: lineOf(node), kind: 'value' });
          }
        }
      }

      ts.forEachChild(node, visit);
    };

    ts.forEachChild(sf, visit);
  }

  return details;
}

/**
 * Parse one file's relative specifiers via the TypeScript AST (`ts.createSourceFile`),
 * distinguishing static value edges, type-only edges, and dynamic lazy `import()` edges.
 */
export function extractModuleSpecifiers(body: string, filePath: string): ExtractedSpecifiers {
  const value: string[] = [];
  const typeOnly: string[] = [];
  const dynamicLazy: string[] = [];
  for (const detail of extractModuleSpecifierDetails(body, filePath)) {
    if (detail.kind === 'value') value.push(detail.specifier);
    else if (detail.kind === 'typeOnly') typeOnly.push(detail.specifier);
    else dynamicLazy.push(detail.specifier);
  }
  return { value, typeOnly, dynamicLazy };
}
