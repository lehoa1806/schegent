// FR-R6-F10 T023 — freezing a lane's work into a candidate commit (research R3).
//
// WHAT THIS PINS:
//   - the candidate's parent is the lane's HEAD, and its tree holds the new, modified and deleted
//     files; the lane is clean afterwards, its HEAD and candidate ref name the commit, and each
//     freeze takes the next sequence number;
//   - no commit hook runs: a `pre-commit` or `commit-msg` hook that exits 1 neither runs nor
//     blocks the freeze;
//   - a clean lane refuses `candidate-empty`, and a missing `user.email` or `user.name` refuses
//     `git-identity-missing`, each with the lane's HEAD unchanged and no candidate recorded;
//   - an unknown lane refuses `lane-not-found`, and a paused lane `lane-state-invalid`;
//   - "no changes" is measured from the last recorded candidate, or the source commit, so a freeze
//     that failed after moving HEAD can be repeated (review R3).

import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { CandidateView } from '../../../src/contracts/execution-lanes';
import { sanitizeFreezeFailureReason } from '../../../src/services/execution-lanes/lane-service';
import {
  createLaneHarness,
  disposeLaneHarnesses,
  HARNESS_NOW_MS,
  HARNESS_WS,
  type GitWrapper,
  type LaneHarness
} from './lane-harness';

afterEach(() => {
  disposeLaneHarnesses();
});

const NOW_ISO = new Date(HARNESS_NOW_MS).toISOString();
const FAILING_HOOKS = ['pre-commit', 'commit-msg', 'prepare-commit-msg'];

function gitIn(h: LaneHarness, cwd: string, args: readonly string[]): string {
  return h.fixture.git(args, cwd).trim();
}

async function frozen(h: LaneHarness, laneId: string): Promise<CandidateView> {
  const result = await h.service.freezeCandidate({ laneId });
  if (!result.ok) throw new Error(`freeze refused: ${result.refusal.reason}`);
  return result.value;
}

async function editedLane(h: LaneHarness): Promise<{ laneId: string; root: string; source: string }> {
  const lane = await h.provision();
  const root = await h.laneRoot(lane.laneId);
  fs.writeFileSync(path.join(root, 'src', 'a.txt'), 'alpha, edited\n');
  fs.rmSync(path.join(root, 'src', 'b.txt'));
  fs.writeFileSync(path.join(root, 'src', 'c.txt'), 'charlie\n');
  return { laneId: lane.laneId, root, source: lane.sourceCommit };
}

describe('FR-R6-F10 candidate freezer: the freeze', () => {
  it('commits the lane work on top of its HEAD and leaves the lane clean', async () => {
    const h = createLaneHarness({ label: 'freeze' });
    const { laneId, root, source } = await editedLane(h);

    const candidate = await frozen(h, laneId);

    expect(candidate.seq).toBe(1);
    expect(candidate.parent).toBe(source);
    expect(candidate.createdAt).toBe(NOW_ISO);
    expect(gitIn(h, root, ['rev-parse', 'HEAD'])).toBe(candidate.commit);
    expect(gitIn(h, root, ['rev-parse', `${candidate.commit}^`])).toBe(source);
    expect(gitIn(h, root, ['rev-parse', `${candidate.commit}^{tree}`])).toBe(candidate.tree);
    expect(gitIn(h, root, ['rev-parse', `refs/schegent/lanes/${laneId}/candidate`])).toBe(candidate.commit);
    expect(gitIn(h, root, ['status', '--porcelain'])).toBe('');
    expect(gitIn(h, root, ['ls-tree', '-r', '--name-only', candidate.commit]).split('\n')).toEqual([
      'README.md',
      'src/a.txt',
      'src/c.txt'
    ]);
    expect(gitIn(h, root, ['show', `${candidate.commit}:src/a.txt`])).toBe('alpha, edited');
    expect(gitIn(h, root, ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe('HEAD');
  });

  it('takes the next sequence number on each freeze and reports it on the lane', async () => {
    const h = createLaneHarness({ label: 'freeze' });
    const { laneId, root } = await editedLane(h);
    const first = await frozen(h, laneId);
    fs.writeFileSync(path.join(root, 'src', 'd.txt'), 'delta\n');
    const second = await frozen(h, laneId);

    expect(second.seq).toBe(2);
    expect(second.parent).toBe(first.commit);
    const lane = h.service.getLane({ laneId });
    expect(lane.ok && lane.value.currentCandidate).toEqual(second);
  });

  it('runs no commit hook', async () => {
    const h = createLaneHarness({ label: 'freeze-hooks' });
    const hooksDir = path.join(h.fixture.root, '.git', 'hooks');
    fs.mkdirSync(hooksDir, { recursive: true });
    const marker = path.join(h.fixture.sibling('hook-marker'), 'ran');
    for (const hook of FAILING_HOOKS) {
      const script = path.join(hooksDir, hook);
      fs.writeFileSync(script, `#!/bin/sh\ntouch '${marker}'\nexit 1\n`);
      fs.chmodSync(script, 0o755);
    }
    const { laneId } = await editedLane(h);

    const result = await h.service.freezeCandidate({ laneId });

    expect(result.ok).toBe(true);
    expect(fs.existsSync(marker)).toBe(false);
  });
});

describe('FR-R6-F10 candidate freezer: an interrupted freeze (review R3)', () => {
  it('freezes again after a failure left HEAD moved and no candidate recorded', async () => {
    const armed = { value: true };
    const failCandidateRefOnce: GitWrapper = (real) => ({
      run: (args, opts) => {
        const isCandidateRef = args.at(0) === 'update-ref' && (args.at(1) ?? '').endsWith('/candidate');
        if (!armed.value || !isCandidateRef) return real.run(args, opts);
        armed.value = false;
        return Promise.resolve({ ok: false, code: 'exit', exitCode: 1 });
      }
    });
    const h = createLaneHarness({ label: 'freeze-interrupted', wrapGit: failCandidateRefOnce });
    const { laneId, root, source } = await editedLane(h);
    await expect(h.service.freezeCandidate({ laneId })).rejects.toThrow();
    const movedHead = gitIn(h, root, ['rev-parse', 'HEAD']);
    expect(movedHead).not.toBe(source);
    expect(h.lanes.currentCandidate(laneId)).toBeNull();

    const candidate = await frozen(h, laneId);

    expect(candidate.seq).toBe(1);
    expect(candidate.tree).toBe(gitIn(h, root, ['rev-parse', `${movedHead}^{tree}`]));
    expect(gitIn(h, root, ['rev-parse', 'HEAD'])).toBe(candidate.commit);
    expect(gitIn(h, root, ['rev-parse', `refs/schegent/lanes/${laneId}/candidate`])).toBe(candidate.commit);
    expect(await h.service.freezeCandidate({ laneId })).toEqual({ ok: false, refusal: { reason: 'candidate-empty' } });
  });
});

describe('FR-R6-F10 candidate freezer: refusals', () => {
  it('refuses candidate-empty for a clean lane', async () => {
    const h = createLaneHarness({ label: 'freeze-empty' });
    const lane = await h.provision();
    const root = await h.laneRoot(lane.laneId);

    expect(await h.service.freezeCandidate({ laneId: lane.laneId })).toEqual({
      ok: false,
      refusal: { reason: 'candidate-empty' }
    });
    expect(gitIn(h, root, ['rev-parse', 'HEAD'])).toBe(lane.sourceCommit);
    expect(h.lanes.currentCandidate(lane.laneId)).toBeNull();
  });

  it.each(['user.email', 'user.name'])('refuses git-identity-missing without %s', async (key) => {
    const h = createLaneHarness({ label: 'freeze-identity' });
    const { laneId, root, source } = await editedLane(h);
    h.fixture.git(['config', '--unset', key]);

    expect(await h.service.freezeCandidate({ laneId })).toEqual({
      ok: false,
      refusal: { reason: 'git-identity-missing' }
    });
    expect(gitIn(h, root, ['rev-parse', 'HEAD'])).toBe(source);
    expect(h.lanes.currentCandidate(laneId)).toBeNull();
  });

  it('refuses lane-busy for a second freeze of the same lane in flight', async () => {
    const h = createLaneHarness({ label: 'freeze-busy' });
    const { laneId } = await editedLane(h);

    const [first, second] = await Promise.all([
      h.service.freezeCandidate({ laneId }),
      h.service.freezeCandidate({ laneId })
    ]);

    expect(first.ok).toBe(true);
    expect(second).toEqual({ ok: false, refusal: { reason: 'lane-busy' } });
    expect(h.lanes.currentCandidate(laneId)?.seq).toBe(1);
  });

  it('refuses lane-not-found for an unknown lane', async () => {
    const h = createLaneHarness({ label: 'freeze-missing' });
    expect(await h.service.freezeCandidate({ laneId: 'f'.repeat(32) })).toEqual({
      ok: false,
      refusal: { reason: 'lane-not-found' }
    });
  });

  it('refuses lane-state-invalid for a paused lane', async () => {
    const h = createLaneHarness({ label: 'freeze-paused' });
    const { laneId } = await editedLane(h);
    const paused = h.lanes.transitionLane(HARNESS_WS, laneId, ['active'], 'paused', {
      reason: null,
      now: NOW_ISO,
      generation: h.service.generation
    });
    expect(paused.ok).toBe(true);

    expect(await h.service.freezeCandidate({ laneId })).toEqual({
      ok: false,
      refusal: { reason: 'lane-state-invalid' }
    });
  });
});

describe('FR-R8-01 (01-06) candidate freezer: clearing freeze-failed state_reason on retry', () => {
  it('atomically clears freeze-failed state_reason when retry freeze succeeds', async () => {
    const h = createLaneHarness({ label: 'freeze-clear-on-success' });
    const { laneId } = await editedLane(h);
    expect(h.service.recordFreezeFailure({ laneId, reason: 'git-identity-missing' }).ok).toBe(true);
    expect(h.lanes.getLane(HARNESS_WS, laneId)?.stateReason).toBe('freeze-failed:git-identity-missing');

    const candidate = await frozen(h, laneId);

    expect(candidate.seq).toBe(1);
    const updated = h.lanes.getLane(HARNESS_WS, laneId);
    expect(updated?.state).toBe('active');
    expect(updated?.stateReason).toBeNull();
  });

  it('atomically clears freeze-failed state_reason when retry observes candidate-empty', async () => {
    const h = createLaneHarness({ label: 'freeze-clear-on-empty' });
    const lane = await h.provision();
    expect(h.service.recordFreezeFailure({ laneId: lane.laneId, reason: 'git-identity-missing' }).ok).toBe(true);
    expect(h.lanes.getLane(HARNESS_WS, lane.laneId)?.stateReason).toBe('freeze-failed:git-identity-missing');

    expect(await h.service.freezeCandidate({ laneId: lane.laneId })).toEqual({
      ok: false,
      refusal: { reason: 'candidate-empty' }
    });
    const updated = h.lanes.getLane(HARNESS_WS, lane.laneId);
    expect(updated?.state).toBe('active');
    expect(updated?.stateReason).toBeNull();
  });

  it('bounds and sanitizes freeze failure reasons to schema-v9 length <= 64 with zero paths or secrets', () => {
    const posixPath = sanitizeFreezeFailureReason('git-error:/Users/operator/private/repo/stderr/fail');
    expect(posixPath).toBe('freeze-failed:git-error');
    expect(posixPath).not.toContain('operator');
    expect(posixPath).not.toContain('private');

    const oversizedPath = sanitizeFreezeFailureReason(
      'git-error:/Users/operator/private/repo/stderr/' + 'x'.repeat(120)
    );
    expect(oversizedPath).toBe('freeze-failed:git-error');
    expect(oversizedPath).not.toContain('operator');
    expect(oversizedPath).not.toContain('private');
    expect(oversizedPath).not.toContain('/');

    for (const raw of [
      'git-error:C:\\Users\\operator\\private\\repo\\fail',
      'git-error:C:/Users/operator/private/repo/fail',
      'git-error:\\\\server\\operator\\private\\share'
    ]) {
      const sanitized = sanitizeFreezeFailureReason(raw);
      expect(sanitized).toBe('freeze-failed:git-error');
      expect(sanitized).not.toContain('operator');
      expect(sanitized).not.toContain('private');
      expect(sanitized).not.toContain('/');
      expect(sanitized).not.toContain('\\');
    }

    const oversizedSlug = sanitizeFreezeFailureReason('x'.repeat(120));
    expect(oversizedSlug.startsWith('freeze-failed:')).toBe(true);
    expect(oversizedSlug.length).toBeLessThanOrEqual(64);
    expect(oversizedSlug).toMatch(/^freeze-failed:[a-z0-9._-]+$/);

    const fakeGhToken = ['ghp', '_', '1234567890'.repeat(3), '123456'].join('');
    const withSecret = sanitizeFreezeFailureReason(`auth-failed ${fakeGhToken}`);
    expect(withSecret).not.toContain('ghp_');
    expect(withSecret).toMatch(/^freeze-failed:[a-z0-9._-]+$/);

    expect(sanitizeFreezeFailureReason('/Users/operator/private/repo')).toBe('freeze-failed:unknown');
    expect(sanitizeFreezeFailureReason('   ')).toBe('freeze-failed:unknown');
    expect(sanitizeFreezeFailureReason('freeze-failed:git-identity-missing')).toBe(
      'freeze-failed:git-identity-missing'
    );
  });

  it('Round 10 L155: refuses submodules-unsupported with HEAD and candidate ref unmoved when a nested repo is present, then succeeds once removed', async () => {
    const h = createLaneHarness({ label: 'freeze-l155-nested-repo' });
    const lane = await h.provision();
    const root = await h.laneRoot(lane.laneId);
    const headBefore = gitIn(h, root, ['rev-parse', 'HEAD']);

    // Add both a regular edit and a nested repository with a commit.
    fs.writeFileSync(path.join(root, 'src', 'a.txt'), 'alpha edited\n');
    const nested = path.join(root, 'cloned-subrepo');
    fs.mkdirSync(nested, { recursive: true });
    h.fixture.git(['init', '-q'], nested);
    h.fixture.git(['config', 'user.email', 'test@example.com'], nested);
    h.fixture.git(['config', 'user.name', 'Test User'], nested);
    h.fixture.git(['config', 'commit.gpgsign', 'false'], nested);
    fs.writeFileSync(path.join(nested, 'inside.txt'), 'nested content\n');
    h.fixture.git(['add', 'inside.txt'], nested);
    h.fixture.git(['commit', '-q', '-m', 'nested init'], nested);

    const refused = await h.service.freezeCandidate({ laneId: lane.laneId });
    expect(refused).toEqual({ ok: false, refusal: { reason: 'submodules-unsupported' } });
    expect(gitIn(h, root, ['rev-parse', 'HEAD'])).toBe(headBefore);
    expect(h.fixture.git(['for-each-ref', '--format=%(refname)', lane.candidateRef]).trim()).toBe('');
    expect(h.lanes.currentCandidate(lane.laneId)).toBeNull();

    // Remove the nested repository; freezing again succeeds with the regular edit.
    fs.rmSync(nested, { recursive: true, force: true });
    const candidate = await frozen(h, lane.laneId);
    expect(candidate.seq).toBe(1);
    expect(gitIn(h, root, ['rev-parse', 'HEAD'])).toBe(candidate.commit);
    expect(h.fixture.git(['show', `${candidate.commit}:src/a.txt`])).toBe('alpha edited\n');
  });
});
