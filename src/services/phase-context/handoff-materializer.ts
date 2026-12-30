/**
 * FR-R6-F15 (F15-B; F15-FR-08, F15-FR-26, F15-NFR-03, F15-NFR-07, AC-14) — atomic cross-root
 * streaming artifact materializer.
 *
 * Copies immutable source artifacts into a target execution root's protected handoff directory
 * (`.schegent/handoff-materialized/<attemptAlias>/<fileName>`) using `openWithinRoot`:
 * - Deduplicates `sources` by `artifactVersionKey` BEFORE enforcing `PHASE_CONTEXT_LIMITS`:
 *   <= 64 unique files, <= 16 MiB per file (checked on both `ref.byteSize` and actual `stat.size`),
 *   <= 64 MiB aggregate per target attempt, <= 1 MiB streaming copy buffer, and <= 30,000 ms
 *   wall-clock deadline.
 * - Verifies exact byte length and SHA-256 digest on the held source descriptor (Pass 1), streams
 *   into a unique sibling temp file while recomputing SHA-256 and exact byte count (Pass 2), and
 *   ONLY THEN atomically renames the sibling temp file to the exposed destination path.
 * - Round 10 (M128, O16, L029): all batch work runs in an inner function returning plain results
 *   while the outer wrapper performs a single unified rollback on any refusal or throw — deleting
 *   newly published files, releasing newly added copy pins, unlinking leftover temp files, and
 *   reconciling rolled-back F05 artifact records while leaving original source pins untouched.
 * - On restart reuse of a verified destination copy, still ensures F05 artifact registration and
 *   protective pin exist and verifies their results.
 * - Optionally shares NFR-003 `PreparationAdmission` slots and 8 MiB working-set budget.
 *
 * Zero `vscode` or raw `node:fs` path-creating imports (docs/hard-rules.md rules 13, 69).
 */
import { createHash, randomBytes } from 'node:crypto';
import * as fsp from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { errnoCode } from '../../lib/errors';

import {
  IDENTIFIER_PATTERN,
  PHASE_CONTEXT_LIMITS,
  type ArtifactRef,
  type Refusal
} from '../../contracts/phase-context/context-policy';
import { resolveContainedTarget } from '../../lib/path-containment';
import { openWithinRoot } from '../../lib/safe-open';
import type { ArtifactLifecycleService } from '../artifact-lifecycle';
import { nodeExportFs, publishPartial, removePartials } from '../reporting/export-publisher';
import {
  artifactVersionKey,
  materializedCopyArtifactId,
  registerAndPinImmutableArtifact,
  sanitizePhaseContextToken
} from './phase-context-helpers';
import type { PreparationAdmission } from './preparation-admission';
import { matchesPattern, refuse } from './primitives';

export { artifactVersionKey };

export interface MaterializationSource {
  readonly ref: ArtifactRef;
  readonly sourceRoot: string;
  readonly sourceSegments: readonly string[];
}

export interface MaterializedArtifactEntry {
  readonly artifactId: string;
  readonly immutableVersion: string;
  readonly absolutePath: string;
  readonly relativePath: string;
  readonly fileUri: string;
  readonly byteSize: number;
  readonly digestHex: string;
}

export interface MaterializedChunkInfo {
  readonly fileIndex: number;
  readonly artifactId: string;
  readonly chunkBytes: number;
  readonly copiedBytes: number;
  readonly totalFileBytes: number;
}

export interface MaterializeBatchInput {
  readonly runId: string;
  readonly handoffId: string;
  readonly targetAttemptId: string;
  readonly targetRoot: string;
  readonly sources: readonly MaterializationSource[];
  readonly lifecycle?: ArtifactLifecycleService | null;
  readonly nowMs?: () => number;
  /** Optional shared NFR-003 admission gate for active slots and 8 MiB working-set budget. */
  readonly admission?: PreparationAdmission;
  readonly admissionOwner?: string;
  /** Optional chunk callback for streaming diagnostics and deterministic tests. */
  readonly onChunkCopied?: (info: MaterializedChunkInfo) => void | Promise<void>;
  /** Optional destination handle write hook (receives the already-opened `FileHandle`). */
  readonly writeChunk?: (
    handle: Pick<FileHandle, 'write'>,
    buffer: Buffer,
    offset: number,
    length: number,
    position: number
  ) => Promise<{ readonly bytesWritten: number }>;
}

export type MaterializeHandoffArtifactsInput = MaterializeBatchInput;

export type MaterializeBatchResult =
  | {
      readonly ok: true;
      readonly entries: readonly MaterializedArtifactEntry[];
      readonly byArtifactKey: ReadonlyMap<string, MaterializedArtifactEntry>;
      readonly totalBytes: number;
    }
  | Refusal;

interface CommittedCopyRollback {
  readonly anchor: string;
  readonly fileName: string;
  readonly copyArtifactId: string;
  readonly addedPin: boolean;
}

type WriteChunkFn = NonNullable<MaterializeBatchInput['writeChunk']>;

function classifyIoError(error: unknown, prefix: string): Refusal {
  const code = errnoCode(error, 'unknown').toLowerCase();
  return refuse('storage-unavailable', `${prefix}-${code}`);
}

function normalizeAdmissionOwner(raw: string | undefined, targetAttemptId: string): string {
  const base = (raw ?? `mat-${sanitizePhaseContextToken(targetAttemptId, 'attempt')}`)
    .trim()
    .replace(/[^A-Za-z0-9._:-]/g, '-')
    .replace(/^[^A-Za-z0-9]+/, '')
    .slice(0, 128);
  return matchesPattern(IDENTIFIER_PATTERN, base) ? base : 'mat-attempt';
}

function ensureCopyRegisteredAndPinned(params: {
  readonly lifecycle: ArtifactLifecycleService;
  readonly copyArtifactId: string;
  readonly runId: string;
  readonly handoffId: string;
  readonly targetAttemptId: string;
  readonly ref: ArtifactRef;
  readonly byteSize: number;
  readonly fileName: string;
  readonly relativePath: string;
}): Refusal | null {
  const res = registerAndPinImmutableArtifact({
    lifecycle: params.lifecycle,
    artifactId: params.copyArtifactId,
    runId: params.runId,
    attemptId: params.targetAttemptId,
    storeKind: 'handoff-context',
    digestHex: params.ref.digestHex,
    byteSize: params.byteSize,
    mediaType: params.ref.kind === 'text' ? 'text/plain' : 'application/octet-stream',
    displayName: params.fileName,
    producerIdentity: params.handoffId,
    relPath: params.relativePath
  });
  return res.ok ? null : res;
}

async function cleanupTempFile(
  targetRoot: string,
  destDirAbsPath: string,
  tempName: string,
  fallbackContainedDir?: string,
  destIdentity?: { readonly dev: number; readonly ino: number }
): Promise<void> {
  const verdict = await resolveContainedTarget(destDirAbsPath, [targetRoot]);
  if (verdict.outcome === 'contained') {
    await removePartials(nodeExportFs, verdict.resolved, [tempName]).catch(() => undefined);
    return;
  }
  if (fallbackContainedDir !== undefined) {
    const fallbackVerdict = await resolveContainedTarget(fallbackContainedDir, [targetRoot]);
    if (fallbackVerdict.outcome === 'contained') {
      await removePartials(nodeExportFs, fallbackVerdict.resolved, [tempName]).catch(
        () => undefined
      );
      return;
    }
  }
  // Round 10 (O16): if `destDirAbsPath` was renamed to a sibling inside the same contained parent
  // and replaced with a symlink mid-copy, locate the exact temp inode across direct non-symlink
  // sibling directories and remove it via `removePartials`.
  if (destIdentity === undefined) return;
  const parentVerdict = await resolveContainedTarget(path.dirname(destDirAbsPath), [targetRoot]);
  if (parentVerdict.outcome !== 'contained') return;
  const entries = await fsp.readdir(parentVerdict.resolved, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const siblingVerdict = await resolveContainedTarget(
      path.join(parentVerdict.resolved, entry.name),
      [targetRoot]
    );
    if (siblingVerdict.outcome !== 'contained') continue;
    const candStat = await fsp
      .lstat(path.join(siblingVerdict.resolved, tempName))
      .catch(() => null);
    if (
      candStat !== null &&
      candStat.isFile() &&
      candStat.dev === destIdentity.dev &&
      candStat.ino === destIdentity.ino
    ) {
      await removePartials(nodeExportFs, siblingVerdict.resolved, [tempName]).catch(
        () => undefined
      );
      return;
    }
  }
}

async function acquireAdmissionSlot(params: {
  readonly admission: PreparationAdmission;
  readonly ownerKey: string;
  readonly workingSetBytes: number;
  readonly clock: () => number;
  readonly deadlineAtMs: number;
}): Promise<{ readonly ok: true; readonly ownsSlot: boolean } | Refusal> {
  const { admission, ownerKey, workingSetBytes, clock, deadlineAtMs } = params;
  admission.expire();
  const snapBefore = admission.snapshot();
  const initial = admission.request(ownerKey, workingSetBytes);
  if (!initial.ok) return initial;
  const snapAfter = admission.snapshot();
  const ownsSlot =
    snapAfter.active !== snapBefore.active || snapAfter.queued !== snapBefore.queued;
  if (initial.state === 'active') {
    return { ok: true, ownsSlot };
  }

  const wallStopMs = Date.now() + PHASE_CONTEXT_LIMITS.preparationDeadlineMs;
  while (clock() <= deadlineAtMs && Date.now() <= wallStopMs) {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 5);
    });
    admission.expire();
    const check = admission.request(ownerKey, workingSetBytes);
    if (!check.ok) {
      if (ownsSlot) admission.release(ownerKey);
      return check;
    }
    if (check.state === 'active') {
      return { ok: true, ownsSlot };
    }
  }
  if (ownsSlot) admission.release(ownerKey);
  return refuse('capacity-exceeded', 'materialization-deadline');
}

async function tryReuseExistingCopy(params: {
  readonly input: MaterializeBatchInput;
  readonly item: MaterializationSource;
  readonly destSegments: readonly string[];
  readonly fileName: string;
  readonly relativePath: string;
  readonly absolutePath: string;
  readonly copyArtifactId: string;
  readonly copiedTotalBytes: number;
  readonly buffer: Buffer;
  readonly clock: () => number;
  readonly deadlineAtMs: number;
}): Promise<
  | { readonly kind: 'reused'; readonly entry: MaterializedArtifactEntry }
  | { readonly kind: 'not-reusable' }
  | { readonly kind: 'refused'; readonly refusal: Refusal }
> {
  const { input, item, buffer, clock, deadlineAtMs } = params;
  const existingDest = await openWithinRoot(input.targetRoot, params.destSegments, { flags: 'r' });
  if (existingDest.outcome === 'refused') {
    if (existingDest.reason === 'io-failed' && existingDest.errno === 'ENOENT') {
      return { kind: 'not-reusable' };
    }
    if (existingDest.reason === 'io-failed') {
      return {
        kind: 'refused',
        refusal: refuse('storage-unavailable', `destination-open-${existingDest.errno.toLowerCase()}`)
      };
    }
    return {
      kind: 'refused',
      refusal: refuse('required-context-unavailable', `destination-${existingDest.reason}`)
    };
  }

  let reuseMatched = false;
  let reuseRefusal: Refusal | null = null;
  try {
    const stat = await existingDest.handle.stat();
    if (stat.isFile() && stat.size === item.ref.byteSize) {
      const checkHash = createHash('sha256');
      let pos = 0;
      while (pos < stat.size) {
        if (clock() > deadlineAtMs) {
          reuseRefusal = refuse('capacity-exceeded', 'materialization-deadline');
          break;
        }
        const toRead = Math.min(buffer.length, stat.size - pos);
        const { bytesRead } = await existingDest.handle.read(buffer, 0, toRead, pos);
        if (bytesRead <= 0) break;
        checkHash.update(buffer.subarray(0, bytesRead));
        pos += bytesRead;
      }
      if (reuseRefusal === null && pos === item.ref.byteSize) {
        const trailingProbe = await existingDest.handle.read(buffer, 0, 1, stat.size);
        if (trailingProbe.bytesRead === 0 && checkHash.digest('hex') === item.ref.digestHex) {
          reuseMatched = true;
        }
      }
    }
  } catch (err) {
    reuseRefusal = classifyIoError(err, 'destination-read');
  } finally {
    await existingDest.handle.close().catch(() => undefined);
  }

  if (reuseRefusal !== null) return { kind: 'refused', refusal: reuseRefusal };
  if (!reuseMatched) return { kind: 'not-reusable' };

  if (params.copiedTotalBytes + item.ref.byteSize > PHASE_CONTEXT_LIMITS.materializedTotalBytesMax) {
    return { kind: 'refused', refusal: refuse('capacity-exceeded', 'materialized-total-bytes') };
  }
  if (input.lifecycle) {
    const pinFault = ensureCopyRegisteredAndPinned({
      lifecycle: input.lifecycle,
      copyArtifactId: params.copyArtifactId,
      runId: input.runId,
      handoffId: input.handoffId,
      targetAttemptId: input.targetAttemptId,
      ref: item.ref,
      byteSize: item.ref.byteSize,
      fileName: params.fileName,
      relativePath: params.relativePath
    });
    if (pinFault !== null) return { kind: 'refused', refusal: pinFault };
  }

  return {
    kind: 'reused',
    entry: Object.freeze({
      artifactId: item.ref.artifactId,
      immutableVersion: item.ref.immutableVersion,
      absolutePath: params.absolutePath,
      relativePath: params.relativePath,
      fileUri: pathToFileURL(params.absolutePath).href,
      byteSize: item.ref.byteSize,
      digestHex: item.ref.digestHex
    })
  };
}

async function copyVerifyAndPublishSource(params: {
  readonly input: MaterializeBatchInput;
  readonly item: MaterializationSource;
  readonly uniqueIdx: number;
  readonly destDirSegments: readonly string[];
  readonly destDirAbsPath: string;
  readonly fileName: string;
  readonly relativePath: string;
  readonly absolutePath: string;
  readonly copyArtifactId: string;
  readonly copiedTotalBytes: number;
  readonly buffer: Buffer;
  readonly clock: () => number;
  readonly deadlineAtMs: number;
  readonly doWrite: WriteChunkFn;
  readonly newlyPublishedInBatch: CommittedCopyRollback[];
}): Promise<{ readonly ok: true; readonly entry: MaterializedArtifactEntry; readonly byteSize: number } | Refusal> {
  const { input, item, buffer, clock, deadlineAtMs, doWrite, newlyPublishedInBatch } = params;
  const openedSource = await openWithinRoot(item.sourceRoot, item.sourceSegments, { flags: 'r' });
  if (openedSource.outcome === 'refused') {
    if (openedSource.reason === 'io-failed' && openedSource.errno !== 'ENOENT') {
      return refuse('storage-unavailable', `source-open-${openedSource.errno.toLowerCase()}`);
    }
    return refuse('required-context-unavailable', 'source-open-refused');
  }

  try {
    let sourceSize: number;
    try {
      const sourceStat = await openedSource.handle.stat();
      if (!sourceStat.isFile()) {
        return refuse('required-context-unavailable', 'source-not-a-regular-file');
      }
      sourceSize = sourceStat.size;
    } catch (err) {
      return classifyIoError(err, 'source-stat');
    }

    if (sourceSize > PHASE_CONTEXT_LIMITS.materializedFileBytesMax) {
      return refuse('capacity-exceeded', 'materialized-file-bytes');
    }
    if (sourceSize !== item.ref.byteSize) {
      return refuse('required-context-unavailable', 'source-size-mismatch');
    }

    // Pass 1: verify SHA-256 on the held descriptor before creating any destination file.
    try {
      const pass1Hash = createHash('sha256');
      let readOffset = 0;
      while (readOffset < sourceSize) {
        if (clock() > deadlineAtMs) {
          return refuse('capacity-exceeded', 'materialization-deadline');
        }
        const toRead = Math.min(buffer.length, sourceSize - readOffset);
        const { bytesRead } = await openedSource.handle.read(buffer, 0, toRead, readOffset);
        if (bytesRead <= 0) {
          return refuse('required-context-unavailable', 'source-truncated');
        }
        pass1Hash.update(buffer.subarray(0, bytesRead));
        readOffset += bytesRead;
      }
      const extraPass1 = await openedSource.handle.read(buffer, 0, 1, sourceSize);
      if (extraPass1.bytesRead > 0) {
        return refuse('required-context-unavailable', 'source-size-mismatch');
      }
      if (pass1Hash.digest('hex') !== item.ref.digestHex) {
        return refuse('required-context-unavailable', 'source-digest-mismatch');
      }
    } catch (err) {
      return classifyIoError(err, 'source-read');
    }

    if (params.copiedTotalBytes + sourceSize > PHASE_CONTEXT_LIMITS.materializedTotalBytesMax) {
      return refuse('capacity-exceeded', 'materialized-total-bytes');
    }

    // Pass 2: stream-copy from the held source descriptor into a unique sibling temp file.
    const tempName = `.${params.fileName}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
    const tempSegments = [...params.destDirSegments, tempName] as const;

    const openedDest = await openWithinRoot(input.targetRoot, tempSegments, {
      flags: 'wx',
      createDirs: true,
      dirMode: 0o700,
      fileMode: 0o600
    });
    if (openedDest.outcome === 'refused') {
      if (openedDest.reason === 'io-failed') {
        return refuse('storage-unavailable', `destination-open-${openedDest.errno.toLowerCase()}`);
      }
      return refuse('required-context-unavailable', 'destination-open-refused');
    }

    const openedDirVerdict = await resolveContainedTarget(params.destDirAbsPath, [input.targetRoot]);
    const openedResolvedDir =
      openedDirVerdict.outcome === 'contained' ? openedDirVerdict.resolved : undefined;
    const destStat = await openedDest.handle.stat().catch(() => null);
    const destIdentity =
      destStat !== null ? { dev: destStat.dev, ino: destStat.ino } : undefined;

    let copySucceeded = false;
    let copyFailure: Refusal | null = null;
    let resolvedPublishDir: string | null = null;
    try {
      const pass2Hash = createHash('sha256');
      let copyOffset = 0;
      while (copyOffset < sourceSize) {
        if (clock() > deadlineAtMs) {
          copyFailure = refuse('capacity-exceeded', 'materialization-deadline');
          break;
        }
        const toRead = Math.min(buffer.length, sourceSize - copyOffset);
        const { bytesRead } = await openedSource.handle.read(buffer, 0, toRead, copyOffset);
        if (bytesRead <= 0) {
          copyFailure = refuse('required-context-unavailable', 'source-mutated-during-copy');
          break;
        }
        pass2Hash.update(buffer.subarray(0, bytesRead));
        let written = 0;
        while (written < bytesRead) {
          const res = await doWrite(
            openedDest.handle,
            buffer,
            written,
            bytesRead - written,
            copyOffset + written
          );
          if (res.bytesWritten <= 0) {
            copyFailure = refuse('storage-unavailable', 'destination-write-stalled');
            break;
          }
          written += res.bytesWritten;
        }
        if (copyFailure !== null) break;
        copyOffset += bytesRead;
        if (input.onChunkCopied !== undefined) {
          await input.onChunkCopied({
            fileIndex: params.uniqueIdx,
            artifactId: item.ref.artifactId,
            chunkBytes: bytesRead,
            copiedBytes: copyOffset,
            totalFileBytes: sourceSize
          });
        }
      }
      if (copyFailure === null) {
        const extraPass2 = await openedSource.handle.read(buffer, 0, 1, sourceSize);
        if (extraPass2.bytesRead > 0) {
          copyFailure = refuse('required-context-unavailable', 'source-mutated-during-copy');
        } else if (pass2Hash.digest('hex') !== item.ref.digestHex) {
          copyFailure = refuse('required-context-unavailable', 'source-mutated-during-copy');
        } else if (clock() > deadlineAtMs) {
          copyFailure = refuse('capacity-exceeded', 'materialization-deadline');
        } else {
          const dirVerdict = await resolveContainedTarget(params.destDirAbsPath, [
            input.targetRoot
          ]);
          if (dirVerdict.outcome !== 'contained') {
            copyFailure = refuse('storage-unavailable', 'destination-containment-failed');
          } else {
            resolvedPublishDir = dirVerdict.resolved;
            copySucceeded = true;
          }
        }
      }
    } catch (err) {
      copyFailure = classifyIoError(err, 'destination-write');
    } finally {
      if (!copySucceeded) {
        await openedDest.handle.truncate(0).catch(() => undefined);
      }
      await openedDest.handle.close().catch(() => undefined);
    }

    if (!copySucceeded || copyFailure !== null || resolvedPublishDir === null) {
      await cleanupTempFile(
        input.targetRoot,
        params.destDirAbsPath,
        tempName,
        openedResolvedDir,
        destIdentity
      );
      return copyFailure ?? refuse('storage-unavailable', 'destination-copy-failed');
    }

    const published = await publishPartial(
      nodeExportFs,
      resolvedPublishDir,
      tempName,
      params.fileName,
      true
    );
    if (published !== 'published') {
      await removePartials(nodeExportFs, resolvedPublishDir, [tempName]).catch(() => undefined);
      return refuse('storage-unavailable', 'destination-publish-failed');
    }

    const rollbackIndex = newlyPublishedInBatch.length;
    newlyPublishedInBatch.push({
      anchor: resolvedPublishDir,
      fileName: params.fileName,
      copyArtifactId: params.copyArtifactId,
      addedPin: false
    });

    if (input.lifecycle) {
      const pinFault = ensureCopyRegisteredAndPinned({
        lifecycle: input.lifecycle,
        copyArtifactId: params.copyArtifactId,
        runId: input.runId,
        handoffId: input.handoffId,
        targetAttemptId: input.targetAttemptId,
        ref: item.ref,
        byteSize: sourceSize,
        fileName: params.fileName,
        relativePath: params.relativePath
      });
      if (pinFault !== null) return pinFault;
      newlyPublishedInBatch[rollbackIndex] = {
        anchor: resolvedPublishDir,
        fileName: params.fileName,
        copyArtifactId: params.copyArtifactId,
        addedPin: true
      };
    }

    return {
      ok: true,
      byteSize: sourceSize,
      entry: Object.freeze({
        artifactId: item.ref.artifactId,
        immutableVersion: item.ref.immutableVersion,
        absolutePath: params.absolutePath,
        relativePath: params.relativePath,
        fileUri: pathToFileURL(params.absolutePath).href,
        byteSize: sourceSize,
        digestHex: item.ref.digestHex
      })
    };
  } finally {
    await openedSource.handle.close().catch(() => undefined);
  }
}

async function runMaterializeBatch(params: {
  readonly input: MaterializeBatchInput;
  readonly uniqueSources: readonly MaterializationSource[];
  readonly bufferSize: number;
  readonly clock: () => number;
  readonly deadlineAtMs: number;
  readonly newlyPublishedInBatch: CommittedCopyRollback[];
}): Promise<MaterializeBatchResult> {
  const { input, uniqueSources, bufferSize, clock, deadlineAtMs, newlyPublishedInBatch } = params;
  const doWrite: WriteChunkFn =
    input.writeChunk ??
    ((handle, buf, offset, length, pos) => handle.write(buf, offset, length, pos));

  const attemptAlias = sanitizePhaseContextToken(input.targetAttemptId, 'attempt');
  const destDirSegments = ['.schegent', 'handoff-materialized', attemptAlias] as const;
  const destDirAbsPath = path.join(input.targetRoot, ...destDirSegments);
  const byArtifactKey = new Map<string, MaterializedArtifactEntry>();
  const buffer = Buffer.allocUnsafe(bufferSize);
  let copiedTotalBytes = 0;

  for (const [uniqueIdx, item] of uniqueSources.entries()) {
    if (clock() > deadlineAtMs) {
      return refuse('capacity-exceeded', 'materialization-deadline');
    }
    const key = artifactVersionKey(item.ref.artifactId, item.ref.immutableVersion);
    const fileName = `${String(uniqueIdx + 1).padStart(2, '0')}-${sanitizePhaseContextToken(item.ref.artifactId, 'artifact')}-${item.ref.digestHex.slice(0, 12)}.copy`;
    const destSegments = [...destDirSegments, fileName] as const;
    const relativePath = destSegments.join('/');
    const absolutePath = path.join(input.targetRoot, ...destSegments);
    const copyArtifactId = materializedCopyArtifactId(
      item.ref.artifactId,
      input.targetAttemptId,
      item.ref.digestHex
    );

    const reuse = await tryReuseExistingCopy({
      input,
      item,
      destSegments,
      fileName,
      relativePath,
      absolutePath,
      copyArtifactId,
      copiedTotalBytes,
      buffer,
      clock,
      deadlineAtMs
    });
    if (reuse.kind === 'refused') return reuse.refusal;
    if (reuse.kind === 'reused') {
      byArtifactKey.set(key, reuse.entry);
      copiedTotalBytes += item.ref.byteSize;
      continue;
    }

    const copied = await copyVerifyAndPublishSource({
      input,
      item,
      uniqueIdx,
      destDirSegments,
      destDirAbsPath,
      fileName,
      relativePath,
      absolutePath,
      copyArtifactId,
      copiedTotalBytes,
      buffer,
      clock,
      deadlineAtMs,
      doWrite,
      newlyPublishedInBatch
    });
    if (!copied.ok) return copied;
    copiedTotalBytes += copied.byteSize;
    byArtifactKey.set(key, copied.entry);
  }

  const entries: MaterializedArtifactEntry[] = [];
  for (const item of input.sources) {
    const entry = byArtifactKey.get(
      artifactVersionKey(item.ref.artifactId, item.ref.immutableVersion)
    );
    if (entry !== undefined) entries.push(entry);
  }

  return {
    ok: true,
    entries: Object.freeze(entries),
    byArtifactKey,
    totalBytes: copiedTotalBytes
  };
}

export async function materializeHandoffArtifacts(
  input: MaterializeBatchInput
): Promise<MaterializeBatchResult> {
  const clock = input.nowMs ?? (() => Date.now());
  const deadlineAtMs = clock() + PHASE_CONTEXT_LIMITS.materializationDeadlineMs;

  // Deduplicate by `artifactVersionKey` BEFORE enforcing file-count and aggregate-byte caps.
  const uniqueSources: MaterializationSource[] = [];
  const uniqueByKey = new Map<string, MaterializationSource>();
  for (const item of input.sources) {
    const key = artifactVersionKey(item.ref.artifactId, item.ref.immutableVersion);
    const prior = uniqueByKey.get(key);
    if (prior !== undefined) {
      if (prior.ref.digestHex !== item.ref.digestHex || prior.ref.byteSize !== item.ref.byteSize) {
        return refuse('invalid-source', 'artifact-conflict');
      }
      continue;
    }
    uniqueByKey.set(key, item);
    uniqueSources.push(item);
  }

  if (uniqueSources.length > PHASE_CONTEXT_LIMITS.materializedFilesMax) {
    return refuse('capacity-exceeded', 'materialized-file-count');
  }

  let plannedTotalBytes = 0;
  for (const item of uniqueSources) {
    if (
      !Number.isSafeInteger(item.ref.byteSize) ||
      item.ref.byteSize < 0 ||
      item.ref.byteSize > PHASE_CONTEXT_LIMITS.materializedFileBytesMax
    ) {
      return refuse('capacity-exceeded', 'materialized-file-bytes');
    }
    plannedTotalBytes += item.ref.byteSize;
    if (plannedTotalBytes > PHASE_CONTEXT_LIMITS.materializedTotalBytesMax) {
      return refuse('capacity-exceeded', 'materialized-total-bytes');
    }
  }

  const streamChunkCap = PHASE_CONTEXT_LIMITS.materializationStreamBytesMax;
  const bufferSize = Math.min(streamChunkCap, Math.max(64 * 1024, plannedTotalBytes || 4096));

  let ownedAdmissionOwner: string | null = null;
  if (input.admission !== undefined) {
    const ownerKey = normalizeAdmissionOwner(input.admissionOwner, input.targetAttemptId);
    const acquired = await acquireAdmissionSlot({
      admission: input.admission,
      ownerKey,
      workingSetBytes: bufferSize,
      clock,
      deadlineAtMs
    });
    if (!acquired.ok) return acquired;
    if (acquired.ownsSlot) {
      ownedAdmissionOwner = ownerKey;
    }
  }

  const newlyPublishedInBatch: CommittedCopyRollback[] = [];
  const rollbackBatch = async (): Promise<void> => {
    for (const committed of [...newlyPublishedInBatch].reverse()) {
      try {
        await removePartials(nodeExportFs, committed.anchor, [committed.fileName]);
      } catch {
        // Best-effort cleanup of newly published destination copies on batch rollback.
      }
      if (committed.addedPin && input.lifecycle) {
        try {
          input.lifecycle.releaseReference({
            artifactId: committed.copyArtifactId,
            ownerType: 'attempt',
            ownerId: input.targetAttemptId,
            purpose: 'phase-context',
            reason: 'owner-durable'
          });
        } catch {
          // Best-effort release of newly added copy pin on batch rollback (original pins stay intact).
        }
      }
      if (input.lifecycle) {
        try {
          const rollback = (
            input.lifecycle as { readonly rollbackRegistration?: (id: string) => void }
          ).rollbackRegistration;
          if (typeof rollback === 'function') {
            rollback.call(input.lifecycle, committed.copyArtifactId);
          }
        } catch {
          // Best-effort reconciliation of rolled-back F05 artifact record (Round 10 L029).
        }
      }
    }
    newlyPublishedInBatch.length = 0;
  };

  try {
    let result: MaterializeBatchResult;
    try {
      result = await runMaterializeBatch({
        input,
        uniqueSources,
        bufferSize,
        clock,
        deadlineAtMs,
        newlyPublishedInBatch
      });
    } catch (err) {
      result = classifyIoError(err, 'materialization-io');
    }
    if (!result.ok) {
      await rollbackBatch();
    }
    return result;
  } finally {
    if (ownedAdmissionOwner !== null && input.admission !== undefined) {
      input.admission.release(ownedAdmissionOwner);
    }
  }
}
