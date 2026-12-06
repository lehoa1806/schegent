/**
 * FR-R4-F03 (FR-020; data-model §2) — the payload of the `audit-integrity-condition` event.
 *
 * The audit writer records two conditions about the history itself, never about a Run:
 *
 *   * `damaged-tail` — the chain's last line was not valid JSON, so the writer kept it untouched,
 *     terminated it, and wrote this row after it, naming the line by file basename, line number,
 *     byte offset, byte length and the SHA-256 of its raw bytes. Verification reads that row as the
 *     diagnosis that excuses the damaged line, and as nothing else.
 *   * `history-reset` — the first row of a history that begins after a deliberate operator reset of
 *     the head checkpoint, so the history itself shows the reset.
 *
 * VERSIONED. Each member carries `conditionVersion`. A reader that meets an unknown `condition` or
 * a higher `conditionVersion` preserves the row (hard rule 5) and never reads it as a diagnosis.
 *
 * NO PATH, NO CONTENT. `file` is a basename, never a path, and nothing here carries a row's bytes
 * (FR-019, hard rule 22). It sits in `contracts/` for the reason `failure-cause.ts` does: no state,
 * no dependency, and one definition the writer, the verifier's restated literals and the payload
 * projection can all be checked against.
 */

/** The event type, written only by the audit writer itself and never by a caller. */
export const AUDIT_INTEGRITY_CONDITION_EVENT = 'audit-integrity-condition';

/**
 * The condition of the first row after a deliberate reset, and the two reason codes of a loss finding.
 * Named here, outside `src/audit/`, so the audit writer carries no bare word of the History surface
 * (`tests/contract/history-does-not-change-run-path.test.ts` holds that boundary by text).
 */
export const HISTORY_RESET_CONDITION = 'history-reset';
export const CHAIN_VERIFIED_CONDITION = 'chain-verified';
export const CHECKPOINT_REANCHORED_CONDITION = 'checkpoint-reanchored';
export const HISTORY_SHORTER_CAUSE = 'history-shorter';
export const HISTORY_MISSING_CAUSE = 'history-missing';
export type HistoryLossCode = typeof HISTORY_SHORTER_CAUSE | typeof HISTORY_MISSING_CAUSE;

/**
 * 250 BUG-002 (FR-017a) — `application`-scoped User policy governing `history-shorter` and
 * `history-missing`. Absent (`undefined`) resolves to `auto-reanchor`; any unrecognized defined
 * value fails conservatively to `block`. `chain-broken`, write causes and unreadable checkpoints
 * are never affected by this policy.
 */
export const AUDIT_LOSS_POLICIES = ['auto-reanchor', 'degrade', 'block'] as const;
export type AuditLossPolicy = (typeof AUDIT_LOSS_POLICIES)[number];
export const DEFAULT_AUDIT_LOSS_POLICY: AuditLossPolicy = 'auto-reanchor';

export function normalizeAuditLossPolicy(value: unknown): AuditLossPolicy {
  if (value === undefined) return DEFAULT_AUDIT_LOSS_POLICY;
  if (value === 'auto-reanchor' || value === 'degrade' || value === 'block') return value;
  return 'block';
}

export const CHECKPOINT_RECOVERY_TRIGGERS = ['operator', 'auto'] as const;
export type CheckpointRecoveryTrigger = (typeof CHECKPOINT_RECOVERY_TRIGGERS)[number];

/** True for the two reason codes of a loss finding, so a health `cause` string can be narrowed. */
export function isHistoryLossCode(value: unknown): value is HistoryLossCode {
  return value === HISTORY_SHORTER_CAUSE || value === HISTORY_MISSING_CAUSE;
}

/**
 * 250 BUG-001 (FR-017; contract O2, O2b, O7) — the two commands that end a loss finding, as one source
 * for the registration, the manifest pin and every text that names them. The reset retires the
 * checkpoint and refuses while any `audit.log*` is present; the re-anchor accepts the intact chain in
 * place and needs one.
 */
export const RESET_AUDIT_CHECKPOINT_COMMAND = {
  id: 'schegent.resetAuditCheckpoint',
  title: 'Schegent: Reset Audit History Checkpoint'
} as const;
export const REANCHOR_AUDIT_CHECKPOINT_COMMAND = {
  id: 'schegent.reanchorAuditCheckpoint',
  title: 'Schegent: Re-anchor Audit History Checkpoint'
} as const;
export type LossRecoveryCommand = typeof RESET_AUDIT_CHECKPOINT_COMMAND | typeof REANCHOR_AUDIT_CHECKPOINT_COMMAND;

/** The one command that is the way back: the re-anchor while any chain file is present, the reset when none is. */
export function lossRecoveryCommand(chainFilesPresent: boolean): LossRecoveryCommand {
  return chainFilesPresent ? REANCHOR_AUDIT_CHECKPOINT_COMMAND : RESET_AUDIT_CHECKPOINT_COMMAND;
}

/**
 * The logged detail of a loss finding (contract O4): the bounded finding, its reason code, and the one
 * command that is the way back. The code implies the files: `history-shorter` is only ever found over
 * a present chain, `history-missing` only when no `audit.log*` is left (`classifyLoss`).
 */
export function historyLossDetail(code: HistoryLossCode, detail: string): string {
  const command = lossRecoveryCommand(code === HISTORY_SHORTER_CAUSE).title;
  return `${detail.slice(0, 120)}; reason code ${code}; if this was deliberate, run "${command}" in the owner window`;
}

/**
 * 250 BUG-002 (contract O4) — path-free detail logged when `schegent.audit.lossPolicy: 'auto-reanchor'`
 * performs recorded automatic recovery (`history-reset` or `checkpoint-reanchored` with `trigger: 'auto'`).
 */
export function autoRecoveryDetail(code: HistoryLossCode, detail: string): string {
  const action = code === HISTORY_MISSING_CAUSE ? 'history-reset' : 'checkpoint-reanchored';
  return `${detail.slice(0, 120)}; reason code ${code}; auto-recovered via ${action} (schegent.audit.lossPolicy=auto-reanchor)`;
}

/**
 * What the run-start notice may know about a loss (contract O7). Both optional: a reader that knows
 * neither leaves the notice as it was. `chainFilesPresent` absent falls back to the code
 * (`history-shorter` implies files, `history-missing` none).
 */
export interface AuditLossFacts {
  readonly auditCause?: HistoryLossCode;
  readonly chainFilesPresent?: boolean;
}

export const CHECKPOINT_PRIOR_STATUSES = ['active', 'retired', 'absent', 'unreadable'] as const;
export type CheckpointPriorStatus = (typeof CHECKPOINT_PRIOR_STATUSES)[number];

/** The conditions this release writes. Append only. */
export const INTEGRITY_CONDITIONS = [
  'damaged-tail',
  HISTORY_RESET_CONDITION,
  CHAIN_VERIFIED_CONDITION,
  CHECKPOINT_REANCHORED_CONDITION
] as const;

export type IntegrityCondition = (typeof INTEGRITY_CONDITIONS)[number];

/** The version every condition payload carries today. */
export const INTEGRITY_CONDITION_VERSION = 1;

/** The digest algorithm of a damaged line, recorded so a future change is readable. */
export const DAMAGE_DIGEST_ALG = 'sha256';

export type AuditIntegrityConditionPayload =
  | {
      readonly condition: 'damaged-tail';
      readonly conditionVersion: 1;
      /** Basename only, never a path. */
      readonly file: string;
      /** 1-based line in `file` at diagnosis. */
      readonly line: number;
      /** Offset of the damaged line's first byte in `file`. */
      readonly byteOffset: number;
      /** Bytes of the damaged line, excluding any terminator. */
      readonly byteLength: number;
      readonly digestAlg: 'sha256';
      /** Hex SHA-256 of exactly those bytes. */
      readonly digest: string;
    }
  | {
      readonly condition: 'history-reset';
      readonly conditionVersion: 1;
      /** The retired checkpoint's position. */
      readonly retiredPosition: number;
      readonly retiredAtMs: number;
      /** 250 BUG-002: additive provenance distinguishing manual vs automatic recovery. */
      readonly trigger?: CheckpointRecoveryTrigger;
    }
  | {
      readonly condition: 'chain-verified';
      readonly conditionVersion: 1;
      readonly entries: number;
      readonly cuts: number;
    }
  | {
      readonly condition: 'checkpoint-reanchored';
      readonly conditionVersion: 1;
      readonly priorStatus: CheckpointPriorStatus;
      readonly priorPosition?: number;
      readonly newPosition: number;
      readonly reanchoredAtMs: number;
      /** 250 BUG-002: additive provenance distinguishing manual vs automatic recovery. */
      readonly trigger?: CheckpointRecoveryTrigger;
    };
