/**
 * FR-R9-06 (Wave 1.2, FR-001–FR-004, Contract 1) — Automated provenance gate
 * verifying every commit pin and archived gate record in `repo/README.md` and
 * `repo/docs/release/preview-rc-evidence.md`, plus negative fixture controls
 * for unresolved live commits, missing archives, mismatched archive heads,
 * non-passing archives, and stale unavailable-provenance labels.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(__dirname, '..', '..');

/**
 * Detect the single-commit synthetic repository `scripts/linux-leg/run-steps.sh` builds from
 * `git archive`: it carries zero historical git objects, so live historical-SHA resolution
 * against `git rev-parse` cannot answer there while the synthetic unit/negative controls below
 * still exercise every provenance rule.
 */
function isSingleCommitArchiveTree(): boolean {
  try {
    const count = execFileSync('git', ['rev-list', '--count', 'HEAD'], {
      cwd: REPO_ROOT,
      encoding: 'utf8'
    }).trim();
    if (count !== '1') return false;
    const subject = execFileSync('git', ['show', '-s', '--format=%s', 'HEAD'], {
      cwd: REPO_ROOT,
      encoding: 'utf8'
    }).trim();
    return subject === 'linux-leg: tree under test';
  } catch {
    return false;
  }
}

async function loadProvenanceChecker() {
  return import('../../scripts/check-release-evidence-provenance.mjs');
}

let checker: Awaited<ReturnType<typeof loadProvenanceChecker>>;

beforeAll(async () => {
  checker = await loadProvenanceChecker();
});

const VALID_HEAD = '2ba08b9cfb49c9d1f7f042806e433b6ba4f3bd92';
const VALID_MERGE = '75508cd5d5f8403642529cb83d7e722065dabf54';
const VALID_WS = '132be0c18622451a241978637081a56e09243d19';

function passingGateJson(head = VALID_HEAD, overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    version: 1,
    head,
    treeClean: true,
    exitCode: 0,
    ...overrides
  });
}

describe('FR-R9-06 — release evidence commit pin & gate archive provenance', () => {
  it('live repo/README.md and workspace docs/release/preview-rc-evidence.md pass with zero unresolved live pins', () => {
    const workspaceRoot = checker.detectWorkspaceRoot(REPO_ROOT);
    const hasWorkspace = workspaceRoot !== null;
    if (isSingleCommitArchiveTree()) {
      const extracted = checker.RELEASE_EVIDENCE_DOCS.flatMap((relPath) => {
        const docPath =
          relPath === 'README.md'
            ? resolve(REPO_ROOT, relPath)
            : workspaceRoot !== null
              ? resolve(workspaceRoot, relPath)
              : null;
        return docPath ? checker.extractReleasePins(relPath, readFileSync(docPath, 'utf8')) : [];
      });
      expect(extracted.length).toBeGreaterThanOrEqual(hasWorkspace ? 20 : 4);
      return;
    }
    const result = checker.verifyReleaseEvidenceProvenance();
    expect(
      result.failures,
      `release provenance failures:\n${result.failures.map((f) => `${f.document}:${f.line} [${f.code}] ${f.message}`).join('\n')}`
    ).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.checked).toBeGreaterThanOrEqual(hasWorkspace ? 20 : 4);
    expect(result.unavailableHistorical).toBeGreaterThanOrEqual(hasWorkspace ? 3 : 1);
  });

  it('rejects an unresolved live commit pin owned by repo', () => {
    const result = checker.verifyReleaseEvidenceProvenance({
      workspaceRoot: '/virtual/workspace',
      documents: [
        {
          path: 'README.md',
          content: 'Verified candidate at `9c395bcd` merged at `75508cd5`.\n'
        }
      ],
      resolveCommit: (repo, sha) => (repo === 'repo' && sha === '75508cd5' ? VALID_MERGE : null),
      listGateRecords: () => [],
      readGateRecord: () => null
    });

    expect(result.ok).toBe(false);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]?.code).toBe('unresolved-live-commit');
    expect(result.failures[0]?.token).toBe('9c395bcd');
  });

  it('validates workspace-owned commit pins against the workspace repo rather than execution repo', () => {
    const result = checker.verifyReleaseEvidenceProvenance({
      workspaceRoot: '/virtual/workspace',
      documents: [
        {
          path: 'docs/release/preview-rc-evidence.md',
          content: '| Latest | `repo/` `2ba08b9c` · workspace `develop` `85514ff4` |\n'
        }
      ],
      resolveCommit: (repo, sha) => {
        // Pretend 85514ff4 existed only in repo, not workspace: must still fail!
        if (repo === 'repo' && sha === '2ba08b9c') return VALID_HEAD;
        if (repo === 'repo' && sha === '85514ff4') return '85514ff400000000000000000000000000000000';
        return null;
      },
      listGateRecords: () => [],
      readGateRecord: () => null
    });

    expect(result.ok).toBe(false);
    expect(result.failures.map((f) => `${f.code}:${f.token}`)).toEqual([
      'unresolved-live-commit:85514ff4'
    ]);
  });

  it('accepts explicitly annotated unrecoverable pre-rewrite pins and rejects stale unavailable markers', () => {
    const valid = checker.verifyReleaseEvidenceProvenance({
      workspaceRoot: '/virtual/workspace',
      documents: [
        {
          path: 'docs/release/preview-rc-evidence.md',
          content:
            'Historical canary at `8306c78f` (pre-rewrite provenance unavailable) on 2026-11-27 · workspace `develop` `132be0c1`.\n'
        }
      ],
      resolveCommit: (repo, sha) => (repo === 'workspace' && sha === '132be0c1' ? VALID_WS : null),
      listGateRecords: () => [],
      readGateRecord: () => null
    });
    expect(valid.ok).toBe(true);
    expect(valid.unavailableHistorical).toBe(1);

    const stale = checker.verifyReleaseEvidenceProvenance({
      workspaceRoot: '/virtual/workspace',
      documents: [
        {
          path: 'README.md',
          content: 'Candidate `2ba08b9c` (pre-rewrite provenance unavailable).\n'
        }
      ],
      resolveCommit: (repo, sha) => (repo === 'repo' && sha === '2ba08b9c' ? VALID_HEAD : null),
      listGateRecords: () => [],
      readGateRecord: () => null
    });
    expect(stale.ok).toBe(false);
    expect(stale.failures[0]?.code).toBe('stale-unavailable-marker');
  });

  it('rejects a missing gate archive file (both explicit path and short archived gate reference)', () => {
    const result = checker.verifyReleaseEvidenceProvenance({
      workspaceRoot: '/virtual/workspace',
      documents: [
        {
          path: 'docs/release/preview-rc-evidence.md',
          content:
            'Candidate `2ba08b9c` (archived clean-tree gate `docs/gate-records/2ba08b9cfb49c9d1f7f042806e433b6ba4f3bd92.json`, archived gate `2ba08b9c`).\n'
        }
      ],
      resolveCommit: (repo, sha) =>
        repo === 'repo' && (sha === '2ba08b9c' || sha === VALID_HEAD) ? VALID_HEAD : null,
      listGateRecords: () => [],
      readGateRecord: () => null
    });

    expect(result.ok).toBe(false);
    expect(result.failures.map((f) => f.code)).toEqual([
      'missing-gate-archive',
      'missing-gate-archive'
    ]);
  });

  it('rejects a mismatched archive JSON head and a dirty or failing archive', () => {
    const wrongHead = '1111111111111111111111111111111111111111';
    const archiveRel = `docs/gate-records/${VALID_HEAD}.json`;

    const mismatched = checker.verifyReleaseEvidenceProvenance({
      workspaceRoot: '/virtual/workspace',
      documents: [
        {
          path: 'docs/release/preview-rc-evidence.md',
          content: `Archived gate \`${archiveRel}\`.\n`
        }
      ],
      resolveCommit: (repo, sha) => (repo === 'repo' && sha === VALID_HEAD ? VALID_HEAD : null),
      listGateRecords: () => [archiveRel],
      readGateRecord: () => passingGateJson(wrongHead)
    });
    expect(mismatched.ok).toBe(false);
    expect(mismatched.failures[0]?.code).toBe('mismatched-archive-head');

    const dirtyArchive = checker.verifyReleaseEvidenceProvenance({
      workspaceRoot: '/virtual/workspace',
      documents: [
        {
          path: 'docs/release/preview-rc-evidence.md',
          content: `Archived gate \`${archiveRel}\`.\n`
        }
      ],
      resolveCommit: (repo, sha) => (repo === 'repo' && sha === VALID_HEAD ? VALID_HEAD : null),
      listGateRecords: () => [archiveRel],
      readGateRecord: () => passingGateJson(VALID_HEAD, { treeClean: false })
    });
    expect(dirtyArchive.ok).toBe(false);
    expect(dirtyArchive.failures[0]?.code).toBe('invalid-gate-archive');
  });

  it('rejects stale unavailable markers on gate archives, avoids double-counting short unavailable pins, and recognizes workspace phrasing', () => {
    const archiveRel = `docs/gate-records/${VALID_HEAD}.json`;

    // Stale unavailable marker on explicit gate-archive-path (both existing archive & resolvable commit).
    const stalePath = checker.verifyReleaseEvidenceProvenance({
      workspaceRoot: '/virtual/workspace',
      documents: [
        {
          path: 'docs/release/preview-rc-evidence.md',
          content: `Gate \`${archiveRel}\` (pre-rewrite provenance unavailable).\n`
        }
      ],
      resolveCommit: (repo, sha) => (repo === 'repo' && sha === VALID_HEAD ? VALID_HEAD : null),
      listGateRecords: () => [archiveRel],
      readGateRecord: () => passingGateJson(VALID_HEAD)
    });
    expect(stalePath.ok).toBe(false);
    expect(stalePath.failures[0]?.code).toBe('stale-unavailable-marker');

    // Short unavailable gate pin counted once (not double-counted as both gate pin and commit pin).
    const singleUnavailable = checker.verifyReleaseEvidenceProvenance({
      workspaceRoot: '/virtual/workspace',
      documents: [
        {
          path: 'docs/release/preview-rc-evidence.md',
          content: 'Historical archived gate `8306c78f` (pre-rewrite provenance unavailable).\n'
        }
      ],
      resolveCommit: () => null,
      listGateRecords: () => [],
      readGateRecord: () => null
    });
    expect(singleUnavailable.ok).toBe(true);
    expect(singleUnavailable.checked).toBe(1);
    expect(singleUnavailable.unavailableHistorical).toBe(1);

    // Broad workspace ownership phrasing (`workspace commit`, `workspace main`).
    const wsPhrasing = checker.verifyReleaseEvidenceProvenance({
      workspaceRoot: '/virtual/workspace',
      documents: [
        {
          path: 'docs/release/preview-rc-evidence.md',
          content: 'Sync at workspace commit `132be0c1` · workspace `main` `85514ff4`.\n'
        }
      ],
      resolveCommit: (repo, sha) => {
        if (repo === 'workspace' && sha === '132be0c1') return VALID_WS;
        if (repo === 'repo' && sha === '85514ff4') return '85514ff400000000000000000000000000000000';
        return null;
      },
      listGateRecords: () => [],
      readGateRecord: () => null
    });
    expect(wsPhrasing.ok).toBe(false);
    expect(wsPhrasing.failures.map((f) => `${f.code}:${f.token}`)).toEqual([
      'unresolved-live-commit:85514ff4'
    ]);
  });

  it('fails closed on missing docs/gate-records in an envelope, symlinked gate-records dirs, and directory entries named *.json', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'prov-envelope-'));
    const outside = mkdtempSync(join(tmpdir(), 'prov-outside-'));
    try {
      const ws = join(tmp, 'ws');
      const repo = join(ws, 'repo');
      mkdirSync(join(ws, 'docs'), { recursive: true });
      mkdirSync(repo, { recursive: true });
      writeFileSync(join(ws, 'AGENTS.md'), '# Agents\n', 'utf8');
      writeFileSync(join(ws, 'CLAUDE.md'), '# Claude\n', 'utf8');

      // Envelope is detected even when docs/gate-records/ is absent -> fails closed.
      expect(checker.detectWorkspaceRoot(repo)).toBe(ws);
      const missingDirRes = checker.verifyReleaseEvidenceProvenance({
        repoRoot: repo,
        documents: [
          {
            path: 'docs/release/preview-rc-evidence.md',
            content: `Gate \`docs/gate-records/${VALID_HEAD}.json\`.\n`
          }
        ],
        resolveCommit: () => VALID_HEAD
      });
      expect(missingDirRes.ok).toBe(false);
      expect(missingDirRes.failures[0]?.code).toBe('missing-gate-archive');

      // Symlinked docs/gate-records/ escaping outside workspace must be refused (not read).
      writeFileSync(join(outside, `${VALID_HEAD}.json`), passingGateJson(VALID_HEAD), 'utf8');
      symlinkSync(outside, join(ws, 'docs', 'gate-records'));
      const symlinkDirRes = checker.verifyReleaseEvidenceProvenance({
        repoRoot: repo,
        documents: [
          {
            path: 'docs/release/preview-rc-evidence.md',
            content: `Gate \`docs/gate-records/${VALID_HEAD}.json\`.\n`
          }
        ],
        resolveCommit: () => VALID_HEAD
      });
      expect(symlinkDirRes.ok).toBe(false);
      expect(symlinkDirRes.failures[0]?.code).toBe('missing-gate-archive');

      // Real docs/gate-records/ containing a directory named `<40-hex>.json` fails cleanly without EISDIR.
      rmSync(join(ws, 'docs', 'gate-records'));
      mkdirSync(join(ws, 'docs', 'gate-records', `${VALID_HEAD}.json`), { recursive: true });
      const dirEntryRes = checker.verifyReleaseEvidenceProvenance({
        repoRoot: repo,
        documents: [
          {
            path: 'docs/release/preview-rc-evidence.md',
            content: `Gate \`docs/gate-records/${VALID_HEAD}.json\`.\n`
          }
        ],
        resolveCommit: () => VALID_HEAD
      });
      expect(dirEntryRes.ok).toBe(false);
      expect(dirEntryRes.failures[0]?.code).toBe('missing-gate-archive');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });
});
