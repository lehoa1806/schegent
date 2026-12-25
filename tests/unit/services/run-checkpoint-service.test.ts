// Feature 093 (T053, T054, US1) — FR-022a / SC-015.
//
// A checkpoint is a `git diff --binary HEAD` of the one shared worktree, and
// Runs share one worktree today. So the moment a second Run holds
// uncommitted work, a snapshot taken for Run A necessarily contains Run B's
// in-progress edits, and applying it later reverts B's work. There is no
// in-product restore path — an operator restores by applying the patch file by
// hand — so "never offered for restore" is a guarantee about what gets written,
// which is what these tests assert.
//
// Driven against a real temporary git repository rather than a stubbed
// `execFile`, because the property under test is what lands on disk.
//
// **Superseded in part by FR-R3-004.** Concurrency no longer forces the decline:
// a Run whose writes were observed gets a scoped patch, and the attribution
// tests live in `run-checkpoint-attribution.test.ts`. What survives here is the
// half that was never about concurrency — a decline writes no `.patch` and does
// not block its phase, and a genuine capture failure still does. The service
// below is built with a ledger that observed nothing, which is exactly the
// residual unattributable case, so these Runs still decline; only the recorded
// *reason* moved from `concurrent-runs-share-one-worktree` to
// `attribution-evidence-incomplete`.
//
// FR-R3-124 (2026-08-27) — the header used to say "this project forbids
// `git worktree`". That flat ban is gone: `AGENTS.md` now permits it narrowly, for
// Schegent-provisioned per-Run execution roots only, and
// `docs/architecture/run-isolation-decision.md` chose the per-Run worktree as the
// shape of execution isolation. **The mechanism does not exist** — §9 of that
// record gates building it — so every property below is unchanged and remains the
// operative behaviour of a shared tree.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { SanitizedLogger } from '../../../src/lib/logger';
import type { WorkflowRun } from '../../../src/state/workflow-run';
import { EMPTY_TREE_SHA1 } from '../../../src/lib/git-diff-base';
import * as writeAllMod from '../../../src/lib/write-all';
import {
  CheckpointUnavailableError,
  RunCheckpointService
} from '../../../src/services/run-checkpoint-service';
import { RunMutationLedger } from '../../../src/services/run-mutation-ledger';

const run = promisify(execFile);

let storageRoot: string;
let workspaceRoot: string;
let warnings: string[];
let logger: SanitizedLogger;

const RUN: WorkflowRun = {
  id: 'run-a',
  featureId: 'feat-a',
  featureDir: 'specs/001-x',
  status: 'running',
  currentPhase: 'speckit-implement',
  currentIteration: 0,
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
};

beforeEach(async () => {
  storageRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'schegent-checkpoint-store-'));
  workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'schegent-checkpoint-work-'));
  await run('git', ['init', '-q'], { cwd: workspaceRoot });
  await run('git', ['config', 'user.email', 'test@example.com'], { cwd: workspaceRoot });
  await run('git', ['config', 'user.name', 'Test'], { cwd: workspaceRoot });
  await run('git', ['commit', '-q', '--allow-empty', '-m', 'init'], { cwd: workspaceRoot });
  warnings = [];
  logger = { warn: (message: string) => warnings.push(message) } as unknown as SanitizedLogger;
});

afterEach(async () => {
  await fs.rm(storageRoot, { recursive: true, force: true });
  await fs.rm(workspaceRoot, { recursive: true, force: true });
});

/** A ledger that has observed nothing: the residual unattributable case. */
function blindLedger(root = workspaceRoot): RunMutationLedger {
  return new RunMutationLedger({
    readDiff: async () =>
      (
        await run('git', ['diff', '--binary', '--no-ext-diff', 'HEAD'], { cwd: root })
      ).stdout,
    listInFlightRunIds: () => [],
    workspaceRoot: root
  });
}

function service(countInFlightRuns: () => number): RunCheckpointService {
  return new RunCheckpointService(
    storageRoot,
    workspaceRoot,
    logger,
    countInFlightRuns,
    blindLedger()
  );
}

async function artifacts(): Promise<readonly string[]> {
  const runRoot = path.join(storageRoot, 'checkpoints', 'run-a');
  try {
    return (await fs.readdir(runRoot)).sort();
  } catch {
    return [];
  }
}

describe('RunCheckpointService — sole in-flight Run (T053, FR-022a)', () => {
  it('records a restorable snapshot when this Run is the only one in flight', async () => {
    await fs.writeFile(path.join(workspaceRoot, 'a.txt'), 'edit by run-a\n');
    await run('git', ['add', '-A'], { cwd: workspaceRoot });

    await service(() => 1).checkpoint(RUN, 'speckit-implement');

    const files = await artifacts();
    expect(files.filter((name) => name.endsWith('.patch'))).toHaveLength(1);
    expect(files.filter((name) => name.endsWith('.declined.json'))).toHaveLength(0);
    const patch = await fs.readFile(
      path.join(storageRoot, 'checkpoints', 'run-a', files.find((n) => n.endsWith('.patch'))!),
      'utf8'
    );
    expect(patch).toContain('edit by run-a');
    expect(warnings).toEqual([]);
  });

  // Review gap closure (2026-11-12) -- a repository `diff.<driver>.textconv` ran inside the
  // checkpoint's `git diff --binary`: a program the repository names executed on the host, and
  // the patch carried its output instead of the file, so it no longer applied.
  (process.platform === 'win32' ? it.skip : it)('runs no repository textconv and records the real content', async () => {
    const marker = path.join(storageRoot, 'textconv-ran');
    const textconv = path.join(storageRoot, 'textconv.sh');
    await fs.writeFile(textconv, `#!/bin/sh\ntouch "${marker}"\necho converted\n`, { mode: 0o755 });
    await run('git', ['config', 'diff.conv.textconv', textconv], { cwd: workspaceRoot });
    await fs.writeFile(path.join(workspaceRoot, '.gitattributes'), '*.txt diff=conv\n');
    await fs.writeFile(path.join(workspaceRoot, 'a.txt'), 'edit by run-a\n');
    await run('git', ['add', '-A'], { cwd: workspaceRoot });

    await service(() => 1).checkpoint(RUN, 'speckit-implement');

    const patchName = (await artifacts()).find((name) => name.endsWith('.patch'));
    expect(patchName).toBeDefined();
    const patch = await fs.readFile(path.join(storageRoot, 'checkpoints', 'run-a', String(patchName)), 'utf8');
    expect(patch).toContain('edit by run-a');
    expect(patch).not.toContain('converted');
    expect(await fs.access(marker).then(() => true, () => false)).toBe(false);
  });
});

describe('RunCheckpointService — says what its artifact write narrowed (feature 217, FR-003)', () => {
  /** POSIX-only: `mode` is not an enforceable concept on Windows. */
  const posixOnly = process.platform === 'win32' ? it.skip : it;
  /** What umask 022 and umask 027 leave a directory at. */
  const WIDENED_DIR = 0o755;
  const GROUP_READABLE_DIR = 0o750;

  posixOnly('narrows the widened directories it writes through and says so, nearest the root first', async () => {
    // `ensureRunRoot` creates owner-only and narrows nothing that already exists,
    // so it is the artifact's open that reaches these two.
    const checkpoints = path.join(storageRoot, 'checkpoints');
    const runRoot = path.join(checkpoints, 'run-a');
    await fs.mkdir(runRoot, { recursive: true });
    await fs.chmod(checkpoints, WIDENED_DIR);
    await fs.chmod(runRoot, GROUP_READABLE_DIR);
    await fs.writeFile(path.join(workspaceRoot, 'a.txt'), 'edit by run-a\n');
    await run('git', ['add', '-A'], { cwd: workspaceRoot });

    await service(() => 1).checkpoint(RUN, 'speckit-implement');

    const modeOf = async (p: string): Promise<number> => (await fs.lstat(p)).mode & 0o777;
    expect(await modeOf(checkpoints)).toBe(0o700);
    expect(await modeOf(runRoot)).toBe(0o700);
    expect(warnings.filter((message) => message.startsWith('checkpoint:'))).toEqual([
      'checkpoint: an evidence directory granted access beyond its owner (mode 755); narrowed to owner-only',
      'checkpoint: an evidence directory granted access beyond its owner (mode 750); narrowed to owner-only'
    ]);
  });
});

describe('RunCheckpointService — concurrency (T053, T054, FR-022a, SC-015)', () => {
  it('declines to record a snapshot while a second Run is in flight', async () => {
    await fs.writeFile(path.join(workspaceRoot, 'a.txt'), 'edit by run-a\n');
    await fs.writeFile(path.join(workspaceRoot, 'b.txt'), 'edit by run-b\n');
    await run('git', ['add', '-A'], { cwd: workspaceRoot });

    await service(() => 2).checkpoint(RUN, 'speckit-implement');

    // The guarantee is about what exists on disk: with no patch file there is
    // nothing for an operator to apply, so a snapshot taken under concurrency
    // is never offered for restore.
    const files = await artifacts();
    expect(files.filter((name) => name.endsWith('.patch'))).toHaveLength(0);
    for (const name of files) {
      const body = await fs.readFile(path.join(storageRoot, 'checkpoints', 'run-a', name), 'utf8');
      expect(body).not.toContain('edit by run-b');
    }
  });

  it('records why the snapshot was declined', async () => {
    await service(() => 3).checkpoint(RUN, 'speckit-implement');

    const files = await artifacts();
    const marker = files.find((name) => name.endsWith('.declined.json'));
    expect(marker).toBeDefined();
    const recorded = JSON.parse(
      await fs.readFile(path.join(storageRoot, 'checkpoints', 'run-a', marker!), 'utf8')
    );
    expect(recorded).toMatchObject({
      runId: 'run-a',
      phaseId: 'speckit-implement',
      reason: 'attribution-evidence-incomplete',
      inFlightRuns: 3,
      restorable: false
    });
    expect(warnings.join('\n')).toContain('attribution-evidence-incomplete');
  });

  it('does not block the Git-capable phase it declined to snapshot', async () => {
    // A declined snapshot is not a failed one. `checkpoint()` throws
    // `checkpoint-unavailable` when it cannot capture, and the driver blocks the
    // phase on that; declining under concurrency must return normally, or the
    // refusal would serialize Git-capable phases across queues — the
    // serialization SC-013 forbids, reintroduced to protect a safety net that
    // this very code path has just established cannot be taken.
    await expect(service(() => 2).checkpoint(RUN, 'speckit-implement')).resolves.toBeUndefined();
  });

  it('still surfaces a genuine capture failure while sole in flight', async () => {
    // Not a git repository, so `git diff` fails. The pre-feature contract holds:
    // a snapshot that cannot be taken blocks the phase.
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'schegent-checkpoint-nogit-'));
    const broken = new RunCheckpointService(
      storageRoot,
      outside,
      logger,
      () => 1,
      blindLedger(outside)
    );
    await expect(broken.checkpoint(RUN, 'speckit-implement')).rejects.toThrow(
      'checkpoint-unavailable'
    );
    await fs.rm(outside, { recursive: true, force: true });
  });
});

describe('RunCheckpointService — a workspace whose branch has no commits', () => {
  // A `git init`-ed workspace that has not been committed yet has an unborn
  // HEAD, and every `HEAD`-relative command against it fails. `capture()` used
  // to route that into the same `catch` as an unreadable tree, so the *first*
  // Git-capable phase in a fresh workspace died on `checkpoint-unavailable`
  // before it ran. The tree is perfectly readable; there is simply no commit to
  // diff against, and git's own answer for that is the empty tree.
  let unbornRoot: string;

  beforeEach(async () => {
    unbornRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'schegent-checkpoint-unborn-'));
    await run('git', ['init', '-q'], { cwd: unbornRoot });
    await run('git', ['config', 'user.email', 'test@example.com'], { cwd: unbornRoot });
    await run('git', ['config', 'user.name', 'Test'], { cwd: unbornRoot });
  });

  afterEach(async () => {
    await fs.rm(unbornRoot, { recursive: true, force: true });
  });

  function unborn(): RunCheckpointService {
    return new RunCheckpointService(
      storageRoot,
      unbornRoot,
      logger,
      () => 1,
      blindLedger(unbornRoot)
    );
  }

  it('does not block the Git-capable phase', async () => {
    // The reported failure, at its narrowest: nothing is staged, everything in
    // the workspace is untracked, and the phase has to be allowed to run.
    await expect(unborn().checkpoint(RUN, 'speckit-implement')).resolves.toBeUndefined();
    expect(warnings).toEqual([]);
  });

  it('records a restorable snapshot of the content that is staged', async () => {
    await fs.writeFile(path.join(unbornRoot, 'a.txt'), 'edit by run-a\n');
    await run('git', ['add', '-A'], { cwd: unbornRoot });

    await unborn().checkpoint(RUN, 'speckit-implement');

    const files = await artifacts();
    expect(files.filter((name) => name.endsWith('.declined.json'))).toHaveLength(0);
    const patch = await fs.readFile(
      path.join(storageRoot, 'checkpoints', 'run-a', files.find((n) => n.endsWith('.patch'))!),
      'utf8'
    );
    expect(patch).toContain('edit by run-a');
  });

  it('names the empty tree as the base the patch applies to', async () => {
    // `baseCommit` is what the runbook tells an operator to apply the patch
    // against, so it must name the object actually diffed rather than be blank
    // or carry a commit id that does not exist.
    await unborn().checkpoint(RUN, 'speckit-implement');

    const name = (await artifacts()).find((f) => f.endsWith('.json') && !f.endsWith('.declined.json'));
    const recorded = JSON.parse(
      await fs.readFile(path.join(storageRoot, 'checkpoints', 'run-a', name!), 'utf8')
    );
    expect(recorded.baseCommit).toBe(EMPTY_TREE_SHA1);
  });
});

// FR-R4-F01 (spec 239, US6, T067, FR-030, contract K3, decision D4) — names never collide, and the
// retention budget is shared.
//
// Artifacts are named `<ms>-<phase>`. Two captures of one Phase in the same millisecond wrote the
// same names with `flags: 'w'`, so the second silently overwrote the first. The patch now opens
// with exclusive create, and a collision takes `-1`, `-2` and so on. Decline markers and snapshots
// share one budget of the newest 20 prefixes (D4), which this pins rather than leaves implicit.
describe('RunCheckpointService — naming and retention (K3, FR-030, D4)', () => {
  const FIXED_MS = 1_800_000_000_000;

  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function capture(content: string): Promise<void> {
    await fs.writeFile(path.join(workspaceRoot, 'a.txt'), content);
    await run('git', ['add', '-A'], { cwd: workspaceRoot });
    await service(() => 1).checkpoint(RUN, 'speckit-implement');
  }

  const manifestOf = async (name: string): Promise<Record<string, unknown>> =>
    JSON.parse(await fs.readFile(path.join(storageRoot, 'checkpoints', 'run-a', name), 'utf8'));

  it('writes two prefixes, with matching manifests, for two captures in one millisecond', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(FIXED_MS);

    await capture('first capture\n');
    await capture('second capture\n');

    const files = await artifacts();
    expect(files).toEqual([
      `${FIXED_MS}-speckit-implement-1.json`,
      `${FIXED_MS}-speckit-implement-1.patch`,
      `${FIXED_MS}-speckit-implement.json`,
      `${FIXED_MS}-speckit-implement.patch`
    ]);
    // Neither capture overwrote the other: each patch holds its own bytes.
    const first = await fs.readFile(
      path.join(storageRoot, 'checkpoints', 'run-a', `${FIXED_MS}-speckit-implement.patch`),
      'utf8'
    );
    const second = await fs.readFile(
      path.join(storageRoot, 'checkpoints', 'run-a', `${FIXED_MS}-speckit-implement-1.patch`),
      'utf8'
    );
    expect(first).toContain('first capture');
    expect(second).toContain('second capture');
    // The manifest of each capture sits under the SAME prefix as its patch.
    expect(await manifestOf(`${FIXED_MS}-speckit-implement.json`)).toMatchObject({ runId: 'run-a' });
    expect(await manifestOf(`${FIXED_MS}-speckit-implement-1.json`)).toMatchObject({ runId: 'run-a' });
  });

  it('takes the lowest free suffix for a third capture', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(FIXED_MS);

    await capture('one\n');
    await capture('two\n');
    await capture('three\n');

    expect((await artifacts()).filter((name) => name.endsWith('.patch'))).toEqual([
      `${FIXED_MS}-speckit-implement-1.patch`,
      `${FIXED_MS}-speckit-implement-2.patch`,
      `${FIXED_MS}-speckit-implement.patch`
    ]);
  });

  it('keeps the newest 20 prefixes with decline markers and snapshots counted together', async () => {
    const dir = path.join(storageRoot, 'checkpoints', 'run-a');
    await fs.mkdir(dir, { recursive: true });
    const base = 1_700_000_000_000;
    // 12 snapshots (oldest), then 10 decline markers (newer): 22 prefixes already.
    for (let index = 0; index < 12; index += 1) {
      await fs.writeFile(path.join(dir, `${base + index}-speckit-implement.patch`), '');
      await fs.writeFile(path.join(dir, `${base + index}-speckit-implement.json`), '{}');
    }
    for (let index = 12; index < 22; index += 1) {
      await fs.writeFile(path.join(dir, `${base + index}-speckit-implement.declined.json`), '{}');
    }

    await capture('newest\n');

    const prefixes = new Set(
      (await artifacts()).map((name) => name.replace(/\.(patch|json)$/, ''))
    );
    expect(prefixes.size).toBe(20);
    // The newest 20 survive: the three oldest SNAPSHOTS were pushed out by the markers' budget.
    expect([...prefixes].filter((prefix) => prefix.endsWith('.declined'))).toHaveLength(10);
    expect(prefixes.has(`${base}-speckit-implement`)).toBe(false);
    expect(prefixes.has(`${base + 2}-speckit-implement`)).toBe(false);
    expect(prefixes.has(`${base + 3}-speckit-implement`)).toBe(true);
  });

  it('completes a finished checkpoint when post-write prune throws an I/O error (16-11)', async () => {
    const svc = service(() => 1);
    const pruneSpy = vi
      .spyOn(svc as unknown as { prune: (dir: string) => Promise<void> }, 'prune')
      .mockRejectedValueOnce(new Error('EACCES /private/run-a'));
    await fs.writeFile(path.join(workspaceRoot, 'a.txt'), 'finished work\n');
    await run('git', ['add', '-A'], { cwd: workspaceRoot });
    try {
      await expect(svc.checkpoint(RUN, 'speckit-implement')).resolves.toBeUndefined();
    } finally {
      pruneSpy.mockRestore();
    }
    const files = await artifacts();
    expect(files.filter((name) => name.endsWith('.patch'))).toHaveLength(1);
    expect(files.filter((name) => name.endsWith('.json'))).toHaveLength(1);
    expect(warnings).toContain('checkpoint prune failed after checkpoint completed');
    expect(warnings.some((message) => message.includes('/private/'))).toBe(false);
  });

  it('preserves non-UTF-8 Latin-1 file bytes and UTF-8 non-ASCII filenames under core.quotePath=false (H21)', async () => {
    await run('git', ['config', 'core.quotePath', 'false'], { cwd: workspaceRoot });
    const latin1Path = path.join(workspaceRoot, 'latin1.txt');
    const utf8Name = 'tiếng-việt.txt';
    const utf8Path = path.join(workspaceRoot, utf8Name);

    const baseLatin1 = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]); // "café\n" in ISO-8859-1
    const modifiedLatin1 = Buffer.from([0x72, 0xe9, 0x73, 0x75, 0x6d, 0xe9, 0x0a]); // "résumé\n" in ISO-8859-1
    await fs.writeFile(latin1Path, baseLatin1);
    await fs.writeFile(utf8Path, 'ban đầu\n', 'utf8');
    await run('git', ['add', '-A'], { cwd: workspaceRoot });
    await run('git', ['commit', '-q', '-m', 'seed'], { cwd: workspaceRoot });

    await fs.writeFile(latin1Path, modifiedLatin1);
    await fs.writeFile(utf8Path, 'đã sửa\n', 'utf8');

    const svc = service(() => 1);
    await svc.checkpoint(RUN, 'speckit-implement');

    const files = await artifacts();
    const patchFile = files.find((name) => name.endsWith('.patch'))!;
    const manifestFile = files.find((name) => name.endsWith('.json'))!;
    const patchFullPath = path.join(storageRoot, 'checkpoints', 'run-a', patchFile);
    const manifest = JSON.parse(
      await fs.readFile(path.join(storageRoot, 'checkpoints', 'run-a', manifestFile), 'utf8')
    ) as { runId: string; status: string };
    expect(manifest.runId).toBe('run-a');
    expect(manifest.status).toContain(utf8Name);

    // Reset worktree to HEAD and restore from the saved patch with real `git apply`.
    await run('git', ['checkout', '--', '.'], { cwd: workspaceRoot });
    expect(await fs.readFile(latin1Path)).toEqual(baseLatin1);

    await run('git', ['apply', patchFullPath], { cwd: workspaceRoot });
    expect(await fs.readFile(latin1Path)).toEqual(modifiedLatin1);
    expect(await fs.readFile(utf8Path, 'utf8')).toBe('đã sửa\n');
  });

  it('throws CheckpointUnavailableError when the checkpoint patch or manifest open is refused (M107)', async () => {
    const FIXED = 1_750_000_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(FIXED);
    try {
      await fs.writeFile(path.join(workspaceRoot, 'a.txt'), 'content\n');
      await run('git', ['add', '-A'], { cwd: workspaceRoot });
      await run('git', ['commit', '-q', '-m', 'seed'], { cwd: workspaceRoot });
      await fs.writeFile(path.join(workspaceRoot, 'a.txt'), 'changed\n');

      // Case 1: Manifest path is a pre-existing symlink -> openWithinRoot refuses `.json`.
      const runDir = path.join(storageRoot, 'checkpoints', 'run-a');
      await fs.mkdir(runDir, { recursive: true, mode: 0o700 });
      const target = path.join(storageRoot, 'outside.txt');
      await fs.writeFile(target, 'outside');
      await fs.symlink(target, path.join(runDir, `${FIXED}-speckit-implement.json`));

      const svc = service(() => 1);
      await expect(svc.checkpoint(RUN, 'speckit-implement')).rejects.toThrow(
        CheckpointUnavailableError
      );

      // Case 2: Read-only run directory refuses `.patch` open (skip on win32/root).
      if (process.platform !== 'win32' && process.getuid?.() !== 0) {
        const roRun: WorkflowRun = { ...RUN, id: 'run-ro' };
        const roDir = path.join(storageRoot, 'checkpoints', 'run-ro');
        await fs.mkdir(roDir, { recursive: true, mode: 0o700 });
        await fs.chmod(roDir, 0o500);
        try {
          await expect(svc.checkpoint(roRun, 'speckit-implement')).rejects.toThrow(
            CheckpointUnavailableError
          );
        } finally {
          await fs.chmod(roDir, 0o700);
        }
      }
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('blocks the phase with CheckpointUnavailableError when a checkpoint write rejects midway (M035)', async () => {
    await fs.writeFile(path.join(workspaceRoot, 'midway.txt'), 'hello\n');
    await run('git', ['add', '-A'], { cwd: workspaceRoot });
    await run('git', ['commit', '-q', '-m', 'seed'], { cwd: workspaceRoot });
    await fs.writeFile(path.join(workspaceRoot, 'midway.txt'), 'updated\n');

    const svc = service(() => 1);
    const spy = vi
      .spyOn(writeAllMod, 'writeAllToHandle')
      .mockRejectedValueOnce(Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }));
    try {
      await expect(svc.checkpoint(RUN, 'speckit-implement')).rejects.toThrow(
        CheckpointUnavailableError
      );
    } finally {
      spy.mockRestore();
    }
  });
});

