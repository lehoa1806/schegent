import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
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
import { afterEach, describe, expect, it } from 'vitest';

/**
 * FR-R9-05 (FR-009, FR-010, SC-005) — hermetic verification of the optional Xvfb/Electron
 * extension-host run in `scripts/linux-leg/` and its explicit `host-extension-run ran=true|false`
 * output record, without requiring a live Docker daemon.
 */
const REPO_ROOT = resolve(__dirname, '..', '..', '..');
const LINUX_LEG_SH = resolve(REPO_ROOT, 'scripts', 'linux-leg.sh');
const RUN_STEPS_SH = resolve(REPO_ROOT, 'scripts', 'linux-leg', 'run-steps.sh');
const DOCKERFILE = resolve(REPO_ROOT, 'scripts', 'linux-leg', 'Dockerfile');

const sandboxes: string[] = [];

afterEach(() => {
  while (sandboxes.length > 0) {
    rmSync(sandboxes.pop() as string, { recursive: true, force: true });
  }
});

function createTarFixture(sandbox: string): Buffer {
  const srcDir = join(sandbox, 'src-tree');
  mkdirSync(srcDir, { recursive: true });
  writeFileSync(join(srcDir, 'package.json'), JSON.stringify({ name: 'schegent-fixture' }) + '\n', 'utf8');
  return execFileSync('tar', ['-cf', '-', '-C', srcDir, '.']);
}

function findHostBinary(name: string): string {
  for (const dir of ['/usr/bin', '/bin', '/usr/local/bin', '/opt/homebrew/bin']) {
    const candidate = join(dir, name);
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(`linux-leg.test.ts: required POSIX utility '${name}' not found on host`);
}

function createStubBinDir(
  sandbox: string,
  options: { readonly includeXvfb: boolean; readonly integrationExitCode?: number }
): string {
  const binDir = join(sandbox, 'bin');
  mkdirSync(binDir, { recursive: true });

  // Symlink ONLY the exact POSIX utilities `run-steps.sh` needs — never `/usr/bin` on PATH —
  // so `command -v xvfb-run` depends strictly on `options.includeXvfb` even inside a Linux host
  // or `--with-host` container that has `/usr/bin/xvfb-run` installed.
  for (const tool of ['sh', 'mkdir', 'tar', 'git', 'uname', 'test', 'env', 'rm', 'cat', 'dirname', 'basename']) {
    symlinkSync(findHostBinary(tool), join(binDir, tool));
  }

  // Stub `npm`: log invocation so tests can verify early fail-closed exits never run `npm`.
  const intRc = options.integrationExitCode ?? 0;
  writeFileSync(
    join(binDir, 'npm'),
    [
      '#!/bin/sh',
      'echo "stub-npm: $*"',
      'if [ "$1" = "run" ] && [ "$2" = "test:integration" ]; then',
      `  echo "stub-npm: test:integration rc=${String(intRc)}"`,
      `  exit ${String(intRc)}`,
      'fi',
      'exit 0'
    ].join('\n') + '\n',
    'utf8'
  );
  chmodSync(join(binDir, 'npm'), 0o755);

  // Stub `node --version` for the summary footer line.
  writeFileSync(join(binDir, 'node'), '#!/bin/sh\necho "v24.19.0"\n', 'utf8');
  chmodSync(join(binDir, 'node'), 0o755);

  if (options.includeXvfb) {
    writeFileSync(
      join(binDir, 'xvfb-run'),
      [
        '#!/bin/sh',
        '# Verify `-a -s "<24-bit screen spec>"` is passed before executing the wrapped command.',
        'if [ "$1" = "-a" ]; then shift; fi',
        'if [ "$1" != "-s" ]; then echo "stub-xvfb: missing -s server args" >&2; exit 99; fi',
        'shift',
        'server_args="$1"',
        'shift',
        'echo "stub-xvfb: server-args=${server_args}"',
        'exec "$@"'
      ].join('\n') + '\n',
      'utf8'
    );
    chmodSync(join(binDir, 'xvfb-run'), 0o755);
  }

  return binDir;
}

function runContainerSteps(options: {
  readonly runHostEnv?: string;
  readonly includeXvfb: boolean;
  readonly integrationExitCode?: number;
}) {
  const sandbox = realpathSync(mkdtempSync(join(tmpdir(), 'schegent-linux-leg-')));
  sandboxes.push(sandbox);
  const workHome = join(sandbox, 'home');
  mkdirSync(workHome, { recursive: true });
  const binDir = createStubBinDir(sandbox, options);
  const tarBuffer = createTarFixture(sandbox);

  const env: NodeJS.ProcessEnv = {
    HOME: workHome,
    TMPDIR: sandbox,
    // Strictly isolated PATH with zero host `/usr/bin:/bin` fallback so host `xvfb-run` cannot leak.
    PATH: binDir,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: join(workHome, '.gitconfig')
  };
  if (options.runHostEnv !== undefined) {
    env.LINUX_LEG_RUN_HOST = options.runHostEnv;
  }

  return spawnSync('/bin/sh', [RUN_STEPS_SH], {
    cwd: workHome,
    input: tarBuffer,
    encoding: 'utf8',
    env,
    timeout: 30_000
  });
}

describe('FR-R9-05 (FR-009, FR-010) — optional Linux Xvfb/Electron extension-host leg', () => {
  it('records host-extension-run ran=false reason=not-requested on default unit-tier runs', () => {
    const res = runContainerSteps({ includeXvfb: false });
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain('linux-leg: test-host rc=0');
    expect(res.stdout).toContain('linux-leg: host-extension-run ran=false reason=not-requested');
    expect(res.stdout).not.toContain('linux-leg: test-integration');
  });

  it('fails closed and records ran=false reason=xvfb-missing when host run is requested without xvfb-run', () => {
    const res = runContainerSteps({ runHostEnv: '1', includeXvfb: false });
    expect(res.status).toBe(1);
    expect(res.stdout).toContain('linux-leg: test-integration rc=127');
    expect(res.stdout).toContain('linux-leg: host-extension-run ran=false reason=xvfb-missing');
  });

  it('executes test:integration inside xvfb-run and records ran=true reason=executed rc=0 on pass', () => {
    const res = runContainerSteps({
      runHostEnv: '1',
      includeXvfb: true,
      integrationExitCode: 0
    });
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain('stub-xvfb: server-args=-screen 0 1280x1024x24');
    expect(res.stdout).toContain('stub-npm: test:integration rc=0');
    expect(res.stdout).toContain('linux-leg: test-integration rc=0');
    expect(res.stdout).toContain('linux-leg: host-extension-run ran=true reason=executed rc=0');
  });

  it('records ran=true reason=executed rc=1 and fails container exit when host integration fails', () => {
    const res = runContainerSteps({
      runHostEnv: '1',
      includeXvfb: true,
      integrationExitCode: 1
    });
    expect(res.status).toBe(1);
    expect(res.stdout).toContain('linux-leg: test-integration rc=1');
    expect(res.stdout).toContain('linux-leg: host-extension-run ran=true reason=executed rc=1');
  });

  it('fails closed immediately with exit 2 on invalid LINUX_LEG_RUN_HOST values before running npm', () => {
    const res = runContainerSteps({ runHostEnv: 'maybe', includeXvfb: false });
    expect(res.status).toBe(2);
    expect(res.stdout).toContain('linux-leg: host-extension-run ran=false reason=invalid-config');
    expect(res.stdout).not.toContain('stub-npm:');
  });

  it('supports --with-host with hardened docker run flags and gates Xvfb/Electron libraries behind ARG WITH_HOST=0', () => {
    const wrapper = readFileSync(LINUX_LEG_SH, 'utf8');
    expect(wrapper).toContain('--with-host');
    expect(wrapper).toContain('WITH_HOST=1');
    expect(wrapper).toContain('LINUX_LEG_RUN_HOST=$WITH_HOST');
    expect(wrapper).toContain('--cap-drop=ALL');
    expect(wrapper).toContain('--security-opt=no-new-privileges:true');
    expect(wrapper).toContain('no Docker daemon answered');

    const dockerfile = readFileSync(DOCKERFILE, 'utf8');
    expect(dockerfile).toContain('ARG WITH_HOST=0');
    expect(dockerfile).toContain('xvfb');
    expect(dockerfile).toContain('libsecret-1-0');
    expect(dockerfile).toContain('libxss1');
    expect(dockerfile).toContain('libxkbfile1');

    // CLI option validation works without Docker.
    const help = spawnSync('/bin/sh', [LINUX_LEG_SH, '--help'], { encoding: 'utf8' });
    expect(help.status).toBe(0);
    expect(help.stderr).toContain('--with-host');

    const badFlag = spawnSync('/bin/sh', [LINUX_LEG_SH, '--unknown-flag'], { encoding: 'utf8' });
    expect(badFlag.status).toBe(2);
    expect(badFlag.stderr).toContain('unknown option');
  });
});
