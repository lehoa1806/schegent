/**
 * FR-R6-F13 (F13-C; FR-001, FR-005..FR-012, FR-017..FR-022) & FR-R6-F09 (FR-017) — host ACP
 * `BackendRunner` implementation for post-cutover execution.
 *
 * - All attempts execute exclusively over ACP via injected `AcpRuntimePorts` (`openAcpConnection`,
 *   `resolveAcpProfileLaunch`, `spawnStdioTransport`, `verifyAcpTransportTeardown`,
 *   `createRunnerObservationBridge`, `verifyNegotiatedHandoffCapabilities`); ACP refusal,
 *   disconnect, or error NEVER falls back to direct CLI (D4/S15).
 * - Enforces `AcpAuthorityGatePort` (`F09-FR-17`) on every permission/resource callback and
 *   verifies OS process-group teardown on completion and cancellation.
 * - History replay (`origin === 'history'`) is forwarded as historical observation only and never
 *   treated as live turn output or new billable usage (`F13-FR-07`).
 *
 * Zero `vscode`, `child_process`, `src/services/` value, or audit-writer imports.
 */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

import {
  ACP_PROFILE_IDS,
  getBuiltinAcpProfile,
  type AcpHostLocality,
  type AcpProfilePlatform
} from '../contracts/acp-profiles';
import type {
  AcpAuthorityGatePort,
  AcpRuntimePorts,
  AcpSessionBindingStore,
  AcpStdioTransport
} from '../contracts/acp-runner-ports';
import {
  type AcpBillableTokens,
  type AcpConnection,
  type AcpConnectionProjection,
  type AcpObservation,
  type AcpPromptBlock,
  type AgentProfile
} from '../contracts/acp-runtime';
import type { AcpTerminalReconciliation } from '../contracts/acp-terminal-reconciliation';
import { getBackendDescriptor } from '../contracts/backend-descriptors';
import type { BackendRunnerKind } from '../contracts/backend-kinds';
import type {
  BackendRunner,
  MonitorSidecarEvent,
  MonitorSidecarHook,
  TreeTeardownOutcome
} from '../contracts/backend-runner';
import type { OsSandboxPreparedAttempt, OsSandboxRuntimePort } from '../contracts/os-sandbox';
import type { DeliveryRepresentation } from '../contracts/phase-context/context-delivery';
import { VerboseDiagnosticWriter } from '../audit/verbose-diagnostic-writer';
import { isAgentIdentifier } from '../lib/acp-agent-identifier';
import {
  createInMemoryAcpSessionBindingStore,
  isEphemeralBridgeSessionId,
  isValidProviderSessionId,
  normalizeAcpWorkspaceRoot
} from '../lib/acp-session-binding';
import { buildHostGitEnv } from '../lib/host-git-config';
import { IncrementalFatalScanner } from '../lib/incremental-fatal-scanner';
import { SanitizedLogger } from '../lib/logger';
import { normalizeHandoffIdentifier } from '../lib/phase-handoff-id';
import { assertExecutableUnchanged, resolveExecutableCommand } from '../lib/spawn-command';
import type { EvidenceHealthReporter } from '../services/evidence-health/evidence-health-monitor';
import { AcpOpenWorkTracker } from './acp-open-work-tracker';
import {
  ACP_MIN_SINK_STALL_WATCHDOG_MS,
  ACP_VERBOSE_TEE_CANCEL_DRAIN_MS,
  AcpStreamBackpressureController,
  SCANNER_SHA256_HEX_RE,
  encodeUsageResultLine,
  finalizeAcpRawOutput,
  formatAcpOpenRefusedWarning,
  mergeLiveUsageObservation,
  persistBridgeSessionBinding,
  reconcileAcpPromptOutcome,
  resolveBridgeSessionResume,
  verifyAcpResourceLink
} from './acp-runner-stream-helpers';
import {
  applySandboxEnv,
  applySandboxToLaunch,
  disposeAcpSandboxAttempt,
  prepareAcpSandboxAttempt,
  resolveAcpPromptBlocks,
  sandboxClaudePinningOptions
} from './acp-sandbox-helper';
import {
  AcpStreamEncoder,
  encodeAcpDiagnosticLines,
  encodeAcpRateLimitEventLine
} from './acp-stream-encoder';
import { nextInvocationId } from './invocation-identity';
import {
  armedMaxDurationMs,
  clampTimeoutMs,
  type InvocationOutputSink,
  type InvocationRequest,
  type RawInvocationOutput
} from './invocation-result';
import { SessionCostLedger } from './session-cost-ledger';
import { buildSpawnEnv, notifyRunPrePromptRefused } from './spawn-env';
import { SpawnRefusedAfterCloseError } from './spawn-refused-after-close';
import { ZippedStreamBuffer } from './zipped-stream-buffer';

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

export interface AcpRunnerObservationEvent {
  readonly backendKind: BackendRunnerKind;
  readonly runId: string | null;
  readonly invocationId: string;
  readonly attemptId: string;
  readonly observation: AcpObservation;
  readonly projection: AcpConnectionProjection;
}

export interface AcpBackedRunnerOptions {
  readonly kind: BackendRunnerKind;
  readonly inner: BackendRunner;
  readonly runtimePorts?: AcpRuntimePorts;
  readonly monitorHook?: MonitorSidecarHook | null;
  readonly logger?: SanitizedLogger;
  readonly evidenceHealth?: EvidenceHealthReporter;
  readonly readConfiguredProfile?: () => string;
  readonly bridgeScriptPath?: string;
  readonly authorityGate?: AcpAuthorityGatePort;
  readonly primaryWorkspaceRoot?: string;
  readonly protectedDatabasePaths?: readonly string[] | (() => readonly string[]);
  readonly currentOwnershipGeneration?: () => number;
  /**
   * Review gap GC-08 follow-up — awaited before a session registers its scope, so the gate holds an
   * authoritative primacy verdict before the session's first callback. `false` ends the attempt
   * with `acp-ownership-unverified` before its prompt is sent.
   */
  readonly primeAuthority?: () => Promise<boolean>;
  readonly onAcpObservation?: (event: AcpRunnerObservationEvent) => void;
  /** FR-R7-14 (14-04): durable backend + workspace-root session binding store for bridged profiles. */
  readonly sessionBindingStore?: AcpSessionBindingStore;
  /** FR-R7-14 (14-06): persistent monotonic connection-generation allocator across host restarts. */
  readonly allocateConnectionGeneration?: () => number;
  /** FR-R7-14 (14-11): host locality classification (`'local'` vs `'remote'`) evaluated before spawn. */
  readonly hostLocality?: AcpHostLocality;
  /**
   * The platform the profile's qualification is judged against; omitted, this host's. Tests pin it
   * so a qualified turn, or an unqualified refusal, is exercised whatever the host is.
   */
  readonly platform?: AcpProfilePlatform;
  /** FR-035: optional persisted phase-handoff DeliveryRepresentation lookup verified against negotiated capabilities. */
  readonly resolveHandoffRepresentation?: (attemptId: string) => DeliveryRepresentation | null;
  /** FR-035: optional current handoff contentDigest lookup verified against the persisted representation. */
  readonly resolveHandoffContentDigest?: (handoffId: string) => string | null;
  /** FR-R9-01: optional host OS sandbox wrapper (`sandbox-exec` + scratch HOME + egress proxy). */
  readonly osSandbox?: OsSandboxRuntimePort;
  readonly launchTransport?: (
    profile: AgentProfile,
    request: InvocationRequest,
    generation: number
  ) => AcpStdioTransport;
}

let nextAcpGeneration = 0;

function sanitizeHostToken(raw: string | undefined, fallback: string): string {
  if (!raw || raw.trim().length === 0) return fallback;
  const cleaned = raw.trim().replace(/[^A-Za-z0-9._-]/g, '-').replace(/^[^A-Za-z0-9]+/, '');
  if (cleaned.length === 0) return fallback;
  return cleaned.slice(0, 128);
}

function isValidAcpSessionToken(raw: string | undefined): raw is string {
  return isAgentIdentifier(raw);
}

function resolveProtectedDatabasePaths(
  source: AcpBackedRunnerOptions['protectedDatabasePaths']
): readonly string[] {
  if (source === undefined) return [];
  return typeof source === 'function' ? source() : source;
}

interface ActiveAcpExecution {
  readonly invocationId: string;
  readonly getConnection: () => AcpConnection | null;
  readonly getSessionId: () => string | null;
  readonly cancel: () => void;
  readonly teardownPromise: () => Promise<TreeTeardownOutcome | null>;
}

/** Mutable per-invocation state kept on one typed record to avoid closure-narrowing casts. */
interface AcpAttemptState {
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

function createInitialAttemptState(): AcpAttemptState {
  return {
    generation: 0, transport: null, connection: null, activeSessionId: null,
    latestBillableTokens: null, latestClaudeCostUsd: undefined, sessionLoaded: false,
    sawTerminalResult: false, acpTurnSettled: false, backgroundWorkOpenAtResult: false,
    killed: false, timedOut: false, deadlineExceeded: false, settled: false,
    promptDispatched: false, promptEverDispatched: false, emittedUsageLine: false,
    exitCode: 1, persistedCliSessionId: undefined, prePromptRefusalCode: null,
    teardownOutcome: null, preparedSandbox: null, terminalReconciliation: undefined,
    idleTimer: null, deadlineTimer: null
  };
}

export class AcpBackedRunner implements BackendRunner {
  private readonly inner: BackendRunner;
  private readonly activeExecutions = new Map<string, ActiveAcpExecution>();
  private readonly sessionRoots = new Map<string, string>();
  private readonly fallbackSessionBindingStore = createInMemoryAcpSessionBindingStore();
  private readonly sessionCosts = new SessionCostLedger();
  private closed = false;

  public constructor(private readonly options: AcpBackedRunnerOptions) {
    this.inner = options.inner;
  }

  private get sessionBindingStore(): AcpSessionBindingStore {
    return this.options.sessionBindingStore ?? this.fallbackSessionBindingStore;
  }

  public get hasActiveProcess(): boolean {
    return this.activeExecutions.size > 0 || this.inner.hasActiveProcess;
  }

  public get availabilityAdapter(): BackendRunner['availabilityAdapter'] {
    return this.inner.availabilityAdapter;
  }

  public async invoke(
    request: InvocationRequest,
    outputSink?: InvocationOutputSink
  ): Promise<RawInvocationOutput> {
    const label = getBackendDescriptor(this.options.kind).runnerLabel;
    if (this.closed) {
      throw new SpawnRefusedAfterCloseError(label);
    }

    const expectedProfileId = ACP_PROFILE_IDS[this.options.kind];
    const configuredRaw = (this.options.readConfiguredProfile ? this.options.readConfiguredProfile().trim() : '') || 'auto';
    if (configuredRaw !== 'auto' && configuredRaw !== expectedProfileId) {
      throw new AcpProfileMismatchError(this.options.kind, configuredRaw, expectedProfileId);
    }

    const basePlatform = this.options.platform ?? { os: process.platform, arch: process.arch };
    const effectivePlatform: AcpProfilePlatform =
      basePlatform.locality !== undefined
        ? basePlatform
        : this.options.hostLocality !== undefined
          ? { ...basePlatform, locality: this.options.hostLocality }
          : basePlatform;
    const profile = getBuiltinAcpProfile(this.options.kind, {
      ...(request.model !== undefined ? { model: request.model } : {}),
      platform: effectivePlatform
    });
    const invocationId = nextInvocationId(label);
    const runId = request.runId ?? null;
    const attemptId = sanitizeHostToken(request.attemptId, sanitizeHostToken(invocationId, 'attempt-1'));
    const rootId = sanitizeHostToken(runId ?? undefined, 'adhoc-root');
    const maxDurationMs = armedMaxDurationMs(request);

    const stdoutBuffer = new ZippedStreamBuffer();
    const stderrBuffer = new ZippedStreamBuffer();
    const startedAtMs = Date.now();
    const warnings: string[] = [];
    const streamEncoder = new AcpStreamEncoder();
    const openWorkTracker = new AcpOpenWorkTracker();
    const tee = request.verboseDiagnostics
      ? {
          target: request.verboseDiagnostics,
          writer: new VerboseDiagnosticWriter(
            this.options.logger ?? new SanitizedLogger(),
            this.options.evidenceHealth
          )
        }
      : null;

    const state = createInitialAttemptState();

    const stderrDecoder = new TextDecoder('utf-8', { fatal: false });
    const stdoutFatalScanner = new IncrementalFatalScanner('stdout', request.effectiveFatalSignatures);
    const stderrFatalScanner = new IncrementalFatalScanner('stderr', request.effectiveFatalSignatures);

    const suspendIdleTimer = (): void => {
      if (state.idleTimer !== null) {
        clearTimeout(state.idleTimer);
        state.idleTimer = null;
      }
    };

    const clearDeadlineTimer = (): void => {
      if (state.deadlineTimer !== null) {
        clearTimeout(state.deadlineTimer);
        state.deadlineTimer = null;
      }
    };

    const cancelExecution = (): void => {
      backpressure.releaseAll();
      if (state.promptDispatched && state.connection !== null && state.activeSessionId !== null) {
        state.connection.cancel(state.activeSessionId);
      } else if (state.transport !== null) {
        void state.transport.close();
      }
    };

    const resetIdleTimer = (): void => {
      suspendIdleTimer();
      if (state.settled || state.killed || state.deadlineExceeded || state.timedOut || backpressure.isBackpressured) {
        return;
      }
      if (request.timeoutMs > 0) {
        state.idleTimer = setTimeout(() => {
          if (!state.settled && !state.deadlineExceeded && !state.killed) {
            state.timedOut = true;
            cancelExecution();
          }
        }, clampTimeoutMs(request.timeoutMs));
        state.idleTimer.unref();
      }
    };

    const backpressure = new AcpStreamBackpressureController(
      outputSink,
      tee,
      () => state.transport,
      (warning) => warnings.push(warning),
      suspendIdleTimer,
      resetIdleTimer,
      () => state.settled || state.killed || state.deadlineExceeded || state.timedOut,
      maxDurationMs === null
        ? {
            timeoutMs: Math.max(request.timeoutMs, ACP_MIN_SINK_STALL_WATCHDOG_MS),
            onStall: () => {
              if (!state.settled && !state.deadlineExceeded && !state.killed) {
                state.timedOut = true;
                cancelExecution();
              }
            }
          }
        : undefined
    );

    const recordDiagnosticStatus = (summary: string): void => {
      if (tee === null) return;
      for (const line of encodeAcpDiagnosticLines('acp-status', summary)) {
        backpressure.enqueueVerboseTee(line, Buffer.byteLength(line, 'utf8'), 'stream');
      }
    };

    const emitChunk = (stream: 'stdout' | 'stderr', chunk: string): void => {
      if (chunk.length === 0) return;
      const chunkBytes = Buffer.byteLength(chunk, 'utf8');
      if (stream === 'stdout') {
        stdoutBuffer.append(chunk);
        stdoutFatalScanner.append(chunk);
        backpressure.enqueueVerboseTee(chunk, chunkBytes, 'stream');
        this.emitMonitorHook({ kind: 'stdout-chunk', runId, invocationId, chunk });
      } else {
        stderrBuffer.append(chunk);
        stderrFatalScanner.append(chunk);
        backpressure.enqueueVerboseTee(chunk, chunkBytes, 'verbose');
        for (const line of encodeAcpDiagnosticLines('acp-stderr', chunk)) {
          backpressure.enqueueVerboseTee(line, Buffer.byteLength(line, 'utf8'), 'stream');
        }
        this.emitMonitorHook({ kind: 'stderr-chunk', runId, invocationId, chunk });
      }
      backpressure.writeToSink(stream, chunk, chunkBytes);
    };

    const onAbort = (): void => {
      state.killed = true;
      cancelExecution();
    };

    const gate = this.options.authorityGate;
    const ports = this.options.runtimePorts;
    const verifyResourceLink = (uri: string): boolean | Promise<boolean> =>
      verifyAcpResourceLink({
        uri,
        cwd: request.cwd,
        gate,
        activeSessionId: state.activeSessionId,
        generation: state.generation,
        attemptId,
        liveProtectedPaths: resolveProtectedDatabasePaths(this.options.protectedDatabasePaths)
      });

    const settleTeardown = async (): Promise<TreeTeardownOutcome | null> => {
      if (state.teardownOutcome !== null) return state.teardownOutcome;
      if (state.connection !== null) await state.connection.close();
      if (state.transport !== null && ports !== undefined) {
        const qual = await ports.verifyAcpTransportTeardown(state.transport);
        const result =
          qual.outcome === 'residual'
            ? 'tree-unconfirmed'
            : process.platform === 'win32'
              ? 'platform-unanswerable'
              : 'group-gone';
        state.teardownOutcome = {
          attribution: { runId, phase: request.phase, iteration: request.iteration },
          runner: label,
          pid: state.transport.pid ?? null,
          result
        };
        if (qual.outcome === 'residual') warnings.push('acp-transport-residual-group');
      }
      return state.teardownOutcome;
    };

    this.activeExecutions.set(invocationId, {
      invocationId,
      getConnection: () => state.connection,
      getSessionId: () => state.activeSessionId,
      cancel: () => {
        state.killed = true;
        cancelExecution();
      },
      teardownPromise: settleTeardown
    });

    const isBridgeProfile = profile.kind === 'bridge';
    const normalizedWorkspaceRoot = normalizeAcpWorkspaceRoot(request.cwd);
    const refusePrePrompt = (code: string, logDiagnostic: boolean): void => {
      state.prePromptRefusalCode = code;
      warnings.push(code);
      if (logDiagnostic) recordDiagnosticStatus(code);
      state.exitCode = 1;
    };
    const markCancelled = (): void => {
      state.killed = true;
      state.exitCode = 130;
      state.terminalReconciliation = { status: 'cancelled', stopReason: 'cancelled' };
    };
    const markExpired = (): void => {
      state.exitCode = 130;
      state.terminalReconciliation = {
        status: 'missing-terminal-record',
        warningCode: 'acp-missing-terminal-record'
      };
    };
    const isCancelled = (): boolean =>
      state.killed || request.cancellationSignal?.aborted === true;
    const isExpired = (): boolean => state.timedOut || state.deadlineExceeded;
    const verifyTurnOwnership = async (
      turnOwnershipGeneration: number | undefined
    ): Promise<boolean> => {
      const sameEpochBefore =
        turnOwnershipGeneration === undefined ||
        this.options.currentOwnershipGeneration?.() === turnOwnershipGeneration;
      if (!sameEpochBefore) return false;
      if (this.options.primeAuthority !== undefined && !(await this.options.primeAuthority())) {
        return false;
      }
      return (
        turnOwnershipGeneration === undefined ||
        this.options.currentOwnershipGeneration?.() === turnOwnershipGeneration
      );
    };

    const runAttempt = async (): Promise<void> => {
      // FR-R7-14 (14-04): verify durable bridged session bindings before launching any child process.
      const isEphemeralVendorSession = isBridgeProfile && request.ephemeralVendorSessions === true;
      const isResumeRequested =
        !isEphemeralVendorSession && (request.isContinue === true || request.sessionReuse === true);
      const { matchedBridgeBinding, bridgeResumeRefusal } = resolveBridgeSessionResume({
        isBridgeProfile,
        isResumeRequested,
        isContinue: request.isContinue === true,
        resumeSessionOrigin: request.resumeSessionOrigin,
        resumeSessionId: request.resumeSessionId,
        backendKind: this.options.kind,
        normalizedWorkspaceRoot,
        sessionBindingStore: this.sessionBindingStore,
        isAgentIdentifier,
        isEphemeralBridgeSessionId,
        isValidProviderSessionId
      });

      if (bridgeResumeRefusal !== null) {
        refusePrePrompt(`acp-session-resume-unrecoverable:${bridgeResumeRefusal}`, false);
        return;
      }
      if (profile.qualification !== 'qualified') {
        refusePrePrompt('acp-open-refused:profile-unqualified', false);
        return;
      }
      if (this.options.primeAuthority !== undefined && !(await this.options.primeAuthority())) {
        if (this.isClosed()) throw new SpawnRefusedAfterCloseError(label);
        refusePrePrompt('acp-ownership-unverified', false);
        return;
      }
      if (this.isClosed()) throw new SpawnRefusedAfterCloseError(label);

      const turnOwnershipGeneration = this.options.currentOwnershipGeneration?.();
      if (!isCancelled() && tee !== null) {
        await tee.writer.prepare(tee.target);
      }
      if (this.isClosed()) throw new SpawnRefusedAfterCloseError(label);

      request.cancellationSignal?.addEventListener('abort', onAbort);
      if (isCancelled()) {
        markCancelled();
        return;
      }
      const ownershipShifted =
        turnOwnershipGeneration !== undefined &&
        this.options.currentOwnershipGeneration?.() !== turnOwnershipGeneration;
      if (ownershipShifted) {
        refusePrePrompt('acp-ownership-unverified', true);
        return;
      }
      if (
        this.options.kind === 'codex' &&
        request.review?.kind === 'security' &&
        (typeof request.review.resolvedScannerPath !== 'string' ||
          request.review.resolvedScannerPath.trim().length === 0 ||
          !path.isAbsolute(request.review.resolvedScannerPath) ||
          typeof request.review.resolvedScannerSha256 !== 'string' ||
          !SCANNER_SHA256_HEX_RE.test(request.review.resolvedScannerSha256))
      ) {
        refusePrePrompt('acp-open-refused:scanner-unresolved', true);
        return;
      }
      if (ports === undefined) {
        refusePrePrompt('acp-open-refused:runtime-ports-unconfigured', true);
        return;
      }

      const allocatedGeneration = this.options.allocateConnectionGeneration?.();
      state.generation =
        typeof allocatedGeneration === 'number' &&
        Number.isSafeInteger(allocatedGeneration) &&
        allocatedGeneration >= 1
          ? allocatedGeneration
          : nextAcpGeneration + 1;
      nextAcpGeneration = Math.max(nextAcpGeneration, state.generation);
      resetIdleTimer();
      if (maxDurationMs !== null) {
        state.deadlineTimer = setTimeout(() => {
          if (!state.settled && !state.killed) {
            state.deadlineExceeded = true;
            state.timedOut = false;
            cancelExecution();
          }
        }, clampTimeoutMs(maxDurationMs));
        state.deadlineTimer.unref();
      }

      const env = buildSpawnEnv(request);
      const spawnEnv =
        request.review === undefined ? env : { ...buildHostGitEnv(env), GIT_OPTIONAL_LOCKS: '0' };
      let effectiveCliPath = request.cliPath;
      if (this.options.launchTransport === undefined) {
        const resolvedExec = resolveExecutableCommand(request.cliPath, spawnEnv);
        if (!resolvedExec.ok) {
          refusePrePrompt('acp-open-refused:executable-unresolved', true);
          return;
        }
        effectiveCliPath = resolvedExec.resolvedPath;
      }

      const sandboxRes = await prepareAcpSandboxAttempt(this.options.osSandbox, {
        backend: this.options.kind,
        invocationId,
        effectiveCliPath,
        effectivePlatform,
        request,
        ...(this.options.primaryWorkspaceRoot !== undefined
          ? { primaryWorkspaceRoot: this.options.primaryWorkspaceRoot }
          : {}),
        ...(this.options.bridgeScriptPath !== undefined
          ? { bridgeScriptPath: this.options.bridgeScriptPath }
          : {})
      });
      if (sandboxRes.outcome === 'refused') {
        refusePrePrompt(sandboxRes.warningCode, true);
        return;
      }
      state.preparedSandbox = sandboxRes.outcome === 'wrapped' ? sandboxRes.attempt : null;

      // H36 (step 1): native `agy acp` does not yet forward `--model` or `--effort` flags.
      if (this.options.kind === 'agy') {
        for (const [field, code, event] of [
          ['model', 'acp-agy-model-not-applied', 'acp.agy.model-not-applied'],
          ['effort', 'acp-agy-effort-not-applied', 'acp.agy.effort-not-applied']
        ] as const) {
          const val = request[field];
          if (typeof val === 'string' && val.trim().length > 0) {
            warnings.push(code);
            this.options.logger?.warn(event, { runner: 'agy', phase: request.phase, iteration: request.iteration });
          }
        }
      }

      const launchSpec = applySandboxToLaunch(
        ports.resolveAcpProfileLaunch({
          kind: this.options.kind,
          resolvedCliPath: effectiveCliPath,
          ...(request.executableFileStamp && { executableFileStamp: request.executableFileStamp }),
          cwd: request.cwd,
          env: applySandboxEnv(spawnEnv, state.preparedSandbox),
          ...(request.capabilities !== undefined ? { capabilities: request.capabilities } : {}),
          ...(request.review !== undefined ? { nativeReview: request.review } : {}),
          ...(request.model !== undefined ? { model: request.model } : {}),
          ...(request.effort !== undefined ? { effort: request.effort } : {}),
          ...sandboxClaudePinningOptions(state.preparedSandbox),
          ...(isEphemeralVendorSession ? { ephemeralVendorSessions: true } : {}),
          ...(this.options.bridgeScriptPath !== undefined
            ? { bridgeScriptPath: this.options.bridgeScriptPath }
            : {})
        }),
        state.preparedSandbox
      );

      const obsBridge = ports.createRunnerObservationBridge({
        profileId: profile.profileId,
        generation: state.generation,
        rootId,
        attemptId,
        getSessionId: () => state.activeSessionId,
        deliver: (observation) => {
          if (state.connection !== null) {
            this.options.onAcpObservation?.({
              backendKind: this.options.kind,
              runId,
              invocationId,
              attemptId,
              observation,
              projection: state.connection.describe()
            });
          }
        }
      });

      if (request.onBeforeSpawn !== undefined) {
        await request.onBeforeSpawn({ helperInvocation: request.helperInvocation === true });
      }
      if (this.isClosed()) throw new SpawnRefusedAfterCloseError(label);
      if (isCancelled()) { markCancelled(); return; }
      if (isExpired()) { markExpired(); return; }

      let spawnedPid: number | undefined;
      const opened = await ports.openAcpConnection({
        profile,
        generation: state.generation,
        launch: (validatedProfile) => {
          assertExecutableUnchanged(effectiveCliPath, request.executableFileStamp);
          const created = this.options.launchTransport
            ? this.options.launchTransport(validatedProfile, request, state.generation)
            : ports.spawnStdioTransport(launchSpec);
          state.transport = created;
          spawnedPid = created.pid;
          created.onStderr((chunk) => {
            resetIdleTimer();
            emitChunk('stderr', stderrDecoder.decode(chunk, { stream: true }));
          });
          this.emitMonitorHook({
            kind: 'started',
            runId,
            invocationId,
            helperInvocation: request.helperInvocation === true,
            maxDurationMs,
            pid: created.pid ?? null
          });
          return created;
        },
        onTransportLaunched: async () => {
          if (request.helperInvocation !== true && request.onAfterSpawn !== undefined) {
            await request.onAfterSpawn(spawnedPid);
          }
        },
        permissionPolicy: obsBridge.wrapPermissionPolicy(
          gate?.createPermissionPolicy(state.generation),
          this.options.logger
        ),
        verifyResourceLink,
        onObservation: (observation) => {
          resetIdleTimer();
          obsBridge.forward(observation);
          // F13-FR-07: history replay is historical observation only; never emit as live output or new usage.
          if (observation.origin !== 'live') return;
          if (observation.kind === 'display') {
            openWorkTracker.observe(observation.event);
            for (const encodedLine of streamEncoder.push(observation.event)) {
              emitChunk('stdout', encodedLine);
            }
          } else if (observation.kind === 'rate-limit') {
            emitChunk('stdout', encodeAcpRateLimitEventLine(observation.rateLimitInfo));
          } else if (observation.kind === 'usage') {
            const merged = mergeLiveUsageObservation({
              kind: this.options.kind,
              currentTokens: state.latestBillableTokens,
              currentClaudeCostUsd: state.latestClaudeCostUsd,
              observedTokens: observation.usage.billableTokens,
              observedCost: observation.usage.cost
            });
            state.latestBillableTokens = merged.billableTokens;
            state.latestClaudeCostUsd = merged.claudeCostUsd;
          }
        }
      });

      if (!opened.ok) {
        if (isCancelled()) {
          markCancelled();
        } else {
          refusePrePrompt(formatAcpOpenRefusedWarning(opened.refusal, opened.detail), true);
        }
        return;
      }

      state.connection = opened.connection;
      const resumeId = request.resumeSessionId;
      const priorSessionRoot =
        !isBridgeProfile && isValidAcpSessionToken(resumeId)
          ? this.sessionRoots.get(resumeId)
          : undefined;
      const rootMismatchOnResume =
        priorSessionRoot !== undefined && priorSessionRoot !== normalizedWorkspaceRoot;
      if (rootMismatchOnResume) warnings.push('acp-session-rebind-fresh-root');
      const canLoadNative =
        !isBridgeProfile &&
        !rootMismatchOnResume &&
        isResumeRequested &&
        isValidAcpSessionToken(resumeId) &&
        (request.resumeSessionOrigin === 'acp' ||
          (request.resumeSessionOrigin === undefined && priorSessionRoot !== undefined));
      const wantsLoadSession = isBridgeProfile ? matchedBridgeBinding !== null : canLoadNative;
      const handoffRep =
        this.options.resolveHandoffRepresentation?.(
          normalizeHandoffIdentifier(request.attemptId ?? attemptId, attemptId)
        ) ?? null;
      const capCheck = ports.verifyNegotiatedHandoffCapabilities({
        negotiated: state.connection.describe().capabilities,
        representation: handoffRep,
        activeProfile: { profileId: profile.profileId, profileRevision: profile.revision },
        ...(handoffRep !== null && this.options.resolveHandoffContentDigest !== undefined
          ? { expectedContentDigest: this.options.resolveHandoffContentDigest(handoffRep.handoffId) ?? '' }
          : {}),
        ...(request.phaseHandoffId !== undefined ? { expectedHandoffId: request.phaseHandoffId } : {}),
        ...(request.phaseHandoffRepresentationDigest !== undefined
          ? { expectedRepresentationDigest: request.phaseHandoffRepresentationDigest }
          : {}),
        acpPromptBlocks: request.acpPromptBlocks,
        wantsLoadSession,
        isContinue: request.isContinue === true
      });
      if (!capCheck.ok) {
        refusePrePrompt(capCheck.warning, true);
        return;
      }
      if (capCheck.warning !== undefined) warnings.push(capCheck.warning);

      const allowLoad = wantsLoadSession && !capCheck.forceFreshSession;
      state.sessionLoaded =
        allowLoad && (isBridgeProfile ? matchedBridgeBinding !== null : isValidAcpSessionToken(resumeId));
      const sessionRes = isBridgeProfile
        ? allowLoad && matchedBridgeBinding !== null
          ? await state.connection.loadSession(matchedBridgeBinding.persistedSessionId, request.cwd, {
              mayLoad: true,
              providerSessionId: matchedBridgeBinding.providerSessionId
            })
          : await state.connection.newSession(request.cwd)
        : allowLoad && isValidAcpSessionToken(resumeId)
          ? await state.connection.loadSession(resumeId, request.cwd, { mayLoad: true })
          : await state.connection.newSession(request.cwd);

      if (!sessionRes.ok) {
        if (isCancelled()) {
          markCancelled();
        } else {
          if (sessionRes.reason === 'transport-closed') {
            obsBridge.emitLifecycle({ kind: 'transport-disconnected', reason: 'transport-closed' });
          }
          refusePrePrompt(`acp-session-failed:${sessionRes.reason}`, true);
        }
        return;
      }

      state.activeSessionId = sessionRes.sessionId;
      if (!isBridgeProfile) {
        if (!this.sessionRoots.has(state.activeSessionId) && this.sessionRoots.size >= 512) {
          const oldestKey = this.sessionRoots.keys().next().value;
          if (oldestKey !== undefined) this.sessionRoots.delete(oldestKey);
        }
        this.sessionRoots.set(state.activeSessionId, normalizedWorkspaceRoot);
      }

      // F10-FR-19: verify access to accepted F15 upstream artifact versions before prompt dispatch.
      if (request.authorizedUpstreamInputPaths !== undefined) {
        for (const upstreamPath of request.authorizedUpstreamInputPaths) {
          try {
            await fs.access(upstreamPath);
          } catch {
            refusePrePrompt('acp-upstream-artifact-inaccessible', true);
            return;
          }
        }
      }

      // FR-R7-16 (16-17): re-verify trust, primacy, and ownership generation before prompt dispatch.
      const prePromptAuthorityOk =
        !this.isClosed() && !isCancelled() && (await verifyTurnOwnership(turnOwnershipGeneration));
      if (this.isClosed()) throw new SpawnRefusedAfterCloseError(label);
      if (isCancelled()) { markCancelled(); return; }
      if (isExpired()) { markExpired(); return; }
      if (!prePromptAuthorityOk) {
        refusePrePrompt('acp-ownership-unverified', true);
        return;
      }

      gate?.registerScope({
        attemptId,
        profileId: profile.profileId,
        acpSessionId: state.activeSessionId,
        connectionGeneration: state.generation,
        ownershipGeneration: turnOwnershipGeneration ?? 1,
        executionRoot: request.cwd,
        primaryWorkspaceRoot: this.options.primaryWorkspaceRoot ?? request.cwd,
        ...(this.options.protectedDatabasePaths !== undefined
          ? { protectedDatabasePaths: () => resolveProtectedDatabasePaths(this.options.protectedDatabasePaths) }
          : {}),
        ...(request.authorizedUpstreamInputPaths !== undefined
          ? { authorizedUpstreamInputPaths: request.authorizedUpstreamInputPaths }
          : {}),
        ...(request.authorizedOutputPaths !== undefined
          ? { authorizedOutputPaths: request.authorizedOutputPaths }
          : {}),
        ...(request.capabilities !== undefined ? { capabilities: request.capabilities } : {})
      });

      const blocks: readonly AcpPromptBlock[] = resolveAcpPromptBlocks(request);
      state.promptEverDispatched = true;
      state.promptDispatched = true;
      const outcome = await state.connection.prompt({
        sessionId: state.activeSessionId,
        attemptId,
        rootId,
        blocks
      });
      state.promptDispatched = false;
      state.settled = true;
      suspendIdleTimer();
      clearDeadlineTimer();
      backpressure.releaseAll();

      const elapsedMs = Date.now() - startedAtMs;
      for (const encodedLine of streamEncoder.flush()) {
        emitChunk('stdout', encodedLine);
      }

      if (isBridgeProfile) {
        state.persistedCliSessionId = await persistBridgeSessionBinding({
          isEphemeralVendorSession,
          outcomeKind: outcome.kind,
          observedProviderId: state.connection.providerSessionIdOf(state.activeSessionId),
          matchedBridgeBinding,
          backendKind: this.options.kind,
          normalizedWorkspaceRoot,
          sessionBindingStore: this.sessionBindingStore,
          isValidProviderSessionId,
          verifyOwnership: () => verifyTurnOwnership(turnOwnershipGeneration)
        });
      } else {
        state.persistedCliSessionId = state.activeSessionId;
      }

      obsBridge.recordPromptOutcome(state.activeSessionId, outcome);
      const rec = reconcileAcpPromptOutcome({
        outcome,
        isNativeReview: request.review !== undefined,
        isBridgeProfile,
        hasOpenWork: openWorkTracker.hasOpenWork,
        killed: state.killed,
        timedOut: state.timedOut,
        deadlineExceeded: state.deadlineExceeded,
        nativeAbnormalExit: !isBridgeProfile ? (state.transport?.getExitInfo?.() ?? null) : null
      });
      if (rec.emitUsageLine) {
        state.emittedUsageLine = true;
        emitChunk(
          'stdout',
          encodeUsageResultLine(
            this.options.kind,
            state.persistedCliSessionId,
            elapsedMs,
            state.latestBillableTokens,
            state.latestClaudeCostUsd
          )
        );
      }
      state.sawTerminalResult = rec.sawTerminalResult;
      state.acpTurnSettled = rec.acpTurnSettled;
      state.backgroundWorkOpenAtResult = rec.backgroundWorkOpenAtResult;
      if (rec.markKilled) state.killed = true;
      state.exitCode = rec.exitCode;
      if (rec.warnings.length > 0) warnings.push(...rec.warnings);
      state.terminalReconciliation = rec.terminalReconciliation;
    };

    const abortedBeforeStart = request.cancellationSignal?.aborted === true;
    try {
      if (abortedBeforeStart) {
        markCancelled();
      } else {
        await runAttempt();
      }
    } finally {
      state.settled = true;
      suspendIdleTimer();
      clearDeadlineTimer();
      request.cancellationSignal?.removeEventListener?.('abort', onAbort);
      try {
        const stderrTail = stderrDecoder.decode();
        if (stderrTail.length > 0) emitChunk('stderr', stderrTail);
        for (const encodedLine of streamEncoder.flush()) {
          emitChunk('stdout', encodedLine);
        }
        backpressure.releaseAll();
        if (state.activeSessionId !== null) {
          gate?.revokeSession(state.activeSessionId, state.generation);
        }
        const finalTeardown = await settleTeardown();
        await disposeAcpSandboxAttempt(state.preparedSandbox);
        if (
          request.helperInvocation !== true &&
          request.runId !== undefined &&
          !state.promptEverDispatched &&
          state.prePromptRefusalCode !== null &&
          !state.killed &&
          !state.timedOut &&
          !state.deadlineExceeded
        ) {
          notifyRunPrePromptRefused(request.runId, {
            reasonCode: state.prePromptRefusalCode,
            processGone: state.transport === null || finalTeardown?.result === 'group-gone'
          });
        }
        await backpressure.drainVerboseTee(
          state.killed || state.timedOut || state.deadlineExceeded
            ? ACP_VERBOSE_TEE_CANCEL_DRAIN_MS
            : undefined
        );
        if (state.transport !== null) {
          this.emitMonitorHook({
            kind: 'exited',
            runId,
            invocationId,
            exitCode: state.exitCode,
            signal: state.killed ? 'SIGTERM' : null,
            killed: state.killed,
            timedOut: state.timedOut || state.deadlineExceeded,
            ...(request.attemptId !== undefined ? { attemptId: request.attemptId } : {}),
            streamHighWaterBytes:
              stdoutBuffer.highWaterRetainedBytes + stderrBuffer.highWaterRetainedBytes,
            streamObservedBytes: stdoutBuffer.totalBytes + stderrBuffer.totalBytes,
            streamPendingHighWaterBytes: backpressure.streamPendingHighWaterBytes,
            streamTruncated: stdoutBuffer.truncated || stderrBuffer.truncated
          });
        }
      } finally {
        stdoutBuffer.finalize();
        stderrBuffer.finalize();
        this.activeExecutions.delete(invocationId);
      }
    }

    const teeResult = tee?.writer.result();
    const mergedWarnings = [...(teeResult ? teeResult.warnings : []), ...warnings];
    const effectiveSessionId = isBridgeProfile
      ? state.persistedCliSessionId
      : (state.activeSessionId ?? undefined);
    const settledCosts =
      !abortedBeforeStart && this.options.kind === 'claude'
        ? this.sessionCosts.settleInvocation({
            sessionId: effectiveSessionId,
            resumeSessionId: request.resumeSessionId,
            resumeSessionCostUsd: request.resumeSessionCostUsd,
            isFreshSession: !state.sessionLoaded,
            observedTotalCostUsd: state.emittedUsageLine ? state.latestClaudeCostUsd : undefined,
            isHelperInvocation: request.helperInvocation === true
          })
        : { sessionCostBaselineUsd: undefined, cliSessionCostUsd: undefined };
    const { sessionCostBaselineUsd, cliSessionCostUsd } = settledCosts;

    return finalizeAcpRawOutput({
      stdoutBuffer,
      stderrBuffer,
      exitCode: state.exitCode,
      killed: state.killed,
      timedOut: state.timedOut,
      deadlineExceeded: state.deadlineExceeded,
      sawTerminalResult: state.sawTerminalResult,
      acpTurnSettled: state.acpTurnSettled,
      backgroundWorkOpenAtResult: state.backgroundWorkOpenAtResult,
      startedAtMs,
      warnings: mergedWarnings,
      diagnosticsCaptured: teeResult?.streamCaptured === true,
      commandDisplay: `acp:${profile.profileId}`,
      cliSessionId: effectiveSessionId,
      ...(sessionCostBaselineUsd !== undefined ? { sessionCostBaselineUsd } : {}),
      ...(cliSessionCostUsd !== undefined ? { cliSessionCostUsd } : {}),
      stdoutFatalScanner,
      stderrFatalScanner,
      ...(state.terminalReconciliation !== undefined
        ? { terminalReconciliation: state.terminalReconciliation }
        : {}),
      streamPendingHighWaterBytes: backpressure.streamPendingHighWaterBytes
    });
  }

  private emitMonitorHook(event: MonitorSidecarEvent): void {
    const hook = this.options.monitorHook;
    if (hook == null) return;
    try {
      hook(event);
    } catch {
      // Monitor hook failures must never fail a finished turn or skip cleanup.
    }
  }

  private isClosed(): boolean {
    return this.closed;
  }

  public cancelActive(): boolean {
    let cancelled = false;
    for (const active of this.activeExecutions.values()) {
      active.cancel();
      cancelled = true;
    }
    if (this.inner.cancelActive()) {
      cancelled = true;
    }
    return cancelled;
  }

  public async settleTeardowns(deadline?: Promise<void>): Promise<readonly TreeTeardownOutcome[]> {
    const acpPromises = [...this.activeExecutions.values()].map(async (entry) => {
      entry.cancel();
      return entry.teardownPromise();
    });
    const waitAll = Promise.all([
      Promise.all(acpPromises),
      this.inner.settleTeardowns(deadline)
    ]);
    const [acpResults, innerResults] = deadline
      ? await Promise.race([waitAll, deadline.then(() => [[], []] as const)])
      : await waitAll;
    const merged: TreeTeardownOutcome[] = [...innerResults];
    for (const item of acpResults) {
      if (item !== null) merged.push(item);
    }
    return merged;
  }

  public close(): void {
    this.closed = true;
    this.cancelActive();
    this.inner.close();
  }
}
