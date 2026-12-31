/**
 * R2-18 — Single-source bounds for unredacted session retention settings.
 *
 * Lives in `contracts/` so both `config/settings-schema.ts` and
 * `contracts/privacy-profiles.ts` (bundled into the webview) share the exact
 * same defaults/min/max without pulling the full host settings schema across
 * the contracts/config boundary.
 */
export interface SessionRetentionNumericBounds {
  readonly default: number;
  readonly min: number;
  readonly max: number;
}

export const SESSION_RETENTION_MAX_AGE_DAYS_BOUNDS: SessionRetentionNumericBounds = Object.freeze({
  default: 30,
  min: 1,
  max: 3650
});

export const SESSION_RETENTION_MAX_BYTES_BOUNDS: SessionRetentionNumericBounds = Object.freeze({
  default: 536870912,
  min: 1048576,
  max: 10737418240
});
