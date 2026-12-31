#!/usr/bin/env node
/**
 * FR-R9-06 (Wave 1.2, FR-001–FR-004, Contract 1) — Verifies that every commit
 * pin and archived gate record cited by `repo/README.md` and
 * `README.md` and workspace `docs/release/preview-rc-evidence.md` resolves cleanly in its owning
 * repository (or carries an explicit `(pre-rewrite provenance unavailable)`
 * marker for unrecoverable pre-rewrite historical observations), and that
 * every referenced gate archive exists with a matching passing `head`.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { invokedAsScript } from './invoked-as-script.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export const UNAVAILABLE_PROVENANCE_MARKER = '(pre-rewrite provenance unavailable)';
export const RELEASE_EVIDENCE_DOCS = Object.freeze([
  'README.md',
  'docs/release/preview-rc-evidence.md'
]);

const HEX_COMMIT = /^[0-9a-f]{7,40}$/;
const FULL_COMMIT = /^[0-9a-f]{40}$/;
const GATE_FILENAME_RE = /^[0-9a-f]{40}\.json$/;
const BACKTICK_HEX_RE = /`([0-9a-f]{7,40})`/g;
const GATE_ARCHIVE_PATH_RE = /docs\/gate-records\/([0-9a-f]{40})\.json/g;
const ARCHIVED_GATE_SHORT_RE = /archived(?:\s+clean-tree)?\s+gate(?:\s+record)?\s+`([0-9a-f]{7,40})`/gi;
const UNAVAILABLE_FOLLOW_RE = /^\s*\(pre-rewrite provenance unavailable(?:\)|;)/;
const WORKSPACE_CLAUSE_RE = /\bworkspace\b/i;
const REPO_CLAUSE_RE = /`?repo\/`?/i;

function isInside(parent, child) {
  const rel = relative(parent, child);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/**
 * Detect whether the parent planning workspace envelope exists beside `repoRoot`,
 * using envelope markers independent of the audited `docs/gate-records/` directory
 * (so a missing `docs/gate-records/` inside an envelope fails closed rather than
 * silently skipping archive checks).
 */
export function detectWorkspaceRoot(repoRoot = REPO_ROOT) {
  const candidate = resolve(repoRoot, '..');
  const docsDir = join(candidate, 'docs');
  if (
    existsSync(join(candidate, 'AGENTS.md')) &&
    existsSync(join(candidate, 'CLAUDE.md')) &&
    existsSync(docsDir)
  ) {
    try {
      if (lstatSync(docsDir).isDirectory()) return candidate;
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Determine whether a commit pin belongs to the planning workspace or execution repo
 * from the clause immediately preceding the backticked commit token.
 * Matches workspace qualifiers (e.g. `workspace develop`, `workspace commit`,
 * `workspace main`) unless `repo/` appears later in the same clause.
 */
function inferOwningRepo(lineText, matchIndex) {
  const prefix = lineText.slice(Math.max(0, matchIndex - 64), matchIndex);
  const clause = prefix.split(/[·|;(]/).at(-1) ?? prefix;
  let lastWorkspace = -1;
  for (const m of clause.matchAll(new RegExp(WORKSPACE_CLAUSE_RE.source, 'gi'))) {
    lastWorkspace = m.index ?? lastWorkspace;
  }
  if (lastWorkspace === -1) return 'repo';
  let lastRepo = -1;
  for (const m of clause.matchAll(new RegExp(REPO_CLAUSE_RE.source, 'gi'))) {
    lastRepo = m.index ?? lastRepo;
  }
  return lastWorkspace > lastRepo ? 'workspace' : 'repo';
}

/**
 * Parse commit pins and archived gate references from one release Markdown document.
 *
 * @param {string} documentRelPath
 * @param {string} markdown
 * @returns {Array<{
 *   document: string,
 *   line: number,
 *   kind: 'commit-pin' | 'gate-archive-path' | 'archived-gate-short-pin',
 *   token: string,
 *   owningRepo: 'repo' | 'workspace',
 *   provenance: 'live' | 'pre-rewrite-unavailable'
 * }>}
 */
export function extractReleasePins(documentRelPath, markdown) {
  const entries = [];
  const lines = markdown.split(/\r?\n/);
  let inFence = false;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    const trimmed = line.trim();
    if (/^```|^~~~/.test(trimmed)) {
      inFence = !inFence;
      continue;
    }
    if (inFence || trimmed.startsWith('<!--')) continue;

    const lineNumber = i + 1;

    // 1. Explicit gate archive paths (`docs/gate-records/<40-hex>.json`).
    for (const match of line.matchAll(GATE_ARCHIVE_PATH_RE)) {
      const fullPath = match[0];
      const endIdx = (match.index ?? 0) + fullPath.length;
      const after = line.slice(endIdx).replace(/^`/, '');
      const provenance = UNAVAILABLE_FOLLOW_RE.test(after) ? 'pre-rewrite-unavailable' : 'live';
      entries.push({
        document: documentRelPath,
        line: lineNumber,
        kind: 'gate-archive-path',
        token: fullPath,
        owningRepo: 'repo',
        provenance
      });
    }

    // 2. Short archived gate references (`archived [clean-tree] gate [record] `<short>``).
    const shortGatePositions = new Set();
    for (const match of line.matchAll(ARCHIVED_GATE_SHORT_RE)) {
      const token = match[1];
      if (!token) continue;
      const tokenOffset = match[0].lastIndexOf(`\`${token}\``);
      const tokenStart = (match.index ?? 0) + tokenOffset;
      shortGatePositions.add(tokenStart);
      const after = line.slice(tokenStart + token.length + 2);
      const provenance = UNAVAILABLE_FOLLOW_RE.test(after) ? 'pre-rewrite-unavailable' : 'live';
      entries.push({
        document: documentRelPath,
        line: lineNumber,
        kind: 'archived-gate-short-pin',
        token,
        owningRepo: 'repo',
        provenance
      });
    }

    // 3. Backticked short/full commit pins (`<7..40 hex>`).
    // Skip positions already captured as `archived-gate-short-pin` (which validates
    // both archive existence/head AND repo commit resolution without double-counting).
    for (const match of line.matchAll(BACKTICK_HEX_RE)) {
      const token = match[1];
      if (!token || !HEX_COMMIT.test(token)) continue;
      const start = match.index ?? 0;
      if (shortGatePositions.has(start)) continue;
      const before = line.slice(Math.max(0, start - 20), start);
      if (before.endsWith('docs/gate-records/')) continue;
      const after = line.slice(start + match[0].length);
      const provenance = UNAVAILABLE_FOLLOW_RE.test(after) ? 'pre-rewrite-unavailable' : 'live';
      const owningRepo = inferOwningRepo(line, start);
      entries.push({
        document: documentRelPath,
        line: lineNumber,
        kind: 'commit-pin',
        token,
        owningRepo,
        provenance
      });
    }
  }

  return entries;
}

function defaultResolveCommit(repoRoot, workspaceRoot) {
  return (owningRepo, sha) => {
    if (!HEX_COMMIT.test(sha)) return null;
    const targetRoot = owningRepo === 'workspace' ? workspaceRoot : repoRoot;
    if (!targetRoot) return null;
    try {
      const out = execFileSync(
        'git',
        ['-C', targetRoot, 'rev-parse', '--verify', '--quiet', '--end-of-options', `${sha}^{commit}`],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }
      ).trim();
      return FULL_COMMIT.test(out) ? out : null;
    } catch {
      return null;
    }
  };
}

/**
 * Resolve `docs/gate-records` under `workspaceRoot` ONLY when `docs` and
 * `docs/gate-records` are real directories (not symlinks) anchored inside
 * canonical `workspaceRoot`.
 */
function resolveContainedGateDir(workspaceRoot) {
  if (!workspaceRoot) return null;
  let canonicalWs;
  try {
    canonicalWs = realpathSync(workspaceRoot);
  } catch {
    return null;
  }
  const docsDir = resolve(workspaceRoot, 'docs');
  const gateDir = resolve(workspaceRoot, 'docs', 'gate-records');
  try {
    const docsStat = lstatSync(docsDir);
    if (docsStat.isSymbolicLink() || !docsStat.isDirectory()) return null;
    const gateStat = lstatSync(gateDir);
    if (gateStat.isSymbolicLink() || !gateStat.isDirectory()) return null;
    const canonicalGateDir = realpathSync(gateDir);
    if (!isInside(canonicalWs, canonicalGateDir)) return null;
    return { gateDir, canonicalGateDir };
  } catch {
    return null;
  }
}

function defaultListGateRecords(workspaceRoot) {
  const resolved = resolveContainedGateDir(workspaceRoot);
  if (!resolved) return [];
  try {
    return readdirSync(resolved.gateDir, { withFileTypes: true })
      .filter(
        (entry) =>
          entry.isFile() && !entry.isSymbolicLink() && GATE_FILENAME_RE.test(entry.name)
      )
      .map((entry) => `docs/gate-records/${entry.name}`)
      .sort();
  } catch {
    return [];
  }
}

function defaultReadGateRecord(workspaceRoot) {
  const resolved = resolveContainedGateDir(workspaceRoot);
  if (!resolved) return () => null;
  const { gateDir, canonicalGateDir } = resolved;
  return (relPath) => {
    if (!relPath.startsWith('docs/gate-records/') || !relPath.endsWith('.json')) return null;
    const fileName = relPath.slice('docs/gate-records/'.length);
    if (!GATE_FILENAME_RE.test(fileName)) return null;
    const fullPath = resolve(workspaceRoot, relPath);
    if (!isInside(gateDir, fullPath)) return null;
    try {
      const st = lstatSync(fullPath);
      if (st.isSymbolicLink() || !st.isFile()) return null;
      const canonicalTarget = realpathSync(fullPath);
      if (!isInside(canonicalGateDir, canonicalTarget)) return null;
      return readFileSync(canonicalTarget, 'utf8');
    } catch {
      return null;
    }
  };
}

function validateGateRecordJson({
  entry,
  archivePath,
  rawJson,
  expectedPrefix,
  resolveCommit,
  failures
}) {
  if (rawJson === null) {
    failures.push({
      document: entry.document,
      line: entry.line,
      code: 'missing-gate-archive',
      token: entry.token,
      message: `referenced gate archive does not exist: ${archivePath}`
    });
    return;
  }

  let parsed;
  try {
    parsed = JSON.parse(rawJson);
  } catch (err) {
    failures.push({
      document: entry.document,
      line: entry.line,
      code: 'invalid-gate-archive',
      token: entry.token,
      message: `gate archive ${archivePath} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`
    });
    return;
  }

  const head = typeof parsed?.head === 'string' ? parsed.head : '';
  if (!FULL_COMMIT.test(head)) {
    failures.push({
      document: entry.document,
      line: entry.line,
      code: 'invalid-gate-archive',
      token: entry.token,
      message: `gate archive ${archivePath} has invalid head "${String(parsed?.head)}"`
    });
    return;
  }

  const filenameStem = archivePath.split('/').at(-1)?.replace(/\.json$/, '') ?? '';
  if (filenameStem !== head) {
    failures.push({
      document: entry.document,
      line: entry.line,
      code: 'mismatched-archive-head',
      token: entry.token,
      message: `gate archive ${archivePath} filename stem "${filenameStem}" disagrees with JSON head "${head}"`
    });
    return;
  }

  if (!head.startsWith(expectedPrefix)) {
    failures.push({
      document: entry.document,
      line: entry.line,
      code: 'mismatched-archive-head',
      token: entry.token,
      message: `gate archive ${archivePath} head "${head}" does not match cited pin "${expectedPrefix}"`
    });
    return;
  }

  if (parsed.exitCode !== 0 || parsed.treeClean !== true) {
    failures.push({
      document: entry.document,
      line: entry.line,
      code: 'invalid-gate-archive',
      token: entry.token,
      message: `gate archive ${archivePath} is not a clean passing record (exitCode=${String(parsed.exitCode)}, treeClean=${String(parsed.treeClean)})`
    });
    return;
  }

  const resolved = resolveCommit('repo', head);
  if (resolved !== head) {
    failures.push({
      document: entry.document,
      line: entry.line,
      code: 'mismatched-archive-head',
      token: entry.token,
      message: `gate archive ${archivePath} head "${head}" does not resolve in execution repository`
    });
  }
}

/**
 * Evaluate release evidence documents against local Git repositories and archived gate records.
 */
export function verifyReleaseEvidenceProvenance({
  repoRoot = REPO_ROOT,
  workspaceRoot = detectWorkspaceRoot(repoRoot),
  documents,
  resolveCommit = defaultResolveCommit(repoRoot, workspaceRoot),
  listGateRecords = () => defaultListGateRecords(workspaceRoot),
  readGateRecord = defaultReadGateRecord(workspaceRoot)
} = {}) {
  const docs =
    documents ??
    RELEASE_EVIDENCE_DOCS.flatMap((relPath) => {
      const repoCandidate = resolve(repoRoot, relPath);
      if (existsSync(repoCandidate)) {
        return [{ path: relPath, content: readFileSync(repoCandidate, 'utf8') }];
      }
      if (workspaceRoot) {
        const wsCandidate = resolve(workspaceRoot, relPath);
        if (existsSync(wsCandidate)) {
          return [{ path: relPath, content: readFileSync(wsCandidate, 'utf8') }];
        }
      }
      if (relPath === 'README.md') {
        return [{ path: relPath, content: readFileSync(repoCandidate, 'utf8') }];
      }
      return [];
    });

  const failures = [];
  let checked = 0;
  let unavailableHistorical = 0;
  const envelopeAvailable = workspaceRoot !== null && workspaceRoot !== undefined;
  const allArchives = envelopeAvailable ? listGateRecords() : [];

  for (const doc of docs) {
    const pins = extractReleasePins(doc.path, doc.content);
    for (const entry of pins) {
      if (entry.kind === 'commit-pin') {
        if (entry.owningRepo === 'workspace' && !envelopeAvailable) continue;
        checked += 1;
        const resolved = resolveCommit(entry.owningRepo, entry.token);
        if (entry.provenance === 'pre-rewrite-unavailable') {
          if (resolved !== null) {
            failures.push({
              document: entry.document,
              line: entry.line,
              code: 'stale-unavailable-marker',
              token: entry.token,
              message: `commit "${entry.token}" in ${entry.owningRepo} resolves to ${resolved} and must not be labeled ${UNAVAILABLE_PROVENANCE_MARKER}`
            });
          } else {
            unavailableHistorical += 1;
          }
          continue;
        }
        if (resolved === null) {
          failures.push({
            document: entry.document,
            line: entry.line,
            code: 'unresolved-live-commit',
            token: entry.token,
            message: `unresolved ${entry.owningRepo} commit pin "${entry.token}" (bind to a verified commit or label ${UNAVAILABLE_PROVENANCE_MARKER})`
          });
        }
        continue;
      }

      if (entry.kind === 'gate-archive-path') {
        if (!envelopeAvailable) continue;
        checked += 1;
        const expectedHex = entry.token.split('/').at(-1)?.replace(/\.json$/, '') ?? '';
        const rawJson = readGateRecord(entry.token);
        if (entry.provenance === 'pre-rewrite-unavailable') {
          const resolved = resolveCommit('repo', expectedHex);
          if (rawJson !== null || resolved !== null) {
            failures.push({
              document: entry.document,
              line: entry.line,
              code: 'stale-unavailable-marker',
              token: entry.token,
              message: `gate archive "${entry.token}" exists or its commit resolves in repo and must not be labeled ${UNAVAILABLE_PROVENANCE_MARKER}`
            });
          } else {
            unavailableHistorical += 1;
          }
          continue;
        }
        validateGateRecordJson({
          entry,
          archivePath: entry.token,
          rawJson,
          expectedPrefix: expectedHex,
          resolveCommit,
          failures
        });
        continue;
      }

      if (entry.kind === 'archived-gate-short-pin') {
        if (!envelopeAvailable) {
          // Even in a standalone repo checkout without the envelope archive directory,
          // still verify the cited commit itself resolves in `repo`.
          checked += 1;
          const resolved = resolveCommit('repo', entry.token);
          if (entry.provenance === 'pre-rewrite-unavailable') {
            if (resolved !== null) {
              failures.push({
                document: entry.document,
                line: entry.line,
                code: 'stale-unavailable-marker',
                token: entry.token,
                message: `commit "${entry.token}" in repo resolves to ${resolved} and must not be labeled ${UNAVAILABLE_PROVENANCE_MARKER}`
              });
            } else {
              unavailableHistorical += 1;
            }
          } else if (resolved === null) {
            failures.push({
              document: entry.document,
              line: entry.line,
              code: 'unresolved-live-commit',
              token: entry.token,
              message: `unresolved repo commit pin "${entry.token}" (bind to a verified commit or label ${UNAVAILABLE_PROVENANCE_MARKER})`
            });
          }
          continue;
        }
        checked += 1;
        const matches = allArchives.filter((p) => {
          const stem = p.split('/').at(-1)?.replace(/\.json$/, '') ?? '';
          return stem.startsWith(entry.token);
        });
        if (entry.provenance === 'pre-rewrite-unavailable') {
          const resolved = resolveCommit('repo', entry.token);
          if (matches.length > 0 || resolved !== null) {
            failures.push({
              document: entry.document,
              line: entry.line,
              code: 'stale-unavailable-marker',
              token: entry.token,
              message: `archived gate pin "${entry.token}" exists or resolves in repo and must not be labeled ${UNAVAILABLE_PROVENANCE_MARKER}`
            });
          } else {
            unavailableHistorical += 1;
          }
          continue;
        }
        if (matches.length !== 1) {
          failures.push({
            document: entry.document,
            line: entry.line,
            code: 'missing-gate-archive',
            token: entry.token,
            message:
              matches.length === 0
                ? `no archived gate record matching "${entry.token}" found under docs/gate-records/`
                : `ambiguous archived gate prefix "${entry.token}" matched ${matches.length} records`
          });
          continue;
        }
        const archivePath = matches[0];
        validateGateRecordJson({
          entry,
          archivePath,
          rawJson: readGateRecord(archivePath),
          expectedPrefix: entry.token,
          resolveCommit,
          failures
        });
      }
    }
  }

  return {
    ok: failures.length === 0,
    checked,
    unavailableHistorical,
    failures
  };
}

if (invokedAsScript(import.meta.url)) {
  const result = verifyReleaseEvidenceProvenance();
  if (!result.ok) {
    for (const failure of result.failures) {
      console.error(
        `release-evidence-provenance: ${failure.document}:${failure.line} [${failure.code}] ${failure.message}`
      );
    }
    process.exit(1);
  }
  console.log(
    `release-evidence-provenance: ok (${result.checked} citations checked, ${result.unavailableHistorical} pre-rewrite unavailable historical observations).`
  );
}
