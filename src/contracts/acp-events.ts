/**
 * FR-R6-F06 / FR-R6-F07 / FR-R6-F13 / Round 10 M135 — shared ACP event, usage-update, and
 * prompt-to-attempt binding contract types.
 *
 * Relocated out of `src/services/` into `src/contracts/` so `src/contracts/acp-runtime.ts`
 * holds zero reverse `import type` edges into `src/services/` and does not pull service modules
 * into a 74-file type cycle.
 *
 * Zero `vscode` imports.
 */

/**
 * FR-R8-02 (02-01): optional provider-reported billable token counters carried strictly separately
 * from ACP `used`/`size` context occupancy. Every present field is a non-negative safe integer;
 * absent or invalid counters are omitted and never coerced to zero.
 */
export interface AcpBillableTokens {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cacheCreationInputTokens?: number;
  readonly cacheReadInputTokens?: number;
}

export const ACP_EVENT_ORIGINS = Object.freeze(['live', 'history'] as const);
export type AcpEventOrigin = (typeof ACP_EVENT_ORIGINS)[number];

export const ACP_EVENT_KINDS = Object.freeze(['message', 'tool-call', 'tool-result', 'plan', 'status'] as const);
export type AcpEventKind = (typeof ACP_EVENT_KINDS)[number];

/** One normalized ACP event, as F13 delivers it. */
export interface AcpNormalizedEvent {
  readonly connectionGeneration: string;
  readonly attemptId: string | null;
  readonly sourceEventId: string | null;
  readonly origin: AcpEventOrigin;
  readonly kind: AcpEventKind;
  readonly text?: string;
  readonly toolName?: string;
  readonly toolArgs?: unknown;
}

/** The identity fields every ACP event carries (F13's envelope). */
export interface AcpEventEnvelope {
  readonly profileId: string;
  readonly acpSessionId: string;
  readonly connectionGeneration: number;
  readonly turnId: string;
  /** This host's receive order. Kept by the transport; never a dedup key. */
  readonly hostReceiveSeq: number;
  readonly eventUtc: string;
  /** True when the transport redelivers history after a reconnect or a session load. */
  readonly replayed: boolean;
  /** The underlying provider session, when the agent reports one. Optional and separate. */
  readonly providerSessionId?: string | undefined;
}

/** One ACP `usage_update`, as F06 freezes it for F13. */
export interface AcpUsageUpdate extends AcpEventEnvelope {
  readonly used: number;
  readonly size: number;
  readonly cost?: { readonly amount: string; readonly currency?: string | undefined } | undefined;
  readonly credits?: { readonly amount: string; readonly unit?: string | undefined } | undefined;
  /** The upstream event id, when the agent provides a stable one. */
  readonly producerEventId?: string | undefined;
  /** The producer subtracted a session baseline it could vouch for. */
  readonly hasQualifiedSessionBaseline: boolean;
  /** FR-R8-02 (02-01): qualified billable token counters, strictly distinct from `used`/`size` context occupancy. */
  readonly billableTokens?: AcpBillableTokens | undefined;
}

/** An admitted prompt-to-attempt entry: this turn on this connection belongs to this attempt. */
export interface AcpAttemptBinding {
  readonly profileId: string;
  readonly acpSessionId: string;
  readonly connectionGeneration: number;
  readonly turnId: string;
  readonly rootId: string;
  readonly attemptId: string;
}
