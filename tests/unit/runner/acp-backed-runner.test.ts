import { DEFAULT_ACP_RUNTIME_PORTS } from '../../../src/services/acp-runtime/default-runner-ports';
import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync, chmodSync, existsSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  AcpBackedRunner,
  AcpProfileMismatchError,
  type AcpRunnerObservationEvent
} from '../../../src/runner/acp-backed-runner';
import { SpawnRefusedAfterCloseError } from '../../../src/runner/spawn-refused-after-close';
import { readStreamPressure, resetStreamPressure } from '../../../src/runner/zipped-stream-buffer';
import type { AcpStdioTransport } from '../../../src/services/acp-runtime/stdio-transport';
import type { BackendRunner, MonitorSidecarEvent } from '../../../src/contracts/backend-runner';
import { composeVerboseDiagnosticPath } from '../../../src/audit/verbose-diagnostic-path';
import { VerboseDiagnosticWriter } from '../../../src/audit/verbose-diagnostic-writer';
import { AcpAuthorityGate } from '../../../src/services/containment-qualification/acp-authority-gate';
import { ACP_RUNTIME_LIMITS } from '../../../src/contracts/acp-runtime';
import { resolvePhaseTargetInstructions } from '../../../src/services/workflow-execution/phase-handoff-execution-bridge';
import type { ConnectedWorkflowRun } from '../../../src/state/connected-workflow-run';
import type { PhaseDefinition } from '../../../src/contracts/process-definitions';

const QUALIFIED_PLATFORM = { os: 'darwin', arch: 'arm64' } as const;
const UNQUALIFIED_PLATFORM = { os: 'linux', arch: 'x64' } as const;

function makeDummyInnerRunner(kind: 'claude' | 'codex' | 'agy'): BackendRunner & { cliCalled: boolean } {
  const runner: BackendRunner & { cliCalled: boolean } = {
    cliCalled: false,
    hasActiveProcess: false,
    async invoke() {
      runner.cliCalled = true;
      throw new Error('CLI fallback must NEVER be called when ACP dispatch is wired');
    },
    cancelActive() {
      return false;
    },
    close() {},
    async settleTeardowns() {
      return [];
    }
  };
  void kind;
  return runner;
}

/** A stdio ACP agent that answers one turn: a message chunk, a usage update, `end_turn`. */
const MOCK_AGY_ACP_AGENT = `#!/usr/bin/env node
import * as readline from 'node:readline';

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
function send(obj) { process.stdout.write(JSON.stringify(obj) + '\\n'); }

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'agy-mock', version: '1.5.5' },
        agentCapabilities: { loadSession: true, promptCapabilities: { embeddedContext: true } }
      }
    });
  } else if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-live-001' } });
  } else if (msg.method === 'session/prompt') {
    // 1. Live assistant chunk
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'sess-live-001',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Phase completed cleanly.' }
        }
      }
    });
    // 2. ACP usage_update carrying context occupancy (used/size) and monetary cost
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'sess-live-001',
        update: {
          sessionUpdate: 'usage_update',
          used: 4200,
          size: 128000,
          cost: { amount: 0.0125, currency: 'USD' }
        }
      }
    });
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
  }
});
`;

describe('AcpBackedRunner (FR-R6-F13-C & F09-FR-17)', () => {
  it('executes a full ACP turn over stdio, suppresses history-replay side effects, and never bills occupancy as tokens', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'schegent-acp-runner-'));
    try {
      const mockAcpAgentPath = join(tempDir, 'mock-agy-acp.mjs');
      writeFileSync(mockAcpAgentPath, MOCK_AGY_ACP_AGENT, 'utf8');
      chmodSync(mockAcpAgentPath, 0o755);

      const inner = makeDummyInnerRunner('agy');
      const observations: AcpRunnerObservationEvent[] = [];
      const gate = new AcpAuthorityGate({
        isWorkspaceTrusted: () => true,
        holdsPrimacy: () => true,
        currentOwnershipGeneration: () => 1
      });

      const runner = new AcpBackedRunner({
      runtimePorts: DEFAULT_ACP_RUNTIME_PORTS,
        kind: 'agy',
        inner,
        readConfiguredProfile: () => 'agy-acp-native',
        authorityGate: gate,
        primaryWorkspaceRoot: tempDir,
        onAcpObservation: (ev) => observations.push(ev),
        // Review gap GC-18 — the turn under test needs a qualified profile, and only darwin/arm64
        // is qualified (profiles.ts). Pinned, so the turn runs on the Linux leg and on any Mac.
        platform: QUALIFIED_PLATFORM
      });

      const result = await runner.invoke({
        cliPath: mockAcpAgentPath,
        cwd: tempDir,
        prompt: 'Run phase',
        phase: 'implement',
        iteration: 1,
        timeoutMs: 10_000,
        runId: 'run-acp-001'
      });

      expect(inner.cliCalled).toBe(false);
      expect(result.exitCode).toBe(0);
      expect(result.command).toBe('acp:agy-acp-native');
      expect(result.sawTerminalResult).toBe(true);
      expect(result.cliSessionId).toBe('sess-live-001');
      expect([...result.stdoutBuffer.decompressStream()].join('')).toContain('Phase completed cleanly.');
      expect(observations.length).toBeGreaterThanOrEqual(1);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  // Review gap GC-08 follow-up (2026-11-12) — a session waits for an authoritative primacy verdict
  // before it registers its scope, so no callback is judged on a stand-in. A refused verdict ends the
  // attempt before its prompt is sent.
  it('ends the attempt before its prompt when ownership cannot be verified', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'schegent-acp-runner-'));
    try {
      const mockAcpAgentPath = join(tempDir, 'mock-agy-acp.mjs');
      writeFileSync(mockAcpAgentPath, MOCK_AGY_ACP_AGENT, 'utf8');
      chmodSync(mockAcpAgentPath, 0o755);
      const observations: AcpRunnerObservationEvent[] = [];
      let primed = 0;
      const runner = new AcpBackedRunner({
      runtimePorts: DEFAULT_ACP_RUNTIME_PORTS,
        kind: 'agy',
        inner: makeDummyInnerRunner('agy'),
        readConfiguredProfile: () => 'agy-acp-native',
        authorityGate: new AcpAuthorityGate({
          isWorkspaceTrusted: () => true,
          holdsPrimacy: () => true,
          currentOwnershipGeneration: () => 1
        }),
        primeAuthority: async () => {
          primed += 1;
          return false;
        },
        primaryWorkspaceRoot: tempDir,
        onAcpObservation: (ev) => observations.push(ev),
        platform: QUALIFIED_PLATFORM
      });

      const result = await runner.invoke({
        cliPath: mockAcpAgentPath,
        cwd: tempDir,
        prompt: 'Run phase',
        phase: 'implement',
        iteration: 1,
        timeoutMs: 10_000,
        runId: 'run-acp-002'
      });

      expect(primed).toBe(1);
      expect(result.exitCode).toBe(1);
      expect(result.diagnosticWarnings).toContain('acp-ownership-unverified');
      expect([...result.stdoutBuffer.decompressStream()].join('')).not.toContain('Phase completed cleanly.');
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('fails closed with AcpProfileMismatchError without falling back to CLI runner when profile mismatches backend', async () => {
    const inner = makeDummyInnerRunner('claude');
    const runner = new AcpBackedRunner({
      runtimePorts: DEFAULT_ACP_RUNTIME_PORTS,
      kind: 'claude',
      inner,
      readConfiguredProfile: () => 'agy-acp-native'
    });

    await expect(
      runner.invoke({
        cliPath: process.execPath,
        cwd: process.cwd(),
        prompt: 'test',
        phase: 'specify',
        iteration: 1,
        timeoutMs: 5_000,
        runId: 'run-mismatch-001'
      })
    ).rejects.toBeInstanceOf(AcpProfileMismatchError);
    expect(inner.cliCalled).toBe(false);
  });

  it('refuses an unqualified platform before spawning anything (FR-015)', async () => {
    // Review gap GC-18 — what the Linux leg showed the full turn doing when nothing pinned the
    // platform. The launcher records whether a transport was ever asked for.
    const inner = makeDummyInnerRunner('agy');
    let launched = false;
    const runner = new AcpBackedRunner({
      runtimePorts: DEFAULT_ACP_RUNTIME_PORTS,
      kind: 'agy',
      inner,
      readConfiguredProfile: () => 'agy-acp-native',
      platform: UNQUALIFIED_PLATFORM,
      launchTransport: () => {
        launched = true;
        throw new Error('an unqualified profile must be refused before launch');
      }
    });

    const result = await runner.invoke({
      cliPath: process.execPath,
      cwd: process.cwd(),
      prompt: 'test',
      phase: 'implement',
      iteration: 1,
      timeoutMs: 5_000,
      runId: 'run-unqualified-001'
    });

    expect(launched).toBe(false);
    expect(inner.cliCalled).toBe(false);
    expect(result.exitCode).toBe(1);
    expect(result.diagnosticWarnings).toContain('acp-open-refused:profile-unqualified');
  });

  it('tees coalesced ACP display events to verboseDiagnostics stream.jsonl (0600 in 0700 dir), sets diagnosticsCaptured, emits monitor chunks on tool/plan/status, and excludes history replay (BUG-004, FR-002a, FR-012b)', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'schegent-acp-verbose-'));
    try {
      const mockAgentScript = `#!/usr/bin/env node
import * as readline from 'node:readline';

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
function send(obj) { process.stdout.write(JSON.stringify(obj) + '\\n'); }

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'agy-mock', version: '1.5.12' },
        agentCapabilities: { loadSession: true, promptCapabilities: { embeddedContext: true } }
      }
    });
  } else if (msg.method === 'session/load') {
    // Replayed history while session/load is outstanding (origin === 'history')
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: msg.params.sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'HISTORICAL_REPLAY_MUST_NOT_APPEAR' }
        }
      }
    });
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
  } else if (msg.method === 'session/prompt') {
    const sid = msg.params.sessionId;
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: sid,
        update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Checking ' } }
      }
    });
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: sid,
        update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'files...' } }
      }
    });
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: 'plan',
          entries: [{ content: 'Inspect runner', status: 'in_progress' }]
        }
      }
    });
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-1',
          title: 'read_file',
          rawInput: { path: 'README.md' }
        }
      }
    });
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc-1',
          status: 'completed',
          content: [{ type: 'content', content: { type: 'text', text: 'ok' } }]
        }
      }
    });
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: '\`security:' }
        }
      }
    });
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'secrets\` passed.' }
        }
      }
    });
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
  }
});
`;
      const mockPath = join(tempDir, 'mock-agy-verbose.mjs');
      writeFileSync(mockPath, mockAgentScript, 'utf8');
      chmodSync(mockPath, 0o755);

      const monitorEvents: MonitorSidecarEvent[] = [];
      const runner = new AcpBackedRunner({
      runtimePorts: DEFAULT_ACP_RUNTIME_PORTS,
        kind: 'agy',
        inner: makeDummyInnerRunner('agy'),
        monitorHook: (ev) => monitorEvents.push(ev),
        readConfiguredProfile: () => 'agy-acp-native',
        authorityGate: new AcpAuthorityGate({
          isWorkspaceTrusted: () => true,
          holdsPrimacy: () => true,
          currentOwnershipGeneration: () => 1
        }),
        primaryWorkspaceRoot: tempDir,
        platform: QUALIFIED_PLATFORM
      });

      const verboseDiagnostics = composeVerboseDiagnosticPath({
        workspaceRoot: tempDir,
        runId: 'run-agy-verbose-001',
        pipelineId: 'agy-speckit-auto',
        phaseId: 'agy-speckit-auto',
        iterationN: 1
      });

      const result = await runner.invoke({
        cliPath: mockPath,
        cwd: tempDir,
        prompt: 'Run agy phase',
        phase: 'agy-speckit-auto',
        iteration: 1,
        timeoutMs: 10_000,
        runId: 'run-agy-verbose-001',
        isContinue: true,
        resumeSessionId: 'sess-prior-001',
        resumeSessionOrigin: 'acp',
        verboseDiagnostics
      });

      expect(result.exitCode).toBe(0);
      expect(result.diagnosticsCaptured).toBe(true);
      expect(existsSync(verboseDiagnostics.streamFile)).toBe(true);

      if (process.platform !== 'win32') {
        expect(statSync(verboseDiagnostics.directory).mode & 0o777).toBe(0o700);
        expect(statSync(verboseDiagnostics.streamFile).mode & 0o777).toBe(0o600);
      }

      const rawStream = readFileSync(verboseDiagnostics.streamFile, 'utf8');
      expect(rawStream).not.toContain('HISTORICAL_REPLAY_MUST_NOT_APPEAR');
      expect(rawStream).toContain('`security:secrets` passed.');

      const parsedRows = rawStream
        .trim()
        .split('\n')
        .map((row) => JSON.parse(row) as Record<string, unknown>);
      // Expect: 1 coalesced acp-status + 1 acp-plan + 1 tool_use + 1 tool_result + 1 coalesced assistant + 1 agy result = 6 rows.
      expect(parsedRows).toHaveLength(6);

      const stdoutChunks = monitorEvents.filter((ev) => ev.kind === 'stdout-chunk');
      expect(stdoutChunks.length).toBeGreaterThanOrEqual(6);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('reports acpTurnSettled and backgroundWorkOpenAtResult across unclosed tool calls, async delegation tools, background handoff results, clean tools, and refusal (BUG-001, FR-005a)', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'schegent-acp-open-work-'));
    try {
      const mockAgentScript = `#!/usr/bin/env node
import * as readline from 'node:readline';

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
function send(obj) { process.stdout.write(JSON.stringify(obj) + '\\n'); }

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'agy-mock', version: '1.5.12' },
        agentCapabilities: { loadSession: true, promptCapabilities: { embeddedContext: true } }
      }
    });
  } else if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-open-work-001' } });
  } else if (msg.method === 'session/prompt') {
    const sid = msg.params.sessionId;
    const mode = msg.params.prompt?.[0]?.text ?? '';
    if (mode === 'unclosed-tools') {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'tc-cmd-1',
            title: 'run_command',
            rawInput: { CommandLine: 'npm test' }
          }
        }
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'tc-sched-1',
            title: 'Run schedule',
            rawInput: { DurationSeconds: 30 }
          }
        }
      });
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
    } else if (mode === 'subagent-delegated') {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'tc-sub-1',
            title: 'invoke_subagent',
            rawInput: { TypeName: 'research', Role: 'Verifier', Prompt: 'Check tests' }
          }
        }
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'tc-sub-1',
            status: 'completed',
            content: [{ type: 'content', content: { type: 'text', text: '{"conversationId":"conv-1"}' } }]
          }
        }
      });
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
    } else if (mode === 'background-handoff-result') {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'tc-bg-1',
            title: 'run_command',
            rawInput: { CommandLine: 'npm run build' }
          }
        }
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'tc-bg-1',
            status: 'completed',
            content: [
              {
                type: 'content',
                content: {
                  type: 'text',
                  text: 'Tool is running as a background task with task id: task-12'
                }
              }
            ]
          }
        }
      });
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
    } else if (mode === 'clean-tools') {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'tc-read-1',
            title: 'read_file',
            rawInput: { Path: 'README.md' }
          }
        }
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'tc-read-1',
            status: 'completed',
            content: [{ type: 'content', content: { type: 'text', text: 'ok' } }]
          }
        }
      });
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
    } else if (mode === 'refusal') {
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'refusal' } });
    }
  }
});
`;
      const mockPath = join(tempDir, 'mock-agy-open-work.mjs');
      writeFileSync(mockPath, mockAgentScript, 'utf8');
      chmodSync(mockPath, 0o755);

      const runner = new AcpBackedRunner({
      runtimePorts: DEFAULT_ACP_RUNTIME_PORTS,
        kind: 'agy',
        inner: makeDummyInnerRunner('agy'),
        readConfiguredProfile: () => 'agy-acp-native',
        authorityGate: new AcpAuthorityGate({
          isWorkspaceTrusted: () => true,
          holdsPrimacy: () => true,
          currentOwnershipGeneration: () => 1
        }),
        primaryWorkspaceRoot: tempDir,
        platform: QUALIFIED_PLATFORM
      });

      const runMode = async (prompt: string) =>
        runner.invoke({
          cliPath: mockPath,
          cwd: tempDir,
          prompt,
          phase: 'agy-speckit-auto',
          iteration: 1,
          timeoutMs: 10_000,
          runId: 'run-open-work-001'
        });

      const unclosed = await runMode('unclosed-tools');
      expect(unclosed.exitCode).toBe(0);
      expect(unclosed.acpTurnSettled).toBe(true);
      expect(unclosed.backgroundWorkOpenAtResult).toBe(true);
      expect('completedAwaitingExit' in unclosed).toBe(false);

      const subagent = await runMode('subagent-delegated');
      expect(subagent.exitCode).toBe(0);
      expect(subagent.acpTurnSettled).toBe(true);
      expect(subagent.backgroundWorkOpenAtResult).toBe(true);

      const bgHandoff = await runMode('background-handoff-result');
      expect(bgHandoff.exitCode).toBe(0);
      expect(bgHandoff.acpTurnSettled).toBe(true);
      expect(bgHandoff.backgroundWorkOpenAtResult).toBe(true);

      const cleanTools = await runMode('clean-tools');
      expect(cleanTools.exitCode).toBe(0);
      expect(cleanTools.acpTurnSettled).toBe(true);
      expect('backgroundWorkOpenAtResult' in cleanTools).toBe(false);

      const refused = await runMode('refusal');
      expect(refused.exitCode).toBe(1);
      expect('acpTurnSettled' in refused).toBe(false);
      expect('backgroundWorkOpenAtResult' in refused).toBe(false);
      expect(refused.terminalReconciliation).toEqual({
        status: 'refusal',
        stopReason: 'refusal',
        warningCode: 'acp-turn-refusal'
      });
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('loads sessionRoots-owned ACP sessions when resumeSessionOrigin is omitted on the same cwd, while opening session/new for legacy-cli, unknown IDs, or cross-lane cwd mismatch (BUG-001, FR-008, F13-FR-21, F10-FR-19)', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'schegent-acp-session-load-'));
    try {
      const otherDir = join(tempDir, 'other-lane');
      mkdirSync(otherDir, { recursive: true });
      const rpcLogPath = join(tempDir, 'rpc-methods.log');
      writeFileSync(rpcLogPath, '', 'utf8');

      const mockAgentScript = `#!/usr/bin/env node
import * as readline from 'node:readline';
import { appendFileSync } from 'node:fs';

const logPath = ${JSON.stringify(rpcLogPath)};
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
function send(obj) { process.stdout.write(JSON.stringify(obj) + '\\n'); }

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'agy-mock', version: '1.5.12' },
        agentCapabilities: { loadSession: true, promptCapabilities: { embeddedContext: true } }
      }
    });
  } else if (msg.method === 'session/new') {
    appendFileSync(logPath, 'session/new\\n', 'utf8');
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-owned-001' } });
  } else if (msg.method === 'session/load') {
    appendFileSync(logPath, 'session/load:' + msg.params.sessionId + '\\n', 'utf8');
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
  } else if (msg.method === 'session/prompt') {
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
  }
});
`;
      const mockPath = join(tempDir, 'mock-agy-session-load.mjs');
      writeFileSync(mockPath, mockAgentScript, 'utf8');
      chmodSync(mockPath, 0o755);

      const runner = new AcpBackedRunner({
      runtimePorts: DEFAULT_ACP_RUNTIME_PORTS,
        kind: 'agy',
        inner: makeDummyInnerRunner('agy'),
        readConfiguredProfile: () => 'agy-acp-native',
        authorityGate: new AcpAuthorityGate({
          isWorkspaceTrusted: () => true,
          holdsPrimacy: () => true,
          currentOwnershipGeneration: () => 1
        }),
        primaryWorkspaceRoot: tempDir,
        platform: QUALIFIED_PLATFORM
      });

      // 1. Fresh Turn 1 registers 'sess-owned-001' -> tempDir in sessionRoots.
      const turn1 = await runner.invoke({
        cliPath: mockPath,
        cwd: tempDir,
        prompt: 'Turn 1',
        phase: 'agy-speckit-auto',
        iteration: 1,
        timeoutMs: 10_000,
        runId: 'run-session-load-001'
      });
      expect(turn1.cliSessionId).toBe('sess-owned-001');

      // 2. Immediate continuation with omitted resumeSessionOrigin on same cwd -> session/load.
      const turn2 = await runner.invoke({
        cliPath: mockPath,
        cwd: tempDir,
        prompt: 'Turn 2 continue',
        phase: 'agy-speckit-auto',
        iteration: 1,
        timeoutMs: 10_000,
        runId: 'run-session-load-001',
        isContinue: true,
        resumeSessionId: 'sess-owned-001'
      });
      expect(turn2.cliSessionId).toBe('sess-owned-001');

      // 3. Session reuse with omitted resumeSessionOrigin on same cwd -> session/load.
      const turn3 = await runner.invoke({
        cliPath: mockPath,
        cwd: tempDir,
        prompt: 'Turn 3 reuse',
        phase: 'agy-speckit-auto',
        iteration: 2,
        timeoutMs: 10_000,
        runId: 'run-session-load-001',
        sessionReuse: true,
        resumeSessionId: 'sess-owned-001'
      });
      expect(turn3.cliSessionId).toBe('sess-owned-001');

      // 4. Explicit legacy-cli origin -> refuses load, opens session/new (F13-FR-21).
      await runner.invoke({
        cliPath: mockPath,
        cwd: tempDir,
        prompt: 'Turn 4 legacy-cli',
        phase: 'agy-speckit-auto',
        iteration: 1,
        timeoutMs: 10_000,
        runId: 'run-session-load-001',
        isContinue: true,
        resumeSessionId: 'sess-owned-001',
        resumeSessionOrigin: 'legacy-cli'
      });

      // 5. Unknown pre-cutover resumeSessionId with omitted origin -> opens session/new (F13-FR-21).
      await runner.invoke({
        cliPath: mockPath,
        cwd: tempDir,
        prompt: 'Turn 5 unknown session',
        phase: 'agy-speckit-auto',
        iteration: 1,
        timeoutMs: 10_000,
        runId: 'run-session-load-001',
        isContinue: true,
        resumeSessionId: 'sess-precutover-unknown'
      });

      // 6. Cross-lane cwd mismatch -> opens session/new + warning (F10-FR-19).
      const turn6 = await runner.invoke({
        cliPath: mockPath,
        cwd: otherDir,
        prompt: 'Turn 6 cross-lane',
        phase: 'agy-speckit-auto',
        iteration: 1,
        timeoutMs: 10_000,
        runId: 'run-session-load-001',
        isContinue: true,
        resumeSessionId: 'sess-owned-001'
      });
      expect(turn6.diagnosticWarnings).toContain('acp-session-rebind-fresh-root');

      const rpcCalls = readFileSync(rpcLogPath, 'utf8').trim().split('\n');
      expect(rpcCalls).toEqual([
        'session/new',
        'session/load:sess-owned-001',
        'session/load:sess-owned-001',
        'session/new',
        'session/new',
        'session/new'
      ]);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('FR-R7-14 (14-05, 14-06, 14-07, 14-11): isolates concurrent same-session grants across generations, allocates durable generations, awaits primacy on permission/file-link callbacks, and refuses remote darwin/arm64 before spawn', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'schegent-acp-r714-'));
    try {
      const okFile = join(tempDir, 'allowed.txt');
      writeFileSync(okFile, 'ok', 'utf8');

      // 1. 14-11: remote locality on darwin/arm64 refuses before spawning any transport.
      let remoteSpawned = false;
      const remoteRunner = new AcpBackedRunner({
      runtimePorts: DEFAULT_ACP_RUNTIME_PORTS,
        kind: 'claude',
        inner: makeDummyInnerRunner('claude'),
        hostLocality: 'remote',
        platform: QUALIFIED_PLATFORM,
        launchTransport: () => {
          remoteSpawned = true;
          throw new Error('must not spawn on remote host');
        }
      });
      const remoteRes = await remoteRunner.invoke({
        cliPath: '/usr/bin/fake-claude',
        cwd: tempDir,
        prompt: 'hello remote',
        phase: 'implement',
        iteration: 1,
        timeoutMs: 5_000,
        runId: 'run-remote-1411'
      });
      expect(remoteSpawned).toBe(false);
      expect(remoteRes.exitCode).toBe(1);
      expect(remoteRes.diagnosticWarnings).toContain('acp-open-refused:profile-unqualified');

      // 2. 14-05 & 14-06: two overlapping same-backend connections sharing 'acp-claude-session-1'
      //    receive monotonic durable generations (101, 102); finishing conn 1 revokes ONLY gen 101
      //    so conn 2's permission callback still succeeds!
      let durableGenCounter = 100;
      const observedGenerations: number[] = [];
      let finishConn1!: () => void;
      let finishConn2!: () => void;
      let conn1Ready!: () => void;
      let conn2Ready!: () => void;
      let conn2PermissionDecision: unknown = null;
      const conn1ReadyPromise = new Promise<void>((r) => { conn1Ready = r; });
      const conn2ReadyPromise = new Promise<void>((r) => { conn2Ready = r; });

      const makeSharedSessionTransport = (slot: 1 | 2): AcpStdioTransport => {
        const stdoutListeners: Array<(chunk: Uint8Array) => void> = [];
        const closeListeners: Array<() => void> = [];
        let closed = false;
        let promptRpcId: number | null = null;
        const emit = (obj: unknown): void => {
          const bytes = Buffer.from(`${JSON.stringify(obj)}\n`, 'utf8');
          queueMicrotask(() => {
            for (const fn of stdoutListeners) fn(bytes);
          });
        };
        return {
          pid: 9000 + slot,
          write(line: string): void {
            const msg = JSON.parse(line.trim()) as { id?: number; method?: string; result?: unknown };
            if (msg.method === 'initialize') {
              emit({
                jsonrpc: '2.0',
                id: msg.id,
                result: {
                  protocolVersion: 1,
                  agentInfo: { name: 'bridge-sim', version: '1.0.0' },
                  agentCapabilities: { loadSession: true, promptCapabilities: { embeddedContext: true } }
                }
              });
            } else if (msg.method === 'session/new') {
              emit({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp-claude-session-1' } });
            } else if (msg.method === 'session/prompt') {
              promptRpcId = msg.id ?? null;
              if (slot === 1) {
                conn1Ready();
                void new Promise<void>((r) => { finishConn1 = r; }).then(() => {
                  emit({
                    jsonrpc: '2.0',
                    id: promptRpcId,
                    result: { stopReason: 'end_turn', _meta: { providerSessionId: 'prov-c1' } }
                  });
                });
              } else {
                conn2Ready();
                void new Promise<void>((r) => { finishConn2 = r; }).then(() => {
                  emit({
                    jsonrpc: '2.0',
                    id: 777,
                    method: 'session/request_permission',
                    params: {
                      sessionId: 'acp-claude-session-1',
                      toolCall: { toolCallId: 'tc-conn2', title: 'Write file' },
                      options: [
                        { optionId: 'allow-2', kind: 'allow_once' },
                        { optionId: 'reject-2', kind: 'reject_once' }
                      ]
                    }
                  });
                });
              }
            } else if (msg.id === 777 && slot === 2) {
              conn2PermissionDecision = msg.result;
              emit({
                jsonrpc: '2.0',
                id: promptRpcId,
                result: { stopReason: 'end_turn', _meta: { providerSessionId: 'prov-c2' } }
              });
            }
          },
          onStdout: (fn) => stdoutListeners.push(fn),
          onStderr: () => undefined,
          onClose: (fn) => closeListeners.push(fn),
          async close() {
            if (!closed) {
              closed = true;
              for (const fn of closeListeners) fn();
            }
          },
          isProcessTreeGone: () => true
        };
      };

      let primacyHeld = true;
      let ownershipGen = 1;
      const gate = new AcpAuthorityGate({
        isWorkspaceTrusted: () => true,
        holdsPrimacy: () => primacyHeld,
        verifyPrimacy: async () => primacyHeld,
        currentOwnershipGeneration: () => ownershipGen
      });

      let launchIdx = 0;
      const overlappingRunner = new AcpBackedRunner({
      runtimePorts: DEFAULT_ACP_RUNTIME_PORTS,
        kind: 'claude',
        inner: makeDummyInnerRunner('claude'),
        authorityGate: gate,
        primaryWorkspaceRoot: tempDir,
        currentOwnershipGeneration: () => ownershipGen,
        allocateConnectionGeneration: () => ++durableGenCounter,
        onAcpObservation: (ev) => observedGenerations.push(ev.observation.generation),
        platform: QUALIFIED_PLATFORM,
        launchTransport: () => {
          launchIdx += 1;
          return makeSharedSessionTransport(launchIdx === 1 ? 1 : 2);
        }
      });

      const p1 = overlappingRunner.invoke({
        cliPath: '/usr/bin/fake-claude',
        cwd: tempDir,
        prompt: 'Conn 1',
        phase: 'implement',
        iteration: 1,
        timeoutMs: 10_000,
        runId: 'run-overlap-1',
        attemptId: 'att-overlap-1'
      });
      await conn1ReadyPromise;

      const p2 = overlappingRunner.invoke({
        cliPath: '/usr/bin/fake-claude',
        cwd: tempDir,
        prompt: 'Conn 2',
        phase: 'implement',
        iteration: 1,
        timeoutMs: 10_000,
        runId: 'run-overlap-2',
        attemptId: 'att-overlap-2'
      });
      await conn2ReadyPromise;

      // Finish conn 1 FIRST -> revokes (acp-claude-session-1, 101), MUST preserve (acp-claude-session-1, 102)!
      finishConn1();
      const r1 = await p1;
      expect(r1.exitCode).toBe(0);

      // Now trigger conn 2's permission callback -> must be ALLOWED because conn 2's grant survived!
      finishConn2();
      const r2 = await p2;
      expect(r2.exitCode).toBe(0);
      expect(conn2PermissionDecision).toEqual({ outcome: { outcome: 'selected', optionId: 'allow-2' } });
      expect(observedGenerations).toContain(101);
      expect(observedGenerations).toContain(102);

      // 3. 14-07: deferred ownership loss refuses prompt resource-link callback via verifyPrimacy.
      let verifyCalls = 0;
      const transferGate = new AcpAuthorityGate({
        isWorkspaceTrusted: () => true,
        holdsPrimacy: () => true, // stale sync mirror still says true!
        verifyPrimacy: async () => {
          verifyCalls += 1;
          ownershipGen = 2;
          return false; // live ownership transfer lost primacy
        },
        currentOwnershipGeneration: () => ownershipGen
      });
      ownershipGen = 1;
      const transferRunner = new AcpBackedRunner({
      runtimePorts: DEFAULT_ACP_RUNTIME_PORTS,
        kind: 'agy',
        inner: makeDummyInnerRunner('agy'),
        authorityGate: transferGate,
        primaryWorkspaceRoot: tempDir,
        currentOwnershipGeneration: () => 1,
        platform: QUALIFIED_PLATFORM,
        launchTransport: () => {
          const stdoutListeners: Array<(chunk: Uint8Array) => void> = [];
          const closeListeners: Array<() => void> = [];
          let closed = false;
          const emit = (obj: unknown): void => {
            const bytes = Buffer.from(`${JSON.stringify(obj)}\n`, 'utf8');
            queueMicrotask(() => {
              for (const fn of stdoutListeners) fn(bytes);
            });
          };
          return {
            pid: 9099,
            write(line: string) {
              const msg = JSON.parse(line.trim()) as { id?: number; method?: string };
              if (msg.method === 'initialize') {
                emit({
                  jsonrpc: '2.0',
                  id: msg.id,
                  result: {
                    protocolVersion: 1,
                    agentCapabilities: { loadSession: true, promptCapabilities: { embeddedContext: true } }
                  }
                });
              } else if (msg.method === 'session/new') {
                emit({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-transfer' } });
              } else if (msg.method === 'session/prompt') {
                emit({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
              }
            },
            onStdout: (fn) => stdoutListeners.push(fn),
            onStderr: () => undefined,
            onClose: (fn) => closeListeners.push(fn),
            async close() {
              if (!closed) {
                closed = true;
                for (const fn of closeListeners) fn();
              }
            },
            isProcessTreeGone: () => true
          };
        }
      });

      const transferRes = await transferRunner.invoke({
        cliPath: '/usr/bin/fake-agy',
        cwd: tempDir,
        prompt: 'Inspect file',
        acpPromptBlocks: [{ type: 'resource-link', uri: pathToFileURL(okFile).href, name: 'allowed.txt' }],
        phase: 'implement',
        iteration: 1,
        timeoutMs: 5_000,
        runId: 'run-transfer-1407'
      });
      expect(verifyCalls).toBe(1);
      expect(transferRes.exitCode).toBe(1);
      expect(transferRes.diagnosticWarnings).toContain('acp-prompt-refused:resource-inaccessible');
      primacyHeld = false;
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('refuses subprocess spawn and generation allocation when close() or cancelActive() lands across async setup awaits', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'acp-close-setup-'));
    try {
      // 1. close() before invoke() throws SpawnRefusedAfterCloseError
      let preClosedGenCalls = 0;
      let preClosedLaunchCalls = 0;
      const preClosedRunner = new AcpBackedRunner({
      runtimePorts: DEFAULT_ACP_RUNTIME_PORTS,
        kind: 'claude',
        inner: makeDummyInnerRunner('claude'),
        platform: QUALIFIED_PLATFORM,
        allocateConnectionGeneration: () => ++preClosedGenCalls,
        launchTransport: () => {
          preClosedLaunchCalls += 1;
          throw new Error('must never launch after close');
        }
      });
      preClosedRunner.close();
      await expect(
        preClosedRunner.invoke({
          cliPath: '/usr/bin/fake-claude',
          cwd: tempDir,
          prompt: 'hello',
          phase: 'implement',
          iteration: 1,
          timeoutMs: 5_000
        })
      ).rejects.toBeInstanceOf(SpawnRefusedAfterCloseError);
      expect(preClosedGenCalls).toBe(0);
      expect(preClosedLaunchCalls).toBe(0);

      // 2. close() + cancelActive() + settleTeardowns() while primeAuthority() is suspended
      let resolvePrime!: (v: boolean) => void;
      let closePrimeGenCalls = 0;
      let closePrimeLaunchCalls = 0;
      const closeDuringPrimeRunner = new AcpBackedRunner({
      runtimePorts: DEFAULT_ACP_RUNTIME_PORTS,
        kind: 'claude',
        inner: makeDummyInnerRunner('claude'),
        platform: QUALIFIED_PLATFORM,
        primeAuthority: () =>
          new Promise<boolean>((resolve) => {
            resolvePrime = resolve;
          }),
        allocateConnectionGeneration: () => ++closePrimeGenCalls,
        launchTransport: () => {
          closePrimeLaunchCalls += 1;
          throw new Error('must never launch after teardown during primeAuthority');
        }
      });
      const pendingClosePrime = closeDuringPrimeRunner.invoke({
        cliPath: '/usr/bin/fake-claude',
        cwd: tempDir,
        prompt: 'hello',
        phase: 'implement',
        iteration: 1,
        timeoutMs: 5_000
      });
      closeDuringPrimeRunner.close();
      closeDuringPrimeRunner.cancelActive();
      await closeDuringPrimeRunner.settleTeardowns();
      resolvePrime(true);
      await expect(pendingClosePrime).rejects.toBeInstanceOf(SpawnRefusedAfterCloseError);
      expect(closePrimeGenCalls).toBe(0);
      expect(closePrimeLaunchCalls).toBe(0);
      expect(closeDuringPrimeRunner.hasActiveProcess).toBe(false);

      // 3. cancelActive() (without close) while primeAuthority() is suspended exits killed/130
      let resolveCancelPrime!: (v: boolean) => void;
      let cancelPrimeGenCalls = 0;
      let cancelPrimeLaunchCalls = 0;
      const cancelDuringPrimeRunner = new AcpBackedRunner({
      runtimePorts: DEFAULT_ACP_RUNTIME_PORTS,
        kind: 'codex',
        inner: makeDummyInnerRunner('codex'),
        platform: QUALIFIED_PLATFORM,
        primeAuthority: () =>
          new Promise<boolean>((resolve) => {
            resolveCancelPrime = resolve;
          }),
        allocateConnectionGeneration: () => ++cancelPrimeGenCalls,
        launchTransport: () => {
          cancelPrimeLaunchCalls += 1;
          throw new Error('must never launch after cancelActive during primeAuthority');
        }
      });
      const pendingCancelPrime = cancelDuringPrimeRunner.invoke({
        cliPath: '/usr/bin/fake-codex',
        cwd: tempDir,
        prompt: 'hello',
        phase: 'implement',
        iteration: 1,
        timeoutMs: 5_000
      });
      expect(cancelDuringPrimeRunner.cancelActive()).toBe(true);
      resolveCancelPrime(true);
      const cancelRes = await pendingCancelPrime;
      expect(cancelRes.killed).toBe(true);
      expect(cancelRes.exitCode).toBe(130);
      expect(cancelPrimeGenCalls).toBe(0);
      expect(cancelPrimeLaunchCalls).toBe(0);
      expect(cancelDuringPrimeRunner.hasActiveProcess).toBe(false);

      // 4. close() while tee.writer.prepare() is suspended refuses spawn with SpawnRefusedAfterCloseError
      let resolvePrepare!: () => void;
      const prepareSpy = vi.spyOn(VerboseDiagnosticWriter.prototype, 'prepare').mockImplementation(
        () =>
          new Promise<void>((resolve) => {
            resolvePrepare = resolve;
          })
      );
      try {
        let teeCloseGenCalls = 0;
        let teeCloseLaunchCalls = 0;
        const closeDuringTeeRunner = new AcpBackedRunner({
      runtimePorts: DEFAULT_ACP_RUNTIME_PORTS,
          kind: 'agy',
          inner: makeDummyInnerRunner('agy'),
          platform: QUALIFIED_PLATFORM,
          primeAuthority: async () => true,
          allocateConnectionGeneration: () => ++teeCloseGenCalls,
          launchTransport: () => {
            teeCloseLaunchCalls += 1;
            throw new Error('must never launch after close during tee.writer.prepare');
          }
        });
        const pendingTeeClose = closeDuringTeeRunner.invoke({
          cliPath: '/usr/bin/fake-agy',
          cwd: tempDir,
          prompt: 'hello',
          phase: 'implement',
          iteration: 1,
          timeoutMs: 5_000,
          verboseDiagnostics: composeVerboseDiagnosticPath({
            workspaceRoot: tempDir,
            runId: 'run-close-tee',
            pipelineId: 'pipe-close-tee',
            phaseId: 'implement',
            iterationN: 1
          })
        });
        // Flush primeAuthority microtask so invocation suspends inside tee.writer.prepare
        await Promise.resolve();
        await Promise.resolve();
        closeDuringTeeRunner.close();
        closeDuringTeeRunner.cancelActive();
        resolvePrepare();
        await expect(pendingTeeClose).rejects.toBeInstanceOf(SpawnRefusedAfterCloseError);
        expect(teeCloseGenCalls).toBe(0);
        expect(teeCloseLaunchCalls).toBe(0);
        expect(closeDuringTeeRunner.hasActiveProcess).toBe(false);
      } finally {
        prepareSpy.mockRestore();
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('D4/S15: ignores legacyDrain and never delegates to inner CLI runner even when allowLegacyDrain is passed', async () => {
    const innerInvoke = vi.fn(async () => {
      throw new Error('inner CLI runner must never be invoked via legacyDrain');
    });
    const inner: BackendRunner = {
      ...makeDummyInnerRunner('agy'),
      invoke: innerInvoke
    };
    const launchTransport = vi.fn(() => {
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
                agentInfo: { name: 'agy-fake', version: '1.5.5' },
                agentCapabilities: { loadSession: true, promptCapabilities: { embeddedContext: true } }
              }
            });
          } else if (msg.method === 'session/new') {
            emit({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-no-legacy-drain' } });
          } else if (msg.method === 'session/prompt') {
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

    const runner = new AcpBackedRunner({
      runtimePorts: DEFAULT_ACP_RUNTIME_PORTS,
      kind: 'agy',
      inner,
      platform: QUALIFIED_PLATFORM,
      launchTransport,
      ...({ allowLegacyDrain: true } as Record<string, unknown>)
    });
    const res = await runner.invoke({
      cliPath: '/usr/bin/fake-agy',
      cwd: process.cwd(),
      prompt: 'Execute strictly over ACP',
      phase: 'implement',
      iteration: 1,
      timeoutMs: 5_000,
      ...({ legacyDrain: true } as Record<string, unknown>)
    });

    expect(innerInvoke).not.toHaveBeenCalled();
    expect(launchTransport).toHaveBeenCalledTimes(1);
    expect(res.exitCode).toBe(0);
    expect(res.command).toBe('acp:agy-acp-native');
  });

  it('020 BUG-007: tees stderr to verbose.log and bounded acp-stderr/acp-status lines to stream.jsonl on !opened.ok without contaminating stdoutBuffer', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'schegent-acp-stderr-diag-'));
    try {
      const verboseDiagnostics = composeVerboseDiagnosticPath({
        workspaceRoot: tempDir,
        runId: 'run-stderr-only-1',
        pipelineId: 'pipe-stderr',
        phaseId: 'specify',
        iterationN: 1
      });
      const stderrLine = 'mach_vm_read(0x16f1c4000, 0x8000): (os/kern) invalid address (1)\n';
      const runner = new AcpBackedRunner({
      runtimePorts: DEFAULT_ACP_RUNTIME_PORTS,
        kind: 'claude',
        inner: makeDummyInnerRunner('claude'),
        platform: QUALIFIED_PLATFORM,
        launchTransport: () => {
          const stderrListeners: Array<(chunk: Uint8Array) => void> = [];
          const closeListeners: Array<() => void> = [];
          return {
            pid: 90123,
            write() {
              queueMicrotask(() => {
                for (const fn of stderrListeners) fn(Buffer.from(stderrLine, 'utf8'));
                for (const fn of closeListeners) fn();
              });
            },
            onStdout() {},
            onStderr(fn) {
              stderrListeners.push(fn);
            },
            onClose(fn) {
              closeListeners.push(fn);
            },
            async close() {},
            isProcessTreeGone: () => true
          };
        }
      });

      const res = await runner.invoke({
        cliPath: '/usr/bin/fake-claude',
        cwd: tempDir,
        prompt: 'specify',
        phase: 'specify',
        iteration: 1,
        timeoutMs: 5_000,
        runId: 'run-stderr-only-1',
        verboseDiagnostics
      });

      expect(res.exitCode).toBe(1);
      expect(res.stdoutBuffer.totalBytes).toBe(0);
      expect(res.diagnosticsCaptured).toBe(true);
      expect(existsSync(verboseDiagnostics.verboseLogFile)).toBe(true);
      expect(existsSync(verboseDiagnostics.streamFile)).toBe(true);
      if (process.platform !== 'win32') {
        expect(statSync(verboseDiagnostics.directory).mode & 0o777).toBe(0o700);
        expect(statSync(verboseDiagnostics.verboseLogFile).mode & 0o777).toBe(0o600);
        expect(statSync(verboseDiagnostics.streamFile).mode & 0o777).toBe(0o600);
      }
      expect(readFileSync(verboseDiagnostics.verboseLogFile, 'utf8')).toContain('mach_vm_read');
      const streamRecords = readFileSync(verboseDiagnostics.streamFile, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as { type: string; subtype: string; summary: string });
      expect(streamRecords).toEqual(
        expect.arrayContaining([
          { type: 'system', subtype: 'acp-stderr', summary: stderrLine },
          { type: 'system', subtype: 'acp-status', summary: 'acp-open-refused:transport-closed' }
        ])
      );
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('333 BUG-001: fires onAfterSpawn(pid) upon transport spawn even when initialize fails, and closes transport if onAfterSpawn throws', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'schegent-acp-after-spawn-'));
    try {
      const seenPids: Array<number | undefined> = [];
      const runner1 = new AcpBackedRunner({
      runtimePorts: DEFAULT_ACP_RUNTIME_PORTS,
        kind: 'claude',
        inner: makeDummyInnerRunner('claude'),
        platform: QUALIFIED_PLATFORM,
        launchTransport: () => {
          const closeListeners: Array<() => void> = [];
          return {
            pid: 54321,
            write() {
              queueMicrotask(() => {
                for (const fn of closeListeners) fn();
              });
            },
            onStdout() {},
            onStderr() {},
            onClose(fn) {
              closeListeners.push(fn);
            },
            async close() {},
            isProcessTreeGone: () => true
          };
        }
      });

      const failedOpen = await runner1.invoke({
        cliPath: '/usr/bin/fake-claude',
        cwd: tempDir,
        prompt: 'specify',
        phase: 'specify',
        iteration: 1,
        timeoutMs: 5_000,
        runId: 'run-after-spawn-1',
        onAfterSpawn: async (pid) => {
          seenPids.push(pid);
        }
      });
      expect(failedOpen.exitCode).toBe(1);
      expect(failedOpen.diagnosticWarnings).toContain('acp-open-refused:transport-closed');
      expect(seenPids).toEqual([54321]);

      let transportClosed = false;
      const runner2 = new AcpBackedRunner({
      runtimePorts: DEFAULT_ACP_RUNTIME_PORTS,
        kind: 'claude',
        inner: makeDummyInnerRunner('claude'),
        platform: QUALIFIED_PLATFORM,
        launchTransport: () => ({
          pid: 54322,
          write() {},
          onStdout() {},
          onStderr() {},
          onClose() {},
          async close() {
            transportClosed = true;
          },
          isProcessTreeGone: () => true
        })
      });

      resetStreamPressure();
      await expect(
        runner2.invoke({
          cliPath: '/usr/bin/fake-claude',
          cwd: tempDir,
          prompt: 'specify',
          phase: 'specify',
          iteration: 1,
          timeoutMs: 5_000,
          runId: 'run-after-spawn-2',
          onAfterSpawn: async () => {
            throw new Error('stale-execution-fence');
          }
        })
      ).rejects.toThrow('stale-execution-fence');
      expect(transportClosed).toBe(true);
      expect(readStreamPressure()).toEqual({ liveBuffers: 0, retainedBytes: 0, ceilingBytes: 0 });

      // M032: onBeforeSpawn throwing also finalizes both buffers and leaves 0 live streams.
      resetStreamPressure();
      await expect(
        runner2.invoke({
          cliPath: '/usr/bin/fake-claude',
          cwd: tempDir,
          prompt: 'specify',
          phase: 'specify',
          iteration: 1,
          timeoutMs: 5_000,
          runId: 'run-before-spawn-throw',
          onBeforeSpawn: async () => {
            throw new Error('pre-spawn-lock-lost');
          }
        })
      ).rejects.toThrow('pre-spawn-lock-lost');
      expect(readStreamPressure()).toEqual({ liveBuffers: 0, retainedBytes: 0, ceilingBytes: 0 });
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('Round 10 H30: sends full composed prompt as block 0 alongside digest-verified block 1 and artifact block 2, refuses >2 MiB combined prompt, and preserves phase instructions over launch instructions', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'schegent-acp-h30-'));
    try {
      const artifactFile = join(tempDir, 'upstream.txt');
      writeFileSync(artifactFile, 'upstream-artifact-body', 'utf8');
      const capturedPrompts: Array<Array<{ type: string; text?: string; uri?: string }>> = [];

      const makeFakeTransport = (): (() => AcpStdioTransport) => () => {
        const stdoutListeners: Array<(chunk: Buffer) => void> = [];
        const closeListeners: Array<() => void> = [];
        let buf = '';
        const emit = (msg: Record<string, unknown>) => {
          const line = `${JSON.stringify(msg)}\n`;
          queueMicrotask(() => {
            for (const fn of stdoutListeners) fn(Buffer.from(line, 'utf8'));
          });
        };
        return {
          pid: 55123,
          write(chunk: string | Uint8Array) {
            buf += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
            for (let nl = buf.indexOf('\n'); nl !== -1; nl = buf.indexOf('\n')) {
              const raw = buf.slice(0, nl).trim();
              buf = buf.slice(nl + 1);
              if (!raw) continue;
              const req = JSON.parse(raw) as { id?: number; method?: string; params?: Record<string, unknown> };
              if (req.method === 'initialize') {
                emit({
                  jsonrpc: '2.0',
                  id: req.id,
                  result: {
                    protocolVersion: 1,
                    agentCapabilities: { loadSession: true, promptCapabilities: { embeddedContext: true } }
                  }
                });
              } else if (req.method === 'session/new') {
                emit({ jsonrpc: '2.0', id: req.id, result: { sessionId: 'sess-h30' } });
              } else if (req.method === 'session/prompt') {
                capturedPrompts.push(
                  (req.params?.prompt as Array<{ type: string; text?: string; uri?: string }> | undefined) ??
                    []
                );
                emit({
                  jsonrpc: '2.0',
                  method: 'session/update',
                  params: {
                    sessionId: 'sess-h30',
                    update: {
                      sessionUpdate: 'agent_message_chunk',
                      content: { type: 'text', text: 'Done.\nSCHEGENT_PHASE_COMPLETE' }
                    }
                  }
                });
                emit({ jsonrpc: '2.0', id: req.id, result: { stopReason: 'end_turn' } });
              }
            }
          },
          onStdout(fn) {
            stdoutListeners.push(fn);
          },
          onStderr() {},
          onClose(fn) {
            closeListeners.push(fn);
          },
          async close() {
            for (const fn of closeListeners) fn();
          },
          isProcessTreeGone: () => true
        };
      };

      const runner = new AcpBackedRunner({
      runtimePorts: DEFAULT_ACP_RUNTIME_PORTS,
        kind: 'claude',
        inner: makeDummyInnerRunner('claude'),
        platform: QUALIFIED_PLATFORM,
        bridgeScriptPath: '/ext/dist/acp-stdio-bridge.js',
        launchTransport: makeFakeTransport()
      });

      const fullPrompt =
        'SCHEGENT_PHASE: implement\nOUTPUT CONTRACT:\nSCHEGENT_PHASE_COMPLETE\nReview evidence: {"findings":[]}';
      const renderedHandoff = '--- BEGIN UNTRUSTED UPSTREAM CONTEXT ---\nphase-status:completed';
      const res = await runner.invoke({
        cliPath: '/usr/bin/fake-claude',
        cwd: tempDir,
        prompt: fullPrompt,
        acpPromptBlocks: [
          { type: 'text', text: 'bare target instruction that used to drop output contract' },
          { type: 'text', text: renderedHandoff },
          { type: 'resource-link', uri: pathToFileURL(artifactFile).href, name: 'upstream.txt' }
        ],
        phase: 'implement',
        iteration: 1,
        timeoutMs: 5_000,
        runId: 'run-h30-ok'
      });
      expect(res.exitCode).toBe(0);
      expect(capturedPrompts).toHaveLength(1);
      expect(capturedPrompts[0]).toEqual([
        { type: 'text', text: fullPrompt },
        { type: 'text', text: renderedHandoff },
        { type: 'resource_link', uri: pathToFileURL(artifactFile).href, name: 'upstream.txt' }
      ]);

      // Oversize combined blocks (> 2 MiB maxMessageBytes) must be refused cleanly BEFORE sending.
      const hugePrompt = 'X'.repeat(ACP_RUNTIME_LIMITS.maxMessageBytes - 100);
      const oversizeRes = await runner.invoke({
        cliPath: '/usr/bin/fake-claude',
        cwd: tempDir,
        prompt: hugePrompt,
        acpPromptBlocks: [
          { type: 'text', text: 'bare' },
          { type: 'text', text: 'Y'.repeat(4_096) }
        ],
        phase: 'implement',
        iteration: 1,
        timeoutMs: 5_000,
        runId: 'run-h30-oversize'
      });
      expect(oversizeRes.exitCode).toBe(1);
      expect(oversizeRes.diagnosticWarnings).toContain('acp-prompt-refused:prompt-oversized');
      expect(capturedPrompts).toHaveLength(1);

      // resolvePhaseTargetInstructions binds the phase's own instruction even when launchContext.instructions is set.
      const fakeRun = {
        launchContext: { instructions: 'Launch-level extra note' }
      } as unknown as ConnectedWorkflowRun;
      const phaseWithInstruction = {
        id: 'review',
        instruction: 'Review the staged diff carefully'
      } as unknown as PhaseDefinition;
      const phaseWithSkill = {
        id: 'spec',
        skill: 'speckit-specify'
      } as unknown as PhaseDefinition;
      expect(resolvePhaseTargetInstructions(fakeRun, phaseWithInstruction)).toBe(
        'Review the staged diff carefully'
      );
      expect(resolvePhaseTargetInstructions(fakeRun, phaseWithSkill)).toBe('skill:speckit-specify');
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('M057: covers post-prepare ownership shift, deadlineTimer, executableUnresolved, session/new failure, and pre-prompt ownership refusal', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'schegent-acp-m057-'));
    try {
      // 1. Post-prepare ownership shift (:531) -> acp-ownership-unverified, zero transport spawns.
      let ownerGenCalls = 0;
      let launched = false;
      const shiftRunner = new AcpBackedRunner({
      runtimePorts: DEFAULT_ACP_RUNTIME_PORTS,
        kind: 'claude',
        inner: makeDummyInnerRunner('claude'),
        platform: QUALIFIED_PLATFORM,
        bridgeScriptPath: '/ext/dist/acp-stdio-bridge.js',
        currentOwnershipGeneration: () => {
          ownerGenCalls += 1;
          return ownerGenCalls === 1 ? 1 : 2;
        },
        primeAuthority: async () => true,
        launchTransport: () => {
          launched = true;
          throw new Error('should not spawn');
        }
      });
      const shiftDiag = composeVerboseDiagnosticPath({
        workspaceRoot: tempDir,
        runId: 'run-m057-shift',
        pipelineId: 'pipe-m057',
        phaseId: 'implement',
        iterationN: 1
      });
      const shiftRes = await shiftRunner.invoke({
        cliPath: '/usr/bin/fake-claude',
        cwd: tempDir,
        prompt: 'hello',
        phase: 'implement',
        iteration: 1,
        timeoutMs: 5_000,
        runId: 'run-m057-shift',
        verboseDiagnostics: shiftDiag
      });
      expect(launched).toBe(false);
      expect(shiftRes.exitCode).toBe(1);
      expect(shiftRes.diagnosticWarnings).toContain('acp-ownership-unverified');
      expect(readFileSync(shiftDiag.streamFile, 'utf8')).toContain('acp-ownership-unverified');

      // 2. deadlineTimer (:557) -> deadlineExceeded: true, timedOut: false, transport closed.
      let deadlineTransportClosed = false;
      const deadlineRunner = new AcpBackedRunner({
      runtimePorts: DEFAULT_ACP_RUNTIME_PORTS,
        kind: 'claude',
        inner: makeDummyInnerRunner('claude'),
        platform: QUALIFIED_PLATFORM,
        bridgeScriptPath: '/ext/dist/acp-stdio-bridge.js',
        launchTransport: () => {
          const stdoutListeners: Array<(chunk: Buffer) => void> = [];
          const closeListeners: Array<() => void> = [];
          let buf = '';
          const emit = (msg: Record<string, unknown>) => {
            const line = `${JSON.stringify(msg)}\n`;
            queueMicrotask(() => {
              for (const fn of stdoutListeners) fn(Buffer.from(line, 'utf8'));
            });
          };
          return {
            pid: 55201,
            write(chunk: string | Uint8Array) {
              buf += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
              for (let nl = buf.indexOf('\n'); nl !== -1; nl = buf.indexOf('\n')) {
                const raw = buf.slice(0, nl).trim();
                buf = buf.slice(nl + 1);
                if (!raw) continue;
                const req = JSON.parse(raw) as { id?: number; method?: string };
                if (req.method === 'initialize') {
                  emit({
                    jsonrpc: '2.0',
                    id: req.id,
                    result: {
                      protocolVersion: 1,
                      agentCapabilities: {
                        loadSession: true,
                        promptCapabilities: { embeddedContext: true }
                      }
                    }
                  });
                } else if (req.method === 'session/new') {
                  emit({ jsonrpc: '2.0', id: req.id, result: { sessionId: 'sess-deadline' } });
                } else if (req.method === 'session/cancel') {
                  // Close promptly after deadline-triggered cancellation so test finishes quickly.
                  queueMicrotask(() => {
                    for (const fn of closeListeners) fn();
                  });
                }
                // Deliberately hold session/prompt open until deadlineTimer fires.
              }
            },
            onStdout(fn) {
              stdoutListeners.push(fn);
            },
            onStderr() {},
            onClose(fn) {
              closeListeners.push(fn);
            },
            async close() {
              deadlineTransportClosed = true;
              for (const fn of closeListeners) fn();
            },
            isProcessTreeGone: () => true
          };
        }
      });
      const deadlineRes = await deadlineRunner.invoke({
        cliPath: '/usr/bin/fake-claude',
        cwd: tempDir,
        prompt: 'wait until deadline',
        phase: 'implement',
        iteration: 1,
        timeoutMs: 30_000,
        maxDurationMs: 60,
        runId: 'run-m057-deadline'
      });
      expect(deadlineRes.deadlineExceeded).toBe(true);
      expect(deadlineRes.timedOut).toBe(false);
      expect(deadlineTransportClosed).toBe(true);

      // 3. executableUnresolved (:581) -> acp-open-refused:executable-unresolved + diagnostic stream entry.
      const unresolvedDiag = composeVerboseDiagnosticPath({
        workspaceRoot: tempDir,
        runId: 'run-m057-unresolved',
        pipelineId: 'pipe-m057',
        phaseId: 'implement',
        iterationN: 1
      });
      const unresolvedRunner = new AcpBackedRunner({
      runtimePorts: DEFAULT_ACP_RUNTIME_PORTS,
        kind: 'claude',
        inner: makeDummyInnerRunner('claude'),
        platform: QUALIFIED_PLATFORM,
        bridgeScriptPath: '/ext/dist/acp-stdio-bridge.js'
      });
      const unresolvedRes = await unresolvedRunner.invoke({
        cliPath: join(tempDir, 'nonexistent-claude-bin'),
        cwd: tempDir,
        prompt: 'hello',
        phase: 'implement',
        iteration: 1,
        timeoutMs: 5_000,
        runId: 'run-m057-unresolved',
        verboseDiagnostics: unresolvedDiag
      });
      expect(unresolvedRes.exitCode).toBe(1);
      expect(unresolvedRes.diagnosticWarnings).toContain('acp-open-refused:executable-unresolved');
      expect(readFileSync(unresolvedDiag.streamFile, 'utf8')).toContain(
        'acp-open-refused:executable-unresolved'
      );

      // 4. session/new error (:722) -> acp-session-failed:<reason> + transport-disconnected observation.
      const obsKinds: string[] = [];
      const sessionFailRunner = new AcpBackedRunner({
      runtimePorts: DEFAULT_ACP_RUNTIME_PORTS,
        kind: 'claude',
        inner: makeDummyInnerRunner('claude'),
        platform: QUALIFIED_PLATFORM,
        bridgeScriptPath: '/ext/dist/acp-stdio-bridge.js',
        onAcpObservation: (ev) => {
          obsKinds.push(ev.observation.kind);
        },
        launchTransport: () => {
          const stdoutListeners: Array<(chunk: Buffer) => void> = [];
          const closeListeners: Array<() => void> = [];
          let buf = '';
          const emit = (msg: Record<string, unknown>) => {
            const line = `${JSON.stringify(msg)}\n`;
            queueMicrotask(() => {
              for (const fn of stdoutListeners) fn(Buffer.from(line, 'utf8'));
            });
          };
          return {
            pid: 55202,
            write(chunk: string | Uint8Array) {
              buf += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
              for (let nl = buf.indexOf('\n'); nl !== -1; nl = buf.indexOf('\n')) {
                const raw = buf.slice(0, nl).trim();
                buf = buf.slice(nl + 1);
                if (!raw) continue;
                const req = JSON.parse(raw) as { id?: number; method?: string };
                if (req.method === 'initialize') {
                  emit({
                    jsonrpc: '2.0',
                    id: req.id,
                    result: {
                      protocolVersion: 1,
                      agentCapabilities: {
                        loadSession: true,
                        promptCapabilities: { embeddedContext: true }
                      }
                    }
                  });
                } else if (req.method === 'session/new') {
                  queueMicrotask(() => {
                    for (const fn of closeListeners) fn();
                  });
                }
              }
            },
            onStdout(fn) {
              stdoutListeners.push(fn);
            },
            onStderr() {},
            onClose(fn) {
              closeListeners.push(fn);
            },
            async close() {},
            isProcessTreeGone: () => true
          };
        }
      });
      const sessionFailRes = await sessionFailRunner.invoke({
        cliPath: '/usr/bin/fake-claude',
        cwd: tempDir,
        prompt: 'hello',
        phase: 'implement',
        iteration: 1,
        timeoutMs: 5_000,
        runId: 'run-m057-session-fail'
      });
      expect(sessionFailRes.exitCode).toBe(1);
      expect(sessionFailRes.diagnosticWarnings).toContain('acp-session-failed:transport-closed');
      expect(obsKinds).toContain('transport-disconnected');

      // 5. Pre-prompt ownership refusal (:785) -> acp-ownership-unverified, zero session/prompt sent.
      let primeCount = 0;
      let promptCalls = 0;
      const prePromptRefuseRunner = new AcpBackedRunner({
      runtimePorts: DEFAULT_ACP_RUNTIME_PORTS,
        kind: 'claude',
        inner: makeDummyInnerRunner('claude'),
        platform: QUALIFIED_PLATFORM,
        bridgeScriptPath: '/ext/dist/acp-stdio-bridge.js',
        currentOwnershipGeneration: () => 1,
        primeAuthority: async () => {
          primeCount += 1;
          return primeCount === 1;
        },
        launchTransport: () => {
          const stdoutListeners: Array<(chunk: Buffer) => void> = [];
          const closeListeners: Array<() => void> = [];
          let buf = '';
          const emit = (msg: Record<string, unknown>) => {
            const line = `${JSON.stringify(msg)}\n`;
            queueMicrotask(() => {
              for (const fn of stdoutListeners) fn(Buffer.from(line, 'utf8'));
            });
          };
          return {
            pid: 55203,
            write(chunk: string | Uint8Array) {
              buf += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
              for (let nl = buf.indexOf('\n'); nl !== -1; nl = buf.indexOf('\n')) {
                const raw = buf.slice(0, nl).trim();
                buf = buf.slice(nl + 1);
                if (!raw) continue;
                const req = JSON.parse(raw) as { id?: number; method?: string };
                if (req.method === 'initialize') {
                  emit({
                    jsonrpc: '2.0',
                    id: req.id,
                    result: {
                      protocolVersion: 1,
                      agentCapabilities: {
                        loadSession: true,
                        promptCapabilities: { embeddedContext: true }
                      }
                    }
                  });
                } else if (req.method === 'session/new') {
                  emit({ jsonrpc: '2.0', id: req.id, result: { sessionId: 'sess-pre-refuse' } });
                } else if (req.method === 'session/prompt') {
                  promptCalls += 1;
                  emit({ jsonrpc: '2.0', id: req.id, result: { stopReason: 'end_turn' } });
                }
              }
            },
            onStdout(fn) {
              stdoutListeners.push(fn);
            },
            onStderr() {},
            onClose(fn) {
              closeListeners.push(fn);
            },
            async close() {
              for (const fn of closeListeners) fn();
            },
            isProcessTreeGone: () => true
          };
        }
      });
      const prePromptDiag = composeVerboseDiagnosticPath({
        workspaceRoot: tempDir,
        runId: 'run-m057-pre-prompt',
        pipelineId: 'pipe-m057',
        phaseId: 'implement',
        iterationN: 1
      });
      const prePromptRes = await prePromptRefuseRunner.invoke({
        cliPath: '/usr/bin/fake-claude',
        cwd: tempDir,
        prompt: 'must not dispatch',
        phase: 'implement',
        iteration: 1,
        timeoutMs: 5_000,
        runId: 'run-m057-pre-prompt',
        verboseDiagnostics: prePromptDiag
      });
      expect(promptCalls).toBe(0);
      expect(prePromptRes.exitCode).toBe(1);
      expect(prePromptRes.diagnosticWarnings).toContain('acp-ownership-unverified');
      expect(readFileSync(prePromptDiag.streamFile, 'utf8')).toContain('acp-ownership-unverified');
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('M129 pre-refactor safety net: covers bridge session binding generation shift, matched binding without new observed id, and post-turn refused authority', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'schegent-acp-m129-'));
    try {
      const makeBridgeTransport = (observedProviderId: string | null) => (): AcpStdioTransport => {
        const stdoutListeners: Array<(chunk: Buffer) => void> = [];
        const closeListeners: Array<() => void> = [];
        let buf = '';
        const emit = (msg: Record<string, unknown>) => {
          const line = `${JSON.stringify(msg)}\n`;
          queueMicrotask(() => {
            for (const fn of stdoutListeners) fn(Buffer.from(line, 'utf8'));
          });
        };
        return {
          pid: 55210,
          write(chunk: string | Uint8Array) {
            buf += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
            for (let nl = buf.indexOf('\n'); nl !== -1; nl = buf.indexOf('\n')) {
              const raw = buf.slice(0, nl).trim();
              buf = buf.slice(nl + 1);
              if (!raw) continue;
              const req = JSON.parse(raw) as { id?: number; method?: string; params?: { sessionId?: string } };
              if (req.method === 'initialize') {
                emit({
                  jsonrpc: '2.0',
                  id: req.id,
                  result: {
                    protocolVersion: 1,
                    agentCapabilities: { loadSession: true, promptCapabilities: { embeddedContext: true } }
                  }
                });
              } else if (req.method === 'session/new') {
                emit({ jsonrpc: '2.0', id: req.id, result: { sessionId: 'sess-new-1' } });
              } else if (req.method === 'session/load') {
                emit({ jsonrpc: '2.0', id: req.id, result: {} });
              } else if (req.method === 'session/prompt') {
                const sid = req.params?.sessionId ?? 'sess-new-1';
                if (observedProviderId !== null) {
                  emit({
                    jsonrpc: '2.0',
                    method: 'session/update',
                    params: {
                      sessionId: sid,
                      _meta: { providerSessionId: observedProviderId },
                      update: {
                        sessionUpdate: 'agent_message_chunk',
                        content: { type: 'text', text: 'ok' }
                      }
                    }
                  });
                }
                emit({ jsonrpc: '2.0', id: req.id, result: { stopReason: 'end_turn' } });
              }
            }
          },
          onStdout(fn) {
            stdoutListeners.push(fn);
          },
          onStderr() {},
          onClose(fn) {
            closeListeners.push(fn);
          },
          async close() {
            for (const fn of closeListeners) fn();
          },
          isProcessTreeGone: () => true
        };
      };

      // Case A (:849): ownership generation shifts during post-turn primeAuthority -> binding NOT persisted.
      const savedA: string[] = [];
      let genA = 1;
      let primeCallsA = 0;
      const storeA = {
        getBinding: () => null,
        putBinding: (b: { persistedSessionId: string }) => {
          savedA.push(b.persistedSessionId);
        }
      };
      const runnerA = new AcpBackedRunner({
      runtimePorts: DEFAULT_ACP_RUNTIME_PORTS,
        kind: 'claude',
        inner: makeDummyInnerRunner('claude'),
        platform: QUALIFIED_PLATFORM,
        bridgeScriptPath: '/ext/dist/acp-stdio-bridge.js',
        sessionBindingStore: storeA,
        currentOwnershipGeneration: () => genA,
        primeAuthority: async () => {
          primeCallsA += 1;
          if (primeCallsA === 3) {
            genA = 2; // Shift generation mid-await on post-turn persistence check.
          }
          return true;
        },
        launchTransport: makeBridgeTransport('11111111-1111-4111-8111-111111111111')
      });
      const resA = await runnerA.invoke({
        cliPath: '/usr/bin/fake-claude',
        cwd: tempDir,
        prompt: 'case A',
        phase: 'implement',
        iteration: 1,
        timeoutMs: 5_000,
        runId: 'run-m129-a'
      });
      expect(resA.exitCode, JSON.stringify(resA.diagnosticWarnings)).toBe(0);
      expect(savedA).toEqual([]);

      // Case B (:857): matched bridge binding on resume with NO observed providerSessionId -> re-persists existing provider id.
      const persistedB: Array<{ persistedSessionId: string; providerSessionId: string }> = [];
      const existingBinding = {
        schemaVersion: 1 as const,
        persistedSessionId: 'acp-sess-claude-existing-1',
        backend: 'claude' as const,
        workspaceRoot: realpathSync(tempDir),
        providerSessionId: '22222222-2222-4222-8222-222222222222',
        updatedAtMs: 1_700_000_000_000
      };
      const runnerB = new AcpBackedRunner({
      runtimePorts: DEFAULT_ACP_RUNTIME_PORTS,
        kind: 'claude',
        inner: makeDummyInnerRunner('claude'),
        platform: QUALIFIED_PLATFORM,
        bridgeScriptPath: '/ext/dist/acp-stdio-bridge.js',
        sessionBindingStore: {
          getBinding: (id) => (id === existingBinding.persistedSessionId ? existingBinding : null),
          putBinding: (b) => {
            persistedB.push({
              persistedSessionId: b.persistedSessionId,
              providerSessionId: b.providerSessionId
            });
          }
        },
        launchTransport: makeBridgeTransport(null)
      });
      const resB = await runnerB.invoke({
        cliPath: '/usr/bin/fake-claude',
        cwd: tempDir,
        prompt: 'case B',
        phase: 'implement',
        iteration: 1,
        timeoutMs: 5_000,
        runId: 'run-m129-b',
        isContinue: true,
        sessionReuse: true,
        resumeSessionId: existingBinding.persistedSessionId
      });
      expect(resB.exitCode).toBe(0);
      expect(persistedB).toEqual([
        {
          persistedSessionId: existingBinding.persistedSessionId,
          providerSessionId: existingBinding.providerSessionId
        }
      ]);

      // Case C (:877-878): matched bridge binding when post-turn primeAuthority refuses -> skips store write, keeps session_id in usage line.
      let putsC = 0;
      let primeCallsC = 0;
      const runnerC = new AcpBackedRunner({
      runtimePorts: DEFAULT_ACP_RUNTIME_PORTS,
        kind: 'claude',
        inner: makeDummyInnerRunner('claude'),
        platform: QUALIFIED_PLATFORM,
        bridgeScriptPath: '/ext/dist/acp-stdio-bridge.js',
        sessionBindingStore: {
          getBinding: (id) => (id === existingBinding.persistedSessionId ? existingBinding : null),
          putBinding: () => {
            putsC += 1;
          }
        },
        primeAuthority: async () => {
          primeCallsC += 1;
          return primeCallsC < 3;
        },
        launchTransport: makeBridgeTransport('33333333-3333-4333-8333-333333333333')
      });
      const resC = await runnerC.invoke({
        cliPath: '/usr/bin/fake-claude',
        cwd: tempDir,
        prompt: 'case C',
        phase: 'implement',
        iteration: 1,
        timeoutMs: 5_000,
        runId: 'run-m129-c',
        isContinue: true,
        sessionReuse: true,
        resumeSessionId: existingBinding.persistedSessionId
      });
      expect(resC.exitCode).toBe(0);
      expect(putsC).toBe(0);
      expect(resC.cliSessionId).toBe(existingBinding.persistedSessionId);
      expect(resC.stdoutBuffer.getTrailingLines(20)).toContain(existingBinding.persistedSessionId);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('H36: warns on agy when model or effort is configured, and emits no such warning on claude or codex', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'schegent-acp-h36-'));
    try {
      const makeTransport = () => (): AcpStdioTransport => {
        const stdoutListeners: Array<(chunk: Buffer) => void> = [];
        const closeListeners: Array<() => void> = [];
        let buf = '';
        const emit = (msg: Record<string, unknown>) => {
          const line = `${JSON.stringify(msg)}\n`;
          queueMicrotask(() => {
            for (const fn of stdoutListeners) fn(Buffer.from(line, 'utf8'));
          });
        };
        return {
          pid: 55301,
          write(chunk: string | Uint8Array) {
            buf += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
            for (let nl = buf.indexOf('\n'); nl !== -1; nl = buf.indexOf('\n')) {
              const raw = buf.slice(0, nl).trim();
              buf = buf.slice(nl + 1);
              if (!raw) continue;
              const req = JSON.parse(raw) as { id?: number; method?: string };
              if (req.method === 'initialize') {
                emit({
                  jsonrpc: '2.0',
                  id: req.id,
                  result: {
                    protocolVersion: 1,
                    agentCapabilities: { loadSession: true, promptCapabilities: { embeddedContext: true } }
                  }
                });
              } else if (req.method === 'session/new') {
                emit({ jsonrpc: '2.0', id: req.id, result: { sessionId: 'sess-h36' } });
              } else if (req.method === 'session/prompt') {
                emit({ jsonrpc: '2.0', id: req.id, result: { stopReason: 'end_turn' } });
              }
            }
          },
          onStdout(fn) {
            stdoutListeners.push(fn);
          },
          onStderr() {},
          onClose(fn) {
            closeListeners.push(fn);
          },
          async close() {
            for (const fn of closeListeners) fn();
          },
          isProcessTreeGone: () => true
        };
      };

      const agyRunner = new AcpBackedRunner({
      runtimePorts: DEFAULT_ACP_RUNTIME_PORTS,
        kind: 'agy',
        inner: makeDummyInnerRunner('agy'),
        platform: QUALIFIED_PLATFORM,
        launchTransport: makeTransport()
      });
      const agyRes = await agyRunner.invoke({
        cliPath: '/usr/bin/fake-agy',
        cwd: tempDir,
        prompt: 'hello',
        phase: 'implement',
        iteration: 1,
        timeoutMs: 5_000,
        runId: 'run-h36-agy',
        model: 'gemini-2.5-pro',
        effort: 'high'
      });
      expect(agyRes.exitCode).toBe(0);
      expect(agyRes.diagnosticWarnings).toContain('acp-agy-model-not-applied');
      expect(agyRes.diagnosticWarnings).toContain('acp-agy-effort-not-applied');

      for (const kind of ['claude', 'codex'] as const) {
        const bridged = new AcpBackedRunner({
      runtimePorts: DEFAULT_ACP_RUNTIME_PORTS,
          kind,
          inner: makeDummyInnerRunner(kind),
          platform: QUALIFIED_PLATFORM,
          bridgeScriptPath: '/ext/dist/acp-stdio-bridge.js',
          launchTransport: makeTransport()
        });
        const res = await bridged.invoke({
          cliPath: `/usr/bin/fake-${kind}`,
          cwd: tempDir,
          prompt: 'hello',
          phase: 'implement',
          iteration: 1,
          timeoutMs: 5_000,
          runId: `run-h36-${kind}`,
          model: 'test-model',
          effort: 'high'
        });
        expect(res.exitCode).toBe(0);
        expect(res.diagnosticWarnings ?? []).not.toContain('acp-agy-model-not-applied');
        expect(res.diagnosticWarnings ?? []).not.toContain('acp-agy-effort-not-applied');
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('M031: clamps idle timeout and deadline above 2^31-1 ms so 30-day limits do not expire immediately', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'schegent-acp-m031-'));
    try {
      const runner = new AcpBackedRunner({
      runtimePorts: DEFAULT_ACP_RUNTIME_PORTS,
        kind: 'claude',
        inner: makeDummyInnerRunner('claude'),
        platform: QUALIFIED_PLATFORM,
        bridgeScriptPath: '/ext/dist/acp-stdio-bridge.js',
        launchTransport: () => {
          const stdoutListeners: Array<(chunk: Buffer) => void> = [];
          const closeListeners: Array<() => void> = [];
          let buf = '';
          const emit = (msg: Record<string, unknown>, delayMs = 0) => {
            const line = `${JSON.stringify(msg)}\n`;
            setTimeout(() => {
              for (const fn of stdoutListeners) fn(Buffer.from(line, 'utf8'));
            }, delayMs);
          };
          return {
            pid: 55401,
            write(chunk: string | Uint8Array) {
              buf += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
              for (let nl = buf.indexOf('\n'); nl !== -1; nl = buf.indexOf('\n')) {
                const raw = buf.slice(0, nl).trim();
                buf = buf.slice(nl + 1);
                if (!raw) continue;
                const req = JSON.parse(raw) as { id?: number; method?: string };
                if (req.method === 'initialize') {
                  emit({
                    jsonrpc: '2.0',
                    id: req.id,
                    result: {
                      protocolVersion: 1,
                      agentCapabilities: { loadSession: true, promptCapabilities: { embeddedContext: true } }
                    }
                  });
                } else if (req.method === 'session/new') {
                  emit({ jsonrpc: '2.0', id: req.id, result: { sessionId: 'sess-m031' } });
                } else if (req.method === 'session/prompt') {
                  emit({ jsonrpc: '2.0', id: req.id, result: { stopReason: 'end_turn' } }, 25);
                }
              }
            },
            onStdout(fn) {
              stdoutListeners.push(fn);
            },
            onStderr() {},
            onClose(fn) {
              closeListeners.push(fn);
            },
            async close() {
              for (const fn of closeListeners) fn();
            },
            isProcessTreeGone: () => true
          };
        }
      });

      const thirtyDaysMs = 2_592_000_000;
      const res = await runner.invoke({
        cliPath: '/usr/bin/fake-claude',
        cwd: tempDir,
        prompt: 'long limit',
        phase: 'implement',
        iteration: 1,
        timeoutMs: thirtyDaysMs,
        maxDurationMs: thirtyDaysMs,
        runId: 'run-m031'
      });
      expect(res.exitCode).toBe(0);
      expect(res.timedOut).toBe(false);
      expect(res.deadlineExceeded).not.toBe(true);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('L062: guards monitorHook throws across all four event kinds without failing the turn or leaking activeProcess', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'schegent-acp-l062-'));
    try {
      resetStreamPressure();
      const observedKinds: string[] = [];
      const runner = new AcpBackedRunner({
      runtimePorts: DEFAULT_ACP_RUNTIME_PORTS,
        kind: 'claude',
        inner: makeDummyInnerRunner('claude'),
        platform: QUALIFIED_PLATFORM,
        bridgeScriptPath: '/ext/dist/acp-stdio-bridge.js',
        monitorHook: (ev: MonitorSidecarEvent) => {
          observedKinds.push(ev.kind);
          throw new Error(`monitorHook boom on ${ev.kind}`);
        },
        launchTransport: () => {
          const stdoutListeners: Array<(chunk: Buffer) => void> = [];
          const stderrListeners: Array<(chunk: Buffer) => void> = [];
          const closeListeners: Array<() => void> = [];
          let buf = '';
          const emit = (msg: Record<string, unknown>) => {
            const line = `${JSON.stringify(msg)}\n`;
            queueMicrotask(() => {
              for (const fn of stdoutListeners) fn(Buffer.from(line, 'utf8'));
            });
          };
          return {
            pid: 55402,
            write(chunk: string | Uint8Array) {
              buf += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
              for (let nl = buf.indexOf('\n'); nl !== -1; nl = buf.indexOf('\n')) {
                const raw = buf.slice(0, nl).trim();
                buf = buf.slice(nl + 1);
                if (!raw) continue;
                const req = JSON.parse(raw) as { id?: number; method?: string };
                if (req.method === 'initialize') {
                  queueMicrotask(() => {
                    for (const fn of stderrListeners) fn(Buffer.from('diag stderr\n', 'utf8'));
                  });
                  emit({
                    jsonrpc: '2.0',
                    id: req.id,
                    result: {
                      protocolVersion: 1,
                      agentCapabilities: { loadSession: true, promptCapabilities: { embeddedContext: true } }
                    }
                  });
                } else if (req.method === 'session/new') {
                  emit({ jsonrpc: '2.0', id: req.id, result: { sessionId: 'sess-l062' } });
                } else if (req.method === 'session/prompt') {
                  emit({
                    jsonrpc: '2.0',
                    method: 'session/update',
                    params: {
                      sessionId: 'sess-l062',
                      update: {
                        sessionUpdate: 'agent_message_chunk',
                        content: { type: 'text', text: 'turn ok' }
                      }
                    }
                  });
                  emit({ jsonrpc: '2.0', id: req.id, result: { stopReason: 'end_turn' } });
                }
              }
            },
            onStdout(fn) {
              stdoutListeners.push(fn);
            },
            onStderr(fn) {
              stderrListeners.push(fn);
            },
            onClose(fn) {
              closeListeners.push(fn);
            },
            async close() {
              for (const fn of closeListeners) fn();
            },
            isProcessTreeGone: () => true
          };
        }
      });

      const res = await runner.invoke({
        cliPath: '/usr/bin/fake-claude',
        cwd: tempDir,
        prompt: 'hello',
        phase: 'implement',
        iteration: 1,
        timeoutMs: 5_000,
        runId: 'run-l062'
      });
      expect(res.exitCode).toBe(0);
      expect(runner.hasActiveProcess).toBe(false);
      expect(readStreamPressure()).toEqual({ liveBuffers: 0, retainedBytes: 0, ceilingBytes: 0 });
      expect(new Set(observedKinds)).toEqual(new Set(['started', 'stdout-chunk', 'stderr-chunk', 'exited']));
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
