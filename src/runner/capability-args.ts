/**
 * FR-R3-086 / L181 — shared capability-enforcement argv helper for CLI adapters.
 *
 * WHY EACH ADAPTER KEEPS ITS OWN `UNBOUNDED_PERMISSION_ARGS` LITERAL:
 * Four lint gates (`backend-permission-posture`, `backend-containment-policy`, and two
 * documentation-parity gates) parse each adapter's source text directly so the default permission
 * posture remains legible where each spawn occurs. Each adapter passes its module-scope literal
 * into this helper; `capability-argv-parity` asserts that literal equals `unboundedArgs(kind)`.
 *
 * Zero `vscode` imports.
 */
import type { BackendRunnerKind } from '../contracts/backend-kinds';
import { planCapabilityEnforcement } from '../contracts/capability-enforcement-plan';
import { CapabilityNotEnforceableError } from '../contracts/capability-refusal';
import type { InvocationRequest } from './invocation-result';

export function capabilityArgs(
  kind: BackendRunnerKind,
  request: InvocationRequest,
  unbounded: readonly string[]
): readonly string[] {
  if (request.capabilities === undefined || request.capabilities.declaredAt === 'default') {
    return unbounded;
  }
  const plan = planCapabilityEnforcement(kind, request.capabilities);
  if (plan.outcome === 'refused') {
    throw new CapabilityNotEnforceableError(plan.kind, plan.unenforceable, plan.unqualified);
  }
  return plan.args;
}
