/**
 * Feature 352 (`S04`) — Pure backend invocation request/output wire shapes
 * relocated from `src/runner/invocation-result.ts` and `src/runner/native-review-launch.ts`
 * into `src/contracts/` so `src/contracts/backend-runner.ts` has zero reverse imports
 * into `src/runner/`.
 *
 * `src/runner/invocation-result.ts` and `src/runner/native-review-launch.ts` re-export
 * these declarations verbatim.
 */

import type {
  EffectiveSignature,
  FatalClassification
} from '../lib/fatal-signature-registry';
import type { AcpPromptBlock } from './acp-runtime';
import type { AcpTerminalReconciliation } from './acp-terminal-reconciliation';
import type { SpawnAdmissionDecision } from './containment-qualification';
import type { FrozenSkillSnapshot } from './frozen-skills';
import type { DeclaredCapabilitySet } from './phase-capabilities';
import type { Phase } from './phase-identity';
import type {
  NativeReviewKind,
  PhaseDefinitionEffort,
  PhaseSideEffects
} from './process-definitions';

/** Structural contract satisfied by `ZippedStreamBuffer` in `src/runner/zipped-stream-buffer.ts`. */
export interface InvocationStreamBuffer {
  readonly truncated: boolean;
  readonly totalBytes: number;
  readonly retainedBytes: number;
  readonly highWaterRetainedBytes: number;
  readonly retainedTailChunkCount: number;
  append(chunk: string): void;
  finalize(): boolean;
  decompressStream(): IterableIterator<string>;
  getTrailingLines(lineBudget: number): string;
}

export interface NativeReviewInvocation {
  readonly kind: NativeReviewKind;
  readonly mergeBase: string;
  readonly excludedPaths?: readonly string[];
  readonly resolvedScannerPath?: string;
  readonly resolvedScannerSha256?: string;
}

export interface VerboseDiagnosticTarget {
  readonly directory: string;
  readonly debugFile: string;
  readonly streamFile: string;
  readonly verboseLogFile: string;
  readonly workspaceRoot: string;
  readonly segments: readonly string[];
}

export interface InvocationOutputSink {
  write(stream: 'stdout' | 'stderr', chunk: string): boolean;
  onceDrain(stream: 'stdout' | 'stderr', callback: () => void): void;
}

export interface CancellationSignalLike {
  readonly aborted: boolean;
  addEventListener(
    event: 'abort',
    cb: () => void,
    options?: { readonly once?: boolean }
  ): void;
  removeEventListener?(event: 'abort', cb: () => void): void;
}

export interface InvocationRequest {
  readonly executableFileStamp?: string;
  phase: Phase;
  iteration: number;
  runId?: string;
  helperInvocation?: boolean;
  onBeforeSpawn?: (ctx?: { readonly helperInvocation?: boolean }) => Promise<void> | void;
  onAfterSpawn?: (pid: number | undefined) => Promise<void> | void;
  prompt: string;
  review?: NativeReviewInvocation;
  timeoutMs: number;
  maxDurationMs?: number;
  cliPath: string;
  cwd: string;
  env?: Record<string, string>;
  inheritProcessEnv?: boolean;
  processEnvAllowlist?: readonly string[];
  model?: string;
  effort?: PhaseDefinitionEffort;
  cancellationSignal?: CancellationSignalLike;
  verboseDiagnostics?: VerboseDiagnosticTarget;
  ephemeralVendorSessions?: boolean;
  isContinue?: boolean;
  sessionReuse?: boolean;
  resumeSessionId?: string;
  resumeSessionCostUsd?: number;
  capabilities?: DeclaredCapabilitySet;
  sideEffects?: PhaseSideEffects;
  phaseMessagePath?: string | null;
  frozenSkills?: readonly FrozenSkillSnapshot[];
  effectiveFatalSignatures?: ReadonlyArray<EffectiveSignature>;
  attemptId?: string;
  acpPromptBlocks?: readonly AcpPromptBlock[];
  resumeSessionOrigin?: 'acp' | 'legacy-cli';
  authorizedUpstreamInputPaths?: readonly string[];
  authorizedOutputPaths?: readonly string[];
  readonly phaseHandoffId?: string;
  readonly phaseHandoffRepresentationDigest?: string;
}

export interface RawInvocationOutput {
  stdoutBuffer: InvocationStreamBuffer;
  stderrBuffer: InvocationStreamBuffer;
  exitCode: number | null;
  killed: boolean;
  timedOut: boolean;
  deadlineExceeded?: boolean;
  completedAwaitingExit?: boolean;
  sawTerminalResult?: boolean;
  backgroundWorkOpenAtResult?: boolean;
  acpTurnSettled?: boolean;
  sessionCostBaselineUsd?: number;
  cliSessionCostUsd?: number;
  stdinDeliveryFailed?: boolean;
  stdinErrorCode?: string;
  durationMs: number;
  diagnosticWarnings?: ReadonlyArray<string>;
  diagnosticsCaptured?: boolean;
  command?: string;
  cliSessionId?: string;
  streamFatalMatch?: FatalClassification;
  admissionDecision?: SpawnAdmissionDecision;
  terminalReconciliation?: AcpTerminalReconciliation;
  streamPendingHighWaterBytes?: number;
}
