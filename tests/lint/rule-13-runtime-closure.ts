/**
 * FR-R9-06 (FR-005–FR-007) — Shared TypeScript AST analyzer for Rule 13
 * (`docs/hard-rules.md` rule 13: no `'vscode'` imports from `src/headless/`,
 * `src/telemetry/`, or their runtime transitive import closure).
 *
 * Lives outside `*.test.ts` so importing it from multiple lint gates never
 * re-registers another file's test suite.
 */
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import ts from 'typescript';

export const RULE_13_ROOT_DIRS = Object.freeze(['headless', 'telemetry'] as const);

export interface RuntimeImportAnalysis {
  readonly runtimeLocalImports: readonly string[];
  readonly runtimeVscodeSites: readonly string[];
  readonly boundaryViolations: readonly string[];
}

export interface Rule13CitationAuditResult {
  readonly roots: readonly string[];
  readonly runtimeClosure: ReadonlySet<string>;
  readonly runtimeVscodeViolations: readonly string[];
  readonly outOfScopeCitations: readonly string[];
}

const RULE_13_PATTERNS: readonly RegExp[] = [
  /\b(?:hard[- ]?)?rules?\b[^.\n]{0,30}\b13\b/i,
  /(?:docs\/)?hard-rules\.md[^.\n]{0,30}\b13\b/i,
  /AGENTS\.md[^.\n]{0,30}\b13\b/i
];

function isInside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function canonicalizeDir(dir: string): string {
  const resolved = resolve(dir);
  if (!existsSync(resolved)) return resolved;
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

export function collectTsSourceFiles(dir: string): string[] {
  const root = canonicalizeDir(dir);
  if (!existsSync(root)) return [];
  const out: string[] = [];
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) {
        out.push(full);
      }
    }
  };
  walk(root);
  return out.sort();
}

function resolveLocalModule(
  fromFile: string,
  specifier: string,
  canonicalSrcRoot: string
): { readonly resolved: string | null; readonly escapedBoundary: boolean } {
  if (!specifier.startsWith('.')) return { resolved: null, escapedBoundary: false };
  const stripped = specifier.replace(/\.(?:[cm]?js|[cm]?ts)$/, '');
  const base = resolve(dirname(fromFile), stripped);
  const candidates = [
    resolve(dirname(fromFile), specifier),
    `${base}.ts`,
    `${base}.mts`,
    `${base}.cts`,
    `${base}.js`,
    `${base}.mjs`,
    `${base}.cjs`,
    join(base, 'index.ts'),
    join(base, 'index.mts'),
    join(base, 'index.cts'),
    join(base, 'index.js')
  ];

  for (const candidate of candidates) {
    let st;
    try {
      st = lstatSync(candidate);
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) {
      return { resolved: null, escapedBoundary: true };
    }
    if (!st.isFile()) continue;
    const canonical = realpathSync(candidate);
    if (!isInside(canonicalSrcRoot, canonical)) {
      return { resolved: null, escapedBoundary: true };
    }
    return { resolved: canonical, escapedBoundary: false };
  }
  return { resolved: null, escapedBoundary: false };
}

function isRequireLikeCallee(expression: ts.Expression): boolean {
  if (ts.isIdentifier(expression) && expression.text === 'require') return true;
  if (
    ts.isPropertyAccessExpression(expression) &&
    (expression.name.text === 'require' ||
      (ts.isIdentifier(expression.expression) &&
        expression.expression.text === 'require' &&
        expression.name.text === 'resolve'))
  ) {
    return true;
  }
  // Detects `createRequire(import.meta.url)('vscode')` or `module.createRequire(...)('vscode')`.
  if (ts.isCallExpression(expression)) {
    const inner = expression.expression;
    if (ts.isIdentifier(inner) && inner.text === 'createRequire') return true;
    if (ts.isPropertyAccessExpression(inner) && inner.name.text === 'createRequire') return true;
  }
  return false;
}

/**
 * Extract runtime-only local imports and runtime `'vscode'` import/require sites
 * from a TypeScript file using the TypeScript AST. Type-only imports and exports
 * erase at compile time and are deliberately excluded.
 */
export function analyzeRuntimeImportsInText(
  filePath: string,
  sourceText: string,
  displayRelPath: string,
  canonicalSrcRoot: string = canonicalizeDir(dirname(filePath))
): RuntimeImportAnalysis {
  const sf = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, true);
  const localSpecifiers: Array<{ readonly spec: string; readonly line: number }> = [];
  const vscodeSites: string[] = [];

  const recordSpecifier = (specifier: string, node: ts.Node, kind: string): void => {
    const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
    if (specifier === 'vscode') {
      vscodeSites.push(`${displayRelPath}:${line} ${kind} of 'vscode'`);
      return;
    }
    localSpecifiers.push({ spec: specifier, line });
  };

  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const clause = node.importClause;
      const isTypeOnly =
        clause !== undefined &&
        (clause.isTypeOnly ||
          (clause.name === undefined &&
            clause.namedBindings !== undefined &&
            ts.isNamedImports(clause.namedBindings) &&
            clause.namedBindings.elements.length > 0 &&
            clause.namedBindings.elements.every((el) => el.isTypeOnly)));
      if (!isTypeOnly) {
        recordSpecifier(node.moduleSpecifier.text, node, 'runtime import');
      }
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier !== undefined &&
      ts.isStringLiteralLike(node.moduleSpecifier)
    ) {
      const isTypeOnly =
        node.isTypeOnly ||
        (node.exportClause !== undefined &&
          ts.isNamedExports(node.exportClause) &&
          node.exportClause.elements.length > 0 &&
          node.exportClause.elements.every((el) => el.isTypeOnly));
      if (!isTypeOnly) {
        recordSpecifier(node.moduleSpecifier.text, node, 'runtime re-export');
      }
    } else if (ts.isImportEqualsDeclaration(node)) {
      if (
        !node.isTypeOnly &&
        ts.isExternalModuleReference(node.moduleReference) &&
        ts.isStringLiteralLike(node.moduleReference.expression)
      ) {
        recordSpecifier(node.moduleReference.expression.text, node, 'import-equals runtime import');
      }
    } else if (ts.isCallExpression(node)) {
      const firstArg = node.arguments.at(0);
      const isReq = isRequireLikeCallee(node.expression);
      const isDyn = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      if (firstArg !== undefined && ts.isStringLiteralLike(firstArg) && (isReq || isDyn)) {
        recordSpecifier(firstArg.text, node, isReq ? 'require()' : 'dynamic import()');
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sf);

  const runtimeLocalImports: string[] = [];
  const boundaryViolations: string[] = [];
  for (const { spec, line } of localSpecifiers) {
    const { resolved, escapedBoundary } = resolveLocalModule(filePath, spec, canonicalSrcRoot);
    if (escapedBoundary) {
      boundaryViolations.push(
        `${displayRelPath}:${line} runtime import "${spec}" escapes src/ boundary or uses symlink`
      );
    } else if (resolved !== null) {
      runtimeLocalImports.push(resolved);
    }
  }

  return { runtimeLocalImports, runtimeVscodeSites: vscodeSites, boundaryViolations };
}

/**
 * Compute the runtime transitive import closure starting from `rootDirs` (relative to `srcRoot`)
 * and collect any runtime `'vscode'` import violations (or out-of-src boundary escapes) reachable
 * from those entry trees.
 */
export function computeRuntimeClosure(
  srcRoot: string,
  rootDirs: readonly string[]
): {
  readonly roots: readonly string[];
  readonly runtimeClosure: ReadonlySet<string>;
  readonly runtimeVscodeViolations: readonly string[];
} {
  const canonicalSrcRoot = canonicalizeDir(srcRoot);
  const normalizedRoots = rootDirs.map((dir) => `src/${dir}`);
  const seeds = rootDirs.flatMap((dir) => collectTsSourceFiles(join(canonicalSrcRoot, dir)));
  const visited = new Set<string>(seeds);
  const queue: string[] = [...seeds];
  const violations: string[] = [];

  while (queue.length > 0) {
    const current = queue.shift();
    if (current === undefined) break;
    const rel = `src/${relative(canonicalSrcRoot, current).replaceAll('\\', '/')}`;
    const text = readFileSync(current, 'utf8');
    const analysis = analyzeRuntimeImportsInText(current, text, rel, canonicalSrcRoot);
    violations.push(...analysis.runtimeVscodeSites, ...analysis.boundaryViolations);
    for (const next of analysis.runtimeLocalImports) {
      if (!visited.has(next)) {
        visited.add(next);
        queue.push(next);
      }
    }
  }

  return {
    roots: normalizedRoots,
    runtimeClosure: visited,
    runtimeVscodeViolations: violations.sort()
  };
}

/**
 * Return matching 1-based line numbers where `sourceText` cites hard rule 13.
 */
export function findRule13CitationLines(sourceText: string): readonly number[] {
  const hits: number[] = [];
  const lines = sourceText.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    if (RULE_13_PATTERNS.some((pattern) => pattern.test(line))) {
      hits.push(i + 1);
    }
  }
  return hits;
}

/**
 * Audit all `src/**\/*.ts` files under `srcRoot`: compute the Rule 13 runtime closure
 * (`src/headless/` and `src/telemetry/`) and flag any out-of-closure file citing Rule 13.
 */
export function auditRule13Citations(
  srcRoot: string,
  rootDirs: readonly string[] = RULE_13_ROOT_DIRS
): Rule13CitationAuditResult {
  const canonicalSrcRoot = canonicalizeDir(srcRoot);
  const { roots, runtimeClosure, runtimeVscodeViolations } = computeRuntimeClosure(
    canonicalSrcRoot,
    rootDirs
  );
  const outOfScopeCitations: string[] = [];

  for (const file of collectTsSourceFiles(canonicalSrcRoot)) {
    if (runtimeClosure.has(file)) continue;
    const text = readFileSync(file, 'utf8');
    const lines = findRule13CitationLines(text);
    if (lines.length === 0) continue;
    const rel = `src/${relative(canonicalSrcRoot, file).replaceAll('\\', '/')}`;
    for (const line of lines) {
      outOfScopeCitations.push(`${rel}:${line}`);
    }
  }

  return {
    roots,
    runtimeClosure,
    runtimeVscodeViolations,
    outOfScopeCitations: outOfScopeCitations.sort()
  };
}
