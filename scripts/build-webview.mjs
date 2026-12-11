#!/usr/bin/env node
/**
 * FR-R9-06 (FR-008–FR-010, Contract 2) — Webview build entrypoint with
 * input-addressed, mode-aware, and Git-identity-aware reuse.
 *
 * Invoked by `webview-ui/package.json` (`"build": "node ../scripts/build-webview.mjs"`),
 * keeping root `package.json`'s `build:webview` command verbatim while skipping
 * redundant Vite compilations when inputs, build mode, Git identity, and
 * `dist/webview/` outputs are completely unchanged.
 */
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readBuildIdentity } from './build-identity.mjs';
import { evaluateBuildReuse, writeBuildFreshnessStamp } from './build-reuse.mjs';
import { invokedAsScript } from './invoked-as-script.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export function runWebviewBuild({
  root = REPO_ROOT,
  env = process.env,
  readIdentity,
  evaluate = evaluateBuildReuse,
  writeStamp = writeBuildFreshnessStamp,
  runVite
} = {}) {
  const verdict = evaluate({
    half: 'webview',
    root,
    env,
    ...(readIdentity !== undefined ? { readIdentity } : {})
  });
  if (verdict.reuse) {
    const shortCommit = verdict.identity.commit.slice(0, 8);
    const treeTag = verdict.identity.dirty ? 'dirty' : 'clean';
    console.log(
      `[build:webview] up to date (reused ${shortCommit} ${verdict.identity.mode} ${treeTag})`
    );
    return { status: 0, reused: true, reason: verdict.reason };
  }

  const execVite =
    runVite ??
    (() => {
      const viteBin = join(root, 'webview-ui', 'node_modules', 'vite', 'bin', 'vite.js');
      const result = spawnSync(process.execPath, [viteBin, 'build'], {
        cwd: join(root, 'webview-ui'),
        stdio: 'inherit',
        shell: false,
        env
      });
      if (result.error) throw result.error;
      return result.status ?? 1;
    });

  const status = execVite();
  if (status !== 0) {
    return { status, reused: false, reason: verdict.reason };
  }

  writeStamp({
    half: 'webview',
    root,
    inputDigest: verdict.inputDigest,
    identity: verdict.identity,
    readIdentity: readIdentity ?? (resolve(root) === REPO_ROOT ? (opts) => readBuildIdentity(opts) : undefined),
    env
  });
  return { status: 0, reused: false, reason: verdict.reason };
}

if (invokedAsScript(import.meta.url)) {
  const outcome = runWebviewBuild({ root: REPO_ROOT, env: process.env });
  if (outcome.status !== 0) process.exit(outcome.status);
}
