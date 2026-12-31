import type { CommandAckMessage, HostMessage } from './messages';
import { CMD_ACK, STATE_SNAPSHOT } from './messages';
import type { SnapshotSyncMeta } from '../../../src/contracts/snapshot-bounds.js';
import { getHostTransport } from './host-transport';
import { reconcileSnapshotMessage } from './snapshot-merge';
import { IDLE_DELAYED_RETRY, IDLE_GENERAL_SETTINGS, IDLE_QUEUE_SETTINGS } from './snapshot-types';
import { defaultQueueRuntime, findQueueRuntime, isWorkingARun } from './queue-runtime-view';
import type {
  AuditTailEntry,
  CliMonitorState,
  DebugLogEntry,
  DelayedRetryState,
  GeneralSettings,
  QueueSettingsProjection,
  HistoryEntry,
  LiveActivity,
  PhaseName,
  PhaseTile,
  QueueProjection,
  QueueRuntime,
  QueueSummary,
  QueueItem,
  WorkflowSnapshot,
  WorkflowStatus
} from './snapshot-types';

export interface AckResult {
  readonly status: 'accepted' | 'rejected';
  readonly reason?: string;
  // FR-R3-154 (T1646) — which of the host's four words this ACK carries, when
  // the answering command has one. Optional on the wire and optional here: the
  // five lifecycle commands populate it, every other command leaves it absent,
  // and `status` stays the field every existing consumer reads. A listener that
  // wants the distinction between "refused" and "already in that state" reads
  // this; one that only needs pass/fail ignores it and is unaffected.
  readonly outcome?: CommandAckMessage['outcome'];
  // Feature 020 — optional typed payload from the read-only phase-log
  // IPC surface (see webview-ui/src/lib/phase-log-ipc.ts for the
  // canonical caller). Helpers that don't need it can ignore it.
  //
  // Feature 095 (T008) — corrected. This said "mutating commands MUST leave
  // this field absent", which was already untrue when it was written: a
  // two-phase mutating command populates `result` on the *refusal* that asks
  // for confirmation, carrying the impact the prompt has to state.
  // `CMD_DELETE_QUEUE` does exactly that (see queue-control-ipc.ts). The rule
  // that does hold is narrower — no mutating command returns a success value
  // here; an accepted mutation is observed through the next snapshot.
  readonly result?: unknown;
}

export type AckListener = (ack: AckResult) => void;

/**
 * Review gap GC-16 — a snapshot the view could not read. The view keeps its last readable state
 * (or "Connecting"), and a surface shows this so the operator knows that state is stale.
 */
export interface IncompatibleSnapshot {
  readonly reason: 'unknown-schema' | 'malformed-queues';
  /** The version the host sent, as bounded text; `null` when the version was not the problem. */
  readonly schemaVersion: string | null;
}

/** Long enough for any real version, short enough that a hostile value cannot fill the notice. */
const SCHEMA_VERSION_DISPLAY_MAX = 32;

function displayVersion(value: unknown): string {
  return String(value).slice(0, SCHEMA_VERSION_DISPLAY_MAX);
}

class SnapshotStore {
  // Review gap GC-16 — raw, not deep: a snapshot is replaced whole and never mutated, so a deep
  // proxy only added a wrapper to every nested read of a large object on each 1 Hz tick.
  private _snapshot = $state.raw<WorkflowSnapshot | null>(null);
  private _incompatible = $state.raw<IncompatibleSnapshot | null>(null);
  private _lastSchemaWarning = false;
  private _lastRevision: number | null = null;
  private _resyncCount = $state(0);
  private _droppedStaleCount = 0;
  // Round 10 M063 — plain Set, not $state: nothing reads pending reactively,
  // and making it reactive caused any Svelte $effect that dispatched a
  // correlated read to subscribe to its own markPending write and loop.
  private _pending = new Set<string>();
  private _ackListeners = new Map<string, AckListener>();

  get snapshot(): WorkflowSnapshot | null {
    return this._snapshot;
  }

  get incompatibleSnapshot(): IncompatibleSnapshot | null {
    return this._incompatible;
  }

  get lastRevision(): number | null {
    return this._lastRevision;
  }

  get resyncCount(): number {
    return this._resyncCount;
  }

  get droppedStaleCount(): number {
    return this._droppedStaleCount;
  }

  resetSyncState(): void {
    this._snapshot = null;
    this._lastRevision = null;
    this._resyncCount = 0;
    this._droppedStaleCount = 0;
    this._lastSchemaWarning = false;
    this._incompatible = null;
  }

  get isReady(): boolean {
    return this._snapshot !== null;
  }

  get isPrimary(): boolean {
    return this._snapshot?.isPrimary ?? false;
  }

  /**
   * Feature 092 (FR-048) — every registered queue's runtime, in position order.
   * The v4 replacement for the root singulars: a surface that wants run state
   * picks a queue rather than reading "the" run.
   */
  get queueRuntimes(): readonly QueueRuntime[] {
    return this._snapshot?.queues ?? [];
  }

  runtimeById(queueId: string): QueueRuntime | null {
    return findQueueRuntime(this._snapshot, queueId);
  }

  /**
   * The runtime a surface reads when no queue has been selected. Slice E adds
   * the operator-facing selection; until then this is the default queue, which
   * reproduces the v3 reading for a workspace that has only that one.
   */
  get defaultRuntime(): QueueRuntime | null {
    return defaultQueueRuntime(this._snapshot);
  }

  get defaultQueueName(): string {
    return this.defaultRuntime?.name.trim() || 'Default';
  }

  get activeQueueRuntimes(): readonly QueueRuntime[] {
    return this.queueRuntimes.filter(isWorkingARun);
  }

  get activeRunCount(): number {
    return this.activeQueueRuntimes.length;
  }

  get otherActiveRunCount(): number {
    const defaultQueueId = this.defaultRuntime?.queueId ?? null;
    return this.activeQueueRuntimes.filter((runtime) => runtime.queueId !== defaultQueueId).length;
  }

  get status(): WorkflowStatus {
    return this.defaultRuntime?.inFlightRun?.status ?? 'idle';
  }

  get phases(): readonly PhaseTile[] {
    return this.defaultRuntime?.phases ?? [];
  }

  get queue(): QueueProjection {
    return (
      this._snapshot?.queue ?? {
        inFlight: null,
        pending: [],
        recent: [],
        orderedItems: [],
        paused: false
      }
    );
  }

  get queues(): readonly QueueSummary[] {
    return this.queue.queues ?? [];
  }

  queueById(queueId: string): QueueSummary | null {
    return this.queues.find((queue) => queue.id === queueId) ?? null;
  }

  queueItems(queueId: string): readonly QueueItem[] {
    const matches = (item: QueueItem): boolean => (item.queueId ?? 'default') === queueId;
    return [
      ...(this.queue.inFlight && matches(this.queue.inFlight) ? [this.queue.inFlight] : []),
      ...this.queue.pending.filter(matches),
      ...this.queue.recent.filter(matches)
    ];
  }

  get auditTail(): readonly AuditTailEntry[] {
    return this._snapshot?.auditTail ?? [];
  }

  get debugLogTail(): readonly DebugLogEntry[] {
    return this._snapshot?.debugLogTail ?? [];
  }

  get activeFeatureLabel(): string | null {
    return this.defaultRuntime?.inFlightRun?.feature?.label ?? null;
  }

  /**
   * Feature 092 — live-activity and elapsed readings for the default queue's
   * Run. `null` when that queue owns none, which is what the header surfaces
   * rendered for an idle workspace before the fold.
   */
  get liveActivity(): LiveActivity | null {
    return this.defaultRuntime?.inFlightRun?.liveActivity ?? null;
  }

  get workflowElapsedMs(): number | null {
    return this.defaultRuntime?.inFlightRun?.elapsedMs ?? null;
  }

  get monitor(): CliMonitorState | null {
    return this._snapshot?.monitor ?? null;
  }

  get history(): readonly HistoryEntry[] {
    return this._snapshot?.history ?? [];
  }

  /**
   * Feature 011 — delayed-retry projection, read from the default queue's Run
   * since feature 092 folded it under the queue that owns it. Returns the IDLE
   * constant when that queue owns no Run.
   */
  get delayedRetry(): DelayedRetryState {
    return this.defaultRuntime?.inFlightRun?.delayedRetry ?? IDLE_DELAYED_RETRY;
  }

  /**
   * Feature 011 — general-settings projection. Returns the IDLE
   * constant when the host did not include it (legacy-tolerance per
   * contracts/general-settings-ipc.md).
   */
  get generalSettings(): GeneralSettings {
    return this._snapshot?.generalSettings ?? IDLE_GENERAL_SETTINGS;
  }

  /**
   * FR-R3-145 (T1572) — the queue settings, from the workspace memento.
   *
   * A sibling of `generalSettings` and not a field on it, because the two come
   * from different stores. The queue modal used to prefill from
   * `generalSettings.queueGlobalConcurrencyCap` — the *configuration* — and save
   * through `CMD_SAVE_QUEUE_SETTINGS`, which writes the *memento*. The value came
   * back unchanged and the operator's save read as lost. Same legacy-tolerance as
   * its neighbour: the IDLE constant when an older host omits the projection.
   */
  get queueSettings(): QueueSettingsProjection {
    return this._snapshot?.queueSettings ?? IDLE_QUEUE_SETTINGS;
  }

  /**
   * Feature 011 — register a one-shot listener for the ack of a
   * specific correlationId. The listener is invoked exactly once and
   * then removed.
   *
   * FR-R4-F05 (I3) — the returned unsubscribe removes only THIS listener. The map holds one
   * listener per id, so an unsubscribe called after the id was registered again (a retry that
   * reuses its identity) used to delete the newer listener and leave the retry's outcome
   * with nobody to tell.
   */
  onceAck(correlationId: string, listener: AckListener): () => void {
    this._ackListeners.set(correlationId, listener);
    return () => {
      if (this._ackListeners.get(correlationId) === listener) {
        this._ackListeners.delete(correlationId);
      }
    };
  }

  phaseByName(name: PhaseName): PhaseTile | null {
    return this.phases.find((p) => p.name === name) ?? null;
  }

  apply(message: HostMessage<WorkflowSnapshot>): void {
    if (message.type === STATE_SNAPSHOT) {
      this.applySnapshot(message.payload, message.sync);
      return;
    }
    if (message.type === CMD_ACK) {
      this.applyAck(message);
      return;
    }
  }

  isPending(correlationId: string): boolean {
    return this._pending.has(correlationId);
  }

  markPending(correlationId: string): void {
    this._pending.add(correlationId);
  }

  clearPending(correlationId: string): void {
    this._pending.delete(correlationId);
  }

  private applySnapshot(snap: WorkflowSnapshot, sync?: SnapshotSyncMeta): void {
    const reconciled = reconcileSnapshotMessage(
      this._snapshot,
      this._lastRevision,
      snap,
      sync
    );
    if (reconciled.outcome === 'ignore-malformed') return;
    if (reconciled.outcome === 'unknown-schema') {
      this._incompatible = { reason: 'unknown-schema', schemaVersion: displayVersion(reconciled.schemaVersion) };
      if (!this._lastSchemaWarning) {
        console.warn('[schegent] dropping snapshot with unknown schemaVersion', reconciled.schemaVersion);
        this._lastSchemaWarning = true;
      }
      return;
    }
    if (reconciled.outcome === 'malformed-queues') {
      this._incompatible = { reason: 'malformed-queues', schemaVersion: null };
      if (!this._lastSchemaWarning) {
        console.warn('[schegent] dropping snapshot with malformed queues');
        this._lastSchemaWarning = true;
      }
      return;
    }
    if (reconciled.outcome === 'ignore-stale') {
      this._droppedStaleCount += 1;
      return;
    }
    if (reconciled.outcome === 'resync-needed') {
      this._resyncCount += 1;
      getHostTransport().postMessage(reconciled.request);
      return;
    }
    this._snapshot = reconciled.snapshot;
    this._lastRevision = reconciled.revision;
    this._incompatible = null;
    // FR-R3-106 (FR-071) — a snapshot clears NOTHING by itself.
    //
    // THE DEFECT. This used to be `if (this._pending.size > 0) this._pending = new Set();`
    // — any accepted snapshot wiped the ENTIRE pending set, with no correlation filtering.
    // Snapshots arrive on a 1 Hz tick as well as on real state changes, so a tick unrelated
    // to any in-flight command re-enabled its button before the mutation landed. The
    // operator sees a control go live again and reasonably clicks it twice.
    //
    // The targeted clear already existed, eight lines above, and this path did not use it.
    //
    // WHY NOTHING IS CLEARED HERE AT ALL. A pending command is resolved by its
    // ACKNOWLEDGEMENT (`applyAck`), which carries the correlation id that identifies it. A
    // snapshot carries no correlation id, so it cannot say which command it resolves — and
    // guessing from "the state now looks like the mutation happened" is exactly the
    // inference that made an unrelated tick clear a live command. If a mutation lands and
    // its ack is lost, the pending entry is cleared by the ack timeout, not by a snapshot
    // that happens to arrive afterwards.
  }

  private applyAck(msg: CommandAckMessage): void {
    this.clearPending(msg.correlationId);
    const listener = this._ackListeners.get(msg.correlationId);
    if (listener) {
      this._ackListeners.delete(msg.correlationId);
      try {
        listener({
          status: msg.status,
          ...(msg.reason !== undefined ? { reason: msg.reason } : {}),
          result: msg.result,
          // FR-R3-154 (T1646) — forwarded rather than dropped. This call used
          // to name three of the four fields the message carries, so the
          // `outcome` the host had just started sending stopped here.
          ...(msg.outcome !== undefined ? { outcome: msg.outcome } : {})
        });
      } catch {
        // listener errors must not propagate into the host-message bus
      }
    }
  }
}

export const snapshotStore = new SnapshotStore();
