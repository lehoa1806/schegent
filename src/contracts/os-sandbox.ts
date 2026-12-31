// FR-R9-01 — pure contracts for optional host OS sandbox wrapping (`seatbelt-darwin`),
// per-Run scratch `HOME` staging, Phase-effect write narrowing, loopback provider egress
// proxy stats, and the Linux `bubblewrap`/Landlock prototype descriptor.
//
// Zero acting-layer imports; zero `vscode` imports.
import type { BackendRunnerKind } from './backend-kinds';
import type { DeclaredCapabilitySet } from './phase-capabilities';
import type { PhaseSideEffects } from './process-definitions';
import type { FrozenSkillSnapshot } from './frozen-skills';

/** Supported values for the application-scoped `schegent.backend.osSandboxMode` setting. */
export const OS_SANDBOX_MODES = ['off', 'seatbelt-darwin'] as const;
export type OsSandboxMode = (typeof OS_SANDBOX_MODES)[number];

/** Setting key controlling optional host OS sandbox wrapping for uncontained backends. */
export const OS_SANDBOX_MODE_SETTING = 'schegent.backend.osSandboxMode';

/** Warning/refusal code emitted before spawn when sandbox mode is enabled on an unsupported host. */
export const OS_SANDBOX_UNAVAILABLE_WARNING = 'acp-open-refused:os-sandbox-unavailable' as const;

/**
 * Closed filesystem write scope derived exclusively from declared Phase effects
 * (`sideEffects` and `capabilities`) — never from `phaseId` (Hard Rule 65).
 */
export const SANDBOX_WRITE_PROFILES = ['read-only', 'workspace-write', 'git-write'] as const;
export type SandboxWriteProfile = (typeof SANDBOX_WRITE_PROFILES)[number];

/** Uncontained backend kinds eligible for host OS sandbox wrapping (`codex` keeps native Seatbelt). */
export type SandboxWrappedBackendKind = 'claude' | 'agy';

/**
 * Closed default HTTPS (port 443) provider host allowlists observed on `darwin/arm64`
 * (`2026-12-07`, `claude 2.1.335`, `agy 1.5.25`). Exact lowercase hostname match only.
 */
export const DEFAULT_SANDBOX_PROVIDER_HOSTS: Readonly<Record<BackendRunnerKind, readonly string[]>> =
  Object.freeze({
    claude: Object.freeze(['api.anthropic.com'] as const),
    agy: Object.freeze([
      'oauth2.googleapis.com',
      'www.googleapis.com',
      'daily-cloudcode-pa.googleapis.com',
      'aicode.googleapis.com'
    ] as const),
    codex: Object.freeze([] as const)
  });

/** Pure parse result for `schegent.backend.osSandboxMode`; never throws on malformed values. */
export interface ParsedOsSandboxMode {
  readonly mode: OsSandboxMode;
  readonly valid: boolean;
}

export function parseOsSandboxMode(raw: unknown): ParsedOsSandboxMode {
  if (raw === undefined || raw === 'off') {
    return { mode: 'off', valid: true };
  }
  if (raw === 'seatbelt-darwin') {
    return { mode: 'seatbelt-darwin', valid: true };
  }
  return { mode: 'off', valid: false };
}

/** Input specification for generating a deterministic macOS Seatbelt (SBPL v1) profile. */
export interface SeatbeltProfileSpec {
  readonly backend: SandboxWrappedBackendKind;
  readonly workspaceRoot: string;
  readonly scratchHomeDir: string;
  readonly scratchTmpDir: string;
  /** Optional host-immutable per-Run control directory mounted read-only (settings JSON, SBPL). */
  readonly readOnlyControlDir?: string;
  readonly writeProfile: SandboxWriteProfile;
  readonly realHomeDir: string;
  readonly executableReadSubpaths: readonly string[];
  readonly executableReadLiterals?: readonly string[];
  readonly allowReadOnlyKeychains: boolean;
  readonly extraWritePaths?: readonly string[];
  readonly extraDenyReadPaths?: readonly string[];
  readonly proxyPort: number;
  readonly allowAllLoopback: boolean;
}

/** Input specification for generating the deferred Linux `bubblewrap` prototype argv. */
export interface LinuxBubblewrapSpec {
  readonly workspaceRoot: string;
  readonly scratchHomeDir: string;
  readonly scratchTmpDir: string;
  readonly writeProfile: SandboxWriteProfile;
  readonly executableReadPaths: readonly string[];
  readonly extraWritePaths?: readonly string[];
  readonly command: string;
  readonly args: readonly string[];
}

export const LINUX_SANDBOX_STATUS = 'deferred-unqualified' as const;

export interface LinuxBubblewrapPrototype {
  readonly qualified: false;
  readonly status: typeof LINUX_SANDBOX_STATUS;
  readonly binary: 'bwrap';
  readonly args: readonly string[];
  readonly landlockNote: string;
}

/** Closed metadata-only summary of egress proxy decisions (zero headers, bodies, or tokens). */
export interface SandboxEgressStats {
  readonly allowedCount: number;
  readonly deniedCount: number;
  readonly allowedHostsSeen: readonly string[];
  readonly deniedTargetsSeen: readonly string[];
}

export type StagedAuthKind =
  | 'keychain-symlink'
  | 'credentials-file'
  | 'oauth-token-copy'
  | 'none';

export interface OsSandboxLaunchCommand {
  readonly command: string;
  readonly args: readonly string[];
}

export interface OsSandboxPreparedAttempt {
  /** `true` when wrapped inside an OS sandbox (e.g. Seatbelt); `false` when only pinning Claude settings under mode `off`. */
  readonly sandboxed?: boolean;
  readonly envOverlay: Readonly<Record<string, string>>;
  /** Optional inherited env keys stripped when sandboxed (e.g. `ALL_PROXY`, `CLAUDE_CONFIG_DIR`). */
  readonly envUnset?: readonly string[];
  readonly writeProfile: SandboxWriteProfile;
  readonly stagedAuthKind: StagedAuthKind;
  readonly disclosedResiduals: readonly string[];
  readonly wrapLaunch: (inner: OsSandboxLaunchCommand) => OsSandboxLaunchCommand;
  readonly claudeSettingsPath?: string;
  readonly claudeSettingSources?: string;
  readonly claudeDisableSlashCommands?: boolean;
  readonly snapshotEgressStats: () => SandboxEgressStats;
  readonly dispose: () => Promise<void>;
}

export type OsSandboxPrepareResult =
  | { readonly outcome: 'bypass' }
  | {
      readonly outcome: 'refused';
      readonly warningCode: typeof OS_SANDBOX_UNAVAILABLE_WARNING;
      readonly detail: string;
    }
  | {
      readonly outcome: 'wrapped';
      readonly attempt: OsSandboxPreparedAttempt;
    };

export interface OsSandboxPrepareInput {
  readonly backend: BackendRunnerKind;
  readonly runId: string;
  /** When true (ad-hoc invocation without a real Run ID), `attempt.dispose()` deletes the scratch root. */
  readonly ephemeralRun?: boolean;
  readonly workspaceRoot: string;
  /** Optional extra trusted anchor roots permitted for `phaseMessagePath` (e.g. primary repo root for worktree lanes). */
  readonly extraWriteAnchorRoots?: readonly string[];
  readonly resolvedCliPath: string;
  readonly nodeExecPath?: string;
  readonly bridgeScriptPath?: string;
  readonly sideEffects?: PhaseSideEffects;
  readonly capabilities?: DeclaredCapabilitySet;
  readonly phaseMessagePath?: string | null;
  readonly authorizedOutputPaths?: readonly string[];
  readonly frozenSkills?: readonly FrozenSkillSnapshot[];
  /** When true (Claude built-in `/code-review` or `/security-review` helper turn), keep slash commands enabled. */
  readonly isNativeReview?: boolean;
  readonly platform?: {
    readonly os: string;
    readonly arch: string;
    readonly locality?: 'local' | 'remote';
  };
}

/** Narrow port injected into `AcpBackedRunner` so `runner/` never value-imports `services/`. */
export interface OsSandboxRuntimePort {
  prepareAttempt(input: OsSandboxPrepareInput): Promise<OsSandboxPrepareResult>;
  cleanupRun(runId: string): Promise<void>;
  cleanupAll(): Promise<void>;
  /** L156: optional startup sweep removing scratch roots left behind by dead host PIDs. */
  sweepOrphanedRuns?(): Promise<{ readonly removed: number; readonly kept: number }>;
}
