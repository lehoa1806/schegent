// FR-R3-143 (T033) — the pure half of the general settings tab: everything that
// is a function of (projection, draft) and of nothing reactive.
//
// WHY IT IS A SEPARATE MODULE. `GeneralSettingsTab.svelte` crossed the 500-line
// component budget (`tests/lint/svelte-component-loc-budget.test.ts`) once this
// feature added six settings and their groups. The budget is a decomposition
// prompt, and this is the seam it points at: the tab owns reactive state — the
// draft, the per-key status map, the effect that re-syncs against the
// projection — while the functions below own none of it. They took their inputs
// as arguments already; they were simply written inside a component.
//
// WHAT DELIBERATELY DID NOT MOVE. The `FIELDS` arrays stay in `.svelte`. Their
// `key:`/`ipcKey:` literals are the entire evidence base of the settings
// coverage gate (`tests/integration/settings-surface.integration.test.ts:252`),
// which scans `.svelte` files under the settings root and nothing else; moving
// them into a `.ts` module would empty that gate while every test still passed.
// `field-types.ts` records the same constraint for the same reason.

import { boundaryRefusalText } from '../../../lib/boundary-refusal-text';
import type { GeneralSettings } from '../../../lib/snapshot-types';
import type { TransportUsage } from '../../../../../src/contracts/sidebar-ipc/transport-usage';
import type { Draft, ScalarKey } from './field-types';

/**
 * FR-R4-F04 (contract O4) — the line under the transport mode row. Counts and a date only: no path, no
 * Run id. `agesOutBy` is null when nothing is retained, and the sentence then names no date.
 */
export function transportUsageLine(usage: TransportUsage): string {
  const kept = `Transport kept: ${formatBytes(usage.retainedBytes)} across ${usage.runCount} Run(s)`;
  const ages = usage.agesOutBy === null ? '' : `; the newest ages out by ${usage.agesOutBy.slice(0, 10)}`;
  return `${kept}${ages}. Switching to Off keeps it until then, or until its Run's evidence is deleted.`;
}

/** Human-readable byte size for the session-artifact usage line. */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
}

/**
 * Project the saved settings into a fresh editable draft.
 *
 * The draft is kept separate from the projection so a key is committed only on
 * Save — an operator can revert by reloading without saving.
 */
export function snapshotToDraft(s: GeneralSettings): Draft {
  return {
    cliPath: s.cliPath,
    codexPath: s.codexPath,
    agyPath: s.agyPath,
    loggingVerbose: s.loggingVerbose,
    loopMaxIterations: s.loopMaxIterations,
    invocationIdleTimeoutSeconds: s.invocationIdleTimeoutSeconds,
    invocationMaxDurationSeconds: s.invocationMaxDurationSeconds,
    watchdogPollIntervalMinutes: s.watchdogPollIntervalMinutes,
    auditRotationSizeMB: s.auditRotationSizeMB,
    auditRotationMaxAgeDays: s.auditRotationMaxAgeDays,
    defaultWorkflowId: s.defaultWorkflowId,
    claudeAutoCompactPctOverride: s.claudeAutoCompactPctOverride ?? null,
    runtimeLogLevel: s.runtimeLogLevel,
    runtimeLogFilePath: s.runtimeLogFilePath,
    sessionRetentionMaxAgeDays: s.sessionRetentionMaxAgeDays,
    sessionRetentionMaxBytes: s.sessionRetentionMaxBytes,
    rawTranscriptMode: s.rawTranscriptMode,
    transportCaptureMode: s.transportCaptureMode,
    retryMaxAttempts: s.retryMaxAttempts,
    retryForceContinueOnCap: s.retryForceContinueOnCap,
    runtimeLogMaxBytes: s.runtimeLogMaxBytes,
    runtimeLogMaxGenerations: s.runtimeLogMaxGenerations,
    cliInheritEnvironment: s.cliInheritEnvironment,
    cliEnvironmentMode: s.cliEnvironmentMode,
    // FR-R3-143 (T030) — a COPY. The projection's array is frozen, and the
    // list editor assigns a new array on every edit; aliasing it here would
    // make the draft and the "changed" comparison the same object.
    cliEnvironmentAllowlist: [...s.cliEnvironmentAllowlist],
    backendProbeTimeoutSeconds: s.backendProbeTimeoutSeconds,
    uiConfirmationsEnable: s.uiConfirmationsEnable,
    multiRootSuppressWarning: s.multiRootSuppressWarning,
    // FR-R3-144 (T031, T036) — the three Phase A added.
    backendRunner: s.backendRunner,
    spendMaxUsdPerRun: s.spendMaxUsdPerRun ?? null,
    spendMaxTokensPerRun: s.spendMaxTokensPerRun ?? null
  };
}

/**
 * The keys whose "no value" is `null` rather than a number.
 *
 * FR-R3-144 (T036) — this was one hardcoded `key === 'claudeAutoCompactPctOverride'`
 * comparison in two functions, and both had to grow a second and a third arm for
 * the spend bounds. A named set instead, because the property is a property of the
 * key and not of the comparison: the projection sends `undefined` for an unset
 * optional and the draft holds `null`, so `!==` reports a change on every mount
 * unless both sides are normalised. Getting that wrong marks a field dirty from
 * the moment the tab opens, which is how Save comes to post a value nobody
 * typed.
 */
export const CLEARABLE_KEYS: ReadonlySet<ScalarKey> = new Set<ScalarKey>([
  'claudeAutoCompactPctOverride',
  'spendMaxUsdPerRun',
  'spendMaxTokensPerRun'
]);

function draftValuesEqual(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, index) => item === b[index]);
  }
  return a === b;
}

/**
 * Rebase `currentDraft` onto a newly projected `nextProjected` snapshot key by key (H07 / Spec 011).
 *
 * A key follows `nextProjected` only when the host's projected value for that key changed since
 * `previousProjected` (or on initial sync when `previousProjected === null`). Unsaved local edits
 * on every other key are preserved untouched.
 */
export function rebaseDraft(
  previousProjected: Draft | null,
  nextProjected: Draft,
  currentDraft: Draft
): { readonly draft: Draft; readonly changedKeys: readonly ScalarKey[] } {
  const keys = Object.keys(nextProjected) as ScalarKey[];
  if (previousProjected === null) {
    return { draft: nextProjected, changedKeys: keys };
  }
  const merged: Record<string, unknown> = {};
  const changedKeys: ScalarKey[] = [];
  for (const key of keys) {
    const prevVal = previousProjected[key];
    const nextVal = nextProjected[key];
    if (!draftValuesEqual(prevVal, nextVal)) {
      merged[key] = Array.isArray(nextVal) ? [...nextVal] : nextVal;
      changedKeys.push(key);
    } else {
      const localVal = currentDraft[key];
      merged[key] = Array.isArray(localVal) ? [...localVal] : localVal;
    }
  }
  return { draft: merged as unknown as Draft, changedKeys };
}

/** Whether the drafted value for `key` diverges from what is saved. */
export function isFieldChanged(
  key: ScalarKey,
  draft: Draft,
  current: GeneralSettings
): boolean {
  const drafted = draft[key];
  const projected = current[key] as unknown;
  // Feature 012: treat null draft == undefined projection as unchanged.
  // FR-R3-144 (T036): for all three clearable keys, not just the first one.
  if (CLEARABLE_KEYS.has(key)) {
    return (drafted ?? null) !== (projected ?? null);
  }
  // FR-R3-143 (T030) — the draft holds a copy of the projected array, so `!==`
  // is true the moment the tab mounts: every row would show as changed, Save
  // would post an unedited allowlist, and Revert would never disable.
  // Element-wise for the one array-valued field.
  if (Array.isArray(drafted) || Array.isArray(projected)) {
    const a = Array.isArray(drafted) ? drafted : [];
    const b = Array.isArray(projected) ? projected : [];
    return a.length !== b.length || a.some((item, i) => item !== b[i]);
  }
  return drafted !== projected;
}

/** The redesign's words for the settings layers, as a row's "Applies to:" line reads them. */
const SCOPE_WORDS: Readonly<Partial<Record<string, string>>> = {
  workspace: 'this workspace',
  user: 'you, all workspaces',
  default: 'default'
};

/**
 * The settings layer `key` was resolved from, in the redesign's words: "this
 * workspace" for a workspace value, "you, all workspaces" for a user value, and
 * "default" when neither layer sets it.
 *
 * `scopes` is read as a `Partial`, and the "unknown" fallback is kept, because
 * this object arrives over IPC from a host bundle that may be older than this
 * webview: `GeneralSettings` declares every scope required, and a host that
 * predates a key simply does not send it. A layer this webview has no words for
 * reads the same way, rather than as an empty line.
 *
 * The `Partial` cast is what makes that guard type-honest — the previous
 * `current.scopes?.[key]` said the same thing in a form the compiler read as
 * dead code, which is how `@typescript-eslint/no-unnecessary-condition` came to
 * flag a live runtime check.
 */
export function scopeLabelFor(key: ScalarKey, current: GeneralSettings): string {
  const scopes: Partial<GeneralSettings['scopes']> = current.scopes;
  const scope = scopes[key];
  if (scope === undefined) return 'unknown';
  return SCOPE_WORDS[scope] ?? 'unknown';
}

/**
 * Wire-format IPC key. Feature 012 uses dotted names like
 * `claude.autoCompactPctOverride`; where the two coincide, `key` is the wire name.
 */
export function ipcKeyFor(spec: { readonly key: ScalarKey; readonly ipcKey?: string }): string {
  return spec.ipcKey ?? spec.key;
}

/**
 * Map rejection reasons (Feature 012 T026) to user-friendly messages. The three prefixed
 * reasons the host writes for `claude.autoCompactPctOverride` keep their own sentences.
 *
 * FR-R4-F05 (O1) — every other reason is no longer shown raw. A `write-failed:<key>:<message>`
 * reason carries the host's exception text after its second colon, so it renders as one fixed
 * sentence without it, and anything else goes through the shared boundary text.
 */
export function friendlyReason(
  spec: { readonly key: ScalarKey },
  reason?: string
): string | undefined {
  if (!reason) return reason;
  if (spec.key === 'claudeAutoCompactPctOverride') {
    if (reason.startsWith('out-of-range:')) return 'Value must be an integer between 1 and 100';
    if (reason.startsWith('type-mismatch:')) return 'Value must be a whole number';
    if (reason.startsWith('clear-failed:')) return 'Failed to clear override — please retry';
  }
  if (reason.startsWith('write-failed:') || reason.startsWith('clear-failed:')) {
    return 'The setting could not be saved. Check the Schegent log and try again.';
  }
  if (reason.startsWith('out-of-range:')) return 'That value is outside the range this setting accepts.';
  if (reason.startsWith('type-mismatch:')) return 'That value is not the kind of value this setting accepts.';
  return boundaryRefusalText(reason);
}
