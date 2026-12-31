// FR-R9-01 — host `OsSandboxRuntimePort` orchestrating macOS Seatbelt (`sandbox-exec`),
// per-Run backend-isolated scratch `HOME`/`TMPDIR`, immutable read-only `control` dir,
// loopback provider-allowlisting CONNECT proxy, Phase-effect write narrowing, frozen
// skill staging, and Claude `--settings` pinning.
//
// Zero `vscode` imports; zero `child_process` imports (reuses `spawnStdioTransport`).
import { randomBytes, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { getBackendDescriptor } from '../../contracts/backend-descriptors';
import {
  DEFAULT_SANDBOX_PROVIDER_HOSTS,
  OS_SANDBOX_UNAVAILABLE_WARNING,
  parseOsSandboxMode,
  type OsSandboxLaunchCommand,
  type OsSandboxMode,
  type OsSandboxPrepareInput,
  type OsSandboxPrepareResult,
  type OsSandboxRuntimePort,
  type ParsedOsSandboxMode,
  type SandboxWrappedBackendKind
} from '../../contracts/os-sandbox';
import { verifyFrozenSkillSnapshots } from '../../lib/frozen-skills';
import { resolveContainedLink } from '../../lib/path-containment';
import {
  WORKSPACE_PROTECTED_BASENAME_PATTERNS,
  normalizeProtectedComparePath,
  verifySymlinkFreeUnderAnchorSync
} from '../../lib/protected-path-match';
import { ensureDirWithinRoot, openWithinRoot, segmentsUnderRoot } from '../../lib/safe-open';
import { buildPinnedClaudeSettings, writePinnedClaudeSettingsFile } from './claude-settings-pin';
import { startSandboxEgressProxy } from './sandbox-egress-proxy';
import { ScratchHomeManager } from './scratch-home';
import {
  DEFAULT_DENIED_HOME_SUBPATHS,
  MACOS_SANDBOX_EXEC_PATH,
  buildSeatbeltProfile,
  canonicalizeSandboxPath
} from './seatbelt-profile';
import { deriveSandboxWriteProfile } from './write-profile';

const SANDBOX_ENV_UNSET: readonly string[] = Object.freeze([
  'ALL_PROXY',
  'all_proxy',
  'CLAUDE_CONFIG_DIR'
]);

const PROTECTED_SCHEGENT_BASENAMES: ReadonlySet<string> = new Set([
  'audit.log',
  'cli-transport.log',
  'metrics-rollup.jsonl',
  'state.json',
  'queue.json'
]);

export interface OsSandboxRuntimeOptions {
  readonly readMode: () => OsSandboxMode | ParsedOsSandboxMode;
  readonly sandboxExecPath?: string;
  readonly scratchBaseRoot?: string;
  readonly realHomeDir?: string;
  readonly extraDenyReadPaths?: readonly string[];
  readonly providerHostsOverride?: Partial<Record<SandboxWrappedBackendKind, readonly string[]>>;
  /** When true, require an ephemeral `Proxy-Authorization: Basic` token on loopback CONNECT requests. */
  readonly requireProxyAuth?: boolean;
  /** When true, still pin Claude `--settings` (disable hooks/project MCP) even when `osSandboxMode === 'off'`. */
  readonly pinClaudeWhenOff?: boolean;
}

function normalizeModeReading(raw: OsSandboxMode | ParsedOsSandboxMode): ParsedOsSandboxMode {
  if (typeof raw === 'object') {
    return raw;
  }
  return parseOsSandboxMode(raw);
}

async function isExecutableFile(targetPath: string): Promise<boolean> {
  try {
    await fsp.access(targetPath, fs.constants.X_OK);
    return (await fsp.stat(targetPath)).isFile();
  } catch {
    // Unreachable or non-executable binary triggers fail-closed refusal.
    return false;
  }
}

function buildBroadDirectoriesSet(realHomeDir: string): ReadonlySet<string> {
  const realHomeCanon = canonicalizeSandboxPath(realHomeDir);
  const dirs = new Set<string>([
    path.sep,
    '/Users',
    '/Applications',
    '/tmp',
    '/private/tmp',
    '/var',
    '/private/var',
    path.resolve(realHomeDir),
    realHomeCanon,
    path.join(realHomeCanon, 'Library'),
    path.join(realHomeCanon, '.local'),
    path.join(realHomeCanon, '.local', 'share'),
    path.join(realHomeCanon, '.local', 'state'),
    path.join(realHomeCanon, '.config')
  ]);
  return dirs;
}

async function collectExecutableReadRoots(
  input: OsSandboxPrepareInput,
  realHomeDir: string
): Promise<{
  readonly subpaths: readonly string[];
  readonly literals: readonly string[];
}> {
  const subpaths = new Set<string>();
  const literals = new Set<string>();
  const broadDirs = buildBroadDirectoriesSet(realHomeDir);

  const addSafeParentOrLiteral = (filePath: string): void => {
    const dir = path.dirname(filePath);
    const canonDir = canonicalizeSandboxPath(dir);
    if (broadDirs.has(dir) || broadDirs.has(canonDir)) {
      literals.add(filePath);
    } else {
      subpaths.add(canonDir);
    }
  };

  const addExecutable = (target: string | undefined): void => {
    if (!target || !path.isAbsolute(target)) return;
    const canonical = canonicalizeSandboxPath(target);
    addSafeParentOrLiteral(target);
    addSafeParentOrLiteral(canonical);
  };

  addExecutable(input.resolvedCliPath);
  addExecutable(input.nodeExecPath ?? process.execPath);

  if (input.bridgeScriptPath && path.isAbsolute(input.bridgeScriptPath)) {
    const distDir = path.dirname(input.bridgeScriptPath);
    const canonDist = canonicalizeSandboxPath(distDir);
    if (broadDirs.has(canonDist)) {
      literals.add(canonicalizeSandboxPath(input.bridgeScriptPath));
    } else {
      subpaths.add(canonDist);
    }
    // Node 24's ESM/CJS resolver inspects `<extRoot>/package.json` above `dist/acp-stdio-bridge.js`.
    const extPkgJson = path.join(path.dirname(distDir), 'package.json');
    try {
      await fsp.access(extPkgJson);
      literals.add(canonicalizeSandboxPath(extPkgJson));
    } catch {
      // Optional package.json adjacent to bridge bundle.
    }
  }

  return {
    subpaths: [...subpaths],
    literals: [...literals]
  };
}

function isInsideOrEqual(candidate: string, parent: string): boolean {
  const normCand = normalizeProtectedComparePath(candidate);
  const rawParent = normalizeProtectedComparePath(parent);
  const normParent = rawParent.endsWith('/') && rawParent.length > 1 ? rawParent.slice(0, -1) : rawParent;
  return normCand === normParent || normCand.startsWith(`${normParent}/`);
}

function isProtectedWriteTarget(
  canonicalTarget: string,
  anchorCanonical: string,
  writeProfile: 'read-only' | 'workspace-write' | 'git-write',
  deniedRoots: readonly string[]
): boolean {
  if (deniedRoots.some((root) => isInsideOrEqual(canonicalTarget, root))) {
    return true;
  }
  if (writeProfile !== 'git-write' && isInsideOrEqual(canonicalTarget, path.join(anchorCanonical, '.git'))) {
    return true;
  }
  const base = path.basename(canonicalTarget).toLowerCase();
  if (WORKSPACE_PROTECTED_BASENAME_PATTERNS.some((re) => re.test(base))) {
    return true;
  }
  const schegentRoot = path.join(anchorCanonical, '.schegent');
  if (isInsideOrEqual(canonicalTarget, schegentRoot) && PROTECTED_SCHEGENT_BASENAMES.has(base)) {
    return true;
  }
  return false;
}

function verifyExtraWriteTarget(
  rawPath: string,
  anchors: readonly { readonly raw: string; readonly canonical: string }[],
  writeProfile: 'read-only' | 'workspace-write' | 'git-write',
  deniedRoots: readonly string[]
): { readonly canonicalTarget: string; readonly anchorCanonical: string } | null {
  if (!path.isAbsolute(rawPath) || /[\0\r\n]/.test(rawPath)) return null;
  for (const anchor of anchors) {
    const verified = verifySymlinkFreeUnderAnchorSync(anchor.raw, anchor.canonical, rawPath);
    if (verified === null) continue;
    if (isProtectedWriteTarget(verified, anchor.canonical, writeProfile, deniedRoots)) {
      return null;
    }
    return { canonicalTarget: verified, anchorCanonical: anchor.canonical };
  }
  return null;
}

async function safeUnlinkInRoot(targetPath: string, allowedRoot: string): Promise<void> {
  const verdict = await resolveContainedLink(targetPath, [allowedRoot]);
  if (verdict.outcome !== 'contained') return;
  try {
    await fsp.unlink(verdict.resolved);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code !== 'ENOENT') throw err;
  }
}

export function createOsSandboxRuntime(options: OsSandboxRuntimeOptions): OsSandboxRuntimePort {
  const sandboxExecPath = options.sandboxExecPath ?? MACOS_SANDBOX_EXEC_PATH;
  const realHomeDir = path.resolve(options.realHomeDir ?? os.homedir());
  const scratchHomes = new ScratchHomeManager({
    ...(options.scratchBaseRoot !== undefined ? { baseRoot: options.scratchBaseRoot } : {}),
    realHomeDir
  });

  const prepareAttempt = async (input: OsSandboxPrepareInput): Promise<OsSandboxPrepareResult> => {
    // Always verify frozen skills fail-closed even when sandbox is bypassed.
    verifyFrozenSkillSnapshots(input.frozenSkills);

    const parsedMode = normalizeModeReading(options.readMode());
    if (!parsedMode.valid) {
      return {
        outcome: 'refused',
        warningCode: OS_SANDBOX_UNAVAILABLE_WARNING,
        detail: 'Invalid schegent.backend.osSandboxMode setting value; failing closed.'
      };
    }
    if (parsedMode.mode === 'off') {
      if (options.pinClaudeWhenOff !== true || input.backend !== 'claude') {
        return { outcome: 'bypass' };
      }
      const writeProfile = deriveSandboxWriteProfile({
        ...(input.sideEffects !== undefined ? { sideEffects: input.sideEffects } : {}),
        ...(input.capabilities !== undefined ? { capabilities: input.capabilities } : {})
      });
      const hasAuthorizedSidecarWrite =
        (typeof input.phaseMessagePath === 'string' && input.phaseMessagePath.length > 0) ||
        (input.authorizedOutputPaths?.length ?? 0) > 0;
      const realHomeCanon = canonicalizeSandboxPath(realHomeDir);
      const pinnedDoc = buildPinnedClaudeSettings({
        writeProfile,
        realHomeDir: realHomeCanon,
        ...(hasAuthorizedSidecarWrite ? { hasAuthorizedSidecarWrite: true } : {}),
        ...(input.capabilities !== undefined ? { capabilities: input.capabilities } : {})
      });
      const controlDir = await scratchHomes.ensureControlDirForRun(input.runId);
      let claudeSettingsPath: string;
      try {
        claudeSettingsPath = await writePinnedClaudeSettingsFile(controlDir, pinnedDoc);
      } catch (err) {
        if (input.ephemeralRun === true) {
          try {
            await scratchHomes.cleanupRun(input.runId);
          } catch {
            // Best-effort rollback of ad-hoc control root on setup failure.
          }
        }
        throw err;
      }
      let disposed = false;
      const dispose = async (): Promise<void> => {
        if (disposed) return;
        disposed = true;
        try {
          await safeUnlinkInRoot(claudeSettingsPath, controlDir);
        } catch {
          // Best-effort per-attempt cleanup; Run root cleanup sweeps everything at end of Run.
        }
        let controlDirEmpty = false;
        if (input.ephemeralRun !== true) {
          try {
            controlDirEmpty = (await fsp.readdir(controlDir)).length === 0;
          } catch {
            // Treat unreadable controlDir as non-empty to skip cleanup.
          }
        }
        if (input.ephemeralRun === true || controlDirEmpty) {
          try {
            await scratchHomes.cleanupRun(input.runId);
          } catch {
            // Best-effort cleanup of ad-hoc or empty 'off'-mode control root.
          }
        }
      };
      return {
        outcome: 'wrapped',
        attempt: Object.freeze({
          sandboxed: false,
          envOverlay: Object.freeze({}),
          envUnset: Object.freeze([] as const),
          writeProfile,
          stagedAuthKind: 'none' as const,
          disclosedResiduals: Object.freeze([] as const),
          wrapLaunch: (inner: OsSandboxLaunchCommand) => inner,
          claudeSettingsPath,
          claudeSettingSources: 'user',
          ...(input.isNativeReview !== true ? { claudeDisableSlashCommands: true } : {}),
          snapshotEgressStats: () =>
            Object.freeze({
              allowedCount: 0,
              deniedCount: 0,
              allowedHostsSeen: Object.freeze([] as const),
              deniedTargetsSeen: Object.freeze([] as const)
            }),
          dispose
        })
      };
    }
    // Backends with a native OS sandbox (`codex`) stay unwrapped because macOS forbids
    // nested `sandbox_init` inside an active Seatbelt sandbox.
    if (getBackendDescriptor(input.backend).containmentMechanism !== 'none') {
      return { outcome: 'bypass' };
    }
    if (input.backend !== 'claude' && input.backend !== 'agy') {
      return {
        outcome: 'refused',
        warningCode: OS_SANDBOX_UNAVAILABLE_WARNING,
        detail: `Unsupported uncontained backend '${String(input.backend)}' for seatbelt-darwin.`
      };
    }
    const backend: SandboxWrappedBackendKind = input.backend;

    const platformOs = input.platform?.os ?? process.platform;
    const platformArch = input.platform?.arch ?? process.arch;
    const locality = input.platform?.locality ?? 'local';
    if (platformOs !== 'darwin' || platformArch !== 'arm64' || locality !== 'local') {
      return {
        outcome: 'refused',
        warningCode: OS_SANDBOX_UNAVAILABLE_WARNING,
        detail: `seatbelt-darwin requires local darwin/arm64 (observed ${platformOs}/${platformArch}/${locality}).`
      };
    }
    if (!(await isExecutableFile(sandboxExecPath))) {
      return {
        outcome: 'refused',
        warningCode: OS_SANDBOX_UNAVAILABLE_WARNING,
        detail: `macOS Seatbelt launcher unavailable at '${sandboxExecPath}'.`
      };
    }

    const writeProfile = deriveSandboxWriteProfile({
      ...(input.sideEffects !== undefined ? { sideEffects: input.sideEffects } : {}),
      ...(input.capabilities !== undefined ? { capabilities: input.capabilities } : {})
    });

    let prediscoveredChildGitRoots: string[] | undefined;
    if (writeProfile !== 'git-write') {
      const wsCanon = canonicalizeSandboxPath(input.workspaceRoot);
      let wsEntries: fs.Dirent[];
      try {
        wsEntries = await fsp.readdir(wsCanon, { withFileTypes: true });
      } catch (err) {
        return {
          outcome: 'refused',
          warningCode: OS_SANDBOX_UNAVAILABLE_WARNING,
          detail: `Workspace directory cannot be listed for OS sandbox .git protection (${err instanceof Error ? err.message : String(err)}).`
        };
      }
      prediscoveredChildGitRoots = [];
      for (const entry of wsEntries) {
        if (!entry.isDirectory()) continue;
        if (entry.name === '.git' || entry.name === '.schegent' || entry.name === 'node_modules') {
          continue;
        }
        const childRoot = path.join(wsCanon, entry.name);
        try {
          await fsp.lstat(path.join(childRoot, '.git'));
          prediscoveredChildGitRoots.push(childRoot);
        } catch {
          // No nested .git inside this child directory.
        }
      }
    }

    const realHomeCanon = canonicalizeSandboxPath(realHomeDir);
    const deniedRoots = [
      ...DEFAULT_DENIED_HOME_SUBPATHS.map((rel) => canonicalizeSandboxPath(path.join(realHomeCanon, rel))),
      ...(options.extraDenyReadPaths ?? []).map((p) => canonicalizeSandboxPath(p))
    ];
    const anchorCandidates = [input.workspaceRoot, ...(input.extraWriteAnchorRoots ?? [])].filter(
      (p) => path.isAbsolute(p) && !/[\0\r\n]/.test(p)
    );
    const anchors = anchorCandidates.map((raw) => ({
      raw,
      canonical: canonicalizeSandboxPath(raw)
    }));

    const ensureExtraWriteParent = async (
      checked: { readonly canonicalTarget: string; readonly anchorCanonical: string },
      label: string
    ): Promise<OsSandboxPrepareResult | null> => {
      const parentDir = path.dirname(checked.canonicalTarget);
      const parentSegs = segmentsUnderRoot(checked.anchorCanonical, parentDir);
      if (parentSegs !== null && parentSegs.length > 0) {
        const dirRes = await ensureDirWithinRoot(checked.anchorCanonical, parentSegs, 0o700);
        if (dirRes.outcome === 'refused') {
          return {
            outcome: 'refused',
            warningCode: OS_SANDBOX_UNAVAILABLE_WARNING,
            detail: `Unable to prepare ${label} parent directory (${dirRes.reason}).`
          };
        }
      }
      return null;
    };

    const extraWritePaths: string[] = [];
    let hasAuthorizedSidecarWrite = false;
    if (typeof input.phaseMessagePath === 'string' && input.phaseMessagePath.length > 0) {
      const checked = verifyExtraWriteTarget(
        input.phaseMessagePath,
        anchors,
        writeProfile,
        deniedRoots
      );
      if (checked === null) {
        return {
          outcome: 'refused',
          warningCode: OS_SANDBOX_UNAVAILABLE_WARNING,
          detail: 'phaseMessagePath failed symlink-free containment verification for OS sandbox.'
        };
      }
      const dirRefusal = await ensureExtraWriteParent(checked, 'phaseMessagePath');
      if (dirRefusal !== null) return dirRefusal;
      extraWritePaths.push(checked.canonicalTarget);
      hasAuthorizedSidecarWrite = true;
    }
    for (const outPath of input.authorizedOutputPaths ?? []) {
      const checked = verifyExtraWriteTarget(outPath, anchors, writeProfile, deniedRoots);
      if (checked === null) {
        return {
          outcome: 'refused',
          warningCode: OS_SANDBOX_UNAVAILABLE_WARNING,
          detail: 'authorizedOutputPath failed symlink-free containment verification for OS sandbox.'
        };
      }
      const dirRefusal = await ensureExtraWriteParent(checked, 'authorizedOutputPath');
      if (dirRefusal !== null) return dirRefusal;
      extraWritePaths.push(checked.canonicalTarget);
      hasAuthorizedSidecarWrite = true;
    }

    const scratch = await scratchHomes.ensureForRun(input.runId, backend);
    let proxy: Awaited<ReturnType<typeof startSandboxEgressProxy>> | null = null;
    const controlFilesToRemove: string[] = [];

    try {
      // L157: keep all post-scratch setup steps inside the cleanup try so ephemeral runs never
      // leak staged credentials or temp directories if skill staging or proxy startup throws.
      const frozenEntries = input.frozenSkills ?? [];
      if (frozenEntries.length > 0) {
        await scratchHomes.stageFrozenSkills(scratch, backend, frozenEntries);
      }

      const allowedHosts =
        options.providerHostsOverride?.[backend] ?? DEFAULT_SANDBOX_PROVIDER_HOSTS[backend];
      const authToken =
        options.requireProxyAuth === true ? randomBytes(24).toString('base64url') : undefined;
      const startedProxy = await startSandboxEgressProxy({
        allowedHosts,
        ...(authToken !== undefined ? { authToken } : {})
      });
      proxy = startedProxy;

      let claudeSettingsPath: string | undefined;
      let claudeSettingSources: string | undefined;
      let claudeDisableSlashCommands: boolean | undefined;

      if (backend === 'claude') {
        const pinnedDoc = buildPinnedClaudeSettings({
          writeProfile,
          realHomeDir: realHomeCanon,
          ...(hasAuthorizedSidecarWrite ? { hasAuthorizedSidecarWrite: true } : {}),
          ...(input.capabilities !== undefined ? { capabilities: input.capabilities } : {})
        });
        claudeSettingsPath = await writePinnedClaudeSettingsFile(scratch.controlDir, pinnedDoc);
        controlFilesToRemove.push(claudeSettingsPath);
        claudeSettingSources = 'user';
        // Disable live slash-command expansion under Seatbelt on normal Phase turns so mutated
        // or post-enqueue-planted workspace `.claude/skills/` and `.claude/commands/` files cannot
        // override frozen prompts. Keep built-in slash commands enabled on native-review helper
        // turns (`/code-review`, `/security-review`), which run read-only under `sideEffects: 'none'`.
        claudeDisableSlashCommands = input.isNativeReview !== true;
      }

      const execRoots = await collectExecutableReadRoots(input, realHomeDir);
      const sbpl = buildSeatbeltProfile(
        {
          backend,
          workspaceRoot: input.workspaceRoot,
          scratchHomeDir: scratch.homeDir,
          scratchTmpDir: scratch.tmpDir,
          readOnlyControlDir: scratch.controlDir,
          writeProfile,
          realHomeDir,
          executableReadSubpaths: execRoots.subpaths,
          executableReadLiterals: execRoots.literals,
          allowReadOnlyKeychains: backend === 'claude' && scratch.stagedAuthKind === 'keychain-symlink',
          extraWritePaths,
          ...(options.extraDenyReadPaths !== undefined
            ? { extraDenyReadPaths: options.extraDenyReadPaths }
            : {}),
          proxyPort: startedProxy.port,
          allowAllLoopback: backend === 'agy'
        },
        undefined,
        prediscoveredChildGitRoots !== undefined
          ? { prediscoveredChildGitRoots }
          : undefined
      );

      const sbFileName = `seatbelt-${randomUUID()}.sb`;
      const sbFilePath = path.join(scratch.controlDir, sbFileName);
      const openedSb = await openWithinRoot(scratch.controlDir, [sbFileName], {
        flags: 'wx',
        createDirs: false,
        fileMode: 0o600
      });
      if (openedSb.outcome === 'refused') {
        throw new Error(`Unable to write Seatbelt profile file (${openedSb.reason}).`);
      }
      controlFilesToRemove.push(sbFilePath);
      try {
        await openedSb.handle.writeFile(sbpl, 'utf8');
      } finally {
        try {
          await openedSb.handle.close();
        } catch {
          // Ignore close error after profile write so original failure surfaces.
        }
      }

      const envOverlay: Record<string, string> = {
        HOME: scratch.homeDir,
        TMPDIR: scratch.tmpDir,
        TMP: scratch.tmpDir,
        TEMP: scratch.tmpDir,
        XDG_CONFIG_HOME: path.join(scratch.homeDir, '.config'),
        XDG_DATA_HOME: path.join(scratch.homeDir, '.local', 'share'),
        XDG_CACHE_HOME: path.join(scratch.homeDir, '.cache'),
        HTTPS_PROXY: startedProxy.proxyUrl,
        HTTP_PROXY: startedProxy.proxyUrl,
        https_proxy: startedProxy.proxyUrl,
        http_proxy: startedProxy.proxyUrl,
        NO_PROXY: 'localhost,127.0.0.1',
        no_proxy: 'localhost,127.0.0.1',
        ...(backend === 'claude' ? { CLAUDE_CODE_TMPDIR: scratch.tmpDir } : {}),
        ...(writeProfile !== 'git-write' ? { GIT_OPTIONAL_LOCKS: '0' } : {})
      };

      let disposed = false;
      const dispose = async (): Promise<void> => {
        if (disposed) return;
        disposed = true;
        await startedProxy.close();
        for (const filePath of controlFilesToRemove) {
          try {
            await safeUnlinkInRoot(filePath, scratch.controlDir);
          } catch {
            // Best-effort per-attempt cleanup; Run root cleanup sweeps everything at end of Run.
          }
        }
        if (input.ephemeralRun === true) {
          try {
            await scratchHomes.cleanupRun(input.runId);
          } catch {
            // Best-effort cleanup of ad-hoc invocation scratch root.
          }
        }
      };

      return {
        outcome: 'wrapped',
        attempt: Object.freeze({
          sandboxed: true,
          envOverlay: Object.freeze(envOverlay),
          envUnset: SANDBOX_ENV_UNSET,
          writeProfile,
          stagedAuthKind: scratch.stagedAuthKind,
          disclosedResiduals: scratch.disclosedResiduals,
          wrapLaunch: (inner: OsSandboxLaunchCommand) => ({
            command: sandboxExecPath,
            args: ['-f', sbFilePath, '--', inner.command, ...inner.args]
          }),
          ...(claudeSettingsPath !== undefined ? { claudeSettingsPath } : {}),
          ...(claudeSettingSources !== undefined ? { claudeSettingSources } : {}),
          ...(claudeDisableSlashCommands === true ? { claudeDisableSlashCommands: true } : {}),
          snapshotEgressStats: () => startedProxy.snapshotStats(),
          dispose
        })
      };
    } catch (err) {
      if (proxy !== null) {
        await proxy.close();
      }
      for (const filePath of controlFilesToRemove) {
        try {
          await safeUnlinkInRoot(filePath, scratch.controlDir);
        } catch {
          // Best-effort rollback of per-attempt control files on setup failure.
        }
      }
      if (input.ephemeralRun === true) {
        try {
          await scratchHomes.cleanupRun(input.runId);
        } catch {
          // Best-effort rollback of ad-hoc scratch root on setup failure.
        }
      }
      throw err;
    }
  };

  return Object.freeze({
    prepareAttempt,
    cleanupRun: (runId: string) => scratchHomes.cleanupRun(runId),
    cleanupAll: () => scratchHomes.cleanupAll(),
    sweepOrphanedRuns: () => scratchHomes.sweepOrphanedRuns()
  });
}
