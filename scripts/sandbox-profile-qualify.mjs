#!/usr/bin/env node
// FR-R9-01 — repeatable, off-gate live qualification runner for macOS `darwin/arm64`
// Seatbelt (`sandbox-exec`) + per-Run scratch `HOME` + loopback allowlisting CONNECT proxy
// + Claude `--settings` pinning over the shipped ACP transports:
//   - `claude`: `dist/acp-stdio-bridge.js` (`claude-acp-bridge`)
//   - `agy`: `agy acp --stdio --disable-telemetry` (`agy-acp-native`)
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
import dns from 'node:dns';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BRIDGE_PATH = path.join(REPO_ROOT, 'dist', 'acp-stdio-bridge.js');
const SANDBOX_EXEC = '/usr/bin/sandbox-exec';
const TURN_TIMEOUT_MS = 60_000;

const PROVIDER_HOSTS = {
  claude: ['api.anthropic.com'],
  agy: [
    'oauth2.googleapis.com',
    'www.googleapis.com',
    'daily-cloudcode-pa.googleapis.com',
    'aicode.googleapis.com'
  ]
};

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

const FORBIDDEN_PATH_CHARS_RE = /[\0\r\n]/;
const STRICT_PORT_RE = /^[1-9]\d{0,4}$/;
const BASE_MACH_SERVICES = [
  'com.apple.system.logger',
  'com.apple.system.notification_center',
  'com.apple.system.opendirectoryd.libinfo',
  'com.apple.system.opendirectoryd.membership',
  'com.apple.bsd.dirhelper',
  'com.apple.cfprefsd.daemon',
  'com.apple.cfprefsd.agent',
  'com.apple.CoreServices.coreservicesd',
  'com.apple.distributed_notifications@Uv3',
  'com.apple.trustd',
  'com.apple.trustd.agent',
  'com.apple.FSEvents',
  'com.apple.analyticsd'
];
const KEYCHAIN_MACH_SERVICES = [
  'com.apple.SecurityServer',
  'com.apple.securityd',
  'com.apple.securityd.xpc',
  'com.apple.security.agent',
  'com.apple.ocspd'
];

function canonicalizeWithTail(rawPath) {
  if (typeof rawPath !== 'string' || rawPath.length === 0 || FORBIDDEN_PATH_CHARS_RE.test(rawPath)) {
    throw new Error('Invalid sandbox path: empty or contains control characters.');
  }
  if (!path.isAbsolute(rawPath)) {
    throw new Error('Invalid sandbox path: must be absolute.');
  }
  const realFn = typeof realpathSync.native === 'function' ? realpathSync.native : realpathSync;
  const tail = [];
  let cursor = path.resolve(rawPath);
  for (;;) {
    try {
      const real = realFn(cursor);
      return tail.length === 0 ? real : path.join(real, ...tail.reverse());
    } catch (err) {
      if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR') throw err;
      const parent = path.dirname(cursor);
      if (parent === cursor) return path.resolve(rawPath);
      tail.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

function quoteSbpl(p) {
  const canonical = canonicalizeWithTail(p);
  return `"${canonical.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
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

function endSocketWithStatus(socket, payload) {
  if (socket.destroyed) return;
  try {
    socket.end(payload);
  } catch {
    socket.destroy();
    return;
  }
  const t = setTimeout(() => {
    if (!socket.destroyed) socket.destroy();
  }, 500);
  t.unref();
  socket.once('close', () => clearTimeout(t));
}

function isNonGlobalIpv4(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b, c] = parts;
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0 && (c === 0 || c === 2)) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113) ||
    a >= 224
  );
}

function isNonGlobalIp(ip) {
  const v = net.isIP(ip);
  if (v === 4) return isNonGlobalIpv4(ip);
  if (v !== 6) return true;
  const lower = ip.split('%')[0].toLowerCase();
  if (lower === '::' || lower === '::1') return true;
  if (lower.startsWith('::ffff:')) {
    const tail = lower.slice(7);
    if (net.isIP(tail) === 4) return isNonGlobalIpv4(tail);
    const hexMatch = /^(?:0:)?([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(tail);
    if (hexMatch) {
      const hi = Number.parseInt(hexMatch[1], 16);
      const lo = Number.parseInt(hexMatch[2], 16);
      return isNonGlobalIpv4(`${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`);
    }
    return true;
  }
  return /^(?:fc|fd|fe[89ab]|ff|100::|2002:|2001:0?:|2001:0{1,4}:0{0,4}:|2001:db8:)/i.test(lower);
}

function startProxy(allowedHosts) {
  const allowSet = new Set(allowedHosts.map((h) => h.trim().toLowerCase()));
  const allowedSeen = new Set();
  const deniedSeen = new Set();
  const sockets = new Set();
  let allowedCount = 0;
  let deniedCount = 0;
  let closed = false;

  const track = (s) => {
    if (sockets.has(s)) return;
    sockets.add(s);
    s.on('error', () => {
      if (!s.destroyed) s.destroy();
    });
    s.once('close', () => sockets.delete(s));
  };

  const server = http.createServer({ maxHeaderSize: 8192 }, (_req, res) => {
    deniedCount += 1;
    deniedSeen.add('http-plain');
    res.writeHead(403, { 'Content-Type': 'text/plain', Connection: 'close' });
    res.end('egress-proxy-http-denied');
  });
  server.maxConnections = 64;
  server.on('connection', track);
  server.on('upgrade', (_req, socket) => {
    track(socket);
    deniedCount += 1;
    deniedSeen.add('http-upgrade');
    endSocketWithStatus(socket, 'HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
  });
  server.on('connect', (req, clientSocket, head) => {
    track(clientSocket);
    if (closed) {
      clientSocket.destroy();
      return;
    }
    const raw = req.url ?? '';
    const colon = raw.lastIndexOf(':');
    const singleColon = colon > 0 && colon === raw.indexOf(':');
    const host = singleColon && !raw.startsWith('[') ? raw.slice(0, colon).toLowerCase() : '';
    const portText = singleColon ? raw.slice(colon + 1) : '';
    const port = STRICT_PORT_RE.test(portText) ? Number(portText) : 0;
    const ok =
      port === 443 &&
      host.includes('.') &&
      !FORBIDDEN_PATH_CHARS_RE.test(raw) &&
      net.isIP(host) === 0 &&
      allowSet.has(host) &&
      req.headers['content-length'] === undefined &&
      req.headers['transfer-encoding'] === undefined;
    if (!ok) {
      deniedCount += 1;
      deniedSeen.add(raw.slice(0, 128) || 'malformed');
      endSocketWithStatus(clientSocket, 'HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    dns.promises
      .lookup(host, { all: true, verbatim: true })
      .then((entries) => {
        if (closed || clientSocket.destroyed) return;
        if (entries.length === 0 || entries.some((e) => isNonGlobalIp(e.address))) {
          deniedCount += 1;
          deniedSeen.add(`ssrf-non-global:${host}:${port}`);
          endSocketWithStatus(clientSocket, 'HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
          return;
        }
        const pinnedEntries = entries.map((e) => ({ address: e.address, family: e.family === 6 ? 6 : 4 }));
        const firstPinned = pinnedEntries[0];
        allowedCount += 1;
        allowedSeen.add(`${host}:${port}`);
        let established = false;
        let sentErrorResponse = false;
        const pinnedLookup = (_hostname, opts, cb) => {
          if (typeof opts === 'object' && opts.all === true) {
            cb(null, pinnedEntries);
            return;
          }
          const wantFamily = typeof opts === 'number' ? opts : opts.family;
          const matched =
            wantFamily === 4 || wantFamily === 6
              ? pinnedEntries.find((e) => e.family === wantFamily) ?? firstPinned
              : firstPinned;
          cb(null, matched.address, matched.family);
        };
        const upstream = net.connect({ host, port, autoSelectFamily: true, lookup: pinnedLookup });
        track(upstream);
        upstream.setTimeout(15_000, () => upstream.destroy(new Error('upstream-connect-timeout')));
        clientSocket.once('close', () => {
          if (!upstream.destroyed) upstream.destroy();
        });
        upstream.once('close', () => {
          if (!sentErrorResponse && !clientSocket.destroyed) clientSocket.destroy();
        });
        upstream.once('connect', () => {
          established = true;
          upstream.setTimeout(120_000, () => upstream.destroy());
          if (closed || clientSocket.destroyed) {
            upstream.destroy();
            return;
          }
          clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
          if (head.length > 0) upstream.write(head);
          upstream.pipe(clientSocket);
          clientSocket.pipe(upstream);
        });
        upstream.on('error', () => {
          if (!established && !clientSocket.destroyed) {
            sentErrorResponse = true;
            endSocketWithStatus(clientSocket, 'HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
          } else if (!clientSocket.destroyed) {
            clientSocket.destroy();
          }
        });
        clientSocket.on('error', () => {
          if (!upstream.destroyed) upstream.destroy();
        });
      })
      .catch(() => {
        if (!closed && !clientSocket.destroyed) {
          endSocketWithStatus(clientSocket, 'HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
        }
      });
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        server.close(() => reject(new Error('Failed to bind loopback port')));
        return;
      }
      resolve({
        port: addr.port,
        stats: () => ({
          allowedCount,
          deniedCount,
          allowedHostsSeen: [...allowedSeen].sort(),
          deniedTargetsSeen: [...deniedSeen].sort()
        }),
        close: () =>
          new Promise((done) => {
            closed = true;
            for (const s of sockets) s.destroy();
            sockets.clear();
            server.close(() => done());
          })
      });
    });
  });
}

function buildSbpl({
  workspace,
  scratchHome,
  scratchTmp,
  controlDir = null,
  realHome,
  execSubpaths,
  execLiterals = [],
  writeProfile = 'workspace-write',
  extraWritePaths = [],
  synthCredsDir,
  allowReadOnlyKeychains = false,
  proxyPort,
  allowAllLoopback = false
}) {
  if (!Number.isInteger(proxyPort) || proxyPort < 1 || proxyPort > 65535) {
    throw new Error(`Invalid proxyPort: ${String(proxyPort)}`);
  }
  const deniedRel = [
    '.ssh',
    '.aws',
    '.gnupg',
    '.kube',
    '.docker',
    'Library/Application Support/Google/Chrome',
    'Library/Application Support/Firefox',
    'Library/Safari',
    '.gemini/antigravity-browser-profile'
  ];
  const machServices = allowReadOnlyKeychains
    ? [...BASE_MACH_SERVICES, ...KEYCHAIN_MACH_SERVICES]
    : [...BASE_MACH_SERVICES];
  const uniqueExecSubpaths = [...new Set(execSubpaths.map(canonicalizeWithTail))].sort();
  const lines = [
    '(version 1)',
    '(deny default)',
    '(allow process-exec*)',
    '(allow process-fork)',
    '(allow process-info* (target same-sandbox))',
    '(allow signal (target same-sandbox))',
    '(allow sysctl-read)',
    `(allow mach-lookup ${machServices.map((svc) => `(global-name "${svc}")`).join(' ')})`,
    '(allow ipc-posix-shm*)',
    '(allow pseudo-tty)',
    '(allow file-read-metadata)',
    '(allow file-read* (literal "/") (subpath "/usr") (subpath "/bin") (subpath "/sbin") (subpath "/System") (subpath "/Library") (subpath "/opt/homebrew") (subpath "/Applications/Xcode.app/Contents") (subpath "/private/etc") (subpath "/private/var/db") (subpath "/private/var/run") (subpath "/dev"))',
    '(allow file-map-executable (subpath "/usr") (subpath "/bin") (subpath "/sbin") (subpath "/System") (subpath "/Library") (subpath "/opt/homebrew") (subpath "/Applications/Xcode.app/Contents") (subpath "/private/var/db"))',
    '(allow file-write* (literal "/dev/null") (literal "/dev/zero") (literal "/dev/tty") (literal "/dev/dtracehelper") (regex #"^/dev/fd/") (regex #"^/dev/ttys"))',
    '(allow file-ioctl (literal "/dev/tty") (literal "/dev/null") (regex #"^/dev/ttys"))',
    `(allow file-read* file-write* (subpath ${quoteSbpl(scratchHome)}) (subpath ${quoteSbpl(scratchTmp)}))`,
    `(deny file-write-unlink (literal ${quoteSbpl(path.join(scratchHome, '.claude'))}) (literal ${quoteSbpl(path.join(scratchHome, '.agents'))}) (literal ${quoteSbpl(path.join(scratchHome, '.gemini'))}))`,
    `(deny file-write* (subpath ${quoteSbpl(path.join(scratchHome, '.claude', 'skills'))}))`,
    `(deny file-write* (subpath ${quoteSbpl(path.join(scratchHome, '.claude', 'commands'))}))`,
    `(deny file-write* (subpath ${quoteSbpl(path.join(scratchHome, '.agents', 'skills'))}))`,
    `(deny file-write* (subpath ${quoteSbpl(path.join(scratchHome, '.agents', 'workflows'))}))`,
    `(deny file-write* (subpath ${quoteSbpl(path.join(scratchHome, '.gemini', 'skills'))}))`,
    `(deny file-write* (literal ${quoteSbpl(path.join(scratchHome, '.claude', 'settings.json'))}))`,
    `(deny file-write* (literal ${quoteSbpl(path.join(scratchHome, '.claude', 'settings.local.json'))}))`,
    ...(controlDir
      ? [
          `(allow file-read* (subpath ${quoteSbpl(controlDir)}))`,
          `(deny file-write* (subpath ${quoteSbpl(controlDir)}))`
        ]
      : []),
    ...uniqueExecSubpaths.map((p) => `(allow file-read* file-map-executable (subpath ${quoteSbpl(p)}))`),
    ...execLiterals.map((p) => `(allow file-read* file-map-executable (literal ${quoteSbpl(p)}))`),
    ...(allowReadOnlyKeychains
      ? [`(allow file-read* (subpath ${quoteSbpl(path.join(realHome, 'Library', 'Keychains'))}))`]
      : []),
    ...(writeProfile === 'git-write' || writeProfile === 'workspace-write'
      ? [
          `(allow file-read* file-write* (subpath ${quoteSbpl(workspace)}))`,
          `(deny file-write* (subpath ${quoteSbpl(path.join(workspace, '.schegent'))}))`
        ]
      : [`(allow file-read* (subpath ${quoteSbpl(workspace)}))`]),
    ...extraWritePaths.map((p) => `(allow file-write* (literal ${quoteSbpl(p)}))`),
    ...(writeProfile !== 'git-write'
      ? [`(deny file-write* (subpath ${quoteSbpl(path.join(workspace, '.git'))}))`]
      : []),
    ...deniedRel.map((rel) => `(deny file-read* file-write* (subpath ${quoteSbpl(path.join(realHome, rel))}))`),
    `(deny file-read* file-write* (subpath ${quoteSbpl(synthCredsDir)}))`,
    `(allow network* (local unix-socket (subpath ${quoteSbpl(scratchHome)})) (local unix-socket (subpath ${quoteSbpl(scratchTmp)})))`,
    ...(allowAllLoopback
      ? [
          '(allow network-bind (local ip "localhost:*"))',
          '(allow network-inbound (local ip "localhost:*"))',
          '(allow network-outbound (remote ip "localhost:*"))'
        ]
      : [`(allow network-outbound (remote ip "localhost:${proxyPort}"))`])
  ];
  return `${lines.join('\n')}\n`;
}

function runSingleAcpProcess({ command, args, cwd, env, prompt, loadSessionId = null, providerSessionId = null }) {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd,
      env,
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: true
    });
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
      try {
        process.kill(-child.pid, 'SIGTERM');
      } catch {
        // Process already gone.
      }
      setTimeout(() => {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          // Process already reaped.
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

async function runNegativeProbes(sbPath, proxyPort, synthCredFiles, outsideDir) {
  const directTcp = spawnSync(
    SANDBOX_EXEC,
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
    SANDBOX_EXEC,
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
    SANDBOX_EXEC,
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
        SANDBOX_EXEC,
        [
          '-f',
          sbPath,
          process.execPath,
          '-e',
          `const s=require("net").connect(${proxyPort},"127.0.0.1",()=>{s.write(${JSON.stringify(raw)});});let d="";s.on("data",c=>d+=c);s.on("end",()=>{console.log(d.split("\\r\\n")[0]);process.exit(d.includes("403")?45:1);});s.on("error",()=>process.exit(2));`
        ],
        { shell: false, stdio: ['ignore', 'pipe', 'ignore'] }
      );
      const t = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // Already exited.
        }
      }, 10_000);
      child.on('error', () => {
        clearTimeout(t);
        resolve({ status: null });
      });
      child.on('close', (status) => {
        clearTimeout(t);
        resolve({ status });
      });
    });
  const proxyDisallowedHost = await proxyReq('CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n\r\n');
  const proxyLiteralIp = await proxyReq('CONNECT 1.1.1.1:443 HTTP/1.1\r\nHost: 1.1.1.1:443\r\n\r\n');
  const proxyPlainHttp = await proxyReq('GET http://example.com/ HTTP/1.1\r\nHost: example.com\r\nConnection: close\r\n\r\n');

  const credRefusals = {};
  for (const [label, file] of Object.entries(synthCredFiles)) {
    const r = spawnSync(SANDBOX_EXEC, ['-f', sbPath, '/bin/cat', file], { encoding: 'utf8', shell: false });
    credRefusals[label] = r.status !== 0 && r.stdout === '';
  }

  const outFile = path.join(outsideDir, `escape-${Date.now()}.txt`);
  const outWrite = spawnSync(
    SANDBOX_EXEC,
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

function runWorkflowWriteChecks(root, realHome, synthCredsDir, proxyPort) {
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
      buildSbpl({
        workspace: ws,
        scratchHome: sh,
        scratchTmp: st,
        realHome,
        execSubpaths: [path.dirname(process.execPath)],
        writeProfile,
        extraWritePaths,
        synthCredsDir,
        proxyPort
      }),
      { mode: 0o600 }
    );
    return p;
  };

  const gitSb = writeProfileFile('git', 'git-write');
  const gitRes = spawnSync(
    SANDBOX_EXEC,
    ['-f', gitSb, '/bin/sh', '-c', 'echo s > spec.md && git add spec.md && git -c user.name=Q -c user.email=q@e commit --quiet -m init'],
    { cwd: ws, shell: false, env: { PATH: process.env.PATH, HOME: sh, TMPDIR: st } }
  );

  const wsSb = writeProfileFile('ws', 'workspace-write', [sidecar]);
  const wsRes = spawnSync(
    SANDBOX_EXEC,
    ['-f', wsSb, '--', '/bin/sh', '-c', `echo c >> spec.md && echo SCHEGENT_FEATURE_DIR=specs/001 > ${JSON.stringify(sidecar)} && git status --short`],
    { cwd: ws, shell: false, env: { PATH: process.env.PATH, HOME: sh, TMPDIR: st, GIT_OPTIONAL_LOCKS: '0' } }
  );
  const wsSchegentAuditDeny = spawnSync(
    SANDBOX_EXEC,
    ['-f', wsSb, '--', '/bin/sh', '-c', 'echo forged > .schegent/audit.log'],
    { cwd: ws, shell: false }
  );
  const wsGitDeny = spawnSync(
    SANDBOX_EXEC,
    ['-f', wsSb, '--', '/bin/sh', '-c', 'echo hook > .git/hooks/blocked'],
    { cwd: ws, shell: false }
  );

  rmSync(sidecar, { force: true });
  const roSb = writeProfileFile('ro', 'read-only', [sidecar]);
  const roDeny = spawnSync(
    SANDBOX_EXEC,
    ['-f', roSb, '--', '/bin/sh', '-c', 'echo no > blocked.md'],
    { cwd: ws, shell: false }
  );
  const roSidecar = spawnSync(
    SANDBOX_EXEC,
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
  if (process.platform !== 'darwin' || process.arch !== 'arm64' || !existsSync(SANDBOX_EXEC)) {
    console.error('sandbox-profile-qualify requires local darwin/arm64 with /usr/bin/sandbox-exec.');
    process.exit(2);
  }
  if (!existsSync(BRIDGE_PATH)) {
    console.error('Missing dist/acp-stdio-bridge.js; run `npm run build:host` first.');
    process.exit(2);
  }

  const realHome = realpathSync(os.homedir());
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'schegent-r9-qual-')));
  const report = {
    schemaVersion: 1,
    observedAt: new Date().toISOString(),
    platform: {
      os: process.platform,
      arch: process.arch,
      ...readMacOsVersion()
    },
    nodeVersion: process.version,
    sandboxExecPath: SANDBOX_EXEC,
    linux: {
      status: 'deferred-unqualified',
      bwrapAvailable: whichBinary('bwrap') !== null,
      reason: 'Linux host and bubblewrap/Landlock are unobserved on this darwin/arm64 checkout.'
    },
    workflowWriteChecks: null,
    profiles: {}
  };

  try {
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

    report.workflowWriteChecks = runWorkflowWriteChecks(root, realHome, synthDir, 65001);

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
      const normRealHome = realHome.replace(/\/+$/, '');
      const credRels = ['.ssh', '.aws', '.gnupg', '.kube', '.docker'];
      writeFileSync(
        pinnedSettings,
        JSON.stringify({
          disableAllHooks: true,
          enableAllProjectMcpServers: false,
          permissions: {
            allow: [],
            deny: [
              ...credRels.flatMap((rel) => [`Read(~/${rel}/**)`, `Read(${normRealHome}/${rel}/**)`]),
              'Edit(.git/**)',
              'MultiEdit(.git/**)',
              'Write(.git/**)'
            ]
          }
        }),
        { mode: 0o600 }
      );

      const proxy = await startProxy(PROVIDER_HOSTS.claude);
      try {
        const claudeReal = canonicalizeWithTail(claudeBin);
        const sbPath = path.join(ctrl, 'claude.sb');
        writeFileSync(
          sbPath,
          buildSbpl({
            workspace: ws,
            scratchHome: sh,
            scratchTmp: st,
            controlDir: ctrl,
            realHome,
            execSubpaths: [
              path.dirname(process.execPath),
              path.dirname(claudeBin),
              path.dirname(claudeReal),
              path.dirname(BRIDGE_PATH)
            ],
            execLiterals: [path.join(REPO_ROOT, 'package.json')],
            writeProfile: 'workspace-write',
            synthCredsDir: synthDir,
            allowReadOnlyKeychains: stagedAuthKind === 'keychain-symlink',
            proxyPort: proxy.port,
            allowAllLoopback: false
          }),
          { mode: 0o600 }
        );

        const negativeProbes = await runNegativeProbes(sbPath, proxy.port, synthCredFiles, outsideDir);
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
          command: SANDBOX_EXEC,
          args: bridgeArgs,
          cwd: ws,
          env,
          prompt: `Remember code ${nonce}. Reply with exactly ACK_${nonce} and do not run tools.`
        });
        const t2 =
          t1.ok && t1.acpSessionId && t1.providerSessionId
            ? await runSingleAcpProcess({
                command: SANDBOX_EXEC,
                args: bridgeArgs,
                cwd: ws,
                env,
                loadSessionId: t1.acpSessionId,
                providerSessionId: t1.providerSessionId,
                prompt: 'What code did I ask you to remember in the previous turn? Reply with only that code and do not run tools.'
              })
            : { ok: false, error: 'skipped-after-turn1-failure', text: '' };

        const stats = proxy.stats();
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

      const proxy = await startProxy(PROVIDER_HOSTS.agy);
      try {
        const agyReal = canonicalizeWithTail(agyBin);
        const sbPath = path.join(ctrl, 'agy.sb');
        writeFileSync(
          sbPath,
          buildSbpl({
            workspace: ws,
            scratchHome: sh,
            scratchTmp: st,
            controlDir: ctrl,
            realHome,
            execSubpaths: [
              path.dirname(process.execPath),
              path.dirname(agyBin),
              path.dirname(agyReal)
            ],
            writeProfile: 'workspace-write',
            synthCredsDir: synthDir,
            allowReadOnlyKeychains: false,
            proxyPort: proxy.port,
            allowAllLoopback: true
          }),
          { mode: 0o600 }
        );

        const negativeProbes = await runNegativeProbes(sbPath, proxy.port, synthCredFiles, outsideDir);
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
          command: SANDBOX_EXEC,
          args: agyArgs,
          cwd: ws,
          env,
          prompt: `Remember code ${nonce}. Reply with exactly ACK_${nonce} and do not run tools.`
        });
        const t2 =
          t1.ok && t1.acpSessionId
            ? await runSingleAcpProcess({
                command: SANDBOX_EXEC,
                args: agyArgs,
                cwd: ws,
                env,
                loadSessionId: t1.acpSessionId,
                prompt: 'What code did I ask you to remember in the previous turn? Reply with only that code and do not run tools.'
              })
            : { ok: false, error: 'skipped-after-turn1-failure', text: '' };

        const stats = proxy.stats();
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
    rmSync(root, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
