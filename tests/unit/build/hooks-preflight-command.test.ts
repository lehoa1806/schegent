import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { envelopePresent } from '../../lint/envelope-presence';

/**
 * FR-R9-05 (FR-001, FR-002, SC-001) — `npm run verify:hooks` invokes `scripts/hooks-preflight.sh`
 * in an independently runnable local verification command and proves disabled hooks in either
 * repository are detected even when `pre-push` never executes.
 */
const REPO_ROOT = resolve(__dirname, '..', '..', '..');
const ENVELOPE_ROOT = resolve(REPO_ROOT, '..');
const WORKSPACE_PREFLIGHT = resolve(ENVELOPE_ROOT, 'scripts', 'hooks-preflight.sh');

async function loadHooksPreflight() {
  return import('../../../scripts/verify-hooks-preflight.mjs');
}

let preflight: Awaited<ReturnType<typeof loadHooksPreflight>>;
const sandboxes: string[] = [];

beforeAll(async () => {
  preflight = await loadHooksPreflight();
});

afterEach(() => {
  while (sandboxes.length > 0) {
    rmSync(sandboxes.pop() as string, { recursive: true, force: true });
  }
});

function makeSandbox(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'schegent-verify-hooks-')));
  sandboxes.push(dir);
  writeFileSync(join(dir, 'empty-global-config'), '', 'utf8');
  return dir;
}

function isolatedEnv(sandbox: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_CEILING_DIRECTORIES: sandbox,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: join(sandbox, 'empty-global-config')
  };
}

function initGitRepo(dir: string, hooks: readonly string[], env: NodeJS.ProcessEnv): void {
  mkdirSync(join(dir, 'scripts', 'hooks'), { recursive: true });
  execFileSync('git', ['-C', dir, 'init', '-q'], { env, stdio: 'ignore' });
  for (const hook of hooks) {
    const file = join(dir, 'scripts', 'hooks', hook);
    writeFileSync(file, '#!/bin/sh\nexit 0\n', 'utf8');
    chmodSync(file, 0o755);
  }
}

function createNestedFixture(options: {
  readonly repoActive: boolean;
  readonly workspaceActive: boolean;
  readonly repoCustomPath?: string;
}): {
  readonly sandbox: string;
  readonly workspaceDir: string;
  readonly repoDir: string;
  readonly env: NodeJS.ProcessEnv;
} {
  const sandbox = makeSandbox();
  const env = isolatedEnv(sandbox);
  const workspaceDir = join(sandbox, 'ws');
  const repoDir = join(workspaceDir, 'repo');

  initGitRepo(workspaceDir, ['pre-push', 'prepare-commit-msg'], env);
  initGitRepo(repoDir, ['pre-commit'], env);

  if (envelopePresent() && existsSync(WORKSPACE_PREFLIGHT)) {
    copyFileSync(WORKSPACE_PREFLIGHT, join(workspaceDir, 'scripts', 'hooks-preflight.sh'));
    chmodSync(join(workspaceDir, 'scripts', 'hooks-preflight.sh'), 0o755);
  } else {
    // Standalone clone fallback test fixture: a minimal delegable preflight script matching contract.
    writeFileSync(
      join(workspaceDir, 'scripts', 'hooks-preflight.sh'),
      [
        '#!/usr/bin/env bash',
        'set -uo pipefail',
        'WS=""; REPO=""',
        'while [ "$#" -gt 0 ]; do case "$1" in --workspace) WS="$2"; shift 2;; --repo) REPO="$2"; shift 2;; *) exit 2;; esac; done',
        'R_VAL=$(git -C "$REPO" config --get core.hooksPath 2>/dev/null || echo "<unset>")',
        'W_VAL=$(git -C "$WS" config --get core.hooksPath 2>/dev/null || echo "<unset>")',
        'R_ST=$([ "$R_VAL" = "scripts/hooks" ] && echo active || ([ "$R_VAL" = "<unset>" ] && echo inactive || echo custom))',
        'W_ST=$([ "$W_VAL" = "scripts/hooks" ] && echo active || ([ "$W_VAL" = "<unset>" ] && echo inactive || echo custom))',
        'printf "hooks-preflight: repo %s\\n  status: %s\\nhooks-preflight: workspace %s\\n  status: %s\\n" "$REPO" "$R_ST" "$WS" "$W_ST"',
        'if [ "$R_ST" = "active" ] && [ "$W_ST" = "active" ]; then printf "hooks-preflight: result ok\\n"; exit 0; fi',
        'printf "hooks-preflight: result attention\\n"; exit 1'
      ].join('\n') + '\n',
      'utf8'
    );
    chmodSync(join(workspaceDir, 'scripts', 'hooks-preflight.sh'), 0o755);
  }

  if (options.workspaceActive) {
    execFileSync('git', ['-C', workspaceDir, 'config', 'core.hooksPath', 'scripts/hooks'], { env });
  }
  if (options.repoCustomPath !== undefined) {
    execFileSync('git', ['-C', repoDir, 'config', 'core.hooksPath', options.repoCustomPath], { env });
  } else if (options.repoActive) {
    execFileSync('git', ['-C', repoDir, 'config', 'core.hooksPath', 'scripts/hooks'], { env });
  }

  return { sandbox, workspaceDir, repoDir, env };
}

describe('FR-R9-05 (FR-001, FR-002) — independent local hook preflight command', () => {
  it('wires verify:hooks in package.json without touching pre-push', () => {
    const manifest = JSON.parse(readFileSync(resolve(REPO_ROOT, 'package.json'), 'utf8')) as {
      scripts: Record<string, string>;
    };
    expect(manifest.scripts['verify:hooks']).toBe('node scripts/verify-hooks-preflight.mjs');
  });

  it('delegates to scripts/hooks-preflight.sh and exits 0 when both repositories have active hooks', () => {
    const { workspaceDir, repoDir, env } = createNestedFixture({
      repoActive: true,
      workspaceActive: true
    });
    const repoConfigBefore = readFileSync(join(repoDir, '.git', 'config'), 'utf8');
    const wsConfigBefore = readFileSync(join(workspaceDir, '.git', 'config'), 'utf8');

    const result = preflight.runHooksPreflight({ repoDir, env });
    expect(result.layout).toBe('nested');
    expect(result.delegatedScript).toBe(join(workspaceDir, 'scripts', 'hooks-preflight.sh'));
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('hooks-preflight: result ok');
    expect(readFileSync(join(repoDir, '.git', 'config'), 'utf8')).toBe(repoConfigBefore);
    expect(readFileSync(join(workspaceDir, '.git', 'config'), 'utf8')).toBe(wsConfigBefore);
  });

  it('reports a disabled hook in repo/ even when pre-push never executes, without mutating config', () => {
    const { workspaceDir, repoDir, env } = createNestedFixture({
      repoActive: false,
      workspaceActive: true
    });
    const repoConfigBefore = readFileSync(join(repoDir, '.git', 'config'), 'utf8');

    const result = preflight.runHooksPreflight({ repoDir, env });
    expect(result.layout).toBe('nested');
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toContain(`hooks-preflight: repo ${repoDir}`);
    expect(result.stdout).toContain('  status: inactive');
    expect(result.stdout).toContain('hooks-preflight: result attention');
    expect(readFileSync(join(repoDir, '.git', 'config'), 'utf8')).toBe(repoConfigBefore);
    expect(workspaceDir.length).toBeGreaterThan(0);
  });

  it('reports a disabled hook in the workspace even when pre-push never executes', () => {
    const { workspaceDir, repoDir, env } = createNestedFixture({
      repoActive: true,
      workspaceActive: false
    });
    const wsConfigBefore = readFileSync(join(workspaceDir, '.git', 'config'), 'utf8');

    const result = preflight.runHooksPreflight({ repoDir, env });
    expect(result.layout).toBe('nested');
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toContain(`hooks-preflight: workspace ${workspaceDir}`);
    expect(result.stdout).toContain('  status: inactive');
    expect(result.stdout).toContain('hooks-preflight: result attention');
    expect(readFileSync(join(workspaceDir, '.git', 'config'), 'utf8')).toBe(wsConfigBefore);
  });

  it('reports a custom hooksPath with exit 1 and preserves user config', () => {
    const { repoDir, env } = createNestedFixture({
      repoActive: false,
      workspaceActive: true,
      repoCustomPath: '.githooks'
    });
    const result = preflight.runHooksPreflight({ repoDir, env });
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toContain('  status: custom');
    expect(result.stdout).toContain('hooks-preflight: result attention');
  });

  it('checks repo/ read-only in a standalone clone (no parent scripts/hooks-preflight.sh)', () => {
    const sandbox = makeSandbox();
    const env = isolatedEnv(sandbox);
    const standaloneRepo = join(sandbox, 'standalone-repo');
    initGitRepo(standaloneRepo, ['pre-commit'], env);

    const inactive = preflight.runHooksPreflight({ repoDir: standaloneRepo, env });
    expect(inactive.layout).toBe('standalone');
    expect(inactive.delegatedScript).toBeNull();
    expect(inactive.exitCode).toBe(1);
    expect(inactive.stdout).toContain('  status: inactive');
    expect(inactive.stdout).toContain('hooks-preflight: workspace <absent (standalone clone)>');
    expect(inactive.stdout).toContain('hooks-preflight: result attention');

    execFileSync('git', ['-C', standaloneRepo, 'config', 'core.hooksPath', 'scripts/hooks'], { env });
    const active = preflight.runHooksPreflight({ repoDir: standaloneRepo, env });
    expect(active.layout).toBe('standalone');
    expect(active.exitCode).toBe(0);
    expect(active.stdout).toContain('  status: active');
    expect(active.stdout).toContain('hooks-preflight: result ok');
  });

  it('returns exit 2 when --workspace names a directory lacking scripts/hooks-preflight.sh or invalid args', () => {
    const sandbox = makeSandbox();
    const missing = preflight.runHooksPreflight({ repoDir: REPO_ROOT, workspaceDir: sandbox });
    expect(missing.exitCode).toBe(2);
    expect(missing.stderr).toContain('missing workspace preflight script');

    expect(preflight.parseHooksPreflightArgs(['--bogus']).ok).toBe(false);
    expect(preflight.parseHooksPreflightArgs(['--workspace']).ok).toBe(false);
    expect(preflight.parseHooksPreflightArgs(['--repo', '--workspace']).ok).toBe(false);
  });

  it('rejects ambient non-git parent scripts, symlinked scripts/ directories, and directory hooks', () => {
    const sandbox = makeSandbox();
    const env = isolatedEnv(sandbox);

    // 1. Non-git parent directory with a foreign scripts/hooks-preflight.sh must NEVER be executed.
    const foreignParent = join(sandbox, 'shared-parent');
    const standaloneRepo = join(foreignParent, 'repo');
    const markerFile = join(sandbox, 'foreign-executed');
    mkdirSync(join(foreignParent, 'scripts'), { recursive: true });
    writeFileSync(
      join(foreignParent, 'scripts', 'hooks-preflight.sh'),
      `#!/usr/bin/env bash\ntouch "${markerFile}"\nexit 0\n`,
      'utf8'
    );
    chmodSync(join(foreignParent, 'scripts', 'hooks-preflight.sh'), 0o755);
    initGitRepo(standaloneRepo, ['pre-commit'], env);
    execFileSync('git', ['-C', standaloneRepo, 'config', 'core.hooksPath', 'scripts/hooks'], { env });

    const standaloneRes = preflight.runHooksPreflight({ repoDir: standaloneRepo, env });
    expect(standaloneRes.layout).toBe('standalone');
    expect(standaloneRes.delegatedScript).toBeNull();
    expect(existsSync(markerFile)).toBe(false);
    expect(standaloneRes.exitCode).toBe(0);

    // 2. Symlinked scripts/ directory inside an explicit --workspace must fail closed (exit 2).
    const externalDir = join(sandbox, 'external-scripts');
    mkdirSync(externalDir, { recursive: true });
    writeFileSync(join(externalDir, 'hooks-preflight.sh'), '#!/usr/bin/env bash\nexit 0\n', 'utf8');
    chmodSync(join(externalDir, 'hooks-preflight.sh'), 0o755);
    const symlinkWs = join(sandbox, 'symlink-ws');
    mkdirSync(symlinkWs, { recursive: true });
    symlinkSync(externalDir, join(symlinkWs, 'scripts'));

    const symlinkRes = preflight.runHooksPreflight({
      repoDir: standaloneRepo,
      workspaceDir: symlinkWs,
      env
    });
    expect(symlinkRes.exitCode).toBe(2);
    expect(symlinkRes.delegatedScript).toBeNull();

    // 3. A directory at scripts/hooks/pre-commit must not be treated as an executable hook.
    const dirHookRepo = join(sandbox, 'dir-hook-repo');
    initGitRepo(dirHookRepo, [], env);
    mkdirSync(join(dirHookRepo, 'scripts', 'hooks', 'pre-commit'), { recursive: true });
    execFileSync('git', ['-C', dirHookRepo, 'config', 'core.hooksPath', 'scripts/hooks'], { env });

    const dirHookRes = preflight.runHooksPreflight({ repoDir: dirHookRepo, env });
    expect(dirHookRes.layout).toBe('standalone');
    expect(dirHookRes.exitCode).toBe(1);
    expect(dirHookRes.stdout).toContain('  hook pre-commit: not-executable');
    expect(dirHookRes.stdout).toContain('hooks-preflight: result attention');
  });

  it.skipIf(!envelopePresent() || !existsSync(WORKSPACE_PREFLIGHT))(
    'delegates to the real workspace scripts/hooks-preflight.sh in the paired checkout',
    () => {
      const result = preflight.runHooksPreflight({ repoDir: REPO_ROOT });
      expect(result.layout).toBe('nested');
      expect(result.delegatedScript).toBe(WORKSPACE_PREFLIGHT);
      expect([0, 1]).toContain(result.exitCode);
      expect(result.stdout).toContain('hooks-preflight: repo ');
      expect(result.stdout).toContain('hooks-preflight: workspace ');
    }
  );
});
