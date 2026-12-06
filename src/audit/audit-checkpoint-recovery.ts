// 250 BUG-002 (FR-016, FR-017, FR-017a; contracts C5, W7, W8) — checkpoint re-anchoring and
// policy-governed automatic loss recovery, extracted from `audit-log-writer.ts` so checkpoint
// recovery coordination stays focused and `audit-log-writer.ts` stays within its LOC budget.
// Zero raw filesystem calls and zero `vscode` imports.
import {
  AUDIT_CHAIN_GENESIS,
  digestOf,
  readChainTail,
  readCutLink,
  verifyAuditChainThrough,
  type ChainCheck
} from './audit-chain';
import {
  type AuditCheckpointPort,
  type CheckpointMode,
  type CheckpointOrigin,
  type CheckpointRead,
  type LossAction
} from './audit-checkpoint';
import {
  CHECKPOINT_REANCHORED_CONDITION,
  HISTORY_MISSING_CAUSE,
  HISTORY_RESET_CONDITION,
  HISTORY_SHORTER_CAUSE,
  INTEGRITY_CONDITION_VERSION,
  autoRecoveryDetail,
  type HistoryLossCode
} from '../contracts/audit-integrity-condition';
import type { SanitizedLogger } from '../lib/logger';
import type { EvidenceHealthReporter } from '../services/evidence-health/evidence-health-monitor';

const AUDIT_LOG_NAME = 'audit.log';

export interface TrackedCheckpointState {
  mode: CheckpointMode;
  position: number;
  origin: CheckpointOrigin;
  establishedAtMs: number;
}

export interface CheckpointRecoveryHost {
  readonly dir: string;
  readonly port: AuditCheckpointPort | undefined;
  readonly logger: SanitizedLogger;
  readonly evidenceHealth: EvidenceHealthReporter | undefined;
  readonly readThroughWalk: (name: string) => Promise<Buffer>;
  readonly readCheckpoint: () => Promise<CheckpointRead>;
  readonly appendBytes: (text: string, durableSync?: boolean) => Promise<void>;
  readonly doWrite: (line: string, durableSync?: boolean) => Promise<void>;
  readonly integrityRow: (previous: string | null, payload: Record<string, unknown>) => string;
  readonly setCheckpointState: (cp: TrackedCheckpointState) => void;
  readonly clearCheckpointWarned: () => void;
  readonly warnCheckpointUnavailable: (cause?: string) => void;
}

export async function publishResetCheckpoint(
  host: Pick<
    CheckpointRecoveryHost,
    'port' | 'evidenceHealth' | 'setCheckpointState' | 'clearCheckpointWarned' | 'warnCheckpointUnavailable'
  >,
  headDigest: string,
  position: number,
  now: number,
  force = false
): Promise<boolean> {
  if (host.port === undefined) return false;
  try {
    await host.port.write(
      {
        version: 1,
        workspaceKey: host.port.key,
        state: 'active',
        origin: 'reset',
        headDigest,
        position,
        establishedAtMs: now,
        updatedAtMs: now
      },
      force ? { force: true } : undefined
    );
  } catch {
    host.setCheckpointState({ mode: 'off', position, origin: 'reset', establishedAtMs: now });
    host.warnCheckpointUnavailable('checkpoint-unavailable');
    return false;
  }
  host.setCheckpointState({ mode: 'track', position, origin: 'reset', establishedAtMs: now });
  host.clearCheckpointWarned();
  host.evidenceHealth?.reportSuccess('auditCheckpoint');
  host.evidenceHealth?.clearAuditIntegrity?.([HISTORY_SHORTER_CAUSE, HISTORY_MISSING_CAUSE]);
  return true;
}

export async function runAutoLossRecovery(
  host: CheckpointRecoveryHost,
  params: {
    readonly action: Extract<LossAction, 'auto-reset' | 'auto-reanchor'>;
    readonly code: HistoryLossCode;
    readonly detail: string;
    readonly priorPosition: number;
    readonly landedDigest: string | null;
    readonly walk: ChainCheck | null;
  }
): Promise<string> {
  const now = Date.now();
  const newPosition =
    params.action === 'auto-reset'
      ? 1
      : (params.walk?.verdict.ok ? params.walk.verdict.positions.tail : 0) + 1;
  const line =
    params.action === 'auto-reset'
      ? host.integrityRow(null, {
          condition: HISTORY_RESET_CONDITION,
          conditionVersion: INTEGRITY_CONDITION_VERSION,
          retiredPosition: params.priorPosition,
          retiredAtMs: now,
          trigger: 'auto'
        })
      : host.integrityRow(params.landedDigest, {
          condition: CHECKPOINT_REANCHORED_CONDITION,
          conditionVersion: INTEGRITY_CONDITION_VERSION,
          priorStatus: 'active',
          priorPosition: params.priorPosition,
          newPosition,
          reanchoredAtMs: now,
          trigger: 'auto'
        });
  await host.doWrite(line, true);
  const newHead = digestOf(line.trimEnd());
  host.logger.warn('audit verification found loss of recorded entries', { reasonCode: params.code });
  host.logger.warn('audit loss auto-recovered', { detail: autoRecoveryDetail(params.code, params.detail) });
  await publishResetCheckpoint(host, newHead, newPosition, now);
  return newHead;
}

export async function executeReanchorCheckpoint(
  host: CheckpointRecoveryHost & {
    readonly onLanded: (newHead: string) => void;
    readonly onWriteFailed: (err: unknown) => void;
  },
  options?: { readonly allowOverwriteUnreadable?: boolean }
): Promise<'reanchored' | 'no-chain' | 'chain-broken' | 'unreadable-refused' | 'unavailable'> {
  if (host.port === undefined) return 'unavailable';
  let walk: ChainCheck | null = null;
  try {
    walk = await verifyAuditChainThrough(host.dir, host.readThroughWalk);
  } catch {
    return 'unavailable';
  }
  if (walk === null) return 'no-chain';
  if (!walk.verdict.ok) return 'chain-broken';
  const current = await host.readCheckpoint();
  if (current.status === 'unreadable') {
    if (current.reason === 'unreachable') {
      host.warnCheckpointUnavailable('unreachable');
      return 'unavailable';
    }
    if (options?.allowOverwriteUnreadable !== true) return 'unreadable-refused';
  }
  const priorPosition =
    current.status === 'active'
      ? current.checkpoint.position
      : current.status === 'retired'
        ? (current.checkpoint.retiredPosition ?? 0)
        : undefined;
  const now = Date.now();
  const newPosition = walk.verdict.positions.tail + 1;
  let newHead: string;
  try {
    const tail = await readChainTail(host.dir, host.readThroughWalk);
    let prevDigest: string | null;
    if (tail === null) {
      prevDigest = (await readCutLink(host.dir, host.readThroughWalk)) ?? AUDIT_CHAIN_GENESIS;
    } else {
      if (!tail.endsWithNewline && tail.file === AUDIT_LOG_NAME) await host.appendBytes('\n');
      prevDigest = tail.digest;
    }
    const line = host.integrityRow(prevDigest, {
      condition: CHECKPOINT_REANCHORED_CONDITION,
      conditionVersion: INTEGRITY_CONDITION_VERSION,
      priorStatus: current.status,
      ...(priorPosition !== undefined ? { priorPosition } : {}),
      newPosition,
      reanchoredAtMs: now,
      trigger: 'operator'
    });
    await host.doWrite(line, true);
    newHead = digestOf(line.trimEnd());
    host.onLanded(newHead);
  } catch (err) {
    host.onWriteFailed(err);
    return 'unavailable';
  }
  const published = await publishResetCheckpoint(
    host,
    newHead,
    newPosition,
    now,
    options?.allowOverwriteUnreadable === true
  );
  if (!published) return 'unavailable';
  host.evidenceHealth?.reportSuccess('audit');
  return 'reanchored';
}
