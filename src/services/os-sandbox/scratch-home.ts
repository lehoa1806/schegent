// FR-R9-01 — per-Run scratch `HOME`, `TMPDIR`, and immutable `control` manager rooted outside the workspace.
//
// Security invariants:
// - Rooted under a host-owned directory outside any repository working tree (`0o700`), rejecting
//   symlinked/non-directory/wrong-UID `baseRoot` leaves.
// - Partitioned per `(runId, backend)` (`home-claude` / `home-agy`) so mixed-backend Runs never
//   expose one backend's staged auth token to another, while reusing the same backend directory
//   across phases/turns/resumes of the same `runId` so provider sessions survive `session/load`.
// - Provides a sibling `control/` directory mounted read-only in Seatbelt for pinned Claude
//   settings JSON and SBPL profiles (never writable by the sandboxed child).
// - Reads optional file-backed auth tokens from `realHomeDir` via `openWithinRootByPath`
//   (`O_NOFOLLOW` + `lstat` walk), refusing symlinks, writing staged copies at `0o600`, zeroing
//   in-memory buffers after write, and logging zero secret bytes.
// - Stages frozen skill snapshots atomically with `fileMode: 0o400` (`flags: 'wx'`) and injective
//   filename encoding so `foo:bar` and `foo_bar` cannot collide.
// - Every destructive removal checks `resolveContainedLink`/`resolveContainedTarget` (`src/lib/path-containment.ts`)
//   and refuses deleting symlinks or `baseRoot` itself.
// - Uses `ensureDirWithinRoot` + `openWithinRoot` + `narrowMode` (never raw `mkdir`/`chmod`).
import { randomUUID } from 'node:crypto';
import type { Dirent } from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { FrozenSkillSnapshot } from '../../contracts/frozen-skills';
import type { SandboxWrappedBackendKind, StagedAuthKind } from '../../contracts/os-sandbox';
import { narrowMode } from '../../lib/narrow-mode';
import { resolveContainedLink, resolveContainedTarget } from '../../lib/path-containment';
import { ensureDirWithinRoot, openWithinRoot, openWithinRootByPath } from '../../lib/safe-open';

const MAX_STAGED_AUTH_FILE_BYTES = 1024 * 1024;
const OWNER_MARKER_FILE_NAME = '.owner.json';
const MAX_OWNER_MARKER_BYTES = 4096;
const AGY_AUTH_FILES: readonly string[] = Object.freeze([
  'antigravity-oauth-token',
  'installation_id'
]);

interface ScratchOwnerMarker {
  readonly schemaVersion: 1;
  readonly pid: number;
  readonly createdAt: string;
}

function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === 'ESRCH') return false;
    // EPERM (process exists under another uid) or unexpected error: fail safe and treat as alive.
    return true;
  }
}

function parseOwnerMarker(raw: string): ScratchOwnerMarker | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
    const rec = parsed as Record<string, unknown>;
    if (rec['schemaVersion'] !== 1) return null;
    const pid = rec['pid'];
    const createdAt = rec['createdAt'];
    if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0) return null;
    if (typeof createdAt !== 'string' || createdAt.length === 0) return null;
    return { schemaVersion: 1, pid, createdAt };
  } catch {
    return null;
  }
}

export interface ScratchHomeHandle {
  readonly runId: string;
  readonly rootDir: string;
  readonly homeDir: string;
  readonly tmpDir: string;
  /** Host-immutable sibling directory mounted read-only in Seatbelt (SBPL profiles & pinned settings). */
  readonly controlDir: string;
  readonly stagedAuthKind: StagedAuthKind;
  readonly disclosedResiduals: readonly string[];
}

export interface ScratchHomeManagerOptions {
  /** Base directory outside any workspace (defaults to `<os.tmpdir()>/schegent-os-sandbox`). */
  readonly baseRoot?: string;
  /** Real operator home directory (defaults to `os.homedir()`). */
  readonly realHomeDir?: string;
  /** Platform identifier (defaults to `process.platform`). */
  readonly platform?: string;
}

function sanitizeRunToken(runId: string): string {
  const trimmed = runId.trim();
  const cleaned = trimmed
    .replace(/[^A-Za-z0-9._-]/g, '-')
    .replace(/^[^A-Za-z0-9]+/, '')
    .slice(0, 48);
  return cleaned.length > 0 ? cleaned : 'run';
}

/** Injective encoding preserving plain underscore skill names while distinguishing `foo:bar` vs `foo_bar` on disk. */
export function encodeStagedSkillDirName(skillName: string): string {
  return skillName.replace(/~/g, '~~').replace(/:/g, '~c');
}

async function copyPrivateFileBounded(
  sourceRoot: string,
  sourcePath: string,
  destRoot: string,
  destSegments: readonly string[]
): Promise<boolean> {
  const src = await openWithinRootByPath(sourceRoot, sourcePath, {
    flags: 'r',
    createDirs: false
  });
  if (src.outcome === 'refused') {
    return false;
  }
  let buf: Buffer | null = null;
  try {
    let payload: Buffer;
    try {
      const stat = await src.handle.stat();
      if (!stat.isFile() || stat.size > MAX_STAGED_AUTH_FILE_BYTES) {
        return false;
      }
      buf = Buffer.allocUnsafe(stat.size);
      let offset = 0;
      while (offset < stat.size) {
        const read = await src.handle.read(buf, offset, stat.size - offset, offset);
        if (read.bytesRead === 0) break;
        offset += read.bytesRead;
      }
      payload = buf.subarray(0, offset);
    } finally {
      try {
        await src.handle.close();
      } catch {
        // Best-effort close on read handle; never log file path or contents.
      }
    }

    const dst = await openWithinRoot(destRoot, destSegments, {
      flags: 'w',
      createDirs: true,
      dirMode: 0o700,
      fileMode: 0o600
    });
    if (dst.outcome === 'refused') {
      return false;
    }
    try {
      await dst.handle.writeFile(payload);
    } finally {
      try {
        await dst.handle.close();
      } catch {
        // Best-effort close on write handle; never log file path or contents.
      }
    }
    return true;
  } finally {
    buf?.fill(0);
  }
}

async function isRealDirectory(targetPath: string): Promise<boolean> {
  try {
    const st = await fsp.lstat(targetPath);
    return st.isDirectory() && !st.isSymbolicLink();
  } catch {
    // Missing or unreadable directory simply means no auth artifact to stage.
    return false;
  }
}

interface StagedBackendState {
  readonly homeDir: string;
  readonly stagedAuthKind: StagedAuthKind;
  readonly disclosedResiduals: readonly string[];
}

interface InternalRunEntry {
  readonly runId: string;
  readonly dirName: string;
  readonly baseRoot: string;
  readonly rootDir: string;
  readonly tmpDir: string;
  readonly controlDir: string;
  disposed: boolean;
  readonly stagedBackends: Map<SandboxWrappedBackendKind, StagedBackendState>;
  readonly stagingBackends: Map<SandboxWrappedBackendKind, Promise<StagedBackendState>>;
}

export class ScratchHomeManager {
  private readonly baseRoot: string;
  private readonly realHomeDir: string;
  private readonly platform: string;
  private readonly entries = new Map<string, InternalRunEntry>();
  private readonly creating = new Map<string, Promise<InternalRunEntry>>();

  public constructor(options: ScratchHomeManagerOptions = {}) {
    this.baseRoot = path.resolve(options.baseRoot ?? path.join(os.tmpdir(), 'schegent-os-sandbox'));
    this.realHomeDir = path.resolve(options.realHomeDir ?? os.homedir());
    this.platform = options.platform ?? process.platform;
  }

  public get rootDirectory(): string {
    return this.baseRoot;
  }

  /**
   * Ensure a per-Run scratch root + backend-isolated `HOME`, `TMPDIR`, and read-only `control`
   * directory exist and stage minimal non-symlinked auth state for `backend`.
   */
  public async ensureForRun(
    runId: string,
    backend: SandboxWrappedBackendKind
  ): Promise<ScratchHomeHandle> {
    const entry = await this.getOrCreateEntry(runId);
    const auth = await this.getOrStageBackend(entry, backend);
    return Object.freeze({
      runId: entry.runId,
      rootDir: entry.rootDir,
      homeDir: auth.homeDir,
      tmpDir: entry.tmpDir,
      controlDir: entry.controlDir,
      stagedAuthKind: auth.stagedAuthKind,
      disclosedResiduals: auth.disclosedResiduals
    });
  }

  /**
   * Ensure only the per-Run owner-marked `control` directory exists (no scratch `HOME`
   * credential staging or Keychain symlinking), used when pinning Claude `--settings`
   * under `osSandboxMode: 'off'`.
   */
  public async ensureControlDirForRun(runId: string): Promise<string> {
    const entry = await this.getOrCreateEntry(runId);
    return entry.controlDir;
  }

  /**
   * Stage frozen `'frozen'` skill snapshot bytes atomically as read-only (`0o400`) inside
   * `<scratchHome>` under the backend's user-level skill directory. Never reads the workspace disk.
   */
  public async stageFrozenSkills(
    handle: ScratchHomeHandle,
    backend: SandboxWrappedBackendKind,
    snapshots: readonly FrozenSkillSnapshot[]
  ): Promise<readonly string[]> {
    const stagedPaths: string[] = [];
    for (const entry of snapshots) {
      if (entry.status !== 'frozen' || entry.body === undefined) continue;
      const safeName = encodeStagedSkillDirName(entry.skillName);
      const segments =
        backend === 'claude'
          ? ['.claude', 'skills', safeName, 'SKILL.md']
          : ['.agents', 'skills', safeName, 'SKILL.md'];
      const fullPath = path.join(handle.homeDir, ...segments);

      let matchesExisting = false;
      let existsOnDisk = false;
      try {
        const existing = await openWithinRoot(handle.homeDir, segments, {
          flags: 'r',
          createDirs: false
        });
        if (existing.outcome === 'opened') {
          existsOnDisk = true;
          try {
            const current = await existing.handle.readFile('utf8');
            const st = await existing.handle.stat();
            const modeOk = this.platform === 'win32' || (st.mode & 0o777) === 0o400;
            if (current === entry.body && modeOk) {
              matchesExisting = true;
            }
          } finally {
            try {
              await existing.handle.close();
            } catch {
              // Ignore close error on read check.
            }
          }
        }
      } catch {
        // Treat missing/unreadable staging path as absent and write freshly below.
      }
      if (matchesExisting) {
        stagedPaths.push(fullPath);
        continue;
      }
      if (existsOnDisk) {
        const unlinkVerdict = await resolveContainedLink(fullPath, [handle.homeDir]);
        if (unlinkVerdict.outcome !== 'contained') {
          throw new Error(`Refused replacing uncontained staged skill '${entry.skillName}'.`);
        }
        await fsp.unlink(unlinkVerdict.resolved);
      }

      // Create directly at `0o400` (`flags: 'wx'`). Writing through the newly-opened fd succeeds
      // on POSIX despite mode `0o400` (unlike `narrowMode`, which only clears non-owner bits).
      const opened = await openWithinRoot(handle.homeDir, segments, {
        flags: 'wx',
        createDirs: true,
        dirMode: 0o700,
        fileMode: 0o400
      });
      if (opened.outcome === 'refused') {
        throw new Error(`Unable to stage frozen skill '${entry.skillName}' (${opened.reason}).`);
      }
      try {
        await opened.handle.writeFile(entry.body, 'utf8');
        if (this.platform !== 'win32') {
          const st = await opened.handle.stat();
          if ((st.mode & 0o777) !== 0o400) {
            throw new Error(
              `Staged frozen skill '${entry.skillName}' mode was 0o${(st.mode & 0o777).toString(8)}, expected 0o400.`
            );
          }
        }
      } catch (err) {
        try {
          await opened.handle.close();
        } catch {
          // Ignore close error before removing partial staged file.
        }
        const partial = await resolveContainedLink(fullPath, [handle.homeDir]);
        if (partial.outcome === 'contained') {
          try {
            await fsp.unlink(partial.resolved);
          } catch {
            // Best-effort cleanup of partial staged skill file.
          }
        }
        throw err;
      }
      try {
        await opened.handle.close();
      } catch {
        // Ignore close error after verified staging write.
      }
      stagedPaths.push(fullPath);
    }
    return Object.freeze(stagedPaths);
  }

  /** Remove the scratch root for one terminal Run safely within `this.baseRoot`. */
  public async cleanupRun(runId: string): Promise<void> {
    const pending = this.creating.get(runId);
    if (pending !== undefined) {
      try {
        await pending;
      } catch {
        // Ignore creation failure; remove any partial entry tracked below.
      }
    }
    const entry = this.entries.get(runId);
    if (entry === undefined) return;
    entry.disposed = true;
    this.entries.delete(runId);
    if (entry.stagingBackends.size > 0) {
      await Promise.allSettled([...entry.stagingBackends.values()]);
    }
    await this.safeRemoveRunRoot(entry.rootDir, entry.baseRoot);
  }

  /** Remove all tracked and in-flight per-Run scratch roots (called on host deactivation). */
  public async cleanupAll(): Promise<void> {
    const runIds = new Set<string>([...this.entries.keys(), ...this.creating.keys()]);
    for (const runId of runIds) {
      try {
        await this.cleanupRun(runId);
      } catch {
        // Continue sweeping remaining Run roots on best-effort host disposal.
      }
    }
  }

  /**
   * L156 — Startup sweep of orphaned scratch roots left by crashed extension-host processes.
   *
   * Inspects `.owner.json` inside each immediate child directory of `baseRoot`, removes only
   * directories whose recorded owner PID is dead (`ESRCH`), and leaves live sibling windows,
   * active tracked entries, and unrecognized/markerless entries untouched. Never creates `baseRoot`.
   */
  public async sweepOrphanedRuns(options?: {
    readonly isPidAlive?: (pid: number) => boolean;
  }): Promise<{ readonly removed: number; readonly kept: number }> {
    const isPidAlive = options?.isPidAlive ?? defaultIsPidAlive;
    let baseStat: Awaited<ReturnType<typeof fsp.lstat>>;
    try {
      baseStat = await fsp.lstat(this.baseRoot);
    } catch {
      return { removed: 0, kept: 0 };
    }
    if (baseStat.isSymbolicLink() || !baseStat.isDirectory()) {
      return { removed: 0, kept: 0 };
    }
    if (
      this.platform !== 'win32' &&
      typeof process.getuid === 'function' &&
      baseStat.uid !== process.getuid()
    ) {
      return { removed: 0, kept: 0 };
    }
    let realBase: string;
    let dirents: Dirent[];
    try {
      realBase = await fsp.realpath(this.baseRoot);
      dirents = await fsp.readdir(realBase, { withFileTypes: true });
    } catch {
      return { removed: 0, kept: 0 };
    }

    const activeDirNames = new Set<string>();
    for (const entry of this.entries.values()) {
      activeDirNames.add(entry.dirName);
    }

    let removed = 0;
    let kept = 0;
    for (const dirent of dirents) {
      if (!dirent.isDirectory() || dirent.isSymbolicLink()) continue;
      if (activeDirNames.has(dirent.name)) {
        kept += 1;
        continue;
      }
      const marker = await this.readOwnerMarker(realBase, dirent.name);
      if (marker === null || isPidAlive(marker.pid)) {
        kept += 1;
        continue;
      }
      try {
        await this.safeRemoveRunRoot(path.join(realBase, dirent.name), realBase);
        removed += 1;
      } catch {
        kept += 1;
      }
    }
    return { removed, kept };
  }

  private async readOwnerMarker(
    realBase: string,
    dirName: string
  ): Promise<ScratchOwnerMarker | null> {
    const opened = await openWithinRoot(realBase, [dirName, OWNER_MARKER_FILE_NAME], {
      flags: 'r',
      createDirs: false
    });
    if (opened.outcome === 'refused') return null;
    try {
      const st = await opened.handle.stat();
      if (!st.isFile() || st.size <= 0 || st.size > MAX_OWNER_MARKER_BYTES) return null;
      const content = await opened.handle.readFile('utf8');
      return parseOwnerMarker(content);
    } catch {
      return null;
    } finally {
      try {
        await opened.handle.close();
      } catch {
        // Ignore close error on owner marker read.
      }
    }
  }

  private async safeRemoveRunRoot(rootDir: string, trustedBaseRoot: string): Promise<void> {
    try {
      const st = await fsp.lstat(rootDir);
      if (st.isSymbolicLink()) return;
    } catch {
      // Already absent or unreadable; nothing to remove.
      return;
    }
    let realBase: string;
    try {
      realBase = await fsp.realpath(trustedBaseRoot);
    } catch {
      // Base root disappeared; refuse removing outside a verified anchor.
      return;
    }
    const verdict = await resolveContainedTarget(rootDir, [realBase]);
    if (verdict.outcome !== 'contained' || verdict.resolved === realBase) return;
    await fsp.rm(verdict.resolved, { recursive: true, force: true });
  }

  private async getOrCreateEntry(runId: string): Promise<InternalRunEntry> {
    const existing = this.entries.get(runId);
    if (existing !== undefined) return existing;
    const inFlight = this.creating.get(runId);
    if (inFlight !== undefined) return inFlight;

    const promise = this.createEntry(runId).finally(() => {
      if (this.creating.get(runId) === promise) {
        this.creating.delete(runId);
      }
    });
    this.creating.set(runId, promise);
    return promise;
  }

  private async getOrStageBackend(
    entry: InternalRunEntry,
    backend: SandboxWrappedBackendKind
  ): Promise<StagedBackendState> {
    const existing = entry.stagedBackends.get(backend);
    if (existing !== undefined) return existing;
    const inFlight = entry.stagingBackends.get(backend);
    if (inFlight !== undefined) return inFlight;

    const promise = this.stageBackend(entry, backend)
      .then((state) => {
        entry.stagedBackends.set(backend, state);
        return state;
      })
      .finally(() => {
        if (entry.stagingBackends.get(backend) === promise) {
          entry.stagingBackends.delete(backend);
        }
      });
    entry.stagingBackends.set(backend, promise);
    return promise;
  }

  private async ensureBaseRoot(): Promise<string> {
    const missing: string[] = [];
    let cursor = this.baseRoot;
    let found = false;
    while (!found) {
      try {
        const st = await fsp.lstat(cursor);
        if (cursor === this.baseRoot) {
          if (st.isSymbolicLink() || !st.isDirectory()) {
            throw new Error('OS sandbox baseRoot must be a real directory, not a symlink.');
          }
          if (
            this.platform !== 'win32' &&
            typeof process.getuid === 'function' &&
            st.uid !== process.getuid()
          ) {
            throw new Error('OS sandbox baseRoot is not owned by the current operator UID.');
          }
        }
        found = true;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | null)?.code;
        if (code !== 'ENOENT') throw err;
        const parent = path.dirname(cursor);
        if (parent === cursor) break;
        missing.unshift(path.basename(cursor));
        cursor = parent;
      }
    }
    const realAnchor = await fsp.realpath(cursor);
    if (missing.length > 0) {
      const created = await ensureDirWithinRoot(realAnchor, missing, 0o700);
      if (created.outcome === 'refused') {
        throw new Error(`Unable to create OS sandbox base directory (${created.reason}).`);
      }
    }
    const leafStat = await fsp.lstat(this.baseRoot);
    if (leafStat.isSymbolicLink() || !leafStat.isDirectory()) {
      throw new Error('OS sandbox baseRoot leaf is not a real directory.');
    }
    if (
      this.platform !== 'win32' &&
      typeof process.getuid === 'function' &&
      leafStat.uid !== process.getuid()
    ) {
      throw new Error('OS sandbox baseRoot leaf UID does not match current operator.');
    }
    const realBase = await fsp.realpath(this.baseRoot);
    if (this.platform !== 'win32') {
      const narrowed = await narrowMode(realBase, 0o700);
      if (narrowed.outcome !== 'already-private' && narrowed.outcome !== 'narrowed') {
        throw new Error(`Unable to enforce private mode on OS sandbox baseRoot (${narrowed.outcome}).`);
      }
    }
    return realBase;
  }

  private async createEntry(runId: string): Promise<InternalRunEntry> {
    const baseRoot = await this.ensureBaseRoot();
    const dirName = `${sanitizeRunToken(runId)}-${randomUUID().slice(0, 12)}`;
    const rootDir = path.join(baseRoot, dirName);
    const tmpDir = path.join(rootDir, 'tmp');
    const controlDir = path.join(rootDir, 'control');
    try {
      for (const segments of [[dirName], [dirName, 'tmp'], [dirName, 'control']] as const) {
        const made = await ensureDirWithinRoot(baseRoot, segments, 0o700);
        if (made.outcome === 'refused') {
          throw new Error(`Unable to create OS sandbox directory (${made.reason}).`);
        }
      }
      const marker: ScratchOwnerMarker = {
        schemaVersion: 1,
        pid: process.pid,
        createdAt: new Date().toISOString()
      };
      const openedMarker = await openWithinRoot(baseRoot, [dirName, OWNER_MARKER_FILE_NAME], {
        flags: 'wx',
        createDirs: false,
        fileMode: 0o600
      });
      if (openedMarker.outcome === 'refused') {
        throw new Error(`Unable to write OS sandbox owner marker (${openedMarker.reason}).`);
      }
      try {
        await openedMarker.handle.writeFile(`${JSON.stringify(marker)}\n`, 'utf8');
      } finally {
        try {
          await openedMarker.handle.close();
        } catch {
          // Ignore close error after owner marker write.
        }
      }
    } catch (err) {
      await this.safeRemoveRunRoot(rootDir, baseRoot);
      throw err;
    }
    const entry: InternalRunEntry = {
      runId,
      dirName,
      baseRoot,
      rootDir,
      tmpDir,
      controlDir,
      disposed: false,
      stagedBackends: new Map(),
      stagingBackends: new Map()
    };
    this.entries.set(runId, entry);
    return entry;
  }

  private async precreateImmutableScratchAnchors(homeDir: string): Promise<void> {
    // Pin lowercase APFS vnode names for every parent dir and immutable subpath/settings file
    // so case-variants (`Settings.json`) or missing parent symlink swaps cannot bypass SBPL.
    const dirs: readonly (readonly string[])[] = [
      ['.claude'],
      ['.claude', 'skills'],
      ['.claude', 'commands'],
      ['.agents'],
      ['.agents', 'skills'],
      ['.agents', 'workflows'],
      ['.gemini'],
      ['.gemini', 'skills']
    ];
    for (const segments of dirs) {
      const res = await ensureDirWithinRoot(homeDir, segments, 0o700);
      if (res.outcome === 'refused') {
        throw new Error(`Unable to anchor immutable scratch directory (${res.reason}).`);
      }
    }
    for (const fileName of ['settings.json', 'settings.local.json'] as const) {
      const opened = await openWithinRoot(homeDir, ['.claude', fileName], {
        flags: 'wx',
        createDirs: false,
        fileMode: 0o400
      });
      if (opened.outcome === 'opened') {
        try {
          await opened.handle.writeFile('{}\n', 'utf8');
        } finally {
          try {
            await opened.handle.close();
          } catch {
            // Ignore close error on empty read-only placeholder settings file.
          }
        }
      } else if (opened.errno !== 'EEXIST') {
        throw new Error(`Unable to pin scratch ${fileName} placeholder (${opened.reason}).`);
      }
    }
  }

  private async stageBackend(
    entry: InternalRunEntry,
    backend: SandboxWrappedBackendKind
  ): Promise<StagedBackendState> {
    const wasDisposed = (): boolean => entry.disposed;
    if (wasDisposed()) {
      throw new Error(`Scratch HOME for run '${entry.runId}' was already cleaned up.`);
    }
    const homeSeg = `home-${backend}`;
    const homeReady = await ensureDirWithinRoot(entry.baseRoot, [entry.dirName, homeSeg], 0o700);
    if (homeReady.outcome === 'refused') {
      throw new Error(`Unable to create scratch HOME for '${backend}' (${homeReady.reason}).`);
    }
    const homeDir = path.join(entry.rootDir, homeSeg);
    await this.precreateImmutableScratchAnchors(homeDir);
    if (wasDisposed()) {
      throw new Error(`Scratch HOME for run '${entry.runId}' was cleaned up during staging.`);
    }

    if (backend === 'claude') {
      const credFile = path.join(this.realHomeDir, '.claude', '.credentials.json');
      const copied = await copyPrivateFileBounded(this.realHomeDir, credFile, homeDir, [
        '.claude',
        '.credentials.json'
      ]);
      if (copied) {
        return {
          homeDir,
          stagedAuthKind: 'credentials-file',
          disclosedResiduals: Object.freeze(['staged-claude-credentials-file-in-scratch-home'])
        };
      }
      if (this.platform === 'darwin') {
        const realKeychains = path.join(this.realHomeDir, 'Library', 'Keychains');
        if (await isRealDirectory(realKeychains)) {
          const libReady = await ensureDirWithinRoot(homeDir, ['Library'], 0o700);
          if (libReady.outcome === 'refused') {
            throw new Error(`Unable to create scratch Library directory (${libReady.reason}).`);
          }
          const linkPath = path.join(homeDir, 'Library', 'Keychains');
          try {
            await fsp.symlink(realKeychains, linkPath);
          } catch (err) {
            const code = (err as NodeJS.ErrnoException | null)?.code;
            if (code !== 'EEXIST') throw err;
          }
          return {
            homeDir,
            stagedAuthKind: 'keychain-symlink',
            disclosedResiduals: Object.freeze([
              'darwin-keychain-read-only-and-securityd-mach-lookup'
            ])
          };
        }
      }
      return { homeDir, stagedAuthKind: 'none', disclosedResiduals: Object.freeze([]) };
    }

    // `agy`: copy ONLY `antigravity-oauth-token` and `installation_id` (no Keychain access).
    const agyRelDir = ['.gemini', 'antigravity-cli'] as const;
    const agyReady = await ensureDirWithinRoot(homeDir, agyRelDir, 0o700);
    if (agyReady.outcome === 'refused') {
      throw new Error(`Unable to create scratch agy auth directory (${agyReady.reason}).`);
    }
    let copiedToken = false;
    for (const fileName of AGY_AUTH_FILES) {
      const srcPath = path.join(this.realHomeDir, ...agyRelDir, fileName);
      const ok = await copyPrivateFileBounded(this.realHomeDir, srcPath, homeDir, [
        ...agyRelDir,
        fileName
      ]);
      if (ok && fileName === 'antigravity-oauth-token') {
        copiedToken = true;
      }
    }
    return {
      homeDir,
      stagedAuthKind: copiedToken ? 'oauth-token-copy' : 'none',
      disclosedResiduals: Object.freeze([
        ...(copiedToken ? ['staged-agy-oauth-token-in-scratch-home'] : []),
        'agy-loopback-wildcard-for-local-language-server'
      ])
    };
  }
}
