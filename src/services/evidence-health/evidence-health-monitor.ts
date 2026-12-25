import {
  AUDIT_INTEGRITY_CAUSES,
  AUDIT_WRITE_CAUSES,
  EVIDENCE_SINK_NAMES,
  normalizeEvidenceFailureCause,
  pathRefusedWarning,
  type AuditIntegrityCause,
  type AuditWriteCause,
  type EvidenceContinuationPolicy,
  type EvidenceHealthDisposable,
  type EvidenceHealthListener,
  type EvidenceHealthReporter,
  type EvidenceHealthSnapshot,
  type EvidenceOverallStatus,
  type EvidenceSinkHealth,
  type EvidenceSinkName,
  type EvidenceSinkStatus,
  type TransportDropCounts
} from '../../contracts/evidence-health';

export {
  AUDIT_INTEGRITY_CAUSES,
  AUDIT_WRITE_CAUSES,
  EVIDENCE_SINK_NAMES,
  normalizeEvidenceFailureCause,
  pathRefusedWarning,
  type AuditIntegrityCause,
  type AuditWriteCause,
  type EvidenceContinuationPolicy,
  type EvidenceHealthDisposable,
  type EvidenceHealthListener,
  type EvidenceHealthReporter,
  type EvidenceHealthSnapshot,
  type EvidenceOverallStatus,
  type EvidenceSinkHealth,
  type EvidenceSinkName,
  type EvidenceSinkStatus,
  type TransportDropCounts
};

const POLICIES: Readonly<Record<EvidenceSinkName, EvidenceContinuationPolicy>> = Object.freeze({
  audit: 'fail-closed',
  rawTranscript: 'continue-degraded',
  runtimeLog: 'continue-degraded',
  metricsRollup: 'continue-degraded',
  historyPointer: 'continue-degraded',
  auditCheckpoint: 'continue-degraded',
  transport: 'continue-degraded',
  verboseDiagnostics: 'continue-degraded'
});

const isAuditIntegrityCause = (cause: string | null): boolean =>
  (AUDIT_INTEGRITY_CAUSES as readonly string[]).includes(cause ?? '');

function healthySink(sink: EvidenceSinkName): EvidenceSinkHealth {
  return Object.freeze({
    status: 'healthy',
    continuationPolicy: POLICIES[sink],
    failureCount: 0,
    lastFailureAt: null,
    cause: null
  });
}

function healthySinks(): Record<EvidenceSinkName, EvidenceSinkHealth> {
  return {
    audit: healthySink('audit'),
    rawTranscript: healthySink('rawTranscript'),
    runtimeLog: healthySink('runtimeLog'),
    metricsRollup: healthySink('metricsRollup'),
    historyPointer: healthySink('historyPointer'),
    auditCheckpoint: healthySink('auditCheckpoint'),
    transport: healthySink('transport'),
    verboseDiagnostics: healthySink('verboseDiagnostics')
  };
}

/**
 * Workspace-scoped, in-memory health owner for the execution-evidence sinks. It
 * stores no paths, payloads, or exception messages. Audit failure is classified
 * unavailable/fail-closed; every other sink's failure is degraded and
 * availability-preserving.
 */
export class EvidenceHealthMonitor implements EvidenceHealthReporter {
  private transportDrops: TransportDropCounts = { lines: 0, bytes: 0 };

  /** FR-R3-080 — refusal codes awaiting a phase end to report them. */
  private readonly pathRefusals = new Set<string>();

  private readonly listeners = new Set<EvidenceHealthListener>();
  private readonly now: () => Date;
  private sinks: Record<EvidenceSinkName, EvidenceSinkHealth> = healthySinks();

  constructor(now: () => Date = () => new Date()) {
    this.now = now;
  }

  /**
   * FR-R3-080 (T1075) — refusal codes recorded since the last drain.
   *
   * Drained rather than read, and drained by the phase runner at phase end, so
   * each refusal is reported against the phase it happened in and is not
   * repeated on every phase after it. A `Set`, so a sink refusing on every line
   * of output contributes one warning rather than ten thousand.
   */
  public drainPathRefusals(): readonly string[] {
    const drained = [...this.pathRefusals];
    this.pathRefusals.clear();
    return drained;
  }

  public reportFailure(sink: EvidenceSinkName, cause: string): boolean {
    const previous = this.sinks[sink];
    const normalizedCause = normalizeEvidenceFailureCause(cause);
    if (normalizedCause === 'path-refused') this.pathRefusals.add(pathRefusedWarning(sink));
    // FR-R4-F03 — a write failure never replaces an integrity finding: the cause stays, and the
    // failure is still counted. An integrity cause replaces anything.
    const keepsIntegrityCause =
      sink === 'audit' && isAuditIntegrityCause(previous.cause) && !isAuditIntegrityCause(normalizedCause);
    const recordedCause = keepsIntegrityCause ? previous.cause : normalizedCause;
    const shouldWarn = previous.status === 'healthy' || previous.cause !== recordedCause;
    this.sinks = {
      ...this.sinks,
      [sink]: Object.freeze({
        status: sink === 'audit' ? 'unavailable' : 'degraded',
        continuationPolicy: POLICIES[sink],
        failureCount: previous.failureCount + 1,
        lastFailureAt: this.now().toISOString(),
        cause: recordedCause
      })
    };
    this.notify();
    return shouldWarn;
  }

  public reportSuccess(sink: EvidenceSinkName): void {
    if (this.sinks[sink].status === 'healthy') return;
    // FR-R4-F03 — a landed append ends only the state a write failure caused.
    if (sink === 'audit' && isAuditIntegrityCause(this.sinks.audit.cause)) return;
    this.sinks = { ...this.sinks, [sink]: healthySink(sink) };
    this.notify();
  }

  /**
   * FR-R4-F03 (FR-017; R17) — the operator's reset ends a history finding. Clears the audit sink only
   * when its cause is one of `codes`, so a broken link, and a write failure, are never cleared by it.
   */
  public clearAuditIntegrity(codes: readonly AuditIntegrityCause[]): void {
    const { cause } = this.sinks.audit;
    if (cause === null || !(codes as readonly string[]).includes(cause)) return;
    this.sinks = { ...this.sinks, audit: healthySink('audit') };
    this.notify();
  }

  public reset(): void {
    this.sinks = healthySinks();
    this.notify();
  }

  public getSnapshot(): EvidenceHealthSnapshot {
    const overall: EvidenceOverallStatus = this.sinks.audit.status === 'unavailable'
      ? 'unavailable'
      : this.sinks.rawTranscript.status === 'degraded' ||
          this.sinks.runtimeLog.status === 'degraded' ||
          this.sinks.metricsRollup.status === 'degraded' ||
          this.sinks.historyPointer.status === 'degraded' ||
          this.sinks.auditCheckpoint.status === 'degraded' ||
          this.sinks.transport.status === 'degraded' ||
          this.sinks.verboseDiagnostics.status === 'degraded'
        ? 'degraded'
        : 'healthy';
    // FR-R3-106 (FR-075) — the drop counts ride along, and deliberately do NOT feed
    // `overall`. A drop means the transcript is incomplete, not that a sink is failing: the
    // cap did its job and the run continued. Folding it into `overall` would put the whole
    // surface amber for a working system, which is how a status people learn to ignore gets
    // made.
    return Object.freeze({ overall, ...this.sinks, transportDrops: this.transportDrops });
  }

  /**
   * Record the transport sink's current refusal counts.
   *
   * Absolute values rather than a delta, because the sink already keeps a cumulative total
   * and two counters that must be kept in step is how they come to disagree. Called from
   * wherever the sink is observed; until then the reported value is zero, which is the
   * truthful reading of "the sink has refused nothing that anyone has told us about".
   */
  public noteTransportDrops(counts: TransportDropCounts): void {
    if (
      counts.lines === this.transportDrops.lines &&
      counts.bytes === this.transportDrops.bytes
    ) {
      return;
    }
    this.transportDrops = { lines: counts.lines, bytes: counts.bytes };
    this.notify();
  }

  public subscribe(listener: EvidenceHealthListener): EvidenceHealthDisposable {
    this.listeners.add(listener);
    listener(this.getSnapshot());
    return { dispose: () => this.listeners.delete(listener) };
  }

  private notify(): void {
    const snapshot = this.getSnapshot();
    for (const listener of this.listeners) {
      try {
        listener(snapshot);
      } catch {
        // Health observers are diagnostics only and cannot break sink writes.
      }
    }
  }
}

export const IDLE_EVIDENCE_HEALTH: EvidenceHealthSnapshot = new EvidenceHealthMonitor().getSnapshot();
