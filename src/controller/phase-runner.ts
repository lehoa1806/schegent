import { isSafeArgvValue } from '../contracts/argv-value';
import type { Phase, PhaseOutcome } from './phase';
import { policyRequestFields } from '../runner/spawn-env';
import type { BackendRunner } from '../contracts/backend-runner';
import type { BackendRunnerRegistry } from '../runner/backend-runner-registry';
import { DEFAULT_BACKEND, type BackendRunnerKind } from '../contracts/backend-kinds';
import { getBackendDescriptor } from '../contracts/backend-descriptors';
import type { PromptBuilder } from '../runner/prompt-builder';
import type { ExecutionEnvelope } from '../contracts/run-request';
import { isFrozenSkillIntegrityError, type FrozenSkillSnapshot } from '../contracts/frozen-skills';
import type { AuditLogWriter } from '../audit/audit-log-writer';
import { CAP_EXHAUSTED_CAUSE, PRE_SPAWN_REFUSAL_CAUSE, projectAuditPayload } from '../audit/audit-payload';
import { PhaseAttemptRecorder, type PhaseAttempt } from './phase-attempt-recorder';
import type { AuditEntry, AuditEntryFields } from '../audit/audit-entry';
import type { RawTranscriptWriter } from '../audit/raw-transcript-writer';
import { phaseLogger, type SanitizedLogger } from '../lib/logger';
import { parseAuditLogBlock } from '../parser/audit-log-parser';
import { parseInvocation, type InvocationResult } from '../parser/stdout-parser';
import { extractInvocationUsageMetrics } from '../parser/invocation-usage';
import { cliVersionFields, observedVersionOf } from '../runner/cli-version-probe';
import { unwrapStreamJson } from '../parser/stream-json-unwrapper';
import { detectCreditError } from '../parser/credit-error-detector';
import type { RawTranscriptMode, TerminationReason } from '../state/workflow-run';
import type { PhaseDef } from '../config/pipeline-config';
import {
  CAP_EXHAUSTED_TERMINATION_REASON,
  type CapExhaustedPhaseEndPayload
} from './cap-exhausted-payload';
import { assertPhaseRunnerPolicy } from '../config/phase-runner-policy';
import type { InvocationRequest, RawInvocationOutput, VerboseDiagnosticTarget } from '../runner/invocation-result';
import { composeVerboseDiagnosticPath } from '../audit/verbose-diagnostic-path';
import { getEffectiveSignatures } from '../lib/fatal-signature-registry';
import type { PhaseBreakpointAccessor } from './breakpoint-accessor';
import {
  BackendPostureRecorder,
  type BackendPostureAccessor
} from './backend-posture-recorder';
import type { CapabilityRefusalEventType } from '../contracts/audit-events';
import { isCapabilityRefusal } from '../services/capability-refusal';
import { isAgentConfigAcknowledgementRefusal } from '../services/agent-config-ack-refusal';
import type { AgentConfigAckGate } from './agent-config-ack-gate';
import { isUncontainedBackendRefusal } from '../services/backend-containment-policy';
import { authoredPhaseTimeoutMs, effectivePhaseTimeoutMs } from './effective-phase-timeout';
import {
  capabilityRequestFields,
  recordCapabilityDecision
} from './capability-decision-recorder';
import {
  PhaseSidecarReader,
  composePhaseMessagePath,
  type PhaseMessageResult
} from './phase-sidecar-reader';
import { PhaseRetryEvaluator, type LastRetryDecisionSink } from './phase-retry-evaluator';
import { failClosedOnTruncatedOutput } from './phase-outcome-mapper';
import { applyPhaseTerminalReconciliation } from './phase-terminal-reconciliation';
import {
  buildPhaseStartPayload,
  checkPhaseBreakpoint,
  composePhasePrompt
} from './phase-runner-preflight';
import { finalizePhaseInvocation } from './phase-runner-postrun';
import { COMPACTION_MODEL_ID, compactClaudeSession, compactionFailureRecord } from './session-compactor';
import { RequiredEvidenceUnavailableError } from '../lib/errors';
import {
  collectNativeReview,
  applyNativeReviewEvidence,
  invokeNativeReviewer,
  type NativeReviewEvidence
} from './native-review';
// Compatibility re-export; canonical owner is phase-sidecar-reader.
export { composePhaseMessagePath };
export type { PhaseMessageResult };

export interface PhaseRunInputs {
  phase: Phase; phaseIndex?: number;
  phaseDef?: PhaseDef;
  pipelineId?: string;
  iteration: number;
  iterationCap: number;
  featureDescription: string;
  featureDir: string | null;
  carriedIssues?: Array<{ tag?: string; summary: string }> | string[];
  cliPath: string;
  cwd: string; readonly evidenceRoot?: string;
  timeoutMs: number;
  /** FR-R3-075 — absolute per-invocation wall-clock bound. */
  maxDurationMs?: number;
  inheritProcessEnv?: boolean;
  processEnvAllowlist?: readonly string[];
  runId: string;
  rawTranscriptMode?: RawTranscriptMode;
  phaseMessagePath?: string | null;
  previousPhaseMessage?: Readonly<Record<string, string>> | null;
  cancellationSignal?: { aborted: boolean; addEventListener(event: 'abort', cb: () => void): void };
  /**
   * Feature 032 — controller-set hint that the next invocation is a
   * CONTINUATION of an interrupted conversation (delayed retry, operator
   * resume, cascaded resume of a queue-paused-mid-run task, or breakpoint-
   * paused resume). When `true`, `PhaseRunner.run()` forwards it into
   * `InvocationRequest.isContinue` and the runner appends `-c` to the
   * spawned argv. When `false`, `undefined`, or omitted, the runner does
   * NOT append `-c`.
   *
   * The runner MUST NOT compute, override, or invert the value; it is
   * set EXCLUSIVELY by the controller's dispatch paths. The same value
   * also flows into the `phase-start` audit payload's strict
   * `isContinue: boolean` field (defaulting `undefined` → `false`).
   *
   * Loop iterations, bugfix-loop iterations, restart-active-phase, and
   * first-attempt dispatches MUST NOT set this field to `true`. Each is
   * a new task, not a continuation of an interrupted conversation.
   *
   * NOTE: These dispatches MAY set `sessionReuse: true` with a
   * `resumeSessionId` to reuse the Claude CLI session for cost
   * optimization (prompt cache preservation). This is semantically
   * distinct from `isContinue` — it uses the same `--resume` argv
   * but records `sessionReuse: true` in the audit payload.
   */
  isContinue?: boolean;
  /**
   * Session reuse — cost-optimization flag. When `true` AND
   * `resumeSessionId` is set, the runner uses `--resume <id>` to
   * reuse the CLI session's cached context. Semantically distinct
   * from `isContinue`: this starts a new task in the same session,
   * not a continuation of an interrupted conversation. The runner
   * forces auto-compaction (CLAUDE_AUTOCOMPACT_PCT_OVERRIDE=1) on
   * session-reuse invocations to compact the prior phase's context
   * before processing the new prompt.
   */
  sessionReuse?: boolean;
  /**
   * Session ID capture — optional session ID from a prior CLI invocation.
   * When set AND (`isContinue === true` OR `sessionReuse === true`),
   * forwarded to `InvocationRequest.resumeSessionId` so the runner uses
   * `--resume <id>`. When omitted and `isContinue === true`, the runner
   * falls back to `-c` (most-recent session). When omitted and only
   * `sessionReuse === true`, falls back to a fresh session.
   */
  resumeSessionId?: string;
  /**
   * Optional custom prompt provided by the operator for a resume invocation.
   * When set, bypasses standard prompt generation.
   */
  resumePrompt?: string;
  continuationNote?: string; // FR-R3-198 — see `PromptInputs.continuationNote`
  frozenSkills?: readonly FrozenSkillSnapshot[]; // FR-R9-01 — enqueue-frozen workspace skills
  resumeSessionCostUsd?: number; // FR-R3-209 — the Run's figure for resumeSessionId
  /**
   * FR-R3-001 (T260) — the accepted request, forwarded whole to the prompt seam.
   *
   * Deliberately one field rather than four. The phase runner does not read the
   * envelope's members and must not start: it is a carrier here, so a field
   * added to the envelope reaches the prompt without touching this file. Absent
   * for a Run started outside the composed path, which is the legacy prompt
   * unchanged.
   */
  envelope?: ExecutionEnvelope;
}

export interface PhaseRunOutput {
  result: InvocationResult;
  outcome: PhaseOutcome;
  terminationReason: TerminationReason;
  stdoutSummary: string;
  stderrSummary: string;
  exitCode: number | null;
  auditEntryId: string | null;
  warnings: string[];
  phaseMessage?: PhaseMessageResult | null;
  /**
   * Session ID capture — the CLI session ID extracted from this
   * invocation's stream-json output. Forwarded by the controller to
   * persist on `WorkflowRun.lastCliSessionId`.
   */
  cliSessionId?: string;
  cliSessionCostUsd?: number; // FR-R3-209 — the runner's figure for cliSessionId
  /**
   * Feature 194 (FR-010, contract C3.3) — the consecutive-unchanged count
   * `PhaseRetryEvaluator.maybeEmit()` computed for this iteration, one
   * optional numeric field. Threaded into `transition()`'s `stalledCount`
   * (via `PhaseSequencer.decideAfterPhase()`) so the cap warning and the
   * `phase.retry_evaluated` payload render the same number from the one
   * computation. Absent under the same rule `stalled` is absent under.
   */
  stalledCount?: number;
  /**
   * Feature 212 (FR-006) — did the backend produce its end-of-invocation result
   * envelope? Carried onto the persisted `PhaseResult` so a run that ended with
   * no envelope stays distinguishable, after the fact, from one that ended with
   * a verdict — the distinction the deadline arm used to erase.
   *
   * ABSENT MEANS UNKNOWN (FR-014). A backend that does not report the fact omits
   * this, and no reader may read the omission as `'absent'`; `'absent'` is the
   * positive claim that the invocation ran and no envelope arrived.
   */
  resultEnvelope?: 'received' | 'absent';
}

export interface VerboseDiagnosticsAccessor {
  /**
   * Read at every `run()` entry — never cached on a long-lived object
   * — so toggling the workspace setting mid-run applies to the next
   * phase invocation (010 FR-024).
   */
  isVerboseDiagnosticsEnabled(): boolean;
}

export interface FatalSignaturesAccessor {
  /**
   * Read at every `run()` entry — never cached — so operator edits to
   * `schegent.fatalSignatures` take effect on the next CLI invocation
   * (011 FR-033). Returns the validated operator-defined list; the
   * built-in floor is merged in by `getEffectiveSignatures()`.
   */
  readOperatorAdditions(): readonly string[];
}

export interface AutoCompactOverrideAccessor {
  /**
   * Read at every `run()` entry — never cached — so toggling
   * `schegent.claude.autoCompactPctOverride` mid-run applies to the
   * **next** phase invocation only (012 FR-006). Returns the validated
   * integer in `[1, 100]` or `undefined` when the setting is unset /
   * malformed. When `undefined`, the caller MUST omit the env-var key
   * from the subprocess env entirely — never inject an empty string or
   * the literal `"undefined"`.
   */
  readAutoCompactPctOverride(): number | undefined;
}

/**
 * Named dependency options for `PhaseRunner` (principal-review-2026-11-27-r2 F-07).
 *
 * Replaces the 15-parameter positional constructor so callers name only the
 * collaborators they supply instead of passing positional `null` placeholders.
 */
export interface PhaseRunnerOptions {
  readonly runner: BackendRunner | BackendRunnerRegistry;
  readonly promptBuilder: PromptBuilder;
  readonly auditWriter: AuditLogWriter;
  readonly logger: SanitizedLogger;
  readonly rawTranscript?: RawTranscriptWriter | null;
  readonly verboseAccessor?: VerboseDiagnosticsAccessor | null;
  readonly fatalSignaturesAccessor?: FatalSignaturesAccessor | null;
  readonly autoCompactOverrideAccessor?: AutoCompactOverrideAccessor | null;
  readonly phaseBreakpointAccessor?: PhaseBreakpointAccessor | null;
  readonly lastRetryDecisionSink?: LastRetryDecisionSink | null;
  /**
   * FR-R3-064 — optional in the SIGNATURE, mandatory in PRODUCTION:
   * `tests/lint/backend-posture-emission-funnel.test.ts` fails on any production
   * `new PhaseRunner(` that omits `backendPostureAccessor`. Absent, nothing is
   * recorded: writing `false` for a posture it cannot read would be a lie.
   */
  readonly backendPostureAccessor?: BackendPostureAccessor | null;
  /**
   * FR-R3-080 (T1075) — where a refused evidence write becomes an
   * operator-visible phase-end warning. Production wiring (`phase-execution-wiring.ts`)
   * supplies both this drain and `ambientConfigObserver` (FR-R3-105).
   */
  readonly evidenceHealthDrain?: { drainPathRefusals(): readonly string[] } | null;
  readonly ambientConfigObserver?: (
    kind: BackendRunnerKind
  ) => Promise<import('../contracts/audit-events').AmbientConfigObservation | null>;
  readonly agentConfigAckGate?: AgentConfigAckGate | null;
  /** FR-R9-04 — read per invocation (never cached); opts into vendor CLI ephemeral session flags. */
  readonly readEphemeralVendorSessions?: (() => boolean) | null;
}

/**
 * Feature 212 (FR-001) — the in-flight attempt, shared between `run()`'s
 * `finally` and the `runInner` body that opens and closes it.
 *
 * `attempt` is null only before the `phase-start` row exists: a phase refused
 * before that point was never recorded as attempted, so there is nothing to
 * pair and nothing to report (FR-002).
 */
interface AttemptRef {
  attempt: PhaseAttempt | null;
  /**
   * Set ONLY on the two error types that are provably a refusal, never on
   * position. It read "did control reach `invoke()`" before, making
   * `pre_spawn_refusal` the default for the whole window between `begin()` and
   * the spawn — and that window is not policy: two audit appends live in it, the
   * raw-transcript start, the capture handle, the fatal-signature read. Each
   * throws on its own account, and `appendRequiredAudit` converts a refused write
   * into `RequiredEvidenceUnavailableError`, so an outage of the evidence sink
   * was recorded — durably — as an operator's containment policy stopping the
   * phase. Naming the refusals leaves every other throw `error`, which is what an
   * unclassified failure has always meant.
   */
  preSpawnRefusal: boolean;
  /**
   * Written ONCE, where the invocation returns, so a path that never got an answer
   * reports the unknown it has. Raw — `envelopeField` derives the published reading.
   * `| undefined` is deliberate: only an audit payload tells unset and `undefined` apart.
   */
  sawTerminalResult?: boolean | undefined;
  observedCliVersion?: string | null;
}

export class PhaseRunner {
  /** FR-R3-064 — see `BackendPostureRecorder`; this shell only calls it. */
  private readonly postureRecorder: BackendPostureRecorder;

  /** Feature 212 (FR-001, FR-015) — see `PhaseAttemptRecorder`; this shell only calls it. */
  private readonly attemptRecorder: PhaseAttemptRecorder;

  private readonly sidecarReader: PhaseSidecarReader;
  private readonly retryEvaluator: PhaseRetryEvaluator;
  private readonly runnerRegistry: BackendRunnerRegistry | null;
  private readonly singleRunner: BackendRunner | null;
  private readonly logger: SanitizedLogger;
  private readonly rawTranscript: RawTranscriptWriter | null;

  constructor(private readonly options: PhaseRunnerOptions) {
    const {
      runner,
      auditWriter,
      logger,
      lastRetryDecisionSink = null,
      backendPostureAccessor = null
    } = options;
    this.logger = logger;
    this.rawTranscript = options.rawTranscript ?? null;
    // Feature 074 — accept either a BackendRunnerRegistry (per-phase
    // runner resolution) or a plain BackendRunner (backwards compat
    // with existing test mocks and construction sites).
    if ('getOrCreate' in runner) {
      this.runnerRegistry = runner as BackendRunnerRegistry;
      this.singleRunner = null;
    } else {
      this.runnerRegistry = null;
      this.singleRunner = runner as BackendRunner;
    }
    this.postureRecorder = new BackendPostureRecorder(backendPostureAccessor, (entry) =>
      this.appendRequiredAudit(entry)
    );
    // Feature 212 (FR-001, FR-010) — one writer, injected. The recorder owns
    // both ends of an attempt; it opens no second path to disk.
    this.attemptRecorder = new PhaseAttemptRecorder(
      (entry) => this.appendRequiredAudit(entry),
      logger
    );
    this.sidecarReader = new PhaseSidecarReader(auditWriter, logger);
    this.retryEvaluator = new PhaseRetryEvaluator(
      auditWriter,
      logger,
      undefined,
      undefined,
      lastRetryDecisionSink
    );
  }

  /**
   * Feature 074 — resolve the effective runner for this invocation.
   * When a registry is available, resolves from phaseDef.runner ?? globalDefault.
   * When a single runner was injected (backwards compat), returns it directly.
   */
  private resolveRunner(inputs: PhaseRunInputs): BackendRunner {
    if (this.runnerRegistry) {
      return this.runnerRegistry.getOrCreate(inputs.phaseDef?.runner);
    }
    return this.singleRunner!;
  }

  public async run(inputs: PhaseRunInputs): Promise<PhaseRunOutput> {
    // Feature 019 — DEBUG instrumentation. The WorkflowController owns
    // the lock; by the time `run()` is reached the lock is already
    // held, so `waitMs` is 0 from PhaseRunner's vantage. `holdMs` is
    // measured to the end of this method (or to the early return on a
    // timeout / failure path).
    const phaseRunStartMs = Date.now();
    // Feature 098 (T045, FR-034) — six expressions here read
    // `?? BUILT_IN_PIPELINE_ID`; all six omit rather than invent.
    const pipelineAttribution: { pipelineId?: string } = inputs.pipelineId === undefined ? {} : { pipelineId: inputs.pipelineId };
    const debugPhaseId = inputs.phaseDef?.id ?? inputs.phase;
    phaseLogger(this.logger, inputs).debug('phase-runner.lock-acquired', { ...pipelineAttribution, phaseId: debugPhaseId, runId: inputs.runId, waitMs: 0 });
    phaseLogger(this.logger, inputs).debug('phase-runner.iteration-tick', { ...pipelineAttribution, phaseId: debugPhaseId, runId: inputs.runId, iteration: inputs.iteration });
    // Feature 212 (FR-001) — the attempt, reachable from the `finally` below.
    // A holder rather than a field on `this`: `runInner` is where the attempt is
    // opened and this is the only construct that survives the re-throw out of the
    // catch around `invoke()`, so the two need a reference in common and nothing
    // else does. State on the instance would outlive the phase that owns it.
    const attemptRef: AttemptRef = { attempt: null, preSpawnRefusal: false };
    try {
      return await this.runInner(inputs, attemptRef);
    } finally {
      // The seam AMENDS; it does not duplicate. Five arms below write their own
      // `phase-end` and return normally through here, and each claims the attempt
      // as it writes — so `close()` on an already-closed attempt does nothing.
      // What reaches this call is the set of paths that wrote nothing: the throws.
      //
      // `close()` never throws, and that is load-bearing rather than tidy: an
      // exception raised inside a `finally` REPLACES the one already propagating,
      // so a failed audit append here would swallow the very refusal the record
      // exists to report and hand the caller an audit error instead.
      await attemptRef.attempt?.close({
        outcome: 'failed',
        // `pre_spawn_refusal` only for a throw that NAMED itself one. Everything
        // else — a failure after `invoke()` that may have left a child alive, and
        // every incidental throw before it — is `error`: under-claiming, never
        // claiming a refusal that did not happen. See `AttemptRef`.
        terminationReason: attemptRef.preSpawnRefusal ? 'pre_spawn_refusal' : 'error',
        // WHATEVER WAS MEASURED, and nothing when nothing was (FR-014). Not
        // `'absent'` on the pre-spawn branch: three contracts define that value as
        // the positive claim that the INVOCATION RAN and no envelope arrived
        // (`PhaseRunOutput.resultEnvelope` here, `invocation-result.ts`,
        // `workflow-run.ts`), so writing it
        // where no child ever existed puts refusals into the very population
        // FR-007 counts. Unknown is the honest reading, and `cause` below carries
        // the fact that is actually known. Spread, not `resultEnvelope: <maybe
        // undefined>`: a key written as `undefined` is a key somebody answered.
        ...this.envelopeField(attemptRef),
        payload: {
          ...this.pipelineMeta(inputs),
          // EXPLICIT `null`. The projection reads an ABSENT `exitCode` as `0`
          // (`audit-payload.ts`), which would record a clean exit for a phase
          // that never produced one — the same false zero as the counts below.
          exitCode: null,
          ...(attemptRef.preSpawnRefusal ? { cause: PRE_SPAWN_REFUSAL_CAUSE } : {})
          // No `verdictBasis`: it names the basis on which a verdict was formed,
          // and no verdict was formed. No file or command counts either — absent
          // is what makes the projection omit all three rather than record the
          // `{0,0,0}` that reads as "demonstrably changed nothing" (FR-009).
        }
      });
      phaseLogger(this.logger, inputs).debug('phase-runner.lock-released', {
        ...pipelineAttribution,
        phaseId: debugPhaseId,
        holdMs: Date.now() - phaseRunStartMs
      });
    }
  }

  private async runInner(inputs: PhaseRunInputs, attemptRef: AttemptRef): Promise<PhaseRunOutput> {
    // Feature 028 — US2: future-phase breakpoint check. Read the accessor at
    // the dispatch boundary (never cached on the runner) so a breakpoint
    // added via the sidebar mid-run applies to the very next phase
    // invocation. The check fires BEFORE any CLI spawn, BEFORE prompt build,
    // and BEFORE the `phase-start` audit so the marked phase is genuinely
    // paused (no partial side effects). RunDriver consumes
    // `outcome: 'paused-at-breakpoint'` and stamps
    // `manualPauseCause: 'breakpoint-paused'` + `resumeTargetPhaseId`.
    const breakpointHit = await checkPhaseBreakpoint(
      inputs,
      this.options.phaseBreakpointAccessor,
      (entry) => this.appendRequiredAudit(entry),
      this.logger
    );
    if (breakpointHit !== null) {
      return breakpointHit;
    }
    const { text: prompt, identity: promptIdentity } = composePhasePrompt(
      inputs,
      this.options.promptBuilder
    );
    // Feature 074 — resolve the effective runner kind for audit attribution.
    const effectiveRunnerKind = inputs.phaseDef?.runner
      ?? this.runnerRegistry?.getGlobalDefault()
      ?? DEFAULT_BACKEND;
    // Feature 098 T018 — verify phase side-effect policy against the resolved runner.
    const policyPhaseId = inputs.phaseDef?.id ?? inputs.phase;
    assertPhaseRunnerPolicy(policyPhaseId, inputs.phaseDef?.sideEffects, effectiveRunnerKind);
    // FR-R3-064 — per-run posture record, deliberately before `phase-start`.
    await this.postureRecorder.recordOnce(inputs, effectiveRunnerKind);
    // FR-R3-086 — refuse before `phase-start`; see `capability-decision-recorder`.
    await recordCapabilityDecision(inputs, effectiveRunnerKind, this.appendAudit.bind(this), this.options.ambientConfigObserver);

    const ephemeralVendorSessions = this.options.readEphemeralVendorSessions?.() === true;
    const allowVendorSessionReuse = inputs.envelope?.phaseHandoff?.sessionReusePermitted !== false && !(ephemeralVendorSessions && (effectiveRunnerKind === 'claude' || effectiveRunnerKind === 'codex'));
    const startPayload = buildPhaseStartPayload(inputs, effectiveRunnerKind, allowVendorSessionReuse, promptIdentity);
    // FR-R7-11 & FR-R7-16 (SR-B8) — resolve installation containment and repository
    // agent-config acknowledgement BEFORE probing `--version` so a refused backend never
    // invokes an executable, while still pairing `phase-start` with `pre_spawn_refusal`
    // (Hard Rule 68 / Feature 212), strictly before `auto-compact-override-applied`,
    // `compactSession`, native review, raw transcript, or phase subprocess execution.
    let backendRunner: BackendRunner | undefined;
    let preflightError: unknown;
    try {
      backendRunner = this.resolveRunner(inputs);
      await this.options.agentConfigAckGate?.ensureAcknowledged(inputs, effectiveRunnerKind);
    } catch (err) { preflightError = err; }
    // FR-R3-104 (FR-054) — which CLI this phase drives. A VERSION, never a path; the leaf owns
    // the probe, its TTL cache and its failure handling.
    attemptRef.observedCliVersion = preflightError === undefined && backendRunner !== undefined
      ? await observedVersionOf(this.runnerRegistry, inputs.cliPath, inputs.cancellationSignal) : null;
    Object.assign(startPayload, cliVersionFields(attemptRef.observedCliVersion, effectiveRunnerKind, phaseLogger(this.logger, inputs)));
    // Feature 212 (FR-002) — the attempt identifier is this row's own
    // `AuditEntry.id`, which the writer already mints and this line already
    // received and discarded. Nothing new is generated: a second identifier is a
    // second thing that can disagree. Failure semantics are unchanged — the
    // recorder appends through `appendRequiredAudit`, exactly as before, and a
    // phase whose attempt cannot be recorded still does not proceed.
    attemptRef.attempt = await this.attemptRecorder.begin({ runId: inputs.runId, phase: inputs.phase, iteration: inputs.iteration }, startPayload);

    phaseLogger(this.logger, inputs).info(`phase-start ${inputs.phase} iter=${inputs.iteration}`);
    if (preflightError !== undefined || backendRunner === undefined) {
      if (isUncontainedBackendRefusal(preflightError) || isAgentConfigAcknowledgementRefusal(preflightError)) attemptRef.preSpawnRefusal = true;
      throw preflightError;
    }
    // Feature 010 FR-024: read schegent.logging.verbose at run() entry
    // (never cached on the runner) so a mid-run toggle applies on the
    // next invocation. The accessor is the workspace-setting read site.
    const verboseDiagnostics = this.buildVerboseTarget(inputs);
    const authoredModel = inputs.phaseDef?.model; if (authoredModel && !isSafeArgvValue(authoredModel)) phaseLogger(this.logger, inputs).warn('phase.model-refused', { phase: inputs.phase });
    // Feature 012 FR-006 — read schegent.claude.autoCompactPctOverride at
    // run() entry (never cached). When set, inject as the env var the
    // Claude CLI reads to override its auto-compaction threshold; when
    // undefined, the key MUST NOT appear in the env map (no empty-string
    // fallback, no "undefined" literal).
    const backendDescriptor = getBackendDescriptor(effectiveRunnerKind);
    const autoCompactPct = this.options.autoCompactOverrideAccessor?.readAutoCompactPctOverride();
    const env: Record<string, string> = { SCHEGENT_PHASE: inputs.phase, SCHEGENT_ITERATION: String(inputs.iteration) };
    if (backendDescriptor.supportsAutoCompactOverride && autoCompactPct !== undefined) {
      env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE = String(autoCompactPct);
      await this.appendAudit(inputs, 'auto-compact-override-applied', 'info', {
        ...this.pipelineMeta(inputs),
        runId: inputs.runId,
        value: autoCompactPct
      });
    }
    // Compact sessions before cross-phase reuse on backends that support compaction.
    let effectiveSessionReuse = allowVendorSessionReuse && inputs.sessionReuse === true;
    let effectiveIsContinue = allowVendorSessionReuse && inputs.isContinue === true;
    let effectiveResumeSessionId = allowVendorSessionReuse ? inputs.resumeSessionId : undefined;
    let compactionInvoked = false;
    if (backendDescriptor.supportsSessionCompaction && effectiveSessionReuse && typeof effectiveResumeSessionId === 'string') {
      try {
        await this.compactSession(inputs, backendRunner, attemptRef.attempt.attemptId);
        compactionInvoked = true;
      } catch (err) {
        // FR-R7-11 — a containment/admission refusal raised while invoking compaction
        // (e.g. `ContainmentAdmissionRefusedError` from `SpawnGatedRunner`) is a
        // hard pre-spawn refusal, never a recoverable compaction failure.
        if (isUncontainedBackendRefusal(err) || (err instanceof Error && err.name === 'AttemptSpawnFenceError')) {
          attemptRef.preSpawnRefusal = true;
          throw err;
        }
        compactionInvoked = true;
        effectiveSessionReuse = false;
        effectiveIsContinue = false;
        effectiveResumeSessionId = undefined;
        // Two different failures arrive here. Which one is decided ONCE, in the
        // compactor, and read here as a record — never re-derived from the message.
        const failure = compactionFailureRecord(err);
        // `detail` is the CLI's own account of the refusal, already bounded and
        // redacted by `boundedExcerpt`; without it this line named a phase and no
        // cause. The message, never `err` — a stack does not belong in this sink.
        phaseLogger(this.logger, inputs).warn(failure.warning, {
          phase: inputs.phase,
          iteration: inputs.iteration,
          detail: err instanceof Error ? err.message : 'unknown error'
        });
        await this.appendRequiredAudit({
          runId: inputs.runId,
          phase: inputs.phase,
          iteration: inputs.iteration,
          eventType: 'warning',
          payload: {
            ...this.pipelineMeta(inputs),
            reasonCode: failure.reasonCode
          },
          outcome: 'failure'
        });
      }
    }
    const reviewKind = inputs.phaseDef?.nativeReview;
    let reviewEvidence: NativeReviewEvidence | undefined;
    const reviewAttempt = { invoked: false };
    let rawTranscriptCapture: Awaited<ReturnType<RawTranscriptWriter['createInvocationCapture']>> | null = null;
    // FR-033 — one read per invocation (never cached), shared by both scans.
    const effectiveFatalSignatures =
      getEffectiveSignatures(this.options.fatalSignaturesAccessor?.readOperatorAdditions() ?? []);
    let raw: RawInvocationOutput;
    try {
      const invoke: BackendRunner['invoke'] = (invocation, capture) =>
        backendRunner.invoke({ ...invocation, ...policyRequestFields(inputs) }, capture);
      let request: InvocationRequest = {
        effectiveFatalSignatures,
        phase: inputs.phase,
        iteration: inputs.iteration,
        runId: inputs.runId,
        attemptId: attemptRef.attempt.attemptId,
        prompt,
        // The AUTHORED per-phase bound, not the workspace default. This line used
        // to read `inputs.timeoutMs` while four records claimed the phase value.
        timeoutMs: effectivePhaseTimeoutMs(inputs),
        ...(inputs.maxDurationMs !== undefined ? { maxDurationMs: inputs.maxDurationMs } : {}),
        cliPath: inputs.cliPath,
        cwd: inputs.cwd,
        env,
        ...(inputs.cancellationSignal !== undefined ? { cancellationSignal: inputs.cancellationSignal } : {}),
        // FR-R3-105 (FR-063) — the defensive half; a frozen plan can predate the bound.
        // Dropped, never rewritten; `contracts/argv-value.ts` states why. `effort` needs
        // no check: it is enum-closed at every validator.
        ...(isSafeArgvValue(authoredModel) ? { model: authoredModel } : {}),
        ...(inputs.phaseDef?.effort ? { effort: inputs.phaseDef.effort } : {}),
        ...(verboseDiagnostics ? { verboseDiagnostics } : {}),
        // Feature 032 — forward the controller's session-continuation
        // hint. The runner uses strict `=== true` to gate the `-c` /
        // `--resume` append.
        ...(effectiveIsContinue ? { isContinue: true } : {}),
        // Session reuse — forward the cost-optimization session reuse
        // hint. The runner uses the same `--resume` argv path.
        ...(effectiveSessionReuse ? { sessionReuse: true } : {}),
        // Session ID capture — forward the persisted session ID so the
        // runner uses `--resume <id>` instead of `-c`.
        ...(typeof effectiveResumeSessionId === 'string' ? { resumeSessionId: effectiveResumeSessionId } : {}),
        ...(typeof effectiveResumeSessionId === 'string' && inputs.resumeSessionCostUsd !== undefined ? { resumeSessionCostUsd: inputs.resumeSessionCostUsd } : {}),
        ...(ephemeralVendorSessions ? { ephemeralVendorSessions: true } : {}),
        // FR-R3-086 — without this the adapter never sees the declared set.
        ...capabilityRequestFields(inputs)
      };
      if (reviewKind !== undefined) {
        const reviewed = await collectNativeReview(reviewKind, effectiveRunnerKind, request, (reviewRequest) => {
          return invokeNativeReviewer(invoke, reviewRequest, effectiveRunnerKind, this.rawTranscript,
            inputs.rawTranscriptMode, (payload) => {
              reviewAttempt.invoked = true;
              return this.appendAudit(inputs, 'cli-invocation', 'info', payload);
            });
        });
        request = reviewed.request;
        reviewEvidence = reviewed.evidence;
      }
      await this.rawTranscript?.appendStart({
        runId: inputs.runId,
        phase: inputs.phase,
        iteration: inputs.iteration,
        prompt: request.prompt,
        ...(inputs.rawTranscriptMode !== undefined ? { mode: inputs.rawTranscriptMode } : {})
      });
      rawTranscriptCapture = await this.rawTranscript?.createInvocationCapture?.(
        inputs.runId, inputs.rawTranscriptMode
      ) ?? null;
      raw = await invoke(request, rawTranscriptCapture ?? undefined);
    } catch (err) {
      // Capability refusals are raised while argv is assembled before spawn;
      // spawn-admission refusals (`ContainmentAdmissionRefusedError`, subclass of
      // `UncontainedBackendRefusedError`) are raised before `SpawnGatedRunner`
      // spawns. Neither can have left a child when `reviewAttempt.invoked` is false.
      // By error type, not by position: see `AttemptRef` for what position got wrong.
      if (!reviewAttempt.invoked && !compactionInvoked && (isCapabilityRefusal(err) || isUncontainedBackendRefusal(err) || isFrozenSkillIntegrityError(err) || (err instanceof Error && err.name === 'AttemptSpawnFenceError' && (err as { postSpawn?: unknown }).postSpawn !== true))) attemptRef.preSpawnRefusal = true;
      await rawTranscriptCapture?.dispose();
      throw err;
    }

    // Feature 212 (FR-005) — the one place the envelope fact is read, at the one
    // point every arm below is downstream of. Raw here because `undefined` is a
    // backend that does not report the fact; `envelopeField` makes it a reading.
    attemptRef.sawTerminalResult = raw.sawTerminalResult;

    await this.appendAudit(inputs, 'cli-invocation', 'info', projectAuditPayload('cli-invocation', {
      runner: effectiveRunnerKind,
      operation: 'phase',
      permissionMode: raw.admissionDecision?.permissionMode ?? backendDescriptor.defaultAuditPermissionMode,
      attemptId: attemptRef.attempt.attemptId,
      continued: effectiveIsContinue,
      sessionReused: effectiveSessionReuse,
      ...(isSafeArgvValue(authoredModel) ? { modelId: authoredModel } : {}),
      ...(inputs.phaseDef?.effort ? { effortId: inputs.phaseDef.effort } : {}),
      diagnosticsEnabled: raw.diagnosticsCaptured === true,
      ...(raw.admissionDecision ? { executableTarget: raw.admissionDecision.executableTarget, containmentPosture: raw.admissionDecision.containmentPosture } : {})
    })).catch(async (err: unknown) => { await rawTranscriptCapture?.dispose(); throw err; });
    await this.rawTranscript?.appendEnd({
      runId: inputs.runId,
      stdout: raw.stdoutBuffer,
      stderr: raw.stderrBuffer,
      exitCode: raw.exitCode,
      killed: raw.killed,
      timedOut: raw.timedOut,
      ...(raw.deadlineExceeded === true ? { deadlineExceeded: true } : {}),
      capture: rawTranscriptCapture,
      ...(inputs.rawTranscriptMode !== undefined ? { mode: inputs.rawTranscriptMode } : {})
    });
    const unwrappedStream = unwrapStreamJson(raw.stdoutBuffer);

    // Feature 030 BUG-002 — parse up front so the timeout branch can tell a
    // completed-but-non-exiting run (clean stdout, FR-025) from an idle stall.
    const rateLimit = detectCreditError(raw.stdoutBuffer, raw.stderrBuffer, raw.exitCode);
    const parsedAudit = parseAuditLogBlock(unwrappedStream.textSource === 'raw-stream' ? '' : unwrappedStream.text);
    const audit = reviewKind !== undefined && reviewEvidence !== undefined
      ? await applyNativeReviewEvidence(parsedAudit, reviewKind, reviewEvidence, inputs.cwd)
      : parsedAudit;
    const stderrTail = typeof raw.stderrBuffer === 'string' ? raw.stderrBuffer : raw.stderrBuffer.getTrailingLines(100);
    const parsedResult = parseInvocation({
      stdout: unwrappedStream.text, rawStdout: raw.stdoutBuffer,
      stderr: stderrTail,
      exitCode: raw.exitCode,
      rateLimit,
      auditEntry: audit.entry,
      auditWarnings: audit.warnings,
      evidencePolicy: inputs.phaseDef?.evidencePolicy, // S12 — its first reader
      // FR-R3-096 — the provenance that decides whether `required` may withhold.
      // `phaseDef` here is the frozen pipeline snapshot (`phase-sequencer.ts`
      // resolves it from `run.pipeline.phases`), which is the only place the
      // origin is written, so a run started before this field simply passes
      // `undefined` and behaves exactly as it did.
      evidencePolicyDeclaredAt: inputs.phaseDef?.evidencePolicyDeclaredAt,
      region: audit.region, // FR-003 — bounds where a token may be read; see T25
      effectiveFatalSignatures,
      apiError: unwrappedStream.apiError,
      textSource: unwrappedStream.textSource, // FR-R4-F12 — tool-output text never advances
      turnEnd: raw, // FR-R3-198 — the two turn-end facts, and `killed`
      ...(raw.streamFatalMatch ? { streamFatalMatch: raw.streamFatalMatch } : {})
    });
    const { result, forceCancel, forceFailed } = applyPhaseTerminalReconciliation(
      failClosedOnTruncatedOutput(parsedResult, raw.stdoutBuffer.truncated || raw.stderrBuffer.truncated),
      raw
    );

    return finalizePhaseInvocation(
      {
        logger: this.logger,
        sidecarReader: this.sidecarReader,
        retryEvaluator: this.retryEvaluator,
        evidenceHealthDrain: this.options.evidenceHealthDrain,
        appendPhaseEnd: (outcome, payload) => this.appendPhaseEnd(attemptRef, inputs, outcome, payload),
        appendAudit: (eventType, outcome, payload) => this.appendAudit(inputs, eventType, outcome, payload),
        pipelineMeta: () => this.pipelineMeta(inputs),
        invocationMetricPayload: (invocationRaw, runnerKind) => this.invocationMetricPayload(invocationRaw, runnerKind, attemptRef.observedCliVersion ?? null),
        auditEvidenceFields: (entry) => this.auditEvidenceFields(entry),
        envelopeField: () => this.envelopeField(attemptRef)
      },
      {
        inputs,
        effectiveRunnerKind,
        raw,
        unwrappedText: unwrappedStream.text,
        stderrTail,
        auditEntry: audit.entry,
        result,
        forceCancel,
        forceFailed
      }
    );
  }

  private async compactSession(inputs: PhaseRunInputs, runner: BackendRunner, attemptId?: string): Promise<void> {
    await compactClaudeSession({
      runner,
      rawTranscript: this.rawTranscript,
      ...(inputs.rawTranscriptMode !== undefined ? { rawTranscriptMode: inputs.rawTranscriptMode } : {}),
      runId: inputs.runId,
      phase: inputs.phase,
      iteration: inputs.iteration,
      cliPath: inputs.cliPath,
      cwd: inputs.cwd,
      inheritProcessEnv: inputs.inheritProcessEnv,
      processEnvAllowlist: inputs.processEnvAllowlist,
      ...(inputs.cancellationSignal !== undefined ? { cancellationSignal: inputs.cancellationSignal } : {}),
      resumeSessionId: inputs.resumeSessionId!,
      logger: phaseLogger(this.logger, inputs),
      onCommand: () => this.appendAudit(inputs, 'cli-invocation', 'info', projectAuditPayload('cli-invocation', {
        runner: 'claude', operation: 'session-compaction', permissionMode: 'unrestricted',
        ...(attemptId !== undefined ? { attemptId } : {}),
        continued: false, sessionReused: true, modelId: COMPACTION_MODEL_ID, diagnosticsEnabled: false
      })).then(() => undefined)
    });
  }

  // Feature 010 FR-019/020/021: construct the absolute paths to the three
  // sibling diagnostic files under
  //   <cwd>/.schegent/sessions/<runId>/diagnostics/<pipelineId>/<phaseId>/iter-<N>/
  // Returns undefined when the operator has not opted in (FR-018 default).
  //
  // Feature 044 — delegate the actual path composition to
  // `composeVerboseDiagnosticPath`, which validates each path component
  // against `^[A-Za-z0-9._-]{1,128}$` and asserts the result does not
  // escape `<cwd>/.schegent/sessions/`. A rejected tuple silently
  // disables the verbose-diag opt-in for this invocation (one-shot
  // warning, no audit-pipeline impact). See specs/044-verbose-diag-path-defense.
  private buildVerboseTarget(inputs: PhaseRunInputs): VerboseDiagnosticTarget | undefined {
    if (!this.options.verboseAccessor) return undefined;
    if (!this.options.verboseAccessor.isVerboseDiagnosticsEnabled()) return undefined;
    // Feature 098 (T045, FR-034) — the Pipeline id is a directory name here, so
    // a substituted one would file a Run's diagnostics under a Pipeline that had
    // nothing to do with it. A path segment cannot be omitted; the whole opt-in
    // declines, as it already does for any path this method cannot trust.
    const pipelineId = inputs.pipelineId;
    if (pipelineId === undefined) return undefined;
    const phaseId = inputs.phaseDef?.id ?? inputs.phase;
    try {
      return composeVerboseDiagnosticPath({
        workspaceRoot: inputs.evidenceRoot ?? inputs.cwd,
        runId: inputs.runId,
        pipelineId,
        phaseId,
        iterationN: inputs.iteration
      });
    } catch (err) {
      phaseLogger(this.logger, inputs).warn('verbose-diagnostic-path-rejected', {
        pipelineId,
        phaseId,
        runId: inputs.runId,
        iteration: inputs.iteration,
        error: (err as Error).message
      });
      return undefined;
    }
  }

  private pipelineMeta(inputs: PhaseRunInputs): Record<string, unknown> {
    // Feature 074 — resolve effective runner kind for audit payloads.
    const effectiveRunnerKind = inputs.phaseDef?.runner
      ?? this.runnerRegistry?.getGlobalDefault()
      ?? DEFAULT_BACKEND;
    const meta: Record<string, unknown> = {
      ...(inputs.pipelineId === undefined ? {} : { pipelineId: inputs.pipelineId }),
      phaseId: inputs.phaseDef?.id ?? inputs.phase,
      runner: effectiveRunnerKind
    };
    if (inputs.phaseDef?.model) meta.model = inputs.phaseDef.model;
    if (inputs.phaseDef?.effort) meta.effort = inputs.phaseDef.effort;
    const authoredMetaTimeoutMs = authoredPhaseTimeoutMs(inputs.phaseDef);
    if (authoredMetaTimeoutMs !== undefined) meta.timeoutMs = authoredMetaTimeoutMs;
    return meta;
  }

  private invocationMetricPayload(
    raw: Pick<RawInvocationOutput, 'stdoutBuffer' | 'stderrBuffer' | 'durationMs' | 'exitCode' | 'sessionCostBaselineUsd' | 'streamPendingHighWaterBytes'>,
    backend: BackendRunnerKind, observedCliVersion: string | null = null
  ): Record<string, unknown> {
    const hasStreamPeak = Number.isFinite(raw.stdoutBuffer.highWaterRetainedBytes) && Number.isFinite(raw.stderrBuffer.highWaterRetainedBytes);
    return {
      durationMs: raw.durationMs,
      exitCode: raw.exitCode,
      ...(raw.stdoutBuffer.truncated ? { stdoutTruncated: true } : {}),
      ...(raw.stderrBuffer.truncated ? { stderrTruncated: true } : {}),
      ...(hasStreamPeak ? { streamHighWaterBytes: raw.stdoutBuffer.highWaterRetainedBytes + raw.stderrBuffer.highWaterRetainedBytes, streamObservedBytes: raw.stdoutBuffer.totalBytes + raw.stderrBuffer.totalBytes } : {}),
      ...(raw.streamPendingHighWaterBytes !== undefined && Number.isFinite(raw.streamPendingHighWaterBytes) ? { streamPendingHighWaterBytes: raw.streamPendingHighWaterBytes } : {}),
      ...(extractInvocationUsageMetrics(raw.stdoutBuffer, backend, raw.sessionCostBaselineUsd) ?? {}),
      ...(observedCliVersion === null ? {} : { cliVersion: observedCliVersion })
    };
  }

  // Feature 194 (FR-009, T019) — forwards to the `PhaseRetryEvaluator`
  // instance this runner owns. `RunDriver` holds only this `PhaseRunner`, not
  // the evaluator directly, so it calls here when `PostPhaseDecision.
  // evictStagnationTracker` is true. An omitted `phaseId` means the whole Run
  // (SC-007): its `drive()` returned, so no phase of it can be compared again.
  public evictStagnationTracker(runId: string, phaseId?: string): void {
    if (phaseId === undefined) this.retryEvaluator.evictRunStagnationTrackers(runId);
    else this.retryEvaluator.evictStagnationTracker(runId, phaseId);
  }

  // Feature 010 — FR-010 cap-exhaustion path. The controller calls this when
  // the transition decision is `halt(failed, cap_exhausted)` so the audit log
  // carries a terminal `phase-end` with `outcome: 'failure'` and `payload.cause:
  // 'cap_exhausted'` (see specs/010-pipeline-resilience/contracts/audit-events.md
  // §"phase-end — new payload.cause field"). The PhaseRunner already emitted
  // a success-shaped `phase-end` for the LLM-level outcome; this is the
  // controller-level addendum that records the cap-exhaustion verdict.
  //
  // This comment described the intended contract since feature 010, but the
  // literal below omitted `cause` until feature 194 (T005) added it — and
  // that alone was still not sufficient: `src/audit/audit-payload.ts`
  // `projectPhaseEnd()` is what decides what actually reaches `audit.log`,
  // and it had no `cause` field at all, so this function's payload literal
  // could be entirely correct and the persisted record would still lack the
  // field. Both are now fixed; see `projectPhaseEnd()`'s own docblock for why
  // the fix there is scoped to the literal `cap_exhausted` value rather than
  // a generic passthrough.
  public async appendCapExhaustedPhaseEnd(inputs: {
    runId: string;
    phase: Phase;
    iteration: number;
    pipelineId?: string;
    phaseDef?: PhaseDef;
  }): Promise<void> {
    const authoredTimeoutMs = authoredPhaseTimeoutMs(inputs.phaseDef);
    const payload: CapExhaustedPhaseEndPayload = {
      ...(inputs.pipelineId === undefined ? {} : { pipelineId: inputs.pipelineId }),
      phaseId: inputs.phaseDef?.id ?? inputs.phase,
      runner: inputs.phaseDef?.runner ?? this.runnerRegistry?.getGlobalDefault() ?? DEFAULT_BACKEND,
      outcome: 'failed',
      terminationReason: CAP_EXHAUSTED_TERMINATION_REASON,
      // The constant, not the literal: `projectPhaseEnd()` gates this field on
      // identity with it (`payload.cause === CAP_EXHAUSTED_CAUSE`), so a literal
      // here would couple the sole producer to the projection allowlist through
      // a string neither side checks. Changing the constant's value would
      // silently strip the field again — the Delta 1 defect this function's note
      // above describes. The same argument now applies one field up, which is
      // why `terminationReason` reads from a constant too (T1744).
      cause: CAP_EXHAUSTED_CAUSE,
      exitCode: null,
      ...(inputs.phaseDef?.model ? { model: inputs.phaseDef.model } : {}),
      ...(inputs.phaseDef?.effort ? { effort: inputs.phaseDef.effort } : {}),
      ...(authoredTimeoutMs === undefined ? {} : { timeoutMs: authoredTimeoutMs })
    };
    await this.appendRequiredAudit({
      runId: inputs.runId,
      phase: inputs.phase,
      iteration: inputs.iteration,
      eventType: 'phase-end',
      payload,
      outcome: 'failure'
    });
  }

  /**
   * Feature 212 (FR-003) — append a `phase-end` row AND claim the attempt it
   * closes, so the seam in `run()` knows this path already reported.
   *
   * The two halves are one call deliberately. Split apart, an arm that appended
   * and forgot to claim would produce a second terminal record from the seam —
   * and the pairing FR-002 asserts would be satisfied twice, which reads as an
   * ambiguity rather than as the gap it actually is.
   *
   * `attemptRef.attempt` is nullable so the arms need no null-guard of their
   * own: a run that reaches an arm always has one, and one that somehow does not
   * still writes its row.
   *
   * The whole ref rather than the attempt alone, because the envelope fact
   * belongs on every one of these rows and reaches them all from here — five
   * arms each remembering to spread it is five chances to forget.
   *
   * CLAIMED BEFORE THE APPEND, never after. The append is bounded for the caller
   * and a rejection does not mean the row was abandoned (`src/lib/io-barrier.ts`),
   * so claiming on success would leave the attempt open for a row already on its
   * way to disk — and the seam would then write a second terminal record for it.
   * `close()` orders itself the same way, for the same reason.
   */
  private async appendPhaseEnd(
    attemptRef: AttemptRef,
    inputs: PhaseRunInputs,
    outcome: 'success' | 'failure' | 'info',
    payload: Record<string, unknown>
  ): Promise<AuditEntry> {
    const attempt = attemptRef.attempt;
    attempt?.markClosedBy(null);
    const entry = await this.appendAudit(inputs, 'phase-end', outcome, {
      ...payload,
      ...this.envelopeField(attemptRef),
      ...(attempt ? { attemptId: attempt.attemptId } : {})
    });
    attempt?.recordTerminalEntryId(entry.id);
    return entry;
  }

  /**
   * Feature 212 (FR-014) — the envelope fact as a spreadable, OMITTED when
   * unknown. Never `{ resultEnvelope: undefined }`: on an audit payload the two
   * differ, and a present key reads as a value somebody reported.
   *
   * Derived HERE so the guard and the value it guards are one name on one line —
   * the only shape the gate checks; `ASSIGNMENT` in its test file says why.
   */
  private envelopeField(attemptRef: AttemptRef): { resultEnvelope?: 'received' | 'absent' } {
    const saw = attemptRef.sawTerminalResult;
    const resultEnvelope = saw === undefined ? undefined : saw ? 'received' : 'absent';
    return resultEnvelope !== undefined ? { resultEnvelope } : {};
  }

  /**
   * Feature 212 (FR-008, FR-009) — the phase's file and command evidence, or
   * NOTHING. There is no third option here and in particular `?? []` is not one.
   *
   * `auditBlockParsed()` in the phase-end projection decides whether to record
   * counts by asking whether any of these four values is an array. An empty
   * array is therefore not a neutral default: it is the evidence that the block
   * WAS read, and it makes the projection write `{created: 0, modified: 0,
   * deleted: 0}` and `omittedFileEvidenceCount: 0` for a phase nobody measured.
   * Every one of those fields is then a false statement — "demonstrably changed
   * nothing" where the truth is "killed before we could look".
   *
   * The distinction the feature turns on, one layer up from the projection:
   * absence says nobody looked, zero says somebody looked and found nothing.
   * Only a parsed block can say the second, so only a parsed block gets to
   * write the keys at all.
   */
  private auditEvidenceFields(entry: AuditEntryFields | null | undefined): {
    files_created?: string[];
    files_modified?: string[];
    files_deleted?: string[];
    commands_executed?: string[];
  } {
    return entry
      ? {
          files_created: entry.filesCreated,
          files_modified: entry.filesModified,
          files_deleted: entry.filesDeleted,
          commands_executed: entry.commandsExecuted
        }
      : {};
  }

  private async appendAudit(
    inputs: PhaseRunInputs,
    eventType:
      | 'phase-start'
      | 'phase-end'
      | 'cancel'
      | 'fatal-signature-matched'
      | 'auto-compact-override-applied'
      | CapabilityRefusalEventType // FR-R3-086; the contract owns this set
      | 'cli-invocation',
    outcome: 'success' | 'failure' | 'info',
    payload: Record<string, unknown>
  ): Promise<AuditEntry> {
    return this.appendRequiredAudit({
      runId: inputs.runId,
      phase: inputs.phase,
      iteration: inputs.iteration,
      eventType,
      payload,
      outcome
    });
  }

  private async appendRequiredAudit(
    entry: Omit<AuditEntry, 'id' | 'timestamp'>
  ): Promise<AuditEntry> {
    try {
      return await this.options.auditWriter.append(entry);
    } catch {
      phaseLogger(this.logger, entry).warn(
        `phase-runner: required audit evidence unavailable (${entry.eventType})`
      );
      throw new RequiredEvidenceUnavailableError(entry.eventType);
    }
  }
}
