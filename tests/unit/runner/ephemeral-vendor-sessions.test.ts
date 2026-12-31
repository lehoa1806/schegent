import { DEFAULT_ACP_RUNTIME_PORTS } from '../../../src/services/acp-runtime/default-runner-ports';
import { EventEmitter } from 'node:events';
import { Readable, Writable } from 'node:stream';
import type { ChildProcess } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';

import type { AuditEntry } from '../../../src/audit/audit-entry';
import type { AuditLogWriter } from '../../../src/audit/audit-log-writer';
import { PhaseRunner } from '../../../src/controller/phase-runner';
import { SanitizedLogger } from '../../../src/lib/logger';
import { CreditWatchdog } from '../../../src/watchdog/credit-watchdog';
import type { SchegentStatusBar } from '../../../src/ui/status-bar';
import type { WorkspaceStateStore } from '../../../src/state/workspace-state';
import { AcpBackedRunner } from '../../../src/runner/acp-backed-runner';
import { AgyCliRunner } from '../../../src/runner/agy-cli';
import { ClaudeCliRunner, type SpawnFn } from '../../../src/runner/claude-cli';
import { CodexCliRunner } from '../../../src/runner/codex-cli';
import type { InvocationRequest, RawInvocationOutput } from '../../../src/runner/invocation-result';
import { PromptBuilder } from '../../../src/runner/prompt-builder';
import type { AcpTransport } from '../../../src/contracts/acp-runtime';
import { openAcpConnection } from '../../../src/services/acp-runtime/acp-client';
import {
  parseBridgeCliArgv,
  startAcpStdioBridgeServer
} from '../../../src/services/acp-runtime/bridges/acp-stdio-bridge';
import {
  getBuiltinAcpProfile,
  resolveAcpProfileLaunch
} from '../../../src/services/acp-runtime/profiles';
import type {
  ManagedCliChild,
  StdioLaunch
} from '../../../src/services/acp-runtime/stdio-transport';
import { ZippedStreamBuffer } from '../../../src/runner/zipped-stream-buffer';

interface FakeChild extends EventEmitter {
  stdin: Writable;
  stdout: Readable;
  stderr: Readable;
  killed: boolean;
  pid?: number;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  kill(signal?: NodeJS.Signals | number): boolean;
}

function makeFakeChild(): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.stdin = new Writable({ write(_c, _e, cb) { cb(); } });
  child.stdout = new Readable({ read() { /* no-op */ } });
  child.stderr = new Readable({ read() { /* no-op */ } });
  child.killed = false;
  child.pid = 7331;
  child.exitCode = null;
  child.signalCode = null;
  child.kill = vi.fn(() => {
    child.killed = true;
    return true;
  });
  return child;
}

function captureSpawn(): {
  readonly spawnFn: SpawnFn;
  readonly getLastArgs: () => readonly string[];
} {
  let lastArgs: readonly string[] = [];
  const spawnFn: SpawnFn = (_cmd, args) => {
    lastArgs = [...args];
    const child = makeFakeChild();
    setImmediate(() => {
      child.emit('exit', 0, null);
      child.emit('close', 0, null);
    });
    return child as unknown as ChildProcess;
  };
  return { spawnFn, getLastArgs: () => lastArgs };
}

const cleanStdout = [
  '=== SCHEGENT AUDIT LOG ===',
  'phase: speckit-specify',
  'files_created: []',
  'files_modified: []',
  'files_deleted: []',
  'commands_executed: []',
  'network_calls: ["none"]',
  'ruleset_switches: ["none"]',
  'notes: ok',
  '=== END AUDIT LOG ===',
  '[SCHEGENT_STATUS: CLEAR]'
].join('\n');

function makeRawOutput(): RawInvocationOutput {
  const stdoutBuffer = new ZippedStreamBuffer();
  stdoutBuffer.append(cleanStdout);
  stdoutBuffer.finalize();
  const stderrBuffer = new ZippedStreamBuffer();
  stderrBuffer.finalize();
  return {
    stdoutBuffer,
    stderrBuffer,
    exitCode: 0,
    killed: false,
    timedOut: false,
    durationMs: 10
  };
}

describe('FR-R9-04 — opt-in ephemeral vendor sessions (schegent.privacy.ephemeralVendorSessions)', () => {
  it('claude-cli omits --no-session-persistence by default and forwards --resume / -c', async () => {
    const cap = captureSpawn();
    const runner = new ClaudeCliRunner(cap.spawnFn);

    await runner.invoke({
      phase: 'speckit-plan',
      iteration: 1,
      prompt: 'hi',
      timeoutMs: 5_000,
      cliPath: 'claude',
      cwd: '/repo',
      isContinue: true,
      resumeSessionId: 'sess-123'
    });
    const resumeArgs = cap.getLastArgs();
    expect(resumeArgs).toContain('--resume');
    expect(resumeArgs).toContain('sess-123');
    expect(resumeArgs).not.toContain('--no-session-persistence');

    await runner.invoke({
      phase: 'speckit-plan',
      iteration: 2,
      prompt: 'hi',
      timeoutMs: 5_000,
      cliPath: 'claude',
      cwd: '/repo',
      isContinue: true,
      ephemeralVendorSessions: false
    });
    const contArgs = cap.getLastArgs();
    expect(contArgs).toContain('-c');
    expect(contArgs).not.toContain('--no-session-persistence');
  });

  it('claude-cli adds --no-session-persistence and suppresses -c and --resume when ephemeralVendorSessions is true', async () => {
    const cap = captureSpawn();
    const runner = new ClaudeCliRunner(cap.spawnFn);

    await runner.invoke({
      phase: 'speckit-plan',
      iteration: 1,
      prompt: 'hi',
      timeoutMs: 5_000,
      cliPath: 'claude',
      cwd: '/repo',
      isContinue: true,
      sessionReuse: true,
      resumeSessionId: 'sess-123',
      ephemeralVendorSessions: true
    });
    const argsWithResume = cap.getLastArgs();
    expect(argsWithResume).toContain('--no-session-persistence');
    expect(argsWithResume).not.toContain('--resume');
    expect(argsWithResume).not.toContain('sess-123');
    expect(argsWithResume).not.toContain('-c');

    await runner.invoke({
      phase: 'speckit-plan',
      iteration: 2,
      prompt: 'hi',
      timeoutMs: 5_000,
      cliPath: 'claude',
      cwd: '/repo',
      isContinue: true,
      ephemeralVendorSessions: true
    });
    const argsWithContinue = cap.getLastArgs();
    expect(argsWithContinue).toContain('--no-session-persistence');
    expect(argsWithContinue).not.toContain('-c');
  });

  it('codex-cli omits --ephemeral by default and adds exec --ephemeral when ephemeralVendorSessions is true', async () => {
    const cap = captureSpawn();
    const runner = new CodexCliRunner(cap.spawnFn);

    await runner.invoke({
      phase: 'speckit-plan',
      iteration: 1,
      prompt: 'hi',
      timeoutMs: 5_000,
      cliPath: 'codex',
      cwd: '/repo'
    });
    const defaultArgs = cap.getLastArgs();
    expect(defaultArgs).toEqual(['exec', '--json', '--sandbox', 'workspace-write']);

    await runner.invoke({
      phase: 'speckit-plan',
      iteration: 1,
      prompt: 'hi',
      timeoutMs: 5_000,
      cliPath: 'codex',
      cwd: '/repo',
      ephemeralVendorSessions: false
    });
    expect(cap.getLastArgs()).toEqual(defaultArgs);

    await runner.invoke({
      phase: 'speckit-plan',
      iteration: 1,
      prompt: 'hi',
      timeoutMs: 5_000,
      cliPath: 'codex',
      cwd: '/repo',
      ephemeralVendorSessions: true
    });
    expect(cap.getLastArgs()).toEqual([
      'exec',
      '--ephemeral',
      '--json',
      '--sandbox',
      'workspace-write'
    ]);
  });

  it('agy-cli leaves argv byte-identical when ephemeralVendorSessions is true (unsupported at 1.4.12)', async () => {
    const cap = captureSpawn();
    const runner = new AgyCliRunner(cap.spawnFn);

    await runner.invoke({
      phase: 'speckit-plan',
      iteration: 1,
      prompt: 'hi',
      timeoutMs: 5_000,
      cliPath: 'agy',
      cwd: '/repo'
    });
    const defaultArgs = cap.getLastArgs();

    await runner.invoke({
      phase: 'speckit-plan',
      iteration: 1,
      prompt: 'hi',
      timeoutMs: 5_000,
      cliPath: 'agy',
      cwd: '/repo',
      ephemeralVendorSessions: true
    });
    expect(cap.getLastArgs()).toEqual(defaultArgs);
  });

  it('PhaseRunner reads readEphemeralVendorSessions dynamically per invocation, suppressing pre-phase compaction and aligning phase-start flags on claude', async () => {
    let ephemeral = true;
    const seenRequests: InvocationRequest[] = [];
    const auditEntries: Array<Omit<AuditEntry, 'id' | 'timestamp'>> = [];
    let counter = 0;

    const fakeAuditWriter = {
      append: vi.fn(async (entry: Omit<AuditEntry, 'id' | 'timestamp'>): Promise<AuditEntry> => {
        auditEntries.push(entry);
        return { id: `a-${++counter}`, timestamp: '2026-12-07T00:00:00Z', ...entry };
      }),
      logPath: '/tmp/.schegent/audit.log'
    } as unknown as AuditLogWriter;

    const fakeRunner = {
      invoke: vi.fn(async (req: InvocationRequest) => {
        seenRequests.push(req);
        return makeRawOutput();
      }),
      cancelActive: vi.fn(() => false),
      hasActiveProcess: false
    } as unknown as ClaudeCliRunner;

    const phaseRunner = new PhaseRunner({
      runner: fakeRunner,
      promptBuilder: new PromptBuilder(),
      auditWriter: fakeAuditWriter,
      logger: new SanitizedLogger(),
      readEphemeralVendorSessions: () => ephemeral
    });

    // Invocation 1: ephemeral = true → NO compaction call, phase-start reports isContinue=false & sessionReuse=false, request has ephemeralVendorSessions=true.
    await phaseRunner.run({
      phase: 'speckit-specify',
      iteration: 1,
      iterationCap: 5,
      featureDescription: 'test',
      featureDir: null,
      cliPath: 'claude',
      cwd: '/repo',
      timeoutMs: 5_000,
      runId: 'run-ephemeral-1',
      isContinue: true,
      sessionReuse: true,
      resumeSessionId: 'sess-prior'
    });

    expect(seenRequests).toHaveLength(1);
    expect(seenRequests[0]!.ephemeralVendorSessions).toBe(true);
    expect(seenRequests[0]!.isContinue).toBeUndefined();
    expect(seenRequests[0]!.sessionReuse).toBeUndefined();
    expect(seenRequests[0]!.resumeSessionId).toBeUndefined();

    const firstStart = auditEntries.find((e) => e.eventType === 'phase-start');
    expect(firstStart?.payload.isContinue).toBe(false);
    expect(firstStart?.payload.sessionReuse).toBe(false);

    // Toggle setting off mid-session without reconstructing PhaseRunner.
    ephemeral = false;
    seenRequests.length = 0;
    auditEntries.length = 0;

    await phaseRunner.run({
      phase: 'speckit-specify',
      iteration: 2,
      iterationCap: 5,
      featureDescription: 'test',
      featureDir: null,
      cliPath: 'claude',
      cwd: '/repo',
      timeoutMs: 5_000,
      runId: 'run-ephemeral-1',
      isContinue: false,
      sessionReuse: true,
      resumeSessionId: 'sess-prior'
    });

    // Compaction + main phase invocation both occurred.
    expect(seenRequests.length).toBe(2);
    const mainReq = seenRequests[seenRequests.length - 1]!;
    expect(mainReq.ephemeralVendorSessions).toBeUndefined();
    expect(mainReq.sessionReuse).toBe(true);
    expect(mainReq.resumeSessionId).toBe('sess-prior');

    const secondStart = auditEntries.find((e) => e.eventType === 'phase-start');
    expect(secondStart?.payload.sessionReuse).toBe(true);
  });

  it('ACP bridge profile launch, CLI argv parser, and bridge server propagate ephemeralVendorSessions for claude and codex', async () => {
    const claudeLaunch = resolveAcpProfileLaunch({
      kind: 'claude',
      resolvedCliPath: '/usr/local/bin/claude',
      cwd: '/repo',
      env: { PATH: '/usr/bin:/bin' },
      ephemeralVendorSessions: true
    });
    expect(claudeLaunch.args).toContain('--ephemeral-vendor-sessions');
    const parsedClaude = parseBridgeCliArgv(claudeLaunch.args.slice(1), { PATH: '/usr/bin:/bin' });
    expect(parsedClaude?.ephemeralVendorSessions).toBe(true);

    const defaultClaudeLaunch = resolveAcpProfileLaunch({
      kind: 'claude',
      resolvedCliPath: '/usr/local/bin/claude',
      cwd: '/repo',
      env: { PATH: '/usr/bin:/bin' }
    });
    expect(defaultClaudeLaunch.args).not.toContain('--ephemeral-vendor-sessions');
    expect(parseBridgeCliArgv(defaultClaudeLaunch.args.slice(1), { PATH: '/usr/bin:/bin' })?.ephemeralVendorSessions).toBeUndefined();

    // End-to-end in-memory ACP bridge test for both claude and codex across 2 turns (verifying resume is suppressed).
    for (const backend of ['claude', 'codex'] as const) {
      const spawnedArgvs: string[][] = [];
      const stdoutListeners: ((chunk: Uint8Array) => void)[] = [];
      const stderrListeners: ((chunk: Uint8Array) => void)[] = [];
      const closeListeners: (() => void)[] = [];
      const stdinListeners: ((chunk: Uint8Array) => void)[] = [];
      const stdinCloseListeners: (() => void)[] = [];

      const server = startAcpStdioBridgeServer(
        {
          backend,
          cliPath: `/usr/local/bin/${backend}`,
          permissionFlags: backend === 'claude' ? ['--dangerously-skip-permissions'] : ['--sandbox', 'workspace-write'],
          ephemeralVendorSessions: true,
          env: { PATH: '/usr/bin:/bin' },
          spawnChild: (input: StdioLaunch): ManagedCliChild => {
            spawnedArgvs.push([...input.args]);
            const outCbs: ((chunk: Uint8Array) => void)[] = [];
            const errCbs: ((chunk: Uint8Array) => void)[] = [];
            let gone = false;
            let resolveExit!: (exit: { readonly code: number | null; readonly signal: NodeJS.Signals | null; readonly launchFailed: boolean }) => void;
            const exited = new Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null; readonly launchFailed: boolean }>((resolve) => {
              resolveExit = resolve;
            });
            return {
              pid: 4242,
              exited,
              writeStdin: () => true,
              endStdin: () => {
                setImmediate(() => {
                  const line =
                    backend === 'claude'
                      ? `${JSON.stringify({ type: 'result', subtype: 'success', session_id: 'vendor-sess-99', result: 'ok' })}\n`
                      : `${JSON.stringify({ type: 'thread.started', thread_id: 'vendor-thread-99' })}\n${JSON.stringify({ type: 'turn.completed' })}\n`;
                  const bytes = new TextEncoder().encode(line);
                  for (const cb of outCbs) cb(bytes);
                  gone = true;
                  resolveExit({ code: 0, signal: null, launchFailed: false });
                });
              },
              onStdout: (cb: (chunk: Uint8Array) => void) => { outCbs.push(cb); },
              onStderr: (cb: (chunk: Uint8Array) => void) => { errCbs.push(cb); },
              isProcessTreeGone: () => gone,
              terminate: async () => {
                gone = true;
                resolveExit({ code: null, signal: 'SIGTERM', launchFailed: false });
              }
            };
          }
        },
        {
          onStdin: (fn) => stdinListeners.push(fn),
          onStdinClose: (fn) => stdinCloseListeners.push(fn),
          writeStdout: (line) => {
            const bytes = new TextEncoder().encode(line);
            for (const fn of stdoutListeners) fn(bytes);
          },
          writeStderr: (text) => {
            const bytes = new TextEncoder().encode(text);
            for (const fn of stderrListeners) fn(bytes);
          }
        }
      );

      const transport: AcpTransport = {
        write: (line: string) => {
          const bytes = new TextEncoder().encode(line);
          for (const fn of stdinListeners) fn(bytes);
        },
        onStdout: (fn: (chunk: Uint8Array) => void) => stdoutListeners.push(fn),
        onStderr: (fn: (chunk: Uint8Array) => void) => stderrListeners.push(fn),
        onClose: (fn: () => void) => closeListeners.push(fn),
        async close() {
          for (const fn of stdinCloseListeners) fn();
          await server.close();
          for (const fn of closeListeners) fn();
        }
      };

      const opened = await openAcpConnection({
        profile: getBuiltinAcpProfile(backend, { platform: { os: 'darwin', arch: 'arm64' } }),
        generation: 1,
        launch: () => transport
      });
      expect(opened.ok).toBe(true);
      if (!opened.ok) throw new Error('bridge open failed');
      try {
        const session = await opened.connection.newSession('/repo');
        expect(session.ok).toBe(true);
        if (!session.ok) throw new Error('session open failed');
        await opened.connection.prompt({
          sessionId: session.sessionId,
          attemptId: 'att-1',
          rootId: 'root-1',
          blocks: [{ type: 'text', text: 'turn 1' }]
        });
        await opened.connection.prompt({
          sessionId: session.sessionId,
          attemptId: 'att-2',
          rootId: 'root-1',
          blocks: [{ type: 'text', text: 'turn 2' }]
        });
      } finally {
        await opened.connection.close();
      }

      expect(spawnedArgvs).toHaveLength(2);
      if (backend === 'claude') {
        expect(spawnedArgvs[0]).toContain('--no-session-persistence');
        expect(spawnedArgvs[1]).toContain('--no-session-persistence');
        expect(spawnedArgvs[1]).not.toContain('--resume');
      } else {
        expect(spawnedArgvs[0]!.slice(0, 2)).toEqual(['exec', '--ephemeral']);
        expect(spawnedArgvs[1]!.slice(0, 2)).toEqual(['exec', '--ephemeral']);
        expect(spawnedArgvs[1]).not.toContain('resume');
      }
    }
  });

  it('CreditWatchdog forwards ephemeralVendorSessions dynamically on /status polls when enabled', async () => {
    let ephemeral = true;
    const seen: InvocationRequest[] = [];
    const runner = {
      invoke: vi.fn(async (req: InvocationRequest) => {
        seen.push(req);
        return makeRawOutput();
      }),
      cancelActive: vi.fn(() => false),
      hasActiveProcess: false
    } as unknown as ClaudeCliRunner;
    const now = Date.now();
    const pausedRun = {
      id: 'run-credit-1',
      status: 'paused_credits',
      creditPause: { pausedAt: now, windowStartedAt: now, stoppedAt: null }
    };
    const fakeStore = {
      getRunMap: () => ({ default: pausedRun }),
      getWatchdog: () => ({ paused: true, nextPollAt: now + 60_000, pollCount: 0 }),
      updateWatchdog: vi.fn(async () => undefined),
      updateRun: vi.fn(async () => undefined)
    } as unknown as WorkspaceStateStore;
    const fakeStatusBar = {
      updateWindow: vi.fn(),
      update: vi.fn()
    } as unknown as SchegentStatusBar;

    const watchdog = new CreditWatchdog(
      () => runner,
      fakeStore,
      fakeStatusBar,
      new SanitizedLogger(),
      {
        pollIntervalMs: 60_000,
        cliPath: 'claude',
        cwd: '/repo',
        timeoutMs: 5_000,
        environmentPolicy: { mode: 'minimal', inheritProcessEnv: false },
        readEphemeralVendorSessions: () => ephemeral
      },
      async () => undefined
    );
    try {
      await watchdog.pollNow();
      expect(seen).toHaveLength(1);
      expect(seen[0]!.prompt).toBe('/status');
      expect(seen[0]!.ephemeralVendorSessions).toBe(true);

      ephemeral = false;
      await watchdog.pollNow();
      expect(seen).toHaveLength(2);
      expect(seen[1]!.ephemeralVendorSessions).toBeUndefined();
    } finally {
      watchdog.dispose();
    }
  });

  it('AcpBackedRunner suppresses bridge session-binding lookup and persistence when ephemeralVendorSessions is true', async () => {
    const getBinding = vi.fn(() => {
      throw new Error('sessionBindingStore.getBinding must NOT be consulted when ephemeralVendorSessions is true');
    });
    const putBinding = vi.fn();
    const capturedPrompts: string[] = [];

    const launchTransport = vi.fn((_launch: unknown) => {
      const stdoutListeners: Array<(chunk: Uint8Array) => void> = [];
      const closeListeners: Array<() => void> = [];
      const emit = (obj: unknown): void => {
        const bytes = Buffer.from(`${JSON.stringify(obj)}\n`, 'utf8');
        queueMicrotask(() => {
          for (const listener of stdoutListeners) listener(bytes);
        });
      };
      return {
        pid: undefined,
        write(line: string): void {
          const msg = JSON.parse(line.trim()) as { id?: number; method?: string };
          if (msg.method === 'initialize') {
            emit({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                protocolVersion: 1,
                agentInfo: { name: 'codex-bridge', version: '1.0.0' },
                agentCapabilities: { loadSession: true, promptCapabilities: { embeddedContext: true } }
              }
            });
          } else if (msg.method === 'session/new') {
            emit({
              jsonrpc: '2.0',
              id: msg.id,
              result: { sessionId: 'ephemeral-sess-1', _meta: { providerSessionId: '0195a000-0000-7000-8000-000000000001' } }
            });
          } else if (msg.method === 'session/prompt') {
            capturedPrompts.push(line);
            emit({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
          }
        },
        onStdout(listener: (chunk: Uint8Array) => void) {
          stdoutListeners.push(listener);
        },
        onStderr() {},
        onClose(listener: () => void) {
          closeListeners.push(listener);
        },
        async close() {
          for (const listener of closeListeners) listener();
        },
        isProcessTreeGone: () => true
      };
    });

    const dummyInner = {
      hasActiveProcess: false,
      invoke: vi.fn(async () => {
        throw new Error('fallback CLI should not be called');
      }),
      cancelActive: vi.fn(() => false),
      close: vi.fn(() => {}),
      settleTeardowns: vi.fn(async () => [])
    };

    const runner = new AcpBackedRunner({
      runtimePorts: DEFAULT_ACP_RUNTIME_PORTS,
      kind: 'codex',
      inner: dummyInner,
      platform: { os: 'darwin', arch: 'arm64', locality: 'local' },
      bridgeScriptPath: '/ext/dist/acp-stdio-bridge.js',
      sessionBindingStore: {
        getBinding,
        putBinding,
        deleteBinding: vi.fn(),
        listBindings: vi.fn(() => [])
      } as never,
      launchTransport
    });

    const res = await runner.invoke({
      cliPath: '/usr/local/bin/codex',
      cwd: '/repo',
      prompt: 'run ephemeral bridged turn',
      phase: 'speckit-plan',
      iteration: 2,
      timeoutMs: 5_000,
      isContinue: true,
      sessionReuse: true,
      resumeSessionId: 'persisted-prior-sess',
      ephemeralVendorSessions: true
    });

    expect(res.diagnosticWarnings ?? []).toEqual([]);
    expect(res.exitCode).toBe(0);
    expect(capturedPrompts).toHaveLength(1);
    expect(getBinding).not.toHaveBeenCalled();
    expect(putBinding).not.toHaveBeenCalled();
    expect(res.cliSessionId).toBeUndefined();
  });
});
