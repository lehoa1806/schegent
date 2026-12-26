/**
 * FR-R8-01 — Cohesive helper functions factored out of
 * `production-workflow-composition.ts` so the composition root remains concise
 * and under the 1,000-line size-gate entry condition. Zero `vscode` imports.
 */

import type { ControlClockPort, ControlLedgerErrorCode, ExecutionFence } from '../../contracts/control-ledger';
import type { BackendRunnerKind } from '../../contracts/backend-kinds';
import type { DecisionFieldValue, ResultContract } from '../../contracts/decision-results';
import { isBackendRunnerKind } from '../../contracts/backend-kinds';
import { spendDenominationOf } from '../../contracts/backend-spend-denomination';
import type { PhaseDefinition } from '../../contracts/process-definitions';
import type { ResolvedPortValue } from '../../contracts/run-request';
import type { RunOutputRecord } from '../../contracts/run-results';
import type {
  BackendCapabilityAssessment,
  BackendCapabilityName
} from './entry-point-wiring-census';
import {
  verifyStrictClosureFeasibility,
  type AttemptCostEstimator
} from './attempt-cost-estimator';
import {
  DEFAULT_ROOT_MAX_PHASE_ATTEMPTS,
  WORKFLOW_CONTROL_SCHEMA_VERSION,
  type RootControlBudget
} from '../../contracts/workflow-controls';
import type { WorkflowNodeTerminalStatus } from '../../contracts/workflow-definitions';
import type { ConnectedWorkflowRun } from '../../state/connected-workflow-run';
import type { Memento } from '../../state/workspace-state';
import type {
  CanonicalBackendDiagnosticInput,
  HostControlReason,
  ResultOperator
} from '../result-operator';
import type { ControlLedgerBackingStore, ControlLedgerStore } from './control-ledger-store';
import {
  createWorkflowRefusalOutcome,
  type CutoverAuthorityGuard,
  type DurableArtifactHandoverSeam,
  type WorkflowRefusalOutcome
} from './entry-point-wiring-census';
import type { PhaseHandoffCoordinator } from '../phase-context/phase-handoff-coordinator';
import type { ConnectedRunWriter } from './connected-run-writer';

export async function recordProductionAvailabilityWakeup(deps: {
  readonly ledgerStore: ControlLedgerStore;
  readonly clock: ControlClockPort;
  readonly hostEpoch: string;
  readonly onScheduleQueueWakeup?: ((queueId?: string) => void | Promise<void>) | undefined;
}, input: {
  readonly quotaId: string;
  readonly backend: BackendRunnerKind;
  readonly ready: boolean;
  readonly capacity?: number | undefined;
  readonly resetAtWallMs?: number | undefined;
  readonly queueId?: string | undefined;
}): Promise<{ readonly observationRecorded: boolean; readonly schedulerNotified: boolean; readonly spawnedDirectly: false }> {
  const nowWallMs = deps.clock.nowWallMs();
  const nowMonotonicMs = deps.clock.nowMonotonicMs();
  const mutated = await deps.ledgerStore.mutate({}, ({ ledger }) => ({
    commit: true,
    plan: {
      nextLedger: {
        ...ledger,
        quotaObservations: {
          ...ledger.quotaObservations,
          [input.quotaId]: {
            quotaKey: input.quotaId,
            observationId: input.quotaId,
            quotaId: input.quotaId,
            generation: 1,
            backend: input.backend,
            status: input.ready ? 'ready' : 'cooldown-unknown',
            source: 'qualified-status',
            observedAt: nowWallMs,
            observedMonotonicAt: nowMonotonicMs,
            hostEpoch: deps.hostEpoch,
            pollIndex: 0,
            capacity: input.capacity ?? 1,
            checkAttempts: 1,
            ...(input.resetAtWallMs !== undefined ? { resetAt: input.resetAtWallMs } : {})
          }
        }
      },
      result: true
    }
  }));

  let schedulerNotified = false;
  if (mutated.ok && input.ready) {
    await deps.onScheduleQueueWakeup?.(input.queueId);
    schedulerNotified = true;
  }

  return Object.freeze({
    observationRecorded: mutated.ok,
    schedulerNotified,
    spawnedDirectly: false as const
  });
}

/**
 * FR-R8-04 (`04-02`) — Mandatory live collaborator contract for desktop host
 * composition (`src/activation/sqlite-cutover-wiring.ts`). Omitting any required
 * live ownership, trust, handoff, or post-cutover authority dependency fails
 * TypeScript compilation rather than silently falling back to an in-memory or
 * permissive default.
 */
export interface RequiredDesktopWorkflowCollaborators {
  readonly store: ControlLedgerBackingStore;
  readonly workspaceRoot: string;
  readonly isWorkspaceTrusted: () => boolean;
  readonly resolveExecutionFence: (run: ConnectedWorkflowRun, queueId: string) => ExecutionFence;
  readonly verifyLiveFence: (
    fence: ExecutionFence,
    context: { readonly rootRunId: string; readonly queueId: string }
  ) => Promise<boolean> | boolean;
  readonly isLocalFenceCurrent: (
    fence: ExecutionFence,
    context: { readonly rootRunId: string; readonly queueId: string }
  ) => boolean;
  readonly durableHandoffSeam: DurableArtifactHandoverSeam;
  readonly phaseHandoffCoordinator: PhaseHandoffCoordinator;
  readonly cutoverAuthorityGuard: CutoverAuthorityGuard & { readonly mode: 'post-cutover-strict' };
}

export function assertDesktopWorkflowCollaborators(
  options: RequiredDesktopWorkflowCollaborators
): void {
  const unknownOptions: unknown = options;
  if (typeof unknownOptions !== 'object' || unknownOptions === null) {
    throw new Error('DesktopWorkflowComposition missing mandatory collaborator(s): options');
  }
  const raw = unknownOptions as Record<string, unknown>;
  const missing: string[] = [];
  if (!isControlLedgerBackingStore(raw.store as ControlLedgerBackingStore | undefined)) {
    missing.push('store');
  }
  if (typeof raw.workspaceRoot !== 'string' || raw.workspaceRoot.trim().length === 0) {
    missing.push('workspaceRoot');
  }
  if (typeof raw.isWorkspaceTrusted !== 'function') missing.push('isWorkspaceTrusted');
  if (typeof raw.resolveExecutionFence !== 'function') missing.push('resolveExecutionFence');
  if (typeof raw.verifyLiveFence !== 'function') missing.push('verifyLiveFence');
  if (typeof raw.isLocalFenceCurrent !== 'function') missing.push('isLocalFenceCurrent');
  if (
    typeof raw.durableHandoffSeam !== 'object' ||
    raw.durableHandoffSeam === null ||
    typeof (raw.durableHandoffSeam as Record<string, unknown>).requestHandover !== 'function'
  ) {
    missing.push('durableHandoffSeam');
  }
  if (
    typeof raw.phaseHandoffCoordinator !== 'object' ||
    raw.phaseHandoffCoordinator === null ||
    typeof (raw.phaseHandoffCoordinator as Record<string, unknown>).prepareTransitionHandoff !==
      'function' ||
    typeof (raw.phaseHandoffCoordinator as Record<string, unknown>)
      .planAndAuthorizeAttemptDelivery !== 'function'
  ) {
    missing.push('phaseHandoffCoordinator');
  }
  if (
    typeof raw.cutoverAuthorityGuard !== 'object' ||
    raw.cutoverAuthorityGuard === null ||
    typeof (raw.cutoverAuthorityGuard as Record<string, unknown>).verifyAuthority !== 'function' ||
    (raw.cutoverAuthorityGuard as Record<string, unknown>).mode !== 'post-cutover-strict'
  ) {
    missing.push('cutoverAuthorityGuard');
  }
  if (missing.length > 0) {
    throw new Error(
      `DesktopWorkflowComposition missing mandatory collaborator(s): ${missing.join(', ')}`
    );
  }
  const disallowed: string[] = [];
  if (raw.requireLiveFenceVerifier === false) disallowed.push('requireLiveFenceVerifier');
  if (raw.allowFixtureCapabilities === true) disallowed.push('allowFixtureCapabilities');
  if (raw.collaboratorOverrides !== undefined) disallowed.push('collaboratorOverrides');
  if (raw.admissionDeps !== undefined) disallowed.push('admissionDeps');
  if (raw.commandServiceDeps !== undefined) disallowed.push('commandServiceDeps');
  if (disallowed.length > 0) {
    throw new Error(
      `DesktopWorkflowComposition disallowed bypass option(s): ${disallowed.join(', ')}`
    );
  }
}

export interface SettlementEvaluationInput {
  readonly attemptId: string;
  readonly workspaceRoot: string;
  readonly status: WorkflowNodeTerminalStatus;
  readonly phase?: PhaseDefinition | undefined;
  readonly resultContract?: ResultContract | undefined;
  readonly runOutputs?: readonly RunOutputRecord[] | undefined;
  readonly declaredOutputs?: Readonly<Record<string, ResolvedPortValue>> | undefined;
  readonly backendResultText?: string | undefined;
  readonly diagnosticRecordsText?: string | undefined;
  readonly backendDiagnostic?: CanonicalBackendDiagnosticInput | undefined;
  readonly conflictingBackendDiagnostic?: CanonicalBackendDiagnosticInput | undefined;
  readonly hostControl?: HostControlReason | undefined;
  readonly evaluatedAt?: number | undefined;
  readonly failureCode?: string | undefined;
}

export interface SettlementEvaluationResult {
  readonly status: WorkflowNodeTerminalStatus;
  readonly declaredOutputs: Readonly<Record<string, ResolvedPortValue>>;
  readonly decisionResults?: Readonly<Record<string, DecisionFieldValue>> | undefined;
  readonly verdict?: 'pass' | 'fail' | null | undefined;
  readonly failureCode?: string | undefined;
  readonly refusal?: WorkflowRefusalOutcome | undefined;
}

export type EnsureRootControlLinkFailure = {
  readonly ok: false;
  readonly code: ControlLedgerErrorCode;
  readonly message: string;
  readonly refusal: WorkflowRefusalOutcome;
};

export function createInMemoryMemento(): Memento {
  const map = new Map<string, unknown>();
  return {
    get<T>(key: string, defaultValue?: T): T | undefined {
      return map.has(key) ? (map.get(key) as T) : defaultValue;
    },
    async update(key: string, value: unknown): Promise<void> {
      if (value === undefined) map.delete(key);
      else map.set(key, structuredClone(value));
    }
  };
}

export function isControlLedgerBackingStore(
  candidate: unknown
): candidate is ControlLedgerBackingStore {
  if (typeof candidate !== 'object' || candidate === null) return false;
  const obj = candidate as Record<string, unknown>;
  return (
    (typeof obj.getRawControlLedger === 'function' &&
      typeof obj.transactControlLedger === 'function') ||
    (typeof obj.get === 'function' && typeof obj.update === 'function')
  );
}

/**
 * Round 10 L177 — shared in-memory compare-and-set staging buffer used while
 * mutating a `ConnectedWorkflowRun` before committing to the durable store.
 */
export function createRunStagingWriter(initial: ConnectedWorkflowRun): {
  readonly writer: ConnectedRunWriter;
  readonly current: () => ConnectedWorkflowRun;
  readonly set: (run: ConnectedWorkflowRun) => void;
} {
  let staged = initial;
  const writer: ConnectedRunWriter = {
    async compareAndSetConnectedRun(next: ConnectedWorkflowRun, _expectedRevision: number) {
      staged = next;
      return { outcome: 'written' as const, run: staged };
    }
  };
  return {
    writer,
    current: () => staged,
    set: (run: ConnectedWorkflowRun) => {
      staged = run;
    }
  };
}

/**
 * Round 10 L177 — project resolved `RunOutputRecord`s into declared `ResolvedPortValue`s
 * using the canonical `'file'` output port type (matching `PIPELINE_OUTPUT_PORT_TYPES`).
 */
export function buildDeclaredOutputsFromRun(
  outputs: readonly RunOutputRecord[] | undefined
): Readonly<Record<string, ResolvedPortValue>> {
  if (outputs === undefined || outputs.length === 0) return Object.freeze({});
  const byPort: Record<string, ResolvedPortValue> = {};
  for (const entry of outputs) {
    if (entry.status !== 'resolved' || entry.reference === undefined) continue;
    byPort[entry.name] = Object.freeze({
      portId: entry.name,
      type: 'file',
      value: entry.reference
    });
  }
  return Object.freeze(byPort);
}

export function buildRootControlBudget(run: ConnectedWorkflowRun): RootControlBudget {
  const frozenBudget = run.frozenClosure?.rootBudget;
  if (frozenBudget?.mode === 'strict-usd') {
    return Object.freeze({
      version: WORKFLOW_CONTROL_SCHEMA_VERSION,
      maxPhaseAttempts: DEFAULT_ROOT_MAX_PHASE_ATTEMPTS,
      strictUsdBudget: Object.freeze({
        mode: 'strict-usd' as const,
        limitMicrousd: frozenBudget.limitMicrousd
      }),
      budgetMode: 'strict-usd' as const,
      maxMicrousd: frozenBudget.limitMicrousd
    });
  }
  return Object.freeze({
    version: WORKFLOW_CONTROL_SCHEMA_VERSION,
    maxPhaseAttempts: DEFAULT_ROOT_MAX_PHASE_ATTEMPTS,
    budgetMode: 'count-only' as const
  });
}

export function toRootLinkFailure(
  code: ControlLedgerErrorCode,
  message: string,
  rootExecutionId: string,
  invocationId: string
): EnsureRootControlLinkFailure {
  const category =
    code === 'control-root-limit-exceeded'
      ? 'budget-exceeded'
      : code === 'stale-execution-fence'
        ? 'stale-fence'
        : 'corrupt-state';
  return {
    ok: false,
    code,
    message,
    refusal: createWorkflowRefusalOutcome({
      category,
      reasonCode: code,
      message,
      rootExecutionId,
      invocationId,
      attemptsConsumed: 0
    })
  };
}

/**
 * Round 10 H31 + Feature 350 (`S02`) — verify a Workflow declaring a `strict-usd`
 * spend ceiling at launch against an authoritative `AttemptCostEstimator` (when
 * supplied), or refuse fail-closed with `strict-cost-unsupported` when no cost
 * estimate resolver is configured.
 */
export function refuseUnpricedStrictBudget(
  closure: ConnectedWorkflowRun['frozenClosure'],
  rootExecutionId: string | undefined,
  invocationId: string | undefined,
  estimator?: AttemptCostEstimator | undefined
): { readonly allowed: false; readonly refusal: WorkflowRefusalOutcome } | null {
  if (closure?.rootBudget?.mode !== 'strict-usd') return null;
  if (estimator !== undefined) {
    const feasible = verifyStrictClosureFeasibility({
      closure,
      estimator,
      rootExecutionId,
      invocationId
    });
    return feasible.allowed ? null : feasible;
  }
  return {
    allowed: false,
    refusal: createWorkflowRefusalOutcome({
      category: 'unsupported-capability',
      reasonCode: 'strict-cost-unsupported',
      message:
        'This Workflow sets a strict-usd spend ceiling, but no cost estimate is configured to verify it.',
      rootExecutionId,
      invocationId,
      attemptsConsumed: 0
    })
  };
}

/**
 * Feature 350 (`S02` H31) — honest `strict-cost` backend capability assessment for
 * desktop host wiring: `'verified'` only for USD-denominated backends (`claude`) when
 * the operator has configured `schegent.spend.strictAttemptUpperBoundUsd`; token-only
 * backends (`codex`, `agy`) remain `'unavailable'` (D6).
 */
export function assessStrictCostCapability(
  backendId: string,
  capability: BackendCapabilityName,
  readOperatorFloorMicrousd: () => number | null
): BackendCapabilityAssessment | null {
  if (capability !== 'strict-cost') return null;
  if (!isBackendRunnerKind(backendId) || spendDenominationOf(backendId) !== 'usd') {
    return Object.freeze({
      backendId,
      capability,
      status: 'unavailable' as const,
      source: 'live-provider' as const,
      reasonCode: `strict-cost-unsupported:${backendId}`
    });
  }
  const configured = readOperatorFloorMicrousd() !== null;
  return Object.freeze({
    backendId,
    capability,
    status: configured ? ('verified' as const) : ('unavailable' as const),
    source: 'live-provider' as const,
    reasonCode: configured ? `strict-cost-configured:${backendId}` : `strict-cost-unconfigured:${backendId}`
  });
}

export async function evaluateWorkflowSettlementOutcome(
  resultOperator: ResultOperator,
  isResultOperatorSupplied: boolean,
  input: SettlementEvaluationInput
): Promise<SettlementEvaluationResult> {
  const declaredOutputs =
    input.declaredOutputs ?? buildDeclaredOutputsFromRun(input.runOutputs);
  const contract = input.resultContract ?? input.phase?.resultContract;

  if (!isResultOperatorSupplied && contract !== undefined) {
    const refusal = createWorkflowRefusalOutcome({
      category: 'missing-collaborator',
      reasonCode: 'collaborator-absent:resultOperator',
      message: 'Required collaborator resultOperator is absent at settlement.',
      attemptId: input.attemptId,
      attemptsConsumed: 1
    });
    return Object.freeze({
      status: 'failed',
      declaredOutputs: Object.freeze({}),
      verdict: 'fail',
      failureCode: refusal.reasonCode,
      refusal
    });
  }

  if (contract === undefined) {
    return Object.freeze({
      status: input.status,
      declaredOutputs,
      verdict: input.status === 'completed' ? 'pass' : 'fail',
      ...(input.failureCode !== undefined ? { failureCode: input.failureCode } : {})
    });
  }

  if (
    input.status !== 'completed' &&
    input.backendDiagnostic === undefined &&
    input.backendResultText === undefined &&
    input.diagnosticRecordsText === undefined &&
    input.hostControl === undefined
  ) {
    return Object.freeze({
      status: input.status,
      declaredOutputs: Object.freeze({}),
      verdict: 'fail',
      ...(input.failureCode !== undefined ? { failureCode: input.failureCode } : {})
    });
  }

  const declaredOutputsByKey: Record<string, string> = {};
  for (const [key, portVal] of Object.entries(declaredOutputs)) {
    if (typeof portVal.value === 'string') declaredOutputsByKey[key] = portVal.value;
  }

  const evaluated = await resultOperator.evaluateWithPrecedence({
    attemptId: input.attemptId,
    workspaceRoot: input.workspaceRoot,
    resultContract: contract,
    declaredOutputsByKey,
    ...(input.backendResultText !== undefined ? { backendResultText: input.backendResultText } : {}),
    ...(input.diagnosticRecordsText !== undefined
      ? { diagnosticRecordsText: input.diagnosticRecordsText }
      : {}),
    ...(input.backendDiagnostic !== undefined ? { backendDiagnostic: input.backendDiagnostic } : {}),
    ...(input.conflictingBackendDiagnostic !== undefined
      ? { conflictingBackendDiagnostic: input.conflictingBackendDiagnostic }
      : {}),
    ...(input.hostControl !== undefined ? { hostControl: input.hostControl } : {}),
    ...(input.evaluatedAt !== undefined ? { evaluatedAt: input.evaluatedAt } : {})
  });

  if (evaluated.kind === 'host-control') {
    const isCanceled = evaluated.hostControl === 'cancelled';
    return Object.freeze({
      status: isCanceled ? 'canceled' : 'failed',
      declaredOutputs: Object.freeze({}),
      verdict: 'fail',
      failureCode: `host-control:${evaluated.hostControl}`
    });
  }

  const { outcome } = evaluated;
  if (outcome.status === 'done') {
    const rawVerdict = outcome.values.verdict;
    const verdict: 'pass' | 'fail' =
      rawVerdict === 'fail' || rawVerdict === false ? 'fail' : 'pass';
    return Object.freeze({
      status: input.status === 'completed' ? 'completed' : input.status,
      declaredOutputs,
      decisionResults: Object.freeze({ ...outcome.values }),
      verdict
    });
  }

  return Object.freeze({
    status: 'failed',
    declaredOutputs: Object.freeze({}),
    ...(Object.keys(outcome.values).length > 0
      ? { decisionResults: Object.freeze({ ...outcome.values }) }
      : {}),
    verdict: 'fail',
    failureCode: `typed-result-${outcome.status}:${outcome.reason}`
  });
}
