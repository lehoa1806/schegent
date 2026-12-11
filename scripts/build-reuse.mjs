/**
 * FR-R9-06 (FR-008–FR-010, Contract 2) — Input-addressed, fail-closed build
 * freshness verification and artifact reuse for the `host` and `webview` build
 * halves.
 *
 * Freshness stamps live strictly outside `dist/` (at `.tmp/build-freshness/`)
 * so VSIX packaging allowlists and `dist/` layout remain untouched. Reuse is
 * permitted ONLY when:
 *   1. `SCHEGENT_FORCE_REBUILD` is not `'1'`;
 *   2. `readBuildIdentity()` reports a verified 40-char commit and boolean
 *      dirty state (never `'unknown'`);
 *   3. The deterministic SHA-256 digest of all declared build inputs matches
 *      (failing closed if any symlink or non-regular entry is encountered, or
 *      if the primary source directory has zero scannable files);
 *   4. `identity.commit`, `identity.dirty`, and `identity.mode` (`NODE_ENV`)
 *      all match both the stamp and `dist/module-graph/<half>.json`;
 *   5. Every expected output artifact exists as a real regular file (no
 *      symlinks, no stray files or hidden/skipped subdirectories under
 *      `dist/webview/`) with exact byte length and SHA-256 digest;
 *   6. `check-build-freshness.mjs` reports `fresh` for the target half so
 *      `package:smoke` can never disagree after a reused build.
 */
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readBuildIdentity } from './build-identity.mjs';
import { buildFreshness } from './check-build-freshness.mjs';
import { sha256Hex } from './release-digest.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export const BUILD_STAMP_VERSION = 1;
export const FORCE_REBUILD_ENV = 'SCHEGENT_FORCE_REBUILD';
export const DEFAULT_STAMP_DIR = '.tmp/build-freshness';

const FULL_COMMIT = /^[0-9a-f]{40}$/;
const SOURCE_SKIPPED_DIRS = new Set([
  '__tests__',
  'node_modules',
  '.vite',
  '.git',
  'dist',
  'out',
  'coverage'
]);
const NO_SKIPPED_DIRS = new Set();

const HOST_BUNDLES = Object.freeze([
  'dist/extension.js',
  'dist/acp-stdio-bridge.js',
  'dist/run-snapshot.worker.js',
  'dist/accounting-query.worker.js',
  'dist/result-operator.worker.js',
  'dist/sqlite-integrity.worker.js'
]);

/**
 * Declared build inputs per half.
 *
 * `dirs[0]` is the primary source root (must be non-empty). For `webview`,
 * hashing `src` alongside `webview-ui/src` covers every cross-directory
 * first-party module transitively bundled into `dist/webview/` (including
 * `src/contracts/` and `src/config/settings-schema.ts`) by construction.
 */
const INPUT_MANIFEST = Object.freeze({
  host: Object.freeze({
    dirs: Object.freeze(['src']),
    files: Object.freeze([
      'esbuild.config.mjs',
      'package.json',
      'package-lock.json',
      'tsconfig.json',
      'scripts/build-identity.mjs',
      'scripts/check-build-freshness.mjs',
      'scripts/gate-attestation.mjs',
      'scripts/module-graph.mjs',
      'scripts/build-reuse.mjs',
      'scripts/release-digest.mjs'
    ])
  }),
  webview: Object.freeze({
    dirs: Object.freeze(['webview-ui/src', 'src']),
    files: Object.freeze([
      'webview-ui/index.html',
      'webview-ui/dashboard.html',
      'webview-ui/vite.config.ts',
      'webview-ui/svelte.config.js',
      'webview-ui/tsconfig.json',
      'webview-ui/package.json',
      'webview-ui/package-lock.json',
      'scripts/build-identity.mjs',
      'scripts/check-build-freshness.mjs',
      'scripts/gate-attestation.mjs',
      'scripts/module-graph.mjs',
      'scripts/build-reuse.mjs',
      'scripts/build-webview.mjs',
      'scripts/release-digest.mjs'
    ])
  })
});

function toPosix(root, fullPath) {
  return relative(root, fullPath).split(sep).join('/');
}

function isInside(parent, child) {
  const rel = relative(parent, child);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function isTestFile(name) {
  return name.includes('.test.') || name.includes('.spec.');
}

/**
 * Walk `dirPath` recursively without following symlinks.
 * Returns `false` (fail-closed signal) if `dirPath` itself is a symlink or if
 * any symlink or non-regular entry is encountered.
 */
function collectFilesRecursive(dirPath, { skipTests, skipDirs }, out) {
  if (!existsSync(dirPath)) return true;
  let rootStat;
  try {
    rootStat = lstatSync(dirPath);
  } catch {
    return false;
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return false;

  const entries = readdirSync(dirPath, { withFileTypes: true }).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0
  );
  for (const entry of entries) {
    if (entry.isSymbolicLink()) return false;
    const full = join(dirPath, entry.name);
    if (entry.isDirectory()) {
      if (skipDirs.has(entry.name)) continue;
      if (!collectFilesRecursive(full, { skipTests, skipDirs }, out)) return false;
    } else if (entry.isFile()) {
      if (skipTests && isTestFile(entry.name)) continue;
      out.push(full);
    } else {
      return false;
    }
  }
  return true;
}

function isRegularFileNoSymlink(filePath) {
  try {
    const st = lstatSync(filePath);
    return st.isFile() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}

function isValidIdentity(identity) {
  return (
    identity !== null &&
    typeof identity === 'object' &&
    typeof identity.commit === 'string' &&
    FULL_COMMIT.test(identity.commit) &&
    typeof identity.dirty === 'boolean' &&
    (identity.mode === 'development' || identity.mode === 'production')
  );
}

function defaultReadIdentityForRoot(root, env) {
  const resolvedRoot = resolve(root);
  if (resolvedRoot === REPO_ROOT) {
    return readBuildIdentity({ env });
  }
  return readBuildIdentity({
    env,
    readTreeState: () => ({
      head: execFileSync('git', ['-C', resolvedRoot, 'rev-parse', 'HEAD'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore']
      }).trim(),
      treeClean:
        execFileSync('git', ['-C', resolvedRoot, 'status', '--porcelain'], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore']
        }).trim().length === 0
    })
  });
}

/**
 * Compute deterministic SHA-256 input digest over all non-test source inputs
 * and build configuration files for `half` ('host' | 'webview').
 * Returns `null` when the primary source directory has zero scannable files or
 * when any symlink / unreadable entry is encountered (fail closed).
 */
export function computeBuildInputDigest(half, root = REPO_ROOT) {
  const spec = INPUT_MANIFEST[half];
  if (!spec) throw new Error(`build-reuse: unknown build half "${String(half)}"`);

  const uniquePaths = new Set();
  for (let i = 0; i < spec.dirs.length; i += 1) {
    const relDir = spec.dirs[i];
    const dirFiles = [];
    const ok = collectFilesRecursive(
      join(root, relDir),
      { skipTests: true, skipDirs: SOURCE_SKIPPED_DIRS },
      dirFiles
    );
    if (!ok) return null;
    if (i === 0 && dirFiles.length === 0) return null;
    for (const f of dirFiles) uniquePaths.add(f);
  }

  for (const relFile of spec.files) {
    const full = join(root, relFile);
    if (!existsSync(full)) continue;
    if (!isRegularFileNoSymlink(full)) return null;
    uniquePaths.add(full);
  }

  const sorted = [...uniquePaths].sort((a, b) => {
    const pa = toPosix(root, a);
    const pb = toPosix(root, b);
    return pa < pb ? -1 : pa > pb ? 1 : 0;
  });

  const parts = [`build-inputs-v1:${half}\n`];
  for (const full of sorted) {
    const rel = toPosix(root, full);
    const bytes = readFileSync(full);
    parts.push(`${rel}\0${bytes.length}\0${sha256Hex(bytes)}\n`);
  }
  return sha256Hex(parts.join(''));
}

/**
 * Snapshot and digest all expected output artifacts for `half` ('host' | 'webview').
 * Fails closed (`null`) if any required output or module graph file is missing,
 * or if any symlink or non-regular entry exists under `dist/webview/` or at any
 * output path.
 */
export function snapshotBuildOutputs(half, root = REPO_ROOT, mode = 'development') {
  const outputPaths = [];
  if (half === 'host') {
    for (const rel of HOST_BUNDLES) {
      outputPaths.push(rel);
      if (mode === 'development') outputPaths.push(`${rel}.map`);
    }
    outputPaths.push('dist/module-graph/host.json');
  } else if (half === 'webview') {
    const webviewDir = join(root, 'dist', 'webview');
    if (!existsSync(webviewDir)) return null;
    const files = [];
    // Do NOT apply source SKIPPED_DIRS when snapshotting `dist/webview/`:
    // any stray subdirectory (e.g., `out/`, `node_modules/`, `__tests__/`)
    // or symlink inside `dist/webview/` MUST be observed and invalidate reuse.
    const ok = collectFilesRecursive(
      webviewDir,
      { skipTests: false, skipDirs: NO_SKIPPED_DIRS },
      files
    );
    if (!ok || files.length === 0) return null;
    for (const full of files) {
      outputPaths.push(toPosix(root, full));
    }
    outputPaths.push('dist/module-graph/webview.json');
  } else {
    throw new Error(`build-reuse: unknown build half "${String(half)}"`);
  }

  const sorted = [...new Set(outputPaths)].sort();
  const outputs = [];
  for (const rel of sorted) {
    const full = join(root, rel);
    if (!isRegularFileNoSymlink(full)) return null;
    const bytes = readFileSync(full);
    outputs.push({
      file: rel,
      digest: sha256Hex(bytes),
      bytes: bytes.length
    });
  }
  return outputs;
}

function outputsEqual(expected, actual) {
  if (!Array.isArray(expected) || !Array.isArray(actual)) return false;
  if (expected.length !== actual.length) return false;
  for (let i = 0; i < expected.length; i += 1) {
    const a = expected[i];
    const b = actual[i];
    if (
      !a ||
      !b ||
      a.file !== b.file ||
      a.digest !== b.digest ||
      a.bytes !== b.bytes
    ) {
      return false;
    }
  }
  return true;
}

function moduleGraphMatchesIdentity(half, root, identity) {
  const graphPath = join(root, 'dist', 'module-graph', `${half}.json`);
  if (!isRegularFileNoSymlink(graphPath)) return false;
  try {
    const graph = JSON.parse(readFileSync(graphPath, 'utf8'));
    // Vite sets `NODE_ENV=production` inside its own build runtime, so
    // `dist/module-graph/webview.json` records `mode: 'production'` even when
    // the caller invoked `build:webview` in development mode. Caller-level
    // `NODE_ENV` mode toggles are enforced via `stamp.identity.mode !== identity.mode`.
    const modeMatches =
      half === 'webview'
        ? graph?.build?.mode === identity.mode || graph?.build?.mode === 'production'
        : graph?.build?.mode === identity.mode;
    return (
      graph?.half === half &&
      graph?.build?.commit === identity.commit &&
      graph?.build?.dirty === identity.dirty &&
      modeMatches
    );
  } catch {
    return false;
  }
}

function defaultCheckMtimeFreshness(half, root) {
  const entry = buildFreshness(root).find((h) => h.half === half);
  return entry?.state === 'fresh';
}

export function stampFilePath(half, root = REPO_ROOT, stampDir = DEFAULT_STAMP_DIR) {
  if (half !== 'host' && half !== 'webview') {
    throw new Error(`build-reuse: unknown build half "${String(half)}"`);
  }
  const resolvedRoot = resolve(root);
  const target = resolve(resolvedRoot, stampDir, `${half}.json`);
  const distDir = resolve(resolvedRoot, 'dist');
  if (!isInside(resolvedRoot, target)) {
    throw new Error(`build-reuse: stamp path "${target}" escapes repository root`);
  }
  if (target === distDir || isInside(distDir, target)) {
    throw new Error(`build-reuse: stamp path "${target}" must live outside dist/`);
  }
  return target;
}

/**
 * Verify that `dirPath` (and every existing ancestor beneath `root`) contains no
 * symlink components and resolves inside canonical `root`.
 */
function ensureSafeStampDir(root, dirPath) {
  const canonicalRoot = realpathSync(resolve(root));
  mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  const canonicalDir = realpathSync(dirPath);
  if (!isInside(canonicalRoot, canonicalDir)) return false;
  const distDir = resolve(canonicalRoot, 'dist');
  if (canonicalDir === distDir || isInside(distDir, canonicalDir)) return false;
  return true;
}

/**
 * Evaluate whether `half` ('host' | 'webview') can safely reuse existing built
 * outputs without re-invoking the bundler. Always fails closed to rebuild.
 */
export function evaluateBuildReuse({
  half,
  root = REPO_ROOT,
  stampDir = DEFAULT_STAMP_DIR,
  readIdentity,
  env = process.env,
  checkMtimeFreshness = defaultCheckMtimeFreshness
}) {
  const resolveIdentity = readIdentity ?? ((opts) => defaultReadIdentityForRoot(root, opts?.env));
  const identity = resolveIdentity({ env });
  const inputDigest = computeBuildInputDigest(half, root);
  const stampPath = stampFilePath(half, root, stampDir);

  if (env?.[FORCE_REBUILD_ENV] === '1') {
    return { reuse: false, reason: 'force-rebuild', stampPath, inputDigest, identity };
  }
  if (!isValidIdentity(identity)) {
    return { reuse: false, reason: 'unknown-identity', stampPath, inputDigest, identity };
  }
  if (inputDigest === null) {
    return { reuse: false, reason: 'unscannable-inputs', stampPath, inputDigest, identity };
  }
  if (!existsSync(stampPath)) {
    return { reuse: false, reason: 'missing-stamp', stampPath, inputDigest, identity };
  }
  if (!isRegularFileNoSymlink(stampPath)) {
    return { reuse: false, reason: 'corrupt-stamp', stampPath, inputDigest, identity };
  }

  let stamp;
  try {
    stamp = JSON.parse(readFileSync(stampPath, 'utf8'));
  } catch {
    return { reuse: false, reason: 'corrupt-stamp', stampPath, inputDigest, identity };
  }

  if (
    !stamp ||
    stamp.stampVersion !== BUILD_STAMP_VERSION ||
    stamp.half !== half ||
    typeof stamp.inputDigest !== 'string' ||
    !isValidIdentity(stamp.identity) ||
    !Array.isArray(stamp.outputs)
  ) {
    return { reuse: false, reason: 'corrupt-stamp', stampPath, inputDigest, identity };
  }

  if (stamp.inputDigest !== inputDigest) {
    return { reuse: false, reason: 'inputs-changed', stampPath, inputDigest, identity };
  }
  if (stamp.identity.mode !== identity.mode) {
    return { reuse: false, reason: 'mode-changed', stampPath, inputDigest, identity };
  }
  if (stamp.identity.commit !== identity.commit) {
    return { reuse: false, reason: 'commit-changed', stampPath, inputDigest, identity };
  }
  if (stamp.identity.dirty !== identity.dirty) {
    return { reuse: false, reason: 'dirty-state-changed', stampPath, inputDigest, identity };
  }
  if (!moduleGraphMatchesIdentity(half, root, identity)) {
    return { reuse: false, reason: 'module-graph-mismatch', stampPath, inputDigest, identity };
  }

  const currentOutputs = snapshotBuildOutputs(half, root, identity.mode);
  if (currentOutputs === null || !outputsEqual(stamp.outputs, currentOutputs)) {
    return { reuse: false, reason: 'outputs-changed', stampPath, inputDigest, identity };
  }

  if (!checkMtimeFreshness(half, root)) {
    return { reuse: false, reason: 'mtime-stale', stampPath, inputDigest, identity };
  }

  return { reuse: true, reason: 'up-to-date', stampPath, inputDigest, identity };
}

/**
 * Atomically write a freshness stamp after a build completes cleanly.
 * Re-verifies current inputs and Git identity (when `readIdentity` or `verifyStable`
 * is active) so mid-build source/git drift never stamps mismatched outputs.
 * Returns `true` when written, or `false` if identity/inputs/outputs were not valid
 * or drifted during the build.
 */
export function writeBuildFreshnessStamp({
  half,
  root = REPO_ROOT,
  stampDir = DEFAULT_STAMP_DIR,
  inputDigest,
  identity,
  readIdentity,
  env = process.env,
  now = () => new Date().toISOString()
}) {
  if (!isValidIdentity(identity) || typeof inputDigest !== 'string' || inputDigest.length === 0) {
    return false;
  }

  // Re-verify inputs and identity post-build to eliminate build-time TOCTOU drift.
  const currentDigest = computeBuildInputDigest(half, root);
  if (currentDigest !== inputDigest) return false;
  if (readIdentity !== undefined) {
    const postIdentity = readIdentity({ env });
    if (
      !isValidIdentity(postIdentity) ||
      postIdentity.commit !== identity.commit ||
      postIdentity.dirty !== identity.dirty ||
      postIdentity.mode !== identity.mode
    ) {
      return false;
    }
  }

  const outputs = snapshotBuildOutputs(half, root, identity.mode);
  if (outputs === null) return false;

  const target = stampFilePath(half, root, stampDir);
  const dir = dirname(target);
  if (!ensureSafeStampDir(root, dir)) return false;
  if (existsSync(target) && !isRegularFileNoSymlink(target)) return false;

  const payload = {
    stampVersion: BUILD_STAMP_VERSION,
    half,
    inputDigest,
    identity: {
      commit: identity.commit,
      dirty: identity.dirty,
      mode: identity.mode
    },
    outputs,
    recordedAt: now()
  };

  const nonce = randomBytes(6).toString('hex');
  const tempPath = `${target}.${process.pid}.${nonce}.tmp`;
  writeFileSync(tempPath, `${JSON.stringify(payload, null, 2)}\n`, {
    encoding: 'utf8',
    flag: 'wx',
    mode: 0o600
  });
  try {
    renameSync(tempPath, target);
  } catch (err) {
    try {
      unlinkSync(tempPath);
    } catch {
      // Best-effort cleanup of temp file; preserve the original rename error.
    }
    throw err;
  }
  return true;
}
