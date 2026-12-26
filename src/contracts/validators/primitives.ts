/**
 * Feature 352 (`S04`) — Pure leaf IPC validation constants and grammar predicates
 * with zero imports from `sidebar-ipc.ts` so `src/contracts/sidebar-ipc/*.ts`
 * can share them without closing a type-import cycle through `validators/shared.ts`.
 */

export const CORRELATION_ID_MAX = 64;
export const QUEUE_ID_MAX = 256;

const SAFE_SEGMENT = /^[A-Za-z0-9._-]+$/;

/**
 * FR-R3-080 (T1073) — is `value` a bounded, well-shaped path segment?
 */
export function isSafePathSegment(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= QUEUE_ID_MAX &&
    value !== '.' &&
    value !== '..' &&
    SAFE_SEGMENT.test(value)
  );
}

export function hasUnexpectedKeys(
  obj: Record<string, unknown>,
  allowed: readonly string[]
): boolean {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) return true;
  }
  return false;
}
