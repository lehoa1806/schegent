/**
 * Feature 034 Item 047 (completion) — extracted next-phase decision logic.
 *
 * Pure module. No `vscode` import. No I/O. No state mutation. Given a
 * `WorkflowRun` + phase output + iteration cap, the sequencer returns a
 * typed decision union the controller acts on.
 *
 * Wraps `transition()` from ./phase with run-state awareness:
 *   - `phaseOverrides`         (skipped / disabled / removed pre-dispatch)
 *   - `phaseBreakpoints`       (consumed-by-fire after runner returns
 *                               outcome === 'paused-at-breakpoint')
 *   - delayed-retry cause      (rate_limit / transient_error)
 *   - verify-phase non-clean   (bugfix-verify-pre / bugfix-verify-post)
 *   - manual-pause-mid-run     (latest persisted run has manualPauseAt set)
 *
 * The controller still owns:
 *   - State persistence (`persistTransition`)
 *   - Audit emissions (`appendPhaseControlAudit`, `appendBreakpointAudit`)
 *   - Status bar updates
 *   - Queue mutations (`cascadedPause`, `pause`, `setQueuePausedState`, `finish`)
 *   - Aggressive-pause kill ordering (CLAUDE.md 033 FR-001)
 *   - Single `-c` append site (CLAUDE.md 032 FR-001)
 *   - `IsContinueGate` arm/consume (CLAUDE.md 032; see ./is-continue-gate)
 *
 * CLAUDE.md hard rules preserved:
 *   - The verify-phase pause keeps `currentPhase` unchanged so resume
 *     re-invokes the failing verify phase (026 FR-016).
 *   - The breakpoint-consumed phase is filtered out of `phaseBreakpoints`
 *     and stashed in `resumeTargetPhaseId` (028 T036).
 *   - The pause-cause pair invariant (017/028) — both `manualPauseAt` /
 *     `manualPauseCause` set together — is upheld by the caller writing
 *     both fields when acting on `pause-breakpoint` or `pause-manual`.
 *   - The retry-pair invariant (011) — both `pendingRetryAt` /
 *     `pendingRetryCause` set together — is upheld by `RetryHandler`.
 *     The sequencer only classifies the cause; it never writes the run.
 */

import type {
  PhaseOverride,
  PhaseResult,
  WorkflowRun
} from '../state/workflow-run';
import type { PhaseDef } from '../config/pipeline-config';
import {
  resolvePhaseIndex,
  transition,
  INCOMPLETE_TURN_UNRESOLVED_CAUSE,
  JUDGED_METRICS_UNCHANGED_CAUSE,
  LAST_PHASE_ISSUES_REMAIN_CAUSE,
  type TransitionResult
} from './phase';
import { resolveRetryCapOutcome } from '../contracts/retry-cap-outcome';
import type { PhaseRunOutput } from './phase-runner';
import { toDelayedRetryCause } from './rate-limit-backoff';
import { CAP_EXHAUSTED_CAUSE } from '../audit/audit-payload';
import { failureCauseOf, type SequencerFailureCause } from './fail-decision-cause';

/** Pre-dispatch decision: skip the current phase or invoke the runner. */
export type PrePhaseDecision =
  | {
      readonly kind: 'skip-phase';
      readonly override: PhaseOverride;
      readonly skippedResult: PhaseResult;
      readonly transition: TransitionResult;
    }
  | {
      readonly kind: 'invoke';
      readonly iteration: number;
      readonly activePhaseDef: PhaseDef | undefined;
    };

/**
 * Post-dispatch decision: what the controller does with the runner's output.
 *
 * Feature 194 (FR-009) — every arm carries `evictStagnationTracker`, and every
 * arm but `advance-or-loop` types it as the literal `true` rather than
 * `boolean`. The field was `boolean` throughout, which made `false` as
 * type-valid as `true` on seven arms that have exactly one correct value: the
 * compiler could not tell a copied-and-not-adjusted arm from a considered one,
 * and a wrongly-`false` arm leaks a stagnation count into the next phase to
 * enter, where it would be compared against figures it never described. The
 * literal types put that mistake in reach of `tsc` instead of a reviewer.
 */
export type PostPhaseDecision =
  | {
      readonly kind: 'pause-breakpoint';
      readonly consumedPhaseId: string;
      readonly warnings: readonly string[];
      readonly evictStagnationTracker: true;
    }
  | {
      readonly kind: 'pause-delayed-retry';
      readonly cause: 'rate_limit' | 'transient_error';
      // Feature 066 — pre-normalization cause string (e.g.,
      // `'out-of-credits'`). Threaded through to `backoffForCause` so
      // the past-timestamp guard can fire on hard-cap quotas.
      readonly originalCause: string | undefined;
      readonly resetsAtMs: number | null;
      readonly rateLimitMessage: string | null;
      readonly phaseResult: PhaseResult;
      readonly warnings: readonly string[];
      readonly evictStagnationTracker: true;
    }
  | {
      readonly kind: 'pause-rate-limit';
      readonly cause: string;
      readonly phaseResult: PhaseResult;
      readonly warnings: readonly string[];
      readonly evictStagnationTracker: true;
    }
  | {
      readonly kind: 'fail';
      readonly phaseResult: PhaseResult;
      readonly baseMessage: string;
      readonly decisionCause: string | undefined;
      readonly fatalCause: string | undefined;
      readonly capExhausted: boolean;
      /**
       * FR-R4-F14 (V3) — the one closed code for this failure, chosen here from closed facts only.
       * The driver writes it on the Run in the same write that makes the Run `failed`.
       */
      readonly failureCause: SequencerFailureCause;
      /**
       * FR-R4-F14 (FR-014) — the count of consecutive unchanged retry-condition comparisons, passed
       * through when the runner measured one, so the cap notice states the number the cap warning
       * does. Absent when the phase has no retry condition or the count was not measured.
       */
      readonly stalledCount?: number;
      readonly warnings: readonly string[];
      readonly evictStagnationTracker: true;
    }
  | {
      readonly kind: 'pause-verify';
      readonly phaseResult: PhaseResult;
      readonly warnings: readonly string[];
      readonly evictStagnationTracker: true;
    }
  | {
      readonly kind: 'pause-manual';
      readonly phaseResult: PhaseResult;
      readonly transition: TransitionResult;
      readonly warnings: readonly string[];
      readonly evictStagnationTracker: true;
    }
  | {
      readonly kind: 'advance-or-loop';
      readonly phaseResult: PhaseResult;
      readonly transition: TransitionResult;
      readonly warnings: readonly string[];
      // Feature 194 (FR-009, SC-007) — true for an 'advance' transition,
      // false for a 'loop' transition. A loop is the one PostPhaseDecision
      // outcome where the in-progress stagnation comparison must survive to
      // the next iteration; every other kind ends this phase's current loop
      // (or never had one), so the tracker entry for it has nothing left to
      // compare against and must not outlive the phase that populated it. This
      // is the one arm whose value is computed, so it is the one arm typed
      // `boolean`; see the union head for why the others are not.
      readonly evictStagnationTracker: boolean;
    }
  | {
      readonly kind: 'break-unexpected';
      readonly phaseResult: PhaseResult;
      readonly transition: TransitionResult;
      readonly warnings: readonly string[];
      readonly evictStagnationTracker: true;
    };

export interface PrePhaseInputs {
  readonly run: WorkflowRun;
  readonly iterationCap: number;
  readonly now: number;
}

export interface PostPhaseInputs {
  readonly run: WorkflowRun;
  readonly output: PhaseRunOutput;
  readonly iteration: number;
  readonly iterationCap: number;
  readonly activePhaseDef: PhaseDef | undefined;
  /**
   * `manualPauseAt` as persisted AFTER the runner returned, for **this** Run.
   * Lets the sequencer detect a manual pause that landed mid-run (the operator
   * toggled it while the CLI was executing). `null` when no pause is recorded
   * or the snapshot could not be read, in which case the check is skipped.
   *
   * Feature 093 (T040) — was `latestRun: WorkflowRun | null`, carrying an
   * `id !== run.id` guard here because the caller read the single ambient Run
   * slot and could hand over a *different* Run's snapshot. `RunDriver`
   * now resolves the snapshot by the Run's own identity, so the guard had
   * nothing left to catch. Narrowing the parameter to the one field the
   * sequencer reads is what removes the comparison rather than merely deleting
   * it: a foreign Run's pause timestamp is no longer something this signature
   * can express.
   */
  readonly latestManualPauseAt: number | null;
  readonly now: number;
  /**
   * Workspace default for `PhaseDef.forceContinueOnRetryCap`, resolved by the
   * caller per phase invocation rather than held here, so a mid-run settings
   * change takes effect on the next phase instead of the next window.
   */
  readonly forceContinueOnRetryCapDefault?: boolean;
  /**
   * FR-R4-F17 (contract D4.1) — the unchanged-comparison bound, read by the caller at this decision
   * for the same reason as the default above, and passed to `transition()` unchanged. Only this
   * decision reads it: the optional-failure and pre-phase decisions return before any retry condition
   * is consulted.
   */
  readonly maxUnchangedComparisons?: number;
  /**
   * FR-R5-F30 (SPEC-08, D5) — when true, suppresses inner delayed-retry pause
   * classification so the Candidate block coordinator owns retry/fallback decisions.
   */
  readonly blockOwnedRetry?: boolean;
}

export interface OptionalTerminalFailureInputs {
  readonly run: WorkflowRun;
  readonly phaseResult: PhaseResult;
  readonly phaseDef: PhaseDef;
  readonly iterationCap: number;
}

/**
 * Verify-phase ids that pause on a non-clean outcome instead of advancing.
 * Feature 026 FR-016: the bugfix verify phases keep `currentPhase`
 * unchanged so the next resume re-invokes the failing verify phase.
 */
const VERIFY_PHASE_IDS: ReadonlySet<string> = new Set([
  'bugfix-verify-pre',
  'bugfix-verify-post'
]);

/**
 * FR-R3-199 — the failure message for `LAST_PHASE_ISSUES_REMAIN_CAUSE`. The
 * operator reads it in the notice after "Schegent: <phase> failed — ".
 */
const LAST_PHASE_ISSUES_REMAIN_MESSAGE = 'the last phase reported remaining issues';

/**
 * FR-R3-198 — the failure message for `INCOMPLETE_TURN_UNRESOLVED_CAUSE`, read in
 * the same notice.
 */
const INCOMPLETE_TURN_UNRESOLVED_MESSAGE =
  'the phase ended its turn unfinished, and immediate resumes did not finish it';

/**
 * FR-R4-F17 (D4.2) — the failure message for `JUDGED_METRICS_UNCHANGED_CAUSE`. Fixed host text: without
 * an arm of its own, the failed row's last error would fall through to the runner's warning text.
 */
export const JUDGED_METRICS_UNCHANGED_MESSAGE = 'judged metrics unchanged before the iteration cap';

export class PhaseSequencer {
  public isVerificationPhase(phaseId: string): boolean {
    return VERIFY_PHASE_IDS.has(phaseId);
  }

  public decideAfterOptionalTerminalFailure(
    inputs: OptionalTerminalFailureInputs
  ): Extract<TransitionResult, { kind: 'advance' }> {
    if (inputs.phaseDef.isRequired !== false) {
      throw new Error('optional terminal continuation requires isRequired === false');
    }
    if (inputs.phaseResult.result !== 'failed' && inputs.phaseResult.result !== 'timeout') {
      throw new Error('optional terminal continuation requires failed or timeout result');
    }
    const decision = transition({
      phase: inputs.phaseResult.phase,
      ...(inputs.run.currentPhaseIndex !== undefined
        ? { phaseIndex: inputs.run.currentPhaseIndex }
        : {}),
      outcome: inputs.phaseResult.result,
      iteration: inputs.phaseResult.iteration,
      iterationCap: inputs.iterationCap,
      ...(inputs.run.pipeline !== undefined ? { pipeline: inputs.run.pipeline } : {}),
      phaseDef: inputs.phaseDef
    });
    if (decision.kind !== 'advance') {
      throw new Error('optional terminal continuation did not advance');
    }
    return decision;
  }

  /**
   * Pre-dispatch decision: consult `phaseOverrides` for the current phase.
   * Returns `'skip-phase'` with a synthetic skipped `PhaseResult` plus the
   * pre-computed `transition()` if an override exists; otherwise `'invoke'`
   * with the resolved iteration + active phase def.
   */
  decideBeforePhase(inputs: PrePhaseInputs): PrePhaseDecision {
    const { run, iterationCap, now } = inputs;
    const phaseOverride = run.phaseOverrides.find(
      (override) => override.phaseId === run.currentPhase
    );
    if (phaseOverride) {
      const skippedResult: PhaseResult = {
        phase: run.currentPhase,
        iteration: run.currentIteration === 0 ? 1 : run.currentIteration,
        startedAt: now,
        endedAt: now,
        result: 'skipped',
        terminationReason: 'cancel',
        exitCode: null,
        stdoutSummary: '',
        stderrSummary: '',
        auditEntryId: null
      };
      const decision = transition({
        phase: run.currentPhase,
        ...(run.currentPhaseIndex !== undefined ? { phaseIndex: run.currentPhaseIndex } : {}),
        outcome: 'skipped',
        iteration: skippedResult.iteration,
        iterationCap,
        ...(run.pipeline !== undefined ? { pipeline: run.pipeline } : {})
      });
      return {
        kind: 'skip-phase',
        override: phaseOverride,
        skippedResult,
        transition: decision
      };
    }
    const iteration = run.currentIteration === 0 ? 1 : run.currentIteration;
    const activeIdx = resolvePhaseIndex(run.currentPhase, run.pipeline, run.currentPhaseIndex);
    const activePhaseDef = activeIdx >= 0 ? run.pipeline?.phases.at(activeIdx) : undefined;
    return { kind: 'invoke', iteration, activePhaseDef };
  }

  /**
   * FR-R4-F17 (S6.3) — the retry settings `decideAfterPhase` takes, read now from the caller's live
   * readers and held nowhere: a setting changed mid-loop reaches the next decision (FR-003, S6.5). An
   * absent reader means the pre-existing behavior: continue-on-cap off, and the unchanged-comparison
   * bound off. It sits here, not in the driver, to keep `run-driver.ts` under its tight ceiling.
   */
  public liveRetryPolicyOf(readers: {
    readonly getForceContinueOnRetryCap?: () => boolean;
    readonly getMaxUnchangedComparisons?: () => number;
  }): Required<Pick<PostPhaseInputs, 'forceContinueOnRetryCapDefault' | 'maxUnchangedComparisons'>> {
    return {
      forceContinueOnRetryCapDefault: readers.getForceContinueOnRetryCap?.() ?? false,
      maxUnchangedComparisons: readers.getMaxUnchangedComparisons?.() ?? 0
    };
  }

  /**
   * Post-dispatch decision: classify the runner's output into a typed
   * next-action. The controller acts on the decision (persistence, audit,
   * queue, lock retain). The sequencer never mutates run state.
   */
  decideAfterPhase(inputs: PostPhaseInputs): PostPhaseDecision {
    const {
      run,
      output,
      iteration,
      iterationCap,
      activePhaseDef,
      latestManualPauseAt,
      now,
      forceContinueOnRetryCapDefault,
      maxUnchangedComparisons
    } = inputs;

    if (output.outcome === 'paused-at-breakpoint') {
      return {
        kind: 'pause-breakpoint',
        consumedPhaseId: run.currentPhase,
        warnings: output.warnings,
        evictStagnationTracker: true
      };
    }

    const phaseResult: PhaseResult = {
      phase: run.currentPhase,
      iteration,
      startedAt: now,
      endedAt: now,
      result: output.outcome,
      terminationReason: output.terminationReason,
      exitCode: output.exitCode,
      stdoutSummary: output.stdoutSummary,
      stderrSummary: output.stderrSummary,
      auditEntryId: output.auditEntryId,
      // Feature 212 (FR-006) — carried, not recomputed, and OMITTED when the
      // runner reported nothing. A key present with `undefined` would serialize
      // away anyway, but it reads as a field somebody answered; see FR-014.
      ...(output.resultEnvelope !== undefined
        ? { resultEnvelope: output.resultEnvelope }
        : {})
    };

    const auditMetrics =
      output.result.kind !== 'malformed' ? output.result.auditEntry?.metrics : undefined;
    const decision = transition({
      phase: run.currentPhase,
      ...(run.currentPhaseIndex !== undefined ? { phaseIndex: run.currentPhaseIndex } : {}),
      outcome: output.outcome,
      iteration,
      iterationCap,
      ...(run.pipeline !== undefined ? { pipeline: run.pipeline } : {}),
      ...(activePhaseDef !== undefined ? { phaseDef: activePhaseDef } : {}),
      ...(auditMetrics ? { metrics: auditMetrics } : {}),
      // FR-R3-157 (contract C1, FR-007) — resolved HERE, at the one call site that
      // holds both ingredients, and passed to `transition()` already decided.
      // `resolveRetryCapOutcome` is the only reader of the deprecated boolean in
      // the product; `transition()` now switches on the answer and derives nothing.
      capOutcome: resolveRetryCapOutcome(
        activePhaseDef ?? undefined,
        forceContinueOnRetryCapDefault
      ),
      // Feature 194 (FR-010, C3.3) — the same count `PhaseRetryEvaluator`
      // computed for this iteration's `phase.retry_evaluated` record, so the
      // cap warning renders the identical number rather than a second
      // computation of it.
      ...(output.stalledCount !== undefined ? { stalledCount: output.stalledCount } : {}),
      // FR-R4-F17 (D4.1) — absent when the caller read none, which `transition()` reads as off.
      ...(maxUnchangedComparisons !== undefined ? { maxUnchangedComparisons } : {}),
      ...(inputs.blockOwnedRetry === true ? { blockOwnedRetry: true } : {})
    });
    const warnings = [...output.warnings, ...decision.warnings];

    if (decision.kind === 'halt' && decision.status === 'paused') {
      const retryCause = toDelayedRetryCause(decision.cause);
      if (retryCause !== null) {
        const resetsAtMs =
          output.result.kind === 'rate_limited' ? output.result.resetsAtMs ?? null : null;
        const rateLimitMessage =
          output.result.kind === 'rate_limited'
            ? output.result.rateLimitMessage ?? null
            : null;
        const originalCause =
          output.result.kind === 'rate_limited' ? output.result.cause : decision.cause;
        return {
          kind: 'pause-delayed-retry',
          cause: retryCause,
          originalCause,
          resetsAtMs,
          rateLimitMessage,
          phaseResult,
          warnings,
          // Feature 194 (FR-009, data-model.md §4) — a pause always evicts,
          // rate-limit/transient-error included: the Session 2026-09-03
          // clarification is explicit that the count restarts after ANY
          // resume, understating rather than risking an overstate.
          evictStagnationTracker: true
        };
      }
      const cause =
        output.result.kind === 'rate_limited' ? output.result.cause : 'rate-limit';
      return {
        kind: 'pause-rate-limit',
        cause,
        phaseResult,
        warnings,
        evictStagnationTracker: true
      };
    }

    // FR-R3-199 — `transition()` fails a required last phase that ends with issues
    // outstanding, and the bugfix pipeline ends on a verify phase. The verify pause
    // keeps the Run resumable on that phase (026 FR-016), so it keeps precedence.
    if (
      decision.kind === 'halt' &&
      decision.cause === LAST_PHASE_ISSUES_REMAIN_CAUSE &&
      VERIFY_PHASE_IDS.has(run.currentPhase)
    ) {
      return { kind: 'pause-verify', phaseResult, warnings, evictStagnationTracker: true };
    }

    if (decision.kind === 'halt' && decision.status === 'failed') {
      const fatalCause =
        output.result.kind === 'malformed' ? output.result.fatalCause : undefined;
      const baseMessage =
        decision.cause === CAP_EXHAUSTED_CAUSE
          ? CAP_EXHAUSTED_CAUSE
          : decision.cause === LAST_PHASE_ISSUES_REMAIN_CAUSE
            ? LAST_PHASE_ISSUES_REMAIN_MESSAGE
            : decision.cause === INCOMPLETE_TURN_UNRESOLVED_CAUSE
              ? INCOMPLETE_TURN_UNRESOLVED_MESSAGE
              : decision.cause === JUDGED_METRICS_UNCHANGED_CAUSE
                ? JUDGED_METRICS_UNCHANGED_MESSAGE
                : fatalCause ?? (output.warnings.join('; ').slice(0, 240) || 'phase failed');
      return {
        kind: 'fail',
        phaseResult,
        baseMessage,
        decisionCause: decision.cause,
        fatalCause,
        capExhausted: decision.cause === CAP_EXHAUSTED_CAUSE,
        failureCause: failureCauseOf({
          decisionCause: decision.cause,
          fatalMatched: fatalCause !== undefined,
          outcome: output.outcome,
          terminationReason: output.terminationReason
        }),
        ...(output.stalledCount !== undefined ? { stalledCount: output.stalledCount } : {}),
        warnings,
        evictStagnationTracker: true
      };
    }

    if (VERIFY_PHASE_IDS.has(run.currentPhase) && output.outcome !== 'clean') {
      return { kind: 'pause-verify', phaseResult, warnings, evictStagnationTracker: true };
    }

    if (decision.kind !== 'advance' && decision.kind !== 'loop') {
      return {
        kind: 'break-unexpected',
        phaseResult,
        transition: decision,
        warnings,
        evictStagnationTracker: true
      };
    }

    if (latestManualPauseAt !== null) {
      return {
        kind: 'pause-manual',
        phaseResult,
        transition: decision,
        warnings,
        evictStagnationTracker: true
      };
    }

    // Feature 194 (FR-009, SC-007) — evict on advance (this phase's loop, if
    // any, is over); do not evict on loop (the same comparison continues).
    return {
      kind: 'advance-or-loop',
      phaseResult,
      transition: decision,
      warnings,
      evictStagnationTracker: decision.kind === 'advance'
    };
  }
}

/**
 * Filter the consumed override out of the run's override list when the
 * action is `'skipped'`. `'disabled'` and `'removed'` overrides survive
 * to subsequent dispatches (the operator's intent persists until the
 * phase is re-enabled). Pure helper kept here so the controller's skip
 * branch shrinks to a single call.
 */
export function nextOverridesAfterSkip(
  run: WorkflowRun,
  consumed: PhaseOverride
): PhaseOverride[] {
  if (consumed.action !== 'skipped') return run.phaseOverrides;
  return run.phaseOverrides.filter(
    (override) => override.phaseId !== consumed.phaseId
  );
}
