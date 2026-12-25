/**
 * Pure evidence-health contract types, cause vocabularies, and failure-cause
 * normalizer (`Round 10 L186`).
 *
 * Lives in `src/contracts/` so lower layers (`audit/`, `metrics/`, `lib/`) can
 * normalize failure causes and report health through `EvidenceHealthReporter`
 * without reverse-importing `src/services/evidence-health/evidence-health-monitor.ts`.
 *
 * Zero `vscode` imports.
 */
import type {
  EvidenceContinuationPolicy,
  EvidenceOverallStatus,
  EvidenceSinkHealth,
  EvidenceSinkStatus
} from './snapshot-vocabulary';

export type {
  EvidenceContinuationPolicy,
  EvidenceOverallStatus,
  EvidenceSinkHealth,
  EvidenceSinkStatus
};

export type EvidenceSinkName =
  | 'audit'
  | 'rawTranscript'
  | 'runtimeLog'
  | 'metricsRollup'
  | 'historyPointer'
  | 'auditCheckpoint'
  | 'transport'
  | 'verboseDiagnostics';

export interface TransportDropCounts {
  readonly lines: number;
  readonly bytes: number;
}

export interface EvidenceHealthSnapshot {
  readonly overall: EvidenceOverallStatus;
  readonly audit: EvidenceSinkHealth;
  readonly rawTranscript: EvidenceSinkHealth;
  readonly runtimeLog: EvidenceSinkHealth;
  readonly metricsRollup: EvidenceSinkHealth;
  readonly historyPointer: EvidenceSinkHealth;
  readonly auditCheckpoint: EvidenceSinkHealth;
  readonly transport: EvidenceSinkHealth;
  readonly verboseDiagnostics: EvidenceSinkHealth;
  readonly transportDrops: TransportDropCounts;
}

export const AUDIT_WRITE_CAUSES = [
  'permission-denied',
  'disk-full',
  'read-only-filesystem',
  'timeout',
  'path-refused',
  'partial-write',
  'io-error'
] as const;

export const AUDIT_INTEGRITY_CAUSES = [
  'chain-broken',
  'history-shorter',
  'history-missing'
] as const;

export type AuditWriteCause = (typeof AUDIT_WRITE_CAUSES)[number];
export type AuditIntegrityCause = (typeof AUDIT_INTEGRITY_CAUSES)[number];

export interface EvidenceHealthReporter {
  /** Returns true when this sink/cause transition should emit a warning. */
  reportFailure(sink: EvidenceSinkName, cause: string): boolean;
  reportSuccess(sink: EvidenceSinkName): void;
  clearAuditIntegrity?(codes: readonly AuditIntegrityCause[]): void;
  getSnapshot?(): EvidenceHealthSnapshot;
}

export interface EvidenceHealthDisposable {
  dispose(): void;
}

export type EvidenceHealthListener = (snapshot: EvidenceHealthSnapshot) => void;

export function pathRefusedWarning(sink: EvidenceSinkName): string {
  return `evidence-path-refused:${sink}`;
}

export const EVIDENCE_SINK_NAMES: readonly EvidenceSinkName[] = [
  'audit',
  'rawTranscript',
  'runtimeLog',
  'metricsRollup',
  'historyPointer',
  'auditCheckpoint',
  'transport',
  'verboseDiagnostics'
];

export function normalizeEvidenceFailureCause(cause: unknown): string {
  const raw = typeof cause === 'string' ? cause : 'unknown';
  switch (raw) {
    case 'EACCES':
    case 'EPERM':
    case 'permission-denied':
      return 'permission-denied';
    case 'ENOSPC':
    case 'disk-full':
      return 'disk-full';
    case 'EROFS':
    case 'read-only-filesystem':
      return 'read-only-filesystem';
    case 'ETIMEDOUT':
    case 'timeout':
      return 'timeout';
    case 'chain-broken':
    case 'history-shorter':
    case 'history-missing':
      return raw;
    case 'symlink-component':
    case 'outside-root':
    case 'invalid-segment':
    case 'stage-symlink-component':
    case 'stage-outside-root':
    case 'stage-not-owned':
    case 'path-refused':
      return 'path-refused';
    case 'checkpoint-unavailable':
    case 'corrupt':
    case 'version-unknown':
    case 'unreachable':
      return 'checkpoint-unavailable';
    case 'partial-write':
    case 'stream-error':
    case 'cleanup-failed':
    case 'configuration':
    case 'io-error':
    case 'corpus-unreadable':
      return raw;
    default:
      return 'io-error';
  }
}
