// FR-R9-01 (`S2` / `P3(b)`) — enqueue-time skill snapshot capture, SHA-256 verification,
// and canonical prompt binding across dispatch and resume.
//
// Placed in `src/lib/` (leaf helper layer) so `config/`, `runner/`, `services/`, and
// `controller/` can all share one single authority without introducing any reverse layer edge.
import { createHash } from 'node:crypto';
import type { BackendRunnerKind } from '../contracts/backend-kinds';
import { DEFAULT_BACKEND } from '../contracts/backend-kinds';
import {
  FROZEN_SKILL_NAME_RE,
  FROZEN_SKILL_SHA256_RE,
  FROZEN_SKILL_STATUSES,
  FrozenSkillIntegrityError,
  MAX_FROZEN_SKILLS_PER_PHASE,
  MAX_FROZEN_SKILL_BYTES,
  MAX_FROZEN_SKILL_TOTAL_BYTES,
  SKILL_REFERENCE_FORMS,
  type FrozenSkillSnapshot,
  type FrozenSkillUnreadableReason
} from '../contracts/frozen-skills';
import { openWithinRoot, type SafeOpenRefusal } from './safe-open';

export interface SkillCandidatePhase {
  readonly id: string;
  readonly instruction?: string;
  readonly skill?: string;
  readonly runner?: BackendRunnerKind;
}

export interface InlineSkillTokenMatch {
  readonly skillName: string;
  readonly sourceToken: string;
  /** True when `/token` begins a line (ignoring leading spaces/tabs), e.g. `/speckit-specify`. */
  readonly lineLeading: boolean;
}

/** Ordered workspace-relative candidate file segments per backend for one normalized skill name. */
export function skillCandidatePathsFor(
  backend: BackendRunnerKind,
  skillName: string
): readonly (readonly string[])[] {
  if (backend === 'claude') {
    return [
      ['.claude', 'skills', skillName, 'SKILL.md'],
      ['.claude', 'skills', `${skillName}.md`],
      ['.claude', 'commands', `${skillName}.md`],
      ['.agents', 'skills', skillName, 'SKILL.md']
    ];
  }
  if (backend === 'agy') {
    return [
      ['.agents', 'skills', skillName, 'SKILL.md'],
      ['.agents', 'workflows', `${skillName}.md`],
      ['.gemini', 'skills', skillName, 'SKILL.md']
    ];
  }
  return [
    ['.agents', 'skills', skillName, 'SKILL.md'],
    ['.codex', 'skills', skillName, 'SKILL.md']
  ];
}

/** Normalize and validate an explicit skill identifier (with optional single leading `/`). */
export function normalizeSkillName(raw: string): string | null {
  const trimmed = raw.trim();
  const withoutSlash = trimmed.startsWith('/') ? trimmed.slice(1) : trimmed;
  if (
    withoutSlash.length === 0 ||
    withoutSlash.includes('..') ||
    withoutSlash.includes('/') ||
    withoutSlash.includes('\\') ||
    withoutSlash.includes('\0') ||
    !FROZEN_SKILL_NAME_RE.test(withoutSlash)
  ) {
    return null;
  }
  return withoutSlash;
}

const VALID_STATUS_SET: ReadonlySet<string> = new Set(FROZEN_SKILL_STATUSES);
const VALID_FORM_SET: ReadonlySet<string> = new Set(SKILL_REFERENCE_FORMS);
const INTERIOR_FENCE_BREAK_RE = /(^|[\r\n\u2028\u2029])([ \t]*---\s*(?:BEGIN|END)\s+FROZEN\s+SKILL\b)/gi;
const FATAL_UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });

/** Linear equal-length backtick span stripper so mismatched lengths cannot swallow `/skill` tokens. */
function stripInlineCodeSpans(line: string): string {
  let out = '';
  let idx = 0;
  while (idx < line.length) {
    if (line.charCodeAt(idx) !== 0x60) {
      out += line.charAt(idx);
      idx += 1;
      continue;
    }
    let openLen = 0;
    while (idx + openLen < line.length && line.charCodeAt(idx + openLen) === 0x60) {
      openLen += 1;
    }
    let cursor = idx + openLen;
    let closedAt = -1;
    while (cursor < line.length) {
      if (line.charCodeAt(cursor) !== 0x60) {
        cursor += 1;
        continue;
      }
      let runLen = 0;
      while (cursor + runLen < line.length && line.charCodeAt(cursor + runLen) === 0x60) {
        runLen += 1;
      }
      if (runLen === openLen) {
        closedAt = cursor + runLen;
        break;
      }
      cursor += runLen;
    }
    if (closedAt !== -1) {
      out += ' ';
      idx = closedAt;
    } else {
      out += line.slice(idx, idx + openLen);
      idx += openLen;
    }
  }
  return out;
}

function isClosingFenceLine(trimmed: string, fenceChar: '`' | '~', minLen: number): boolean {
  let count = 0;
  while (count < trimmed.length && trimmed.charAt(count) === fenceChar) {
    count += 1;
  }
  if (count < minLen) return false;
  return trimmed.slice(count).trim().length === 0;
}

/**
 * Strip fenced markdown code blocks (` ``` ` / `~~~`) and equal-length inline backtick spans while
 * keeping newlines intact so line-leading slash positions stay accurate.
 */
function stripMarkdownCode(input: string): string {
  const lines = input.split(/\r?\n/);
  const out: string[] = [];
  let activeFence: '`' | '~' | null = null;
  let fenceLen = 0;

  for (const line of lines) {
    const trimmed = line.trimStart();
    if (activeFence === null) {
      const btMatch = /^(`{3,})[^`]*$/.exec(trimmed);
      const tildeMatch = btMatch === null ? /^(~{3,})/.exec(trimmed) : null;
      const opener = btMatch?.at(1) ?? tildeMatch?.at(1);
      if (opener !== undefined) {
        activeFence = opener.charAt(0) === '`' ? '`' : '~';
        fenceLen = opener.length;
        out.push('');
        continue;
      }
      out.push(stripInlineCodeSpans(line));
    } else {
      if (isClosingFenceLine(trimmed, activeFence, fenceLen)) {
        activeFence = null;
        fenceLen = 0;
      }
      out.push('');
    }
  }
  return out.join('\n');
}

const SLASH_TOKEN_RE = /(^|[ \t])\/([a-zA-Z][a-zA-Z0-9._:-]{0,127})(?=$|[\s.,;!?):\]])/g;

/**
 * Extract deduplicated inline `/skill` invocation tokens from `instruction` outside code fences
 * and inline code spans, preserving first-seen order. Rejects paths followed by `/` (e.g. `/usr/bin`)
 * and URLs (e.g. `https://example.com/foo`).
 */
export function extractInlineSkillTokens(instruction: string): readonly InlineSkillTokenMatch[] {
  const cleaned = stripMarkdownCode(instruction);
  const lines = cleaned.split('\n');
  const seen = new Map<string, InlineSkillTokenMatch>();

  for (const line of lines) {
    const firstNonWs = line.search(/\S/);
    SLASH_TOKEN_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = SLASH_TOKEN_RE.exec(line)) !== null) {
      const leadWs = match.at(1) ?? '';
      const rawName = match.at(2);
      if (rawName === undefined || rawName.length === 0) continue;
      const slashIndex = match.index + leadWs.length;
      const normalized = normalizeSkillName(rawName);
      if (normalized === null) continue;
      const lineLeading = slashIndex === firstNonWs;
      const existing = seen.get(normalized);
      if (existing === undefined) {
        seen.set(normalized, {
          skillName: normalized,
          sourceToken: `/${normalized}`,
          lineLeading
        });
      } else if (lineLeading && !existing.lineLeading) {
        seen.set(normalized, { ...existing, lineLeading: true });
      }
    }
  }

  return [...seen.values()];
}

/** Compute the canonical lowercase `sha256:<64-hex>` digest of exact UTF-8 bytes. */
export function computeSkillBodySha256(body: string): string {
  const hash = createHash('sha256').update(Buffer.from(body, 'utf8')).digest('hex');
  return `sha256:${hash}`;
}

function mapRefusalReason(reason: SafeOpenRefusal): FrozenSkillUnreadableReason {
  // Check-then-open limitation on platforms lacking O_NOFOLLOW follows docs/architecture/native-binding-decision.md.
  if (
    reason === 'symlink-component' ||
    reason === 'symlink-leaf' ||
    reason === 'reparse-point-leaf'
  ) {
    return 'symlink';
  }
  if (reason === 'not-a-regular-file') return 'not-a-regular-file';
  if (reason === 'escapes-root') return 'escapes-root';
  return 'io-failed';
}

type ReadSkillOutcome =
  | { readonly kind: 'missing' }
  | { readonly kind: 'unreadable'; readonly relativePath: string; readonly reason: FrozenSkillUnreadableReason }
  | {
      readonly kind: 'frozen';
      readonly relativePath: string;
      readonly body: string;
      readonly byteLength: number;
      readonly sha256: string;
    };

async function readBoundedSkillFile(
  workspaceRoot: string,
  segments: readonly string[],
  maxBytes: number
): Promise<ReadSkillOutcome> {
  const relativePath = segments.join('/');
  const opened = await openWithinRoot(workspaceRoot, segments, {
    flags: 'r',
    createDirs: false
  });
  if (opened.outcome === 'refused') {
    if (
      opened.errno === 'ENOENT' ||
      opened.errno === 'ENOTDIR' ||
      opened.reason === 'not-a-directory'
    ) {
      return { kind: 'missing' };
    }
    return {
      kind: 'unreadable',
      relativePath,
      reason: mapRefusalReason(opened.reason)
    };
  }

  try {
    const preStat = await opened.handle.stat();
    if (!preStat.isFile()) {
      return { kind: 'unreadable', relativePath, reason: 'not-a-regular-file' };
    }
    if (preStat.size > maxBytes) {
      return { kind: 'unreadable', relativePath, reason: 'size-limit-exceeded' };
    }
    const chunks: Buffer[] = [];
    let total = 0;
    const probeCap = maxBytes + 1;
    while (total < probeCap) {
      const toRead = Math.min(16_384, probeCap - total);
      const buf = Buffer.allocUnsafe(toRead);
      const { bytesRead } = await opened.handle.read(buf, 0, toRead, total);
      if (bytesRead === 0) break;
      chunks.push(buf.subarray(0, bytesRead));
      total += bytesRead;
      if (total > maxBytes) {
        return { kind: 'unreadable', relativePath, reason: 'size-limit-exceeded' };
      }
    }
    const postStat = await opened.handle.stat();
    if (!postStat.isFile()) {
      return { kind: 'unreadable', relativePath, reason: 'not-a-regular-file' };
    }
    if (postStat.size > maxBytes) {
      return { kind: 'unreadable', relativePath, reason: 'size-limit-exceeded' };
    }
    const raw = Buffer.concat(chunks, total);
    let body: string;
    try {
      body = FATAL_UTF8_DECODER.decode(raw);
    } catch {
      // Invalid UTF-8 bytes are rejected rather than replaced with 3-byte U+FFFD (prevents 3x expansion).
      return { kind: 'unreadable', relativePath, reason: 'io-failed' };
    }
    const byteLength = Buffer.byteLength(body, 'utf8');
    if (byteLength > maxBytes) {
      return { kind: 'unreadable', relativePath, reason: 'size-limit-exceeded' };
    }
    const sha256 = computeSkillBodySha256(body);
    return { kind: 'frozen', relativePath, body, byteLength, sha256 };
  } catch {
    return { kind: 'unreadable', relativePath, reason: 'io-failed' };
  } finally {
    try {
      await opened.handle.close();
    } catch {
      // Best-effort descriptor close after bounded read.
    }
  }
}

async function resolveSkillAcrossCandidates(
  workspaceRoot: string,
  backend: BackendRunnerKind,
  skillName: string,
  maxBytes: number
): Promise<ReadSkillOutcome> {
  const candidates = skillCandidatePathsFor(backend, skillName);
  for (const segments of candidates) {
    const outcome = await readBoundedSkillFile(workspaceRoot, segments, maxBytes);
    if (outcome.kind !== 'missing') {
      return outcome;
    }
  }
  return { kind: 'missing' };
}

export interface FreezePhaseSkillsOptions {
  readonly defaultRunner?: BackendRunnerKind;
  readonly now?: () => string;
  readonly maxSkillBytes?: number;
  readonly maxSkillsPerPhase?: number;
  readonly maxTotalBytes?: number;
}

/**
 * Freeze all workspace-contained skill references for a pipeline's Phases at enqueue time.
 *
 * Follows `PromptBuilder.taskInstructionFor` precedence strictly:
 * - If `phase.instruction` is non-empty after trim -> captures `inline-instruction` `/skill` refs.
 * - Else if `phase.skill` is non-empty after trim -> captures the `named-skill` ref.
 */
export async function freezePhaseSkills(
  workspaceRoot: string,
  phases: readonly SkillCandidatePhase[],
  options: FreezePhaseSkillsOptions = {}
): Promise<readonly FrozenSkillSnapshot[]> {
  const capturedAt = (options.now ?? (() => new Date().toISOString()))();
  const maxSkillBytes = options.maxSkillBytes ?? MAX_FROZEN_SKILL_BYTES;
  const maxSkillsPerPhase = options.maxSkillsPerPhase ?? MAX_FROZEN_SKILLS_PER_PHASE;
  const maxTotalBytes = options.maxTotalBytes ?? MAX_FROZEN_SKILL_TOTAL_BYTES;
  const results: FrozenSkillSnapshot[] = [];
  const seenPhaseSkills = new Set<string>();
  const phaseCounts = new Map<string, number>();
  let totalBytes = 0;

  for (const phase of phases) {
    const backend = phase.runner ?? options.defaultRunner ?? DEFAULT_BACKEND;
    const instruction = phase.instruction;
    if (typeof instruction === 'string' && instruction.trim().length > 0) {
      const tokens = extractInlineSkillTokens(instruction);
      for (const token of tokens) {
        const dedupeKey = `${phase.id}\0${token.skillName}`;
        if (seenPhaseSkills.has(dedupeKey)) continue;
        const phaseCount = phaseCounts.get(phase.id) ?? 0;
        if (phaseCount >= maxSkillsPerPhase) {
          const isMaterial =
            token.lineLeading ||
            (await resolveSkillAcrossCandidates(workspaceRoot, backend, token.skillName, maxSkillBytes)).kind !==
              'missing';
          if (!isMaterial) continue;
          seenPhaseSkills.add(dedupeKey);
          results.push(
            Object.freeze({
              phaseId: phase.id,
              skillName: token.skillName,
              referenceForm: 'inline-instruction',
              sourceToken: token.sourceToken,
              relativePath: null,
              status: 'unreadable',
              unreadableReason: 'skill-count-limit-exceeded',
              capturedAt
            })
          );
          break;
        }
        const resolved = await resolveSkillAcrossCandidates(
          workspaceRoot,
          backend,
          token.skillName,
          maxSkillBytes
        );
        if (resolved.kind === 'missing') {
          // Record explicit line-leading `/skill` references as `unresolved`; skip incidental
          // mid-line prose words like `/login` that match no workspace skill file.
          if (token.lineLeading) {
            seenPhaseSkills.add(dedupeKey);
            results.push(
              Object.freeze({
                phaseId: phase.id,
                skillName: token.skillName,
                referenceForm: 'inline-instruction',
                sourceToken: token.sourceToken,
                relativePath: null,
                status: 'unresolved',
                capturedAt
              })
            );
            phaseCounts.set(phase.id, phaseCount + 1);
          }
          continue;
        }
        seenPhaseSkills.add(dedupeKey);
        if (resolved.kind === 'unreadable') {
          results.push(
            Object.freeze({
              phaseId: phase.id,
              skillName: token.skillName,
              referenceForm: 'inline-instruction',
              sourceToken: token.sourceToken,
              relativePath: resolved.relativePath,
              status: 'unreadable',
              unreadableReason: resolved.reason,
              capturedAt
            })
          );
          phaseCounts.set(phase.id, phaseCount + 1);
          continue;
        }
        if (totalBytes + resolved.byteLength > maxTotalBytes) {
          results.push(
            Object.freeze({
              phaseId: phase.id,
              skillName: token.skillName,
              referenceForm: 'inline-instruction',
              sourceToken: token.sourceToken,
              relativePath: resolved.relativePath,
              status: 'unreadable',
              unreadableReason: 'total-bytes-limit-exceeded',
              capturedAt
            })
          );
          phaseCounts.set(phase.id, phaseCount + 1);
          continue;
        }
        totalBytes += resolved.byteLength;
        results.push(
          Object.freeze({
            phaseId: phase.id,
            skillName: token.skillName,
            referenceForm: 'inline-instruction',
            sourceToken: token.sourceToken,
            relativePath: resolved.relativePath,
            status: 'frozen',
            body: resolved.body,
            sha256: resolved.sha256,
            byteLength: resolved.byteLength,
            capturedAt
          })
        );
        phaseCounts.set(phase.id, phaseCount + 1);
      }
      continue;
    }

    const rawSkill = phase.skill;
    if (typeof rawSkill === 'string' && rawSkill.trim().length > 0) {
      const sourceToken = rawSkill.trim();
      const normalized = normalizeSkillName(sourceToken);
      if (normalized === null) {
        const invalidKey = `${phase.id}\0invalid:${sourceToken.slice(0, 128)}`;
        if (seenPhaseSkills.has(invalidKey)) continue;
        seenPhaseSkills.add(invalidKey);
        results.push(
          Object.freeze({
            phaseId: phase.id,
            skillName: 'invalid',
            referenceForm: 'named-skill',
            sourceToken: sourceToken.slice(0, 128),
            relativePath: null,
            status: 'unreadable',
            unreadableReason: 'invalid-name',
            capturedAt
          })
        );
        continue;
      }
      const dedupeKey = `${phase.id}\0${normalized}`;
      if (seenPhaseSkills.has(dedupeKey)) continue;
      seenPhaseSkills.add(dedupeKey);
      const resolved = await resolveSkillAcrossCandidates(
        workspaceRoot,
        backend,
        normalized,
        maxSkillBytes
      );
      if (resolved.kind === 'missing') {
        results.push(
          Object.freeze({
            phaseId: phase.id,
            skillName: normalized,
            referenceForm: 'named-skill',
            sourceToken,
            relativePath: null,
            status: 'unresolved',
            capturedAt
          })
        );
      } else if (resolved.kind === 'unreadable') {
        results.push(
          Object.freeze({
            phaseId: phase.id,
            skillName: normalized,
            referenceForm: 'named-skill',
            sourceToken,
            relativePath: resolved.relativePath,
            status: 'unreadable',
            unreadableReason: resolved.reason,
            capturedAt
          })
        );
      } else if (totalBytes + resolved.byteLength > maxTotalBytes) {
        results.push(
          Object.freeze({
            phaseId: phase.id,
            skillName: normalized,
            referenceForm: 'named-skill',
            sourceToken,
            relativePath: resolved.relativePath,
            status: 'unreadable',
            unreadableReason: 'total-bytes-limit-exceeded',
            capturedAt
          })
        );
      } else {
        totalBytes += resolved.byteLength;
        results.push(
          Object.freeze({
            phaseId: phase.id,
            skillName: normalized,
            referenceForm: 'named-skill',
            sourceToken,
            relativePath: resolved.relativePath,
            status: 'frozen',
            body: resolved.body,
            sha256: resolved.sha256,
            byteLength: resolved.byteLength,
            capturedAt
          })
        );
      }
    }
  }

  return Object.freeze(results);
}

/** Return the frozen skill snapshots scoped to `phaseId` (empty frozen array when none). */
export function frozenSkillsForPhase(
  all: readonly FrozenSkillSnapshot[] | undefined,
  phaseId: string
): readonly FrozenSkillSnapshot[] {
  if (all === undefined || all.length === 0) return Object.freeze([]);
  const filtered = all.filter((entry) => entry.phaseId === phaseId);
  return filtered.length === 0 ? Object.freeze([]) : Object.freeze(filtered);
}

/** Compute a deterministic SHA-256 manifest digest across a pipeline's full `frozenSkills` list (detects status downgrades or dropped entries). */
export function computeFrozenSkillsManifestDigest(
  snapshots: readonly FrozenSkillSnapshot[]
): string {
  const canonical = snapshots.map((entry) => ({
    phaseId: entry.phaseId,
    skillName: entry.skillName,
    referenceForm: entry.referenceForm,
    sourceToken: entry.sourceToken,
    relativePath: entry.relativePath,
    status: entry.status,
    sha256: entry.sha256 ?? null,
    byteLength: entry.byteLength ?? null,
    unreadableReason: entry.unreadableReason ?? null
  }));
  const hex = createHash('sha256')
    .update(Buffer.from(JSON.stringify(canonical), 'utf8'))
    .digest('hex');
  return `sha256:${hex}`;
}

/**
 * Verify metadata, bounds, optional manifest digest, SHA-256, and UTF-8 byte length of persisted
 * frozen skill snapshots before dispatch or resume. Throws `FrozenSkillIntegrityError` fail-closed.
 */
export function verifyFrozenSkillSnapshots(
  snapshots: readonly FrozenSkillSnapshot[] | undefined,
  expectedManifestDigest?: string
): void {
  if (expectedManifestDigest !== undefined) {
    if (
      !FROZEN_SKILL_SHA256_RE.test(expectedManifestDigest) ||
      snapshots === undefined ||
      computeFrozenSkillsManifestDigest(snapshots) !== expectedManifestDigest
    ) {
      throw new FrozenSkillIntegrityError('*', '*', 'manifest-mismatch');
    }
  }
  if (snapshots === undefined || snapshots.length === 0) return;
  let totalBytes = 0;
  for (const entry of snapshots) {
    if (!VALID_STATUS_SET.has(entry.status) || !VALID_FORM_SET.has(entry.referenceForm)) {
      throw new FrozenSkillIntegrityError(entry.phaseId, entry.skillName, 'invalid-metadata');
    }
    const allowInvalidNameSentinel =
      entry.status === 'unreadable' &&
      entry.unreadableReason === 'invalid-name' &&
      entry.skillName === 'invalid';
    if (!allowInvalidNameSentinel && !FROZEN_SKILL_NAME_RE.test(entry.skillName)) {
      throw new FrozenSkillIntegrityError(entry.phaseId, entry.skillName, 'invalid-metadata');
    }
    if (entry.status !== 'frozen') continue;
    if (
      typeof entry.sourceToken !== 'string' ||
      (entry.sourceToken !== entry.skillName && entry.sourceToken !== `/${entry.skillName}`)
    ) {
      throw new FrozenSkillIntegrityError(entry.phaseId, entry.skillName, 'invalid-metadata');
    }
    if (
      typeof entry.body !== 'string' ||
      typeof entry.sha256 !== 'string' ||
      !FROZEN_SKILL_SHA256_RE.test(entry.sha256) ||
      typeof entry.byteLength !== 'number' ||
      !Number.isSafeInteger(entry.byteLength) ||
      entry.byteLength < 0
    ) {
      throw new FrozenSkillIntegrityError(entry.phaseId, entry.skillName, 'missing-fields');
    }
    if (entry.byteLength > MAX_FROZEN_SKILL_BYTES) {
      throw new FrozenSkillIntegrityError(entry.phaseId, entry.skillName, 'size-limit-exceeded');
    }
    const actualBytes = Buffer.byteLength(entry.body, 'utf8');
    if (actualBytes !== entry.byteLength) {
      throw new FrozenSkillIntegrityError(entry.phaseId, entry.skillName, 'byte-length-mismatch');
    }
    totalBytes += actualBytes;
    if (totalBytes > MAX_FROZEN_SKILL_TOTAL_BYTES) {
      throw new FrozenSkillIntegrityError(
        entry.phaseId,
        entry.skillName,
        'total-bytes-limit-exceeded'
      );
    }
    const actualDigest = computeSkillBodySha256(entry.body);
    if (actualDigest !== entry.sha256) {
      throw new FrozenSkillIntegrityError(entry.phaseId, entry.skillName, 'digest-mismatch');
    }
  }
}

type VerifiedFrozenEntry = FrozenSkillSnapshot & {
  readonly status: 'frozen';
  readonly body: string;
  readonly sha256: string;
  readonly byteLength: number;
};

function computeBoundaryTag(frozen: readonly VerifiedFrozenEntry[]): string {
  const summary = frozen
    .map((entry) => `${entry.phaseId}:${entry.skillName}:${entry.sha256}`)
    .join('\n');
  return createHash('sha256').update(Buffer.from(summary, 'utf8')).digest('hex').slice(0, 32);
}

function escapeInteriorFenceLines(body: string): string {
  return body.replace(INTERIOR_FENCE_BREAK_RE, '$1[quoted] $2');
}

function beginMarker(entry: VerifiedFrozenEntry, boundaryTag: string): string {
  const hex = entry.sha256.slice('sha256:'.length);
  return `--- BEGIN FROZEN SKILL token=${entry.sourceToken} form=${entry.referenceForm} sha256=${hex} bytes=${entry.byteLength} boundary=${boundaryTag} ---`;
}

function endMarker(entry: VerifiedFrozenEntry, boundaryTag: string): string {
  const hex = entry.sha256.slice('sha256:'.length);
  return `--- END FROZEN SKILL token=${entry.sourceToken} sha256=${hex} boundary=${boundaryTag} ---`;
}

/**
 * Render the canonical frozen-skill block appended to `task.text` (and thus digested into
 * `promptIdentity.digest`). Uses a deterministic aggregate boundary tag over all frozen entries
 * and neutralizes interior `BEGIN|END FROZEN SKILL` delimiter lines without altering raw SHA-256.
 * Returns `null` when zero `'frozen'` entries exist so legacy prompts remain byte-identical.
 */
export function formatFrozenSkillSnapshotBlock(
  snapshots: readonly FrozenSkillSnapshot[] | undefined
): string | null {
  verifyFrozenSkillSnapshots(snapshots);
  const frozen = (snapshots ?? []).filter(
    (entry): entry is VerifiedFrozenEntry =>
      entry.status === 'frozen' &&
      typeof entry.body === 'string' &&
      typeof entry.sha256 === 'string' &&
      typeof entry.byteLength === 'number'
  );
  if (frozen.length === 0) return null;
  const boundaryTag = computeBoundaryTag(frozen);
  const lines: string[] = [
    'FROZEN SKILL SNAPSHOTS (enqueue-pinned; do not re-read mutated workspace skill files for these tokens):'
  ];
  for (const entry of frozen) {
    lines.push(beginMarker(entry, boundaryTag));
    lines.push(escapeInteriorFenceLines(entry.body));
    lines.push(endMarker(entry, boundaryTag));
  }
  return lines.join('\n');
}

/**
 * Verify all `'frozen'` snapshots on a `resumePrompt` turn and append the exact canonical block
 * unless the full authentic rendered block (markers + genuine body + boundary tag) is already present.
 */
export function appendFrozenSkillsToResumePrompt(
  resumePrompt: string,
  snapshots: readonly FrozenSkillSnapshot[] | undefined
): string {
  const block = formatFrozenSkillSnapshotBlock(snapshots);
  if (block === null) return resumePrompt;
  if (resumePrompt === block || resumePrompt.endsWith(`\n\n${block}`)) {
    return resumePrompt;
  }
  return `${resumePrompt}\n\n${block}`;
}

/**
 * Freeze referenced workspace skills onto a `WorkflowRunPipeline` once if not already frozen.
 * Verifies any existing `frozenSkillsDigest` first so stripping `frozenSkills` fails closed
 * (`manifest-mismatch`) instead of re-freezing against the live workspace. Never spreads or
 * reconstructs an `ExecutionEnvelope` (`FrozenRunPlan`).
 */
export async function freezePipelineSkills<
  TPipeline extends {
    readonly phases: readonly SkillCandidatePhase[];
    readonly frozenSkills?: readonly FrozenSkillSnapshot[];
    readonly frozenSkillsDigest?: string;
  }
>(
  workspaceRoot: string | undefined,
  pipeline: TPipeline,
  options?: FreezePhaseSkillsOptions
): Promise<TPipeline> {
  if (pipeline.frozenSkillsDigest !== undefined) {
    verifyFrozenSkillSnapshots(pipeline.frozenSkills, pipeline.frozenSkillsDigest);
  }
  if (pipeline.frozenSkills !== undefined || workspaceRoot === undefined) {
    return pipeline;
  }
  const captured = await freezePhaseSkills(workspaceRoot, pipeline.phases, options);
  const frozenSkillsDigest = computeFrozenSkillsManifestDigest(captured);
  return Object.freeze({
    ...pipeline,
    frozenSkills: captured,
    frozenSkillsDigest
  });
}
