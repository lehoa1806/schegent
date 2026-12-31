import * as fs from 'node:fs/promises';
import * as http from 'node:http';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_SANDBOX_PROVIDER_HOSTS,
  LINUX_SANDBOX_STATUS,
  OS_SANDBOX_UNAVAILABLE_WARNING,
  parseOsSandboxMode
} from '../../../src/contracts/os-sandbox';
import { declaredCapabilitySet } from '../../../src/contracts/phase-capabilities';
import type { PhaseSideEffects } from '../../../src/contracts/process-definitions';
import { parseBridgeCliArgv } from '../../../src/services/acp-runtime/bridges/acp-stdio-bridge';
import { resolveAcpProfileLaunch } from '../../../src/services/acp-runtime/profiles';
import {
  buildPinnedClaudeSettings,
  writePinnedClaudeSettingsFile
} from '../../../src/services/os-sandbox/claude-settings-pin';
import { createOsSandboxRuntime } from '../../../src/services/os-sandbox/os-sandbox-runtime';
import {
  isNonGlobalIp,
  parseConnectAuthority,
  startSandboxEgressProxy
} from '../../../src/services/os-sandbox/sandbox-egress-proxy';
import {
  ScratchHomeManager,
  encodeStagedSkillDirName
} from '../../../src/services/os-sandbox/scratch-home';
import {
  SEATBELT_GIT_ANY_DEPTH_DENY_REGEX,
  buildLinuxBubblewrapPrototype,
  buildSeatbeltProfile,
  canonicalizeSandboxPath,
  quoteSbplString
} from '../../../src/services/os-sandbox/seatbelt-profile';
import { deriveSandboxWriteProfile } from '../../../src/services/os-sandbox/write-profile';
import { removeTempRoot } from '../../temp-root-cleanup';

const tempRoots: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop();
    if (dir !== undefined) {
      await removeTempRoot(dir);
    }
  }
});

describe('FR-R9-01 — parseOsSandboxMode', () => {
  it('accepts off, undefined, and seatbelt-darwin; fails closed on invalid values', () => {
    expect(parseOsSandboxMode(undefined)).toEqual({ mode: 'off', valid: true });
    expect(parseOsSandboxMode('off')).toEqual({ mode: 'off', valid: true });
    expect(parseOsSandboxMode('seatbelt-darwin')).toEqual({ mode: 'seatbelt-darwin', valid: true });
    expect(parseOsSandboxMode('invalid-mode')).toEqual({ mode: 'off', valid: false });
    expect(parseOsSandboxMode(true)).toEqual({ mode: 'off', valid: false });
    expect(parseOsSandboxMode(null)).toEqual({ mode: 'off', valid: false });
  });
});

describe('FR-R9-01 — deriveSandboxWriteProfile (Hard Rule 65)', () => {
  it('derives read-only, workspace-write, and git-write strictly from declared effects', () => {
    const cases: Array<{
      sideEffects?: PhaseSideEffects;
      withholdWorkspaceWrite?: boolean;
      expected: string;
    }> = [
      { expected: 'workspace-write' },
      { sideEffects: 'workspace', expected: 'workspace-write' },
      { sideEffects: 'git', expected: 'git-write' },
      { sideEffects: 'unrestricted', expected: 'git-write' },
      { sideEffects: 'none', expected: 'read-only' },
      { sideEffects: 'git', withholdWorkspaceWrite: true, expected: 'read-only' },
      { sideEffects: 'workspace', withholdWorkspaceWrite: true, expected: 'read-only' }
    ];
    for (const c of cases) {
      const capabilities =
        c.withholdWorkspaceWrite === true
          ? declaredCapabilitySet(['process-spawn', 'network'])
          : undefined;
      expect(
        deriveSandboxWriteProfile({
          ...(c.sideEffects !== undefined ? { sideEffects: c.sideEffects } : {}),
          ...(capabilities !== undefined ? { capabilities } : {})
        })
      ).toBe(c.expected);
    }
  });

  it('maps every phase in examples/speckit-new-feature.workflow.yaml from declared sideEffects alone', async () => {
    const workflowPath = path.resolve(
      __dirname,
      '..',
      '..',
      '..',
      'examples',
      'speckit-new-feature.workflow.yaml'
    );
    const yaml = await fs.readFile(workflowPath, 'utf8');
    const phaseBlocks = yaml.split(/\n\s{4}-\smetadata:\n/).slice(1);
    expect(phaseBlocks.length).toBeGreaterThanOrEqual(11);

    const profilesById = new Map<string, string>();
    for (const block of phaseBlocks) {
      const idMatch = /phaseId:\s*([a-z0-9-]+)/.exec(block);
      expect(idMatch?.[1]).toBeTruthy();
      const sideMatch = /^\s+sideEffects:\s*(none|workspace|git|unrestricted)\s*$/m.exec(block);
      const sideEffects = sideMatch?.[1] as PhaseSideEffects | undefined;
      profilesById.set(idMatch![1]!, deriveSandboxWriteProfile({ ...(sideEffects ? { sideEffects } : {}) }));
    }

    expect(profilesById.get('claude-speckit-specify')).toBe('git-write');
    expect(profilesById.get('claude-finalize')).toBe('git-write');
    expect(profilesById.get('claude-speckit-clarify')).toBe('workspace-write');
    expect(profilesById.get('claude-speckit-plan')).toBe('workspace-write');
    expect(profilesById.get('claude-speckit-tasks')).toBe('workspace-write');
    expect(profilesById.get('claude-speckit-checklist')).toBe('workspace-write');
    expect(profilesById.get('claude-speckit-analyze')).toBe('workspace-write');
    expect(profilesById.get('claude-speckit-implement')).toBe('workspace-write');
    expect(profilesById.get('claude-speckit-converge')).toBe('workspace-write');
    expect(profilesById.get('claude-code-review')).toBe('workspace-write');
    expect(profilesById.get('claude-security-review')).toBe('workspace-write');
  });
});

describe('FR-R9-01 — Seatbelt SBPL v1 & deferred Linux bubblewrap prototype', () => {
  it('escapes quotes/backslashes and rejects control characters in SBPL paths', () => {
    expect(quoteSbplString('/tmp/a"b\\c')).toBe('"/tmp/a\\"b\\\\c"');
    expect(() => quoteSbplString('/tmp/bad\npath')).toThrow();
    expect(() => quoteSbplString('/tmp/bad\0path')).toThrow();
  });

  it('canonicalizes non-existent leaf paths through existing ancestor and fails closed on non-ENOENT errors', () => {
    const enoent = (): NodeJS.ErrnoException => Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    const fakeRealpath = (target: string): string => {
      if (target === '/var') return '/private/var';
      if (target === '/private/var/folders') return '/private/var/folders';
      if (target === '/private/var/folders/test') return '/private/var/folders/test';
      throw enoent();
    };
    expect(canonicalizeSandboxPath('/var/folders/test/sub/phase-message.env', fakeRealpath)).toBe(
      '/private/var/folders/test/sub/phase-message.env'
    );
    expect(() =>
      canonicalizeSandboxPath('/var/secret', () => {
        throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      })
    ).toThrow(/EACCES/);
  });

  it('generates strict deny-default profiles for claude (exact proxy port) and agy (loopback)', () => {
    const identity = (p: string): string => p;
    const claudeSb = buildSeatbeltProfile(
      {
        backend: 'claude',
        workspaceRoot: '/ws',
        scratchHomeDir: '/tmp/run/home',
        scratchTmpDir: '/tmp/run/tmp',
        writeProfile: 'workspace-write',
        realHomeDir: '/Users/alice',
        executableReadSubpaths: ['/usr/local/bin'],
        executableReadLiterals: ['/ext/package.json'],
        allowReadOnlyKeychains: true,
        extraWritePaths: ['/ws/.schegent/phase-message.env'],
        extraDenyReadPaths: ['/tmp/synth-creds'],
        proxyPort: 43210,
        allowAllLoopback: false
      },
      identity
    );

    expect(claudeSb).toContain('(version 1)');
    expect(claudeSb).toContain('(deny default)');
    expect(claudeSb).toContain('(deny file-write-unlink (literal "/tmp/run/home/.claude")');
    expect(claudeSb).toContain('(deny file-write* (subpath "/ws/.schegent"))');
    expect(claudeSb).toContain('(deny file-write* (subpath "/ws/.git"))');
    expect(claudeSb).toContain('(allow file-write* (literal "/ws/.schegent/phase-message.env"))');
    expect(claudeSb.indexOf('(allow file-write* (literal "/ws/.schegent/phase-message.env"))')).toBeLessThan(
      claudeSb.indexOf('(deny file-write* (subpath "/ws/.git"))')
    );
    expect(claudeSb).toContain('(deny file-read* file-write* (subpath "/Users/alice/.ssh"))');
    expect(claudeSb).toContain('(deny file-read* file-write* (subpath "/Users/alice/.aws"))');
    expect(claudeSb).toContain('(deny file-read* file-write* (subpath "/tmp/synth-creds"))');
    expect(claudeSb).toContain('(allow file-read* (subpath "/Users/alice/Library/Keychains"))');
    expect(claudeSb).toContain('(global-name "com.apple.SecurityServer")');
    expect(claudeSb).not.toContain('(allow mach-lookup)\n');
    expect(claudeSb).not.toContain('(allow network* (local unix-socket))\n');
    expect(claudeSb).toContain('(allow file-read* file-map-executable (literal "/ext/package.json"))');
    expect(claudeSb).toContain('(allow network-outbound (remote ip "localhost:43210"))');
    expect(claudeSb).not.toContain('localhost:*');

    const agySb = buildSeatbeltProfile(
      {
        backend: 'agy',
        workspaceRoot: '/ws',
        scratchHomeDir: '/tmp/run/home',
        scratchTmpDir: '/tmp/run/tmp',
        writeProfile: 'read-only',
        realHomeDir: '/Users/alice',
        executableReadSubpaths: ['/Users/alice/.local/bin'],
        allowReadOnlyKeychains: false,
        proxyPort: 43211,
        allowAllLoopback: true
      },
      identity
    );

    expect(agySb).toContain('(allow file-read* (subpath "/ws"))');
    expect(agySb).not.toContain('(allow file-read* file-write* (subpath "/ws"))');
    expect(agySb).not.toContain('Library/Keychains');
    expect(agySb).toContain('(allow network-bind (local ip "localhost:*"))');
    expect(agySb).toContain('(allow network-outbound (remote ip "localhost:*"))');
  });

  it('builds a deferred unqualified Linux bubblewrap prototype', () => {
    const proto = buildLinuxBubblewrapPrototype({
      workspaceRoot: '/ws',
      scratchHomeDir: '/tmp/s/home',
      scratchTmpDir: '/tmp/s/tmp',
      writeProfile: 'workspace-write',
      executableReadPaths: ['/opt/claude'],
      command: '/opt/claude/bin/claude',
      args: ['--version']
    });
    expect(proto.qualified).toBe(false);
    expect(proto.status).toBe(LINUX_SANDBOX_STATUS);
    expect(proto.binary).toBe('bwrap');
    expect(proto.args).toContain('--unshare-all');
    expect(proto.args).toContain('--die-with-parent');
    expect(proto.args).toContain('--ro-bind-try');
    expect(proto.args).toContain('/ws/.git');
  });
});

describe('FR-R9-01 — pinned Claude settings and bridge CLI flag validation', () => {
  it('writes mode 0600 pinned JSON disabling hooks, project MCP, withheld tools, and // absolute home credential denies (L033)', async () => {
    const tmpDir = await makeTempDir('schegent-claude-pin-');
    const doc = buildPinnedClaudeSettings({
      writeProfile: 'read-only',
      realHomeDir: '/Users/alice',
      capabilities: declaredCapabilitySet(['outside-workspace-write'])
    });
    expect(doc.disableAllHooks).toBe(true);
    expect(doc.enableAllProjectMcpServers).toBe(false);
    expect(doc.permissions.allow).toEqual([]);
    expect(doc.permissions.deny).toEqual(
      expect.arrayContaining([
        'Bash',
        'WebFetch',
        'WebSearch',
        'Edit',
        'Write',
        'NotebookEdit',
        'Read(~/.ssh/**)',
        'Read(//Users/alice/.ssh/**)',
        'Read(//Users/alice/.aws/**)',
        'Read(//Users/alice/.gnupg/**)',
        'Read(//Users/alice/.kube/**)',
        'Read(//Users/alice/.docker/**)'
      ])
    );
    expect(doc.permissions.deny).not.toContain('Read(/Users/alice/.ssh/**)');

    const written = await writePinnedClaudeSettingsFile(tmpDir, doc);
    const stat = await fs.stat(written);
    if (process.platform !== 'win32') {
      expect(stat.mode & 0o777).toBe(0o600);
    }
    const parsed = JSON.parse(await fs.readFile(written, 'utf8')) as unknown;
    expect(parsed).toEqual(doc);
  });

  it('validates additive Claude settings flags in parseBridgeCliArgv and rejects codex use', () => {
    const launch = resolveAcpProfileLaunch({
      kind: 'claude',
      resolvedCliPath: '/usr/local/bin/claude',
      cwd: '/ws',
      env: {},
      bridgeScriptPath: '/ext/dist/acp-stdio-bridge.js',
      claudeSettingsPath: '/tmp/pinned.json',
      claudeSettingSources: 'user',
      claudeDisableSlashCommands: true
    });
    const parsed = parseBridgeCliArgv(launch.args.slice(1), {});
    expect(parsed).not.toBeNull();
    expect(parsed?.claudeSettingsPath).toBe('/tmp/pinned.json');
    expect(parsed?.claudeSettingSources).toBe('user');
    expect(parsed?.claudeDisableSlashCommands).toBe(true);
    // Unbounded permissionFlags unchanged (Round 7 eval parity preserved).
    expect(parsed?.permissionFlags).toEqual(['--dangerously-skip-permissions']);

    // Reject relative settings path, invalid source, duplicate source, and codex usage.
    expect(
      parseBridgeCliArgv(['--backend', 'claude', '--cli', '/bin/c', '--claude-settings', 'rel.json'], {})
    ).toBeNull();
    expect(
      parseBridgeCliArgv(['--backend', 'claude', '--cli', '/bin/c', '--claude-setting-sources', 'evil'], {})
    ).toBeNull();
    expect(
      parseBridgeCliArgv(['--backend', 'claude', '--cli', '/bin/c', '--claude-setting-sources', 'user,user'], {})
    ).toBeNull();
    expect(
      parseBridgeCliArgv(['--backend', 'codex', '--cli', '/bin/c', '--claude-settings', '/tmp/p.json'], {})
    ).toBeNull();
  });
});

describe('FR-R9-01 — loopback CONNECT egress proxy', () => {
  it('parses valid host:port and rejects IPv4, IPv6, and malformed authorities', () => {
    expect(parseConnectAuthority('api.anthropic.com:443')).toEqual({
      ok: true,
      host: 'api.anthropic.com',
      port: 443
    });
    expect(parseConnectAuthority('1.1.1.1:443').ok).toBe(false);
    expect(parseConnectAuthority('[::1]:443').ok).toBe(false);
    expect(parseConnectAuthority('api.anthropic.com:80:443').ok).toBe(false);
    expect(parseConnectAuthority('evil.com/path:443').ok).toBe(false);
  });

  it('refuses plain HTTP, non-443 ports, literal IPs, and disallowed hosts with 403', async () => {
    const proxy = await startSandboxEgressProxy({
      allowedHosts: DEFAULT_SANDBOX_PROVIDER_HOSTS.claude
    });
    try {
      const httpStatus = await new Promise<number>((resolve, reject) => {
        const req = http.request(
          { host: '127.0.0.1', port: proxy.port, method: 'GET', path: 'http://example.com/' },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          }
        );
        req.on('error', reject);
        req.end();
      });
      expect(httpStatus).toBe(403);

      const sendConnect = (target: string): Promise<string> =>
        new Promise((resolve, reject) => {
          const sock = net.connect(proxy.port, '127.0.0.1', () => {
            sock.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`);
          });
          let data = '';
          sock.setEncoding('utf8');
          sock.on('data', (chunk) => {
            data += chunk;
          });
          sock.on('end', () => resolve(data.split('\r\n')[0] ?? ''));
          sock.on('error', reject);
        });

      expect(await sendConnect('example.com:443')).toContain('403');
      expect(await sendConnect('api.anthropic.com:8443')).toContain('403');
      expect(await sendConnect('1.1.1.1:443')).toContain('403');
      expect(await sendConnect('[2606:4700:4700::1111]:443')).toContain('403');

      const stats = proxy.snapshotStats();
      expect(stats.allowedCount).toBe(0);
      expect(stats.deniedCount).toBe(5);
      expect(stats.deniedTargetsSeen).toEqual(
        expect.arrayContaining(['http-plain', 'example.com:443', 'api.anthropic.com:8443'])
      );
    } finally {
      await proxy.close();
    }
  });
});

describe('FR-R9-01 — ScratchHomeManager and OsSandboxRuntime fail-closed checks', () => {
  it('stages minimal non-symlinked auth files with 0700/0600, isolates concurrent runs, and cleans up', async () => {
    const fakeHome = await makeTempDir('schegent-fake-home-');
    const baseRoot = await makeTempDir('schegent-scratch-root-');
    const agyDir = path.join(fakeHome, '.gemini', 'antigravity-cli');
    await fs.mkdir(agyDir, { recursive: true });
    await fs.writeFile(path.join(agyDir, 'antigravity-oauth-token'), 'synthetic-token', 'utf8');
    await fs.writeFile(path.join(agyDir, 'installation_id'), 'install-123', 'utf8');
    await fs.writeFile(path.join(agyDir, 'unrelated-secret'), 'should-not-copy', 'utf8');
    await fs.mkdir(path.join(fakeHome, '.ssh'), { recursive: true });
    await fs.writeFile(path.join(fakeHome, '.ssh', 'id_rsa'), 'synthetic-ssh', 'utf8');

    const manager = new ScratchHomeManager({ baseRoot, realHomeDir: fakeHome, platform: 'darwin' });
    const run1 = await manager.ensureForRun('run-alpha', 'agy');
    const run1Again = await manager.ensureForRun('run-alpha', 'agy');
    const run2 = await manager.ensureForRun('run-beta', 'agy');

    expect(run1.homeDir).toBe(run1Again.homeDir);
    expect(run1.homeDir).not.toBe(run2.homeDir);
    expect(run1.stagedAuthKind).toBe('oauth-token-copy');

    const stagedToken = path.join(run1.homeDir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
    expect(await fs.readFile(stagedToken, 'utf8')).toBe('synthetic-token');
    if (process.platform !== 'win32') {
      expect((await fs.stat(run1.homeDir)).mode & 0o777).toBe(0o700);
      expect((await fs.stat(stagedToken)).mode & 0o777).toBe(0o600);
    }
    await expect(
      fs.access(path.join(run1.homeDir, '.gemini', 'antigravity-cli', 'unrelated-secret'))
    ).rejects.toThrow();
    await expect(fs.access(path.join(run1.homeDir, '.ssh'))).rejects.toThrow();

    // Refuse symlinked oauth token under fakeHome.
    const symlinkHome = await makeTempDir('schegent-symlink-home-');
    const outsideSecret = path.join(await makeTempDir('schegent-outside-'), 'stolen');
    await fs.writeFile(outsideSecret, 'outside', 'utf8');
    await fs.mkdir(path.join(symlinkHome, '.gemini', 'antigravity-cli'), { recursive: true });
    await fs.symlink(outsideSecret, path.join(symlinkHome, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'));
    const symMgr = new ScratchHomeManager({ baseRoot, realHomeDir: symlinkHome, platform: 'darwin' });
    const symHandle = await symMgr.ensureForRun('run-sym', 'agy');
    expect(symHandle.stagedAuthKind).toBe('none');

    // Cleaning up run-alpha leaves run-beta intact.
    await manager.cleanupRun('run-alpha');
    await expect(fs.access(run1.rootDir)).rejects.toThrow();
    await fs.access(run2.rootDir);
    await manager.cleanupAll();
    await symMgr.cleanupAll();
  });

  it('bypasses when off or for codex, and fails closed on Linux/Windows/remote/missing binary', async () => {
    const offRuntime = createOsSandboxRuntime({ readMode: () => 'off' });
    expect(
      await offRuntime.prepareAttempt({
        backend: 'claude',
        runId: 'r1',
        workspaceRoot: '/tmp',
        resolvedCliPath: '/bin/echo'
      })
    ).toEqual({ outcome: 'bypass' });

    const onRuntime = createOsSandboxRuntime({
      readMode: () => 'seatbelt-darwin',
      sandboxExecPath: '/nonexistent/sandbox-exec'
    });
    // Codex keeps native Seatbelt unwrapped.
    expect(
      await onRuntime.prepareAttempt({
        backend: 'codex',
        runId: 'r1',
        workspaceRoot: '/tmp',
        resolvedCliPath: '/bin/echo'
      })
    ).toEqual({ outcome: 'bypass' });

    for (const platform of [
      { os: 'linux', arch: 'x64', locality: 'local' as const },
      { os: 'win32', arch: 'x64', locality: 'local' as const },
      { os: 'darwin', arch: 'x64', locality: 'local' as const },
      { os: 'darwin', arch: 'arm64', locality: 'remote' as const },
      { os: 'darwin', arch: 'arm64', locality: 'local' as const }
    ]) {
      const res = await onRuntime.prepareAttempt({
        backend: 'claude',
        runId: 'r1',
        workspaceRoot: '/tmp',
        resolvedCliPath: '/bin/echo',
        platform
      });
      expect(res.outcome).toBe('refused');
      if (res.outcome === 'refused') {
        expect(res.warningCode).toBe(OS_SANDBOX_UNAVAILABLE_WARNING);
      }
    }

    // Malformed application setting value fails closed instead of silently bypassing.
    const invalidModeRuntime = createOsSandboxRuntime({
      readMode: () => parseOsSandboxMode('seatbelt-typo')
    });
    const invalidRes = await invalidModeRuntime.prepareAttempt({
      backend: 'claude',
      runId: 'r-invalid',
      workspaceRoot: '/tmp',
      resolvedCliPath: '/bin/echo'
    });
    expect(invalidRes.outcome).toBe('refused');
    if (invalidRes.outcome === 'refused') {
      expect(invalidRes.warningCode).toBe(OS_SANDBOX_UNAVAILABLE_WARNING);
    }
  });

  it('hardens egress proxy authority, DNS SSRF, headers, upgrade, and Basic proxy auth', async () => {
    expect(parseConnectAuthority('api.anthropic.com:00443').ok).toBe(false);
    expect(parseConnectAuthority('localhost:443').ok).toBe(false);
    expect(parseConnectAuthority('sub.localhost:443').ok).toBe(false);
    expect(parseConnectAuthority('2130706433:443').ok).toBe(false);
    expect(parseConnectAuthority('0x7f000001:443').ok).toBe(false);
    expect(parseConnectAuthority('127.1:443').ok).toBe(false);
    expect(isNonGlobalIp('127.0.0.1')).toBe(true);
    expect(isNonGlobalIp('169.254.169.254')).toBe(true);
    expect(isNonGlobalIp('10.0.0.1')).toBe(true);
    expect(isNonGlobalIp('100.64.0.1')).toBe(true);
    expect(isNonGlobalIp('::1')).toBe(true);
    expect(isNonGlobalIp('::ffff:127.0.0.1')).toBe(true);
    expect(isNonGlobalIp('::ffff:0:127.0.0.1')).toBe(true);
    expect(isNonGlobalIp('100::1')).toBe(true);
    expect(isNonGlobalIp('2002:7f00:0001::1')).toBe(true);
    expect(isNonGlobalIp('2001:0::1')).toBe(true);
    expect(isNonGlobalIp('fc00::1')).toBe(true);
    expect(isNonGlobalIp('1.1.1.1')).toBe(false);

    await expect(startSandboxEgressProxy({ allowedHosts: ['localhost'] })).rejects.toThrow();
    await expect(startSandboxEgressProxy({ allowedHosts: ['127.0.0.1'] })).rejects.toThrow();
    await expect(
      startSandboxEgressProxy({ allowedHosts: ['api.anthropic.com'], authToken: '' })
    ).rejects.toThrow();

    const sendRaw = (port: number, raw: string): Promise<string> =>
      new Promise((resolve, reject) => {
        const sock = net.connect(port, '127.0.0.1', () => {
          sock.write(raw);
        });
        let data = '';
        sock.on('data', (chunk) => {
          data += chunk.toString('utf8');
        });
        sock.on('end', () => resolve(data));
        sock.on('error', reject);
      });

    const proxy = await startSandboxEgressProxy({
      allowedHosts: ['api.anthropic.com'],
      authToken: 'secret-token-xyz',
      lookupFn: async () => [{ address: '127.0.0.1', family: 4 }]
    });
    try {
      const noAuth = await sendRaw(
        proxy.port,
        'CONNECT api.anthropic.com:443 HTTP/1.1\r\nHost: api.anthropic.com:443\r\n\r\n'
      );
      expect(noAuth).toContain('407 Proxy Authentication Required');

      const authHeader = `basic ${Buffer.from('sg:secret-token-xyz').toString('base64')}`;
      const ssrf = await sendRaw(
        proxy.port,
        `CONNECT api.anthropic.com:443 HTTP/1.1\r\nHost: api.anthropic.com:443\r\nProxy-Authorization: ${authHeader}\r\n\r\n`
      );
      expect(ssrf).toContain('403 Forbidden');

      const badHost = await sendRaw(
        proxy.port,
        `CONNECT api.anthropic.com:443 HTTP/1.1\r\nHost: evil.example:443\r\nProxy-Authorization: ${authHeader}\r\n\r\n`
      );
      expect(badHost).toContain('403 Forbidden');

      const withCl = await sendRaw(
        proxy.port,
        `CONNECT api.anthropic.com:443 HTTP/1.1\r\nHost: api.anthropic.com:443\r\nContent-Length: 5\r\nProxy-Authorization: ${authHeader}\r\n\r\n`
      );
      expect(withCl).toContain('403 Forbidden');

      const upg = await sendRaw(
        proxy.port,
        'GET / HTTP/1.1\r\nHost: api.anthropic.com\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n'
      );
      expect(upg).toContain('403 Forbidden');
      expect(proxy.snapshotStats().deniedTargetsSeen).toContain('ssrf-non-global:api.anthropic.com:443');
      expect(proxy.snapshotStats().deniedTargetsSeen).toContain('http-upgrade');
    } finally {
      await proxy.close();
    }
  });

  it('enforces 0o400 staged skills, injective names, cross-backend isolation, symlink baseRoot refusal, and strict profiles.ts pinning', async () => {
    expect(encodeStagedSkillDirName('my_skill')).toBe('my_skill');
    expect(encodeStagedSkillDirName('foo:bar')).not.toBe(encodeStagedSkillDirName('foo_bar'));

    const parent = await makeTempDir('schegent-sb-hard-');
    const baseRoot = path.join(parent, 'sandbox-base');
    const fakeHome = path.join(parent, 'home');
    await fs.mkdir(fakeHome, { recursive: true });
    const mgr = new ScratchHomeManager({ baseRoot, realHomeDir: fakeHome, platform: process.platform });
    try {
      const claudeHandle = await mgr.ensureForRun('run-mix', 'claude');
      const agyHandle = await mgr.ensureForRun('run-mix', 'agy');
      expect(claudeHandle.homeDir).not.toBe(agyHandle.homeDir);
      expect(claudeHandle.controlDir).toBe(agyHandle.controlDir);
      expect(claudeHandle.controlDir).not.toBe(claudeHandle.tmpDir);

      const staged = await mgr.stageFrozenSkills(claudeHandle, 'claude', [
        {
          phaseId: 'p1',
          skillName: 'foo:bar',
          referenceForm: 'named-skill',
          sourceToken: 'foo:bar',
          relativePath: '.claude/skills/foo:bar/SKILL.md',
          status: 'frozen',
          body: 'alpha',
          sha256: 'sha256:2c26b46b68ffc68ff99b453c1d30413413422d706483bfa0f98a5e886266e7ae',
          byteLength: 5,
          capturedAt: '2026-12-07T00:00:00Z'
        }
      ]);
      expect(staged).toHaveLength(1);
      if (process.platform !== 'win32') {
        const st = await fs.lstat(staged[0]!);
        expect(st.mode & 0o777).toBe(0o400);
        const placeholderSt = await fs.lstat(path.join(claudeHandle.homeDir, '.claude', 'settings.json'));
        expect(placeholderSt.mode & 0o777).toBe(0o400);
      }
    } finally {
      await mgr.cleanupAll();
    }

    // Refuse symlinked baseRoot leaf.
    const realTarget = path.join(parent, 'real-target');
    const linkBase = path.join(parent, 'link-base');
    await fs.mkdir(realTarget, { recursive: true });
    await fs.symlink(realTarget, linkBase);
    const linkMgr = new ScratchHomeManager({ baseRoot: linkBase, realHomeDir: fakeHome, platform: process.platform });
    await expect(linkMgr.ensureForRun('run-link', 'claude')).rejects.toThrow(/symlink/i);

    // profiles.ts fails closed on relative/traversal claudeSettingsPath or non-claude backend.
    expect(() =>
      resolveAcpProfileLaunch({
        kind: 'claude',
        resolvedCliPath: '/usr/local/bin/claude',
        cwd: '/tmp',
        env: {},
        bridgeScriptPath: '/ext/dist/acp-stdio-bridge.js',
        claudeSettingsPath: 'relative/settings.json'
      })
    ).toThrow();
    expect(() =>
      resolveAcpProfileLaunch({
        kind: 'claude',
        resolvedCliPath: '/usr/local/bin/claude',
        cwd: '/tmp',
        env: {},
        bridgeScriptPath: '/ext/dist/acp-stdio-bridge.js',
        claudeSettingsPath: '/tmp/a/../b/settings.json'
      })
    ).toThrow();
    expect(() =>
      resolveAcpProfileLaunch({
        kind: 'codex',
        resolvedCliPath: '/usr/local/bin/codex',
        cwd: '/tmp',
        env: {},
        bridgeScriptPath: '/ext/dist/acp-stdio-bridge.js',
        claudeDisableSlashCommands: true
      })
    ).toThrow();
    expect(() =>
      resolveAcpProfileLaunch({
        kind: 'agy',
        resolvedCliPath: '/usr/local/bin/agy',
        cwd: '/tmp',
        env: {},
        claudeDisableSlashCommands: true
      })
    ).toThrow();
    expect(
      parseBridgeCliArgv(
        ['--backend', 'claude', '--cli', '/bin/claude', '--claude-settings', '/tmp/a/../evil.json'],
        {}
      )
    ).toBeNull();
  });

  it('keeps bwrap .git ro-bind after extraWritePaths and drops .git targets', () => {
    const proto = buildLinuxBubblewrapPrototype({
      workspaceRoot: '/ws',
      scratchHomeDir: '/tmp/home',
      scratchTmpDir: '/tmp/tmp',
      writeProfile: 'workspace-write',
      executableReadPaths: ['/usr/local/bin'],
      extraWritePaths: ['/ws/.git/hooks/pre-commit', '/ws/.schegent/phase-message.env'],
      command: '/usr/local/bin/claude',
      args: ['--version']
    });
    expect(proto.args).not.toContain('/ws/.git/hooks/pre-commit');
    expect(proto.args.indexOf('/ws/.schegent/phase-message.env')).toBeLessThan(
      proto.args.indexOf('/ws/.git')
    );
  });

  it('keeps Write allowed for authorized sidecars even when workspace-write capability is withheld (G4)', () => {
    const doc = buildPinnedClaudeSettings({
      writeProfile: 'read-only',
      capabilities: declaredCapabilitySet(['process-spawn']),
      hasAuthorizedSidecarWrite: true
    });
    expect(doc.permissions.deny).toContain('Edit');
    expect(doc.permissions.deny).toContain('MultiEdit');
    expect(doc.permissions.deny).toContain('NotebookEdit');
    expect(doc.permissions.deny).not.toContain('Write');
  });

  it('allows validated linked worktree gitdir/commondir before protective denies on git-write and denies .git at any depth on workspace-write (G5, M109, M119)', async () => {
    const root = await makeTempDir('schegent-sb-wt-');
    const commonGit = path.join(root, 'main-repo', '.git');
    const wtGitDir = path.join(commonGit, 'worktrees', 'lane-1');
    const wtWs = path.join(root, 'lane-1-ws');
    const controlDir = path.join(root, 'control');
    const scratchHome = path.join(root, 'h');
    const scratchTmp = path.join(root, 't');
    const nestedWs = path.join(root, 'envelope');
    const nestedChildGit = path.join(nestedWs, 'repo', '.git');
    const depth2Git = path.join(nestedWs, 'packages', 'app', '.git');
    const depth3Git = path.join(nestedWs, 'a', 'b', 'c', '.git');
    await fs.mkdir(wtGitDir, { recursive: true });
    await fs.mkdir(wtWs, { recursive: true });
    await fs.mkdir(controlDir, { recursive: true });
    await fs.mkdir(scratchHome, { recursive: true });
    await fs.mkdir(scratchTmp, { recursive: true });
    await fs.mkdir(nestedChildGit, { recursive: true });
    await fs.mkdir(depth2Git, { recursive: true });
    await fs.mkdir(depth3Git, { recursive: true });
    await fs.writeFile(path.join(wtGitDir, 'commondir'), '../..\n', 'utf8');
    // M119: genuine linked worktree carries `<gitdir>/gitdir` back-pointer to `<ws>/.git`.
    await fs.writeFile(path.join(wtGitDir, 'gitdir'), `${path.join(wtWs, '.git')}\n`, 'utf8');
    await fs.writeFile(path.join(wtWs, '.git'), `gitdir: ${wtGitDir}\n`, 'utf8');

    const gitWriteSb = buildSeatbeltProfile({
      backend: 'claude',
      workspaceRoot: wtWs,
      scratchHomeDir: scratchHome,
      scratchTmpDir: scratchTmp,
      readOnlyControlDir: controlDir,
      writeProfile: 'git-write',
      realHomeDir: root,
      executableReadSubpaths: [path.dirname(process.execPath)],
      allowReadOnlyKeychains: false,
      proxyPort: 41234,
      allowAllLoopback: false
    });
    const allowWtLine = `(allow file-read* file-write* (subpath ${quoteSbplString(canonicalizeSandboxPath(wtGitDir))}))`;
    const allowCommonLine = `(allow file-read* file-write* (subpath ${quoteSbplString(canonicalizeSandboxPath(commonGit))}))`;
    const immutableScratchDeny = `(deny file-write* (subpath ${quoteSbplString(path.join(canonicalizeSandboxPath(scratchHome), '.claude', 'skills'))}))`;
    const controlDirDeny = `(deny file-write* (subpath ${quoteSbplString(canonicalizeSandboxPath(controlDir))}))`;
    expect(gitWriteSb).toContain(allowWtLine);
    expect(gitWriteSb).toContain(allowCommonLine);
    // M119: worktree allow rules MUST precede immutable scratch and controlDir denies (SBPL last-match-wins).
    expect(gitWriteSb.indexOf(allowWtLine)).toBeLessThan(gitWriteSb.indexOf(immutableScratchDeny));
    expect(gitWriteSb.indexOf(allowCommonLine)).toBeLessThan(gitWriteSb.indexOf(immutableScratchDeny));
    expect(gitWriteSb.indexOf(allowWtLine)).toBeLessThan(gitWriteSb.indexOf(controlDirDeny));
    expect(gitWriteSb.indexOf(allowCommonLine)).toBeLessThan(gitWriteSb.indexOf(controlDirDeny));

    // M109: workspace-write emits APFS case-insensitive arbitrary-depth .git deny regex + explicit depth-1 deny.
    const nestedSb = buildSeatbeltProfile({
      backend: 'claude',
      workspaceRoot: nestedWs,
      scratchHomeDir: scratchHome,
      scratchTmpDir: scratchTmp,
      writeProfile: 'workspace-write',
      realHomeDir: root,
      executableReadSubpaths: [path.dirname(process.execPath)],
      allowReadOnlyKeychains: false,
      proxyPort: 41234,
      allowAllLoopback: false
    });
    expect(nestedSb).toContain(`(deny file-write* (regex #"${SEATBELT_GIT_ANY_DEPTH_DENY_REGEX}"))`);
    expect(nestedSb).toContain(
      `(deny file-write* (subpath ${quoteSbplString(canonicalizeSandboxPath(nestedChildGit))}))`
    );

    // M109: fail closed when workspace root cannot be listed.
    const missingWs = path.join(root, 'does-not-exist-ws');
    expect(() =>
      buildSeatbeltProfile({
        backend: 'claude',
        workspaceRoot: missingWs,
        scratchHomeDir: scratchHome,
        scratchTmpDir: scratchTmp,
        writeProfile: 'workspace-write',
        realHomeDir: root,
        executableReadSubpaths: [path.dirname(process.execPath)],
        allowReadOnlyKeychains: false,
        proxyPort: 41234,
        allowAllLoopback: false
      })
    ).toThrow(/Unable to list workspace directory/);
  });

  it('refuses hostile gitdir/commondir targets, symlinks, trailing spaces, broad paths, and submodules lacking back-pointers (M119)', async () => {
    const root = await makeTempDir('schegent-sb-m119-');
    const fakeHome = path.join(root, 'home-user');
    const scratchHome = path.join(root, 'scratch-home');
    const scratchTmp = path.join(root, 'scratch-tmp');
    const controlDir = path.join(root, 'control-dir');
    const unrelatedGit = path.join(root, 'unrelated-repo', '.git');
    await fs.mkdir(fakeHome, { recursive: true });
    await fs.mkdir(scratchHome, { recursive: true });
    await fs.mkdir(scratchTmp, { recursive: true });
    await fs.mkdir(controlDir, { recursive: true });
    await fs.mkdir(unrelatedGit, { recursive: true });

    const buildForWs = (workspaceRoot: string): string =>
      buildSeatbeltProfile({
        backend: 'claude',
        workspaceRoot,
        scratchHomeDir: scratchHome,
        scratchTmpDir: scratchTmp,
        readOnlyControlDir: controlDir,
        writeProfile: 'git-write',
        realHomeDir: fakeHome,
        executableReadSubpaths: [path.dirname(process.execPath)],
        allowReadOnlyKeychains: false,
        proxyPort: 41234,
        allowAllLoopback: false
      });

    // 1. gitdir at /
    const wsRoot = path.join(root, 'case-root');
    await fs.mkdir(wsRoot, { recursive: true });
    await fs.writeFile(path.join(wsRoot, '.git'), 'gitdir: /\n', 'utf8');
    expect(buildForWs(wsRoot)).not.toContain('(allow file-read* file-write* (subpath "/"))');

    // 2. gitdir at real home (even with a planted back-pointer file!)
    const wsHome = path.join(root, 'case-home');
    await fs.mkdir(wsHome, { recursive: true });
    await fs.writeFile(path.join(fakeHome, 'gitdir'), `${path.join(wsHome, '.git')}\n`, 'utf8');
    await fs.writeFile(path.join(wsHome, '.git'), `gitdir: ${fakeHome}\n`, 'utf8');
    expect(buildForWs(wsHome)).not.toContain(
      `(allow file-read* file-write* (subpath ${quoteSbplString(canonicalizeSandboxPath(fakeHome))}))`
    );

    // 3. gitdir at workspace ancestor (even with a planted back-pointer file!)
    const ancestorDir = path.join(root, 'case-ancestor');
    const wsNested = path.join(ancestorDir, 'child-ws');
    await fs.mkdir(wsNested, { recursive: true });
    await fs.writeFile(path.join(ancestorDir, 'gitdir'), `${path.join(wsNested, '.git')}\n`, 'utf8');
    await fs.writeFile(path.join(wsNested, '.git'), `gitdir: ${ancestorDir}\n`, 'utf8');
    expect(buildForWs(wsNested)).not.toContain(
      `(allow file-read* file-write* (subpath ${quoteSbplString(canonicalizeSandboxPath(ancestorDir))}))`
    );

    // 4. gitdir at an unrelated repository's .git (no back-pointer)
    const wsUnrelated = path.join(root, 'case-unrelated');
    await fs.mkdir(wsUnrelated, { recursive: true });
    await fs.writeFile(path.join(wsUnrelated, '.git'), `gitdir: ${unrelatedGit}\n`, 'utf8');
    expect(buildForWs(wsUnrelated)).not.toContain(
      `(allow file-read* file-write* (subpath ${quoteSbplString(canonicalizeSandboxPath(unrelatedGit))}))`
    );

    // 5. trailing-space path with symlink (and plain trailing-space directive)
    const wsTrailing = path.join(root, 'case-trailing');
    const realWtCommon = path.join(root, 'real-wt', '.git');
    const realWtDir = path.join(realWtCommon, 'worktrees', 'wt-trailing');
    const trailingSymlink = `${realWtDir} `;
    await fs.mkdir(wsTrailing, { recursive: true });
    await fs.mkdir(realWtDir, { recursive: true });
    await fs.writeFile(path.join(realWtDir, 'gitdir'), `${path.join(wsTrailing, '.git')}\n`, 'utf8');
    await fs.writeFile(path.join(realWtDir, 'commondir'), '../..\n', 'utf8');
    await fs.symlink(unrelatedGit, trailingSymlink);
    await fs.writeFile(path.join(wsTrailing, '.git'), `gitdir: ${trailingSymlink}\n`, 'utf8');
    const trailingSb = buildForWs(wsTrailing);
    expect(trailingSb).not.toContain(
      `(allow file-read* file-write* (subpath ${quoteSbplString(canonicalizeSandboxPath(realWtDir))}))`
    );
    expect(trailingSb).not.toContain(
      `(allow file-read* file-write* (subpath ${quoteSbplString(canonicalizeSandboxPath(unrelatedGit))}))`
    );

    // 6. hostile commondir (pointing to unrelated repo OR controlDir even with valid gitdir back-pointer)
    const wsHostileCommon = path.join(root, 'case-hostile-common');
    const hostileWtDir = path.join(root, 'hostile-common-repo', '.git', 'worktrees', 'lane-x');
    await fs.mkdir(wsHostileCommon, { recursive: true });
    await fs.mkdir(hostileWtDir, { recursive: true });
    await fs.writeFile(path.join(hostileWtDir, 'gitdir'), `${path.join(wsHostileCommon, '.git')}\n`, 'utf8');
    await fs.writeFile(path.join(hostileWtDir, 'commondir'), `${controlDir}\n`, 'utf8');
    await fs.writeFile(path.join(wsHostileCommon, '.git'), `gitdir: ${hostileWtDir}\n`, 'utf8');
    const hostileCommonSb = buildForWs(wsHostileCommon);
    expect(hostileCommonSb).not.toContain(
      `(allow file-read* file-write* (subpath ${quoteSbplString(canonicalizeSandboxPath(controlDir))}))`
    );
    expect(hostileCommonSb).not.toContain(
      `(allow file-read* file-write* (subpath ${quoteSbplString(canonicalizeSandboxPath(hostileWtDir))}))`
    );

    // Also hostile commondir pointing at an unrelated repo's .git
    await fs.writeFile(path.join(hostileWtDir, 'commondir'), `${unrelatedGit}\n`, 'utf8');
    const hostileUnrelatedSb = buildForWs(wsHostileCommon);
    expect(hostileUnrelatedSb).not.toContain(
      `(allow file-read* file-write* (subpath ${quoteSbplString(canonicalizeSandboxPath(unrelatedGit))}))`
    );

    // 7. genuine submodule layout (.git/modules/sub with core.worktree, no <gitdir>/gitdir back-pointer) -> refused for now
    const parentRepo = path.join(root, 'parent-with-sub');
    const subModuleGitDir = path.join(parentRepo, '.git', 'modules', 'sub');
    const subCheckout = path.join(parentRepo, 'sub');
    await fs.mkdir(subModuleGitDir, { recursive: true });
    await fs.mkdir(subCheckout, { recursive: true });
    await fs.writeFile(
      path.join(subModuleGitDir, 'config'),
      '[core]\n\trepositoryformatversion = 0\n\tworktree = ../../../sub\n',
      'utf8'
    );
    await fs.writeFile(path.join(subCheckout, '.git'), 'gitdir: ../.git/modules/sub\n', 'utf8');
    expect(buildForWs(subCheckout)).not.toContain(
      `(allow file-read* file-write* (subpath ${quoteSbplString(canonicalizeSandboxPath(subModuleGitDir))}))`
    );
  });

  it('prepares wrapped attempts via createOsSandboxRuntime, honors isNativeReview slash-command toggle, and cleans up on cleanupRun/cleanupAll (T3/T4)', async () => {
    const root = await makeTempDir('schegent-sb-runtime-');
    const ws = path.join(root, 'ws');
    const baseRoot = path.join(root, 'scratch-base');
    const fakeHome = path.join(root, 'fake-home');
    const fakeCli = path.join(root, 'bin', 'claude');
    const fakeBridge = path.join(root, 'dist', 'acp-stdio-bridge.js');
    await fs.mkdir(ws, { recursive: true });
    await fs.mkdir(fakeHome, { recursive: true });
    await fs.mkdir(path.dirname(fakeCli), { recursive: true });
    await fs.mkdir(path.dirname(fakeBridge), { recursive: true });
    await fs.writeFile(fakeCli, '#!/bin/sh\n', { mode: 0o755 });
    await fs.writeFile(fakeBridge, '// bridge\n', 'utf8');

    const runtime = createOsSandboxRuntime({
      readMode: () => 'seatbelt-darwin',
      scratchBaseRoot: baseRoot,
      realHomeDir: fakeHome,
      sandboxExecPath: process.execPath
    });

    try {
      const standardRes = await runtime.prepareAttempt({
        backend: 'claude',
        runId: 'run-happy-1',
        workspaceRoot: ws,
        resolvedCliPath: fakeCli,
        bridgeScriptPath: fakeBridge,
        sideEffects: 'workspace',
        platform: { os: 'darwin', arch: 'arm64', locality: 'local' }
      });
      expect(standardRes.outcome).toBe('wrapped');
      if (standardRes.outcome !== 'wrapped') throw new Error('expected wrapped');
      expect(standardRes.attempt.claudeDisableSlashCommands).toBe(true);
      expect(standardRes.attempt.claudeSettingSources).toBe('user');
      expect(standardRes.attempt.claudeSettingsPath).toBeTruthy();
      expect(standardRes.attempt.envUnset).toContain('ALL_PROXY');
      expect(standardRes.attempt.envUnset).toContain('CLAUDE_CONFIG_DIR');
      const wrappedCmd = standardRes.attempt.wrapLaunch({ command: process.execPath, args: ['-v'] });
      expect(wrappedCmd.command).toBe(process.execPath);
      expect(wrappedCmd.args[0]).toBe('-f');
      const scratchHome = standardRes.attempt.envOverlay['HOME']!;
      await standardRes.attempt.dispose();

      // Native-review helper turn keeps built-in slash commands enabled and runs read-only.
      const reviewRes = await runtime.prepareAttempt({
        backend: 'claude',
        runId: 'run-happy-1',
        workspaceRoot: ws,
        resolvedCliPath: fakeCli,
        bridgeScriptPath: fakeBridge,
        sideEffects: 'none',
        isNativeReview: true,
        platform: { os: 'darwin', arch: 'arm64', locality: 'local' }
      });
      expect(reviewRes.outcome).toBe('wrapped');
      if (reviewRes.outcome !== 'wrapped') throw new Error('expected wrapped review');
      expect(reviewRes.attempt.writeProfile).toBe('read-only');
      expect(reviewRes.attempt.claudeDisableSlashCommands).not.toBe(true);
      await reviewRes.attempt.dispose();

      // cleanupRun deletes the per-Run scratch root.
      await runtime.cleanupRun('run-happy-1');
      await expect(fs.access(scratchHome)).rejects.toThrow();

      // cleanupAll sweeps any remaining runs.
      const second = await runtime.prepareAttempt({
        backend: 'agy',
        runId: 'run-happy-2',
        workspaceRoot: ws,
        resolvedCliPath: fakeCli,
        sideEffects: 'workspace',
        platform: { os: 'darwin', arch: 'arm64', locality: 'local' }
      });
      expect(second.outcome).toBe('wrapped');
      if (second.outcome !== 'wrapped') throw new Error('expected wrapped agy');
      const agyHome = second.attempt.envOverlay['HOME']!;
      await second.attempt.dispose();
      await runtime.cleanupAll();
      await expect(fs.access(agyHome)).rejects.toThrow();
    } finally {
      await runtime.cleanupAll();
    }
  });

  it('validates phaseMessagePath and authorizedOutputPaths against symlinks, outside-workspace, and protected targets (M058)', async () => {
    const root = await makeTempDir('schegent-sb-extra-');
    const ws = path.join(root, 'ws');
    const outsideDir = path.join(root, 'outside');
    const baseRoot = path.join(root, 'scratch-base');
    const fakeHome = path.join(root, 'fake-home');
    const fakeCli = path.join(root, 'bin', 'claude');
    const fakeBridge = path.join(root, 'dist', 'acp-stdio-bridge.js');
    await fs.mkdir(path.join(ws, '.schegent'), { recursive: true });
    await fs.mkdir(path.join(ws, '.git', 'hooks'), { recursive: true });
    await fs.mkdir(outsideDir, { recursive: true });
    await fs.mkdir(path.join(fakeHome, '.ssh'), { recursive: true });
    await fs.mkdir(path.dirname(fakeCli), { recursive: true });
    await fs.mkdir(path.dirname(fakeBridge), { recursive: true });
    await fs.writeFile(fakeCli, '#!/bin/sh\n', { mode: 0o755 });
    await fs.writeFile(fakeBridge, '// bridge\n', 'utf8');

    // Symlink inside workspace pointing outside AND symlink pointing inside workspace.
    const symlinkDirOutside = path.join(ws, 'escape-dir');
    await fs.symlink(outsideDir, symlinkDirOutside);
    const insideTarget = path.join(ws, 'real-note.txt');
    await fs.writeFile(insideTarget, 'ok', 'utf8');
    const symlinkLeafInside = path.join(ws, 'link-note.txt');
    await fs.symlink(insideTarget, symlinkLeafInside);

    const extraDeniedRoot = path.join(ws, 'denied-secrets');
    await fs.mkdir(extraDeniedRoot, { recursive: true });

    const runtime = createOsSandboxRuntime({
      readMode: () => 'seatbelt-darwin',
      scratchBaseRoot: baseRoot,
      realHomeDir: fakeHome,
      extraDenyReadPaths: [extraDeniedRoot],
      sandboxExecPath: process.execPath
    });

    const baseInput = {
      backend: 'claude' as const,
      runId: 'run-m058',
      workspaceRoot: ws,
      resolvedCliPath: fakeCli,
      bridgeScriptPath: fakeBridge,
      sideEffects: 'workspace' as const,
      platform: { os: 'darwin', arch: 'arm64', locality: 'local' as const }
    };

    try {
      // Valid phaseMessagePath and authorizedOutputPaths appear in the generated Seatbelt profile.
      const validMsg = path.join(ws, '.schegent', 'runtime', 'phase-message.env');
      const validOut = path.join(ws, '.schegent', 'outputs', 'handoff-summary.json');
      const okRes = await runtime.prepareAttempt({
        ...baseInput,
        phaseMessagePath: validMsg,
        authorizedOutputPaths: [validOut]
      });
      expect(okRes.outcome).toBe('wrapped');
      if (okRes.outcome !== 'wrapped') throw new Error('expected wrapped');
      const sbPath = okRes.attempt.wrapLaunch({ command: process.execPath, args: ['-v'] }).args[1]!;
      const sbContent = await fs.readFile(sbPath, 'utf8');
      expect(sbContent).toContain(
        `(allow file-write* (literal ${quoteSbplString(canonicalizeSandboxPath(validMsg))}))`
      );
      expect(sbContent).toContain(
        `(allow file-write* (literal ${quoteSbplString(canonicalizeSandboxPath(validOut))}))`
      );
      await okRes.attempt.dispose();

      // Refused targets for both phaseMessagePath and authorizedOutputPaths.
      const refusedTargets: ReadonlyArray<{ label: string; target: string }> = [
        { label: 'symlink-parent-outside', target: path.join(symlinkDirOutside, 'msg.env') },
        { label: 'symlink-leaf-inside', target: symlinkLeafInside },
        { label: 'outside-workspace', target: path.join(outsideDir, 'out.json') },
        { label: 'relative-path', target: '.schegent/phase-message.env' },
        { label: 'newline-control-char', target: `${ws}/bad\npath.json` },
        { label: 'dot-git-hook', target: path.join(ws, '.git', 'hooks', 'pre-commit') },
        { label: 'dot-env-protected', target: path.join(ws, '.env') },
        { label: 'dot-env-local-protected', target: path.join(ws, '.env.local') },
        { label: 'sqlite-protected', target: path.join(ws, 'app.sqlite3') },
        { label: 'schegent-audit-log', target: path.join(ws, '.schegent', 'audit.log') },
        { label: 'schegent-state-json', target: path.join(ws, '.schegent', 'state.json') },
        { label: 'schegent-queue-json', target: path.join(ws, '.schegent', 'queue.json') },
        { label: 'extra-denied-root', target: path.join(extraDeniedRoot, 'token.txt') }
      ];

      for (const { label, target } of refusedTargets) {
        const msgRes = await runtime.prepareAttempt({
          ...baseInput,
          phaseMessagePath: target
        });
        expect(msgRes.outcome, `phaseMessagePath:${label}`).toBe('refused');
        if (msgRes.outcome === 'refused') {
          expect(msgRes.warningCode).toBe(OS_SANDBOX_UNAVAILABLE_WARNING);
        }

        const outRes = await runtime.prepareAttempt({
          ...baseInput,
          authorizedOutputPaths: [target]
        });
        expect(outRes.outcome, `authorizedOutputPaths:${label}`).toBe('refused');
        if (outRes.outcome === 'refused') {
          expect(outRes.warningCode).toBe(OS_SANDBOX_UNAVAILABLE_WARNING);
        }
      }
    } finally {
      await runtime.cleanupAll();
    }
  });

  it('sweeps orphaned dead-PID scratch roots at startup while preserving live sibling windows and markerless dirs (L156)', async () => {
    const parent = await makeTempDir('schegent-sb-sweep-');
    const baseRoot = path.join(parent, 'sandbox-base');
    const fakeHome = path.join(parent, 'home');
    await fs.mkdir(fakeHome, { recursive: true });

    // Missing baseRoot returns { removed: 0, kept: 0 } without creating the directory.
    const emptyMgr = new ScratchHomeManager({ baseRoot, realHomeDir: fakeHome, platform: 'darwin' });
    expect(await emptyMgr.sweepOrphanedRuns()).toEqual({ removed: 0, kept: 0 });
    await expect(fs.access(baseRoot)).rejects.toThrow();

    // Seed a live sibling window root (current process.pid), an orphan dead-PID root, and a markerless dir.
    const liveMgr = new ScratchHomeManager({ baseRoot, realHomeDir: fakeHome, platform: 'darwin' });
    const liveRun = await liveMgr.ensureForRun('run-live-sibling', 'agy');
    const orphanDir = path.join(baseRoot, 'run-crashed-dead0001');
    const markerlessDir = path.join(baseRoot, 'run-no-marker-0002');
    await fs.mkdir(path.join(orphanDir, 'home-agy'), { recursive: true, mode: 0o700 });
    await fs.mkdir(markerlessDir, { recursive: true, mode: 0o700 });
    await fs.writeFile(
      path.join(orphanDir, '.owner.json'),
      `${JSON.stringify({ schemaVersion: 1, pid: 999_999, createdAt: '2026-12-25T00:00:00.000Z' })}\n`,
      { mode: 0o600 }
    );
    await fs.writeFile(path.join(orphanDir, 'home-agy', 'token'), 'secret', { mode: 0o600 });

    // Fresh startup manager sweeps with explicit liveness check: pid 999_999 is dead, process.pid is alive.
    const startupMgr = new ScratchHomeManager({ baseRoot, realHomeDir: fakeHome, platform: 'darwin' });
    const swept = await startupMgr.sweepOrphanedRuns({
      isPidAlive: (pid) => pid === process.pid
    });
    expect(swept).toEqual({ removed: 1, kept: 2 });
    await expect(fs.access(orphanDir)).rejects.toThrow();
    await fs.access(liveRun.rootDir);
    await fs.access(markerlessDir);

    await liveMgr.cleanupAll();
  });

  it('cleans up ephemeral scratch dir on early setup failure and preserves real-Run scratch dir for Run cleanup (L157)', async () => {
    const root = await makeTempDir('schegent-sb-l157-');
    const ws = path.join(root, 'ws');
    const baseRoot = path.join(root, 'scratch-base');
    const fakeHome = path.join(root, 'fake-home');
    const fakeCli = path.join(root, 'bin', 'claude');
    const fakeBridge = path.join(root, 'dist', 'acp-stdio-bridge.js');
    await fs.mkdir(ws, { recursive: true });
    await fs.mkdir(fakeHome, { recursive: true });
    await fs.mkdir(path.dirname(fakeCli), { recursive: true });
    await fs.mkdir(path.dirname(fakeBridge), { recursive: true });
    await fs.writeFile(fakeCli, '#!/bin/sh\n', { mode: 0o755 });
    await fs.writeFile(fakeBridge, '// bridge\n', 'utf8');

    const runtime = createOsSandboxRuntime({
      readMode: () => 'seatbelt-darwin',
      scratchBaseRoot: baseRoot,
      realHomeDir: fakeHome,
      sandboxExecPath: process.execPath,
      // Invalid host triggers startSandboxEgressProxy failure after scratch HOME is created.
      providerHostsOverride: { claude: ['localhost'] }
    });

    try {
      // 1. ephemeralRun: true -> rejects and removes the temporary scratch directory.
      await expect(
        runtime.prepareAttempt({
          backend: 'claude',
          runId: 'ephemeral-watchdog-1',
          ephemeralRun: true,
          workspaceRoot: ws,
          resolvedCliPath: fakeCli,
          bridgeScriptPath: fakeBridge,
          sideEffects: 'none',
          platform: { os: 'darwin', arch: 'arm64', locality: 'local' }
        })
      ).rejects.toThrow(/hostname/i);
      const afterEphemeral = await fs.readdir(baseRoot);
      expect(afterEphemeral).toEqual([]);

      // 2. Real Run id (ephemeralRun omitted/false) -> rejects and keeps scratch root for Run-level cleanup.
      await expect(
        runtime.prepareAttempt({
          backend: 'claude',
          runId: 'real-run-l157',
          workspaceRoot: ws,
          resolvedCliPath: fakeCli,
          bridgeScriptPath: fakeBridge,
          sideEffects: 'workspace',
          platform: { os: 'darwin', arch: 'arm64', locality: 'local' }
        })
      ).rejects.toThrow(/hostname/i);
      const afterRealRun = await fs.readdir(baseRoot);
      expect(afterRealRun.length).toBe(1);
      expect(afterRealRun[0]).toMatch(/^real-run-l157-/);
    } finally {
      await runtime.cleanupAll();
    }
  });

  it('pins Claude settings under mode off when pinClaudeWhenOff is true while bypassing codex/agy, and denies /opt/homebrew/{var,etc} in Seatbelt', async () => {
    const root = await makeTempDir('schegent-sb-pinoff-');
    const ws = path.join(root, 'ws');
    const baseRoot = path.join(root, 'scratch-base');
    const fakeHome = path.join(root, 'fake-home');
    await fs.mkdir(ws, { recursive: true });
    await fs.mkdir(fakeHome, { recursive: true });

    const runtime = createOsSandboxRuntime({
      readMode: () => 'off',
      pinClaudeWhenOff: true,
      scratchBaseRoot: baseRoot,
      realHomeDir: fakeHome
    });

    try {
      const claudeRes = await runtime.prepareAttempt({
        backend: 'claude',
        runId: 'run-pinoff-1',
        workspaceRoot: ws,
        resolvedCliPath: '/bin/echo',
        sideEffects: 'workspace'
      });
      expect(claudeRes.outcome).toBe('wrapped');
      if (claudeRes.outcome !== 'wrapped') throw new Error('expected wrapped');
      expect(claudeRes.attempt.sandboxed).toBe(false);
      expect(claudeRes.attempt.envOverlay).toEqual({});
      expect(claudeRes.attempt.stagedAuthKind).toBe('none');
      expect(claudeRes.attempt.claudeSettingSources).toBe('user');
      expect(claudeRes.attempt.claudeDisableSlashCommands).toBe(true);
      expect(claudeRes.attempt.claudeSettingsPath).toBeTruthy();
      expect(claudeRes.attempt.wrapLaunch({ command: '/bin/echo', args: ['hi'] })).toEqual({
        command: '/bin/echo',
        args: ['hi']
      });
      const pinned = JSON.parse(await fs.readFile(claudeRes.attempt.claudeSettingsPath!, 'utf8')) as {
        disableAllHooks: boolean;
        enableAllProjectMcpServers: boolean;
      };
      expect(pinned.disableAllHooks).toBe(true);
      expect(pinned.enableAllProjectMcpServers).toBe(false);
      await claudeRes.attempt.dispose();

      // Native review keeps built-in slash commands enabled.
      const reviewRes = await runtime.prepareAttempt({
        backend: 'claude',
        runId: 'run-pinoff-1',
        workspaceRoot: ws,
        resolvedCliPath: '/bin/echo',
        sideEffects: 'none',
        isNativeReview: true
      });
      expect(reviewRes.outcome).toBe('wrapped');
      if (reviewRes.outcome === 'wrapped') {
        expect(reviewRes.attempt.claudeDisableSlashCommands).not.toBe(true);
        await reviewRes.attempt.dispose();
      }

      // Codex and Agy stay bypassed under mode off.
      expect(
        await runtime.prepareAttempt({
          backend: 'codex',
          runId: 'run-pinoff-1',
          workspaceRoot: ws,
          resolvedCliPath: '/bin/echo'
        })
      ).toEqual({ outcome: 'bypass' });
      expect(
        await runtime.prepareAttempt({
          backend: 'agy',
          runId: 'run-pinoff-1',
          workspaceRoot: ws,
          resolvedCliPath: '/bin/echo'
        })
      ).toEqual({ outcome: 'bypass' });
    } finally {
      await runtime.cleanupAll();
    }

    const sbpl = buildSeatbeltProfile({
      backend: 'claude',
      workspaceRoot: ws,
      scratchHomeDir: path.join(root, 'sh'),
      scratchTmpDir: path.join(root, 'st'),
      writeProfile: 'workspace-write',
      realHomeDir: fakeHome,
      executableReadSubpaths: ['/usr/local/bin'],
      allowReadOnlyKeychains: false,
      proxyPort: 44321,
      allowAllLoopback: false
    });
    expect(sbpl).toContain('(deny file-read* file-write* (subpath "/opt/homebrew/var") (subpath "/opt/homebrew/etc"))');
  });
});
