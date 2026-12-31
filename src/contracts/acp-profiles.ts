/**
 * R-24 — Pure built-in ACP profile descriptors, platform qualification classifier,
 * and launch-input shape relocated from `src/services/acp-runtime/profiles.ts` so
 * `src/runner/` depends solely on contracts rather than `src/services/`.
 *
 * Zero `vscode` imports. Zero reverse edges into upper layers.
 */

import type { AcpQualification, AgentProfile } from './acp-runtime';
import { SUPPORTED_BACKENDS, type BackendRunnerKind } from './backend-kinds';
import {
  getBackendDescriptor,
  mapBackends,
  type BackendMap,
  type BuiltinAcpProfileId
} from './backend-descriptors';
import type { NativeReviewInvocation } from './invocation-types';
import type { DeclaredCapabilitySet } from './phase-capabilities';

export type { BuiltinAcpProfileId };

export const ACP_PROFILE_IDS: BackendMap<BuiltinAcpProfileId> = mapBackends(
  (descriptor) => descriptor.acpProfile.profileId
);

export type AcpHostLocality = 'local' | 'remote';

export interface AcpProfilePlatform {
  readonly os: string;
  readonly arch: string;
  readonly locality?: AcpHostLocality;
}

export function classifyHostLocality(remoteName: string | undefined): AcpHostLocality {
  return typeof remoteName === 'string' && remoteName.trim().length > 0 ? 'remote' : 'local';
}

export function acpQualificationForPlatform(platform: AcpProfilePlatform): AcpQualification {
  return platform.os === 'darwin' && platform.arch === 'arm64' && (platform.locality ?? 'local') === 'local'
    ? 'qualified'
    : 'unqualified';
}

export function getBuiltinAcpProfile(
  kind: BackendRunnerKind,
  options: {
    readonly platform?: AcpProfilePlatform;
    readonly model?: string;
  } = {}
): AgentProfile {
  const platform = options.platform ?? { os: process.platform, arch: process.arch };
  const qualification = acpQualificationForPlatform(platform);
  const model = options.model && options.model.trim().length > 0 ? options.model.trim() : 'default';
  const descriptor = getBackendDescriptor(kind);
  const profile = descriptor.acpProfile;

  return Object.freeze({
    profileId: profile.profileId,
    revision: profile.revision,
    kind: profile.kind,
    executableRef: profile.executableRef,
    attribution: Object.freeze({ provider: profile.provider, backend: descriptor.kind, model }),
    requiredCapabilities: profile.requiredCapabilities,
    qualification
  });
}

export function listBuiltinAcpProfiles(
  platform: AcpProfilePlatform = { os: process.platform, arch: process.arch }
): readonly AgentProfile[] {
  return Object.freeze(SUPPORTED_BACKENDS.map((kind) => getBuiltinAcpProfile(kind, { platform })));
}

export interface ResolveAcpProfileLaunchInput {
  readonly kind: BackendRunnerKind;
  readonly resolvedCliPath: string;
  readonly executableFileStamp?: string;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly capabilities?: DeclaredCapabilitySet;
  readonly model?: string;
  readonly effort?: string;
  readonly claudeSettingsPath?: string;
  readonly claudeSettingSources?: string;
  readonly claudeDisableSlashCommands?: boolean;
  readonly ephemeralVendorSessions?: boolean;
  readonly nativeReview?: NativeReviewInvocation;
  readonly bridgeScriptPath?: string;
  readonly nodeExecPath?: string;
}
