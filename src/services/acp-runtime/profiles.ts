/**
 * FR-R6-F13 (F13-B, F13-C; FR-001, FR-002, FR-003, FR-004, FR-015, FR-016, FR-021) & FR-R7-06 —
 * built-in ACP agent profiles and host launch resolution derived from `BACKEND_DESCRIPTORS`.
 *
 * - Profiles are host-owned constants, never loaded from repository files or workspace text.
 * - Platform qualification is scoped to observed tuples (`darwin/arm64`); unverified platforms
 *   receive `qualification: 'unqualified'` so `openAcpConnection` refuses before spawn (FR-015).
 * - Secrets travel only through the caller-supplied `env` built by `buildSpawnEnv`, never argv.
 *
 * Zero `vscode` imports.
 */
import * as path from 'node:path';
import { isSafeClaudeSettingsPath, isValidClaudeSettingSources } from './bridges/acp-stdio-bridge-helpers';

import {
  ACP_PROFILE_IDS,
  acpQualificationForPlatform,
  classifyHostLocality,
  getBuiltinAcpProfile,
  listBuiltinAcpProfiles,
  type AcpHostLocality,
  type AcpProfilePlatform,
  type BuiltinAcpProfileId,
  type ResolveAcpProfileLaunchInput
} from '../../contracts/acp-profiles';
import type { BackendRunnerKind } from '../../contracts/backend-kinds';
import { getBackendDescriptor } from '../../contracts/backend-descriptors';
import type { DeclaredCapabilitySet } from '../../contracts/phase-capabilities';
import type { StdioLaunch } from '../../contracts/acp-runner-ports';
import { planCapabilityEnforcement, unboundedArgs } from '../capability-enforcement-plan';
import { CapabilityNotEnforceableError } from '../capability-refusal';
import { assertCodexSecurityCapabilities } from '../../runner/native-review-launch';

export {
  ACP_PROFILE_IDS,
  acpQualificationForPlatform,
  classifyHostLocality,
  getBuiltinAcpProfile,
  listBuiltinAcpProfiles,
  type AcpHostLocality,
  type AcpProfilePlatform,
  type BuiltinAcpProfileId,
  type ResolveAcpProfileLaunchInput
};

function resolvePermissionArgs(
  kind: BackendRunnerKind,
  capabilities: DeclaredCapabilitySet | undefined
): readonly string[] {
  if (capabilities === undefined || capabilities.declaredAt === 'default') {
    return unboundedArgs(kind);
  }
  const plan = planCapabilityEnforcement(kind, capabilities);
  if (plan.outcome === 'refused') {
    throw new CapabilityNotEnforceableError(plan.kind, plan.unenforceable, plan.unqualified);
  }
  return plan.args;
}

export function defaultAcpBridgeScriptPath(extensionDistDir?: string): string {
  const baseDir = extensionDistDir ?? path.resolve(__dirname, '..', '..', '..', 'dist');
  return path.join(baseDir, 'acp-stdio-bridge.js');
}

/**
 * Resolves a validated `StdioLaunch` for the backend's built-in ACP profile.
 * Secrets stay in `input.env`; argv carries only non-secret flags and paths.
 */
export function resolveAcpProfileLaunch(input: ResolveAcpProfileLaunchInput): StdioLaunch {
  const hasClaudePinning =
    input.claudeSettingsPath !== undefined ||
    input.claudeSettingSources !== undefined ||
    input.claudeDisableSlashCommands === true;
  if (input.kind !== 'claude' && hasClaudePinning) {
    throw new Error(`Claude settings pinning flags are invalid for backend '${input.kind}'.`);
  }
  if (input.kind === 'codex' && input.nativeReview?.kind === 'security') {
    assertCodexSecurityCapabilities(input.capabilities);
  }
  const permissionArgs = resolvePermissionArgs(input.kind, input.capabilities);
  const profile = getBackendDescriptor(input.kind).acpProfile;

  if (profile.kind === 'native') {
    // H36: reject unsupported high effort levels before spawn (matching agy-cli.ts contract).
    const trimmedEffort = input.effort?.trim();
    if (trimmedEffort === 'xhigh' || trimmedEffort === 'max') {
      throw new Error(
        `agy-acp: effort '${trimmedEffort}' is not supported by Antigravity. Supported levels: low, medium, high`
      );
    }
    return {
      command: input.resolvedCliPath,
      args: [...profile.nativeStdioArgs, ...permissionArgs],
      cwd: input.cwd,
      env: input.env
    };
  }

  const bridgeScript = input.bridgeScriptPath ?? defaultAcpBridgeScriptPath();
  const nodeExec = input.nodeExecPath ?? process.execPath;
  const args: string[] = [bridgeScript, '--backend', input.kind, '--cli', input.resolvedCliPath];
  if (input.executableFileStamp) args.push('--cli-stamp', input.executableFileStamp);
  for (const flag of permissionArgs) {
    args.push('--permission-flag', flag);
  }
  if (input.model && input.model.trim().length > 0) {
    args.push('--model', input.model.trim());
  }
  if (input.effort && input.effort.trim().length > 0) {
    args.push('--effort', input.effort.trim());
  }
  if (input.kind === 'claude') {
    if (input.claudeSettingsPath !== undefined) {
      if (!isSafeClaudeSettingsPath(input.claudeSettingsPath)) {
        throw new Error('Claude launch requires an absolute, traversal-free claudeSettingsPath.');
      }
      args.push('--claude-settings', input.claudeSettingsPath);
    }
    if (input.claudeSettingSources !== undefined) {
      const trimmedSources = input.claudeSettingSources.trim();
      if (trimmedSources.length === 0 || !isValidClaudeSettingSources(trimmedSources)) {
        throw new Error('Claude launch requires valid claudeSettingSources (user|project|local).');
      }
      args.push('--claude-setting-sources', trimmedSources);
    }
    if (input.claudeDisableSlashCommands === true) {
      args.push('--claude-disable-slash-commands');
    }
  }
  if (input.ephemeralVendorSessions === true) {
    args.push('--ephemeral-vendor-sessions');
  }
  if (input.nativeReview !== undefined) {
    args.push('--native-review', input.nativeReview.kind, '--review-base', input.nativeReview.mergeBase);
    if (input.kind === 'codex' && input.nativeReview.kind === 'security') {
      const scannerPath = input.nativeReview.resolvedScannerPath;
      const scannerSha256 = input.nativeReview.resolvedScannerSha256;
      if (typeof scannerPath !== 'string' || !path.isAbsolute(scannerPath)) {
        throw new Error('Codex Security launch requires a host-resolved absolute scanner executable path.');
      }
      if (typeof scannerSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(scannerSha256)) {
        throw new Error('Codex Security launch requires a host-admitted SHA-256 scanner executable digest.');
      }
      args.push('--scanner-cli', scannerPath, '--scanner-sha256', scannerSha256);
    }
    for (const excludedPath of input.nativeReview.excludedPaths ?? []) args.push('--review-exclude', excludedPath);
  }
  // Strip ambient loader-injection variables from the host-owned bridge Node process launch so
  // dynamic linkers and Node preload hooks cannot hijack the bridge before child admission/hashing.
  const bridgeEnv: NodeJS.ProcessEnv = { ...input.env };
  const isSecurityScanner = input.kind === 'codex' && input.nativeReview?.kind === 'security';
  for (const key of Object.keys(bridgeEnv)) {
    const upper = key.toUpperCase();
    if (
      upper === 'NODE_OPTIONS' ||
      upper === 'NODE_COMPILE_CACHE' ||
      upper === 'LD_PRELOAD' ||
      upper === 'LD_LIBRARY_PATH' ||
      upper === 'LD_AUDIT' ||
      upper === 'OPENSSL_CONF' ||
      upper === 'OPENSSL_MODULES' ||
      upper === 'OPENSSL_ENGINES' ||
      upper === 'ELECTRON_RUN_AS_NODE' ||
      upper.startsWith('DYLD_') ||
      (isSecurityScanner && upper === 'CODEX_SECURITY_PROJECT_CONFIG')
    ) {
      delete bridgeEnv[key];
    }
  }
  // Host-owned bridge processes run via `process.execPath`, which is an Electron helper binary
  // inside VS Code / Antigravity extension hosts; force Node mode without widening buildSpawnEnv
  // (312 BUG-001). The bridge strips this variable before spawning downstream provider CLIs.
  bridgeEnv.ELECTRON_RUN_AS_NODE = '1';
  return {
    command: nodeExec,
    args,
    cwd: input.cwd,
    env: bridgeEnv
  };
}
