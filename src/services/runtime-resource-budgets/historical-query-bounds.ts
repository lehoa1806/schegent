/**
 * Live F11 historical-reporting query and lease bounds (`FR-R6-F03` / `FR-R6-F11`,
 * `FR-010`, `FR-015`, `SC-008`).
 *
 * Production bounds enforced by `src/services/reporting/report-snapshots.ts`:
 * - `HistoricalQueryAdmissionGate` (concurrency & queued parameter bytes per workspace)
 * - `HistoricalQueryWorkingDataBudget` (working-data byte budget per workspace)
 * - `LiveReportLeaseTable` (fixed-lifetime report snapshot leases with no automatic renewal)
 *
 * Zero `vscode` imports.
 */

import {
  HISTORICAL_QUERY_MAX_EXECUTING,
  HISTORICAL_QUERY_MAX_QUEUED_PARAMETER_BYTES,
  HISTORICAL_QUERY_MAX_WAITING,
  HISTORICAL_QUERY_WORKING_DATA_MAX_BYTES,
  LIVE_REPORT_LEASE_LIFETIME_MS,
  LIVE_REPORT_MAX_LEASES
} from '../../contracts/runtime-resource-budgets/common-bounds.js';

export interface HistoricalQueryRequest {
  readonly queryId: string;
  readonly parameterBytes: number;
}

export interface QueryAdmissionOptions {
  readonly maxExecuting?: number;
  readonly maxWaiting?: number;
  readonly maxQueuedParameterBytes?: number;
}

export type QueryAdmissionOutcome =
  | { readonly status: 'executing'; readonly queryId: string }
  | { readonly status: 'waiting'; readonly queryId: string; readonly position: number }
  | {
      readonly status: 'busy' | 'limited';
      readonly reason: 'waiting-queue-full' | 'parameter-bytes-exceeded';
    };

/**
 * FR-010 / FR-015: Historical query concurrency per workspace (`2` executing, `8` waiting,
 * `1 MiB` total queued parameter bytes). Excess queries return `busy` or `limited`;
 * cancellation removes waiting queries before execution.
 */
export class HistoricalQueryAdmissionGate {
  private readonly maxExecuting: number;
  private readonly maxWaiting: number;
  private readonly maxQueuedParameterBytes: number;
  private readonly executing = new Map<string, HistoricalQueryRequest>();
  private readonly waiting: HistoricalQueryRequest[] = [];
  private queuedParameterBytes = 0;

  constructor(options: QueryAdmissionOptions = {}) {
    this.maxExecuting = options.maxExecuting ?? HISTORICAL_QUERY_MAX_EXECUTING;
    this.maxWaiting = options.maxWaiting ?? HISTORICAL_QUERY_MAX_WAITING;
    this.maxQueuedParameterBytes =
      options.maxQueuedParameterBytes ?? HISTORICAL_QUERY_MAX_QUEUED_PARAMETER_BYTES;
  }

  submit(request: HistoricalQueryRequest): QueryAdmissionOutcome {
    if (this.executing.size < this.maxExecuting) {
      if (request.parameterBytes > this.maxQueuedParameterBytes) {
        return { status: 'limited', reason: 'parameter-bytes-exceeded' };
      }
      this.executing.set(request.queryId, request);
      return { status: 'executing', queryId: request.queryId };
    }
    if (this.waiting.length >= this.maxWaiting) {
      return { status: 'busy', reason: 'waiting-queue-full' };
    }
    if (this.queuedParameterBytes + request.parameterBytes > this.maxQueuedParameterBytes) {
      return { status: 'limited', reason: 'parameter-bytes-exceeded' };
    }
    this.waiting.push(request);
    this.queuedParameterBytes += request.parameterBytes;
    return { status: 'waiting', queryId: request.queryId, position: this.waiting.length };
  }

  cancel(queryId: string): boolean {
    const kept: HistoricalQueryRequest[] = [];
    let removed = false;
    for (const item of this.waiting) {
      if (!removed && item.queryId === queryId) {
        this.queuedParameterBytes -= item.parameterBytes;
        removed = true;
      } else {
        kept.push(item);
      }
    }
    if (!removed) {
      return false;
    }
    this.waiting.length = 0;
    this.waiting.push(...kept);
    return true;
  }

  complete(queryId: string): string | null {
    if (!this.executing.delete(queryId)) {
      return null;
    }
    const next = this.waiting.shift();
    if (next === undefined) {
      return null;
    }
    this.queuedParameterBytes -= next.parameterBytes;
    this.executing.set(next.queryId, next);
    return next.queryId;
  }

  get state() {
    return {
      executingCount: this.executing.size,
      waitingCount: this.waiting.length,
      queuedParameterBytes: this.queuedParameterBytes
    };
  }
}

export interface WorkingDataBudgetOptions {
  readonly maxBytes?: number;
}

/**
 * FR-010 / FR-015: Historical query working data per workspace (`32 MiB` excluding shared
 * store cache). Allocations beyond the cap return a `typed-limit` refusal instructing the
 * caller to stream or batch.
 */
export class HistoricalQueryWorkingDataBudget {
  private readonly maxBytes: number;
  private allocatedBytes = 0;

  constructor(options: WorkingDataBudgetOptions = {}) {
    this.maxBytes = options.maxBytes ?? HISTORICAL_QUERY_WORKING_DATA_MAX_BYTES;
  }

  reserve(bytes: number): {
    readonly status: 'reserved' | 'typed-limit';
    readonly allocatedBytes: number;
    readonly maxBytes: number;
  } {
    if (bytes < 0 || !Number.isFinite(bytes)) {
      throw new Error(`Working data reservation must be a non-negative finite number (got ${bytes}).`);
    }
    if (this.allocatedBytes + bytes > this.maxBytes) {
      return {
        status: 'typed-limit',
        allocatedBytes: this.allocatedBytes,
        maxBytes: this.maxBytes
      };
    }
    this.allocatedBytes += bytes;
    return {
      status: 'reserved',
      allocatedBytes: this.allocatedBytes,
      maxBytes: this.maxBytes
    };
  }

  release(bytes: number): void {
    this.allocatedBytes = Math.max(0, this.allocatedBytes - Math.max(0, bytes));
  }

  get state() {
    return {
      allocatedBytes: this.allocatedBytes,
      maxBytes: this.maxBytes
    };
  }
}

export interface ReportLease {
  readonly leaseId: string;
  readonly issuedAtMs: number;
  readonly expiresAtMs: number;
}

export interface ReportLeaseTableOptions {
  readonly maxLeases?: number;
  readonly leaseLifetimeMs?: number;
}

/**
 * FR-010 / FR-015: Live report snapshot/cursor leases per workspace (`4` leases, fixed
 * `5-minute` lifetime, no automatic renewal). Expired leases return `restart-required` with
 * an explicit restart instruction; renewal attempts are always refused.
 */
export class LiveReportLeaseTable {
  private readonly maxLeases: number;
  private readonly leaseLifetimeMs: number;
  private readonly leases = new Map<string, ReportLease>();

  constructor(options: ReportLeaseTableOptions = {}) {
    this.maxLeases = options.maxLeases ?? LIVE_REPORT_MAX_LEASES;
    this.leaseLifetimeMs = options.leaseLifetimeMs ?? LIVE_REPORT_LEASE_LIFETIME_MS;
  }

  acquire(
    leaseId: string,
    nowMs: number
  ):
    | { readonly status: 'acquired'; readonly lease: ReportLease }
    | { readonly status: 'refused-lease-limit'; readonly activeLeases: number } {
    this.evictExpired(nowMs);
    if (this.leases.size >= this.maxLeases && !this.leases.has(leaseId)) {
      return { status: 'refused-lease-limit', activeLeases: this.leases.size };
    }
    const lease: ReportLease = {
      leaseId,
      issuedAtMs: nowMs,
      expiresAtMs: nowMs + this.leaseLifetimeMs
    };
    this.leases.set(leaseId, lease);
    return { status: 'acquired', lease };
  }

  useLease(
    leaseId: string,
    nowMs: number
  ):
    | { readonly status: 'active'; readonly lease: ReportLease }
    | {
        readonly status: 'expired-restart-required';
        readonly instruction: 'restart-report-query';
      } {
    const lease = this.leases.get(leaseId);
    if (lease === undefined || nowMs - lease.issuedAtMs > this.leaseLifetimeMs) {
      this.leases.delete(leaseId);
      return {
        status: 'expired-restart-required',
        instruction: 'restart-report-query'
      };
    }
    return { status: 'active', lease };
  }

  /**
   * FR-R6-F11: frees a lease when its report closes, so the slot is not held until expiry.
   * Answers false for an unknown, expired-and-evicted or already released lease.
   */
  release(leaseId: string): boolean {
    return this.leases.delete(leaseId);
  }

  renew(): {
    readonly status: 'refused-no-automatic-renewal';
    readonly instruction: 'restart-report-query';
  } {
    return {
      status: 'refused-no-automatic-renewal',
      instruction: 'restart-report-query'
    };
  }

  private evictExpired(nowMs: number): void {
    for (const [id, lease] of this.leases.entries()) {
      if (nowMs - lease.issuedAtMs > this.leaseLifetimeMs) {
        this.leases.delete(id);
      }
    }
  }

  get state() {
    return {
      activeLeases: this.leases.size,
      maxLeases: this.maxLeases,
      leaseLifetimeMs: this.leaseLifetimeMs
    };
  }
}
