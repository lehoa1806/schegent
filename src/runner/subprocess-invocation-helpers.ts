/**
 * R-24 — Cohesive subprocess lifecycle helpers shared between `ProcessLifecycleRunner`
 * and `ClaudeCliRunner` (pre-spawn diagnostic preparation, `.unref()` deadline timers,
 * post-spawn failure teardown, and `exited` sidecar event construction).
 *
 * Callers keep their own `spawn`/`safeSpawn`, `writePromptToStdin(child, ...)`, and
 * `waitForChildCompletion(child)` sites directly so lint gates
 * (`stdin-write-requires-error-handler.test.ts`, `invocations-forward-env-policy.test.ts`,
 * and Hard Rule 29) remain locally auditable.
 *
 * Zero `vscode` imports.
 */

import { VerboseDiagnosticWriter } from '../audit/verbose-diagnostic-writer';
import type { MonitorSidecarEvent, TreeAttribution } from '../contracts/backend-runner';
import type { SanitizedLogger } from '../lib/logger';
import { combineStreamScans, type IncrementalFatalScanner } from '../lib/incremental-fatal-scanner';
import type { EvidenceHealthReporter } from '../services/evidence-health/evidence-health-monitor';
import {
  armedMaxDurationMs,
  clampTimeoutMs,
  type InvocationRequest,
  type VerboseDiagnosticTarget
} from './invocation-result';
import type { ZippedStreamBuffer } from './zipped-stream-buffer';

export interface PreparedDiagnosticTee {
  readonly target: VerboseDiagnosticTarget;
  readonly writer: VerboseDiagnosticWriter;
}

export async function prepareInvocationDiagnosticTee(
  target: VerboseDiagnosticTarget,
  logger: SanitizedLogger,
  evidenceHealth?: EvidenceHealthReporter
): Promise<PreparedDiagnosticTee> {
  const writer = new VerboseDiagnosticWriter(logger, evidenceHealth);
  await writer.prepare(target);
  return { target, writer };
}

export function invocationTreeAttribution(request: InvocationRequest): TreeAttribution {
  return {
    runId: request.runId ?? null,
    phase: request.phase,
    iteration: request.iteration
  };
}

export function armInvocationDeadlineTimer(
  request: InvocationRequest,
  onExpired: (boundMs: number) => void
): NodeJS.Timeout | null {
  const boundMs = armedMaxDurationMs(request);
  if (boundMs === null) return null;
  const timer = setTimeout(() => onExpired(boundMs), clampTimeoutMs(boundMs));
  timer.unref();
  return timer;
}

export function buildExitedSidecarEvent(params: {
  readonly request: InvocationRequest;
  readonly invocationId: string;
  readonly child: { readonly signalCode?: NodeJS.Signals | null };
  readonly exitCode: number | null;
  readonly completionSignal: NodeJS.Signals | null;
  readonly killed: boolean;
  readonly timedOut: boolean;
  readonly deadlineExceeded: boolean;
  readonly stdoutBuffer: ZippedStreamBuffer;
  readonly stderrBuffer: ZippedStreamBuffer;
}): MonitorSidecarEvent {
  const signal = params.completionSignal ?? params.child.signalCode ?? null;
  return {
    kind: 'exited',
    runId: params.request.runId ?? null,
    invocationId: params.invocationId,
    exitCode: params.exitCode,
    signal,
    killed: params.killed,
    timedOut: params.timedOut,
    ...(params.deadlineExceeded ? { deadlineExceeded: true } : {}),
    ...(params.request.attemptId !== undefined ? { attemptId: params.request.attemptId } : {}),
    streamHighWaterBytes:
      params.stdoutBuffer.highWaterRetainedBytes + params.stderrBuffer.highWaterRetainedBytes,
    streamObservedBytes: params.stdoutBuffer.totalBytes + params.stderrBuffer.totalBytes,
    streamTruncated: params.stdoutBuffer.truncated || params.stderrBuffer.truncated
  };
}

export function finalizeStreamsAndFatalScan(
  stdoutBuffer: ZippedStreamBuffer,
  stderrBuffer: ZippedStreamBuffer,
  stdoutScanner: IncrementalFatalScanner,
  stderrScanner: IncrementalFatalScanner
) {
  stdoutBuffer.finalize();
  stderrBuffer.finalize();
  stdoutScanner.finalize();
  stderrScanner.finalize();
  return combineStreamScans(stdoutScanner, stderrScanner);
}
