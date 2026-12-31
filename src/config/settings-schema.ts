// Feature 056 Track 3 (FR-013..FR-018) — typed single source of truth
// for every `schegent.*` setting the host accepts.
//
// `SETTINGS_SCHEMA` mirrors the properties under
// `package.json` → `contributes.configuration.properties`. The parity
// test at `tests/unit/config/settings-schema-parity.test.ts` enforces
// bidirectional agreement: every package property has a schema entry
// and every schema entry has a package property, with matching
// `type` / `default` / `minimum` / `maximum` / `enum` constraints.
//
// Feature 059 added nullable boolean trust-scope settings; feature 099 (T491,
// FR-045) removed the two that gated layer overrides, leaving the two that gate
// document content:
//   - schegent.trust.allowCustomPhases
//   - schegent.trust.allowCustomRetryConditions
//
// This module is intentionally `vscode`-free: it is imported by host
// validators and by tests. FR-R3-143 (T016) — that sentence used to end
// "(transitively via `general-settings.ts`)", which was false: that file
// imported one module, `../contracts/snapshot-vocabulary`, so no path reached
// this one through it. The validator path is
// `src/activation/workspace-settings.ts:8` -> `settings-schema-validator.ts:31`
// -> here; `src/config/general-settings.ts` now imports this module DIRECTLY,
// since T015 read the `cli.environmentAllowlist` element pattern from
// `SETTINGS_SCHEMA` rather than writing a fourth copy of it.
// No I/O, no side effects, no module-level state besides the frozen
// schema record itself.
//
// The companion allowlist in `general-settings.ts` (`KEY_SPECS`) is
// preserved as the authoritative payload-key gate for
// `CMD_SAVE_GENERAL_SETTINGS` (CLAUDE.md hard rule 011 T039 / T071).
// `KEY_SPECS` covers the subset of settings that flow through the
// general-settings IPC; this schema is the superset that includes the
// Model Catalog and backend-runner keys whose IPC paths live elsewhere.
// Feature 099 (T494, FR-054) — it no longer includes definition keys at
// all: Phases, Pipelines and Workflows are stored, not configured.

// FR-R3-143 (T034) — the two process-environment constraints below are READ from
// `src/contracts/process-environment-policy.ts` rather than written here. That
// module is where the fold that enforces them lives, and where the settings surface
// reads them from; a literal here would be a second declaration that a parity test
// against `package.json` would keep green while the two drifted from the code that
// applies them.
import {
  PROCESS_ENVIRONMENT_MODES,
  PROCESS_ENV_NAME_PATTERN_SOURCE
} from '../contracts/process-environment-policy';
import { DEFAULT_BACKEND, SUPPORTED_BACKENDS } from '../contracts/backend-kinds';
import {
  BACKEND_DESCRIPTORS,
  BACKEND_DESCRIPTOR_LIST,
  emptyBackendModels
} from '../contracts/backend-descriptors';
import { OS_SANDBOX_MODES } from '../contracts/os-sandbox';
import { REVIEW_SCANNERS } from '../contracts/containment-qualification';
import {
  AUDIT_LOSS_POLICIES,
  DEFAULT_AUDIT_LOSS_POLICY
} from '../contracts/audit-integrity-condition';
import { MAX_UNCHANGED_COMPARISONS } from '../contracts/unchanged-comparison-bound';
import {
  SESSION_RETENTION_MAX_AGE_DAYS_BOUNDS,
  SESSION_RETENTION_MAX_BYTES_BOUNDS
} from '../contracts/session-retention-bounds';

/** Setting value-shape category, mirroring JSON Schema vocabulary. */
export type SettingsSchemaType =
  | 'string'
  | 'integer'
  | 'number'
  | 'boolean'
  | 'array'
  | 'enum'
  | 'object';

/** Setting scope as documented in `package.json` contributions. */
export type SettingsSchemaScope = 'resource' | 'application' | 'window';

export interface SettingsSchemaEntry {
  /** Fully qualified key (prefixed with `schegent.`). */
  readonly key: string;
  readonly type: SettingsSchemaType;
  /** Default value as documented in `package.json`. */
  readonly default: unknown;
  readonly scope: SettingsSchemaScope;
  /** Short human-readable label used by docs / parity test failure messages. */
  readonly docLabel: string;
  readonly min?: number;
  readonly max?: number;
  /** Closed set of accepted values for `type === 'enum'`. */
  readonly enum?: readonly string[];
  /** Regex pattern (mirrors `pattern` in package.json) for `type === 'string'`. */
  readonly pattern?: string;
  /** Element type for `type === 'array'`. */
  readonly itemType?: 'string' | 'integer' | 'number' | 'boolean' | 'enum' | 'object';
  /** Optional element pattern for string arrays. */
  readonly itemPattern?: string;
  /** Optional closed element enum for string arrays (mirrors `items.enum` in package.json). */
  readonly itemEnum?: readonly string[];
  /** `true` when `default === null` and the value may be cleared back to null. */
  readonly nullable?: boolean;
}

/**
 * Authoritative typed schema for the `schegent.*` settings shipped in
 * this extension. Every entry MUST agree byte-for-byte with the matching
 * property under `package.json` → `contributes.configuration.properties`.
 *
 * Adding a setting requires THREE edits in lock-step:
 *   1. Append the property under `package.json` contributions.
 *   2. Append a typed entry here.
 *   3. (If the IPC path is `CMD_SAVE_GENERAL_SETTINGS`) extend `KEY_SPECS`
 *      in `general-settings.ts`.
 *
 * The parity test fails the build if any of the three drift.
 */
export const SETTINGS_SCHEMA: Readonly<Record<string, SettingsSchemaEntry>> = Object.freeze({
  'schegent.cli.path': {
    key: 'schegent.cli.path',
    type: 'string',
    default: BACKEND_DESCRIPTORS.claude.defaultCliBinary,
    scope: 'application',
    docLabel: BACKEND_DESCRIPTORS.claude.cliPathDocLabel
  },
  'schegent.cli.inheritEnvironment': {
    key: 'schegent.cli.inheritEnvironment',
    type: 'boolean',
    default: true,
    scope: 'application',
    docLabel: 'Backend CLI environment inheritance'
  },
  'schegent.cli.environmentMode': {
    key: 'schegent.cli.environmentMode',
    type: 'enum',
    // Feature 098 (PRIV-02) — `inherit` -> `allowlist`; see package.json.
    default: 'allowlist',
    scope: 'application',
    enum: PROCESS_ENVIRONMENT_MODES,
    docLabel: 'Backend CLI environment policy mode'
  },
  'schegent.cli.environmentAllowlist': {
    key: 'schegent.cli.environmentAllowlist',
    type: 'array',
    default: [],
    itemType: 'string',
    itemPattern: PROCESS_ENV_NAME_PATTERN_SOURCE,
    scope: 'application',
    docLabel: 'Backend CLI environment variable name allowlist'
  },
  'schegent.backend.runner': {
    key: 'schegent.backend.runner',
    type: 'enum',
    default: DEFAULT_BACKEND,
    scope: 'application',
    enum: SUPPORTED_BACKENDS,
    docLabel: 'Backend runner selection'
  },
  // FR-R3-056 (H-01) — `application`-scoped deliberately: this is a machine-level
  // safety posture, and a workspace must not be able to grant itself the right to
  // run an unbounded agent.
  // FR-R3-125 (FR-004) — one boolean became a list of backend ids. The old key
  // `schegent.backend.allowUncontainedBackends` is REMOVED, not read as a
  // fallback: two keys answering one safety question is the duplicate-authority
  // shape FR-R3-066 removed, and the fallback branch that mishandles `true` fails
  // OPEN. A stale `true` therefore grants nothing, which is the fail-closed
  // direction and is stated in the refusal message and the settings reference.
  'schegent.backend.uncontainedBackends': {
    key: 'schegent.backend.uncontainedBackends',
    type: 'array',
    default: [],
    itemType: 'string',
    itemEnum: SUPPORTED_BACKENDS,
    scope: 'application',
    docLabel: 'Backends allowed to run with no OS-enforced bound'
  },
  'schegent.backend.uncontainedScanners': {
    key: 'schegent.backend.uncontainedScanners',
    type: 'array',
    default: [],
    itemType: 'string',
    itemEnum: REVIEW_SCANNERS,
    scope: 'application',
    docLabel: 'Standalone native review scanners allowed to run with no OS-enforced bound'
  },
  'schegent.backend.osSandboxMode': {
    key: 'schegent.backend.osSandboxMode',
    type: 'enum',
    default: 'off',
    enum: OS_SANDBOX_MODES,
    scope: 'application',
    docLabel: 'Host OS sandbox wrapper mode for uncontained backends'
  },
  'schegent.backend.probeTimeoutSeconds': {
    key: 'schegent.backend.probeTimeoutSeconds',
    type: 'integer',
    default: 5,
    min: 1,
    max: 30,
    scope: 'application',
    docLabel: 'Backend capability probe timeout (seconds)'
  },
  'schegent.codex.path': {
    key: 'schegent.codex.path',
    type: 'string',
    default: BACKEND_DESCRIPTORS.codex.defaultCliBinary,
    scope: 'application',
    docLabel: BACKEND_DESCRIPTORS.codex.cliPathDocLabel
  },
  'schegent.agy.path': {
    key: 'schegent.agy.path',
    type: 'string',
    default: BACKEND_DESCRIPTORS.agy.defaultCliBinary,
    scope: 'application',
    docLabel: BACKEND_DESCRIPTORS.agy.cliPathDocLabel
  },
  'schegent.acp.profile': {
    key: 'schegent.acp.profile',
    type: 'enum',
    default: 'auto',
    scope: 'application',
    enum: Object.freeze([
      'auto',
      ...BACKEND_DESCRIPTOR_LIST.map((descriptor) => descriptor.acpProfile.profileId).sort()
    ]),
    docLabel: 'ACP agent profile selection'
  },
  'schegent.telemetry.export.enabled': {
    key: 'schegent.telemetry.export.enabled',
    type: 'boolean',
    default: false,
    scope: 'application',
    docLabel: 'Optional OTLP metadata export opt-in'
  },
  'schegent.telemetry.export.endpoint': {
    key: 'schegent.telemetry.export.endpoint',
    type: 'string',
    default: '',
    scope: 'application',
    docLabel: 'Optional OTLP/HTTP metrics destination URL'
  },
  'schegent.telemetry.export.protocol': {
    key: 'schegent.telemetry.export.protocol',
    type: 'enum',
    default: 'otlp-http-json',
    scope: 'application',
    enum: ['otlp-http-json', 'otlp-http-protobuf', 'otlp-grpc'],
    docLabel: 'Declared OTLP export protocol'
  },
  'schegent.telemetry.export.allowPlaintextLoopback': {
    key: 'schegent.telemetry.export.allowPlaintextLoopback',
    type: 'boolean',
    default: false,
    scope: 'application',
    docLabel: 'Allow plaintext OTLP export to verified loopback endpoints'
  },
  'schegent.telemetry.export.credentialSecretKey': {
    key: 'schegent.telemetry.export.credentialSecretKey',
    type: 'string',
    default: '',
    scope: 'application',
    docLabel: 'SecretStorage key reference for OTLP credential'
  },
  'schegent.telemetry.export.credentialHeaderName': {
    key: 'schegent.telemetry.export.credentialHeaderName',
    type: 'string',
    default: 'Authorization',
    scope: 'application',
    docLabel: 'HTTP header name for SecretStorage OTLP credential'
  },
  'schegent.telemetry.export.contentPolicy': {
    key: 'schegent.telemetry.export.contentPolicy',
    type: 'enum',
    default: 'metadata-only',
    scope: 'application',
    enum: ['metadata-only', 'content'],
    docLabel: 'Explicit telemetry content-export policy'
  },
  'schegent.lanes.enabled': {
    key: 'schegent.lanes.enabled',
    type: 'boolean',
    default: false,
    scope: 'resource',
    docLabel: 'Provision isolated per-run Git worktrees'
  },
  'schegent.lanes.liveCap': {
    key: 'schegent.lanes.liveCap',
    type: 'integer',
    default: 1,
    min: 1,
    max: 20,
    scope: 'resource',
    docLabel: 'Maximum concurrent live isolated execution lanes'
  },
  'schegent.lanes.provisioningDeadlineSeconds': {
    key: 'schegent.lanes.provisioningDeadlineSeconds',
    type: 'integer',
    default: 120,
    min: 1,
    max: 600,
    scope: 'resource',
    docLabel: 'Isolated lane provisioning deadline (seconds)'
  },
  'schegent.loop.maxIterations': {
    key: 'schegent.loop.maxIterations',
    type: 'number',
    default: 10,
    min: 1,
    max: 50,
    scope: 'resource',
    docLabel: 'Phase retry-condition max iterations'
  },
  'schegent.loop.maxUnchangedComparisons': {
    key: 'schegent.loop.maxUnchangedComparisons',
    type: 'integer',
    default: 0,
    min: 0,
    max: MAX_UNCHANGED_COMPARISONS,
    scope: 'resource',
    docLabel: 'Unchanged retry comparisons before an early stop'
  },
  'schegent.watchdog.pollIntervalMinutes': {
    key: 'schegent.watchdog.pollIntervalMinutes',
    type: 'number',
    default: 30,
    min: 1,
    scope: 'resource',
    docLabel: 'Credit watchdog poll interval (minutes)'
  },
  'schegent.invocation.idleTimeoutSeconds': {
    key: 'schegent.invocation.idleTimeoutSeconds',
    type: 'number',
    default: 5400,
    min: 30,
    scope: 'resource',
    docLabel: 'Per-phase idle timeout (seconds)'
  },
  'schegent.invocation.maxDurationSeconds': {
    key: 'schegent.invocation.maxDurationSeconds',
    type: 'number',
    default: 21600,
    min: 60,
    scope: 'resource',
    docLabel: 'Per-invocation max duration (seconds)'
  },
  // FR-R3-075 — deprecated manifest alias of idleTimeoutSeconds, kept for
  // migration (an explicit legacy value is honoured while the renamed key is
  // unset). Present here because this schema mirrors the MANIFEST; the IPC
  // settings surface (KEY_SPECS) deliberately omits it.
  'schegent.invocation.timeoutSeconds': {
    key: 'schegent.invocation.timeoutSeconds',
    type: 'number',
    default: 5400,
    min: 30,
    scope: 'resource',
    docLabel: 'Per-phase idle timeout (seconds) — deprecated alias'
  },
  // FR-R3-112 — the spend bound. `null` (default) is NO BOUND, deliberately: a
  // shipped default would pause existing operators' runs on upgrade, and a bound
  // arriving as a surprise mid-run is worse than no bound at all. The mechanism
  // ships enabled and unset, and the operator disclosure says so.
  //
  // Two keys because the bound has two denominations and one number cannot carry
  // both units: `claude` reports cost, `codex` and `agy` report tokens and no cost
  // (FR-R3-098 left cost absent there rather than derived). Which key is in force
  // follows from what the backend reports.
  'schegent.spend.maxUsdPerRun': {
    key: 'schegent.spend.maxUsdPerRun',
    type: 'number',
    default: null,
    nullable: true,
    min: 0.01,
    scope: 'resource',
    docLabel: 'Per-run spend bound in US dollars (null = no bound)'
  },
  'schegent.spend.maxTokensPerRun': {
    key: 'schegent.spend.maxTokensPerRun',
    type: 'number',
    default: null,
    nullable: true,
    min: 1,
    scope: 'resource',
    docLabel: 'Per-run spend bound in tokens, for backends that report no cost (null = no bound)'
  },
  // Feature 350 (`FR-R10-08` `S02`) — machine-level worst-case per-attempt USD upper bound
  // for `strict-usd` pre-dispatch reservations. `application`-scoped so a workspace cannot
  // forge a tiny bound to defeat a Workflow's `strict-usd` spend ceiling.
  'schegent.spend.strictAttemptUpperBoundUsd': {
    key: 'schegent.spend.strictAttemptUpperBoundUsd',
    type: 'number',
    default: null,
    nullable: true,
    min: 0.01,
    scope: 'application',
    docLabel: 'Worst-case per-attempt USD upper bound for strict-usd Workflow reservations (null = unset)'
  },
  'schegent.audit.rotation.sizeMB': {
    key: 'schegent.audit.rotation.sizeMB',
    type: 'number',
    default: 5,
    min: 1,
    scope: 'resource',
    docLabel: 'Audit log rotation size (MB)'
  },
  'schegent.audit.rotation.maxAgeDays': {
    key: 'schegent.audit.rotation.maxAgeDays',
    type: 'number',
    default: 30,
    min: 1,
    scope: 'resource',
    docLabel: 'Audit log rotation max age (days)'
  },
  'schegent.audit.lossPolicy': {
    key: 'schegent.audit.lossPolicy',
    type: 'enum',
    default: DEFAULT_AUDIT_LOSS_POLICY,
    enum: AUDIT_LOSS_POLICIES,
    scope: 'application',
    docLabel: 'Audit history-loss recovery policy'
  },
  'schegent.models': {
    key: 'schegent.models',
    type: 'object',
    default: emptyBackendModels(),
    scope: 'resource',
    docLabel: 'Custom model identifiers'
  },
  // Feature 099 (T494, FR-054) — the three retired definition settings keys
  // are deleted, not drained. Definitions live in the
  // versioned store; a settings key that still declared them would be a second
  // place to author a definition from, which is the thing the store replaces.
  // The keys that remain here name what a Phase may select and which Workflow
  // a surface opens on — neither is a definition.
  //
  // Feature 285 (OD-2, FR-001): the default is `schegent.defaultWorkflowId`, which holds Workflow
  // ids only. `schegent.defaultPipelineId` below is its deprecated alias: present because this
  // schema mirrors the MANIFEST, read only as a fallback, and omitted from KEY_SPECS.
  'schegent.defaultWorkflowId': {
    key: 'schegent.defaultWorkflowId',
    type: 'string',
    // Unset is the empty string, which the pattern admits, as for the alias below.
    default: '',
    scope: 'resource',
    pattern: '^$|^[a-z][a-z0-9-]{0,63}$',
    docLabel: 'Default Workflow id'
  },
  'schegent.defaultPipelineId': {
    key: 'schegent.defaultPipelineId',
    type: 'string',
    // Feature 098 (T047, FR-033/FR-033a) — unset, spelled as the empty string.
    // The extension ships no Pipelines, so a default naming one was a default
    // naming nothing. The pattern admits the empty string alongside a real id:
    // it is the value the manifest now contributes, and an operator who clears
    // the field writes it back explicitly, so a grammar that rejected it would
    // report the unset state as drift.
    default: '',
    scope: 'resource',
    pattern: '^$|^[a-z][a-z0-9-]{0,63}$',
    docLabel: 'Default Workflow id — deprecated alias'
  },
  'schegent.retry.maxAttempts': {
    key: 'schegent.retry.maxAttempts',
    type: 'integer',
    default: 5,
    min: 1,
    max: 5,
    scope: 'resource',
    docLabel: 'Maximum delayed-retry attempts per run'
  },
  'schegent.retry.forceContinueOnCap': {
    key: 'schegent.retry.forceContinueOnCap',
    type: 'boolean',
    default: false,
    scope: 'resource',
    docLabel: 'Continue past an unsatisfied retryCondition at the cap'
  },
  'schegent.logging.verbose': {
    key: 'schegent.logging.verbose',
    type: 'boolean',
    default: false,
    scope: 'resource',
    docLabel: 'Verbose CLI diagnostic sink'
  },
  'schegent.logging.rawTranscriptMode': {
    key: 'schegent.logging.rawTranscriptMode',
    type: 'enum',
    // Feature 098 (PRIV-02) — `always` -> `errors-only`; see package.json.
    default: 'errors-only',
    enum: ['always', 'errors-only', 'off'],
    scope: 'resource',
    docLabel: 'Raw transcript retention policy for new runs'
  },
  // FR-R4-F04 (FR-001) — whether and when the CLI's own output is kept. `inherit` follows the raw
  // transcript mode, so a workspace that never touched this keeps the retention it had.
  'schegent.logging.transportCaptureMode': {
    key: 'schegent.logging.transportCaptureMode',
    type: 'enum',
    default: 'inherit',
    enum: ['inherit', 'off', 'errors-only', 'on'],
    scope: 'resource',
    docLabel: 'CLI transport capture mode'
  },
  'schegent.logging.sessionRetentionMaxAgeDays': {
    key: 'schegent.logging.sessionRetentionMaxAgeDays',
    type: 'integer',
    default: SESSION_RETENTION_MAX_AGE_DAYS_BOUNDS.default,
    min: SESSION_RETENTION_MAX_AGE_DAYS_BOUNDS.min,
    max: SESSION_RETENTION_MAX_AGE_DAYS_BOUNDS.max,
    scope: 'resource',
    docLabel: 'Session artifact maximum age (days)'
  },
  'schegent.logging.sessionRetentionMaxBytes': {
    key: 'schegent.logging.sessionRetentionMaxBytes',
    type: 'integer',
    default: SESSION_RETENTION_MAX_BYTES_BOUNDS.default,
    min: SESSION_RETENTION_MAX_BYTES_BOUNDS.min,
    max: SESSION_RETENTION_MAX_BYTES_BOUNDS.max,
    scope: 'resource',
    docLabel: 'Unredacted session artifact total byte budget'
  },
  'schegent.logging.runtimeLogLevel': {
    key: 'schegent.logging.runtimeLogLevel',
    type: 'enum',
    default: 'INFO',
    enum: ['DEBUG', 'INFO', 'WARN', 'ERROR'],
    scope: 'resource',
    docLabel: 'Runtime log severity filter'
  },
  'schegent.logging.runtimeLogFilePath': {
    key: 'schegent.logging.runtimeLogFilePath',
    type: 'string',
    default: '',
    scope: 'resource',
    docLabel: 'Runtime log file path (empty = workspace default)'
  },
  'schegent.logging.runtimeLogMaxBytes': {
    key: 'schegent.logging.runtimeLogMaxBytes',
    type: 'integer',
    default: 5242880,
    min: 65536,
    max: 1073741824,
    scope: 'resource',
    docLabel: 'Runtime log rotation threshold (bytes)'
  },
  'schegent.logging.runtimeLogMaxGenerations': {
    key: 'schegent.logging.runtimeLogMaxGenerations',
    type: 'integer',
    default: 3,
    min: 0,
    max: 20,
    scope: 'resource',
    docLabel: 'Runtime log rotated generations to keep'
  },
  'schegent.fatalSignatures': {
    key: 'schegent.fatalSignatures',
    type: 'array',
    default: [],
    itemType: 'string',
    scope: 'resource',
    docLabel: 'Operator-additive fatal-signature substrings'
  },
  'schegent.claude.autoCompactPctOverride': {
    key: 'schegent.claude.autoCompactPctOverride',
    type: 'integer',
    default: null,
    min: 1,
    max: 100,
    nullable: true,
    scope: 'resource',
    docLabel: 'Override for CLAUDE_AUTOCOMPACT_PCT (1-100, null = CLI default)'
  },
  'schegent.multiRoot.suppressWarning': {
    key: 'schegent.multiRoot.suppressWarning',
    type: 'boolean',
    default: false,
    scope: 'window',
    docLabel: 'Suppress multi-root workspace warning toast'
  },
  'schegent.ui.confirmations.enable': {
    key: 'schegent.ui.confirmations.enable',
    type: 'boolean',
    default: true,
    scope: 'window',
    docLabel: 'Show confirmation prompts for destructive UI actions'
  },
  'schegent.queue.haltOnTaskFailure': {
    key: 'schegent.queue.haltOnTaskFailure',
    type: 'enum',
    default: 'halt-on-failure',
    scope: 'window',
    enum: ['halt-on-failure', 'continue'],
    docLabel: 'Workspace default: stop a queue after a task fails'
  },
  'schegent.trust.allowCustomPhases': {
    key: 'schegent.trust.allowCustomPhases',
    type: 'boolean',
    default: null,
    nullable: true,
    scope: 'window',
    docLabel: 'Trust scope: allow saving non-default phase definitions'
  },
  'schegent.trust.allowCustomRetryConditions': {
    key: 'schegent.trust.allowCustomRetryConditions',
    type: 'boolean',
    default: null,
    nullable: true,
    scope: 'window',
    docLabel: 'Trust scope: allow saving non-default retry-condition DSL expressions on phase rows'
  },
  'schegent.storage.handoffContentRetentionMaxAgeDays': {
    key: 'schegent.storage.handoffContentRetentionMaxAgeDays',
    type: 'integer',
    default: 30,
    min: 1,
    max: 3650,
    scope: 'application',
    docLabel: 'Maximum age in days for opted-in SQLite phase handoff content payloads'
  },
  'schegent.storage.handoffContentRetentionMaxBytes': {
    key: 'schegent.storage.handoffContentRetentionMaxBytes',
    type: 'integer',
    default: 33554432,
    min: 1048576,
    max: 1073741824,
    scope: 'application',
    docLabel: 'Total byte budget for opted-in SQLite phase handoff content payloads'
  },
  'schegent.storage.backupRetentionMaxAgeDays': {
    key: 'schegent.storage.backupRetentionMaxAgeDays',
    type: 'integer',
    default: 30,
    min: 1,
    max: 3650,
    scope: 'application',
    docLabel: 'Maximum age in days for unpinned SQLite store backups'
  },
  'schegent.storage.backupRetentionMaxCount': {
    key: 'schegent.storage.backupRetentionMaxCount',
    type: 'integer',
    default: 10,
    min: 1,
    max: 500,
    scope: 'application',
    docLabel: 'Maximum number of unpinned SQLite store backups retained per workspace'
  },
  'schegent.storage.backupRetentionMaxBytes': {
    key: 'schegent.storage.backupRetentionMaxBytes',
    type: 'integer',
    default: 2147483648,
    min: 67108864,
    max: 21474836480,
    scope: 'application',
    docLabel: 'Total byte budget for unpinned SQLite store backups per workspace'
  },
  'schegent.privacy.ephemeralVendorSessions': {
    key: 'schegent.privacy.ephemeralVendorSessions',
    type: 'boolean',
    default: false,
    scope: 'resource',
    docLabel: 'Opt-in vendor CLI no-persistence switches where supported (disables same-session resume)'
  }
});

/** The set of schema keys, frozen for downstream iteration. */
export const SETTINGS_SCHEMA_KEYS: ReadonlySet<string> = new Set(Object.keys(SETTINGS_SCHEMA));

/**
 * Returns `true` iff `value` satisfies the entry's type, bounds, enum,
 * nullable, and declared array-element constraints. Domain-specific rules
 * such as non-empty fatal signatures remain in their owning validators.
 */
export function isSchemaCompliantValue(
  entry: SettingsSchemaEntry,
  value: unknown
): boolean {
  if (value === null || value === undefined) {
    return entry.nullable === true;
  }
  switch (entry.type) {
    case 'string':
      return typeof value === 'string';
    case 'integer':
      return (
        typeof value === 'number' &&
        Number.isFinite(value) &&
        Number.isInteger(value) &&
        (entry.min === undefined || value >= entry.min) &&
        (entry.max === undefined || value <= entry.max)
      );
    case 'number':
      return (
        typeof value === 'number' &&
        Number.isFinite(value) &&
        (entry.min === undefined || value >= entry.min) &&
        (entry.max === undefined || value <= entry.max)
      );
    case 'boolean':
      return typeof value === 'boolean';
    case 'array': {
      if (!Array.isArray(value)) return false;
      const itemType = entry.itemType;
      if (itemType === undefined) return true;
      return value.every((item) => {
        const typeMatches = (() => {
          switch (itemType) {
            case 'string': return typeof item === 'string';
            case 'integer': return typeof item === 'number' && Number.isInteger(item);
            case 'number': return typeof item === 'number' && Number.isFinite(item);
            case 'boolean': return typeof item === 'boolean';
            case 'object': return typeof item === 'object' && item !== null && !Array.isArray(item);
            case 'enum': return typeof item === 'string';
          }
        })();
        return (
          typeMatches &&
          (entry.itemPattern === undefined ||
            (typeof item === 'string' && new RegExp(entry.itemPattern).test(item))) &&
          (entry.itemEnum === undefined ||
            (typeof item === 'string' && entry.itemEnum.includes(item)))
        );
      });
    }
    case 'object':
      return typeof value === 'object' && value !== null && !Array.isArray(value);
    case 'enum':
      return (
        typeof value === 'string' &&
        Array.isArray(entry.enum) &&
        entry.enum.includes(value)
      );
  }
}

/**
 * Round 10 H02 — read a numeric setting through its schema entry so out-of-range
 * or mistyped values fall back to the declared default rather than bypassing
 * declared minimums (e.g. audit rotation `0` MB/days or watchdog `0` min).
 */
export function readSchemaNumberSetting(
  config: { get<T>(key: string): T | undefined },
  key: string
): number {
  const schemaKey = key.startsWith('schegent.') ? key : `schegent.${key}`;
  const entry = Object.hasOwn(SETTINGS_SCHEMA, schemaKey) ? SETTINGS_SCHEMA[schemaKey] : undefined;
  if (entry === undefined || typeof entry.default !== 'number') {
    throw new TypeError(`no numeric settings schema entry for "${key}"`);
  }
  const raw = config.get<unknown>(key);
  return isSchemaCompliantValue(entry, raw) ? (raw as number) : entry.default;
}
