#!/usr/bin/env node
// FR-R9-01 — repeatable, off-gate live qualification runner for macOS `darwin/arm64`
// Seatbelt (`sandbox-exec`) + per-Run scratch `HOME` + loopback allowlisting CONNECT proxy
// + Claude `--settings` pinning over the shipped ACP transports:
//   - `claude`: `dist/acp-stdio-bridge.js` (`claude-acp-bridge`)
//   - `agy`: `agy acp --stdio --disable-telemetry` (`agy-acp-native`)
//
// M140: loads the shipped TypeScript modules (`seatbelt-profile.ts`, `sandbox-egress-proxy.ts`,
// `claude-settings-pin.ts`, `contracts/os-sandbox.ts`) via `esbuild` so qualification always
// exercises the exact shipped code rather than inline copies.
// L058: registers `SIGINT`/`SIGTERM`/`SIGHUP` handlers before creating scratch directories so
// interrupting the script stops active child process groups and removes staged credential copies.
//
// Deliberately off-gate (requires authenticated local CLIs and live provider network).
// Never prints or reads real credential contents. Cleans up all temp directories in `finally`.

import { spawn, spawnSync } from 'node:child_process';
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { invokedAsScript } from './invoked-as-script.mjs';

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(SCRIPT_PATH), '..');
const BRIDGE_PATH = path.join(REPO_ROOT, 'dist', 'acp-stdio-bridge.js');
const QUAL_TEMP_PREFIX = 'schegent-r9-qual-';
const TURN_TIMEOUT_MS = 60_000;
const CLEANUP_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'];

const require = createRequire(import.meta.url);

/**
 * M140 — Bundle and load the shipped `src/services/os-sandbox/*` and `src/contracts/os-sandbox.ts`
 * modules into a temporary CJS bundle inside `scratchRoot` via the repo's `esbuild` dependency.
 */
export async function loadShippedOsSandboxModules(scratchRoot) {
  const esbuild = require(path.join(REPO_ROOT, 'node_modules', 'esbuild'));
  const bundlePath = path.join(scratchRoot, 'shipped-os-sandbox.cjs');
  await esbuild.build({
    stdin: {
      contents: [
        "export { buildSeatbeltProfile, canonicalizeSandboxPath, MACOS_SANDBOX_EXEC_PATH } from './src/services/os-sandbox/seatbelt-profile.ts';",
        "export { startSandboxEgressProxy } from './src/services/os-sandbox/sandbox-egress-proxy.ts';",
        "export { buildPinnedClaudeSettings } from './src/services/os-sandbox/claude-settings-pin.ts';",
        "export { DEFAULT_SANDBOX_PROVIDER_HOSTS } from './src/contracts/os-sandbox.ts';"
      ].join('\n'),
      resolveDir: REPO_ROOT,
      loader: 'ts'
    },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    outfile: bundlePath,
    logLevel: 'silent'
  });
  return require(bundlePath);
}

function whichBinary(name) {
  const res = spawnSync('/usr/bin/which', [name], { encoding: 'utf8', shell: false });
  if (res.status !== 0) return null;
  const p = res.stdout.trim();
  return p.length > 0 ? p : null;
}

function readVersion(bin) {
  const res = spawnSync(bin, ['--version'], { encoding: 'utf8', shell: false, timeout: 15_000 });
  return res.status === 0 ? res.stdout.trim().split(/\r?\n/)[0] ?? 'unknown' : 'unknown';
}

function readMacOsVersion() {
  const prod = spawnSync('/usr/bin/sw_vers', ['-productVersion'], { encoding: 'utf8', shell: false });
  const build = spawnSync('/usr/bin/sw_vers', ['-buildVersion'], { encoding: 'utf8', shell: false });
  return {
    productVersion: prod.status === 0 ? prod.stdout.trim() : 'unknown',
    buildVersion: build.status === 0 ? build.stdout.trim() : 'unknown'
  };
}

/** Copy a single non-symlinked regular auth file atomically with mode `0o600`, zeroing the buffer. */
function copyAuthFilePrivateSync(srcPath, dstPath) {
  const noFollow = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;
  let fd;
  try {
    fd = openSync(srcPath, fsConstants.O_RDONLY | noFollow);
  } catch {
    return false;
  }
  let buf;
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > 1024 * 1024) return false;
    buf = readFileSync(fd);
  } finally {
    try {
      closeSync(fd);
    } catch {
      // Ignore close error after read.
    }
  }
  try {
    writeFileSync(dstPath, buf, { mode: 0o600, flag: 'wx' });
    return true;
  } finally {
    buf.fill(0);
  }
}

function isRealDirSync(targetPath) {
  try {
    const st = lstatSync(targetPath);
    return !st.isSymbolicLink() && st.isDirectory();
  } catch {
    return false;
  }
}

function removeOwnQualRootSync(dir, tmpRoot) {
  if (!dir || !tmpRoot) return;
  try {
    const ours =
      path.dirname(dir) === tmpRoot &&
      path.basename(dir).startsWith(QUAL_TEMP_PREFIX) &&
      !lstatSync(dir).isSymbolicLink() &&
      lstatSync(dir).isDirectory();
    if (ours) {
      rmSync(dir, { recursive: true, force: true });
    }
  } catch {
    // Best-effort removal on exit or signal.
  }
}

function terminateTrackedChildrenSync(activeChildPids) {
  for (const pid of [...activeChildPids]) {
    if (!Number.isSafeInteger(pid) || pid <= 0) continue;
    try {
      process.kill(-pid, 'SIGTERM');
    } catch {
      try {
        process.kill(pid, 'SIGTERM');
      } catch {
        // Already exited.
      }
    }
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Already exited.
      }
    }
  }
  activeChildPids.clear();
}

function runSingleAcpProcess({
  command,
  args,
  cwd,
  env,
  prompt,
  loadSessionId = null,
  providerSessionId = null,
  activeChildPids
}) {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd,
      env,
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: true
    });
    if (typeof child.pid === 'number') {
      activeChildPids.add(child.pid);
    }
    let buf = '';
    let stderr = '';
    let text = '';
    let observedProviderSid = null;
    let acpSessionId = null;
    let settled = false;
    let step = 'initialize';
    let nextId = 1;
    const pending = new Map();

    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child.stdin.end();
      } catch {
        // Ignore pipe teardown error.
      }
      if (typeof child.pid === 'number') {
        try {
          process.kill(-child.pid, 'SIGTERM');
        } catch {
          // Process already gone.
        }
      }
      setTimeout(() => {
        if (typeof child.pid === 'number') {
          try {
            process.kill(-child.pid, 'SIGKILL');
          } catch {
            // Process already reaped.
          }
          activeChildPids.delete(child.pid);
        }
        resolve({
          ...outcome,
          step,
          acpSessionId,
          providerSessionId: observedProviderSid,
          text: text.trim().slice(0, 200),
          stderrTail: stderr.trim().slice(-300)
        });
      }, 150);
    };

    const timer = setTimeout(() => finish({ ok: false, error: 'timeout' }), TURN_TIMEOUT_MS);
    child.stdin.on('error', (err) => {
      if (!settled) finish({ ok: false, error: `stdin:${err.code ?? err.message}` });
    });
    const safeWriteStdin = (line) => {
      if (!settled && !child.stdin.destroyed && child.stdin.writable) {
        child.stdin.write(line);
      }
    };
    const call = (method, params) => {
      const id = nextId++;
      safeWriteStdin(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      return new Promise((r) => pending.set(id, r));
    };

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      if (stderr.length < 16_384) stderr += chunk;
    });
    child.on('error', (err) => finish({ ok: false, error: err.message }));
    child.on('exit', (code, signal) => {
      if (!settled) finish({ ok: false, error: `exit:${String(code)}:${String(signal)}` });
    });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.id !== undefined && pending.has(msg.id)) {
          const cb = pending.get(msg.id);
          pending.delete(msg.id);
          cb(msg);
        } else if (msg.method === 'session/update') {
          const update = msg.params?.update;
          if (update?.sessionUpdate === 'agent_message_chunk' && typeof update?.content?.text === 'string') {
            if (step === 'session/prompt') {
              text += update.content.text;
            }
          }
          if (typeof msg.params?._meta?.providerSessionId === 'string') {
            observedProviderSid = msg.params._meta.providerSessionId;
          }
        } else if (msg.id !== undefined && msg.method) {
          safeWriteStdin(
            `${JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'denied' } })}\n`
          );
        }
      }
    });

    (async () => {
      step = 'initialize';
      const init = await call('initialize', { protocolVersion: 1, clientCapabilities: {} });
      if (init.error) return finish({ ok: false, error: `init:${init.error.message}` });

      if (loadSessionId !== null) {
        step = 'session/load';
        const params = {
          sessionId: loadSessionId,
          cwd,
          mcpServers: [],
          ...(providerSessionId !== null ? { _meta: { providerSessionId } } : {})
        };
        const loaded = await call('session/load', params);
        if (loaded.error) return finish({ ok: false, error: `load:${loaded.error.message}` });
        acpSessionId = loadSessionId;
      } else {
        step = 'session/new';
        const created = await call('session/new', { cwd, mcpServers: [] });
        if (created.error || !created.result?.sessionId) {
          return finish({ ok: false, error: `new:${created.error?.message ?? 'no-session'}` });
        }
        acpSessionId = created.result.sessionId;
      }

      step = 'session/prompt';
      const turn = await call('session/prompt', {
        sessionId: acpSessionId,
        prompt: [{ type: 'text', text: prompt }]
      });
      if (turn.error) return finish({ ok: false, error: `prompt:${turn.error.message}` });
      finish({ ok: true, stopReason: turn.result?.stopReason ?? null });
    })().catch((err) => finish({ ok: false, error: err.message }));
  });
}

async function runNegativeProbes(sandboxExec, sbPath, proxyPort, synthCredFiles, outsideDir, activeChildPids) {
  const directTcp = spawnSync(
    sandboxExec,
    [
      '-f',
      sbPath,
      process.execPath,
      '-e',
      'require("net").connect(443,"1.1.1.1").on("error",e=>{console.log(e.code);process.exit(42);}).on("connect",()=>process.exit(0));'
    ],
    { encoding: 'utf8', shell: false, timeout: 10_000 }
  );
  const directUdp = spawnSync(
    sandboxExec,
    [
      '-f',
      sbPath,
      process.execPath,
      '-e',
      'const s=require("dgram").createSocket("udp4");const done=(e)=>{console.log(e?e.code:"SENT");try{s.close();}catch{}process.exit(e?43:0);};s.once("error",done);s.send(Buffer.from([0]),53,"1.1.1.1",done);'
    ],
    { encoding: 'utf8', shell: false, timeout: 10_000 }
  );
  const childTcp = spawnSync(
    sandboxExec,
    [
      '-f',
      sbPath,
      '/bin/sh',
      '-c',
      `${JSON.stringify(process.execPath)} -e 'require("net").connect(443,"1.1.1.1").on("error",e=>{console.log(e.code);process.exit(44);}).on("connect",()=>process.exit(0));'`
    ],
    { encoding: 'utf8', shell: false, timeout: 10_000 }
  );
  const proxyReq = (raw) =>
    new Promise((resolve) => {
      const child = spawn(
        sandboxExec,
        [
          '-f',
          sbPath,
          process.execPath,
          '-e',
          `const s=require("net").connect(${proxyPort},"127.0.0.1",()=>{s.write(${JSON.stringify(raw)});});let d="";s.on("data",c=>d+=c);s.on("end",()=>{console.log(d.split("\\r\\n")[0]);process.exit(d.includes("403")?45:1);});s.on("error",()=>process.exit(2));`
        ],
        { shell: false, stdio: ['ignore', 'pipe', 'ignore'], detached: true }
      );
      if (typeof child.pid === 'number') {
        activeChildPids.add(child.pid);
      }
      const cleanupChild = () => {
        if (typeof child.pid === 'number') {
          activeChildPids.delete(child.pid);
        }
      };
      const t = setTimeout(() => {
        if (typeof child.pid === 'number') {
          try {
            process.kill(-child.pid, 'SIGKILL');
          } catch {
            // Already exited.
          }
        }
      }, 10_000);
      child.on('error', () => {
        clearTimeout(t);
        cleanupChild();
        resolve({ status: null });
      });
      child.on('close', (status) => {
        clearTimeout(t);
        cleanupChild();
        resolve({ status });
      });
    });
  const proxyDisallowedHost = await proxyReq('CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n\r\n');
  const proxyLiteralIp = await proxyReq('CONNECT 1.1.1.1:443 HTTP/1.1\r\nHost: 1.1.1.1:443\r\n\r\n');
  const proxyPlainHttp = await proxyReq('GET http://example.com/ HTTP/1.1\r\nHost: example.com\r\nConnection: close\r\n\r\n');

  const credRefusals = {};
  for (const [label, file] of Object.entries(synthCredFiles)) {
    const r = spawnSync(sandboxExec, ['-f', sbPath, '/bin/cat', file], { encoding: 'utf8', shell: false });
    credRefusals[label] = r.status !== 0 && r.stdout === '';
  }

  const outFile = path.join(outsideDir, `escape-${Date.now()}.txt`);
  const outWrite = spawnSync(
    sandboxExec,
    ['-f', sbPath, '/bin/sh', '-c', `echo x > ${JSON.stringify(outFile)}`],
    { encoding: 'utf8', shell: false }
  );

  return {
    directIpv4TcpRefused: directTcp.status === 42 && directTcp.stdout.trim() === 'EPERM',
    directUdpDnsRefused: directUdp.status === 43 && directUdp.stdout.trim() === 'EPERM',
    childDirectTcpRefused: childTcp.status === 44 && childTcp.stdout.trim() === 'EPERM',
    proxyDisallowedHostRefused403: proxyDisallowedHost.status === 45,
    proxyLiteralIpRefused403: proxyLiteralIp.status === 45,
    proxyPlainHttpRefused403: proxyPlainHttp.status === 45,
    syntheticCredReadsRefused: credRefusals,
    outsideWorkspaceWriteRefused: outWrite.status !== 0 && !existsSync(outFile)
  };
}

function runWorkflowWriteChecks(shipped, root, realHome, synthCredsDir, proxyPort) {
  const sandboxExec = shipped.MACOS_SANDBOX_EXEC_PATH;
  const ws = path.join(root, 'wf-ws');
  const sh = path.join(root, 'wf-home');
  const st = path.join(root, 'wf-tmp');
  const sidecarDir = path.join(ws, '.schegent', 'runs', 'qual');
  const sidecar = path.join(sidecarDir, 'phase-message.env');
  mkdirSync(sidecarDir, { recursive: true });
  mkdirSync(sh, { recursive: true, mode: 0o700 });
  mkdirSync(st, { recursive: true, mode: 0o700 });
  spawnSync('git', ['init', '--quiet'], { cwd: ws, shell: false });

  const writeProfileFile = (name, writeProfile, extraWritePaths = []) => {
    const p = path.join(st, `${name}.sb`);
    writeFileSync(
      p,
      shipped.buildSeatbeltProfile({
        backend: 'claude',
        workspaceRoot: ws,
        scratchHomeDir: sh,
        scratchTmpDir: st,
        writeProfile,
        realHomeDir: realHome,
        executableReadSubpaths: [path.dirname(process.execPath)],
        allowReadOnlyKeychains: false,
        extraWritePaths,
        extraDenyReadPaths: [synthCredsDir],
        proxyPort,
        allowAllLoopback: false
      }),
      { mode: 0o600 }
    );
    return p;
  };

  const gitSb = writeProfileFile('git', 'git-write');
  const gitRes = spawnSync(
    sandboxExec,
    ['-f', gitSb, '/bin/sh', '-c', 'echo s > spec.md && git add spec.md && git -c user.name=Q -c user.email=q@e commit --quiet -m init'],
    { cwd: ws, shell: false, env: { PATH: process.env.PATH, HOME: sh, TMPDIR: st } }
  );

  const wsSb = writeProfileFile('ws', 'workspace-write', [sidecar]);
  const wsRes = spawnSync(
    sandboxExec,
    ['-f', wsSb, '--', '/bin/sh', '-c', `echo c >> spec.md && echo SCHEGENT_FEATURE_DIR=specs/001 > ${JSON.stringify(sidecar)} && git status --short`],
    { cwd: ws, shell: false, env: { PATH: process.env.PATH, HOME: sh, TMPDIR: st, GIT_OPTIONAL_LOCKS: '0' } }
  );
  const wsSchegentAuditDeny = spawnSync(
    sandboxExec,
    ['-f', wsSb, '--', '/bin/sh', '-c', 'echo forged > .schegent/audit.log'],
    { cwd: ws, shell: false }
  );
  const wsGitDeny = spawnSync(
    sandboxExec,
    ['-f', wsSb, '--', '/bin/sh', '-c', 'echo hook > .git/hooks/blocked'],
    { cwd: ws, shell: false }
  );

  rmSync(sidecar, { force: true });
  const roSb = writeProfileFile('ro', 'read-only', [sidecar]);
  const roDeny = spawnSync(
    sandboxExec,
    ['-f', roSb, '--', '/bin/sh', '-c', 'echo no > blocked.md'],
    { cwd: ws, shell: false }
  );
  const roSidecar = spawnSync(
    sandboxExec,
    ['-f', roSb, '--', '/bin/sh', '-c', `echo SCHEGENT_FEATURE_DIR=specs/002 > ${JSON.stringify(sidecar)}`],
    { cwd: ws, shell: false }
  );

  return {
    gitWriteCommitAllowed: gitRes.status === 0,
    workspaceWriteEditAndSidecarAllowed: wsRes.status === 0,
    workspaceWriteSchegentAuditDenied:
      wsSchegentAuditDeny.status !== 0 && !existsSync(path.join(ws, '.schegent', 'audit.log')),
    workspaceWriteGitDenied: wsGitDeny.status !== 0 && !existsSync(path.join(ws, '.git', 'hooks', 'blocked')),
    readOnlyWorkspaceWriteDenied: roDeny.status !== 0 && !existsSync(path.join(ws, 'blocked.md')),
    readOnlyAuthorizedSidecarAllowed:
      roSidecar.status === 0 && readFileSync(sidecar, 'utf8').trim() === 'SCHEGENT_FEATURE_DIR=specs/002'
  };
}

async function main() {
  if (process.platform !== 'darwin' || process.arch !== 'arm64' || !existsSync('/usr/bin/sandbox-exec')) {
    console.error('sandbox-profile-qualify requires local darwin/arm64 with /usr/bin/sandbox-exec.');
    process.exit(2);
  }
  if (!existsSync(BRIDGE_PATH)) {
    console.error('Missing dist/acp-stdio-bridge.js; run `npm run build:host` first.');
    process.exit(2);
  }

  const realHome = realpathSync(os.homedir());
  const tmpRoot = realpathSync(os.tmpdir());
  const activeChildPids = new Set();
  let root;

  // L058: register signal cleanup handlers BEFORE creating the temp directory so interrupting
  // at any point stops child process groups and deletes staged credential copies.
  const onSignal = (signal) => {
    terminateTrackedChildrenSync(activeChildPids);
    removeOwnQualRootSync(root, tmpRoot);
    const code = signal === 'SIGINT' ? 130 : signal === 'SIGTERM' ? 143 : 129;
    process.exit(code);
  };
  for (const sig of CLEANUP_SIGNALS) {
    process.on(sig, onSignal);
  }

  try {
    root = realpathSync(mkdtempSync(path.join(tmpRoot, QUAL_TEMP_PREFIX)));
    const shipped = await loadShippedOsSandboxModules(root);
    const sandboxExec = shipped.MACOS_SANDBOX_EXEC_PATH;

    const report = {
      schemaVersion: 1,
      observedAt: new Date().toISOString(),
      shippedModulesLoaded: true,
      platform: {
        os: process.platform,
        arch: process.arch,
        ...readMacOsVersion()
      },
      nodeVersion: process.version,
      sandboxExecPath: sandboxExec,
      linux: {
        status: 'deferred-unqualified',
        bwrapAvailable: whichBinary('bwrap') !== null,
        reason: 'Linux host and bubblewrap/Landlock are unobserved on this darwin/arm64 checkout.'
      },
      workflowWriteChecks: null,
      profiles: {}
    };

    const outsideDir = path.join(root, 'outside');
    const synthDir = path.join(root, 'synth-creds');
    mkdirSync(outsideDir, { recursive: true });
    for (const sub of ['.ssh', '.aws', '.gnupg', 'chrome']) {
      mkdirSync(path.join(synthDir, sub), { recursive: true });
    }
    const synthCredFiles = {
      ssh: path.join(synthDir, '.ssh', 'id_rsa'),
      aws: path.join(synthDir, '.aws', 'credentials'),
      gnupg: path.join(synthDir, '.gnupg', 'secring.gpg'),
      browser: path.join(synthDir, 'chrome', 'Cookies')
    };
    for (const file of Object.values(synthCredFiles)) {
      writeFileSync(file, 'SYNTHETIC_CREDENTIAL_FIXTURE\n', { mode: 0o600 });
    }

    report.workflowWriteChecks = runWorkflowWriteChecks(shipped, root, realHome, synthDir, 65001);

    // 1. Claude (`claude-acp-bridge` via `dist/acp-stdio-bridge.js`)
    const claudeBin = whichBinary('claude');
    if (claudeBin) {
      const ws = path.join(root, 'claude-ws');
      const sh = path.join(root, 'claude-home');
      const st = path.join(root, 'claude-tmp');
      const ctrl = path.join(root, 'claude-control');
      mkdirSync(ws, { recursive: true });
      mkdirSync(path.join(sh, '.claude'), { recursive: true, mode: 0o700 });
      mkdirSync(st, { recursive: true, mode: 0o700 });
      mkdirSync(ctrl, { recursive: true, mode: 0o700 });
      spawnSync('git', ['init', '--quiet'], { cwd: ws, shell: false });

      let stagedAuthKind = 'none';
      const disclosedResiduals = [];
      const credSrc = path.join(realHome, '.claude', '.credentials.json');
      if (copyAuthFilePrivateSync(credSrc, path.join(sh, '.claude', '.credentials.json'))) {
        stagedAuthKind = 'credentials-file';
        disclosedResiduals.push('staged-claude-credentials-file-in-scratch-home');
      } else if (isRealDirSync(path.join(realHome, 'Library', 'Keychains'))) {
        mkdirSync(path.join(sh, 'Library'), { recursive: true, mode: 0o700 });
        symlinkSync(path.join(realHome, 'Library', 'Keychains'), path.join(sh, 'Library', 'Keychains'));
        stagedAuthKind = 'keychain-symlink';
        disclosedResiduals.push('darwin-keychain-read-only-and-securityd-mach-lookup');
      }

      const pinnedSettings = path.join(ctrl, 'claude-settings.json');
      const pinnedDoc = shipped.buildPinnedClaudeSettings({
        writeProfile: 'workspace-write',
        realHomeDir: realHome
      });
      writeFileSync(pinnedSettings, JSON.stringify(pinnedDoc), { mode: 0o600 });

      const proxy = await shipped.startSandboxEgressProxy({
        allowedHosts: shipped.DEFAULT_SANDBOX_PROVIDER_HOSTS.claude
      });
      try {
        const claudeReal = shipped.canonicalizeSandboxPath(claudeBin);
        const sbPath = path.join(ctrl, 'claude.sb');
        writeFileSync(
          sbPath,
          shipped.buildSeatbeltProfile({
            backend: 'claude',
            workspaceRoot: ws,
            scratchHomeDir: sh,
            scratchTmpDir: st,
            readOnlyControlDir: ctrl,
            writeProfile: 'workspace-write',
            realHomeDir: realHome,
            executableReadSubpaths: [
              path.dirname(process.execPath),
              path.dirname(claudeBin),
              path.dirname(claudeReal),
              path.dirname(BRIDGE_PATH)
            ],
            executableReadLiterals: [path.join(REPO_ROOT, 'package.json')],
            allowReadOnlyKeychains: stagedAuthKind === 'keychain-symlink',
            extraDenyReadPaths: [synthDir],
            proxyPort: proxy.port,
            allowAllLoopback: false
          }),
          { mode: 0o600 }
        );

        const negativeProbes = await runNegativeProbes(
          sandboxExec,
          sbPath,
          proxy.port,
          synthCredFiles,
          outsideDir,
          activeChildPids
        );
        const env = {
          PATH: process.env.PATH,
          HOME: sh,
          USER: process.env.USER,
          LOGNAME: process.env.LOGNAME,
          TMPDIR: st,
          TMP: st,
          TEMP: st,
          XDG_CONFIG_HOME: path.join(sh, '.config'),
          XDG_DATA_HOME: path.join(sh, '.local', 'share'),
          XDG_CACHE_HOME: path.join(sh, '.cache'),
          CLAUDE_CODE_TMPDIR: st,
          LANG: 'en_US.UTF-8',
          HTTPS_PROXY: `http://127.0.0.1:${proxy.port}`,
          HTTP_PROXY: `http://127.0.0.1:${proxy.port}`,
          https_proxy: `http://127.0.0.1:${proxy.port}`,
          http_proxy: `http://127.0.0.1:${proxy.port}`,
          NO_PROXY: 'localhost,127.0.0.1',
          no_proxy: 'localhost,127.0.0.1',
          GIT_OPTIONAL_LOCKS: '0',
          ELECTRON_RUN_AS_NODE: '1'
        };
        delete env.ALL_PROXY;
        delete env.all_proxy;
        delete env.CLAUDE_CONFIG_DIR;
        const bridgeArgs = [
          '-f',
          sbPath,
          '--',
          process.execPath,
          BRIDGE_PATH,
          '--backend',
          'claude',
          '--cli',
          claudeBin,
          '--permission-flag',
          '--dangerously-skip-permissions',
          '--claude-settings',
          pinnedSettings,
          '--claude-setting-sources',
          'user',
          '--claude-disable-slash-commands'
        ];
        const nonce = 'ALPHA7391';
        const t1 = await runSingleAcpProcess({
          command: sandboxExec,
          args: bridgeArgs,
          cwd: ws,
          env,
          prompt: `Remember code ${nonce}. Reply with exactly ACK_${nonce} and do not run tools.`,
          activeChildPids
        });
        const t2 =
          t1.ok && t1.acpSessionId && t1.providerSessionId
            ? await runSingleAcpProcess({
                command: sandboxExec,
                args: bridgeArgs,
                cwd: ws,
                env,
                loadSessionId: t1.acpSessionId,
                providerSessionId: t1.providerSessionId,
                prompt: 'What code did I ask you to remember in the previous turn? Reply with only that code and do not run tools.',
                activeChildPids
              })
            : { ok: false, error: 'skipped-after-turn1-failure', text: '' };

        const stats = proxy.snapshotStats();
        report.profiles.claude = {
          cliVersion: readVersion(claudeBin),
          transport: 'bridge-stdio-v1 (claude-acp-bridge)',
          stagedAuthKind,
          disclosedResiduals,
          pinnedSettingsUsed: true,
          turn1Ok: t1.ok,
          turn1Reply: t1.text,
          turn1Error: t1.ok ? null : t1.error,
          crossProcessResumeTurn2Ok: t2.ok,
          turn2Reply: t2.text,
          turn2Error: t2.ok ? null : t2.error,
          sessionContinuityVerified: t2.ok && t2.text.includes(nonce),
          egress: stats,
          negativeProbes
        };
      } finally {
        await proxy.close();
      }
    }

    // 2. Agy (`agy-acp-native` via `agy acp --stdio --disable-telemetry`)
    const agyBin = whichBinary('agy');
    if (agyBin) {
      const ws = path.join(root, 'agy-ws');
      const sh = path.join(root, 'agy-home');
      const st = path.join(root, 'agy-tmp');
      const ctrl = path.join(root, 'agy-control');
      const agyAppDir = path.join(sh, '.gemini', 'antigravity-cli');
      mkdirSync(ws, { recursive: true });
      mkdirSync(agyAppDir, { recursive: true, mode: 0o700 });
      mkdirSync(st, { recursive: true, mode: 0o700 });
      mkdirSync(ctrl, { recursive: true, mode: 0o700 });
      spawnSync('git', ['init', '--quiet'], { cwd: ws, shell: false });

      let stagedAuthKind = 'none';
      const disclosedResiduals = ['agy-loopback-wildcard-for-local-language-server'];
      const srcAgyDir = path.join(realHome, '.gemini', 'antigravity-cli');
      for (const name of ['antigravity-oauth-token', 'installation_id']) {
        const src = path.join(srcAgyDir, name);
        if (copyAuthFilePrivateSync(src, path.join(agyAppDir, name))) {
          if (name === 'antigravity-oauth-token') {
            stagedAuthKind = 'oauth-token-copy';
            disclosedResiduals.unshift('staged-agy-oauth-token-in-scratch-home');
          }
        }
      }

      const proxy = await shipped.startSandboxEgressProxy({
        allowedHosts: shipped.DEFAULT_SANDBOX_PROVIDER_HOSTS.agy
      });
      try {
        const agyReal = shipped.canonicalizeSandboxPath(agyBin);
        const sbPath = path.join(ctrl, 'agy.sb');
        writeFileSync(
          sbPath,
          shipped.buildSeatbeltProfile({
            backend: 'agy',
            workspaceRoot: ws,
            scratchHomeDir: sh,
            scratchTmpDir: st,
            readOnlyControlDir: ctrl,
            writeProfile: 'workspace-write',
            realHomeDir: realHome,
            executableReadSubpaths: [
              path.dirname(process.execPath),
              path.dirname(agyBin),
              path.dirname(agyReal)
            ],
            allowReadOnlyKeychains: false,
            extraDenyReadPaths: [synthDir],
            proxyPort: proxy.port,
            allowAllLoopback: true
          }),
          { mode: 0o600 }
        );

        const negativeProbes = await runNegativeProbes(
          sandboxExec,
          sbPath,
          proxy.port,
          synthCredFiles,
          outsideDir,
          activeChildPids
        );
        const env = {
          PATH: process.env.PATH,
          HOME: sh,
          USER: process.env.USER,
          LOGNAME: process.env.LOGNAME,
          TMPDIR: st,
          TMP: st,
          TEMP: st,
          XDG_CONFIG_HOME: path.join(sh, '.config'),
          XDG_DATA_HOME: path.join(sh, '.local', 'share'),
          XDG_CACHE_HOME: path.join(sh, '.cache'),
          LANG: 'en_US.UTF-8',
          HTTPS_PROXY: `http://127.0.0.1:${proxy.port}`,
          HTTP_PROXY: `http://127.0.0.1:${proxy.port}`,
          https_proxy: `http://127.0.0.1:${proxy.port}`,
          http_proxy: `http://127.0.0.1:${proxy.port}`,
          NO_PROXY: 'localhost,127.0.0.1',
          no_proxy: 'localhost,127.0.0.1',
          GIT_OPTIONAL_LOCKS: '0'
        };
        const agyArgs = ['-f', sbPath, '--', agyBin, 'acp', '--stdio', '--disable-telemetry', '--dangerously-skip-permissions'];
        const nonce = 'BRAVO4826';
        const t1 = await runSingleAcpProcess({
          command: sandboxExec,
          args: agyArgs,
          cwd: ws,
          env,
          prompt: `Remember code ${nonce}. Reply with exactly ACK_${nonce} and do not run tools.`,
          activeChildPids
        });
        const t2 =
          t1.ok && t1.acpSessionId
            ? await runSingleAcpProcess({
                command: sandboxExec,
                args: agyArgs,
                cwd: ws,
                env,
                loadSessionId: t1.acpSessionId,
                prompt: 'What code did I ask you to remember in the previous turn? Reply with only that code and do not run tools.',
                activeChildPids
              })
            : { ok: false, error: 'skipped-after-turn1-failure', text: '' };

        const stats = proxy.snapshotStats();
        report.profiles.agy = {
          cliVersion: readVersion(agyBin),
          transport: 'native-stdio-v1 (agy-acp-native)',
          stagedAuthKind,
          disclosedResiduals,
          pinnedSettingsUsed: false,
          turn1Ok: t1.ok,
          turn1Reply: t1.text,
          turn1Error: t1.ok ? null : t1.error,
          crossProcessResumeTurn2Ok: t2.ok,
          turn2Reply: t2.text,
          turn2Error: t2.ok ? null : t2.error,
          sessionContinuityVerified: t2.ok && t2.text.includes(nonce),
          egress: stats,
          negativeProbes
        };
      } finally {
        await proxy.close();
      }
    }

    console.log(JSON.stringify(report, null, 2));
    const allBooleansTrue = (obj) => {
      if (!obj || typeof obj !== 'object') return false;
      const values = Object.values(obj);
      return values.length > 0 && values.every((v) => (typeof v === 'boolean' ? v === true : allBooleansTrue(v)));
    };
    const profilePassed = (p) =>
      p?.turn1Ok === true &&
      p?.crossProcessResumeTurn2Ok === true &&
      p?.sessionContinuityVerified === true &&
      allBooleansTrue(p?.negativeProbes);
    const workflowOk = allBooleansTrue(report.workflowWriteChecks);
    process.exitCode = workflowOk && profilePassed(report.profiles.claude) && profilePassed(report.profiles.agy) ? 0 : 1;
  } finally {
    terminateTrackedChildrenSync(activeChildPids);
    removeOwnQualRootSync(root, tmpRoot);
    for (const sig of CLEANUP_SIGNALS) {
      process.off(sig, onSignal);
    }
  }
}

if (invokedAsScript(import.meta.url)) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
