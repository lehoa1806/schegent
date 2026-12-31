/**
 * R2-24 — Cohesive ACP attempt preflight, profile validation, mutable-state initialization,
 * and teardown helpers extracted from `src/runner/acp-backed-runner.ts`.
 *
 * Zero `vscode`, `child_process`, or `src/services/` value imports.
 */
import * as path from 'node:path';
import {
  ACP_PROFILE_IDS,
  getBuiltinAcpProfile,
  type AcpHostLocality,
  type AcpProfilePlatform
} from '../contracts/acp-profiles';
import type { AcpStdioTransport } from '../contracts/acp-runner-ports';
import type { AcpBillableTokens, AcpConnection, AgentProfile } from '../contracts/acp-runtime';
import type { AcpTerminalReconciliation } from '../contracts/acp-terminal-reconciliation';
import type { BackendRunnerKind } from '../contracts/backend-kinds';
import type { TreeTeardownOutcome } from '../contracts/backend-runner';
import type { OsSandboxPreparedAttempt } from '../contracts/os-sandbox';
import { isAgentIdentifier } from '../lib/acp-agent-identifier';
import type { SanitizedLogger } from '../lib/logger';
import { SCANNER_SHA256_HEX_RE } from './acp-runner-stream-helpers';
import type { InvocationRequest } from './invocation-result';
import type { SessionCostLedger } from './session-cost-ledger';

export class AcpProfileMismatchError extends Error {
  public readonly code = 'acp-profile-mismatch' as const;

  public constructor(
    public readonly backendKind: BackendRunnerKind,
    public readonly configuredProfileId: string,
    public readonly expectedProfileId: string
  ) {
    super(
      `ACP profile '${configuredProfileId}' does not match backend '${backendKind}' (expected '${expectedProfileId}').`
    );
    this.name = 'AcpProfileMismatchError';
  }
}

export function sanitizeHostToken(raw: string | undefined, fallback: string): string {
  if (!raw || raw.trim().length === 0) return fallback;
  const cleaned = raw.trim().replace(/[^A-Za-z0-9._-]/g, '-').replace(/^[^A-Za-z0-9]+/, '');
  if (cleaned.length === 0) return fallback;
  return cleaned.slice(0, 128);
}

export function isValidAcpSessionToken(raw: string | undefined): raw is string {
  return isAgentIdentifier(raw);
}

export function resolveProtectedDatabasePaths(
  source: readonly string[] | (() => readonly string[]) | undefined
): readonly string[] {
  if (source === undefined) return [];
  return typeof source === 'function' ? source() : source;
}

/** Mutable per-invocation state kept on one typed record to avoid closure-narrowing casts. */
export interface AcpAttemptState {
  generation: number;
  transport: AcpStdioTransport | null;
  connection: AcpConnection | null;
  activeSessionId: string | null;
  latestBillableTokens: AcpBillableTokens | null;
  latestClaudeCostUsd: number | undefined;
  sessionLoaded: boolean;
  sawTerminalResult: boolean;
  acpTurnSettled: boolean;
  backgroundWorkOpenAtResult: boolean;
  killed: boolean;
  timedOut: boolean;
  deadlineExceeded: boolean;
  settled: boolean;
  promptDispatched: boolean;
  promptEverDispatched: boolean;
  emittedUsageLine: boolean;
  exitCode: number | null;
  persistedCliSessionId: string | undefined;
  prePromptRefusalCode: string | null;
  teardownOutcome: TreeTeardownOutcome | null;
  preparedSandbox: OsSandboxPreparedAttempt | null;
  terminalReconciliation: AcpTerminalReconciliation | undefined;
  idleTimer: ReturnType<typeof setTimeout> | null;
  deadlineTimer: ReturnType<typeof setTimeout> | null;
}

export function createInitialAttemptState(): AcpAttemptState {
  return {
    generation: 0,
    transport: null,
    connection: null,
    activeSessionId: null,
    latestBillableTokens: null,
    latestClaudeCostUsd: undefined,
    sessionLoaded: false,
    sawTerminalResult: false,
    acpTurnSettled: false,
    backgroundWorkOpenAtResult: false,
    killed: false,
    timedOut: false,
    deadlineExceeded: false,
    settled: false,
    promptDispatched: false,
    promptEverDispatched: false,
    emittedUsageLine: false,
    exitCode: 1,
    persistedCliSessionId: undefined,
    prePromptRefusalCode: null,
    teardownOutcome: null,
    preparedSandbox: null,
    terminalReconciliation: undefined,
    idleTimer: null,
    deadlineTimer: null
  };
}

export function resolveValidatedAcpProfile(input: {
  readonly kind: BackendRunnerKind;
  readonly readConfiguredProfile?: (() => string) | undefined;
  readonly platform?: AcpProfilePlatform | undefined;
  readonly hostLocality?: AcpHostLocality | undefined;
  readonly model?: string | undefined;
}): { readonly effectivePlatform: AcpProfilePlatform; readonly profile: AgentProfile } {
  const expectedProfileId = ACP_PROFILE_IDS[input.kind];
  const configuredRaw =
    (input.readConfiguredProfile ? input.readConfiguredProfile().trim() : '') || 'auto';
  if (configuredRaw !== 'auto' && configuredRaw !== expectedProfileId) {
    throw new AcpProfileMismatchError(input.kind, configuredRaw, expectedProfileId);
  }
  const basePlatform = input.platform ?? { os: process.platform, arch: process.arch };
  const effectivePlatform: AcpProfilePlatform =
    basePlatform.locality !== undefined
      ? basePlatform
      : input.hostLocality !== undefined
        ? { ...basePlatform, locality: input.hostLocality }
        : basePlatform;
  const profile = getBuiltinAcpProfile(input.kind, {
    ...(input.model !== undefined ? { model: input.model } : {}),
    platform: effectivePlatform
  });
  return { effectivePlatform, profile };
}

export function isCodexSecurityScannerUnresolved(
  kind: BackendRunnerKind,
  request: InvocationRequest
): boolean {
  return (
    kind === 'codex' &&
    request.review?.kind === 'security' &&
    (typeof request.review.resolvedScannerPath !== 'string' ||
      request.review.resolvedScannerPath.trim().length === 0 ||
      !path.isAbsolute(request.review.resolvedScannerPath) ||
      typeof request.review.resolvedScannerSha256 !== 'string' ||
      !SCANNER_SHA256_HEX_RE.test(request.review.resolvedScannerSha256))
  );
}

/** H36 (step 1): native `agy acp` does not yet forward `--model` or `--effort` flags. */
export function recordUnsupportedAgyFlags(
  kind: BackendRunnerKind,
  request: InvocationRequest,
  warnings: string[],
  logger: SanitizedLogger | undefined
): void {
  if (kind !== 'agy') return;
  for (const [field, code, event] of [
    ['model', 'acp-agy-model-not-applied', 'acp.agy.model-not-applied'],
    ['effort', 'acp-agy-effort-not-applied', 'acp.agy.effort-not-applied']
  ] as const) {
    const val = request[field];
    if (typeof val === 'string' && val.trim().length > 0) {
      warnings.push(code);
      logger?.warn(event, { runner: 'agy', phase: request.phase, iteration: request.iteration });
    }
  }
}

export function settleClaudeAcpSessionCosts(input: {
  readonly abortedBeforeStart: boolean;
  readonly kind: BackendRunnerKind;
  readonly sessionCosts: SessionCostLedger;
  readonly effectiveSessionId: string | undefined;
  readonly request: InvocationRequest;
  readonly state: AcpAttemptState;
}): {
  readonly sessionCostBaselineUsd: number | undefined;
  readonly cliSessionCostUsd: number | undefined;
} {
  if (input.abortedBeforeStart || input.kind !== 'claude') {
    return { sessionCostBaselineUsd: undefined, cliSessionCostUsd: undefined };
  }
  return input.sessionCosts.settleInvocation({
    sessionId: input.effectiveSessionId,
    resumeSessionId: input.request.resumeSessionId,
    resumeSessionCostUsd: input.request.resumeSessionCostUsd,
    isFreshSession: !input.state.sessionLoaded,
    observedTotalCostUsd: input.state.emittedUsageLine
      ? input.state.latestClaudeCostUsd
      : undefined,
    isHelperInvocation: input.request.helperInvocation === true
  });
}
