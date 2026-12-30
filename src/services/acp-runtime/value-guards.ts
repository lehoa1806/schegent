/**
 * Shared zero-import runtime value guards used across host-side `acp-runtime` modules (L113).
 *
 * Intentionally has zero imports so every module in `src/services/acp-runtime/` can import it
 * without creating any cycle or cross-layer dependency.
 */

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function isNonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

export function isPromiseLike<T = unknown>(value: unknown): value is PromiseLike<T> {
  return (
    value !== null &&
    (typeof value === 'object' || typeof value === 'function') &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}
