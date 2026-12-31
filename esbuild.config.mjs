import { readFileSync, statSync } from 'node:fs';
import { dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build, context } from 'esbuild';
import ts from 'typescript';
import { readBuildIdentity } from './scripts/build-identity.mjs';
import { evaluateBuildReuse, writeBuildFreshnessStamp } from './scripts/build-reuse.mjs';
import { writeHostGraph } from './scripts/module-graph.mjs';

const isWatch = process.argv.includes('--watch');
const isProduction = process.env.NODE_ENV === 'production';
const root = dirname(fileURLToPath(import.meta.url));

const REGEX_PRECEDING_TOKENS = new Set([
  ts.SyntaxKind.Unknown,
  ts.SyntaxKind.OpenParenToken,
  ts.SyntaxKind.OpenBracketToken,
  ts.SyntaxKind.OpenBraceToken,
  ts.SyntaxKind.CommaToken,
  ts.SyntaxKind.SemicolonToken,
  ts.SyntaxKind.ColonToken,
  ts.SyntaxKind.EqualsToken,
  ts.SyntaxKind.PlusEqualsToken,
  ts.SyntaxKind.MinusEqualsToken,
  ts.SyntaxKind.AsteriskEqualsToken,
  ts.SyntaxKind.SlashEqualsToken,
  ts.SyntaxKind.PercentEqualsToken,
  ts.SyntaxKind.AsteriskAsteriskEqualsToken,
  ts.SyntaxKind.AmpersandEqualsToken,
  ts.SyntaxKind.BarEqualsToken,
  ts.SyntaxKind.CaretEqualsToken,
  ts.SyntaxKind.LessThanLessThanEqualsToken,
  ts.SyntaxKind.GreaterThanGreaterThanEqualsToken,
  ts.SyntaxKind.GreaterThanGreaterThanGreaterThanEqualsToken,
  ts.SyntaxKind.AmpersandAmpersandEqualsToken,
  ts.SyntaxKind.BarBarEqualsToken,
  ts.SyntaxKind.QuestionQuestionEqualsToken,
  ts.SyntaxKind.ExclamationToken,
  ts.SyntaxKind.TildeToken,
  ts.SyntaxKind.AmpersandAmpersandToken,
  ts.SyntaxKind.BarBarToken,
  ts.SyntaxKind.QuestionToken,
  ts.SyntaxKind.QuestionQuestionToken,
  ts.SyntaxKind.PlusToken,
  ts.SyntaxKind.MinusToken,
  ts.SyntaxKind.AsteriskToken,
  ts.SyntaxKind.AsteriskAsteriskToken,
  ts.SyntaxKind.PercentToken,
  ts.SyntaxKind.AmpersandToken,
  ts.SyntaxKind.BarToken,
  ts.SyntaxKind.CaretToken,
  ts.SyntaxKind.LessThanToken,
  ts.SyntaxKind.LessThanEqualsToken,
  ts.SyntaxKind.GreaterThanToken,
  ts.SyntaxKind.GreaterThanEqualsToken,
  ts.SyntaxKind.EqualsEqualsToken,
  ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken,
  ts.SyntaxKind.ExclamationEqualsEqualsToken,
  ts.SyntaxKind.EqualsGreaterThanToken,
  ts.SyntaxKind.ReturnKeyword,
  ts.SyntaxKind.CaseKeyword,
  ts.SyntaxKind.ThrowKeyword,
  ts.SyntaxKind.InKeyword,
  ts.SyntaxKind.OfKeyword,
  ts.SyntaxKind.TypeOfKeyword,
  ts.SyntaxKind.VoidKeyword,
  ts.SyntaxKind.DeleteKeyword,
  ts.SyntaxKind.YieldKeyword,
  ts.SyntaxKind.AwaitKeyword,
  ts.SyntaxKind.NewKeyword,
  ts.SyntaxKind.ElseKeyword,
  ts.SyntaxKind.DoKeyword,
  ts.SyntaxKind.ExportKeyword,
  ts.SyntaxKind.DefaultKeyword,
  ts.SyntaxKind.TemplateHead,
  ts.SyntaxKind.TemplateMiddle
]);

/**
 * Strip first-party source comments via `ts.createScanner` (single-pass lexical scan, no full AST)
 * while preserving exact line counts (newlines) so unminified dev/CI bundles stay human-readable
 * with 1:1 sourcemap line accuracy without shipping internal design-history comments in the VSIX.
 */
function stripFirstPartyComments(_filePath, source) {
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, ts.LanguageVariant.Standard, source);
  const ranges = [];
  const braceStack = [];
  let prevToken = ts.SyntaxKind.Unknown;

  for (;;) {
    let token = scanner.scan();
    if (token === ts.SyntaxKind.EndOfFileToken) break;

    if (
      (token === ts.SyntaxKind.SlashToken || token === ts.SyntaxKind.SlashEqualsToken) &&
      REGEX_PRECEDING_TOKENS.has(prevToken)
    ) {
      token = scanner.reScanSlashToken();
    } else if (token === ts.SyntaxKind.CloseBraceToken && braceStack.length > 0) {
      const top = braceStack[braceStack.length - 1];
      if (top === 'template') {
        braceStack.pop();
        token = scanner.reScanTemplateToken(false);
        if (token === ts.SyntaxKind.TemplateMiddle) {
          braceStack.push('template');
        }
      } else {
        braceStack.pop();
      }
    } else if (token === ts.SyntaxKind.TemplateHead) {
      braceStack.push('template');
    } else if (token === ts.SyntaxKind.OpenBraceToken && braceStack.length > 0) {
      braceStack.push('brace');
    }

    if (
      token === ts.SyntaxKind.SingleLineCommentTrivia ||
      token === ts.SyntaxKind.MultiLineCommentTrivia
    ) {
      const pos = scanner.getTokenPos();
      const end = scanner.getTextPos();
      const text = source.slice(pos, end);
      if (!text.startsWith('/*!') && !text.startsWith('///') && !text.includes('@__PURE__')) {
        ranges.push({ pos, end });
      }
      continue;
    }

    if (
      token !== ts.SyntaxKind.WhitespaceTrivia &&
      token !== ts.SyntaxKind.NewLineTrivia
    ) {
      prevToken = token;
    }
  }

  if (ranges.length === 0) return source;
  let out = '';
  let cursor = 0;
  for (const r of ranges) {
    out += source.slice(cursor, r.pos);
    const body = source.slice(r.pos, r.end);
    // Preserve newline count so sourcemaps remain 1:1 line-aligned.
    out += body.replace(/[^\n]/g, '');
    cursor = r.end;
  }
  out += source.slice(cursor);
  return out;
}

const stripCommentsCache = new Map();

const stripCommentsPlugin = {
  name: 'schegent-strip-first-party-comments',
  setup(buildContext) {
    buildContext.onLoad({ filter: /\.ts$/ }, (args) => {
      const rel = relative(root, args.path).replace(/\\/g, '/');
      if (!rel.startsWith('src/')) return null;
      const st = statSync(args.path);
      const cached = stripCommentsCache.get(args.path);
      if (cached !== undefined && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
        return { contents: cached.contents, loader: 'ts' };
      }
      const source = readFileSync(args.path, 'utf8');
      const contents = stripFirstPartyComments(args.path, source);
      stripCommentsCache.set(args.path, { mtimeMs: st.mtimeMs, size: st.size, contents });
      return { contents, loader: 'ts' };
    });
  }
};

// FR-R4-F09 (FR-032; contracts BI2, MG1) -- read once per invocation, so a watch build keeps the
// identity it started with and the host graph records the same object the bundle was stamped
// with. A watch build is never a release input: the release path removes `dist/` and builds once.
const identity = readBuildIdentity();

// FR-R4-F09 (FR-007; contract MG1) -- write the host module graph once all host bundles are on
// disk, on every rebuild, and only for builds that had no errors. The webview half writes its own
// graph from `webview-ui/vite.config.ts`.
const hostBuildSpecs = [
  { key: 'extension', entryPoint: 'src/extension.ts', outfile: 'dist/extension.js' },
  {
    key: 'bridge',
    entryPoint: 'src/services/acp-runtime/bridges/acp-stdio-bridge-main.ts',
    outfile: 'dist/acp-stdio-bridge.js'
  },
  {
    key: 'run-snapshot-worker',
    entryPoint: 'src/services/reporting/run-snapshot-worker-entry.ts',
    outfile: 'dist/run-snapshot.worker.js'
  },
  {
    key: 'accounting-query-worker',
    entryPoint: 'src/services/usage-accounting/accounting-query-worker-entry.ts',
    outfile: 'dist/accounting-query.worker.js'
  },
  {
    key: 'result-operator-worker',
    entryPoint: 'src/services/result-operator-worker.ts',
    outfile: 'dist/result-operator.worker.js'
  },
  {
    key: 'sqlite-integrity-worker',
    entryPoint: 'src/services/sqlite-store/sqlite-integrity-worker-entry.ts',
    outfile: 'dist/sqlite-integrity.worker.js'
  }
];

const latestMetafiles = new Map();

function flushCombinedHostGraph() {
  if (latestMetafiles.size < hostBuildSpecs.length) return;
  const inputs = {};
  const outputs = {};
  for (const spec of hostBuildSpecs) {
    const metafile = latestMetafiles.get(spec.key);
    if (!metafile) return;
    Object.assign(inputs, metafile.inputs ?? {});
    Object.assign(outputs, metafile.outputs ?? {});
  }
  writeHostGraph({ inputs, outputs }, identity, root);
}

function createHostGraphPlugin(key) {
  return {
    name: `schegent-module-graph-${key}`,
    setup(buildContext) {
      buildContext.onEnd((result) => {
        if (result.errors.length === 0 && result.metafile) {
          latestMetafiles.set(key, result.metafile);
          flushCombinedHostGraph();
        }
      });
    }
  };
}

const sharedHostOptions = {
  bundle: true,
  format: 'cjs',
  platform: 'node',
  // FR-R3-059 (V-06 residual). Was `node20` while `engines.node` declares
  // `^22 || ^24`. A LOWER downlevel target is conservative, not risky -- the
  // 2026-08-23 review corrected an earlier draft that offered this as evidence
  // of an unqualified floor, and it is not. It is simply a mismatch: the bundle
  // was downlevelled for a runtime the package refuses to run on. Aligned to the
  // declared floor so the two numbers say the same thing.
  target: 'node22',
  external: ['vscode'],
  sourcemap: !isProduction,
  minify: isProduction,
  // The host reads this through `src/lib/build-identity.ts`, behind a `typeof` guard: under vitest
  // and the tsc-compiled integration suite the constant is absent and the read says `unknown`.
  define: { __SCHEGENT_BUILD_IDENTITY__: JSON.stringify(identity) },
  metafile: true,
  logLevel: 'info'
};

const hostBuildConfigs = hostBuildSpecs.map((spec) => ({
  ...sharedHostOptions,
  entryPoints: [spec.entryPoint],
  outfile: spec.outfile,
  plugins: isProduction
    ? [createHostGraphPlugin(spec.key)]
    : [stripCommentsPlugin, createHostGraphPlugin(spec.key)]
}));

if (isWatch) {
  const contexts = await Promise.all(hostBuildConfigs.map((cfg) => context(cfg)));
  await Promise.all(contexts.map((ctx) => ctx.watch()));
  console.log('esbuild: watching extension, ACP stdio bridge, and worker entries...');
} else {
  const reuseVerdict = evaluateBuildReuse({
    half: 'host',
    root,
    readIdentity: () => identity,
    env: process.env
  });
  if (reuseVerdict.reuse) {
    const shortCommit = identity.commit.slice(0, 8);
    const treeTag = identity.dirty ? 'dirty' : 'clean';
    console.log(`[build:host] up to date (reused ${shortCommit} ${identity.mode} ${treeTag})`);
  } else {
    // Build auxiliary bundles in parallel before `dist/extension.js` so `dist/extension.js` is never newer
    // than its worker/bridge siblings on a partial failure.
    await Promise.all(hostBuildConfigs.slice(1).map((cfg) => build(cfg)));
    await build(hostBuildConfigs[0]);
    writeBuildFreshnessStamp({
      half: 'host',
      root,
      inputDigest: reuseVerdict.inputDigest,
      identity,
      readIdentity: (opts) => readBuildIdentity(opts),
      env: process.env
    });
  }
}
