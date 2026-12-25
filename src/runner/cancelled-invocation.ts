/**
 * Shared pre-spawn cancellation output builder for CLI runners (L115).
 *
 * Zero `vscode` imports.
 */
import type { RawInvocationOutput } from './invocation-result';
import { ZippedStreamBuffer } from './zipped-stream-buffer';

export function cancelledInvocationOutput(
  command: string,
  startedAtMs: number
): RawInvocationOutput {
  const stdoutBuffer = new ZippedStreamBuffer();
  const stderrBuffer = new ZippedStreamBuffer();
  stdoutBuffer.finalize();
  stderrBuffer.finalize();
  return {
    stdoutBuffer,
    stderrBuffer,
    exitCode: null,
    killed: true,
    timedOut: false,
    durationMs: Math.max(0, Date.now() - startedAtMs),
    command
  };
}
