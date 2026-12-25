// Round 10 L141 — Relocated test-only candidate-block projection fixture builder out of
// `src/services/workflow-execution/workflow-control-projector.ts`.

import type {
  ControlCandidateProjection,
  ControlLegalActionEntry,
  ControlProjection
} from '../../src/contracts/sidebar-ipc/workflow-run';

export const CANDIDATE_BLOCK_FRAME_STATES = Object.freeze([
  'selecting',
  'dispatch-pending',
  'executing',
  'retry-delayed',
  'waiting-availability',
  'intervention-required',
  'monitoring-expired',
  'completed',
  'failed',
  'canceled'
] as const);

export type CandidateBlockFrameState = (typeof CANDIDATE_BLOCK_FRAME_STATES)[number];

/**
 * FR-R5-F32 (F32-T01) — Deterministic projection fixture builder for every
 * candidate-block frame state, preserving absence when optional evidence is omitted.
 */
export function buildCandidateBlockStateFixture(
  state: CandidateBlockFrameState,
  overrides: Partial<ControlProjection> = {}
): ControlProjection {
  const isTerminal = state === 'completed' || state === 'failed' || state === 'canceled';
  const isPausedLike =
    state === 'intervention-required' || state === 'monitoring-expired';
  const defaultCandidates: readonly ControlCandidateProjection[] = Object.freeze([
    Object.freeze({
      candidateId: 'cand-primary',
      nodeId: 'node-cand-primary',
      backend: 'claude',
      priority: 1,
      authoredOrder: 0,
      attemptsUsed: state === 'selecting' ? 0 : 1,
      maxAttempts: 3,
      eligibility:
        state === 'intervention-required'
          ? ('intervention' as const)
          : ('eligible' as const),
      policyExcluded: false,
      phaseId: 'phase-implement-primary',
      phaseName: 'Primary Implementer',
      instructionSummary: 'Implement feature with primary instructions.',
      operatorKind: 'json-file'
    }),
    Object.freeze({
      candidateId: 'cand-fallback',
      nodeId: 'node-cand-fallback',
      backend: 'codex',
      priority: 2,
      authoredOrder: 1,
      attemptsUsed: 0,
      maxAttempts: 2,
      eligibility: 'eligible' as const,
      policyExcluded: false,
      phaseId: 'phase-implement-fallback',
      phaseName: 'Fallback Implementer',
      instructionSummary: 'Implement feature with fallback instructions.',
      operatorKind: 'json-file'
    })
  ]);

  return Object.freeze({
    version: 1,
    rootRunId: 'root-run-fixture-1',
    queueId: 'default',
    invocationId: '00000000-0000-4000-8000-000000000101',
    workflowId: 'wf-candidate-block',
    generation: 1,
    frameKind: 'candidate-block',
    state,
    availabilityPolicy: 'first-ready',
    selectedCandidateId: 'cand-primary',
    allowedCandidateIds: Object.freeze(['cand-primary', 'cand-fallback']),
    candidates: defaultCandidates,
    attemptsUsed: state === 'selecting' ? 0 : 1,
    maxDispatches: 40,
    rootDispatchesUsed: state === 'selecting' ? 0 : 1,
    rootMaxDispatches: 100,
    ...(state === 'completed' ? { resultStatus: 'done', resultReason: 'completed' } : {}),
    ...(state === 'failed' ? { resultStatus: 'failed', resultReason: 'all-candidates-exhausted' } : {}),
    spendMode: 'count-only',
    spendEnforcementQuality: 'count-only',
    legalActions: Object.freeze<readonly ControlLegalActionEntry[]>([
      { kind: 'check-now', allowed: !isTerminal && state !== 'executing' && state !== 'dispatch-pending' },
      { kind: 'try-now', allowed: !isTerminal && state !== 'executing' && state !== 'dispatch-pending' && state !== 'monitoring-expired' },
      { kind: 'select-candidate', allowed: !isTerminal && state !== 'executing' && state !== 'dispatch-pending' },
      { kind: 'set-policy', allowed: !isTerminal && state !== 'executing' && state !== 'dispatch-pending' },
      { kind: 'set-allowed-candidates', allowed: !isTerminal && state !== 'executing' && state !== 'dispatch-pending' },
      { kind: 'renew-monitoring', allowed: !isTerminal && state !== 'executing' && state !== 'dispatch-pending' },
      { kind: 'pause', allowed: !isTerminal && !isPausedLike },
      { kind: 'resume', allowed: isPausedLike && state !== 'monitoring-expired', ...(state === 'monitoring-expired' ? { reason: 'monitoring-expired' as const } : {}) },
      { kind: 'cancel', allowed: !isTerminal }
    ]),
    evidenceRefs: Object.freeze([]),
    ...overrides
  });
}
