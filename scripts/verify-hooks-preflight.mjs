#!/usr/bin/env node
// FR-R9-05 (FR-001, FR-002) — independently runnable local hook preflight command.
//
// In a paired nested workspace, delegates read-only to `<workspace>/scripts/hooks-preflight.sh`,
// proving disabled hooks in either repository are detected even when `pre-push` never executes.
// In a standalone `repo/` clone (no parent planning envelope), checks `repo/`'s own
// `core.hooksPath` and `scripts/hooks/pre-commit` read-only with the same status words and exit
// codes while reporting the workspace as absent.
import { spawnSync } from 'node:child_process';
import { accessSync, constants, existsSync, lstatSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { invokedAsScript } from './invoked-as-script.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const EXPECTED_HOOKS_PATH = 'scripts/hooks';
const REPO_HOOKS = Object.freeze(['pre-commit']);
const BYPASS_LINE =
  'hooks-preflight: hooks are local and opt-in; git commit/push --no-verify bypasses them, and nothing installs them for you.';
const ADVICE_LINE =
  '  advice: a custom hooks path is set; merge the tracked hooks into it rather than overwriting it';
const USAGE =
  'usage: node scripts/verify-hooks-preflight.mjs [--workspace <dir>] [--repo <dir>]';

/**
 * Parse CLI arguments (`--workspace <dir>`, `--repo <dir>`).
 * Returns `{ ok: true, workspace, repo }` or `{ ok: false, error }`.
 */
export function parseHooksPreflightArgs(argv) {
  let workspace = null;
  let repo = null;
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (flag === '--workspace') {
      if (value === undefined || value.length === 0 || value.startsWith('--')) {
        return { ok: false, error: USAGE };
      }
      workspace = resolve(value);
      index += 1;
      continue;
    }
    if (flag === '--repo') {
      if (value === undefined || value.length === 0 || value.startsWith('--')) {
        return { ok: false, error: USAGE };
      }
      repo = resolve(value);
      index += 1;
      continue;
    }
    return { ok: false, error: USAGE };
  }
  return { ok: true, workspace, repo };
}

function physicalPath(target) {
  try {
    return realpathSync(target);
  } catch {
    // Target does not exist or cannot be resolved; preserve normalized path for comparison.
    return resolve(target);
  }
}

function isContainedWorkspaceScript(workspaceDir, scriptPath) {
  try {
    const scriptsDir = join(workspaceDir, 'scripts');
    if (!lstatSync(workspaceDir).isDirectory()) return false;
    if (!lstatSync(scriptsDir).isDirectory()) return false;
    if (!lstatSync(scriptPath).isFile()) return false;
    const realWorkspace = realpathSync(workspaceDir);
    const realScript = realpathSync(scriptPath);
    return realScript === join(realWorkspace, 'scripts', 'hooks-preflight.sh');
  } catch {
    // Missing, unreadable, or symlink-escaping paths are never delegated.
    return false;
  }
}

function isTrustedAutoWorkspace(candidateWorkspace, { spawn, env }) {
  try {
    const stats = lstatSync(candidateWorkspace);
    if (!stats.isDirectory()) return false;
    // Never auto-delegate to a world-writable shared directory such as /tmp or /var/tmp.
    if (process.platform !== 'win32' && (stats.mode & 0o002) !== 0) return false;
  } catch {
    // Unreadable candidate parent directory cannot be a trusted workspace.
    return false;
  }
  const topResult = spawn('git', ['-C', candidateWorkspace, 'rev-parse', '--show-toplevel'], {
    encoding: 'utf8',
    env: gitEnv(env),
    stdio: ['ignore', 'pipe', 'pipe']
  });
  if (topResult.status !== 0) return false;
  const top = (topResult.stdout ?? '').trim();
  return top.length > 0 && physicalPath(top) === physicalPath(candidateWorkspace);
}

function hookState(filePath) {
  if (!existsSync(filePath)) return 'missing';
  try {
    if (!statSync(filePath).isFile()) return 'not-executable';
    accessSync(filePath, constants.X_OK);
    return 'present';
  } catch {
    // Existing non-file or non-executable entry cannot be invoked by Git as a hook.
    return 'not-executable';
  }
}

function gitEnv(baseEnv) {
  return { ...baseEnv, GIT_OPTIONAL_LOCKS: '0' };
}

/**
 * Read-only fallback for standalone `repo/` clones where no parent workspace exists.
 */
export function inspectStandaloneRepoHooks(repoDir, { spawn = spawnSync, env = process.env } = {}) {
  const lines = [`hooks-preflight: repo ${repoDir}`];
  let anyAttention = false;
  let anyUnreadable = false;
  const runGit = (args) =>
    spawn('git', ['-C', repoDir, ...args], {
      encoding: 'utf8',
      env: gitEnv(env),
      stdio: ['ignore', 'pipe', 'pipe']
    });

  const topResult = runGit(['rev-parse', '--show-toplevel']);
  let top = topResult.status === 0 ? (topResult.stdout ?? '').trim() : '';
  if (top.length > 0 && physicalPath(top) !== physicalPath(repoDir)) {
    top = '';
  }

  let status;
  if (top.length === 0) {
    lines.push('  core.hooksPath: <could-not-read>');
    status = 'could-not-read';
    top = repoDir;
  } else {
    const cfg = runGit(['config', '--get', '--type=path', 'core.hooksPath']);
    if (cfg.status === 0) {
      const shown = (cfg.stdout ?? '').trim();
      const resolved = isAbsolute(shown) ? shown : join(top, shown);
      const expected = physicalPath(join(top, EXPECTED_HOOKS_PATH));
      status = physicalPath(resolved) === expected ? 'active' : 'custom';
      lines.push(`  core.hooksPath: ${shown}`);
    } else if (cfg.status === 1) {
      status = 'inactive';
      lines.push('  core.hooksPath: <unset>');
    } else {
      status = 'could-not-read';
      lines.push('  core.hooksPath: <could-not-read>');
    }
  }

  lines.push(`  status: ${status}`);
  if (status === 'could-not-read') anyUnreadable = true;
  if (status === 'inactive' || status === 'custom') anyAttention = true;

  for (const hook of REPO_HOOKS) {
    const state = hookState(join(top, EXPECTED_HOOKS_PATH, hook));
    lines.push(`  hook ${hook}: ${state}`);
    if (state !== 'present') anyAttention = true;
  }

  lines.push(`  activate: git -C ${repoDir} config core.hooksPath ${EXPECTED_HOOKS_PATH}`);
  if (status === 'custom') {
    lines.push(ADVICE_LINE);
  }

  lines.push('hooks-preflight: workspace <absent (standalone clone)>');
  lines.push('  status: absent');
  lines.push(BYPASS_LINE);

  let exitCode = 0;
  let resultWord = 'ok';
  if (anyUnreadable) {
    exitCode = 2;
    resultWord = 'could-not-read';
  } else if (anyAttention) {
    exitCode = 1;
    resultWord = 'attention';
  }
  lines.push(`hooks-preflight: result ${resultWord}`);

  return {
    layout: 'standalone',
    exitCode,
    delegatedScript: null,
    stdout: `${lines.join('\n')}\n`,
    stderr: ''
  };
}

/**
 * Run local hook preflight across nested or standalone layouts without mutating Git state.
 */
export function runHooksPreflight({
  repoDir = REPO_ROOT,
  workspaceDir = null,
  spawn = spawnSync,
  env = process.env
} = {}) {
  const resolvedRepo = resolve(repoDir);
  const explicitWorkspace = workspaceDir !== null && workspaceDir !== undefined;
  const candidateWorkspace = explicitWorkspace
    ? resolve(workspaceDir)
    : resolve(resolvedRepo, '..');
  const scriptPath = join(candidateWorkspace, 'scripts', 'hooks-preflight.sh');

  const scriptContained = isContainedWorkspaceScript(candidateWorkspace, scriptPath);
  const canDelegate =
    scriptContained && (explicitWorkspace || isTrustedAutoWorkspace(candidateWorkspace, { spawn, env }));

  if (canDelegate) {
    const res = spawn(
      'bash',
      [scriptPath, '--workspace', candidateWorkspace, '--repo', resolvedRepo],
      {
        encoding: 'utf8',
        env: gitEnv(env),
        stdio: ['ignore', 'pipe', 'pipe']
      }
    );
    const exitCode =
      res.status === 0 || res.status === 1 || res.status === 2 ? res.status : 2;
    const stderr =
      res.error !== undefined
        ? `hooks-preflight: failed to execute ${scriptPath}: ${res.error.message}\n`
        : (res.stderr ?? '');
    return {
      layout: 'nested',
      exitCode,
      delegatedScript: scriptPath,
      stdout: res.stdout ?? '',
      stderr
    };
  }

  if (explicitWorkspace) {
    return {
      layout: 'nested',
      exitCode: 2,
      delegatedScript: null,
      stdout: '',
      stderr: `hooks-preflight: missing workspace preflight script at ${scriptPath}\n`
    };
  }

  return inspectStandaloneRepoHooks(resolvedRepo, { spawn, env });
}

function main(argv) {
  const parsed = parseHooksPreflightArgs(argv);
  if (!parsed.ok) {
    process.stderr.write(`${parsed.error}\n`);
    return 2;
  }
  const result = runHooksPreflight({
    repoDir: parsed.repo ?? REPO_ROOT,
    workspaceDir: parsed.workspace
  });
  if (result.stdout.length > 0) process.stdout.write(result.stdout);
  if (result.stderr.length > 0) process.stderr.write(result.stderr);
  return result.exitCode;
}

if (invokedAsScript(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
