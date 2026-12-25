/**
 * FR-R6-F02 — Canonical cross-feature acceptance fixtures (F02-AC-01 through
 * F02-AC-10, FR-023, SC-013).
 *
 * Moved out of product source (`shared-contract-entry-boundary.ts`) in Round 10
 * (`L120`) so production modules carry no test fixtures.
 */

import type { ExecutionFence } from '../../../src/contracts/control-ledger';
import {
  SHARED_STORAGE_CONTRACT_VERSION,
  type AcpEventEnvelope,
  type ArtifactDescriptor,
  type ReportHandoffManifest,
  type SharedExecutionIdentity
} from '../../../src/contracts';

export interface SharedContractAcceptanceFixtureSet {
  readonly acceptanceIds: readonly [
    'F02-AC-01',
    'F02-AC-02',
    'F02-AC-03',
    'F02-AC-04',
    'F02-AC-05',
    'F02-AC-06',
    'F02-AC-07',
    'F02-AC-08',
    'F02-AC-09',
    'F02-AC-10'
  ];
  readonly defaultFence: ExecutionFence;
  readonly repeatTwiceAndRetryIdentities: {
    readonly occurrence1Attempt1: SharedExecutionIdentity;
    readonly occurrence2Attempt1: SharedExecutionIdentity;
    readonly occurrence2Attempt2Retry: SharedExecutionIdentity;
  };
  readonly legacyRecordMissingModelAndSession: Readonly<Record<string, unknown>>;
  readonly unknownFutureVersionRecord: Readonly<Record<string, unknown>>;
  readonly retiredFormatRecord: Readonly<Record<string, unknown>>;
  readonly pinnedArtifactDescriptor: ArtifactDescriptor;
  readonly unpinnedExpiredArtifactDescriptor: ArtifactDescriptor;
  readonly growingLiveLogDescriptor: ArtifactDescriptor;
  readonly initialReportManifest: ReportHandoffManifest;
  readonly regeneratedHandoffManifest: ReportHandoffManifest;
  readonly acpEvents: {
    readonly liveTurnCompletedWithStopReason: AcpEventEnvelope;
    readonly eventWithoutProducerId: AcpEventEnvelope;
    readonly staleGenerationEvent: AcpEventEnvelope;
  };
}

const DEFAULT_FENCE: ExecutionFence = Object.freeze({
  primacyClaim: 'primacy-win-1',
  queueClaim: 'lease-q-main-1',
  rootGeneration: 1
});

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    for (const nested of Object.values(value as Record<string, unknown>)) {
      deepFreeze(nested);
    }
    Object.freeze(value);
  }
  return value;
}

export const SHARED_CONTRACT_ACCEPTANCE_FIXTURES: SharedContractAcceptanceFixtureSet =
  deepFreeze<SharedContractAcceptanceFixtureSet>({
    acceptanceIds: [
      'F02-AC-01',
      'F02-AC-02',
      'F02-AC-03',
      'F02-AC-04',
      'F02-AC-05',
      'F02-AC-06',
      'F02-AC-07',
      'F02-AC-08',
      'F02-AC-09',
      'F02-AC-10'
    ],
    defaultFence: DEFAULT_FENCE,
    repeatTwiceAndRetryIdentities: {
      occurrence1Attempt1: {
        schemaVersion: SHARED_STORAGE_CONTRACT_VERSION,
        workspaceId: 'ws-canonical-01',
        queueId: 'queue-main',
        rootExecutionId: 'run-root-100',
        invocationId: 'frame-repeat-pass-1',
        occurrenceNodePath: 'workflow/repeat-body/implement',
        occurrenceIndex: 1,
        attemptId: 'att-occ1-try1',
        attemptOrdinal: 1,
        executionFence: DEFAULT_FENCE,
        knownIdentities: [
          'workspaceId',
          'queueId',
          'rootExecutionId',
          'invocationId',
          'occurrenceNodePath',
          'attemptId'
        ],
        missingIdentityReasons: { providerSessionId: 'provider-session-unreported' },
        identifierAliases: {}
      },
      occurrence2Attempt1: {
        schemaVersion: SHARED_STORAGE_CONTRACT_VERSION,
        workspaceId: 'ws-canonical-01',
        queueId: 'queue-main',
        rootExecutionId: 'run-root-100',
        invocationId: 'frame-repeat-pass-2',
        occurrenceNodePath: 'workflow/repeat-body/implement',
        occurrenceIndex: 2,
        attemptId: 'att-occ2-try1',
        attemptOrdinal: 1,
        executionFence: DEFAULT_FENCE,
        knownIdentities: [
          'workspaceId',
          'queueId',
          'rootExecutionId',
          'invocationId',
          'occurrenceNodePath',
          'attemptId'
        ],
        missingIdentityReasons: { providerSessionId: 'provider-session-unreported' },
        identifierAliases: {}
      },
      occurrence2Attempt2Retry: {
        schemaVersion: SHARED_STORAGE_CONTRACT_VERSION,
        workspaceId: 'ws-canonical-01',
        queueId: 'queue-main',
        rootExecutionId: 'run-root-100',
        invocationId: 'frame-repeat-pass-2',
        occurrenceNodePath: 'workflow/repeat-body/implement',
        occurrenceIndex: 2,
        attemptId: 'att-occ2-try2',
        attemptOrdinal: 2,
        executionFence: DEFAULT_FENCE,
        knownIdentities: [
          'workspaceId',
          'queueId',
          'rootExecutionId',
          'invocationId',
          'occurrenceNodePath',
          'attemptId'
        ],
        missingIdentityReasons: { providerSessionId: 'provider-session-unreported' },
        identifierAliases: {}
      }
    },
    legacyRecordMissingModelAndSession: {
      version: 1,
      recordId: 'legacy-phase-rec-01',
      runId: 'run-legacy-01',
      queueId: 'queue-main',
      phaseType: 'implement',
      iteration: 1,
      durationMs: 4200,
      costUsd: 0.125
    },
    unknownFutureVersionRecord: {
      schemaVersion: 99,
      recordId: 'future-rec-99',
      rootExecutionId: 'run-future-99',
      queueId: 'queue-main',
      newFutureField: { preserved: true }
    },
    retiredFormatRecord: {
      kind: 'RetiredPipelineV0',
      recordId: 'retired-pipeline-01',
      steps: ['specify', 'implement']
    },
    pinnedArtifactDescriptor: {
      schemaVersion: SHARED_STORAGE_CONTRACT_VERSION,
      artifactId: 'art-pinned-01',
      originAttemptId: 'att-occ2-try2',
      originAttemptTerminalStatus: 'failed',
      kind: 'checkpoint',
      immutableVersion: 1,
      digestAlgorithm: 'sha256',
      digestHex: 'a'.repeat(64),
      byteSize: 4096,
      createdAtUtc: '2026-11-09T08:00:00Z',
      sensitivity: 'redacted-content',
      validationState: 'verified',
      availability: 'present',
      retentionClass: 'active-and-recovery-required-metadata',
      displayName: 'recovery-checkpoint-attempt-2.patch',
      hostPrivateFilePath: '/Users/operator/.schegent/artifacts/art-pinned-01.patch',
      pins: [
        {
          pinId: 'pin-recovery-01',
          ownerId: 'recovery-manifest-01',
          purpose: 'paused-recovery'
        }
      ]
    },
    unpinnedExpiredArtifactDescriptor: {
      schemaVersion: SHARED_STORAGE_CONTRACT_VERSION,
      artifactId: 'art-expired-02',
      originAttemptId: 'att-occ1-try1',
      originAttemptTerminalStatus: 'completed',
      kind: 'diagnostic',
      immutableVersion: 1,
      digestAlgorithm: 'sha256',
      digestHex: 'b'.repeat(64),
      byteSize: 2048,
      createdAtUtc: '2026-07-01T08:00:00Z',
      sensitivity: 'metadata-only',
      validationState: 'verified',
      availability: 'present',
      retentionClass: 'new-terminal-execution-usage-detail',
      displayName: 'diagnostic-summary.json',
      pins: []
    },
    growingLiveLogDescriptor: {
      schemaVersion: SHARED_STORAGE_CONTRACT_VERSION,
      artifactId: 'art-livelog-03',
      originAttemptId: 'att-occ2-try2',
      originAttemptTerminalStatus: 'in-flight',
      kind: 'live-log-segment',
      immutableVersion: 1,
      digestAlgorithm: 'sha256',
      digestHex: null,
      byteSize: 1024,
      createdAtUtc: '2026-11-09T09:00:00Z',
      sensitivity: 'redacted-content',
      validationState: 'unverified-live-prefix',
      availability: 'present',
      retentionClass: 'transcripts-diagnostics-checkpoints-audit-catalog',
      displayName: 'attempt-2-live.log',
      growingLog: {
        generation: 1,
        extentBytes: 1024,
        finalized: false
      },
      pins: []
    },
    initialReportManifest: {
      schemaVersion: SHARED_STORAGE_CONTRACT_VERSION,
      manifestId: 'report-manifest-cutoff-2',
      kind: 'report',
      sourceCutoff: {
        maxAcceptedSeq: 2,
        snapshotRevision: 10,
        capturedAtUtc: '2026-11-09T09:00:00Z'
      },
      calculationVersion: 'f06-v1',
      filters: { queueId: 'queue-main' },
      ordering: ['acceptedSeq ASC', 'attemptId ASC'],
      timezone: 'UTC',
      coverage: {
        completeness: 'known',
        retainedRowCount: 2,
        omittedRowCount: 0
      },
      omissions: [],
      grantsExecutionAuthority: false
    },
    regeneratedHandoffManifest: {
      schemaVersion: SHARED_STORAGE_CONTRACT_VERSION,
      manifestId: 'handoff-manifest-cutoff-4',
      kind: 'handoff',
      sourceCutoff: {
        maxAcceptedSeq: 4,
        snapshotRevision: 14,
        capturedAtUtc: '2026-11-09T09:05:00Z'
      },
      calculationVersion: 'f15-v1',
      filters: { rootExecutionId: 'run-root-100' },
      ordering: ['acceptedSeq ASC'],
      timezone: 'UTC',
      coverage: {
        completeness: 'partial',
        detailCutoffUtc: '2026-11-01T00:00:00Z',
        retainedRowCount: 4,
        omittedRowCount: 1
      },
      omissions: [
        {
          code: 'expired',
          count: 1,
          explanation: 'One older attempt detail expired under the 90-day retention policy; aggregate totals remain intact.'
        }
      ],
      grantsExecutionAuthority: false
    },
    acpEvents: {
      liveTurnCompletedWithStopReason: {
        profileId: 'claude-acp-default',
        profileRevision: 1,
        connectionGeneration: 3,
        acpSessionId: 'acp-sess-100',
        turnId: 'turn-200',
        jsonRpcRequestId: 'req-local-7',
        producerEventId: 'prod-evt-9001',
        hostReceiveSeq: 1,
        observedAtUtc: '2026-11-09T09:10:00Z',
        messageKind: 'turn-completed',
        stopReason: 'end_turn',
        observedBridgeProviderSession: {
          providerSessionId: 'prov-sess-claude-xyz',
          backend: 'claude',
          accountAlias: 'acct-alias-work'
        },
        usageDelta: {
          counterScope: 'attempt-incremental',
          inputTokens: 1200n,
          outputTokens: 350n
        }
      },
      eventWithoutProducerId: {
        profileId: 'claude-acp-default',
        profileRevision: 1,
        connectionGeneration: 3,
        acpSessionId: 'acp-sess-100',
        turnId: 'turn-200',
        hostReceiveSeq: 2,
        observedAtUtc: '2026-11-09T09:10:05Z',
        messageKind: 'session-update'
      },
      staleGenerationEvent: {
        profileId: 'claude-acp-default',
        profileRevision: 1,
        connectionGeneration: 2,
        acpSessionId: 'acp-sess-100',
        turnId: 'turn-199',
        producerEventId: 'prod-evt-8999',
        hostReceiveSeq: 3,
        observedAtUtc: '2026-11-09T09:10:06Z',
        messageKind: 'turn-completed',
        stopReason: 'end_turn'
      }
    }
  });
