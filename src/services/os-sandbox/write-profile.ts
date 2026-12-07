// FR-R9-01 — Phase-effect-driven OS sandbox write profile derivation.
//
// HARD RULE 65: never derive containment from a Phase's `phaseId`. This module does
// not accept a Phase identifier parameter at all, enforcing the rule by construction.
import type { SandboxWriteProfile } from '../../contracts/os-sandbox';
import { grants, type DeclaredCapabilitySet } from '../../contracts/phase-capabilities';
import type { PhaseSideEffects } from '../../contracts/process-definitions';

export interface DeriveSandboxWriteProfileInput {
  readonly sideEffects?: PhaseSideEffects;
  readonly capabilities?: DeclaredCapabilitySet;
}

/**
 * Map a Phase's declared `sideEffects` and `capabilities` to its narrowest OS write profile:
 * - `'read-only'` when `sideEffects === 'none'` or `'workspace-write'` is withheld.
 * - `'git-write'` when `sideEffects` is `'git'` or `'unrestricted'` (and workspace writes allowed).
 * - `'workspace-write'` otherwise (including omitted `sideEffects`, frozen as `'workspace'`).
 */
export function deriveSandboxWriteProfile(
  input: DeriveSandboxWriteProfileInput
): SandboxWriteProfile {
  const workspaceWriteGranted =
    input.capabilities === undefined || grants(input.capabilities, 'workspace-write');
  if (!workspaceWriteGranted || input.sideEffects === 'none') {
    return 'read-only';
  }
  if (input.sideEffects === 'git' || input.sideEffects === 'unrestricted') {
    return 'git-write';
  }
  return 'workspace-write';
}
