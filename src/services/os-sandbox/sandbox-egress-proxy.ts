// FR-R9-01 — host-owned loopback HTTP CONNECT allowlisting egress proxy (`127.0.0.1:0`).
//
// Enforces port 443 only, rejects plain HTTP and HTTP Upgrade, rejects IPv4/IPv6/non-canonical
// literals and single-label/localhost hostnames, pins DNS resolution and refuses any host that
// resolves to loopback/private/link-local/CGNAT/ULA/multicast/unspecified addresses (anti-SSRF
// and anti-DNS-rebinding), and exact-matches lowercase FQDNs against the closed allowlist.
// Never MITMs TLS; never records headers, credentials, URLs, or bodies.
import { timingSafeEqual } from 'node:crypto';
import * as dns from 'node:dns';
import * as http from 'node:http';
import * as net from 'node:net';
import type { SandboxEgressStats } from '../../contracts/os-sandbox';

const MAX_RECORDED_DENIED_TARGETS = 64;
const MAX_CONNECT_HEAD_BYTES = 64 * 1024;
const MAX_HEADER_BYTES = 8 * 1024;
const DEFAULT_MAX_CONNECTIONS = 64;
const DEFAULT_CONNECT_TIMEOUT_MS = 15_000;
const DEFAULT_IDLE_TIMEOUT_MS = 300_000;
const DESTROY_FALLBACK_MS = 500;
const VALID_HOSTNAME_RE =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const NUMERIC_OR_HEX_LABEL_RE = /^(?:0x[0-9a-f]+|[0-9]+)$/i;
const STRICT_PORT_RE = /^[1-9]\d{0,4}$/;

export interface ResolvedAddress {
  readonly address: string;
  readonly family: 4 | 6;
}

export type ProxyDnsLookupFn = (hostname: string) => Promise<readonly ResolvedAddress[]>;

export interface SandboxEgressProxyOptions {
  readonly allowedHosts: readonly string[];
  /** Optional upstream dial timeout in milliseconds (default 15_000). */
  readonly connectTimeoutMs?: number;
  /** Optional established tunnel idle timeout in milliseconds (default 300_000). */
  readonly idleTimeoutMs?: number;
  /** Optional max concurrent TCP connections accepted by the loopback server (default 64). */
  readonly maxConnections?: number;
  /** Optional per-attempt ephemeral password required via `Proxy-Authorization: Basic`. */
  readonly authToken?: string;
  /** Optional DNS lookup seam for deterministic SSRF/rebinding unit tests. */
  readonly lookupFn?: ProxyDnsLookupFn;
}

export interface SandboxEgressProxyHandle {
  readonly host: '127.0.0.1';
  readonly port: number;
  readonly proxyUrl: string;
  readonly allowedHosts: readonly string[];
  snapshotStats(): SandboxEgressStats;
  close(): Promise<void>;
}

/** Validate a lowercase FQDN hostname, rejecting IP literals, single-label/localhost, and numeric TLDs. */
export function isValidAllowlistHostname(rawHost: string): boolean {
  const host = rawHost.toLowerCase();
  if (host.length === 0 || host.length > 253) return false;
  if (net.isIP(host) !== 0) return false;
  if (!VALID_HOSTNAME_RE.test(host)) return false;
  if (host === 'localhost' || host.endsWith('.localhost')) return false;
  const labels = host.split('.');
  const lastLabel = labels.at(-1);
  if (lastLabel === undefined || NUMERIC_OR_HEX_LABEL_RE.test(lastLabel)) return false;
  if (labels.every((label) => NUMERIC_OR_HEX_LABEL_RE.test(label))) return false;
  return true;
}

function parseIpv4Octets(ip: string): readonly [number, number, number, number] | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    nums.push(n);
  }
  const a = nums.at(0);
  const b = nums.at(1);
  const c = nums.at(2);
  const d = nums.at(3);
  if (a === undefined || b === undefined || c === undefined || d === undefined) return null;
  return [a, b, c, d];
}

function isNonGlobalIpv4(ip: string): boolean {
  const octets = parseIpv4Octets(ip);
  if (octets === null) return true;
  const [a, b, c] = octets;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
  if (a === 169 && b === 254) return true; // link-local 169.254.0.0/16
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC 1918
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // IETF / TEST-NET-1
  if (a === 192 && b === 168) return true; // RFC 1918
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // multicast & reserved
  return false;
}

function expandIpv6Groups(raw: string): readonly number[] | null {
  const withoutZone = raw.split('%').at(0) ?? raw;
  const lower = withoutZone.toLowerCase();
  const doubleColon = lower.indexOf('::');
  if (doubleColon !== -1 && lower.indexOf('::', doubleColon + 2) !== -1) return null;

  const parseSide = (segment: string): number[] | null => {
    if (segment.length === 0) return [];
    const tokens = segment.split(':');
    const out: number[] = [];
    for (let idx = 0; idx < tokens.length; idx += 1) {
      const tok = tokens.at(idx) ?? '';
      if (tok.includes('.')) {
        if (idx !== tokens.length - 1) return null;
        const v4 = parseIpv4Octets(tok);
        if (v4 === null) return null;
        out.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
        out.push(Number.parseInt(tok, 16));
      }
    }
    return out;
  };

  if (doubleColon === -1) {
    const groups = parseSide(lower);
    return groups !== null && groups.length === 8 ? groups : null;
  }
  const left = parseSide(lower.slice(0, doubleColon));
  const right = parseSide(lower.slice(doubleColon + 2));
  if (left === null || right === null) return null;
  const missing = 8 - left.length - right.length;
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

/** Return true if `ip` is invalid or belongs to any non-globally-routable IPv4/IPv6 range. */
export function isNonGlobalIp(ip: string): boolean {
  const version = net.isIP(ip);
  if (version === 4) return isNonGlobalIpv4(ip);
  if (version !== 6) return true;
  const g = expandIpv6Groups(ip);
  if (g === null) return true;
  const [g0, g1, g2, g3, g4, g5, g6, g7] = g as readonly [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number
  ];
  const allZeroPrefix = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0;
  if (allZeroPrefix && g5 === 0 && g6 === 0 && (g7 === 0 || g7 === 1)) return true; // :: and ::1
  if (allZeroPrefix && (g5 === 0xffff || g5 === 0)) {
    const mappedV4 = `${g6 >> 8}.${g6 & 0xff}.${g7 >> 8}.${g7 & 0xff}`;
    return isNonGlobalIpv4(mappedV4);
  }
  // IPv4-translated addresses (::ffff:0:0:0/96)
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0) {
    const transV4 = `${g6 >> 8}.${g6 & 0xff}.${g7 >> 8}.${g7 & 0xff}`;
    return isNonGlobalIpv4(transV4);
  }
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return true; // discard prefix 100::/64
  if (g0 === 0x2002) return true; // 6to4 2002::/16 (can embed private IPv4)
  if (g0 === 0x2001 && g1 === 0x0000) return true; // Teredo 2001::/32 (can embed private IPv4)
  if ((g0 & 0xfe00) === 0xfc00) return true; // ULA fc00::/7
  if ((g0 & 0xffc0) === 0xfe80) return true; // link-local fe80::/10
  if ((g0 & 0xffc0) === 0xfec0) return true; // deprecated site-local fec0::/10
  if ((g0 & 0xff00) === 0xff00) return true; // multicast ff00::/8
  if (g0 === 0x2001 && g1 === 0x0db8) return true; // documentation 2001:db8::/32
  if (g0 === 0x0064 && g1 === 0xff9b) return true; // NAT64 well-known prefix
  return false;
}

/** Parse and validate a `CONNECT host:port` authority token (no IP literals, no leading-zero ports, no control chars). */
export function parseConnectAuthority(
  rawAuthority: string | undefined
):
  | { readonly ok: true; readonly host: string; readonly port: number }
  | { readonly ok: false; readonly tag: string } {
  if (typeof rawAuthority !== 'string' || rawAuthority.length === 0 || rawAuthority.length > 260) {
    return { ok: false, tag: 'malformed-authority' };
  }
  if (/[\s\0\r\n/@]/.test(rawAuthority)) {
    return { ok: false, tag: 'malformed-authority' };
  }
  if (rawAuthority.startsWith('[')) {
    return { ok: false, tag: 'ip-literal-denied' };
  }
  const colonIdx = rawAuthority.lastIndexOf(':');
  if (colonIdx <= 0 || colonIdx !== rawAuthority.indexOf(':')) {
    return { ok: false, tag: 'malformed-authority' };
  }
  const host = rawAuthority.slice(0, colonIdx).toLowerCase();
  const portText = rawAuthority.slice(colonIdx + 1);
  if (!STRICT_PORT_RE.test(portText)) {
    return { ok: false, tag: 'malformed-port' };
  }
  const port = Number(portText);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return { ok: false, tag: 'malformed-port' };
  }
  if (net.isIP(host) !== 0) {
    return { ok: false, tag: `ip-literal:${host}:${port}` };
  }
  if (!isValidAllowlistHostname(host)) {
    return { ok: false, tag: 'malformed-host' };
  }
  return { ok: true, host, port };
}

function endSocketWithStatus(socket: net.Socket, payload: string): void {
  if (socket.destroyed) return;
  try {
    socket.end(payload);
  } catch {
    // Destroy immediately if the peer already closed the socket mid-write.
    socket.destroy();
    return;
  }
  const timer = setTimeout(() => {
    if (!socket.destroyed) socket.destroy();
  }, DESTROY_FALLBACK_MS);
  timer.unref();
  socket.once('close', () => clearTimeout(timer));
}

function verifyProxyAuth(header: string | string[] | undefined, expectedToken: string): boolean {
  if (typeof header !== 'string') return false;
  const match = /^Basic\s+(.+)$/i.exec(header.trim());
  const rawCred = match?.at(1);
  if (rawCred === undefined) return false;
  const decoded = Buffer.from(rawCred.trim(), 'base64').toString('utf8');
  const sep = decoded.indexOf(':');
  if (sep < 0) return false;
  const provided = Buffer.from(decoded.slice(sep + 1), 'utf8');
  const expected = Buffer.from(expectedToken, 'utf8');
  if (provided.length !== expected.length) return false;
  return timingSafeEqual(provided, expected);
}

function validateConnectHeaders(req: http.IncomingMessage, host: string, port: number): boolean {
  if (req.headers['content-length'] !== undefined || req.headers['transfer-encoding'] !== undefined) {
    return false;
  }
  const rawHost = req.headers.host;
  if (Array.isArray(rawHost)) return false;
  if (rawHost !== undefined) {
    const normalized = rawHost.trim().toLowerCase();
    if (normalized.includes(',')) return false;
    if (normalized !== host && normalized !== `${host}:${port}`) {
      return false;
    }
  }
  return true;
}

async function defaultLookup(hostname: string): Promise<readonly ResolvedAddress[]> {
  const entries = await dns.promises.lookup(hostname, { all: true, verbatim: true });
  return entries.map((entry) => ({
    address: entry.address,
    family: entry.family === 6 ? 6 : 4
  }));
}

export async function startSandboxEgressProxy(
  options: SandboxEgressProxyOptions
): Promise<SandboxEgressProxyHandle> {
  const normalizedAllowed = [
    ...new Set(options.allowedHosts.map((h) => h.trim().toLowerCase()).filter(Boolean))
  ].sort((a, b) => a.localeCompare(b));
  for (const host of normalizedAllowed) {
    if (!isValidAllowlistHostname(host)) {
      throw new Error(`Invalid sandbox egress allowlist hostname: '${host}'.`);
    }
  }
  const allowedSet = new Set(normalizedAllowed);
  const connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
  const lookupFn = options.lookupFn ?? defaultLookup;
  const requiredAuthToken = options.authToken;
  if (requiredAuthToken !== undefined && requiredAuthToken.length === 0) {
    throw new Error('Sandbox egress proxy authToken must be non-empty when provided.');
  }

  let allowedCount = 0;
  let deniedCount = 0;
  const allowedHostsSeen = new Set<string>();
  const deniedTargetsSeen = new Set<string>();
  const activeSockets = new Set<net.Socket>();
  let closed = false;
  const isClosed = (): boolean => closed;

  const trackSocket = (socket: net.Socket): void => {
    if (activeSockets.has(socket)) return;
    activeSockets.add(socket);
    socket.on('error', () => {
      if (!socket.destroyed) socket.destroy();
    });
    socket.once('close', () => {
      activeSockets.delete(socket);
    });
  };

  const recordDenied = (tag: string): void => {
    deniedCount += 1;
    if (deniedTargetsSeen.size < MAX_RECORDED_DENIED_TARGETS) {
      deniedTargetsSeen.add(tag.slice(0, 128));
    }
  };

  const server = http.createServer({ maxHeaderSize: MAX_HEADER_BYTES }, (_req, res) => {
    recordDenied('http-plain');
    res.writeHead(403, { 'Content-Type': 'text/plain', Connection: 'close' });
    res.end('egress-proxy-http-denied');
  });
  server.maxConnections = options.maxConnections ?? DEFAULT_MAX_CONNECTIONS;
  server.headersTimeout = 10_000;
  server.requestTimeout = 30_000;

  server.on('connection', (socket) => {
    trackSocket(socket);
  });

  server.on('clientError', (_err, socket) => {
    trackSocket(socket as net.Socket);
    recordDenied('client-error');
    endSocketWithStatus(socket as net.Socket, 'HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
  });

  server.on('upgrade', (_req, socket) => {
    trackSocket(socket as net.Socket);
    recordDenied('http-upgrade');
    endSocketWithStatus(socket as net.Socket, 'HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
  });

  server.on('connect', (req, rawClientSocket, head) => {
    const clientSocket = rawClientSocket as net.Socket;
    trackSocket(clientSocket);
    if (closed) {
      clientSocket.destroy();
      return;
    }
    if (
      requiredAuthToken !== undefined &&
      !verifyProxyAuth(req.headers['proxy-authorization'], requiredAuthToken)
    ) {
      recordDenied('proxy-auth-denied');
      endSocketWithStatus(
        clientSocket,
        'HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="schegent"\r\nConnection: close\r\n\r\n'
      );
      return;
    }
    if (head.length > MAX_CONNECT_HEAD_BYTES) {
      recordDenied('head-oversized');
      endSocketWithStatus(clientSocket, 'HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    const parsed = parseConnectAuthority(req.url);
    if (!parsed.ok) {
      recordDenied(parsed.tag);
      endSocketWithStatus(clientSocket, 'HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    if (!validateConnectHeaders(req, parsed.host, parsed.port)) {
      recordDenied('malformed-headers');
      endSocketWithStatus(clientSocket, 'HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    const targetKey = `${parsed.host}:${parsed.port}`;
    if (parsed.port !== 443 || !allowedSet.has(parsed.host)) {
      recordDenied(targetKey);
      endSocketWithStatus(clientSocket, 'HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }

    void (async () => {
      let resolved: readonly ResolvedAddress[];
      try {
        resolved = await lookupFn(parsed.host);
      } catch {
        // DNS failure cannot verify target routability; return 502 fail-closed.
        if (!isClosed() && !clientSocket.destroyed) {
          endSocketWithStatus(clientSocket, 'HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
        }
        return;
      }
      if (isClosed() || clientSocket.destroyed) return;
      if (resolved.length === 0 || resolved.some((entry) => isNonGlobalIp(entry.address))) {
        recordDenied(`ssrf-non-global:${targetKey}`);
        endSocketWithStatus(clientSocket, 'HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        return;
      }
      const pinnedEntries = resolved.map((entry) => ({
        address: entry.address,
        family: entry.family
      }));
      const firstPinned = pinnedEntries.at(0);
      if (firstPinned === undefined) {
        recordDenied(`ssrf-non-global:${targetKey}`);
        endSocketWithStatus(clientSocket, 'HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        return;
      }

      allowedCount += 1;
      allowedHostsSeen.add(targetKey);

      // Serve only pre-validated addresses so Node Happy Eyeballs (autoSelectFamily) keeps
      // dual-stack IPv6/IPv4 fallback with zero second DNS query (no rebinding TOCTOU).
      const pinnedLookup: net.LookupFunction = (_hostname, opts, cb) => {
        if (typeof opts === 'object' && opts.all === true) {
          cb(null, pinnedEntries);
          return;
        }
        const wantFamily = typeof opts === 'number' ? opts : opts.family;
        const matched =
          wantFamily === 4 || wantFamily === 6
            ? pinnedEntries.find((entry) => entry.family === wantFamily) ?? firstPinned
            : firstPinned;
        cb(null, matched.address, matched.family);
      };

      const upstream = net.connect({
        host: parsed.host,
        port: parsed.port,
        autoSelectFamily: true,
        lookup: pinnedLookup
      });
      trackSocket(upstream);
      upstream.setTimeout(connectTimeoutMs, () => {
        upstream.destroy(new Error('upstream-connect-timeout'));
      });

      let established = false;
      let sentErrorResponse = false;
      const destroyPeer = (peer: net.Socket): void => {
        if (!peer.destroyed) peer.destroy();
      };

      clientSocket.once('close', () => destroyPeer(upstream));
      upstream.once('close', () => {
        if (!sentErrorResponse) destroyPeer(clientSocket);
      });

      upstream.once('connect', () => {
        established = true;
        if (isClosed() || clientSocket.destroyed) {
          upstream.destroy();
          return;
        }
        upstream.setTimeout(idleTimeoutMs, () => {
          upstream.destroy(new Error('upstream-idle-timeout'));
        });
        clientSocket.setTimeout(idleTimeoutMs, () => {
          clientSocket.destroy(new Error('client-idle-timeout'));
        });
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length > 0) {
          upstream.write(head);
        }
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);
      });

      upstream.on('error', () => {
        if (!established && !clientSocket.destroyed) {
          sentErrorResponse = true;
          endSocketWithStatus(clientSocket, 'HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
        } else {
          destroyPeer(clientSocket);
        }
      });

      clientSocket.on('error', () => {
        destroyPeer(upstream);
      });
    })();
  });

  const port = await new Promise<number>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      const addr = server.address();
      if (addr === null || typeof addr === 'string') {
        server.close(() => {
          reject(new Error('Sandbox egress proxy failed to bind IPv4 loopback port.'));
        });
        return;
      }
      resolve(addr.port);
    });
  });

  let closePromise: Promise<void> | null = null;
  const proxyUrl =
    requiredAuthToken !== undefined
      ? `http://sg:${encodeURIComponent(requiredAuthToken)}@127.0.0.1:${port}`
      : `http://127.0.0.1:${port}`;

  return Object.freeze({
    host: '127.0.0.1',
    port,
    proxyUrl,
    allowedHosts: Object.freeze(normalizedAllowed),
    snapshotStats: (): SandboxEgressStats =>
      Object.freeze({
        allowedCount,
        deniedCount,
        allowedHostsSeen: Object.freeze([...allowedHostsSeen].sort((a, b) => a.localeCompare(b))),
        deniedTargetsSeen: Object.freeze([...deniedTargetsSeen].sort((a, b) => a.localeCompare(b)))
      }),
    close: (): Promise<void> => {
      if (closePromise !== null) return closePromise;
      closed = true;
      closePromise = new Promise<void>((resolve) => {
        for (const socket of activeSockets) {
          socket.destroy();
        }
        activeSockets.clear();
        server.close(() => resolve());
      });
      return closePromise;
    }
  });
}
