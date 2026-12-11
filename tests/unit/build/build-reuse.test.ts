/**
 * FR-R9-06 (FR-008–FR-010, Contract 2) — Proves input-addressed build reuse
 * hits when source inputs, build mode (`NODE_ENV`), Git identity (commit +
 * dirty state), module graph, and outputs are unchanged, AND guarantees
 * fail-closed rebuild invalidation on any source, mode, commit, dirty-state,
 * unknown-identity, force-rebuild, corrupt-stamp, output-tamper, or mtime
 * change, with stamps stored strictly outside packaged `dist/`.
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

async function loadReuse() {
  return import('../../../scripts/build-reuse.mjs');
}

async function loadWebviewBuilder() {
  return import('../../../scripts/build-webview.mjs');
}

let reuse: Awaited<ReturnType<typeof loadReuse>>;
let webviewBuilder: Awaited<ReturnType<typeof loadWebviewBuilder>>;

const COMMIT_A = '2ba08b9cfb49c9d1f7f042806e433b6ba4f3bd92';
const COMMIT_B = '75508cd5d5f8403642529cb83d7e722065dabf54';
const SOURCE_TIME = 1_700_000_000;
const BUILD_TIME = SOURCE_TIME + 10;

const HOST_BUNDLES = [
  'dist/extension.js',
  'dist/acp-stdio-bridge.js',
  'dist/run-snapshot.worker.js',
  'dist/accounting-query.worker.js',
  'dist/result-operator.worker.js',
  'dist/sqlite-integrity.worker.js'
] as const;

let root: string;

function writeFixtureFile(relPath: string, content: string, mtimeSec = SOURCE_TIME): void {
  const full = join(root, relPath);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, 'utf8');
  utimesSync(full, mtimeSec, mtimeSec);
}

function writeHostOutputs(identity: { commit: string; dirty: boolean; mode: 'development' | 'production' }): void {
  for (const bundle of HOST_BUNDLES) {
    writeFixtureFile(bundle, `// ${bundle} ${identity.mode}\n`, BUILD_TIME);
    if (identity.mode === 'development') {
      writeFixtureFile(`${bundle}.map`, '{"version":3}\n', BUILD_TIME);
    }
  }
  writeFixtureFile(
    'dist/module-graph/host.json',
    JSON.stringify({ moduleGraphVersion: 1, half: 'host', build: identity }),
    BUILD_TIME
  );
}

function writeWebviewOutputs(identity: { commit: string; dirty: boolean; mode: 'development' | 'production' }): void {
  writeFixtureFile('dist/webview/index.js', `// webview ${identity.mode}\n`, BUILD_TIME);
  writeFixtureFile('dist/webview/dashboard.js', `// dashboard ${identity.mode}\n`, BUILD_TIME);
  writeFixtureFile(
    'dist/module-graph/webview.json',
    JSON.stringify({ moduleGraphVersion: 1, half: 'webview', build: identity }),
    BUILD_TIME
  );
}

beforeAll(async () => {
  reuse = await loadReuse();
  webviewBuilder = await loadWebviewBuilder();
});

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'schegent-build-reuse-'));
  writeFixtureFile('src/extension.ts', 'export const version = 1;\n', SOURCE_TIME);
  writeFixtureFile('src/contracts/snapshot-bounds.ts', 'export const SHARED = 1;\n', SOURCE_TIME);
  writeFixtureFile('esbuild.config.mjs', 'export default {};\n', SOURCE_TIME);
  writeFixtureFile('package.json', '{"name":"fixture"}\n', SOURCE_TIME);
  writeFixtureFile('webview-ui/src/App.svelte', '<main>v1</main>\n', SOURCE_TIME);
  writeFixtureFile('webview-ui/src/dashboard/routes.test.ts', 'export const testOnly = 1;\n', SOURCE_TIME);
  writeFixtureFile('webview-ui/index.html', '<html></html>\n', SOURCE_TIME);
  writeFixtureFile('webview-ui/vite.config.ts', 'export default {};\n', SOURCE_TIME);
  writeFixtureFile('webview-ui/package.json', '{"name":"fixture-ui"}\n', SOURCE_TIME);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('FR-R9-06 — input-addressed build reuse and invalidation', () => {
  it('reuses host outputs on identical inputs, mode, and Git identity while keeping stamps outside dist/', () => {
    const id = { commit: COMMIT_A, dirty: false, mode: 'development' as const };
    writeHostOutputs(id);

    const first = reuse.evaluateBuildReuse({
      half: 'host',
      root,
      readIdentity: () => id,
      env: {}
    });
    expect(first.reuse).toBe(false);
    expect(first.reason).toBe('missing-stamp');

    const wrote = reuse.writeBuildFreshnessStamp({
      half: 'host',
      root,
      inputDigest: first.inputDigest,
      identity: id
    });
    expect(wrote).toBe(true);
    expect(existsSync(join(root, '.tmp/build-freshness/host.json'))).toBe(true);
    expect(existsSync(join(root, 'dist/.host-build-freshness.json'))).toBe(false);

    const second = reuse.evaluateBuildReuse({
      half: 'host',
      root,
      readIdentity: () => id,
      env: {}
    });
    expect(second.reuse).toBe(true);
    expect(second.reason).toBe('up-to-date');
  });

  it('invalidates host reuse on source edit, build mode toggle, commit change, and clean-to-dirty change', () => {
    const cleanDev = { commit: COMMIT_A, dirty: false, mode: 'development' as const };
    writeHostOutputs(cleanDev);
    const initial = reuse.evaluateBuildReuse({ half: 'host', root, readIdentity: () => cleanDev, env: {} });
    reuse.writeBuildFreshnessStamp({ half: 'host', root, inputDigest: initial.inputDigest, identity: cleanDev });

    // 1. Build mode change (development -> production).
    const prod = reuse.evaluateBuildReuse({
      half: 'host',
      root,
      readIdentity: () => ({ ...cleanDev, mode: 'production' }),
      env: { NODE_ENV: 'production' }
    });
    expect(prod.reuse).toBe(false);
    expect(prod.reason).toBe('mode-changed');

    // 2. Git commit change.
    const commitChanged = reuse.evaluateBuildReuse({
      half: 'host',
      root,
      readIdentity: () => ({ ...cleanDev, commit: COMMIT_B }),
      env: {}
    });
    expect(commitChanged.reuse).toBe(false);
    expect(commitChanged.reason).toBe('commit-changed');

    // 3. Clean -> dirty transition with identical HEAD and source bytes.
    const dirtyChanged = reuse.evaluateBuildReuse({
      half: 'host',
      root,
      readIdentity: () => ({ ...cleanDev, dirty: true }),
      env: {}
    });
    expect(dirtyChanged.reuse).toBe(false);
    expect(dirtyChanged.reason).toBe('dirty-state-changed');

    // 4. Source input modification.
    writeFixtureFile('src/extension.ts', 'export const version = 2;\n', SOURCE_TIME);
    const sourceChanged = reuse.evaluateBuildReuse({
      half: 'host',
      root,
      readIdentity: () => cleanDev,
      env: {}
    });
    expect(sourceChanged.reuse).toBe(false);
    expect(sourceChanged.reason).toBe('inputs-changed');
  });

  it('fails closed on unknown Git identity, force-rebuild env, corrupt stamp, tampered outputs, module-graph drift, and stale mtime', () => {
    const id = { commit: COMMIT_A, dirty: false, mode: 'development' as const };
    writeHostOutputs(id);
    const initial = reuse.evaluateBuildReuse({ half: 'host', root, readIdentity: () => id, env: {} });
    reuse.writeBuildFreshnessStamp({ half: 'host', root, inputDigest: initial.inputDigest, identity: id });

    expect(
      reuse.evaluateBuildReuse({
        half: 'host',
        root,
        readIdentity: () => ({ commit: 'unknown', dirty: 'unknown', mode: 'development' }),
        env: {}
      }).reason
    ).toBe('unknown-identity');

    expect(
      reuse.evaluateBuildReuse({
        half: 'host',
        root,
        readIdentity: () => id,
        env: { SCHEGENT_FORCE_REBUILD: '1' }
      }).reason
    ).toBe('force-rebuild');

    expect(
      reuse.evaluateBuildReuse({
        half: 'host',
        root,
        readIdentity: () => id,
        env: {},
        checkMtimeFreshness: () => false
      }).reason
    ).toBe('mtime-stale');

    // Tamper one output bundle.
    writeFixtureFile('dist/acp-stdio-bridge.js', '// tampered\n', BUILD_TIME);
    expect(
      reuse.evaluateBuildReuse({ half: 'host', root, readIdentity: () => id, env: {} }).reason
    ).toBe('outputs-changed');

    // Restore output, mismatch module graph identity.
    writeHostOutputs(id);
    writeFixtureFile(
      'dist/module-graph/host.json',
      JSON.stringify({ moduleGraphVersion: 1, half: 'host', build: { ...id, dirty: true } }),
      BUILD_TIME
    );
    expect(
      reuse.evaluateBuildReuse({ half: 'host', root, readIdentity: () => id, env: {} }).reason
    ).toBe('module-graph-mismatch');

    // Corrupt stamp JSON.
    writeHostOutputs(id);
    writeFixtureFile('.tmp/build-freshness/host.json', '{not-json', BUILD_TIME);
    expect(
      reuse.evaluateBuildReuse({ half: 'host', root, readIdentity: () => id, env: {} }).reason
    ).toBe('corrupt-stamp');
  });

  it('reuses webview builds on identical inputs (ignoring test-file edits) and rebuilds on shared contract or webview edits', () => {
    const id = { commit: COMMIT_A, dirty: false, mode: 'development' as const };
    let viteInvocations = 0;

    const runOnce = (env: Record<string, string | undefined> = {}) =>
      webviewBuilder.runWebviewBuild({
        root,
        env,
        evaluate: (opts) =>
          reuse.evaluateBuildReuse({
            ...opts,
            readIdentity: () => ({
              ...id,
              mode: env.NODE_ENV === 'production' ? 'production' : 'development'
            })
          }),
        runVite: () => {
          viteInvocations += 1;
          writeWebviewOutputs({
            ...id,
            mode: env.NODE_ENV === 'production' ? 'production' : 'development'
          });
          return 0;
        }
      });

    // First build invokes Vite.
    const r1 = runOnce();
    expect(r1).toEqual({ status: 0, reused: false, reason: 'missing-stamp' });
    expect(viteInvocations).toBe(1);

    // Second build with identical state reuses without invoking Vite.
    const r2 = runOnce();
    expect(r2).toEqual({ status: 0, reused: true, reason: 'up-to-date' });
    expect(viteInvocations).toBe(1);

    // Editing a webview unit test does not invalidate the bundle.
    writeFixtureFile('webview-ui/src/dashboard/routes.test.ts', 'export const testOnly = 2;\n', BUILD_TIME + 5);
    const r3 = runOnce();
    expect(r3).toEqual({ status: 0, reused: true, reason: 'up-to-date' });
    expect(viteInvocations).toBe(1);

    // Editing a shared contract under src/contracts/ invalidates and rebuilds webview.
    writeFixtureFile('src/contracts/snapshot-bounds.ts', 'export const SHARED = 2;\n', SOURCE_TIME);
    const r4 = runOnce();
    expect(r4).toEqual({ status: 0, reused: false, reason: 'inputs-changed' });
    expect(viteInvocations).toBe(2);

    // Switching NODE_ENV to production invalidates and rebuilds.
    const r5 = runOnce({ NODE_ENV: 'production' });
    expect(r5).toEqual({ status: 0, reused: false, reason: 'mode-changed' });
    expect(viteInvocations).toBe(3);

    // Adding an unexpected output file under dist/webview/ invalidates.
    writeFixtureFile('dist/webview/extra.js', '// stray\n', BUILD_TIME);
    const r6 = runOnce({ NODE_ENV: 'production' });
    expect(r6).toEqual({ status: 0, reused: false, reason: 'outputs-changed' });
    expect(viteInvocations).toBe(4);
  });

  it('invalidates webview reuse on transitive src/config/settings-schema.ts edits and rejects symlinks, stray SKIPPED_DIRS under dist/webview, empty primary dir, stamp escapes, and mid-build TOCTOU', () => {
    const id = { commit: COMMIT_A, dirty: false, mode: 'development' as const };
    writeFixtureFile('src/config/settings-schema.ts', 'export const SETTINGS_SCHEMA = { v: 1 };\n', SOURCE_TIME);
    writeWebviewOutputs(id);
    const initial = reuse.evaluateBuildReuse({ half: 'webview', root, readIdentity: () => id, env: {} });
    expect(
      reuse.writeBuildFreshnessStamp({
        half: 'webview',
        root,
        inputDigest: initial.inputDigest,
        identity: id,
        readIdentity: () => id
      })
    ).toBe(true);

    // Editing `src/config/settings-schema.ts` (bundled into SettingsSurface) MUST invalidate webview.
    writeFixtureFile('src/config/settings-schema.ts', 'export const SETTINGS_SCHEMA = { v: 2 };\n', SOURCE_TIME);
    expect(
      reuse.evaluateBuildReuse({ half: 'webview', root, readIdentity: () => id, env: {} }).reason
    ).toBe('inputs-changed');

    // Re-stamp cleanly, then place a stray file inside `dist/webview/out/` (a SOURCE_SKIPPED_DIRS name).
    const restamped = reuse.evaluateBuildReuse({ half: 'webview', root, readIdentity: () => id, env: {} });
    reuse.writeBuildFreshnessStamp({ half: 'webview', root, inputDigest: restamped.inputDigest, identity: id });
    writeFixtureFile('dist/webview/out/payload.js', '// stray under out/\n', BUILD_TIME);
    expect(
      reuse.evaluateBuildReuse({ half: 'webview', root, readIdentity: () => id, env: {} }).reason
    ).toBe('outputs-changed');

    // Remove stray dir and place a symlink inside `dist/webview/`.
    rmSync(join(root, 'dist/webview/out'), { recursive: true, force: true });
    symlinkSync(join(root, 'package.json'), join(root, 'dist/webview/link.js'));
    expect(
      reuse.evaluateBuildReuse({ half: 'webview', root, readIdentity: () => id, env: {} }).reason
    ).toBe('outputs-changed');
    rmSync(join(root, 'dist/webview/link.js'));

    // Mid-build TOCTOU: mutating a source file after computing inputDigest refuses to write stamp.
    const pre = reuse.evaluateBuildReuse({ half: 'webview', root, readIdentity: () => id, env: {} });
    writeFixtureFile('src/config/settings-schema.ts', 'export const SETTINGS_SCHEMA = { v: 3 };\n', SOURCE_TIME);
    expect(
      reuse.writeBuildFreshnessStamp({
        half: 'webview',
        root,
        inputDigest: pre.inputDigest,
        identity: id,
        readIdentity: () => id
      })
    ).toBe(false);

    // Stamp path containment: cannot escape root or target dist/.
    expect(() => reuse.stampFilePath('host', root, '../outside')).toThrow(/escapes repository root/);
    expect(() => reuse.stampFilePath('host', root, 'dist/stamps')).toThrow(/outside dist/);

    // Symlinked source file under src/ fails closed (`unscannable-inputs`).
    const symlinkedSource = join(root, 'src', 'linked-input.ts');
    symlinkSync(join(root, 'package.json'), symlinkedSource);
    expect(
      reuse.evaluateBuildReuse({ half: 'host', root, readIdentity: () => id, env: {} }).reason
    ).toBe('unscannable-inputs');
    rmSync(symlinkedSource);

    // Empty primary source directory (`webview-ui/src`) fails closed even while `src/` has files.
    rmSync(join(root, 'webview-ui/src/App.svelte'));
    expect(reuse.computeBuildInputDigest('webview', root)).toBeNull();
  });
});
