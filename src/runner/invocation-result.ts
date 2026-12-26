import type {
  InvocationOutputSink,
  InvocationRequest,
  InvocationStreamBuffer,
  RawInvocationOutput,
  VerboseDiagnosticTarget
} from '../contracts/invocation-types';

export type {
  InvocationOutputSink,
  InvocationRequest,
  InvocationStreamBuffer,
  RawInvocationOutput,
  VerboseDiagnosticTarget
};

/**
 * Maximum positive millisecond delay accepted by Node's signed 32-bit `setTimeout`
 * (`2^31 - 1` ms, ~24.8 days).
 */
export const MAX_TIMEOUT_MS = 2_147_483_647;

/**
 * Clamp a positive millisecond timer delay to Node's signed 32-bit `setTimeout`
 * ceiling (`2^31 - 1` ms, ~24.8 days) so huge operator limits never overflow to 1 ms.
 */
export function clampTimeoutMs(delayMs: number): number {
  return Math.min(delayMs, MAX_TIMEOUT_MS);
}

export function armedMaxDurationMs(request: InvocationRequest): number | null {
  const bound = request.maxDurationMs;
  return bound !== undefined && bound > 0 ? bound : null;
}
