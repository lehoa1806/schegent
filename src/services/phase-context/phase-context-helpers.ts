/**
 * FR-R6-F15 (F15-B) — shared phase-context token sanitization, bounded file-handle reading,
 * and NFR-003 admission wait queue helpers.
 *
 * Zero `vscode` or raw `node:fs` path-creating imports (docs/hard-rules.md rules 13, 69).
 */
import { createHash, randomBytes } from 'node:crypto';
import type { FileHandle } from 'node:fs/promises';
import * as path from 'node:path';

import {
  ACP_PROTOCOL_VERSION,
  type AcpPromptBlock,
  type NegotiatedCapabilities
} from '../../contracts/acp-runtime';
import { getBackendDescriptor } from '../../contracts/backend-descriptors';
import { DEFAULT_BACKEND, isBackendRunnerKind } from '../../contracts/backend-kinds';
import type {
  DeliveryRepresentation,
  ProfileCapacity
} from '../../contracts/phase-context/context-delivery';
import type {
  AcceptedRevision,
  ApprovalRecord,
  DispatchRecord,
  HandoffRecord
} from '../../contracts/phase-context/context-manifest';
import {
  PHASE_CONTEXT_LIMITS,
  type Refusal
} from '../../contracts/phase-context/context-policy';
import { resolveContainedTarget } from '../../lib/path-containment';
import { openWithinRoot } from '../../lib/safe-open';
import { writeAllToHandle } from '../../lib/write-all';
import type { ArtifactLifecycleService } from '../artifact-lifecycle';
import { nodeExportFs, publishPartial, removePartials } from '../reporting/export-publisher';
import { checkDispatch } from './delivery-plan';
import type { PreparationAdmission } from './preparation-admission';
import { refuse, sha256Hex } from './primitives';

/**
 * Canonical filesystem- and artifact-ID-safe token sanitizer shared across staging, immutable
 * capture, materialization, delivery fallback lookup, and F05 pin release.
 *
 * Tokens up to 80 ASCII chars pass through cleaned; longer tokens preserve a 63-char prefix plus
 * a 16-hex SHA-256 suffix of the raw input (80 chars total) so distinct long IDs never collide
 * and every producer/consumer computes the exact same directory segment and `res-*`/`mat-*` ID.
 */
export function sanitizePhaseContextToken(raw: string, fallback: string): string {
  const cleaned = raw
    .trim()
    .replace(/[^A-Za-z0-9._-]/g, '-')
    .replace(/^\.+/, '');
  if (cleaned.length === 0) return fallback;
  if (cleaned.length <= 80) return cleaned;
  const suffix = createHash('sha256').update(raw, 'utf8').digest('hex').slice(0, 16);
  return `${cleaned.slice(0, 63)}-${suffix}`;
}

export interface TargetProfileResolution {
  readonly profile: ProfileCapacity;
  readonly capabilities: NegotiatedCapabilities;
}

export function defaultTargetProfile(backendId: string): TargetProfileResolution {
  const normalized = normalizeHandoffIdentifier(backendId || DEFAULT_BACKEND, DEFAULT_BACKEND);
  const descriptor = isBackendRunnerKind(normalized) ? getBackendDescriptor(normalized) : null;
  return {
    profile: {
      profileId: descriptor !== null ? descriptor.acpProfile.profileId : `${normalized}-acp`,
      profileRevision: descriptor !== null ? descriptor.acpProfile.revision : 1,
      qualifiedContextBytes: PHASE_CONTEXT_LIMITS.renderedContextBytesMax
    },
    capabilities: {
      protocolVersion: ACP_PROTOCOL_VERSION,
      loadSession: true,
      image: false,
      audio: false,
      embeddedContext: true,
      authMethodCount: 0
    }
  };
}

/** Round 10 (M072) — shared identifier normalizer (re-exported by `handoff-delivery-coordinator.ts`). */
export function normalizeHandoffIdentifier(raw: string, fallback: string): string {
  const cleaned = raw
    .trim()
    .replace(/[^A-Za-z0-9._:-]/g, '-')
    .replace(/^[^A-Za-z0-9]+/, '')
    .slice(0, 128);
  return cleaned.length > 0 ? cleaned : fallback;
}

/** Round 10 (M072) — shared `(artifactId, immutableVersion)` map key. */
export function artifactVersionKey(artifactId: string, immutableVersion: string): string {
  return `${artifactId}@${immutableVersion}`;
}

/** Round 10 (M072) — shared UTF-8 code-point-safe byte clipper. */
export function clipUtf8Safe(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  let bytes = 0;
  let out = '';
  for (const ch of text) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (bytes + chBytes > maxBytes) break;
    out += ch;
    bytes += chBytes;
  }
  return out;
}

function copyRevision(revision: AcceptedRevision): AcceptedRevision {
  return Object.freeze({
    revision: revision.revision,
    manifestDigest: revision.manifestDigest,
    serializedManifest: revision.serializedManifest,
    rendererVersion: revision.rendererVersion,
    renderedDigest: revision.renderedDigest,
    renderedBytes: revision.renderedBytes,
    state: revision.state
  });
}

function copyApproval(approval: ApprovalRecord): ApprovalRecord {
  return Object.freeze({ revision: approval.revision, decisionId: approval.decisionId });
}

function copyDispatch(dispatch: DispatchRecord): DispatchRecord {
  return Object.freeze({
    revision: dispatch.revision,
    targetAttemptId: dispatch.targetAttemptId,
    representationDigest: dispatch.representationDigest,
    state: dispatch.state
  });
}

/** Round 10 (M072) — shared deep-frozen copy of a `HandoffRecord` for memory and SQLite stores. */
export function freezeHandoffRecord(record: HandoffRecord, version: number): HandoffRecord {
  return Object.freeze({
    handoffId: record.handoffId,
    version,
    revisions: Object.freeze(record.revisions.map(copyRevision)),
    approvals: Object.freeze(record.approvals.map(copyApproval)),
    dispatches: Object.freeze(record.dispatches.map(copyDispatch))
  });
}

/**
 * Round 10 (M072) — shared F05 artifact registration + attempt protective pin helper used by
 * both `attempt-result-publisher.ts` and `handoff-materializer.ts`.
 */
export function registerAndPinImmutableArtifact(params: {
  readonly lifecycle: ArtifactLifecycleService;
  readonly artifactId: string;
  readonly runId: string;
  readonly attemptId: string;
  readonly storeKind: 'handoff-context' | 'review-report';
  readonly digestHex: string;
  readonly byteSize: number;
  readonly mediaType: string;
  readonly displayName: string;
  readonly producerIdentity: string;
  readonly relPath: string;
}): { readonly ok: true; readonly newlyRegistered: boolean } | Refusal {
  try {
    const reg = params.lifecycle.registerArtifact({
      artifactId: params.artifactId,
      ownerRunId: params.runId,
      ownerAttemptId: params.attemptId,
      sensitivity: 'content',
      retentionClass: 'generated-reports-handoff-exports',
      storeKind: params.storeKind,
      immutability: 'immutable',
      digest: { algorithm: 'sha256', value: params.digestHex },
      byteSize: params.byteSize,
      mediaType: params.mediaType,
      displayName: params.displayName,
      producerIdentity: params.producerIdentity,
      locator: { storageTier: 'workspace_file', uriOrRelpath: params.relPath }
    });
    let newlyRegistered = reg.ok;
    if (!reg.ok) {
      if (reg.refusal.code === 'identity-conflict') {
        const existing = params.lifecycle.getArtifact(params.artifactId);
        const matches =
          existing.ok &&
          existing.value.immutability === 'immutable' &&
          existing.value.digest?.value === params.digestHex &&
          existing.value.byteSize === params.byteSize;
        if (!matches) {
          return refuse('storage-unavailable', 'artifact-registration-conflict');
        }
        newlyRegistered = false;
      } else {
        return refuse('storage-unavailable', 'artifact-registration-failed');
      }
    }

    const pinned = params.lifecycle.addReference({
      artifactId: params.artifactId,
      ownerType: 'attempt',
      ownerId: params.attemptId,
      purpose: 'phase-context',
      protective: true
    });
    if (!pinned.ok) {
      if (newlyRegistered) {
        try {
          const rollback = (
            params.lifecycle as { readonly rollbackRegistration?: (id: string) => void }
          ).rollbackRegistration;
          if (typeof rollback === 'function') {
            rollback.call(params.lifecycle, params.artifactId);
          }
        } catch {
          // Best-effort rollback of newly created unpinned record on pin refusal.
        }
      }
      return pinned.refusal.code === 'pin-quota-reached'
        ? refuse('capacity-exceeded', 'pin-quota-reached')
        : refuse('storage-unavailable', 'artifact-pin-failed');
    }
    return { ok: true, newlyRegistered };
  } catch {
    return refuse('storage-unavailable', 'artifact-lifecycle-error');
  }
}

/**
 * Round 10 (L180) — shared contained atomic write-temp-and-publish helper for immutable phase
 * evidence (`attempt-result-publisher.ts` and `handoff-delivery-coordinator.ts`), enforcing
 * `openWithinRoot` (`0700`/`0600`, Rule 69), complete-write looping, and containment re-check.
 */
export async function publishImmutableEvidenceFile(params: {
  readonly primaryWorkspaceRoot: string;
  readonly dirSegments: readonly string[];
  readonly fileName: string;
  readonly bytes: Buffer;
  readonly checkExistedBefore?: boolean;
  readonly refusalDetails: {
    readonly openRefused: string;
    readonly writeFailed: string;
    readonly containmentFailed: string;
    readonly publishFailed: string;
  };
}): Promise<
  | {
      readonly ok: true;
      readonly segments: readonly string[];
      readonly relPath: string;
      readonly absPath: string;
      readonly resolvedDir: string;
      readonly existedBefore: boolean;
    }
  | Refusal
> {
  const tempName = `.${params.fileName}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  const tempSegments = [...params.dirSegments, tempName] as const;
  const finalSegments = [...params.dirSegments, params.fileName] as const;
  const dirAbsPath = path.join(params.primaryWorkspaceRoot, ...params.dirSegments);
  const absPath = path.join(params.primaryWorkspaceRoot, ...finalSegments);

  const opened = await openWithinRoot(params.primaryWorkspaceRoot, tempSegments, {
    flags: 'wx',
    createDirs: true,
    dirMode: 0o700,
    fileMode: 0o600
  });
  if (opened.outcome === 'refused') {
    return refuse('storage-unavailable', params.refusalDetails.openRefused);
  }

  let writeOk = false;
  try {
    await writeAllToHandle(opened.handle, params.bytes);
    writeOk = true;
  } catch {
    return refuse('storage-unavailable', params.refusalDetails.writeFailed);
  } finally {
    await opened.handle.close().catch(() => undefined);
    if (!writeOk) {
      const cleanupVerdict = await resolveContainedTarget(dirAbsPath, [params.primaryWorkspaceRoot]);
      if (cleanupVerdict.outcome === 'contained') {
        await removePartials(nodeExportFs, cleanupVerdict.resolved, [tempName]).catch(() => undefined);
      }
    }
  }

  const dirVerdict = await resolveContainedTarget(dirAbsPath, [params.primaryWorkspaceRoot]);
  if (dirVerdict.outcome !== 'contained') {
    return refuse('storage-unavailable', params.refusalDetails.containmentFailed);
  }

  let existedBefore = false;
  if (params.checkExistedBefore === true) {
    const existingCheck = await openWithinRoot(params.primaryWorkspaceRoot, finalSegments, {
      flags: 'r'
    });
    existedBefore = existingCheck.outcome === 'opened';
    if (existingCheck.outcome === 'opened') {
      await existingCheck.handle.close().catch(() => undefined);
    }
  }

  const published = await publishPartial(
    nodeExportFs,
    dirVerdict.resolved,
    tempName,
    params.fileName,
    true
  );
  if (published !== 'published') {
    await removePartials(nodeExportFs, dirVerdict.resolved, [tempName]).catch(() => undefined);
    return refuse('storage-unavailable', params.refusalDetails.publishFailed);
  }

  return {
    ok: true,
    segments: finalSegments,
    relPath: finalSegments.join('/'),
    absPath,
    resolvedDir: dirVerdict.resolved,
    existedBefore
  };
}

/**
 * Canonical collision-free F05 artifact ID for a materialized handoff copy.
 * Includes a 12-char digest tag whenever `digestHex` is provided so distinct immutable versions of
 * the same `artifactId` in one batch never collide; combinations exceeding 120 chars fold the raw
 * `(artifactId, attemptId, digestHex)` inputs into a 16-hex SHA-256 suffix (120 chars total).
 */
export function materializedCopyArtifactId(
  artifactId: string,
  attemptId: string,
  digestHex?: string
): string {
  const cleanArt = sanitizePhaseContextToken(artifactId, 'art');
  const cleanAttempt = sanitizePhaseContextToken(attemptId, 'attempt');
  const digestTag =
    typeof digestHex === 'string' && digestHex.length > 0
      ? `-${sanitizePhaseContextToken(digestHex.slice(0, 12), 'd')}`
      : '';
  const raw = `mat-${cleanArt}-${cleanAttempt}${digestTag}`;
  if (raw.length <= 120) return raw;
  const suffix = sha256Hex(JSON.stringify([artifactId, attemptId, digestHex ?? ''])).slice(0, 16);
  return `${raw.slice(0, 103)}-${suffix}`;
}

export type BoundedBytesReadResult =
  | { readonly ok: true; readonly bytes: Buffer }
  | { readonly ok: false; readonly reason: 'not-a-file' | 'oversized' | 'truncated' | 'io-error' };

/**
 * Reads an already-opened regular file handle in bounded chunks up to `maxBytes`, probing one
 * byte past `maxBytes` so concurrent file growth cannot bypass the limit or cause an unbounded
 * `readFile()` allocation.
 */
export async function readBoundedBytesFromHandle(
  handle: Pick<FileHandle, 'stat' | 'read'>,
  maxBytes: number
): Promise<BoundedBytesReadResult> {
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) return { ok: false, reason: 'not-a-file' };
    if (stat.size > maxBytes) return { ok: false, reason: 'oversized' };
    const chunkCap = Math.min(
      PHASE_CONTEXT_LIMITS.materializationStreamBytesMax,
      Math.max(4096, Math.min(stat.size + 1, maxBytes + 1))
    );
    const chunkBuf = Buffer.allocUnsafe(chunkCap);
    const chunks: Buffer[] = [];
    let totalRead = 0;
    for (;;) {
      const remaining = maxBytes + 1 - totalRead;
      const toRead = Math.min(chunkBuf.length, remaining);
      if (toRead <= 0) return { ok: false, reason: 'oversized' };
      const { bytesRead } = await handle.read(chunkBuf, 0, toRead, totalRead);
      if (bytesRead <= 0) break;
      totalRead += bytesRead;
      if (totalRead > maxBytes) return { ok: false, reason: 'oversized' };
      chunks.push(Buffer.from(chunkBuf.subarray(0, bytesRead)));
    }
    if (totalRead < stat.size) return { ok: false, reason: 'truncated' };
    return { ok: true, bytes: Buffer.concat(chunks, totalRead) };
  } catch {
    // Bounded handle read classifies all underlying handle errors as io-error.
    return { ok: false, reason: 'io-error' };
  }
}

interface AdmissionWaiterEntry {
  readonly bytes: number;
  readonly settle: (outcome: { readonly ok: true } | Refusal) => void;
}

/**
 * Manages queued NFR-003 preparation admission waiters with leak-free unconditional timer teardown
 * and expiry-first polling so stalled active owners release slots before queued waiters time out.
 */
export class AdmissionWaiterQueue {
  private readonly waiters = new Map<string, AdmissionWaiterEntry>();

  public constructor(
    private readonly admission: PreparationAdmission,
    private readonly clock: () => number
  ) {}

  public notifyPromoted(): void {
    for (const [ownerKey, waiter] of [...this.waiters.entries()]) {
      const check = this.admission.request(ownerKey, waiter.bytes);
      if (!check.ok) {
        waiter.settle(check);
      } else if (check.state === 'active') {
        waiter.settle({ ok: true });
      }
    }
  }

  public release(ownerKey: string): void {
    this.admission.release(ownerKey);
    this.notifyPromoted();
  }

  public waitForActivation(
    ownerKey: string,
    bytes: number
  ): Promise<{ readonly ok: true } | Refusal> {
    const enqueuedClockMs = this.clock();
    const wallStartMs = Date.now();
    const deadlineMs = PHASE_CONTEXT_LIMITS.preparationDeadlineMs;

    return new Promise((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setInterval> | null = null;

      const settle = (outcome: { readonly ok: true } | Refusal): void => {
        if (settled) return;
        settled = true;
        if (timer !== null) {
          clearInterval(timer);
          timer = null;
        }
        const current = this.waiters.get(ownerKey);
        if (current?.settle === settle) {
          this.waiters.delete(ownerKey);
        }
        resolve(outcome);
      };

      const poll = (): void => {
        // Expire stalled active owners FIRST so freed slots promote queued waiters cleanly.
        if (this.admission.expire().length > 0) {
          this.notifyPromoted();
          if (settled) return;
        }
        const check = this.admission.request(ownerKey, bytes);
        if (!check.ok) {
          settle(check);
          return;
        }
        if (check.state === 'active') {
          settle({ ok: true });
          return;
        }
        if (
          this.clock() - enqueuedClockMs > deadlineMs ||
          Date.now() - wallStartMs > deadlineMs
        ) {
          this.admission.release(ownerKey);
          this.notifyPromoted();
          settle(refuse('capacity-exceeded', 'preparation-deadline'));
        }
      };

      timer = setInterval(poll, 10);
      if (typeof timer.unref === 'function') {
        timer.unref();
      }
      this.waiters.set(ownerKey, { bytes, settle });
    });
  }
}

/**
 * FR-013 / FR-035 — verifies real ACP `initialize`-negotiated capabilities, active runner profile,
 * and handoff content integrity before `session/load` or `session/prompt` in `AcpBackedRunner`.
 */
export function verifyNegotiatedHandoffCapabilities(params: {
  readonly negotiated: NegotiatedCapabilities | null;
  readonly representation: DeliveryRepresentation | null;
  readonly activeProfile?: { readonly profileId: string; readonly profileRevision: number } | undefined;
  readonly expectedContentDigest?: string | undefined;
  readonly expectedHandoffId?: string | undefined;
  readonly expectedRepresentationDigest?: string | undefined;
  readonly acpPromptBlocks?: readonly AcpPromptBlock[] | undefined;
  readonly wantsLoadSession: boolean;
  readonly isContinue: boolean;
}):
  | { readonly ok: true; readonly forceFreshSession: boolean; readonly warning?: string }
  | { readonly ok: false; readonly warning: string } {
  const { negotiated, representation } = params;
  if (params.expectedHandoffId !== undefined) {
    if (representation === null) {
      return {
        ok: false,
        warning: 'acp-handoff-dispatch-refused:storage-unavailable:representation-missing'
      };
    }
    if (
      representation.handoffId !== params.expectedHandoffId ||
      (params.expectedRepresentationDigest !== undefined &&
        representation.representationDigest !== params.expectedRepresentationDigest)
    ) {
      return {
        ok: false,
        warning: 'acp-handoff-dispatch-refused:stale-revision:representation-digest'
      };
    }
  }
  if (representation !== null) {
    if (negotiated === null) {
      return { ok: false, warning: 'acp-handoff-dispatch-refused:stale-revision:capabilities-changed' };
    }
    const profileToCheck =
      params.activeProfile !== undefined
        ? {
            profileId: params.activeProfile.profileId,
            profileRevision: params.activeProfile.profileRevision,
            qualifiedContextBytes: 1
          }
        : { profileId: '', profileRevision: -1, qualifiedContextBytes: 1 };
    let contentDigestToCheck = params.expectedContentDigest;
    if (params.acpPromptBlocks !== undefined && params.acpPromptBlocks.length > 0) {
      const renderedBlock =
        params.acpPromptBlocks.length > 1 ? params.acpPromptBlocks[1] : undefined;
      if (
        renderedBlock === undefined ||
        renderedBlock.type !== 'text' ||
        sha256Hex(renderedBlock.text) !== representation.renderedDigest
      ) {
        return { ok: false, warning: 'acp-handoff-dispatch-refused:stale-revision:content-changed' };
      }
      contentDigestToCheck ??= representation.contentDigest;
    }
    const checked = checkDispatch(representation, {
      capabilities: negotiated,
      profile: profileToCheck,
      contentDigest: contentDigestToCheck ?? ''
    });
    if (!checked.ok) {
      return {
        ok: false,
        warning: `acp-handoff-dispatch-refused:${checked.failure}:${checked.detail}`
      };
    }
    if (representation.session === 'fresh' && params.wantsLoadSession) {
      return {
        ok: false,
        warning: 'acp-handoff-dispatch-refused:invalid-policy:session-reuse-not-permitted'
      };
    }
    if (representation.session === 'reuse' && !negotiated.loadSession) {
      return { ok: false, warning: 'acp-handoff-capabilities-changed:session-load-unsupported' };
    }
  }

  const hasEmbedded = params.acpPromptBlocks?.some((b) => b.type === 'embedded-resource') === true;
  if (hasEmbedded && (negotiated === null || !negotiated.embeddedContext)) {
    return { ok: false, warning: 'acp-handoff-capabilities-changed:embedded-context-unsupported' };
  }

  if (params.wantsLoadSession && (negotiated === null || !negotiated.loadSession)) {
    return { ok: false, warning: 'acp-handoff-capabilities-changed:session-load-unsupported' };
  }

  return { ok: true, forceFreshSession: false };
}
