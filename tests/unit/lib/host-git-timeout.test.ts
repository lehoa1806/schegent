// Round 10 M110 (part 2) — All 6 previously unbounded host Git calls pass
// generous timeouts and surface timeouts as typed failures instead of hanging
// or falling through to unrelated error branches.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';

type ExecOutcome =
  | { readonly ok: true; readonly stdout: string; readonly stderr?: string }
  | {
      readonly ok: false;
      readonly error: Error & { killed?: boolean; signal?: string | null; code?: string | number | null };
    };

const execFileMock = vi.fn<
  (file: string, args: readonly string[], options: Record<string, unknown>) => ExecOutcome
>();

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const mockExecFile = Object.assign(
    (
      file: string,
      args: readonly string[],
      options: Record<string, unknown>,
      cb: (err: Error | null, stdout: string, stderr: string) => void
    ) => {
      const outcome = execFileMock(file, args, options);
      if (outcome.ok) cb(null, outcome.stdout, outcome.stderr ?? '');
      else cb(outcome.error, '', '');
    },
    {
      [promisify.custom]: async (
        file: string,
        args: readonly string[],
        options: Record<string, unknown>
      ) => {
        const outcome = execFileMock(file, args, options);
        if (!outcome.ok) throw outcome.error;
        return { stdout: outcome.stdout, stderr: outcome.stderr ?? '' };
      }
    }
  );
  return { ...actual, execFile: mockExecFile };
});

import { readWorkspaceDiffForLedger } from '../../../src/activation/run-safety-wiring';
import { resolveDiffBase } from '../../../src/lib/git-diff-base';
import {
  HOST_GIT_DIFF_TIMEOUT_MS,
  HOST_GIT_READ_TIMEOUT_MS,
  HostGitTimeoutError
} from '../../../src/lib/host-git-config';
import type { SanitizedLogger } from '../../../src/lib/logger';
import {
  CheckpointUnavailableError,
  RunCheckpointService
} from '../../../src/services/run-checkpoint-service';
import { RunMutationLedger } from '../../../src/services/run-mutation-ledger';
import type { WorkflowRun } from '../../../src/state/workflow-run';

function timeoutError(): Error & { killed: boolean; signal: string } {
  return Object.assign(new Error('Command failed: timed out'), {
    killed: true,
    signal: 'SIGTERM'
  });
}

const SAMPLE_RUN = {
  id: 'run-timeout',
  featureId: 'feat-timeout',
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

describe('Round 10 M110 (part 2) — generous timeouts on host git calls', () => {
  let tmpDir: string;

  beforeEach(async () => {
    execFileMock.mockReset();
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'schegent-m110-timeout-'));
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('resolveDiffBase passes HOST_GIT_READ_TIMEOUT_MS and throws HostGitTimeoutError without falling through to hasUnbornHead', async () => {
    execFileMock.mockImplementation(() => ({ ok: false, error: timeoutError() }));

    await expect(resolveDiffBase(tmpDir)).rejects.toThrow(HostGitTimeoutError);
    expect(execFileMock).toHaveBeenCalledTimes(1);
    expect(execFileMock.mock.calls[0]?.[2]?.timeout).toBe(HOST_GIT_READ_TIMEOUT_MS);
  });

  it('RunCheckpointService passes HOST_GIT_DIFF_TIMEOUT_MS and maps timeout to CheckpointUnavailableError(capture-timed-out)', async () => {
    execFileMock.mockImplementation((_file, args) => {
      if (args.includes('rev-parse')) {
        return { ok: true, stdout: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n' };
      }
      return { ok: false, error: timeoutError() };
    });

    const ledger = new RunMutationLedger({
      readDiff: async () => '',
      listInFlightRunIds: () => ['run-timeout'],
      workspaceRoot: tmpDir
    });
    const logger = { warn: () => undefined } as unknown as SanitizedLogger;
    const svc = new RunCheckpointService(tmpDir, tmpDir, logger, () => 1, ledger);

    let caught: unknown;
    try {
      await svc.checkpoint(SAMPLE_RUN, 'implement');
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(CheckpointUnavailableError);
    expect((caught as CheckpointUnavailableError).reason).toBe('capture-timed-out');
    const diffCall = execFileMock.mock.calls.find((call) => call[1].includes('diff'));
    expect(diffCall?.[2]?.timeout).toBe(HOST_GIT_DIFF_TIMEOUT_MS);
  });

  it('RunCheckpointService preserves diff-size-limit when maxBuffer error also sets killed=true', async () => {
    execFileMock.mockImplementation((_file, args) => {
      if (args.includes('rev-parse')) {
        return { ok: true, stdout: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n' };
      }
      if (args.includes('diff')) {
        return {
          ok: false,
          error: Object.assign(new Error('maxBuffer exceeded'), {
            code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
            killed: true,
            signal: 'SIGTERM'
          })
        };
      }
      return { ok: true, stdout: '' };
    });

    const ledger = new RunMutationLedger({
      readDiff: async () => '',
      listInFlightRunIds: () => ['run-timeout'],
      workspaceRoot: tmpDir
    });
    const logger = { warn: () => undefined } as unknown as SanitizedLogger;
    const svc = new RunCheckpointService(tmpDir, tmpDir, logger, () => 1, ledger);

    let caught: unknown;
    try {
      await svc.checkpoint(SAMPLE_RUN, 'implement');
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(CheckpointUnavailableError);
    expect((caught as CheckpointUnavailableError).reason).toBe('diff-size-limit');
  });

  it('readWorkspaceDiffForLedger passes HOST_GIT_DIFF_TIMEOUT_MS and throws HostGitTimeoutError on timeout', async () => {
    execFileMock.mockImplementation((_file, args) => {
      if (args.includes('rev-parse')) {
        return { ok: true, stdout: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n' };
      }
      return { ok: false, error: timeoutError() };
    });

    await expect(readWorkspaceDiffForLedger(tmpDir)).rejects.toThrow(HostGitTimeoutError);
    const diffCall = execFileMock.mock.calls.find((call) => call[1].includes('diff'));
    expect(diffCall?.[2]?.timeout).toBe(HOST_GIT_DIFF_TIMEOUT_MS);
  });
});
