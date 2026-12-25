// Round 10 M110 — Host Git calls strip `GIT_DIR`, `GIT_INDEX_FILE`, etc. so
// an inherited environment variable pointing at a decoy repository cannot
// redirect diff-base resolution, ledger diffs, checkpoint capture, or recovery
// workspace observation away from the workspace.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { readWorkspaceDiffForLedger } from '../../src/activation/run-safety-wiring';
import { resolveDiffBase } from '../../src/lib/git-diff-base';
import { buildHostGitEnv } from '../../src/lib/host-git-config';
import type { SanitizedLogger } from '../../src/lib/logger';
import { RunCheckpointService } from '../../src/services/run-checkpoint-service';
import { RunMutationLedger } from '../../src/services/run-mutation-ledger';
import { captureWorkspaceObservation } from '../../src/services/workflow-execution/recovery-envelope-builder';
import type { WorkflowRun } from '../../src/state/workflow-run';

describe('Round 10 M110 — host git env stripping isolates workspace from inherited GIT_DIR/GIT_INDEX_FILE', () => {
  let rootDir: string;
  let workspaceDir: string;
  let decoyDir: string;
  let storageDir: string;
  let prevGitDir: string | undefined;
  let prevGitIndex: string | undefined;

  beforeEach(async () => {
    rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'schegent-m110-'));
    workspaceDir = path.join(rootDir, 'workspace');
    decoyDir = path.join(rootDir, 'decoy');
    storageDir = path.join(rootDir, 'storage');
    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.mkdir(decoyDir, { recursive: true });
    await fs.mkdir(storageDir, { recursive: true });

    for (const [dir, name, text] of [
      [workspaceDir, 'workspace-file.txt', 'workspace initial\n'],
      [decoyDir, 'decoy-file.txt', 'decoy initial\n']
    ] as const) {
      execFileSync('git', ['init', '-q'], { cwd: dir });
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
      execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir });
      execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: dir });
      await fs.writeFile(path.join(dir, name), text, 'utf8');
      execFileSync('git', ['add', name], { cwd: dir });
      execFileSync('git', ['commit', '-q', '-m', `init ${name}`], { cwd: dir });
    }

    prevGitDir = process.env.GIT_DIR;
    prevGitIndex = process.env.GIT_INDEX_FILE;
    process.env.GIT_DIR = path.join(decoyDir, '.git');
    process.env.GIT_INDEX_FILE = path.join(decoyDir, '.git', 'index');
  });

  afterEach(async () => {
    if (prevGitDir === undefined) delete process.env.GIT_DIR;
    else process.env.GIT_DIR = prevGitDir;
    if (prevGitIndex === undefined) delete process.env.GIT_INDEX_FILE;
    else process.env.GIT_INDEX_FILE = prevGitIndex;
    await fs.rm(rootDir, { recursive: true, force: true });
  });

  it('resolveDiffBase, ledger diff, RunCheckpointService, and workspace observation describe the workspace repo despite decoy GIT_DIR/GIT_INDEX_FILE', async () => {
    const cleanEnv = buildHostGitEnv();
    const expectedWorkspaceHead = execFileSync('git', ['rev-parse', '--verify', 'HEAD'], {
      cwd: workspaceDir,
      env: cleanEnv,
      encoding: 'utf8'
    }).trim();
    const decoyHead = execFileSync('git', ['rev-parse', '--verify', 'HEAD'], {
      cwd: decoyDir,
      env: cleanEnv,
      encoding: 'utf8'
    }).trim();
    expect(expectedWorkspaceHead).not.toBe(decoyHead);

    await fs.writeFile(path.join(workspaceDir, 'workspace-file.txt'), 'workspace modified\n', 'utf8');
    await fs.writeFile(path.join(decoyDir, 'decoy-file.txt'), 'decoy modified\n', 'utf8');

    const diffBase = await resolveDiffBase(workspaceDir);
    expect(diffBase.ref).toBe(expectedWorkspaceHead);

    const ledgerDiff = await readWorkspaceDiffForLedger(workspaceDir);
    expect(ledgerDiff).toContain('workspace-file.txt');
    expect(ledgerDiff).not.toContain('decoy-file.txt');

    const ledger = new RunMutationLedger({
      readDiff: () => readWorkspaceDiffForLedger(workspaceDir),
      listInFlightRunIds: () => ['run-m110'],
      workspaceRoot: workspaceDir
    });
    const logger = { warn: () => undefined } as unknown as SanitizedLogger;
    const svc = new RunCheckpointService(storageDir, workspaceDir, logger, () => 1, ledger);
    const run = {
      id: 'run-m110',
      featureId: 'feat-m110',
      featureDir: '',
      status: 'running',
      currentPhase: 'implement',
      currentIteration: 1,
      startedAt: 1_700_000_000_000,
      lastTransitionAt: 1_700_000_000_000,
      phasesCompleted: [],
      lastError: null,
      delayedRetryCount: 0,
      pendingRetryAt: null,
      pendingRetryCause: null,
      phaseOverrides: [],
      manualPauseAt: null,
      manualPauseCause: null,
      phaseBreakpoints: [],
      resumeTargetPhaseId: null
    } as WorkflowRun;

    await svc.checkpoint(run, 'implement');

    const runDir = path.join(storageDir, 'checkpoints', 'run-m110');
    const files = await fs.readdir(runDir);
    const jsonName = files.find((name) => name.endsWith('.json') && !name.endsWith('.declined.json'));
    const patchName = files.find((name) => name.endsWith('.patch'));
    expect(jsonName).toBeDefined();
    expect(patchName).toBeDefined();
    const manifest = JSON.parse(await fs.readFile(path.join(runDir, jsonName!), 'utf8')) as {
      baseCommit: string;
    };
    const patch = await fs.readFile(path.join(runDir, patchName!), 'utf8');
    expect(manifest.baseCommit).toBe(expectedWorkspaceHead);
    expect(patch).toContain('workspace-file.txt');
    expect(patch).not.toContain('decoy-file.txt');

    const observation = await captureWorkspaceObservation({ workspaceRoot: workspaceDir });
    expect(observation.isGitRepository).toBe(true);
    expect(observation.head).toBe(expectedWorkspaceHead);
    expect(observation.files['workspace-file.txt']?.dirtyInGit).toBe(true);
    expect(observation.files['decoy-file.txt']).toBeUndefined();
  });
});
