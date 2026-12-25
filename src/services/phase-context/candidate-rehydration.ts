/**
 * Round 10 (H39) — deterministic post-restart rehydration of settled phase-handoff candidates.
 *
 * Rebuilds `PhaseHandoffCoordinator`'s in-memory candidate list and artifact locations from
 * persisted `ConnectedWorkflowRun.invocations` records plus `.schegent/immutable-results/` and
 * `.schegent/foreach-results/` files (cross-checked against F05 `artifact_lifecycle` SHA-256
 * digests when present, and against filename digest prefixes / contribution artifact refs when
 * `lifecycle === null`) without adding any SQLite schema migration (Hard Rule 7).
 *
 * Lives in a sibling module so `phase-handoff-coordinator.ts` retains its zero-`node:fs`
 * invariant and `< 1,000` LoC budget (Hard Rules 13, 69).
 */
import { createHash } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import * as path from 'node:path';

import type { ArtifactRecord } from '../../contracts/artifact-lifecycle/lifecycle-types';
import {
  PHASE_CONTEXT_CONTRIBUTION_VERSION,
  PHASE_CONTEXT_LIMITS,
  type ArtifactRef,
  type BoundInput,
  type ContributionCandidate,
  type ProducerRef,
  type Refusal,
  type SourceContribution
} from '../../contracts/phase-context/context-policy';
import { isWorkflowNodeTerminalStatus } from '../../contracts/workflow-definitions';
import { openWithinRoot, walkDirectoriesWithinRoot } from '../../lib/safe-open';
import type {
  ConnectedWorkflowRun,
  NodeAttemptRecord,
  WorkflowInvocationFrame
} from '../../state/connected-workflow-run';
import type { ArtifactLifecycleService } from '../artifact-lifecycle';
import { storedManifest } from './acceptance';
import {
  artifactLocationKey,
  clipUtf8Safe,
  inspectDeclaredOutputFiles,
  inspectForEachResultIndexArtifact,
  normalizeHandoffIdentifier,
  normalizeNodePathForHandoff,
  splitSafeRelativePath,
  type StoredArtifactLocation
} from './handoff-delivery-coordinator';
import { readBoundedBytesFromHandle, sanitizePhaseContextToken } from './phase-context-helpers';
import { refuse } from './primitives';
import { buildForEachSourceContribution } from './review-loop-coordinator';
import { parseSourceContribution } from './source-contribution';
import type { DurableHandoffStore } from './sqlite-handoff-store';
import { parseStrictJson, type StrictJsonLimits } from './strict-json';

const REHYDRATE_JSON_LIMITS: StrictJsonLimits = Object.freeze({
  maxBytes: PHASE_CONTEXT_LIMITS.reviewArtifactBytesMax,
  maxDepth: PHASE_CONTEXT_LIMITS.jsonDepthMax,
  maxValues: PHASE_CONTEXT_LIMITS.jsonValuesMax
});

const IMMUTABLE_CONTRIBUTION_RE = /^(?:contribution|legacy-sidecar)-([0-9a-f]{12})\.json$/;
const IMMUTABLE_DECLARED_OUT_RE = /^out-(.+)-([0-9a-f]{12})\.blob$/;
const FOREACH_INDEX_NAME_RE = /^fe-idx-([0-9a-f]{32})\.json$/;

export interface RehydratedAttemptCandidate {
  readonly candidate: ContributionCandidate;
  readonly artifactsByKey: ReadonlyMap<string, StoredArtifactLocation>;
}

export interface RehydrateRunCandidatesInput {
  readonly run: ConnectedWorkflowRun;
  readonly frame: WorkflowInvocationFrame;
  readonly primaryWorkspaceRoot: string;
  readonly resolveExecutionRoot: (runId: string) => string;
  readonly lifecycle: ArtifactLifecycleService | null;
  readonly store: DurableHandoffStore;
  readonly alreadySeenAttemptIds: ReadonlySet<string>;
  readonly excludeAttemptId?: string;
  readonly nextSequence: () => number;
}

export interface RehydrateRunCandidatesResult {
  readonly entries: readonly RehydratedAttemptCandidate[];
  readonly inspectedAttemptIds: readonly string[];
  readonly faultsByNodePath: ReadonlyMap<string, Refusal>;
}

interface SettledAttemptTuple {
  readonly frame: WorkflowInvocationFrame;
  readonly attempt: NodeAttemptRecord;
  readonly producer: ProducerRef;
}

function sha256Hex(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function inScopeFrameIds(
  run: ConnectedWorkflowRun,
  frame: WorkflowInvocationFrame
): readonly string[] {
  const ids: string[] = [];
  const visited = new Set<string>();
  for (
    let cursor: WorkflowInvocationFrame | undefined = frame;
    cursor !== undefined && !visited.has(cursor.invocationId);
    cursor =
      cursor.parentInvocationId !== null ? run.invocations?.[cursor.parentInvocationId] : undefined
  ) {
    visited.add(cursor.invocationId);
    ids.push(cursor.invocationId);
  }
  return ids.sort((a, b) => a.localeCompare(b));
}

function collectMissingSettledAttempts(
  run: ConnectedWorkflowRun,
  targetFrame: WorkflowInvocationFrame,
  alreadySeenAttemptIds: ReadonlySet<string>,
  excludeAttemptId: string | undefined
): readonly SettledAttemptTuple[] {
  const invocations = run.invocations;
  if (invocations === undefined) return [];
  const excludedNorm =
    excludeAttemptId !== undefined
      ? normalizeHandoffIdentifier(excludeAttemptId, 'attempt-1')
      : null;
  const collected: SettledAttemptTuple[] = [];
  for (const frameId of inScopeFrameIds(run, targetFrame)) {
    const frame: WorkflowInvocationFrame | undefined = Object.hasOwn(invocations, frameId)
      ? invocations[frameId]
      : undefined;
    if (frame === undefined) continue;
    const wf = run.frozenClosure?.workflowsById[frame.workflowId];
    const nodeIds = Object.keys(frame.attemptsByNodeId).sort((a, b) => a.localeCompare(b));
    for (const nodeId of nodeIds) {
      const attempts = Object.hasOwn(frame.attemptsByNodeId, nodeId)
        ? frame.attemptsByNodeId[nodeId]!
        : [];
      // Only the latest terminal attempt per (frame, nodeId) represents the node's settled output;
      // earlier failed retries or intermediate ForEach per-item attempts must not create duplicate
      // candidates for the same (nodePath, occurrenceId).
      let latestTerminal: NodeAttemptRecord | undefined;
      for (let i = attempts.length - 1; i >= 0; i -= 1) {
        const candidate = attempts.at(i);
        if (candidate !== undefined && isWorkflowNodeTerminalStatus(candidate.status)) {
          latestTerminal = candidate;
          break;
        }
      }
      if (latestTerminal === undefined) continue;
      if (latestTerminal.nodeKind === 'workflow') {
        const node = wf?.nodes.find((n) => n.nodeId === nodeId);
        if (
          node?.control?.kind !== 'for-each' ||
          (!Object.hasOwn(latestTerminal.declaredOutputs, 'resultIndex') &&
            !Object.hasOwn(latestTerminal.declaredOutputs, 'resultIndexArtifact'))
        ) {
          continue;
        }
      }
      const producer: ProducerRef = Object.freeze({
        nodePath: normalizeNodePathForHandoff(latestTerminal.nodePath),
        occurrenceId: normalizeHandoffIdentifier(frame.invocationId, 'occ-1'),
        attemptId: normalizeHandoffIdentifier(latestTerminal.attemptId, 'attempt-1')
      });
      if (alreadySeenAttemptIds.has(producer.attemptId)) continue;
      if (excludedNorm !== null && producer.attemptId === excludedNorm) continue;
      collected.push({ frame, attempt: latestTerminal, producer });
    }
  }
  collected.sort((a, b) => {
    const compA = a.attempt.completedAt ?? Number.MAX_SAFE_INTEGER;
    const compB = b.attempt.completedAt ?? Number.MAX_SAFE_INTEGER;
    if (compA !== compB) return compA - compB;
    if (a.attempt.startedAt !== b.attempt.startedAt) return a.attempt.startedAt - b.attempt.startedAt;
    const invCmp = a.frame.invocationId.localeCompare(b.frame.invocationId);
    if (invCmp !== 0) return invCmp;
    return a.producer.attemptId.localeCompare(b.producer.attemptId);
  });
  return collected;
}

/** Fast synchronous check so live transitions with all candidates in memory skip async hydration. */
export function hasUnseenSettledAttempts(
  run: ConnectedWorkflowRun,
  frame: WorkflowInvocationFrame,
  alreadySeenAttemptIds: ReadonlySet<string>,
  excludeAttemptId?: string
): boolean {
  return collectMissingSettledAttempts(run, frame, alreadySeenAttemptIds, excludeAttemptId).length > 0;
}

async function listContainedDirNames(
  root: string,
  dirSegments: readonly string[]
): Promise<{ readonly ok: true; readonly names: readonly string[] } | { readonly ok: false; readonly refusal: Refusal }> {
  const walked = await walkDirectoriesWithinRoot(root, dirSegments);
  if (walked.outcome === 'refused') {
    if (walked.reason === 'io-failed' && walked.errno === 'ENOENT') {
      return { ok: true, names: [] };
    }
    return { ok: false, refusal: refuse('required-context-unavailable', 'immutable-dir-unreadable') };
  }
  try {
    const entries = await readdir(walked.directory);
    return { ok: true, names: entries.sort((a, b) => a.localeCompare(b)) };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { ok: true, names: [] };
    return { ok: false, refusal: refuse('storage-unavailable', 'immutable-dir-read-failed') };
  }
}

async function readContainedBytes(
  root: string,
  segments: readonly string[],
  maxBytes: number
): Promise<{ readonly kind: 'ok'; readonly bytes: Buffer } | { readonly kind: 'missing' } | { readonly kind: 'error' }> {
  const opened = await openWithinRoot(root, segments, { flags: 'r' });
  if (opened.outcome === 'refused') {
    return opened.reason === 'io-failed' && opened.errno === 'ENOENT'
      ? { kind: 'missing' }
      : { kind: 'error' };
  }
  try {
    const readRes = await readBoundedBytesFromHandle(opened.handle, maxBytes);
    return readRes.ok ? { kind: 'ok', bytes: readRes.bytes } : { kind: 'error' };
  } catch {
    return { kind: 'error' };
  } finally {
    await opened.handle.close().catch(() => undefined);
  }
}

function listAttemptLifecycleRecords(
  lifecycle: ArtifactLifecycleService | null,
  runId: string,
  attempt: NodeAttemptRecord,
  producer: ProducerRef
): readonly ArtifactRecord[] {
  if (lifecycle === null) return [];
  const normalizedRunId = normalizeHandoffIdentifier(runId, 'run-1');
  const runIds = normalizedRunId === runId ? [runId] : [runId, normalizedRunId];
  const attemptIds =
    producer.attemptId === attempt.attemptId
      ? [attempt.attemptId]
      : [attempt.attemptId, producer.attemptId];
  return lifecycle.listArtifactsForAttempt(runIds, attemptIds);
}

function storeHadContributionForAttempt(
  store: DurableHandoffStore,
  runId: string,
  attemptId: string
): boolean {
  for (const id of store.listHandoffIdsForRun(runId)) {
    let record;
    try {
      record = store.load(id);
    } catch {
      continue;
    }
    if (record === null) continue;
    for (const rev of record.revisions) {
      const manifest = storedManifest(rev);
      if (manifest === null) continue;
      for (const src of manifest.sources) {
        if (src.producer.attemptId !== attemptId) continue;
        if (
          src.artifacts.some(
            (a) => a.artifactId.startsWith('res-contribution-') || a.artifactId.startsWith('res-legacy-sidecar-')
          )
        ) {
          return true;
        }
      }
    }
  }
  return false;
}

async function verifyArtifactRecordOnDisk(
  record: ArtifactRecord,
  primaryWorkspaceRoot: string,
  candidateDirs: readonly (readonly string[])[],
  fallbackRelSegments: readonly string[] | null
): Promise<
  | { readonly ok: true; readonly bytes: Buffer; readonly segments: readonly string[]; readonly digestHex: string }
  | { readonly ok: false; readonly refusal: Refusal }
> {
  const leaf = record.displayName.trim();
  const segmentsToTry: (readonly string[])[] = [];
  if (/^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/.test(leaf) && !leaf.includes('..')) {
    for (const dir of candidateDirs) {
      segmentsToTry.push([...dir, leaf]);
    }
  }
  if (fallbackRelSegments !== null) {
    segmentsToTry.push(fallbackRelSegments);
  }
  for (const segs of segmentsToTry) {
    const read = await readContainedBytes(
      primaryWorkspaceRoot,
      segs,
      PHASE_CONTEXT_LIMITS.materializedFileBytesMax
    );
    if (read.kind === 'missing') continue;
    if (read.kind === 'error') {
      return { ok: false, refusal: refuse('required-context-unavailable', 'source-open-refused') };
    }
    const actualDigest = sha256Hex(read.bytes);
    if (
      read.bytes.byteLength !== record.byteSize ||
      (record.digest !== null && actualDigest !== record.digest.value)
    ) {
      return { ok: false, refusal: refuse('required-context-unavailable', 'source-digest-mismatch') };
    }
    return { ok: true, bytes: read.bytes, segments: segs, digestHex: actualDigest };
  }
  return { ok: false, refusal: refuse('required-context-unavailable', 'source-contribution-missing') };
}

async function rehydrateDeclaredOutputs(params: {
  readonly runId: string;
  readonly attempt: NodeAttemptRecord;
  readonly producer: ProducerRef;
  readonly primaryWorkspaceRoot: string;
  readonly executionRoot: string;
  readonly immDirSegments: readonly string[];
  readonly immDirNames: readonly string[];
  readonly lifecycleRecords: readonly ArtifactRecord[];
  readonly skipPortId?: string;
}): Promise<
  | { readonly ok: true; readonly refs: readonly ArtifactRef[]; readonly locations: ReadonlyMap<string, StoredArtifactLocation> }
  | { readonly ok: false; readonly refusal: Refusal }
> {
  const refs: ArtifactRef[] = [];
  const locations = new Map<string, StoredArtifactLocation>();
  const lifecycleById = new Map(params.lifecycleRecords.map((r) => [r.artifactId, r]));

  for (const [portId, portVal] of Object.entries(params.attempt.declaredOutputs)) {
    if (portId === params.skipPortId) continue;
    if (portVal.type !== 'file' && portVal.type !== 'local-file') continue;
    const origSegments = splitSafeRelativePath(portVal.value);
    const portPrefix = `out-${sanitizePhaseContextToken(portId, 'file')}-`;

    // Check F05 lifecycle records first for an exact immutable digest for this port.
    const portLifecycleRec = params.lifecycleRecords.find(
      (r) => r.artifactId.startsWith(`out-${portId}-`) || r.displayName.startsWith(portPrefix)
    );
    if (portLifecycleRec !== undefined) {
      const verified = await verifyArtifactRecordOnDisk(
        portLifecycleRec,
        params.primaryWorkspaceRoot,
        [params.immDirSegments],
        origSegments
      );
      if (!verified.ok) return verified;
      const isSmallText =
        verified.bytes.byteLength <= PHASE_CONTEXT_LIMITS.embedBytesMax && !verified.bytes.includes(0);
      const ref: ArtifactRef = Object.freeze({
        artifactId: portLifecycleRec.artifactId,
        immutableVersion: `v1-${verified.digestHex.slice(0, 12)}`,
        digestHex: verified.digestHex,
        byteSize: verified.bytes.byteLength,
        kind: isSmallText ? 'text' : 'binary'
      });
      refs.push(ref);
      locations.set(artifactLocationKey(ref.artifactId, ref.immutableVersion), {
        ref,
        sourceRoot: params.primaryWorkspaceRoot,
        sourceSegments: verified.segments,
        inlineText: isSmallText ? verified.bytes.toString('utf8') : null
      });
      if (refs.length >= PHASE_CONTEXT_LIMITS.artifactReferencesMax) break;
      continue;
    }

    // No F05 record (e.g. lifecycle === null): inspect immutable snapshot in `.schegent/immutable-results/<alias>/`
    // and verify the file's SHA-256 against the `<12hex>` embedded in its filename!
    const immMatch = params.immDirNames.find((name) => {
      const m = IMMUTABLE_DECLARED_OUT_RE.exec(name);
      return m !== null && name.startsWith(portPrefix);
    });
    if (immMatch !== undefined) {
      const m = IMMUTABLE_DECLARED_OUT_RE.exec(immMatch)!;
      const expectedHex12 = m[2]!;
      const segs = [...params.immDirSegments, immMatch] as const;
      const read = await readContainedBytes(
        params.primaryWorkspaceRoot,
        segs,
        PHASE_CONTEXT_LIMITS.materializedFileBytesMax
      );
      if (read.kind !== 'ok') {
        return { ok: false, refusal: refuse('required-context-unavailable', 'source-open-refused') };
      }
      const actualDigest = sha256Hex(read.bytes);
      if (!actualDigest.startsWith(expectedHex12)) {
        return { ok: false, refusal: refuse('required-context-unavailable', 'source-digest-mismatch') };
      }
      const artifactId = normalizeHandoffIdentifier(
        `out-${portId}-${actualDigest.slice(0, 8)}`,
        'out-file'
      );
      const meta = lifecycleById.get(artifactId);
      if (
        meta !== undefined &&
        (meta.byteSize !== read.bytes.byteLength ||
          (meta.digest !== null && meta.digest.value !== actualDigest))
      ) {
        return { ok: false, refusal: refuse('required-context-unavailable', 'source-digest-mismatch') };
      }
      const isSmallText =
        read.bytes.byteLength <= PHASE_CONTEXT_LIMITS.embedBytesMax && !read.bytes.includes(0);
      const ref: ArtifactRef = Object.freeze({
        artifactId,
        immutableVersion: `v1-${actualDigest.slice(0, 12)}`,
        digestHex: actualDigest,
        byteSize: read.bytes.byteLength,
        kind: isSmallText ? 'text' : 'binary'
      });
      refs.push(ref);
      locations.set(artifactLocationKey(ref.artifactId, ref.immutableVersion), {
        ref,
        sourceRoot: params.primaryWorkspaceRoot,
        sourceSegments: segs,
        inlineText: isSmallText ? read.bytes.toString('utf8') : null
      });
      if (refs.length >= PHASE_CONTEXT_LIMITS.artifactReferencesMax) break;
      continue;
    }

    // Fallback: declared output file that was never snapshotted (e.g. primary-root pre-existing file).
    if (origSegments !== null) {
      const roots =
        path.resolve(params.executionRoot) === path.resolve(params.primaryWorkspaceRoot)
          ? [params.primaryWorkspaceRoot]
          : [params.primaryWorkspaceRoot, params.executionRoot];
      for (const root of roots) {
        const read = await readContainedBytes(
          root,
          origSegments,
          PHASE_CONTEXT_LIMITS.materializedFileBytesMax
        );
        if (read.kind !== 'ok') continue;
        const actualDigest = sha256Hex(read.bytes);
        const artifactId = normalizeHandoffIdentifier(
          `out-${portId}-${actualDigest.slice(0, 8)}`,
          'out-file'
        );
        const isSmallText =
          read.bytes.byteLength <= PHASE_CONTEXT_LIMITS.embedBytesMax && !read.bytes.includes(0);
        const ref: ArtifactRef = Object.freeze({
          artifactId,
          immutableVersion: `v1-${actualDigest.slice(0, 12)}`,
          digestHex: actualDigest,
          byteSize: read.bytes.byteLength,
          kind: isSmallText ? 'text' : 'binary'
        });
        refs.push(ref);
        locations.set(artifactLocationKey(ref.artifactId, ref.immutableVersion), {
          ref,
          sourceRoot: root,
          sourceSegments: origSegments,
          inlineText: isSmallText ? read.bytes.toString('utf8') : null
        });
        break;
      }
      if (refs.length >= PHASE_CONTEXT_LIMITS.artifactReferencesMax) break;
    }
  }
  return { ok: true, refs, locations };
}

async function rehydrateForEachAttempt(params: {
  readonly run: ConnectedWorkflowRun;
  readonly tuple: SettledAttemptTuple;
  readonly primaryWorkspaceRoot: string;
  readonly executionRoot: string;
  readonly lifecycleRecords: readonly ArtifactRecord[];
  readonly immDirSegments: readonly string[];
  readonly immDirNames: readonly string[];
}): Promise<
  | { readonly ok: true; readonly candidate: SourceContribution; readonly locations: ReadonlyMap<string, StoredArtifactLocation> }
  | { readonly ok: false; readonly refusal: Refusal }
  | { readonly ok: 'skip' }
> {
  const { run, tuple } = params;
  const wf = run.frozenClosure?.workflowsById[tuple.frame.workflowId];
  const node = wf?.nodes.find((n) => n.nodeId === tuple.attempt.nodeId);
  if (node?.control?.kind !== 'for-each') return { ok: 'skip' };

  const declared = tuple.attempt.declaredOutputs;
  const indexPort = Object.hasOwn(declared, 'resultIndex') ? declared['resultIndex'] : undefined;
  const artifactPort = Object.hasOwn(declared, 'resultIndexArtifact')
    ? declared['resultIndexArtifact']
    : undefined;
  let relSegments: readonly string[] | null =
    artifactPort !== undefined && (artifactPort.type === 'file' || artifactPort.type === 'local-file')
      ? splitSafeRelativePath(artifactPort.value)
      : null;
  if (relSegments === null && indexPort !== undefined && indexPort.value.length > 0) {
    const digest = createHash('sha256').update(indexPort.value, 'utf8').digest('hex');
    relSegments = ['.schegent', 'foreach-results', `fe-idx-${digest.slice(0, 32)}.json`];
  }

  let indexRef: ArtifactRef | null = null;
  let indexLocation: StoredArtifactLocation | null = null;
  let summaryLine = 'foreach-ordered-result-index:empty';
  const feLifecycleRec = params.lifecycleRecords.find((r) => r.artifactId.startsWith('foreach-idx-'));

  if (feLifecycleRec !== undefined) {
    const verified = await verifyArtifactRecordOnDisk(
      feLifecycleRec,
      params.primaryWorkspaceRoot,
      [['.schegent', 'foreach-results']],
      relSegments
    );
    if (!verified.ok) return verified;
    const text = verified.bytes.toString('utf8');
    indexRef = Object.freeze({
      artifactId: feLifecycleRec.artifactId,
      immutableVersion: `v1-${verified.digestHex.slice(0, 16)}`,
      digestHex: verified.digestHex,
      byteSize: verified.bytes.byteLength,
      kind: 'text'
    });
    indexLocation = Object.freeze({
      ref: indexRef,
      sourceRoot: params.primaryWorkspaceRoot,
      sourceSegments: verified.segments,
      inlineText: verified.bytes.byteLength <= PHASE_CONTEXT_LIMITS.embedBytesMax ? text : null
    });
    summaryLine = formatForEachSummary(indexRef.artifactId, text, verified.bytes.byteLength);
  } else if (relSegments !== null) {
    const read = await readContainedBytes(
      params.primaryWorkspaceRoot,
      relSegments,
      PHASE_CONTEXT_LIMITS.materializedFileBytesMax
    );
    if (read.kind !== 'ok') {
      return { ok: false, refusal: refuse('required-context-unavailable', 'source-contribution-missing') };
    }
    const actualDigest = sha256Hex(read.bytes);
    const leafName = relSegments[relSegments.length - 1] ?? '';
    const feMatch = FOREACH_INDEX_NAME_RE.exec(leafName);
    if (feMatch !== null && !actualDigest.startsWith(feMatch[1]!)) {
      return { ok: false, refusal: refuse('required-context-unavailable', 'source-digest-mismatch') };
    }
    const artifactId = normalizeHandoffIdentifier(`foreach-idx-${actualDigest.slice(0, 12)}`, 'foreach-idx');
    const text = read.bytes.toString('utf8');
    indexRef = Object.freeze({
      artifactId,
      immutableVersion: `v1-${actualDigest.slice(0, 16)}`,
      digestHex: actualDigest,
      byteSize: read.bytes.byteLength,
      kind: 'text'
    });
    indexLocation = Object.freeze({
      ref: indexRef,
      sourceRoot: params.primaryWorkspaceRoot,
      sourceSegments: relSegments,
      inlineText: read.bytes.byteLength <= PHASE_CONTEXT_LIMITS.embedBytesMax ? text : null
    });
    summaryLine = formatForEachSummary(artifactId, text, read.bytes.byteLength);
  }

  const extraFiles = await rehydrateDeclaredOutputs({
    runId: run.connectedRunId,
    attempt: tuple.attempt,
    producer: tuple.producer,
    primaryWorkspaceRoot: params.primaryWorkspaceRoot,
    executionRoot: params.executionRoot,
    immDirSegments: params.immDirSegments,
    immDirNames: params.immDirNames,
    lifecycleRecords: params.lifecycleRecords,
    skipPortId: 'resultIndexArtifact'
  });
  if (!extraFiles.ok) return extraFiles;

  const locations = new Map<string, StoredArtifactLocation>(extraFiles.locations);
  if (indexRef !== null && indexLocation !== null) {
    locations.set(artifactLocationKey(indexRef.artifactId, indexRef.immutableVersion), indexLocation);
  }
  const checked = buildForEachSourceContribution({
    producer: tuple.producer,
    completed: tuple.attempt.status === 'completed',
    summaryLine,
    indexRef,
    extraRefs: extraFiles.refs
  });
  if (!checked.ok) return { ok: false, refusal: checked };
  return { ok: true, candidate: checked.contribution, locations };
}

function formatForEachSummary(artifactId: string, text: string, byteLength: number): string {
  let summaryLine = `foreach-result-index:ref=${artifactId};bytes=${byteLength}`;
  try {
    const parsed = JSON.parse(text) as {
      readonly itemCount?: unknown;
      readonly errorCount?: unknown;
      readonly hasErrors?: unknown;
    };
    if (typeof parsed.itemCount === 'number' && typeof parsed.errorCount === 'number') {
      summaryLine = `foreach-result-index:ref=${artifactId};items=${parsed.itemCount};errors=${parsed.errorCount};hasErrors=${String(parsed.hasErrors === true)};bytes=${byteLength}`;
    }
  } catch {
    // Keep bounded metadata-only summary on unparseable JSON.
  }
  return clipUtf8Safe(summaryLine, PHASE_CONTEXT_LIMITS.textEntryBytesMax);
}

async function rehydratePhaseAttempt(params: {
  readonly run: ConnectedWorkflowRun;
  readonly tuple: SettledAttemptTuple;
  readonly primaryWorkspaceRoot: string;
  readonly executionRoot: string;
  readonly lifecycleRecords: readonly ArtifactRecord[];
  readonly immDirSegments: readonly string[];
  readonly immDirNames: readonly string[];
  readonly store: DurableHandoffStore;
}): Promise<
  | { readonly ok: true; readonly candidate: SourceContribution; readonly locations: ReadonlyMap<string, StoredArtifactLocation> }
  | { readonly ok: false; readonly refusal: Refusal }
> {
  const { run, tuple, immDirSegments, immDirNames, lifecycleRecords } = params;
  const attemptAlias = sanitizePhaseContextToken(tuple.producer.attemptId, 'attempt');
  const contribId = `res-contribution-${attemptAlias}`.slice(0, 120);
  const legacyId = `res-legacy-sidecar-${attemptAlias}`.slice(0, 120);
  const contribLifecycleRec =
    lifecycleRecords.find((r) => r.artifactId === contribId) ??
    lifecycleRecords.find((r) => r.artifactId === legacyId);

  let parsedContribution: SourceContribution | null = null;
  let capturedContribLocation: { readonly ref: ArtifactRef; readonly loc: StoredArtifactLocation } | null = null;

  if (contribLifecycleRec !== undefined) {
    const verified = await verifyArtifactRecordOnDisk(
      contribLifecycleRec,
      params.primaryWorkspaceRoot,
      [immDirSegments],
      null
    );
    if (!verified.ok) return verified;
    const text = verified.bytes.toString('utf8');
    const jsonParsed = parseStrictJson(text, REHYDRATE_JSON_LIMITS);
    if (!jsonParsed.ok) {
      return { ok: false, refusal: refuse('invalid-source', 'source-contribution-corrupt') };
    }
    const checked = parseSourceContribution(jsonParsed.value, tuple.producer);
    if (!checked.ok) return { ok: false, refusal: checked };
    parsedContribution = checked.contribution;
    const ref: ArtifactRef = Object.freeze({
      artifactId: contribLifecycleRec.artifactId,
      immutableVersion: `v1-${verified.digestHex.slice(0, 16)}`,
      digestHex: verified.digestHex,
      byteSize: verified.bytes.byteLength,
      kind: 'text'
    });
    capturedContribLocation = {
      ref,
      loc: {
        ref,
        sourceRoot: params.primaryWorkspaceRoot,
        sourceSegments: verified.segments,
        inlineText: verified.bytes.byteLength <= PHASE_CONTEXT_LIMITS.embedBytesMax ? text : null
      }
    };
  } else {
    const diskContribName = immDirNames.find((name) => IMMUTABLE_CONTRIBUTION_RE.test(name));
    if (diskContribName !== undefined) {
      const m = IMMUTABLE_CONTRIBUTION_RE.exec(diskContribName)!;
      const expectedHex12 = m[1]!;
      const segs = [...immDirSegments, diskContribName] as const;
      const read = await readContainedBytes(
        params.primaryWorkspaceRoot,
        segs,
        PHASE_CONTEXT_LIMITS.reviewArtifactBytesMax
      );
      if (read.kind !== 'ok') {
        return { ok: false, refusal: refuse('required-context-unavailable', 'source-open-refused') };
      }
      const actualDigest = sha256Hex(read.bytes);
      if (!actualDigest.startsWith(expectedHex12)) {
        return { ok: false, refusal: refuse('required-context-unavailable', 'source-digest-mismatch') };
      }
      const text = read.bytes.toString('utf8');
      const jsonParsed = parseStrictJson(text, REHYDRATE_JSON_LIMITS);
      if (!jsonParsed.ok) {
        return { ok: false, refusal: refuse('invalid-source', 'source-contribution-corrupt') };
      }
      const checked = parseSourceContribution(jsonParsed.value, tuple.producer);
      if (!checked.ok) return { ok: false, refusal: checked };
      parsedContribution = checked.contribution;
      const artifactId = diskContribName.startsWith('legacy-sidecar-') ? legacyId : contribId;
      const ref: ArtifactRef = Object.freeze({
        artifactId,
        immutableVersion: `v1-${actualDigest.slice(0, 16)}`,
        digestHex: actualDigest,
        byteSize: read.bytes.byteLength,
        kind: 'text'
      });
      capturedContribLocation = {
        ref,
        loc: {
          ref,
          sourceRoot: params.primaryWorkspaceRoot,
          sourceSegments: segs,
          inlineText: read.bytes.byteLength <= PHASE_CONTEXT_LIMITS.embedBytesMax ? text : null
        }
      };
    } else if (storeHadContributionForAttempt(params.store, run.connectedRunId, tuple.producer.attemptId)) {
      return { ok: false, refusal: refuse('required-context-unavailable', 'source-contribution-missing') };
    }
  }

  const declaredFiles = await rehydrateDeclaredOutputs({
    runId: run.connectedRunId,
    attempt: tuple.attempt,
    producer: tuple.producer,
    primaryWorkspaceRoot: params.primaryWorkspaceRoot,
    executionRoot: params.executionRoot,
    immDirSegments,
    immDirNames,
    lifecycleRecords
  });
  if (!declaredFiles.ok) return declaredFiles;

  const locations = new Map<string, StoredArtifactLocation>(declaredFiles.locations);
  if (capturedContribLocation !== null) {
    locations.set(
      artifactLocationKey(
        capturedContribLocation.ref.artifactId,
        capturedContribLocation.ref.immutableVersion
      ),
      capturedContribLocation.loc
    );
  }

  if (parsedContribution !== null) {
    const existingIds = new Set(parsedContribution.artifacts.map((a) => a.artifactId));
    const mergedArtifacts = [
      ...parsedContribution.artifacts,
      ...declaredFiles.refs.filter((r) => !existingIds.has(r.artifactId))
    ].slice(0, PHASE_CONTEXT_LIMITS.artifactReferencesMax);
    const mergedCheck = parseSourceContribution(
      { ...parsedContribution, artifacts: mergedArtifacts },
      tuple.producer
    );
    return {
      ok: true,
      candidate: mergedCheck.ok ? mergedCheck.contribution : parsedContribution,
      locations
    };
  }

  const outcomeLines = Object.entries(tuple.attempt.declaredOutputs)
    .slice(0, PHASE_CONTEXT_LIMITS.collectionEntriesMax)
    .map(([k, v]) => clipUtf8Safe(`${k}:${v.value}`, PHASE_CONTEXT_LIMITS.textEntryBytesMax));
  const fallbackContribution: SourceContribution = {
    schemaVersion: PHASE_CONTEXT_CONTRIBUTION_VERSION,
    producer: tuple.producer,
    coverage: tuple.attempt.status === 'completed' ? 'complete' : 'unavailable',
    outcomes: outcomeLines.length > 0 ? outcomeLines : [`phase-status:${tuple.attempt.status}`],
    decisions: [],
    constraints: [],
    unresolvedIssues: [],
    summary: null,
    artifacts: declaredFiles.refs
  };
  const checked = parseSourceContribution(fallbackContribution, tuple.producer);
  if (!checked.ok) return { ok: false, refusal: checked };
  return { ok: true, candidate: checked.contribution, locations };
}

export async function rehydrateRunCandidates(
  input: RehydrateRunCandidatesInput
): Promise<RehydrateRunCandidatesResult> {
  const missing = collectMissingSettledAttempts(
    input.run,
    input.frame,
    input.alreadySeenAttemptIds,
    input.excludeAttemptId
  );
  if (missing.length === 0) {
    return { entries: [], inspectedAttemptIds: [], faultsByNodePath: new Map() };
  }

  const runId = input.run.connectedRunId;
  const executionRoot = input.resolveExecutionRoot(runId);
  const entries: RehydratedAttemptCandidate[] = [];
  const inspectedAttemptIds: string[] = [];
  const faultsByNodePath = new Map<string, Refusal>();

  for (const tuple of missing) {
    inspectedAttemptIds.push(tuple.producer.attemptId);
    const attemptAlias = sanitizePhaseContextToken(tuple.producer.attemptId, 'attempt');
    const immDirSegments = ['.schegent', 'immutable-results', attemptAlias] as const;
    const listed = await listContainedDirNames(input.primaryWorkspaceRoot, immDirSegments);
    if (!listed.ok) {
      faultsByNodePath.set(tuple.producer.nodePath, listed.refusal);
      continue;
    }
    const lifecycleRecords = listAttemptLifecycleRecords(
      input.lifecycle,
      runId,
      tuple.attempt,
      tuple.producer
    );

    if (tuple.attempt.nodeKind === 'workflow') {
      const fe = await rehydrateForEachAttempt({
        run: input.run,
        tuple,
        primaryWorkspaceRoot: input.primaryWorkspaceRoot,
        executionRoot,
        lifecycleRecords,
        immDirSegments,
        immDirNames: listed.names
      });
      if (fe.ok === 'skip') continue;
      if (!fe.ok) {
        faultsByNodePath.set(tuple.producer.nodePath, fe.refusal);
        continue;
      }
      entries.push({
        candidate: {
          acceptedFrom: tuple.producer,
          acceptedSequence: input.nextSequence(),
          contribution: fe.candidate
        },
        artifactsByKey: fe.locations
      });
      continue;
    }

    const phaseRes = await rehydratePhaseAttempt({
      run: input.run,
      tuple,
      primaryWorkspaceRoot: input.primaryWorkspaceRoot,
      executionRoot,
      lifecycleRecords,
      immDirSegments,
      immDirNames: listed.names,
      store: input.store
    });
    if (!phaseRes.ok) {
      faultsByNodePath.set(tuple.producer.nodePath, phaseRes.refusal);
      continue;
    }
    entries.push({
      candidate: {
        acceptedFrom: tuple.producer,
        acceptedSequence: input.nextSequence(),
        contribution: phaseRes.candidate
      },
      artifactsByKey: phaseRes.locations
    });
  }

  return { entries, inspectedAttemptIds, faultsByNodePath };
}

/**
 * Returns the first rehydration refusal (missing contribution or tampered artifact) affecting any
 * required source (bound input or `required: true` selector) of a transition handoff.
 */
export function findRequiredRehydrationFault(
  faultsByNodePath: ReadonlyMap<string, Refusal> | undefined,
  boundInputs: readonly BoundInput[],
  normalizedPolicy: { readonly selectors: readonly { readonly sourceNodePath: string; readonly required: boolean }[] }
): Refusal | null {
  if (faultsByNodePath === undefined || faultsByNodePath.size === 0) return null;
  for (const bound of boundInputs) {
    const fault = faultsByNodePath.get(bound.sourceNodePath);
    if (fault !== undefined) return fault;
  }
  for (const sel of normalizedPolicy.selectors) {
    if (!sel.required) continue;
    const fault = faultsByNodePath.get(sel.sourceNodePath);
    if (fault !== undefined) return fault;
  }
  return null;
}

/** Captures a live ForEach workflow node's ordered result index & declared outputs as a handoff candidate. */
export async function captureForEachAttemptCandidate(params: {
  readonly run: ConnectedWorkflowRun;
  readonly frame: WorkflowInvocationFrame;
  readonly attempt: NodeAttemptRecord;
  readonly producer: ProducerRef;
  readonly executionRoot: string;
  readonly primaryWorkspaceRoot: string;
  readonly lifecycle: ArtifactLifecycleService | null;
}): Promise<
  | { readonly ok: true; readonly skipped: true }
  | {
      readonly ok: true;
      readonly skipped: false;
      readonly contribution: SourceContribution;
      readonly locations: ReadonlyMap<string, StoredArtifactLocation>;
    }
  | Refusal
> {
  const wf = params.run.frozenClosure?.workflowsById[params.frame.workflowId];
  const node = wf?.nodes.find((n) => n.nodeId === params.attempt.nodeId);
  if (node?.control?.kind !== 'for-each') return { ok: true, skipped: true };

  const runId = params.run.connectedRunId;
  const forEachIdx = await inspectForEachResultIndexArtifact({
    executionRoot: params.executionRoot,
    primaryWorkspaceRoot: params.primaryWorkspaceRoot,
    runId,
    attemptId: params.producer.attemptId,
    declaredOutputs: params.attempt.declaredOutputs,
    lifecycle: params.lifecycle
  });
  if (!forEachIdx.ok) return forEachIdx;

  const nonIndexOutputs: Record<string, typeof params.attempt.declaredOutputs[string]> = {};
  for (const [portId, portVal] of Object.entries(params.attempt.declaredOutputs)) {
    if (portId === 'resultIndexArtifact') continue;
    nonIndexOutputs[portId] = portVal;
  }
  const extraFiles = await inspectDeclaredOutputFiles({
    executionRoot: params.executionRoot,
    primaryWorkspaceRoot: params.primaryWorkspaceRoot,
    runId,
    attemptId: params.producer.attemptId,
    declaredOutputs: nonIndexOutputs,
    lifecycle: params.lifecycle
  });
  if (!extraFiles.ok) return extraFiles;

  const locations = new Map<string, StoredArtifactLocation>(extraFiles.locations);
  if (forEachIdx.ref !== null && forEachIdx.location !== null) {
    locations.set(
      artifactLocationKey(forEachIdx.ref.artifactId, forEachIdx.ref.immutableVersion),
      forEachIdx.location
    );
  }
  const checked = buildForEachSourceContribution({
    producer: params.producer,
    completed: params.attempt.status === 'completed',
    summaryLine: forEachIdx.summaryLine,
    indexRef: forEachIdx.ref,
    extraRefs: extraFiles.refs
  });
  if (!checked.ok) return checked;
  return { ok: true, skipped: false, contribution: checked.contribution, locations };
}
