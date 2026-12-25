/**
 * Test-only reference stand-ins for the five FR-015 F06 accounting bounds (`F03-AC-05`,
 * `FR-008`, `FR-009`, `FR-015`, `SC-008`).
 *
 * Production usage-accounting bounds live in `src/services/usage-accounting/` (`DEFAULT_ACCOUNTING_BOUNDS`).
 * Production F11 query/lease bounds live in `src/services/runtime-resource-budgets/historical-query-bounds.ts`.
 * These stand-ins exist solely for conformance harness testing in `tests/`.
 */

import {
  CORRECTION_HISTORY_MAX_BYTES,
  CORRECTION_HISTORY_MAX_ITEMS,
  OUTSTANDING_ACCOUNTING_INTENTS_MAX_BYTES,
  OUTSTANDING_ACCOUNTING_INTENTS_MAX_ITEMS,
  PENDING_ACCOUNTING_PROJECTION_MAX_BYTES,
  PENDING_ACCOUNTING_PROJECTION_MAX_ITEMS,
  PENDING_USAGE_INGESTION_MAX_BYTES,
  PENDING_USAGE_INGESTION_MAX_ITEMS,
  UNATTRIBUTED_USAGE_MAX_AGE_MS,
  UNATTRIBUTED_USAGE_MAX_BYTES,
  UNATTRIBUTED_USAGE_MAX_ITEMS
} from '../../../src/contracts/runtime-resource-budgets/common-bounds.js';
import { BoundedWindow } from '../../../src/services/runtime-resource-budgets/bounded-window.js';

export interface UsageObservationItem {
  readonly key?: string;
  readonly tokens: number;
  readonly bytes: number;
  readonly provisional: boolean;
}

export interface PendingUsageIngestionOptions {
  readonly maxItems?: number;
  readonly maxBytes?: number;
}

export interface UsageOfferOutcome {
  readonly status: 'accepted' | 'coalesced' | 'refused-coverage-gap';
  readonly coverageGapCount: number;
  readonly coalescedCount: number;
}

export class PendingUsageIngestionQueue {
  private readonly window: BoundedWindow<UsageObservationItem>;
  private coverageGaps = 0;

  constructor(options: PendingUsageIngestionOptions = {}) {
    this.window = new BoundedWindow<UsageObservationItem>({
      maxItems: options.maxItems ?? PENDING_USAGE_INGESTION_MAX_ITEMS,
      maxBytes: options.maxBytes ?? PENDING_USAGE_INGESTION_MAX_BYTES,
      overflow: 'coalesce-or-refuse',
      coalescer: (existing, incoming) => {
        if (!incoming.provisional || incoming.key === undefined) {
          return null;
        }
        const index = existing.findIndex(
          (item) => item.provisional && item.key === incoming.key
        );
        if (index === -1) {
          return null;
        }
        const target = existing[index]!;
        return {
          index,
          merged: {
            key: target.key,
            tokens: target.tokens + incoming.tokens,
            bytes: target.bytes,
            provisional: true
          },
          mergedBytes: target.bytes
        };
      }
    });
  }

  offer(item: UsageObservationItem, nowMs = 0): UsageOfferOutcome {
    const res = this.window.offer(item, item.bytes, nowMs, nowMs);
    const counters = this.window.counters;
    if (res.status === 'refused') {
      this.coverageGaps += 1;
      return {
        status: 'refused-coverage-gap',
        coverageGapCount: this.coverageGaps,
        coalescedCount: counters.coalesced
      };
    }
    return {
      status: res.status === 'coalesced' ? 'coalesced' : 'accepted',
      coverageGapCount: this.coverageGaps,
      coalescedCount: counters.coalesced
    };
  }

  get state() {
    const counters = this.window.counters;
    return {
      items: this.window.size,
      bytes: this.window.currentBytes,
      coalescedCount: counters.coalesced,
      refusedCount: counters.refused,
      coverageGapCount: this.coverageGaps
    };
  }

  values(): readonly UsageObservationItem[] {
    return this.window.items();
  }
}

export interface UnattributedUsageItem {
  readonly rawPayloadSummary: string;
  readonly bytes: number;
}

export interface UnattributedUsageOptions {
  readonly maxItems?: number;
  readonly maxBytes?: number;
  readonly maxAgeMs?: number;
}

export interface UnattributedOfferOutcome {
  readonly status: 'accepted' | 'quarantined-or-expired';
  readonly omissionCount: number;
  readonly expiredCount: number;
}

export class UnattributedUsageQueue {
  private readonly window: BoundedWindow<UnattributedUsageItem>;
  private omissions = 0;

  constructor(options: UnattributedUsageOptions = {}) {
    this.window = new BoundedWindow<UnattributedUsageItem>({
      maxItems: options.maxItems ?? UNATTRIBUTED_USAGE_MAX_ITEMS,
      maxBytes: options.maxBytes ?? UNATTRIBUTED_USAGE_MAX_BYTES,
      maxAgeMs: options.maxAgeMs ?? UNATTRIBUTED_USAGE_MAX_AGE_MS,
      overflow: 'expire-then-refuse'
    });
  }

  offer(item: UnattributedUsageItem, nowMs: number): UnattributedOfferOutcome {
    const res = this.window.offer(item, item.bytes, nowMs, nowMs);
    const counters = this.window.counters;
    if (res.status === 'refused') {
      this.omissions += 1;
      return {
        status: 'quarantined-or-expired',
        omissionCount: this.omissions,
        expiredCount: counters.expired
      };
    }
    return {
      status: 'accepted',
      omissionCount: this.omissions,
      expiredCount: counters.expired
    };
  }

  get state() {
    const counters = this.window.counters;
    return {
      items: this.window.size,
      bytes: this.window.currentBytes,
      expiredCount: counters.expired,
      omissionCount: this.omissions
    };
  }
}

export interface ProjectionWorkRef {
  readonly intentId: string;
  readonly bytes: number;
}

export interface PendingProjectionQueueOptions {
  readonly maxItems?: number;
  readonly maxBytes?: number;
}

export class PendingAccountingProjectionQueue {
  private readonly window: BoundedWindow<ProjectionWorkRef>;
  private readonly activeIds = new Set<string>();
  private refillFromDurableRequired = false;

  constructor(options: PendingProjectionQueueOptions = {}) {
    this.window = new BoundedWindow<ProjectionWorkRef>({
      maxItems: options.maxItems ?? PENDING_ACCOUNTING_PROJECTION_MAX_ITEMS,
      maxBytes: options.maxBytes ?? PENDING_ACCOUNTING_PROJECTION_MAX_BYTES,
      overflow: 'refuse'
    });
  }

  offer(ref: ProjectionWorkRef): {
    readonly status: 'accepted' | 'duplicate-ignored' | 'refused-refill-from-durable';
    readonly refillFromDurableRequired: boolean;
  } {
    if (this.activeIds.has(ref.intentId)) {
      return {
        status: 'duplicate-ignored',
        refillFromDurableRequired: this.refillFromDurableRequired
      };
    }
    const res = this.window.offer(ref, ref.bytes);
    if (res.status === 'refused') {
      this.refillFromDurableRequired = true;
      return {
        status: 'refused-refill-from-durable',
        refillFromDurableRequired: true
      };
    }
    this.activeIds.add(ref.intentId);
    return {
      status: 'accepted',
      refillFromDurableRequired: this.refillFromDurableRequired
    };
  }

  get state() {
    return {
      items: this.window.size,
      bytes: this.window.currentBytes,
      refillFromDurableRequired: this.refillFromDurableRequired
    };
  }
}

export interface DurableAccountingIntent {
  readonly intentId: string;
  readonly bytes: number;
}

export interface DurableIntentAcceptanceOptions {
  readonly maxItems?: number;
  readonly maxBytes?: number;
}

export class DurableIntentAcceptanceGate {
  private readonly window: BoundedWindow<DurableAccountingIntent>;
  private degradedCoverage = false;

  constructor(options: DurableIntentAcceptanceOptions = {}) {
    this.window = new BoundedWindow<DurableAccountingIntent>({
      maxItems: options.maxItems ?? OUTSTANDING_ACCOUNTING_INTENTS_MAX_ITEMS,
      maxBytes: options.maxBytes ?? OUTSTANDING_ACCOUNTING_INTENTS_MAX_BYTES,
      overflow: 'refuse'
    });
  }

  accept(intent: DurableAccountingIntent): {
    readonly status: 'accepted' | 'paused-degraded-coverage';
    readonly degradedCoverage: boolean;
    readonly retainedCount: number;
  } {
    const res = this.window.offer(intent, intent.bytes);
    if (res.status === 'refused') {
      this.degradedCoverage = true;
      return {
        status: 'paused-degraded-coverage',
        degradedCoverage: true,
        retainedCount: this.window.size
      };
    }
    return {
      status: 'accepted',
      degradedCoverage: this.degradedCoverage,
      retainedCount: this.window.size
    };
  }

  retainedIntents(): readonly DurableAccountingIntent[] {
    return this.window.items();
  }

  get state() {
    return {
      items: this.window.size,
      bytes: this.window.currentBytes,
      degradedCoverage: this.degradedCoverage
    };
  }
}

export interface AttemptCorrectionRecord {
  readonly revision: number;
  readonly contributionTokens: number;
  readonly bytes: number;
}

export interface CorrectionHistoryOptions {
  readonly maxItems?: number;
  readonly maxBytes?: number;
}

export class AttemptCorrectionHistory {
  private readonly window: BoundedWindow<AttemptCorrectionRecord>;
  private lastAccepted: AttemptCorrectionRecord | null = null;
  private unresolvedConflict = false;

  constructor(options: CorrectionHistoryOptions = {}) {
    this.window = new BoundedWindow<AttemptCorrectionRecord>({
      maxItems: options.maxItems ?? CORRECTION_HISTORY_MAX_ITEMS,
      maxBytes: options.maxBytes ?? CORRECTION_HISTORY_MAX_BYTES,
      overflow: 'refuse'
    });
  }

  submit(correction: AttemptCorrectionRecord): {
    readonly status: 'accepted' | 'refused-conflict';
    readonly lastAccepted: AttemptCorrectionRecord | null;
    readonly unresolvedConflict: boolean;
  } {
    const res = this.window.offer(correction, correction.bytes);
    if (res.status === 'refused') {
      this.unresolvedConflict = true;
      return {
        status: 'refused-conflict',
        lastAccepted: this.lastAccepted,
        unresolvedConflict: true
      };
    }
    this.lastAccepted = correction;
    return {
      status: 'accepted',
      lastAccepted: this.lastAccepted,
      unresolvedConflict: this.unresolvedConflict
    };
  }

  get state() {
    return {
      items: this.window.size,
      bytes: this.window.currentBytes,
      lastAccepted: this.lastAccepted,
      unresolvedConflict: this.unresolvedConflict
    };
  }
}
