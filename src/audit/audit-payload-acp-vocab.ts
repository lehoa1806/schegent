/**
 * FR-R8-02 (02-02, 02-03, 02-04) — closed audit-payload vocabularies for ACP reconciliation,
 * stream bounds, and native-review executable/posture metadata. Kept in a dedicated leaf so
 * `audit-payload.ts` stays comfortably inside its LOC budget. Zero `vscode` imports.
 */
import type {
  ContainmentPosture,
  ExecutableTargetId
} from '../contracts/containment-qualification';
import { AuditPayloadValidationError } from './audit-payload-error';

export const ACP_RECORDABLE_PHASE_END_WARNINGS: readonly string[] = Object.freeze([
  'acp-agy-effort-not-applied',
  'acp-agy-model-not-applied',
  'acp-contradictory-exit',
  'acp-contradictory-terminal-record',
  'acp-handoff-capabilities-changed:embedded-context-unsupported',
  'acp-handoff-capabilities-changed:session-load-unsupported',
  'acp-handoff-dispatch-refused:invalid-policy:session-reuse-not-permitted',
  'acp-handoff-dispatch-refused:stale-revision:capabilities-changed',
  'acp-handoff-dispatch-refused:stale-revision:content-changed',
  'acp-handoff-dispatch-refused:stale-revision:profile-changed',
  'acp-handoff-dispatch-refused:stale-revision:representation-digest',
  'acp-handoff-dispatch-refused:storage-unavailable:representation-missing',
  'acp-missing-terminal-record',
  'acp-open-refused:cancel-bound-elapsed',
  'acp-open-refused:capability-missing',
  'acp-open-refused:capability-missing:audio',
  'acp-open-refused:capability-missing:embedded-context',
  'acp-open-refused:capability-missing:image',
  'acp-open-refused:capability-missing:load-session',
  'acp-open-refused:connection-not-ready',
  'acp-open-refused:executable-unresolved',
  'acp-open-refused:frame-oversized',
  'acp-open-refused:fresh-session-required',
  'acp-open-refused:handshake-deadline',
  'acp-open-refused:invalid-input',
  'acp-open-refused:malformed-frame',
  'acp-open-refused:os-sandbox-unavailable',
  'acp-open-refused:pending-bytes-exceeded',
  'acp-open-refused:profile-unqualified',
  'acp-open-refused:prompt-in-flight',
  'acp-open-refused:prompt-oversized',
  'acp-open-refused:protocol-version-unsupported',
  'acp-open-refused:protocol-violation',
  'acp-open-refused:request-limit-exceeded',
  'acp-open-refused:resource-inaccessible',
  'acp-open-refused:scanner-unresolved',
  'acp-open-refused:session-unknown',
  'acp-open-refused:transport-closed',
  'acp-ownership-unverified',
  'acp-session-failed:cancel-bound-elapsed',
  'acp-session-failed:capability-missing',
  'acp-session-failed:connection-not-ready',
  'acp-session-failed:frame-oversized',
  'acp-session-failed:fresh-session-required',
  'acp-session-failed:handshake-deadline',
  'acp-session-failed:invalid-input',
  'acp-session-failed:malformed-frame',
  'acp-session-failed:pending-bytes-exceeded',
  'acp-session-failed:profile-unqualified',
  'acp-session-failed:prompt-in-flight',
  'acp-session-failed:prompt-oversized',
  'acp-session-failed:protocol-version-unsupported',
  'acp-session-failed:protocol-violation',
  'acp-session-failed:rejected',
  'acp-session-failed:request-limit-exceeded',
  'acp-session-failed:resource-inaccessible',
  'acp-session-failed:session-unknown',
  'acp-session-failed:transport-closed',
  'acp-session-rebind-fresh-root',
  'acp-session-resume-unrecoverable:backend-mismatch',
  'acp-session-resume-unrecoverable:binding-missing',
  'acp-session-resume-unrecoverable:ephemeral-session-id',
  'acp-session-resume-unrecoverable:invalid-provider-session',
  'acp-session-resume-unrecoverable:missing-session-id',
  'acp-session-resume-unrecoverable:workspace-root-mismatch',
  'acp-stream-overflow',
  'acp-terminal-reconciliation-failed',
  'acp-transport-residual-group',
  'acp-turn-refusal',
  'acp-turn-uncertain',
  'acp-upstream-artifact-inaccessible',
  'acp-verbose-tee-overflow'
]);

export const AUDIT_EXECUTABLE_TARGETS: ReadonlySet<string> = new Set([
  'claude',
  'codex',
  'agy',
  'codex-security'
]);

export const AUDIT_CONTAINMENT_POSTURES: ReadonlySet<string> = new Set([
  'contained',
  'accepted-uncontained',
  'accepted-unqualified'
]);

export const AUDIT_PERMISSION_MODES: ReadonlySet<string> = new Set([
  'unrestricted',
  'workspace-write',
  'read-only'
]);

export function projectExecutableTargetAndPosture(
  payload: Record<string, unknown>,
  runner: string,
  permissionMode: string
): {
  readonly executableTarget?: ExecutableTargetId;
  readonly containmentPosture?: ContainmentPosture;
} {
  let executableTarget: ExecutableTargetId | undefined;
  if (payload.executableTarget !== undefined) {
    if (
      typeof payload.executableTarget !== 'string' ||
      !AUDIT_EXECUTABLE_TARGETS.has(payload.executableTarget)
    ) {
      throw new AuditPayloadValidationError('invalid-executable-target');
    }
    executableTarget = payload.executableTarget as ExecutableTargetId;
  }
  let containmentPosture: ContainmentPosture | undefined;
  if (payload.containmentPosture !== undefined) {
    if (
      typeof payload.containmentPosture !== 'string' ||
      !AUDIT_CONTAINMENT_POSTURES.has(payload.containmentPosture)
    ) {
      throw new AuditPayloadValidationError('invalid-containment-posture');
    }
    containmentPosture = payload.containmentPosture as ContainmentPosture;
  }
  // FR-R8-02 (02-02) cross-field invariant: standalone `codex-security` has no OS containment and
  // runs unrestricted under `codex`; never record spoofed `'contained'` or restricted permissions.
  if (executableTarget === 'codex-security') {
    if (runner !== 'codex') {
      throw new AuditPayloadValidationError('invalid-executable-target');
    }
    if (containmentPosture === 'contained') {
      throw new AuditPayloadValidationError('invalid-containment-posture');
    }
    if (permissionMode !== 'unrestricted') {
      throw new AuditPayloadValidationError('invalid-permission-mode');
    }
  }
  return {
    ...(executableTarget !== undefined ? { executableTarget } : {}),
    ...(containmentPosture !== undefined ? { containmentPosture } : {})
  };
}

export interface ProjectedWarnings {
  readonly recorded: ReadonlyArray<string>;
  readonly omitted: number;
}

export function projectRecordableWarnings(
  value: unknown,
  allowlist: ReadonlySet<string>
): ProjectedWarnings {
  if (!Array.isArray(value)) return { recorded: [], omitted: 0 };
  const recorded: string[] = [];
  let omitted = 0;
  for (const entry of value) {
    if (typeof entry === 'string' && allowlist.has(entry)) {
      if (!recorded.includes(entry)) recorded.push(entry);
      continue;
    }
    omitted += 1;
  }
  return { recorded: Object.freeze(recorded), omitted };
}
