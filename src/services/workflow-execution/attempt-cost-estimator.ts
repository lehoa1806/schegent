/**
 * Feature 350 (`FR-R10-08` `S02` — `H31`, `M118`) — Authoritative per-attempt USD
 * upper-bound cost estimator and `strict-usd` closure feasibility verifier.
 *
 * D6 invariants:
 * - Never invents a provider price table or token-to-USD exchange rate.
 * - Only USD-denominated backends (`spendDenominationOf(backend) === 'usd'`, i.e. `claude`)
 *   can yield `upperBoundQuality: 'verified'`; token-only backends (`codex`, `agy`) always
 *   return `upperBoundQuality: 'unavailable'`.
 * - Combines the `application`-scoped operator floor (`schegent.spend.strictAttemptUpperBoundUsd`)
 *   with an authored per-Phase `spendBoundUsd` strictly raise-only (`Math.max`): a workspace
 *   Phase can never lower the reserved bound below the operator's conservative floor.
 * - Exposes live host `schegent.spend.maxUsdPerRun` tightening via `readLiveHostCapMicrousd`.
 *
 * Zero `vscode` imports (docs/hard-rules.md rule 13).
 */

import { DEFAULT_BACKEND, type BackendRunnerKind } from '../../contracts/backend-kinds';
import { spendDenominationOf } from '../../contracts/backend-spend-denomination';
import type { PhaseDefinition } from '../../contracts/process-definitions';
import type { FrozenWorkflowClosure } from '../../contracts/run-request';
import type { WorkflowDefinition } from '../../contracts/workflow-definitions';
import type { ConnectedWorkflowRun } from '../../state/connected-workflow-run';
import type { CandidateBudgetPolicyEntry, CandidateSpecResolver } from './candidate-block-types';
import {
  createWorkflowRefusalOutcome,
  type WorkflowRefusalOutcome
} from './entry-point-wiring-census';

export type AttemptUpperBoundSource =
  | 'operator-floor'
  | 'phase-bound'
  | 'raised-phase-bound'
  | 'unsupported-denomination'
  | 'unconfigured';

export interface AttemptUpperBoundEstimate {
  readonly backend: BackendRunnerKind;
  readonly upperBoundMicrousd?: number | undefined;
  readonly upperBoundQuality: 'verified' | 'unavailable';
  readonly source: AttemptUpperBoundSource;
  readonly reason: string;
}

export interface AttemptCostEstimateInput {
  readonly backend: BackendRunnerKind;
  readonly phase?: Pick<PhaseDefinition, 'phaseId' | 'runner' | 'spendBoundUsd'> | undefined;
  readonly run?: ConnectedWorkflowRun | undefined;
  readonly workflow?: WorkflowDefinition | undefined;
  readonly candidateId?: string | undefined;
  readonly nodeId?: string | undefined;
}

export interface AttemptCostEstimator {
  estimateAttemptUpperBound(input: AttemptCostEstimateInput): AttemptUpperBoundEstimate;
  readLiveHostCapMicrousd?(): number | undefined;
}

export interface CreateAttemptCostEstimatorOptions {
  /** Machine-level (`application`-scoped) worst-case attempt upper bound in micro-USD. */
  readonly readOperatorFloorMicrousd?: (() => number | null | undefined) | undefined;
  /** Live host `schegent.spend.maxUsdPerRun` cap in micro-USD (tighten-only). */
  readonly readLiveHostCapMicrousd?: (() => number | null | undefined) | undefined;
}

function normalizePositiveMicrousd(value: number | null | undefined): number | undefined {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 10_000) {
    return undefined;
  }
  return value;
}

function phaseBoundMicrousdOf(
  phase: Pick<PhaseDefinition, 'spendBoundUsd'> | undefined
): number | undefined {
  const usd = phase?.spendBoundUsd;
  if (typeof usd !== 'number' || !Number.isFinite(usd) || usd < 0.01) {
    return undefined;
  }
  return Math.round(usd * 1_000_000);
}

export function createAttemptCostEstimator(
  options: CreateAttemptCostEstimatorOptions = {}
): AttemptCostEstimator {
  return Object.freeze({
    estimateAttemptUpperBound(input: AttemptCostEstimateInput): AttemptUpperBoundEstimate {
      const backend = input.backend;
      if (spendDenominationOf(backend) !== 'usd') {
        return Object.freeze({
          backend,
          upperBoundQuality: 'unavailable',
          source: 'unsupported-denomination',
          reason: `Backend '${backend}' reports tokens only and has no USD rate card under strict-usd (D6).`
        });
      }

      const operatorFloor = normalizePositiveMicrousd(options.readOperatorFloorMicrousd?.());
      const phaseBound = phaseBoundMicrousdOf(input.phase);

      if (operatorFloor !== undefined && phaseBound !== undefined) {
        const raised = phaseBound > operatorFloor;
        const effective = Math.max(operatorFloor, phaseBound);
        return Object.freeze({
          backend,
          upperBoundMicrousd: effective,
          upperBoundQuality: 'verified',
          source: raised ? 'raised-phase-bound' : 'operator-floor',
          reason: raised
            ? `Raised strict-USD reservation bound to Phase spendBoundUsd (${effective} micro-USD).`
            : `Reserved strict-USD operator floor (${effective} micro-USD).`
        });
      }

      if (operatorFloor !== undefined) {
        return Object.freeze({
          backend,
          upperBoundMicrousd: operatorFloor,
          upperBoundQuality: 'verified',
          source: 'operator-floor',
          reason: `Reserved strict-USD operator floor (${operatorFloor} micro-USD).`
        });
      }

      if (phaseBound !== undefined) {
        return Object.freeze({
          backend,
          upperBoundMicrousd: phaseBound,
          upperBoundQuality: 'verified',
          source: 'phase-bound',
          reason: `Reserved Phase spendBoundUsd (${phaseBound} micro-USD).`
        });
      }

      return Object.freeze({
        backend,
        upperBoundQuality: 'unavailable',
        source: 'unconfigured',
        reason:
          'No strict-USD attempt upper bound is configured (set schegent.spend.strictAttemptUpperBoundUsd or Phase spendBoundUsd).'
      });
    },

    readLiveHostCapMicrousd(): number | undefined {
      return normalizePositiveMicrousd(options.readLiveHostCapMicrousd?.());
    }
  });
}

/**
 * Compose an `AttemptCostEstimator` with an optional custom `CandidateSpecResolver`,
 * preserving any explicit `upperBound*` or quota fields returned by the custom resolver.
 */
export function buildCandidateSpecResolverFromEstimator(
  estimator: AttemptCostEstimator | undefined,
  fallback?: CandidateSpecResolver | undefined
): CandidateSpecResolver | undefined {
  if (estimator === undefined) return fallback;
  return (input): CandidateBudgetPolicyEntry | undefined => {
    const base = fallback?.(input);
    if (base?.upperBoundMicrousd !== undefined || base?.upperBoundQuality !== undefined) {
      return base;
    }
    const backend = input.phase.runner ?? DEFAULT_BACKEND;
    const estimate = estimator.estimateAttemptUpperBound({
      backend,
      phase: input.phase,
      run: input.run,
      workflow: input.workflow,
      candidateId: input.candidateId,
      nodeId: input.nodeId
    });
    return Object.freeze({
      ...(base ?? {}),
      ...(estimate.upperBoundMicrousd !== undefined
        ? { upperBoundMicrousd: estimate.upperBoundMicrousd }
        : {}),
      upperBoundQuality: estimate.upperBoundQuality
    });
  };
}

/**
 * Verify that a Workflow closure declaring `rootBudget.mode === 'strict-usd'` can
 * satisfy pre-dispatch reservations before admitting any attempt:
 * - Every candidate block must have at least one verified-USD candidate whose
 *   upper bound fits within the effective limit (frozen limit tightened by any live host cap).
 * - Every plain Phase node outside candidate blocks must have a verified-USD upper bound
 *   that fits within the effective limit (`M118`).
 */
export function verifyStrictClosureFeasibility(input: {
  readonly closure: FrozenWorkflowClosure;
  readonly estimator: AttemptCostEstimator;
  readonly defaultRunnerKind?: BackendRunnerKind | undefined;
  readonly rootExecutionId?: string | undefined;
  readonly invocationId?: string | undefined;
}): { readonly allowed: true } | { readonly allowed: false; readonly refusal: WorkflowRefusalOutcome } {
  const rootBudget = input.closure.rootBudget;
  if (rootBudget?.mode !== 'strict-usd') {
    return { allowed: true };
  }

  const liveCap = input.estimator.readLiveHostCapMicrousd?.();
  const effectiveLimit =
    liveCap !== undefined
      ? Math.min(rootBudget.limitMicrousd, liveCap)
      : rootBudget.limitMicrousd;
  const fallbackBackend = input.defaultRunnerKind ?? DEFAULT_BACKEND;

  for (const workflow of Object.values(input.closure.workflowsById)) {
    if (workflow.control?.kind === 'candidate-block') {
      let hasVerifiedCandidate = false;
      let hasFittingCandidate = false;
      let minVerifiedBound: number | undefined;
      for (const cand of workflow.control.candidates) {
        const node = workflow.nodes.find((n) => n.nodeId === cand.nodeId);
        const phase =
          node?.phaseId !== undefined ? input.closure.phasesById[node.phaseId] : undefined;
        if (phase === undefined) continue;
        const backend = phase.runner ?? fallbackBackend;
        const est = input.estimator.estimateAttemptUpperBound({
          backend,
          phase,
          workflow,
          candidateId: cand.candidateId,
          nodeId: cand.nodeId
        });
        if (est.upperBoundQuality === 'verified' && est.upperBoundMicrousd !== undefined) {
          hasVerifiedCandidate = true;
          minVerifiedBound =
            minVerifiedBound === undefined
              ? est.upperBoundMicrousd
              : Math.min(minVerifiedBound, est.upperBoundMicrousd);
          if (est.upperBoundMicrousd <= effectiveLimit) {
            hasFittingCandidate = true;
          }
        }
      }
      if (!hasVerifiedCandidate) {
        return {
          allowed: false,
          refusal: createWorkflowRefusalOutcome({
            category: 'unsupported-capability',
            reasonCode: 'strict-cost-unsupported',
            message:
              'This Workflow sets a strict-usd spend ceiling, but no candidate has a verified USD attempt upper bound configured (set schegent.spend.strictAttemptUpperBoundUsd or Phase spendBoundUsd for a USD-denominated backend).',
            rootExecutionId: input.rootExecutionId,
            invocationId: input.invocationId,
            attemptsConsumed: 0
          })
        };
      }
      if (!hasFittingCandidate) {
        return {
          allowed: false,
          refusal: createWorkflowRefusalOutcome({
            category: 'budget-exceeded',
            reasonCode: 'strict-usd-budget-exceeded',
            message: `Lowest verified candidate upper bound (${String(minVerifiedBound)} micro-USD) exceeds effective strict-usd limit (${effectiveLimit} micro-USD).`,
            rootExecutionId: input.rootExecutionId,
            invocationId: input.invocationId,
            attemptsConsumed: 0
          })
        };
      }
      continue;
    }

    for (const node of workflow.nodes) {
      const nodeKind = node.kind ?? (node.phaseId !== undefined ? 'phase' : 'workflow');
      if (nodeKind !== 'phase' || node.phaseId === undefined) continue;
      if (!Object.hasOwn(input.closure.phasesById, node.phaseId)) continue;
      const phase = input.closure.phasesById[node.phaseId];
      const backend = phase.runner ?? fallbackBackend;
      const est = input.estimator.estimateAttemptUpperBound({
        backend,
        phase,
        workflow,
        nodeId: node.nodeId
      });
      if (est.upperBoundQuality !== 'verified' || est.upperBoundMicrousd === undefined) {
        return {
          allowed: false,
          refusal: createWorkflowRefusalOutcome({
            category: 'unsupported-capability',
            reasonCode: 'strict-cost-unsupported',
            message: `Phase '${phase.phaseId}' (${backend}) cannot verify a strict-usd attempt upper bound: ${est.reason}`,
            rootExecutionId: input.rootExecutionId,
            invocationId: input.invocationId,
            attemptsConsumed: 0
          })
        };
      }
      if (est.upperBoundMicrousd > effectiveLimit) {
        return {
          allowed: false,
          refusal: createWorkflowRefusalOutcome({
            category: 'budget-exceeded',
            reasonCode: 'strict-usd-budget-exceeded',
            message: `Phase '${phase.phaseId}' upper bound (${est.upperBoundMicrousd} micro-USD) exceeds effective strict-usd limit (${effectiveLimit} micro-USD).`,
            rootExecutionId: input.rootExecutionId,
            invocationId: input.invocationId,
            attemptsConsumed: 0
          })
        };
      }
    }
  }

  return { allowed: true };
}

/**
 * Post-Wave-7 (`H32` / `S02`) — Resolves the candidate slot's frozen `PhaseDefinition`
 * from `ConnectedWorkflowRun.frozenClosure` before estimating its USD upper bound so
 * command-time legality (`try-now`, `redirectLegacyRetryPhase`, and control projections)
 * honors per-Phase `spendBoundUsd` identically to desktop snapshot projections.
 */
export function createClosureAwareCandidateCostEstimator(
  estimator: AttemptCostEstimator,
  readConnectedRun: (connectedRunId: string) => ConnectedWorkflowRun | null | undefined
): (
  slot: {
    readonly backend: BackendRunnerKind;
    readonly candidateId: string;
    readonly nodeId: string;
  },
  frame: { readonly workflowId: string },
  root?: { readonly connectedRunId: string; readonly ledgerRunId?: string }
) => AttemptUpperBoundEstimate {
  return (slot, frame, root) => {
    const run =
      root !== undefined
        ? (readConnectedRun(root.connectedRunId) ??
          (root.ledgerRunId !== undefined ? readConnectedRun(root.ledgerRunId) : undefined)) ??
          undefined
        : undefined;
    const workflow = run?.frozenClosure?.workflowsById[frame.workflowId];
    const node = workflow?.nodes.find((n) => n.nodeId === slot.nodeId);
    const phase =
      node?.phaseId !== undefined &&
      run?.frozenClosure !== undefined &&
      Object.hasOwn(run.frozenClosure.phasesById, node.phaseId)
        ? run.frozenClosure.phasesById[node.phaseId]
        : undefined;
    return estimator.estimateAttemptUpperBound({
      backend: slot.backend,
      ...(phase !== undefined ? { phase } : {}),
      ...(run !== undefined ? { run } : {}),
      ...(workflow !== undefined ? { workflow } : {}),
      candidateId: slot.candidateId,
      nodeId: slot.nodeId
    });
  };
}
