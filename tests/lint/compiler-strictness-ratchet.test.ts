import { readFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import ts from 'typescript';

/**
 * FR-R3-110 (FR-105, FR-106) — two compiler options adopted progressively, under a ratchet.
 *
 * WHY THEY ARE NOT SIMPLY TURNED ON. Each produces a four- or three-figure diagnostic count across
 * this tree; the numbers are in `RATCHET` below, which is the only place in this file that states
 * them. Turning either on in `tsconfig.json` would break the build until every one of those sites
 * was rewritten — and a rewrite that size in one change is precisely the bulk refactor FR-106
 * forbids and `AGENTS.md`'s work-style rule bans as a drive-by. A diff that large has near-zero
 * review value and non-zero risk.
 *
 * WHY THEY ARE NOT SIMPLY DEFERRED EITHER. The absence matters: core state is
 * `Record<queueId, …>` maps, and `noUncheckedIndexedAccess` is the option that makes
 * `map[id].field` a compile error instead of a runtime `undefined`. Part of the price is already
 * visible as the `no-unnecessary-condition` lint baseline in `tests/lint/eslint-baseline.json` —
 * checks the codebase writes by hand because the compiler was not asked to.
 *
 * FR-R3-176 (T1763) — this docblock used to open with "**1,279** diagnostics … and **142**" and
 * to call the lint baseline "342-entry". All three were transcribed copies of numbers owned
 * elsewhere: the first two by `RATCHET` forty lines below, which this very file decremented to
 * 1,277 on 2026-08-27 without updating the prose above it, and the third by
 * `eslint-baseline.json`, which had since fallen to 340. A gate that measures a count and then
 * misstates it in its own header is the defect it exists to catch, one level up. They are now
 * cited rather than copied. The convention and the decision not to align this gate with the lint
 * pass are in `docs/development/lint-and-type-aware-rules.md`.
 *
 * SO: MEASURED, PINNED, SHRINK-ONLY. This is `FR-R3-039`/`FR-R3-088`'s recorded mechanism applied
 * to a compiler flag. The count is absorbed, growth is refused, and the flag graduates into
 * `tsconfig.json` when its count reaches zero. Until then the ratchet IS the adoption: it makes
 * the debt visible, bounded, and one-directional.
 *
 * TWO-DIRECTIONAL means the number may fall without editing this file, and a fall past a margin
 * is REPORTED so the progress can be locked in. It may never rise.
 *
 * COST, and why it is measured in-process. Each flag needs a full type-check. An earlier draft
 * spawned `npx tsc`, and `lint-gates-are-hermetic.test.ts` refused it — correctly: `npx` is an
 * undeclared binary, and a lint gate that shells out to a resolver makes the hermetic tier depend
 * on something a documented setup may not have. This uses the TypeScript compiler API instead, so
 * there is no subprocess at all. That is both hermetic and faster.
 */
const REPO_ROOT = resolve(__dirname, '..', '..');

/**
 * The pinned counts, measured 2026-08-26 at the closing commit of feature 156.
 *
 * `src` and `tests` are counted together on purpose: a test that indexes a map without checking
 * is as capable of a false green as production code is of a crash, and splitting them would
 * invite fixing only the half that shows up in coverage.
 */
const RATCHET: ReadonlyArray<{
  readonly flag: 'noUncheckedIndexedAccess' | 'exactOptionalPropertyTypes';
  readonly total: number;
  readonly src: number;
  readonly why: string;
}> = [
  {
    flag: 'noUncheckedIndexedAccess',
    // FR-R3-128 (T1487) — 1,279 -> 1,277 and 175 -> 173. Both sites were in
    // `catalog-fs-adapter.ts`, which this feature moved out of `src/lib/`: an indexed
    // read of a list the type does not say is non-empty. Fixed by narrowing, not by a
    // non-null assertion — the ratchet satisfied by silencing is the ratchet not
    // satisfied.
    // FR-R9-03 (2026-12-07) — 1,277 -> 1,261 and 173 -> 147. Fixed all 14 indexed-read
    // diagnostics across `src/state/**` and `src/queue/**` via `.at()`, `.slice(1)`,
    // `Object.values()`, and `Partial<Record<...>>` (zero `!` assertions).
    // R-18 (2026-12-31) — 1,261 -> 1,211 and 147 -> 106. Graduated `src/config/`,
    // `src/headless/`, `src/commands/`, `src/activation/`, and `src/ui/` to 0 diagnostics.
    // R2-19 (2026-12-31) — 1,211 -> 1,187 and 106 -> 79. Graduated `src/watchdog/`,
    // `src/monitor/`, `src/runner/`, `src/lib/`, `src/controller/`, `src/parser/`,
    // `src/telemetry/`, `src/metrics/`, and `src/extension.ts` to 0 diagnostics (19/20 folders).
    total: 1_187,
    src: 79,
    why:
      'core state is Record<queueId, …>; this flag is what turns map[id].field from a runtime ' +
      'undefined into a compile error. The no-unnecessary-condition baseline in ' +
      'tests/lint/eslint-baseline.json, which owns its own count, is part of the price already ' +
      'being paid by hand'
  },
  {
    flag: 'exactOptionalPropertyTypes',
    // FR-R3-128 (T1487) — 142 -> 142 in `src/`, and the ONE this feature could have
    // added was avoided: `run-terminal-effects.ts` first restated the queue-failure
    // shape by hand, whose `phase: string | undefined` is not assignable to
    // `FeatureRequestFailure`'s `phase?: string`. It now uses the contract type, so
    // the extraction's destination is outside this ratchet.
    //
    // `run-driver.ts`'s NINE remain, and they are named rather than paid down: every
    // one is a `WorkflowRun` spread where an optional field carries an explicit
    // `undefined`. Clearing them means widening `WorkflowRun`'s optional fields across
    // the state schema and its migrators — a bulk refactor to satisfy a flag, which
    // `FR-106` forbids and which this decrement's blast radius does not include. The
    // count is the residual, stated so the next decrement inherits a number.
    // FR-R9-03 (2026-12-07) — 142 -> 139 and 71 -> 66. Fixed both `exactOptionalPropertyTypes`
    // diagnostics in `src/state/**` + `src/queue/**` and typed optional port members cleanly.
    // R-18 (2026-12-31) — 139 -> 120 and 66 -> 44. Graduated `src/config/`, `src/headless/`,
    // `src/commands/`, `src/activation/`, and `src/ui/` to 0 diagnostics.
    // R2-19 (2026-12-31) — 120 -> 88 and 44 -> 12. Graduated `src/watchdog/`, `src/monitor/`,
    // `src/runner/`, `src/lib/`, `src/controller/`, `src/parser/`, `src/telemetry/`,
    // `src/metrics/`, and `src/extension.ts` to 0 diagnostics (19/20 folders).
    total: 88,
    src: 12,
    why:
      'distinguishes an absent key from one explicitly set to undefined — which this codebase ' +
      'depends on in several places by convention (spawnIdentity, capabilities, ambientConfig ' +
      'all read "absent" differently from "undefined") and cannot currently express'
  }
];

/** How far below the pin a count may fall before the ratchet asks to be tightened. */
const SLACK_BEFORE_NAGGING = 25;

interface Measured {
  readonly total: number;
  readonly src: number;
  readonly byFile: ReadonlyMap<string, number>;
}

/**
 * Type-check the project with one extra option and count what it reports.
 *
 * In-process, through the compiler API: no subprocess, no `npx`, nothing outside `typescript`
 * itself. Only SEMANTIC diagnostics are counted — a syntactic error would be a broken tree rather
 * than strictness debt, and mixing the two would make the pin move for the wrong reason.
 */
let cachedSourceFiles: Map<string, ts.SourceFile | undefined> | undefined;

async function measure(
  option: 'noUncheckedIndexedAccess' | 'exactOptionalPropertyTypes'
): Promise<Measured> {
  // Let Vitest's worker process any pending `onTaskUpdate` RPC reply before synchronous
  // `ts.createProgram` parsing begins, and again right after program creation.
  await new Promise<void>((resolveTick) => setImmediate(resolveTick));
  const configPath = resolve(REPO_ROOT, 'tsconfig.tests.json');
  const readResult = ts.readConfigFile(configPath, (path) => readFileSync(path, 'utf8'));
  expect(readResult.error, 'tsconfig.tests.json must parse').toBeUndefined();
  const parsed = ts.parseJsonConfigFileContent(
    readResult.config as object,
    ts.sys,
    REPO_ROOT
  );
  const compilerOptions: ts.CompilerOptions = {
    ...parsed.options,
    [option]: true,
    noEmit: true
  };
  // L093: share parsed `ts.SourceFile` ASTs across both strictness passes via a caching
  // `CompilerHost` (changing compiler options prevents `oldProgram` from reusing ASTs on its own).
  if (cachedSourceFiles === undefined) {
    cachedSourceFiles = new Map<string, ts.SourceFile | undefined>();
  }
  const cache = cachedSourceFiles;
  const host = ts.createCompilerHost(compilerOptions);
  const origGetSourceFile = host.getSourceFile.bind(host);
  host.getSourceFile = (fileName, languageVersionOrOptions, onError, shouldCreateNewSourceFile) => {
    const key = `${fileName}\0${typeof languageVersionOrOptions === 'object' ? languageVersionOrOptions.languageVersion : languageVersionOrOptions}`;
    if (!shouldCreateNewSourceFile && cache.has(key)) {
      return cache.get(key);
    }
    const sf = origGetSourceFile(fileName, languageVersionOrOptions, onError, shouldCreateNewSourceFile);
    if (!shouldCreateNewSourceFile) cache.set(key, sf);
    return sf;
  };
  const program = ts.createProgram(parsed.fileNames, compilerOptions, host);
  await new Promise<void>((resolveTick) => setImmediate(resolveTick));

  const byFile = new Map<string, number>();
  let total = 0;
  let src = 0;
  // Query semantic diagnostics per source file and periodically yield to the event loop so
  // Vitest's worker thread can process `onTaskUpdate` RPC replies during heavy `--coverage`
  // runs without hitting Birpc's 60 s worker-RPC timeout.
  const sourceFiles = program.getSourceFiles();
  for (let idx = 0; idx < sourceFiles.length; idx += 1) {
    const sf = sourceFiles.at(idx);
    if (sf === undefined) continue;
    for (const diagnostic of program.getSemanticDiagnostics(sf)) {
      if (diagnostic.file === undefined) continue;
      const file = relative(REPO_ROOT, diagnostic.file.fileName).replaceAll('\\', '/');
      total += 1;
      if (file.startsWith('src/')) src += 1;
      byFile.set(file, (byFile.get(file) ?? 0) + 1);
    }
    if ((idx + 1) % 10 === 0) {
      await new Promise<void>((resolveTick) => setImmediate(resolveTick));
    }
  }
  return { total, src, byFile };
}

/**
 * How long one measurement may take.
 *
 * This case creates a full TypeScript program over the whole tree, twice — once per flag — sharing
 * parsed `ts.SourceFile` ASTs via a caching `CompilerHost` while still performing two full semantic
 * checks. Under V8 `--coverage` instrumentation alongside 1,460+ test files, worker CPU contention stretches
 * semantic checking well beyond standalone wall time. That is COST, not a hang: the alternative to
 * paying it is a ratchet that measures nothing.
 *
 * Bounded rather than unbounded, so a genuinely wedged compiler still fails instead of holding the
 * gate open forever.
 */
const MEASURE_TIMEOUT_MS = 300_000;

describe('FR-R3-110 — compiler strictness is adopted under a ratchet', () => {
  it.each(RATCHET)('$flag has not grown past its pinned count', async (entry) => {
    const measured = await measure(entry.flag);

    // The floor: a tsc invocation that produced NOTHING would report zero and read as total
    // success. Zero is the goal, but it must be reached by fixing sites, not by failing to run.
    expect(
      measured.byFile.size,
      `${entry.flag} produced no diagnostics at all. Either the debt is genuinely gone — in ` +
        'which case turn the flag on in tsconfig.json and delete this entry — or tsc did not ' +
        'run. Check by hand before believing it.'
    ).toBeGreaterThan(0);

    expect(
      measured.total,
      `${entry.flag} now reports ${measured.total} diagnostics, over the pinned ${entry.total}. ` +
        `Why this flag matters: ${entry.why}. The baseline absorbs the existing count and ` +
        'refuses growth (FR-106 forbids a bulk refactor to satisfy it), so a NEW site must be ' +
        'written to satisfy the flag. The worst offenders, for orientation:\n' +
        [...measured.byFile.entries()]
          .sort((a, b) => b[1] - a[1])
          .slice(0, 5)
          .map(([file, count]) => `  ${count.toString().padStart(4)}  ${file}`)
          .join('\n')
    ).toBeLessThanOrEqual(entry.total);

    // The `src` half separately: production code is where an unchecked index becomes a crash
    // rather than a false green, so it must not grow even if the total falls.
    expect(
      measured.src,
      `${entry.flag} reports ${measured.src} diagnostics in src/, over the pinned ${entry.src}. ` +
        'A falling total does not license growth in production code.'
    ).toBeLessThanOrEqual(entry.src);

    // FR-R9-03 + FR-R10-01 (L152) + R-18 + R2-19 (2026-12-31) — nineteen graduated folders plus
    // `src/extension.ts` are enforced at zero diagnostics under both strict flags
    // (`tsconfig.strict-state-queue.json` additionally compiles twelve bottom-layer folders standalone).
    const graduatedPrefixes = [
      'src/state/',
      'src/queue/',
      'src/audit/',
      'src/catalog/',
      'src/contracts/',
      'src/host-services/',
      'src/config/',
      'src/headless/',
      'src/commands/',
      'src/activation/',
      'src/ui/',
      'src/watchdog/',
      'src/monitor/',
      'src/runner/',
      'src/lib/',
      'src/controller/',
      'src/parser/',
      'src/telemetry/',
      'src/metrics/',
      'src/extension.ts'
    ] as const;
    const graduatedOffenders = [...measured.byFile.entries()]
      .filter(([file]) => graduatedPrefixes.some((prefix) => file.startsWith(prefix)))
      .map(([file, count]) => `  ${count.toString().padStart(4)}  ${file}`);
    expect(
      graduatedOffenders,
      `${entry.flag} must stay at 0 diagnostics under graduated strict folders (${graduatedPrefixes.join(', ')}):\n` +
        graduatedOffenders.join('\n')
    ).toEqual([]);

    // The pinned figures were confirmed EQUAL to the API's measurement when this landed
    // (1279/175 and 142/71), not merely above it — a pin comfortably above the real count is a
    // ratchet that has stopped ratcheting.
    if (entry.total - measured.total >= SLACK_BEFORE_NAGGING) {
      console.log(
        `compiler-strictness-ratchet: ${entry.flag} is down to ${measured.total} from a pinned ` +
          `${entry.total} (${entry.total - measured.total} of slack). Lower the pin to lock it in.`
      );
    }
  }, MEASURE_TIMEOUT_MS);

  it('neither flag is silently enabled in a tsconfig, which would make the ratchet dead code', () => {
    // If a flag graduates into the build, this ratchet entry must be DELETED rather than left
    // measuring something the compiler already enforces — a gate whose subject moved is a gate
    // nobody reads.
    for (const config of ['tsconfig.json', 'tsconfig.tests.json', 'tsconfig.integration.json']) {
      const source = readFileSync(resolve(REPO_ROOT, config), 'utf8');
      for (const entry of RATCHET) {
        const option = entry.flag;
        const enabled = new RegExp(`"${option}"\\s*:\\s*true`).test(source);
        expect(
          enabled,
          `${config} enables ${option}, so its ratchet entry is measuring what the compiler ` +
            'already enforces. Delete the entry and let the build be the gate.'
        ).toBe(false);
      }
    }
  });

  it('tsconfig.strict-state-queue.json compiles cleanly standalone with both strict flags enabled (FR-R9-03, L152)', () => {
    const configPath = resolve(REPO_ROOT, 'tsconfig.strict-state-queue.json');
    const strictConfig = readFileSync(configPath, 'utf8');
    expect(strictConfig).toMatch(/"noUncheckedIndexedAccess"\s*:\s*true/);
    expect(strictConfig).toMatch(/"exactOptionalPropertyTypes"\s*:\s*true/);
    for (const folder of [
      'src/state/**/*.ts',
      'src/queue/**/*.ts',
      'src/audit/**/*.ts',
      'src/catalog/**/*.ts',
      'src/contracts/**/*.ts',
      'src/host-services/**/*.ts',
      'src/config/**/*.ts',
      'src/lib/**/*.ts',
      'src/parser/**/*.ts',
      'src/telemetry/**/*.ts',
      'src/watchdog/**/*.ts',
      'src/monitor/**/*.ts'
    ]) {
      expect(strictConfig, `strict config must list ${folder}`).toContain(`"${folder}"`);
    }

    const read = ts.readConfigFile(configPath, ts.sys.readFile);
    expect(read.error).toBeUndefined();
    const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, REPO_ROOT);
    expect(parsed.errors).toEqual([]);
    const program = ts.createProgram({
      rootNames: parsed.fileNames,
      options: { ...parsed.options, noEmit: true }
    });
    const diagnostics = program.getSemanticDiagnostics().map((d) => {
      const file = d.file ? relative(REPO_ROOT, d.file.fileName).replace(/\\/g, '/') : '<global>';
      const pos = d.file && d.start !== undefined ? d.file.getLineAndCharacterOfPosition(d.start) : null;
      const loc = pos ? `${file}:${pos.line + 1}:${pos.character + 1}` : file;
      return `${loc} TS${d.code}: ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`;
    });
    expect(
      diagnostics,
      `tsconfig.strict-state-queue.json failed standalone strict typecheck:\n${diagnostics.join('\n')}`
    ).toEqual([]);
  }, MEASURE_TIMEOUT_MS);

  it('every entry states why the flag is worth adopting', () => {
    // A ratchet on a flag nobody can justify is a number that will be raised the first time it
    // is inconvenient.
    for (const entry of RATCHET) {
      expect(entry.why.length, `${entry.flag} needs a real reason`).toBeGreaterThan(80);
    }
  });
});

// R-18 + R2-19 (2026-12-31) — hermetic in-process strictness ratchet for production `webview-ui/src/**/*.ts`.
const WEBVIEW_ROOT = resolve(REPO_ROOT, 'webview-ui');
const WEBVIEW_PROD_NO_UNCHECKED_PIN = 0;
let cachedWebviewSourceFiles: Map<string, ts.SourceFile | undefined> | undefined;

async function measureWebviewProd(
  option: 'noUncheckedIndexedAccess' | 'exactOptionalPropertyTypes'
): Promise<{ readonly total: number; readonly checkedFiles: number; readonly offenders: readonly string[] }> {
  await new Promise<void>((resolveTick) => setImmediate(resolveTick));
  const configPath = resolve(WEBVIEW_ROOT, 'tsconfig.json');
  const readResult = ts.readConfigFile(configPath, (path) => readFileSync(path, 'utf8'));
  expect(readResult.error, 'webview-ui/tsconfig.json must parse').toBeUndefined();
  const parsed = ts.parseJsonConfigFileContent(readResult.config as object, ts.sys, WEBVIEW_ROOT);
  const compilerOptions: ts.CompilerOptions = {
    ...parsed.options,
    [option]: true,
    noEmit: true
  };
  cachedWebviewSourceFiles ??= new Map<string, ts.SourceFile | undefined>();
  const cache = cachedWebviewSourceFiles;
  const host = ts.createCompilerHost(compilerOptions);
  const origGetSourceFile = host.getSourceFile.bind(host);
  host.getSourceFile = (fileName, languageVersionOrOptions, onError, shouldCreateNewSourceFile) => {
    const key = `${fileName}\0${typeof languageVersionOrOptions === 'object' ? languageVersionOrOptions.languageVersion : languageVersionOrOptions}`;
    if (!shouldCreateNewSourceFile && cache.has(key)) return cache.get(key);
    const sf = origGetSourceFile(fileName, languageVersionOrOptions, onError, shouldCreateNewSourceFile);
    if (!shouldCreateNewSourceFile) cache.set(key, sf);
    return sf;
  };
  const program = ts.createProgram(parsed.fileNames, compilerOptions, host);
  await new Promise<void>((resolveTick) => setImmediate(resolveTick));

  const offenders: string[] = [];
  let checkedFiles = 0;
  const sourceFiles = program.getSourceFiles();
  for (let idx = 0; idx < sourceFiles.length; idx += 1) {
    const sf = sourceFiles.at(idx);
    if (sf === undefined) continue;
    const rel = relative(WEBVIEW_ROOT, sf.fileName).replaceAll('\\', '/');
    if (!rel.startsWith('src/') || !rel.endsWith('.ts') || rel.includes('/__tests__/') || rel.endsWith('.test.ts')) {
      continue;
    }
    checkedFiles += 1;
    for (const d of program.getSemanticDiagnostics(sf)) {
      const pos = d.start !== undefined ? sf.getLineAndCharacterOfPosition(d.start) : { line: 0, character: 0 };
      offenders.push(`${rel}:${pos.line + 1}:${pos.character + 1} TS${d.code}: ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`);
    }
    if ((idx + 1) % 10 === 0) {
      await new Promise<void>((resolveTick) => setImmediate(resolveTick));
    }
  }
  return { total: offenders.length, checkedFiles, offenders };
}

describe('R-18 — webview-ui production TypeScript strictness ratchet', () => {
  it('enforces exactOptionalPropertyTypes at 0 across production webview-ui/src/**/*.ts', async () => {
    const measured = await measureWebviewProd('exactOptionalPropertyTypes');
    expect(measured.checkedFiles).toBeGreaterThan(50);
    expect(
      measured.offenders,
      `webview-ui/src/**/*.ts regressed under exactOptionalPropertyTypes:\n${measured.offenders.join('\n')}`
    ).toEqual([]);
  }, MEASURE_TIMEOUT_MS);

  it('pins noUncheckedIndexedAccess across production webview-ui/src/**/*.ts (shrink-only)', async () => {
    const measured = await measureWebviewProd('noUncheckedIndexedAccess');
    expect(measured.checkedFiles).toBeGreaterThan(50);
    expect(
      measured.total,
      `webview-ui/src/**/*.ts reported ${measured.total} noUncheckedIndexedAccess diagnostics ` +
        `(pinned at ${WEBVIEW_PROD_NO_UNCHECKED_PIN}):\n${measured.offenders.slice(0, 10).join('\n')}`
    ).toBeLessThanOrEqual(WEBVIEW_PROD_NO_UNCHECKED_PIN);
  }, MEASURE_TIMEOUT_MS);
});
