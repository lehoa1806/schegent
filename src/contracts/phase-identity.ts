// FR-R3-110 (FR-104) — a phase's *name* is a contract, so it lives here.
// FR-R9-03 — Pure `Phase`, `LOOP_PHASES`, `PhaseDefLike`, and `isLoopPhase` moved here
// from `src/controller/phase.ts` to retire `services -> controller` value edge and
// `contracts -> controller` reverse type edge (`controller: 1 -> 0`).

/**
 * The name of a phase, as authored (`string` because the catalog is operator-authored).
 */
export type PhaseName = string;

export type Phase = string;

export const LOOP_PHASES: ReadonlySet<string> = new Set<string>([
  'speckit-clarify',
  'speckit-analyze',
  'speckit-implement',
  'speckit-review'
]);

export interface PhaseDefLike {
  readonly id: string;
  readonly retryCondition?: string;
  readonly isRequired?: boolean;
}

export function isLoopPhase(phase: Phase, phaseDef?: PhaseDefLike): boolean {
  if (phaseDef !== undefined) {
    return phaseDef.retryCondition !== undefined && phaseDef.retryCondition.trim().length > 0;
  }
  return LOOP_PHASES.has(phase);
}
