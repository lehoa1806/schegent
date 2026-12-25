// FR-R9-01 — deterministic macOS Seatbelt (SBPL v1) profile builder and deferred
// Linux `bubblewrap`/Landlock prototype argv generator.
//
// NOTE: `tests/lint/destructive-fs-requires-containment.test.ts` restricts pairing
// `realpath` with `path.relative` strictly to `src/lib/path-containment.ts`.
// This module canonicalizes single paths for SBPL literals without calling `path.relative`.
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  LINUX_SANDBOX_STATUS,
  type LinuxBubblewrapPrototype,
  type LinuxBubblewrapSpec,
  type SeatbeltProfileSpec
} from '../../contracts/os-sandbox';
import { canonicalizePathWithTailSync } from '../../lib/protected-path-match';
import { openReadOnlyNoFollowSync, platformLacksNoFollow } from '../../lib/safe-open';

export const MACOS_SANDBOX_EXEC_PATH = '/usr/bin/sandbox-exec';

const FORBIDDEN_PATH_CHARS_RE = /[\0\r\n]/;

/** Relative user-home directories containing unrelated personal credentials, always denied. */
export const DEFAULT_DENIED_HOME_SUBPATHS: readonly string[] = Object.freeze([
  '.ssh',
  '.aws',
  '.gnupg',
  '.kube',
  '.docker',
  path.join('Library', 'Application Support', 'Google', 'Chrome'),
  path.join('Library', 'Application Support', 'Firefox'),
  path.join('Library', 'Safari'),
  path.join('.gemini', 'antigravity-browser-profile')
]);

/** Minimal macOS Mach bootstrap services required by Node, Git, Claude, and Agy (no mDNSResponder, LaunchServices, nsurlsessiond, or pasteboard). */
const BASE_MACH_LOOKUP_SERVICES: readonly string[] = Object.freeze([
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
]);

/** Keychain Mach services granted ONLY when `allowReadOnlyKeychains === true` (disclosed Claude macOS residual). */
const KEYCHAIN_MACH_LOOKUP_SERVICES: readonly string[] = Object.freeze([
  'com.apple.SecurityServer',
  'com.apple.securityd',
  'com.apple.securityd.xpc',
  'com.apple.security.agent',
  'com.apple.ocspd'
]);

/** Relative scratch-HOME paths kept immutable from sandboxed child writes. */
const IMMUTABLE_SCRATCH_SUBPATHS: readonly string[] = Object.freeze([
  path.join('.claude', 'skills'),
  path.join('.claude', 'commands'),
  path.join('.agents', 'skills'),
  path.join('.agents', 'workflows'),
  path.join('.gemini', 'skills')
]);

const IMMUTABLE_SCRATCH_PARENTS: readonly string[] = Object.freeze([
  '.claude',
  '.agents',
  '.gemini'
]);

const IMMUTABLE_SCRATCH_LITERALS: readonly string[] = Object.freeze([
  path.join('.claude', 'settings.json'),
  path.join('.claude', 'settings.local.json')
]);

/** Escape a canonical filesystem path as a quoted SBPL string literal. */
export function quoteSbplString(value: string): string {
  if (FORBIDDEN_PATH_CHARS_RE.test(value)) {
    throw new Error('Seatbelt path contains forbidden NUL or line-break character.');
  }
  const escaped = value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  return `"${escaped}"`;
}

function assertAbsoluteSafePath(rawPath: string, label: string): string {
  if (rawPath.length === 0 || FORBIDDEN_PATH_CHARS_RE.test(rawPath)) {
    throw new Error(`Invalid sandbox ${label}: empty or contains control characters.`);
  }
  if (!path.isAbsolute(rawPath)) {
    throw new Error(`Invalid sandbox ${label}: path must be absolute.`);
  }
  return rawPath;
}

/**
 * Canonicalize an absolute path left-to-right using `fs.realpathSync.native` (resolving macOS
 * symlinks like `/var -> /private/var` AND APFS on-disk case). Resolves the nearest existing
 * ancestor when the leaf does not yet exist (`ENOENT`/`ENOTDIR`), and fails closed on any
 * other filesystem error (`EACCES`, `ELOOP`, `EIO`).
 */
export function canonicalizeSandboxPath(
  rawPath: string,
  realpathFn?: (target: string) => string
): string {
  const checked = assertAbsoluteSafePath(rawPath, 'path');
  if (realpathFn === undefined) {
    // Expand dangling symlinks via `readlinkSync` and fail closed on ELOOP/EACCES/ENOTDIR/EIO,
    // then run `fs.realpathSync.native` on the deepest existing prefix so macOS APFS vnode case
    // (`F_GETPATH`, e.g. `.GIT` -> `.GIT` / `/system` -> `/System`) matches SBPL rules byte-for-byte.
    const res = canonicalizePathWithTailSync(checked);
    if (!res.ok) {
      throw new Error(`Unable to canonicalize sandbox path safely: '${checked}'.`);
    }
    const tail: string[] = [];
    let cursor = res.canonical;
    let found = false;
    while (!found) {
      try {
        const realPrefix = fs.realpathSync.native(cursor);
        return tail.length === 0 ? realPrefix : path.join(realPrefix, ...tail.reverse());
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | null)?.code;
        if (code !== 'ENOENT' && code !== 'ENOTDIR') throw err;
        const parent = path.dirname(cursor);
        if (parent === cursor) {
          found = true;
        } else {
          tail.push(path.basename(cursor));
          cursor = parent;
        }
      }
    }
    return res.canonical;
  }
  const parsedRoot = path.parse(checked).root;
  const rawSegments = checked
    .slice(parsedRoot.length)
    .split(path.sep)
    .filter((seg) => seg.length > 0 && seg !== '.');

  let current = parsedRoot;
  let existingResolved = parsedRoot;
  let missingIdx = -1;

  for (let idx = 0; idx < rawSegments.length; idx += 1) {
    const seg = rawSegments.at(idx) ?? '';
    if (seg === '..') {
      if (missingIdx !== -1) {
        throw new Error('Seatbelt path contains parent traversal after a missing component.');
      }
      current = path.dirname(existingResolved);
      existingResolved = realpathFn(current);
      continue;
    }
    if (missingIdx !== -1) {
      continue;
    }
    const candidate = path.join(existingResolved, seg);
    try {
      existingResolved = realpathFn(candidate);
      current = existingResolved;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        missingIdx = idx;
        continue;
      }
      throw err;
    }
  }

  if (missingIdx === -1) {
    return existingResolved;
  }
  const tail = rawSegments.slice(missingIdx);
  if (tail.some((seg) => seg === '..')) {
    throw new Error('Seatbelt path contains parent traversal after a missing component.');
  }
  return path.join(existingResolved, ...tail);
}

function uniqueSorted(values: readonly string[]): readonly string[] {
  return [...new Set(values)].sort((a, b) => a.localeCompare(b));
}

function assertValidPort(port: number): void {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid sandbox proxyPort: ${String(port)}.`);
  }
}

/** Collect lexical + canonical (including dangling symlink targets) deny paths for a workspace dir. */
function collectSubdirDenyTargets(
  ws: string,
  relName: string,
  canon: (target: string) => string,
  customRealpathProvided: boolean
): readonly string[] {
  const lexical = path.join(ws, relName);
  const targets = new Set<string>([lexical]);
  if (customRealpathProvided) {
    try {
      targets.add(canon(lexical));
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw err;
    }
  } else {
    targets.add(canon(lexical));
  }
  return uniqueSorted([...targets]);
}

function readSmallRegularFileNoFollowSync(filePath: string, maxBytes: number): string | null {
  if (platformLacksNoFollow()) {
    try {
      if (fs.lstatSync(filePath).isSymbolicLink()) return null;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return null;
      throw err;
    }
  }
  let fd: number;
  try {
    fd = openReadOnlyNoFollowSync(filePath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (
      code === 'ENOENT' ||
      code === 'ENOTDIR' ||
      code === 'ELOOP' ||
      code === 'EISDIR' ||
      code === 'ENXIO'
    ) {
      return null;
    }
    throw err;
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size <= 0 || st.size > maxBytes) return null;
    const buffer = Buffer.allocUnsafe(st.size);
    let totalRead = 0;
    while (totalRead < st.size) {
      const bytesRead = fs.readSync(fd, buffer, totalRead, st.size - totalRead, totalRead);
      if (bytesRead === 0) break;
      totalRead += bytesRead;
    }
    return buffer.subarray(0, totalRead).toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

/** Resolve external worktree `gitdir:` (and optional `commondir`) targets referenced by a `.git` file. */
function collectWorktreeGitDirs(
  ws: string,
  canon: (target: string) => string,
  customRealpathProvided: boolean
): readonly string[] {
  if (customRealpathProvided) return [];
  const lexicalGit = path.join(ws, '.git');
  const text = readSmallRegularFileNoFollowSync(lexicalGit, 4096);
  if (text === null) {
    return [];
  }
  const match = /^gitdir:\s*(.+?)\s*$/m.exec(text);
  const rawDir = match?.at(1);
  if (rawDir === undefined || rawDir.length === 0 || FORBIDDEN_PATH_CHARS_RE.test(rawDir)) {
    return [];
  }
  const targets = new Set<string>();
  const absGitDir = path.isAbsolute(rawDir) ? rawDir : path.join(ws, rawDir);
  const canonGitDir = canon(absGitDir);
  targets.add(canonGitDir);
  const commonDirFile = path.join(canonGitDir, 'commondir');
  const rawCommonText = readSmallRegularFileNoFollowSync(commonDirFile, 4096);
  if (rawCommonText !== null) {
    const rawCommon = rawCommonText.trim();
    if (rawCommon.length > 0 && !FORBIDDEN_PATH_CHARS_RE.test(rawCommon)) {
      const absCommon = path.isAbsolute(rawCommon) ? rawCommon : path.resolve(canonGitDir, rawCommon);
      targets.add(canon(absCommon));
    }
  }
  return uniqueSorted([...targets]);
}

/** Collect lexical, canonical (incl. dangling symlinks), worktree `gitdir:`, and immediate child nested `.git` targets. */
function collectGitDenyTargets(
  ws: string,
  canon: (target: string) => string,
  customRealpathProvided: boolean
): readonly string[] {
  const targets = new Set<string>(collectSubdirDenyTargets(ws, '.git', canon, customRealpathProvided));
  for (const wtDir of collectWorktreeGitDirs(ws, canon, customRealpathProvided)) {
    targets.add(wtDir);
  }
  if (!customRealpathProvided) {
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(ws, { withFileTypes: true });
    } catch {
      entries = [];
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name === '.git' || entry.name === '.schegent' || entry.name === 'node_modules') {
        continue;
      }
      const childRoot = path.join(ws, entry.name);
      const childGit = path.join(childRoot, '.git');
      try {
        fs.lstatSync(childGit);
      } catch {
        continue;
      }
      for (const nestedTarget of collectSubdirDenyTargets(childRoot, '.git', canon, false)) {
        targets.add(nestedTarget);
      }
      for (const nestedWt of collectWorktreeGitDirs(childRoot, canon, false)) {
        targets.add(nestedWt);
      }
    }
  }
  return uniqueSorted([...targets]);
}

function isInsideSubtree(candidate: string, parent: string): boolean {
  const normParent = parent.endsWith(path.sep) ? parent.slice(0, -1) : parent;
  return candidate === normParent || candidate.startsWith(`${normParent}${path.sep}`);
}

/**
 * Build a deterministic macOS Seatbelt `(deny default)` SBPL v1 profile.
 *
 * Security notes:
 * - Denies all direct non-loopback network outbound (including UDP/53 DNS and raw TCP).
 * - Uses an explicit minimal `mach-lookup` allowlist (blocking `mDNSResponder`, `LaunchServices`,
 *   `nsurlsessiond`, and pasteboard); grants Keychain Mach services ONLY when `allowReadOnlyKeychains` is true.
 * - Scopes local Unix domain sockets strictly to `scratchHome` and `scratchTmp`.
 * - Mounts optional `readOnlyControlDir` (pinned Claude settings JSON & SBPL profile) read-only and
 *   denies writes to staged scratch skill/settings paths.
 * - Denies writes to `<ws>/.schegent` except verified `extraWritePaths` literals.
 * - Emits `.git` write-denials (lexical, canonical, and worktree `gitdir:`) AND credential
 *   read+write denials AFTER `extraWritePaths` so SBPL last-match-wins cannot punch through them.
 */
export function buildSeatbeltProfile(
  spec: SeatbeltProfileSpec,
  realpathFn?: (target: string) => string
): string {
  assertValidPort(spec.proxyPort);
  if (
    spec.executableReadSubpaths.length === 0 &&
    (spec.executableReadLiterals?.length ?? 0) === 0
  ) {
    throw new Error('SeatbeltProfileSpec requires at least one executable read root or literal.');
  }

  const canon = (p: string): string => canonicalizeSandboxPath(p, realpathFn);
  const ws = canon(spec.workspaceRoot);
  const scratchHome = canon(spec.scratchHomeDir);
  const scratchTmp = canon(spec.scratchTmpDir);
  const controlDir = spec.readOnlyControlDir !== undefined ? canon(spec.readOnlyControlDir) : null;
  const realHome = canon(spec.realHomeDir);

  const execSubpaths = uniqueSorted(spec.executableReadSubpaths.map(canon));
  const execLiterals = uniqueSorted((spec.executableReadLiterals ?? []).map(canon));
  const extraWrites = uniqueSorted((spec.extraWritePaths ?? []).map(canon));
  const denyReads = uniqueSorted([
    ...DEFAULT_DENIED_HOME_SUBPATHS.map((rel) => canon(path.join(realHome, rel))),
    ...(spec.extraDenyReadPaths ?? []).map(canon)
  ]);
  const schegentDenyTargets =
    spec.writeProfile === 'git-write' || spec.writeProfile === 'workspace-write'
      ? collectSubdirDenyTargets(ws, '.schegent', canon, realpathFn !== undefined)
      : [];
  const gitDenyTargets =
    spec.writeProfile !== 'git-write'
      ? collectGitDenyTargets(ws, canon, realpathFn !== undefined)
      : [];
  const worktreeGitAllowTargets =
    spec.writeProfile === 'git-write'
      ? collectWorktreeGitDirs(ws, canon, realpathFn !== undefined).filter(
          (dir) => !isInsideSubtree(dir, ws)
        )
      : [];

  const machServices = spec.allowReadOnlyKeychains
    ? [...BASE_MACH_LOOKUP_SERVICES, ...KEYCHAIN_MACH_LOOKUP_SERVICES]
    : [...BASE_MACH_LOOKUP_SERVICES];

  const lines: string[] = [
    '; Schegent FR-R9-01 macOS Seatbelt profile (auto-generated; do not edit)',
    '(version 1)',
    '(deny default)',
    '(allow process-exec*)',
    '(allow process-fork)',
    '(allow process-info* (target same-sandbox))',
    '(allow signal (target same-sandbox))',
    '(allow sysctl-read)',
    `(allow mach-lookup ${machServices.map((svc) => `(global-name ${quoteSbplString(svc)})`).join(' ')})`,
    '(allow ipc-posix-shm*)',
    '(allow pseudo-tty)',
    '(allow file-read-metadata)',
    '(allow file-read* (literal "/") (subpath "/usr") (subpath "/bin") (subpath "/sbin") (subpath "/System") (subpath "/Library") (subpath "/opt/homebrew") (subpath "/Applications/Xcode.app/Contents") (subpath "/private/etc") (subpath "/private/var/db") (subpath "/private/var/run") (subpath "/dev"))',
    '(allow file-map-executable (subpath "/usr") (subpath "/bin") (subpath "/sbin") (subpath "/System") (subpath "/Library") (subpath "/opt/homebrew") (subpath "/Applications/Xcode.app/Contents") (subpath "/private/var/db"))',
    '(allow file-write* (literal "/dev/null") (literal "/dev/zero") (literal "/dev/tty") (literal "/dev/dtracehelper") (regex #"^/dev/fd/") (regex #"^/dev/ttys"))',
    '(allow file-ioctl (literal "/dev/tty") (literal "/dev/null") (regex #"^/dev/ttys"))',
    '; Per-Run scratch HOME and TMPDIR (scoped temporary storage, outside workspace)',
    `(allow file-read* file-write* (subpath ${quoteSbplString(scratchHome)}) (subpath ${quoteSbplString(scratchTmp)}))`,
    '; Keep staged frozen skills and scratch user settings immutable from child writes'
  ];

  // Prevent renaming/unlinking parent config dirs (`.claude`, `.agents`, `.gemini`) to bypass child denials.
  lines.push(
    `(deny file-write-unlink ${IMMUTABLE_SCRATCH_PARENTS.map((rel) => `(literal ${quoteSbplString(path.join(scratchHome, rel))})`).join(' ')})`
  );
  for (const rel of IMMUTABLE_SCRATCH_SUBPATHS) {
    lines.push(`(deny file-write* (subpath ${quoteSbplString(path.join(scratchHome, rel))}))`);
  }
  for (const rel of IMMUTABLE_SCRATCH_LITERALS) {
    lines.push(`(deny file-write* (literal ${quoteSbplString(path.join(scratchHome, rel))}))`);
  }

  if (controlDir !== null) {
    lines.push('; Host-immutable per-Run control directory (pinned Claude settings & SBPL profile)');
    lines.push(`(allow file-read* (subpath ${quoteSbplString(controlDir)}))`);
    lines.push(`(deny file-write* (subpath ${quoteSbplString(controlDir)}))`);
  }

  lines.push('; Host-owned runtime and CLI executable read roots');
  for (const dir of execSubpaths) {
    lines.push(`(allow file-read* file-map-executable (subpath ${quoteSbplString(dir)}))`);
  }
  for (const file of execLiterals) {
    lines.push(`(allow file-read* file-map-executable (literal ${quoteSbplString(file)}))`);
  }

  if (spec.allowReadOnlyKeychains) {
    const keychainDir = canon(path.join(realHome, 'Library', 'Keychains'));
    lines.push('; Disclosed residual: read-only operator Keychains for Claude OAuth lookup');
    lines.push(`(allow file-read* (subpath ${quoteSbplString(keychainDir)}))`);
  }

  lines.push(`; Workspace access (${spec.writeProfile})`);
  if (spec.writeProfile === 'git-write' || spec.writeProfile === 'workspace-write') {
    lines.push(`(allow file-read* file-write* (subpath ${quoteSbplString(ws)}))`);
    if (worktreeGitAllowTargets.length > 0) {
      lines.push('; Linked worktree external gitdir/commondir targets for git-write Phases');
      for (const gitDir of worktreeGitAllowTargets) {
        lines.push(`(allow file-read* file-write* (subpath ${quoteSbplString(gitDir)}))`);
      }
    }
    lines.push('; Protect Schegent operational state and audit logs under .schegent (lexical + canonical)');
    for (const schegentPath of schegentDenyTargets) {
      lines.push(`(deny file-write* (subpath ${quoteSbplString(schegentPath)}))`);
    }
  } else {
    lines.push(`(allow file-read* (subpath ${quoteSbplString(ws)}))`);
  }

  if (extraWrites.length > 0) {
    lines.push('; Explicit authorized sidecar / declared output write targets');
    for (const target of extraWrites) {
      lines.push(`(allow file-write* (literal ${quoteSbplString(target)}))`);
    }
  }

  if (gitDenyTargets.length > 0) {
    lines.push('; Deny .git writes after extraWritePaths (last-match-wins; includes canonical/worktree targets)');
    for (const gitPath of gitDenyTargets) {
      lines.push(`(deny file-write* (subpath ${quoteSbplString(gitPath)}))`);
    }
  }

  lines.push('; Explicit credential and browser-profile read/write denials');
  for (const denied of denyReads) {
    lines.push(`(deny file-read* file-write* (subpath ${quoteSbplString(denied)}))`);
  }

  lines.push('; Network policy: deny all direct non-loopback egress and scope Unix sockets to scratch roots');
  lines.push(
    `(allow network* (local unix-socket (subpath ${quoteSbplString(scratchHome)})) (local unix-socket (subpath ${quoteSbplString(scratchTmp)})))`
  );
  if (spec.allowAllLoopback) {
    lines.push('; Disclosed residual (agy): local language server binds ephemeral 127.0.0.1:0');
    lines.push('(allow network-bind (local ip "localhost:*"))');
    lines.push('(allow network-inbound (local ip "localhost:*"))');
    lines.push('(allow network-outbound (remote ip "localhost:*"))');
  } else {
    lines.push(`(allow network-outbound (remote ip "localhost:${spec.proxyPort}"))`);
  }

  return `${lines.join('\n')}\n`;
}

/**
 * Pure Linux `bubblewrap` (`bwrap`) prototype argv generator.
 *
 * **Unqualified / deferred**: no Linux host with `bwrap` or Landlock was exercised on this
 * `darwin/arm64` checkout. Returned records ALWAYS carry `qualified: false` and
 * `status: 'deferred-unqualified'`.
 */
export function buildLinuxBubblewrapPrototype(spec: LinuxBubblewrapSpec): LinuxBubblewrapPrototype {
  const ws = path.resolve(assertAbsoluteSafePath(spec.workspaceRoot, 'workspaceRoot'));
  const scratchHome = path.resolve(assertAbsoluteSafePath(spec.scratchHomeDir, 'scratchHomeDir'));
  const scratchTmp = path.resolve(assertAbsoluteSafePath(spec.scratchTmpDir, 'scratchTmpDir'));
  const command = assertAbsoluteSafePath(spec.command, 'command');
  const gitDir = path.join(ws, '.git');

  const args: string[] = [
    '--unshare-all',
    '--die-with-parent',
    '--new-session',
    '--proc',
    '/proc',
    '--dev',
    '/dev',
    '--ro-bind',
    '/usr',
    '/usr',
    '--ro-bind-try',
    '/lib',
    '/lib',
    '--ro-bind-try',
    '/lib64',
    '/lib64',
    '--ro-bind-try',
    '/bin',
    '/bin',
    '--ro-bind',
    '/etc/ssl',
    '/etc/ssl',
    '--ro-bind-try',
    '/etc/ca-certificates',
    '/etc/ca-certificates',
    '--bind',
    scratchHome,
    scratchHome,
    '--bind',
    scratchTmp,
    '/tmp',
    '--setenv',
    'HOME',
    scratchHome,
    '--setenv',
    'TMPDIR',
    '/tmp'
  ];

  for (const roPath of uniqueSorted(
    spec.executableReadPaths.map((p) => path.resolve(assertAbsoluteSafePath(p, 'executableReadPath')))
  )) {
    args.push('--ro-bind', roPath, roPath);
  }

  if (spec.writeProfile === 'git-write' || spec.writeProfile === 'workspace-write') {
    args.push('--bind', ws, ws);
  } else {
    args.push('--ro-bind', ws, ws);
  }

  for (const writeTarget of uniqueSorted(
    (spec.extraWritePaths ?? []).map((p) => path.resolve(assertAbsoluteSafePath(p, 'extraWritePath')))
  )) {
    if (spec.writeProfile !== 'git-write' && isInsideSubtree(writeTarget, gitDir)) {
      continue;
    }
    args.push('--bind-try', writeTarget, writeTarget);
  }

  if (spec.writeProfile !== 'git-write') {
    args.push('--ro-bind-try', gitDir, gitDir);
  }

  args.push('--chdir', ws, '--', command, ...spec.args);

  return Object.freeze({
    qualified: false,
    status: LINUX_SANDBOX_STATUS,
    binary: 'bwrap',
    args: Object.freeze(args),
    landlockNote:
      'Linux bubblewrap + Landlock wrapper is prototyped offline only; deferred pending live Linux kernel/bwrap qualification and loopback proxy socket bridge (e.g. slirp4netns or Unix-socket relay) under --unshare-net.'
  });
}
