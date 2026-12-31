/**
 * R-24 — Shared phase-handoff identifier normalizer relocated into `src/lib/` so
 * `src/runner/` and `src/services/phase-context/` share one canonical implementation
 * without a `runner -> services` edge.
 *
 * Zero `vscode` imports.
 */

export function normalizeHandoffIdentifier(raw: string, fallback: string): string {
  const cleaned = raw
    .trim()
    .replace(/[^A-Za-z0-9._:-]/g, '-')
    .replace(/^[^A-Za-z0-9]+/, '')
    .slice(0, 128);
  return cleaned.length > 0 ? cleaned : fallback;
}
