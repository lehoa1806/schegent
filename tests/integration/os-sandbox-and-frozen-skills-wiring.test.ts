import { DEFAULT_ACP_RUNTIME_PORTS } from '../../src/services/acp-runtime/default-runner-ports';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_QUEUE_ID } from '../../src/contracts/queue-identity';
import {
  OS_SANDBOX_UNAVAILABLE_WARNING,
  type OsSandboxPreparedAttempt,
  type OsSandboxRuntimePort
} from '../../src/contracts/os-sandbox';
import { FrozenSkillIntegrityError } from '../../src/contracts/frozen-skills';
import type { BackendRunner } from '../../src/contracts/backend-runner';
import type { PhaseDefinition } from '../../src/contracts/process-definitions';
import type { WorkflowDefinition } from '../../src/contracts/workflow-definitions';
import { classifyStartFailure } from '../../src/controller/start-failure-classification';
import { SanitizedLogger } from '../../src/lib/logger';
import {
  appendFrozenSkillsToResumePrompt,
  computeSkillBodySha256,
  freezePhaseSkills
} from '../../src/lib/frozen-skills';
import { AcpBackedRunner } from '../../src/runner/acp-backed-runner';
import { PromptBuilder } from '../../src/runner/prompt-builder';
import { QueueManager } from '../../src/queue/queue-manager';
import { GuardedRunService } from '../../src/services/guarded-run-service';
import { WorkflowRunFactory } from '../../src/services/workflow-run-factory';
import { launchComposableWorkflow } from '../../src/services/workflow-execution/workflow-launcher';
import { startPhaseAttempt } from '../../src/services/workflow-execution/phase-attempt-start';
import { validateRunRequest } from '../../src/services/run-request/run-request-validator';
import { runRequestProbes } from '../../src/services/run-request/run-request-probes';
import { WorkspaceLockManager } from '../../src/state/lock';
import { WorkspaceStateStore } from '../../src/state/workspace-state';
import { buildCatalog, type PhaseDef } from '../../src/config/pipeline-config';
import { removeTempRoot } from '../temp-root-cleanup';
import { FakeMemento } from '../fixtures/state/ownership-harness';

const tempRoots: string[] = [];

async function makeTempWorkspace(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop();
    if (dir !== undefined) await removeTempRoot(dir);
  }
});

function makeDummyInner(): BackendRunner {
  return {
    hasActiveProcess: false,
    invoke: vi.fn(async () => {
      throw new Error('inner CLI runner should not run');
    }),
    cancelActive: vi.fn(() => false),
    close: vi.fn(() => {}),
    settleTeardowns: vi.fn(async () => [])
  };
}

function makeFakeAcpTransport(capturedPrompts: Array<readonly unknown[]>) {
  return vi.fn((_launch: unknown) => {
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
        const msg = JSON.parse(line.trim()) as {
          id?: number;
          method?: string;
          params?: { prompt?: readonly unknown[] };
        };
        if (msg.method === 'initialize') {
          emit({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              protocolVersion: 1,
              agentInfo: { name: 'fake', version: '1.0.0' },
              agentCapabilities: { loadSession: true, promptCapabilities: { embeddedContext: true } }
            }
          });
        } else if (msg.method === 'session/new') {
          emit({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-wired-1' } });
        } else if (msg.method === 'session/prompt') {
          capturedPrompts.push(msg.params?.prompt ?? []);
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
}

describe('FR-R9-01 wired integration — AcpBackedRunner sandbox/handoff and enqueue-time skill freezing', () => {
  it('T1 + G2: AcpBackedRunner applies wrapped sandbox env/unset/launch/pinning/dispose, refuses before spawn when sandbox is unavailable, and appends frozen skills on contextPolicy acpPromptBlocks', async () => {
    const capturedPrompts: Array<readonly unknown[]> = [];
    const launchTransport = makeFakeAcpTransport(capturedPrompts);
    const disposed = vi.fn(async () => {});
    const wrapLaunch = vi.fn((inner: { readonly command: string; readonly args: readonly string[] }) => ({
      command: '/usr/bin/sandbox-exec',
      args: ['-f', '/tmp/ctrl/test.sb', '--', inner.command, ...inner.args]
    }));

    const preparedAttempt: OsSandboxPreparedAttempt = {
      envOverlay: { HOME: '/tmp/scratch-home', HTTPS_PROXY: 'http://127.0.0.1:43210' },
      envUnset: ['ALL_PROXY', 'CLAUDE_CONFIG_DIR'],
      writeProfile: 'workspace-write',
      stagedAuthKind: 'credentials-file',
      disclosedResiduals: [],
      wrapLaunch,
      claudeSettingsPath: '/tmp/ctrl/claude-settings.json',
      claudeSettingSources: 'user',
      claudeDisableSlashCommands: true,
      snapshotEgressStats: () => ({
        allowedCount: 0,
        deniedCount: 0,
        allowedHostsSeen: [],
        deniedTargetsSeen: []
      }),
      dispose: disposed
    };

    const prepareAttempt = vi.fn(async () => ({
      outcome: 'wrapped' as const,
      attempt: preparedAttempt
    }));
    const osSandbox: OsSandboxRuntimePort = {
      prepareAttempt,
      cleanupRun: vi.fn(async () => {}),
      cleanupAll: vi.fn(async () => {})
    };

    const runner = new AcpBackedRunner({
      runtimePorts: DEFAULT_ACP_RUNTIME_PORTS,
      kind: 'claude',
      inner: makeDummyInner(),
      platform: { os: 'darwin', arch: 'arm64', locality: 'local' },
      bridgeScriptPath: '/ext/dist/acp-stdio-bridge.js',
      osSandbox,
      launchTransport
    });

    const ws = await makeTempWorkspace('schegent-wired-handoff-');
    const skillDir = path.join(ws, '.claude', 'skills', 'spec-writer');
    await fs.mkdir(skillDir, { recursive: true });
    await fs.writeFile(skillDir + '/SKILL.md', 'ORIGINAL ENQUEUE SKILL BODY', 'utf8');
    const frozen = await freezePhaseSkills(
      ws,
      [{ id: 'p1', runner: 'claude', skill: 'spec-writer' }],
      { defaultRunner: 'claude' }
    );

    const res = await runner.invoke({
      cliPath: '/usr/local/bin/claude',
      cwd: ws,
      prompt: 'Full composed prompt with OUTPUT CONTRACT and completion token',
      acpPromptBlocks: [
        { type: 'text', text: 'Target instructions for handoff' },
        { type: 'text', text: 'Rendered upstream context' }
      ],
      frozenSkills: frozen,
      env: { ALL_PROXY: 'http://evil:9999', CLAUDE_CONFIG_DIR: '/real/home/.claude' },
      phase: 'p1',
      iteration: 1,
      timeoutMs: 5_000,
      runId: 'run-wired-1'
    });

    expect(res.exitCode).toBe(0);
    expect(prepareAttempt).toHaveBeenCalledTimes(1);
    expect(wrapLaunch).toHaveBeenCalledTimes(1);
    expect(disposed).toHaveBeenCalledTimes(1);

    // wrapLaunch received the resolved bridge launch spec carrying Claude pinning flags.
    const innerLaunch = wrapLaunch.mock.calls[0]?.[0] as {
      command: string;
      args: readonly string[];
    };
    expect(innerLaunch.args).toContain('--claude-settings');
    expect(innerLaunch.args).toContain('/tmp/ctrl/claude-settings.json');
    expect(innerLaunch.args).toContain('--claude-setting-sources');
    expect(innerLaunch.args).toContain('user');
    expect(innerLaunch.args).toContain('--claude-disable-slash-commands');
    const wrappedLaunch = wrapLaunch.mock.results[0]?.value as {
      command: string;
      args: readonly string[];
    };
    expect(wrappedLaunch.command).toBe('/usr/bin/sandbox-exec');

    // G2 + Round 10 H30: block 0 carries the full composed prompt, block 1 keeps the rendered
    // upstream context intact, and the frozen skill snapshot block is appended when not already present.
    const sentBlocks = capturedPrompts[0] as Array<{ type: string; text?: string }>;
    expect(sentBlocks[0]?.text).toBe('Full composed prompt with OUTPUT CONTRACT and completion token');
    expect(sentBlocks[1]?.text).toBe('Rendered upstream context');
    expect(sentBlocks.some((b) => b.text?.includes('ORIGINAL ENQUEUE SKILL BODY'))).toBe(true);

    // T1 refusal arm: unavailable sandbox refuses BEFORE spawn with zero transport launches.
    const refusedLaunch = makeFakeAcpTransport([]);
    const refusedRunner = new AcpBackedRunner({
      runtimePorts: DEFAULT_ACP_RUNTIME_PORTS,
      kind: 'claude',
      inner: makeDummyInner(),
      platform: { os: 'darwin', arch: 'arm64', locality: 'local' },
      bridgeScriptPath: '/ext/dist/acp-stdio-bridge.js',
      osSandbox: {
        prepareAttempt: async () => ({
          outcome: 'refused',
          warningCode: OS_SANDBOX_UNAVAILABLE_WARNING,
          detail: 'sandbox unavailable'
        }),
        cleanupRun: async () => {},
        cleanupAll: async () => {}
      },
      launchTransport: refusedLaunch
    });
    const refusedRes = await refusedRunner.invoke({
      cliPath: '/usr/local/bin/claude',
      cwd: ws,
      prompt: 'should refuse before spawn',
      phase: 'p1',
      iteration: 1,
      timeoutMs: 5_000,
      runId: 'run-refused-1'
    });
    expect(refusedLaunch).not.toHaveBeenCalled();
    expect(refusedRes.exitCode).toBe(1);
    expect(refusedRes.diagnosticWarnings).toContain(OS_SANDBOX_UNAVAILABLE_WARNING);
  });

  it('G1 + T2 (composable workflow): freezes BOTH inline /skill and named skill at workflow launch; post-launch and pre-resume edits never reach node 1, node 2, or retries', async () => {
    const ws = await makeTempWorkspace('schegent-wired-workflow-');
    const inlineSkillPath = path.join(ws, '.claude', 'skills', 'wf-inline', 'SKILL.md');
    const namedSkillPath = path.join(ws, '.claude', 'skills', 'wf-named', 'SKILL.md');
    await fs.mkdir(path.dirname(inlineSkillPath), { recursive: true });
    await fs.mkdir(path.dirname(namedSkillPath), { recursive: true });
    const v1Inline = 'INLINE SKILL V1 AT ENQUEUE';
    const v1Named = 'NAMED SKILL V1 AT ENQUEUE';
    await fs.writeFile(inlineSkillPath, v1Inline, 'utf8');
    await fs.writeFile(namedSkillPath, v1Named, 'utf8');

    const phase1: PhaseDefinition = {
      phaseId: 'phase-inline',
      version: 1,
      name: 'Inline Phase',
      instruction: '/wf-inline run first step'
    };
    const phase2: PhaseDefinition = {
      phaseId: 'phase-named',
      version: 1,
      name: 'Named Phase',
      skill: 'wf-named'
    };
    const workflow: WorkflowDefinition = {
      workflowId: 'wf-freeze-test',
      version: 1,
      name: 'Freeze Test Workflow',
      startNodeIds: ['n1'],
      nodes: [
        { nodeId: 'n1', label: 'Node 1', kind: 'phase', phaseId: 'phase-inline' },
        { nodeId: 'n2', label: 'Node 2', kind: 'phase', phaseId: 'phase-named' }
      ],
      connections: [
        {
          from: { nodeId: 'n1' },
          to: { kind: 'node', nodeId: 'n2' },
          handoff: 'auto',
          priority: 0
        }
      ]
    };

    const memento = new FakeMemento();
    const store = new WorkspaceStateStore(memento);
    await store.initialize();
    const queue = new QueueManager(store);
    const logger = new SanitizedLogger();
    const lock = new WorkspaceLockManager(store, 'test-owner-wf');
    await lock.tryAcquire();
    const emptyCatalog = buildCatalog([], [], { claude: [], codex: [], agy: [] }, '');
    const guardedRun = new GuardedRunService({
      isWorkspaceTrusted: () => true,
      lock,
      queue,
      controller: { getCatalog: () => emptyCatalog },
      logger,
      store,
      workspaceRoot: ws,
      defaultRunnerKind: 'claude'
    });

    const validated = await validateRunRequest(
      { pipelineId: workflow.workflowId, inputs: [], supplemental: [], outputs: [] },
      {
        workflow: {
          rootWorkflow: workflow,
          workflows: [workflow],
          phases: [phase1, phase2],
          defaultRunnerKind: 'claude'
        },
        workspaceRoot: ws,
        now: 1_700_000_000_000,
        ...runRequestProbes(undefined)
      }
    );
    expect(validated.ok).toBe(true);
    if (!validated.ok) throw new Error('expected valid workflow plan');

    const launched = await launchComposableWorkflow(
      {
        connectedRuns: store,
        guardedRun,
        isChildSettled: () => true,
        defaultRunnerKind: 'claude',
        logger
      },
      {
        connectedRunId: 'cr-freeze-1',
        envelope: validated.plan,
        workspaceRoot: ws,
        startedAt: 1_700_000_000_000,
        defaultRunnerKind: 'claude',
        queueId: DEFAULT_QUEUE_ID
      }
    );
    expect(launched.outcome).toBe('started');
    if (launched.outcome !== 'started') throw new Error('expected started');

    // Mutate BOTH skills on disk AFTER workflow launch (before node 2 dispatch and before resume).
    await fs.writeFile(inlineSkillPath, 'INLINE SKILL V2 TAMPERED AFTER LAUNCH', 'utf8');
    await fs.writeFile(namedSkillPath, 'NAMED SKILL V2 TAMPERED AFTER LAUNCH', 'utf8');

    // Node 1 was frozen at launch with v1Inline.
    const node1Task = queue.findById(launched.queueItemId);
    const node1Snap = node1Task?.runPlan?.pipeline.frozenSkills?.at(0);
    expect(node1Snap?.referenceForm).toBe('inline-instruction');
    expect(node1Snap?.body).toBe(v1Inline);
    expect(node1Snap?.sha256).toBe(computeSkillBodySha256(v1Inline));

    // Dispatch Node 2 later (after disk mutation) via startPhaseAttempt — MUST reuse launch-frozen v1Named!
    const rootFrame = Object.values(launched.run.invocations ?? {}).at(0);
    if (rootFrame === undefined) throw new Error('expected root frame');
    const node2Result = await startPhaseAttempt(
      { guardedRun, defaultRunnerKind: 'claude', logger },
      {
        run: launched.run,
        frame: rootFrame,
        node: workflow.nodes[1]!,
        phase: phase2,
        queueId: DEFAULT_QUEUE_ID,
        boundInputs: {},
        attemptId: 'att-n2-1',
        attemptIndex: 1,
        startedAt: 1_700_000_000_100
      },
      ws,
      { continuesWorkflow: true }
    );
    expect(node2Result.outcome).toBe('enqueued');
    if (node2Result.outcome !== 'enqueued') throw new Error('expected node 2 enqueued');
    const node2Snap = node2Result.plan.pipeline.frozenSkills?.at(0);
    expect(node2Snap?.referenceForm).toBe('named-skill');
    expect(node2Snap?.body).toBe(v1Named);
    expect(node2Snap?.sha256).toBe(computeSkillBodySha256(v1Named));

    // Mutate again before resume; composed dispatch + resume prompts still bind exact v1 bytes.
    await fs.writeFile(namedSkillPath, 'NAMED SKILL V3 TAMPERED BEFORE RESUME', 'utf8');
    const pb = new PromptBuilder();
    const composed = pb.compose({
      phase: 'phase-named',
      phaseDef: node2Result.plan.pipeline.phases[0],
      iteration: 1,
      iterationCap: 1,
      featureDescription: 'Run node 2',
      featureDir: null,
      ...(node2Result.plan.pipeline.frozenSkills !== undefined
        ? { frozenSkills: node2Result.plan.pipeline.frozenSkills }
        : {})
    });
    expect(composed.text).toContain(v1Named);
    expect(composed.text).not.toContain('TAMPERED');
    const resumed = appendFrozenSkillsToResumePrompt(
      'Resume node 2 after interruption',
      node2Result.plan.pipeline.frozenSkills
    );
    expect(resumed).toContain(v1Named);
    expect(resumed).not.toContain('TAMPERED');
    await lock.release();
  });

  it('G1 + T2 (non-composed enqueue) + G9: GuardedRunService freezes at enqueue before WorkflowRunFactory drains, and FrozenSkillIntegrityError is classified cleanly', async () => {
    const ws = await makeTempWorkspace('schegent-wired-noncomposed-');
    const skillPath = path.join(ws, '.claude', 'skills', 'nc-skill', 'SKILL.md');
    await fs.mkdir(path.dirname(skillPath), { recursive: true });
    const v1 = 'NON-COMPOSED SKILL V1 AT ENQUEUE';
    await fs.writeFile(skillPath, v1, 'utf8');

    const phaseDef: PhaseDef = {
      id: 'nc-phase',
      name: 'NC Phase',
      runner: 'claude',
      skill: 'nc-skill'
    };
    const catalog = buildCatalog(
      [phaseDef],
      [{ id: 'nc-pipe', name: 'NC Pipe', phases: ['nc-phase'] }],
      { claude: [], codex: [], agy: [] },
      'nc-pipe'
    );

    const memento = new FakeMemento();
    const store = new WorkspaceStateStore(memento);
    await store.initialize();
    const queue = new QueueManager(store);
    const logger = new SanitizedLogger();
    const lock = new WorkspaceLockManager(store, 'test-owner-nc');
    await lock.tryAcquire();
    const guarded = new GuardedRunService({
      isWorkspaceTrusted: () => true,
      lock,
      queue,
      controller: { getCatalog: () => catalog },
      logger,
      store,
      workspaceRoot: ws,
      defaultRunnerKind: 'claude'
    });

    const enqueued = await guarded.scheduleOrEnqueue({
      description: 'Non-composed task',
      scheduledAt: Date.now(),
      pipelineId: 'nc-pipe',
      via: 'command-palette'
    });
    expect(enqueued.outcome).toBe('enqueued');
    if (enqueued.outcome !== 'enqueued' || enqueued.queueItemId === undefined) {
      throw new Error('expected enqueued');
    }

    // Mutate skill on disk AFTER enqueue and BEFORE drain (WorkflowRunFactory.create).
    await fs.writeFile(skillPath, 'NON-COMPOSED SKILL V2 TAMPERED BEFORE DRAIN', 'utf8');

    const feature = queue.findById(enqueued.queueItemId);
    expect(feature?.frozenSkills?.at(0)?.body).toBe(v1);
    expect(feature?.frozenSkillsDigest).toBeTruthy();

    const factory = new WorkflowRunFactory({
      getCatalog: () => catalog,
      defaultRunnerKind: 'claude',
      workspaceRoot: ws,
      logger
    });
    const run = await factory.create(feature!, null, 'nc-pipe');
    expect(run.pipeline?.frozenSkills?.at(0)?.body).toBe(v1);
    expect(run.pipeline?.frozenSkills?.at(0)?.sha256).toBe(computeSkillBodySha256(v1));

    // G9: FrozenSkillIntegrityError produces a classified refusal instead of 'unexpected'.
    const report = classifyStartFailure(
      new FrozenSkillIntegrityError('nc-phase', 'nc-skill', 'digest-mismatch'),
      feature!.id,
      (s) => s
    );
    expect(report.kind).toBe('frozen-skill-integrity');
    expect(report.code).toBe('frozen-skill-integrity-failed');
    expect(report.announcement).not.toContain('failed unexpectedly');
    await lock.release();
  });
});
