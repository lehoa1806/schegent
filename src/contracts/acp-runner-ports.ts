/**
 * R-24 — Narrow service-layer port interfaces consumed by `src/runner/acp-backed-runner.ts`
 * and `src/runner/acp-runner-stream-helpers.ts`, eliminating all `runner -> services` value
 * imports while keeping implementations under `src/services/`.
 *
 * Zero `vscode` imports. Zero reverse edges into upper layers.
 */

import type {
  AcpFailureReason,
  AcpObservation,
  AcpOpenOptions,
  AcpOpenResult,
  AcpPermissionPolicy,
  AcpPromptBlock,
  AcpPromptOutcome,
  AcpTransport,
  NegotiatedCapabilities
} from './acp-runtime';
import type { ResolveAcpProfileLaunchInput } from './acp-profiles';
import type { BackendRunnerKind } from './backend-kinds';
import type { TeardownQualification } from './containment-qualification';
import type { DeclaredCapabilitySet } from './phase-capabilities';
import type { DeliveryRepresentation } from './phase-context/context-delivery';

/** One resolved agent launch: no shell, the env already built by the host. */
export interface StdioLaunch {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
}

/** Extended stdio transport carrying process-tree liveness inspection for F09-FR-17 / F09-AC-08. */
export interface AcpStdioTransport extends AcpTransport {
  readonly pid: number | undefined;
  isProcessTreeGone(): boolean;
  /** Returns observed child `(code, signal)` once exited, or `null` while still alive. */
  getExitInfo?(): { readonly code: number | null; readonly signal: NodeJS.Signals | null } | null;
}

export interface AcpPersistedSessionBinding {
  readonly schemaVersion: 1;
  readonly persistedSessionId: string;
  readonly backend: BackendRunnerKind;
  readonly workspaceRoot: string;
  readonly providerSessionId: string;
  readonly updatedAtMs: number;
}

export interface AcpSessionBindingStore {
  getBinding(persistedSessionId: string): AcpPersistedSessionBinding | null;
  putBinding(binding: Omit<AcpPersistedSessionBinding, 'schemaVersion'>): void;
}

export interface AcpAttemptAuthorityScopePort {
  readonly attemptId: string;
  readonly profileId?: string;
  readonly acpSessionId: string;
  readonly connectionGeneration: number;
  readonly ownershipGeneration: number;
  readonly executionRoot: string;
  readonly primaryWorkspaceRoot?: string;
  readonly protectedDatabasePaths?: readonly string[] | (() => readonly string[]) | undefined;
  readonly authorizedUpstreamInputPaths?: readonly string[];
  readonly authorizedOutputPaths?: readonly string[];
  readonly capabilities?: DeclaredCapabilitySet;
}

export interface AcpCallbackAuthorizationRequestPort {
  readonly requestKind: 'permission' | 'filesystem' | 'terminal';
  readonly acpSessionId: string;
  readonly connectionGeneration: number;
  readonly attemptId?: string | null | undefined;
  readonly effectRequestKey?: string;
  readonly mutating: boolean;
  readonly targetPath?: string;
}

export interface AcpAuthorityGatePort {
  registerScope(scope: AcpAttemptAuthorityScopePort): void;
  revokeSession(acpSessionId: string, connectionGeneration?: number): void;
  authorizeAsync(
    request: AcpCallbackAuthorizationRequestPort
  ): Promise<{ readonly allowed: boolean }>;
  createPermissionPolicy(connectionGeneration: number): AcpPermissionPolicy;
}

export type AcpLifecycleObservationBody =
  | { readonly kind: 'permission-requested'; readonly permissionRequestId: string }
  | { readonly kind: 'permission-resolved'; readonly permissionRequestId: string; readonly granted: boolean }
  | { readonly kind: 'turn-canceled'; readonly reason?: AcpFailureReason | 'cancelled' }
  | { readonly kind: 'turn-uncertain'; readonly reason: AcpFailureReason }
  | { readonly kind: 'transport-disconnected'; readonly reason: AcpFailureReason };

export interface AcpRunnerObservationBridge {
  forward(observation: AcpObservation): void;
  emitLifecycle(
    body: AcpLifecycleObservationBody,
    override?: { readonly sessionId?: string | null; readonly turnId?: string }
  ): void;
  recordPromptOutcome(sessionId: string, outcome: AcpPromptOutcome): void;
  wrapPermissionPolicy(
    basePolicy: AcpPermissionPolicy | undefined,
    logger?: { info(message: string, meta?: Record<string, unknown>): void }
  ): AcpPermissionPolicy;
}

export interface VerifyNegotiatedHandoffCapabilitiesInput {
  readonly negotiated: NegotiatedCapabilities | null;
  readonly representation: DeliveryRepresentation | null;
  readonly activeProfile?: { readonly profileId: string; readonly profileRevision: number } | undefined;
  readonly expectedContentDigest?: string | undefined;
  readonly expectedHandoffId?: string | undefined;
  readonly expectedRepresentationDigest?: string | undefined;
  readonly acpPromptBlocks?: readonly AcpPromptBlock[] | undefined;
  readonly wantsLoadSession: boolean;
  readonly isContinue: boolean;
}

export type VerifyNegotiatedHandoffCapabilitiesResult =
  | { readonly ok: true; readonly forceFreshSession: boolean; readonly warning?: string }
  | { readonly ok: false; readonly warning: string };

/**
 * Narrow runtime ports injected from activation/services into `AcpBackedRunner`,
 * keeping `src/runner/` decoupled from `src/services/`.
 */
export interface AcpRuntimePorts {
  openAcpConnection(options: AcpOpenOptions): Promise<AcpOpenResult>;
  spawnStdioTransport(input: StdioLaunch): AcpStdioTransport;
  verifyAcpTransportTeardown(
    transport: AcpStdioTransport,
    platform?: NodeJS.Platform
  ): Promise<TeardownQualification>;
  resolveAcpProfileLaunch(input: ResolveAcpProfileLaunchInput): StdioLaunch;
  createRunnerObservationBridge(params: {
    readonly profileId: string;
    readonly generation: number;
    readonly rootId: string;
    readonly attemptId: string;
    readonly getSessionId: () => string | null;
    readonly deliver: (observation: AcpObservation) => void;
  }): AcpRunnerObservationBridge;
  verifyNegotiatedHandoffCapabilities(
    params: VerifyNegotiatedHandoffCapabilitiesInput
  ): VerifyNegotiatedHandoffCapabilitiesResult;
}
