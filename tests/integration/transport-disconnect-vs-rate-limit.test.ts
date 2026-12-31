import { DEFAULT_ACP_RUNTIME_PORTS } from '../../src/services/acp-runtime/default-runner-ports';
/**
 * Round 9 Wave 2.4(c) — Controlled shipped-transport comparison of:
 *   1. Pre-prompt transport disconnect (`transport-closed` during initialize/session setup)
 *   2. Mid-prompt transport disconnect (`transport-closed` after prompt dispatch -> `acp-turn-uncertain`)
 *   3. Positive provider rate-limit signal (`rate_limit_event` with `status: 'rejected'` & `resetsAt`)
 *
 * Traces all three cases end-to-end through `AcpBackedRunner` -> `unwrapStreamJson` ->
 * `parseAuditLogBlock` -> `detectRateLimit` -> `parseInvocation` -> `applyPhaseTerminalReconciliation` ->
 * `PhaseSequencer.nextAction(...)` so disconnect failures are verified distinct from rate-limit
 * pause/delayed-retry classifications.
 */

import { describe, expect, it, vi } from 'vitest';
import type { BackendRunner } from '../../src/contracts/backend-runner';
import { mapOutcome } from '../../src/controller/phase-outcome-mapper';
import { applyPhaseTerminalReconciliation } from '../../src/controller/phase-terminal-reconciliation';
import { transition } from '../../src/controller/phase';
import { toDelayedRetryCause } from '../../src/lib/rate-limit-backoff';
import { parseAuditLogBlock } from '../../src/parser/audit-log-parser';
import { detectCreditError } from '../../src/parser/credit-error-detector';
import { parseInvocation } from '../../src/parser/stdout-parser';
import { unwrapStreamJson } from '../../src/parser/stream-json-unwrapper';
import { AcpBackedRunner } from '../../src/runner/acp-backed-runner';
import type { RawInvocationOutput } from '../../src/runner/invocation-result';

function makeDummyInner(): BackendRunner {
  return {
    hasActiveProcess: false,
    invoke: vi.fn(async () => {
      throw new Error('legacy CLI fallback must not run');
    }),
    cancelActive: vi.fn(() => false),
    close: vi.fn(() => {}),
    settleTeardowns: vi.fn(async () => [])
  };
}

function makeControlledTransport(mode: 'pre-prompt-disconnect' | 'mid-prompt-disconnect' | 'rate-limit') {
  return vi.fn((_launch: unknown) => {
    const stdoutListeners: Array<(chunk: Uint8Array) => void> = [];
    const stderrListeners: Array<(chunk: Uint8Array) => void> = [];
    const closeListeners: Array<() => void> = [];
    let closed = false;
    const closeNow = (): void => {
      if (closed) return;
      closed = true;
      queueMicrotask(() => {
        for (const listener of closeListeners) listener();
      });
    };
    const emitStdout = (obj: unknown): void => {
      const bytes = Buffer.from(`${JSON.stringify(obj)}\n`, 'utf8');
      queueMicrotask(() => {
        for (const listener of stdoutListeners) listener(bytes);
      });
    };
    const emitStderr = (line: string): void => {
      const bytes = Buffer.from(`${line}\n`, 'utf8');
      queueMicrotask(() => {
        for (const listener of stderrListeners) listener(bytes);
      });
    };

    return {
      pid: undefined,
      write(line: string): void {
        const msg = JSON.parse(line.trim()) as { id?: number; method?: string };
        if (msg.method === 'initialize') {
          if (mode === 'pre-prompt-disconnect') {
            emitStderr('Error: socket hang up / ECONNRESET before session');
            closeNow();
            return;
          }
          emitStdout({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              protocolVersion: 1,
              agentInfo: { name: 'claude-bridge', version: '1.0.0' },
              agentCapabilities: { loadSession: true, promptCapabilities: { embeddedContext: true } }
            }
          });
        } else if (msg.method === 'session/new') {
          emitStdout({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-conn-1' } });
        } else if (msg.method === 'session/prompt') {
          if (mode === 'mid-prompt-disconnect') {
            // Emit partial assistant text, then drop transport mid-turn without terminal result.
            emitStdout({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: 'sess-conn-1',
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: 'Working on edits before connection dropped...' }
                }
              }
            });
            closeNow();
            return;
          }
          // Positive provider rate-limit signal carrying a future resetsAt epoch.
          const futureResetsAtSec = Math.floor((Date.now() + 15 * 60 * 1000) / 1000);
          emitStdout({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: 'sess-conn-1',
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: {
                  type: 'text',
                  text: `${JSON.stringify({
                    type: 'rate_limit_event',
                    rate_limit_info: {
                      status: 'rejected',
                      resetsAt: futureResetsAtSec,
                      rateLimitType: 'five_hour'
                    }
                  })}\nRate limit exceeded; resets at ${new Date(futureResetsAtSec * 1000).toISOString()}\n`
                }
              }
            }
          });
          emitStdout({
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32000, message: 'Rate limit exceeded' }
          });
        }
      },
      onStdout(listener: (chunk: Uint8Array) => void) {
        stdoutListeners.push(listener);
      },
      onStderr(listener: (chunk: Uint8Array) => void) {
        stderrListeners.push(listener);
      },
      onClose(listener: () => void) {
        closeListeners.push(listener);
      },
      async close() {
        closeNow();
      },
      isProcessTreeGone: () => true
    };
  });
}

function classifyThroughPipeline(raw: RawInvocationOutput) {
  const unwrapped = unwrapStreamJson(raw.stdoutBuffer);
  const stderrText = raw.stderrBuffer.toString();
  const audit = parseAuditLogBlock(unwrapped.text);
  const rateLimit = detectCreditError(unwrapped.text, stderrText, raw.exitCode);
  const parsed = parseInvocation({
    stdout: unwrapped.text,
    stderr: stderrText,
    exitCode: raw.exitCode,
    rateLimit,
    auditEntry: audit.entry,
    auditWarnings: audit.warnings,
    region: audit.region,
    textSource: unwrapped.textSource,
    apiError: unwrapped.apiError,
    turnEnd: {
      ...(raw.completedAwaitingExit !== undefined
        ? { completedAwaitingExit: raw.completedAwaitingExit }
        : {}),
      ...(raw.backgroundWorkOpenAtResult !== undefined
        ? { backgroundWorkOpenAtResult: raw.backgroundWorkOpenAtResult }
        : {}),
      ...(raw.acpTurnSettled !== undefined ? { acpTurnSettled: raw.acpTurnSettled } : {}),
      killed: raw.killed
    }
  });
  const reconciled = applyPhaseTerminalReconciliation(parsed, raw);
  const outcome = reconciled.forceFailed
    ? 'failed'
    : mapOutcome(reconciled.result, raw.exitCode);
  const action = transition({
    phase: 'speckit-specify',
    outcome,
    iteration: 1,
    iterationCap: 3
  });
  const delayedCause = action.kind === 'halt' ? toDelayedRetryCause(action.cause) : null;
  return { parsed, reconciled, outcome, action, delayedCause };
}

describe('Round 9 Wave 2.4(c) — Shipped ACP transport disconnect vs. positive rate-limit comparison', () => {
  it('classifies pre-prompt disconnect, mid-prompt disconnect (acp-turn-uncertain), and positive rate_limit_event distinctly', async () => {
    // 1. Pre-prompt transport disconnect (transport drops before prompt dispatch).
    const preRunner = new AcpBackedRunner({
      runtimePorts: DEFAULT_ACP_RUNTIME_PORTS,
      kind: 'claude',
      inner: makeDummyInner(),
      platform: { os: 'darwin', arch: 'arm64', locality: 'local' },
      bridgeScriptPath: '/ext/dist/acp-stdio-bridge.js',
      launchTransport: makeControlledTransport('pre-prompt-disconnect')
    });
    const preRaw = await preRunner.invoke({
      cliPath: '/usr/local/bin/claude',
      cwd: '/tmp',
      prompt: 'Run pre-prompt disconnect probe',
      phase: 'speckit-specify',
      iteration: 1,
      timeoutMs: 5_000,
      runId: 'run-conn-pre'
    });
    expect(preRaw.exitCode).toBe(1);
    expect(preRaw.diagnosticWarnings?.some((w) => w.startsWith('acp-open-refused:'))).toBe(true);
    const preVerdict = classifyThroughPipeline(preRaw);
    expect(preVerdict.reconciled.result.kind).not.toBe('rate_limited');
    expect(preVerdict.delayedCause).toBe('transient_error');
    expect(preVerdict.action.kind).toBe('halt');
    if (preVerdict.action.kind === 'halt') {
      expect(preVerdict.action.status).toBe('paused');
    }

    // 2. Mid-prompt transport disconnect (prompt dispatched, transport drops before terminal result).
    const midRunner = new AcpBackedRunner({
      runtimePorts: DEFAULT_ACP_RUNTIME_PORTS,
      kind: 'claude',
      inner: makeDummyInner(),
      platform: { os: 'darwin', arch: 'arm64', locality: 'local' },
      bridgeScriptPath: '/ext/dist/acp-stdio-bridge.js',
      launchTransport: makeControlledTransport('mid-prompt-disconnect')
    });
    const midRaw = await midRunner.invoke({
      cliPath: '/usr/local/bin/claude',
      cwd: '/tmp',
      prompt: 'Run mid-prompt disconnect probe',
      phase: 'speckit-specify',
      iteration: 1,
      timeoutMs: 5_000,
      runId: 'run-conn-mid'
    });
    expect(midRaw.terminalReconciliation?.status).toBe('uncertain');
    const midVerdict = classifyThroughPipeline(midRaw);
    expect(midVerdict.reconciled.forceFailed).toBe(true);
    expect(midVerdict.reconciled.result.kind).toBe('malformed');
    expect(
      midVerdict.reconciled.result.kind === 'malformed' &&
        midVerdict.reconciled.result.warnings.includes('acp-turn-uncertain')
    ).toBe(true);
    // Mid-prompt disconnect fails closed (halt/failed, zero delayed retry) rather than retrying uncertain side effects.
    expect(midVerdict.delayedCause).toBeNull();
    expect(midVerdict.action.kind).toBe('halt');
    if (midVerdict.action.kind === 'halt') {
      expect(midVerdict.action.status).toBe('failed');
      expect(midVerdict.action.cause).toBeUndefined();
    }

    // 3. Positive rate-limit signal through the same shipped ACP transport.
    const rlRunner = new AcpBackedRunner({
      runtimePorts: DEFAULT_ACP_RUNTIME_PORTS,
      kind: 'claude',
      inner: makeDummyInner(),
      platform: { os: 'darwin', arch: 'arm64', locality: 'local' },
      bridgeScriptPath: '/ext/dist/acp-stdio-bridge.js',
      launchTransport: makeControlledTransport('rate-limit')
    });
    const rlRaw = await rlRunner.invoke({
      cliPath: '/usr/local/bin/claude',
      cwd: '/tmp',
      prompt: 'Run positive rate-limit probe',
      phase: 'speckit-specify',
      iteration: 1,
      timeoutMs: 5_000,
      runId: 'run-conn-rl'
    });
    const rlVerdict = classifyThroughPipeline(rlRaw);
    expect(rlVerdict.parsed.kind).toBe('rate_limited');
    expect(rlVerdict.reconciled.result.kind).toBe('rate_limited');
    expect(rlVerdict.outcome).toBe('rate_limited');
    expect(rlVerdict.delayedCause).toBe('rate_limit');
    if (rlVerdict.parsed.kind === 'rate_limited') {
      expect(rlVerdict.parsed.resetsAtMs).toBeGreaterThan(Date.now());
    }
  });
});
