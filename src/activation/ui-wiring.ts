// FR-R3-136 (T1525a) — TRUST CLASSIFICATION: NO PRODUCER ACT.
// Command registrations, all through `registerGuardedCommand`. A registration
// performs nothing; each mutating handler re-checks trust at the point of effect,
// which is the programmatic-invocation case VS Code's guidance warns about.

import * as vscode from 'vscode';

import type { AuditLogWriter } from '../audit/audit-log-writer';
import { getCanonicalWorkspaceRoot } from '../host-services/workspace-folder-picker';
import { maybeShowMultiRootWarning } from '../state/multi-root-warning';
import { runAuto, type AutoCommandArgs } from '../commands/auto';
import { runCancel } from '../commands/cancel';
import { runClearAll } from '../commands/clear-all';
import { runClearQueue } from '../commands/clear-queue';
import { runEnqueue, type EnqueueCommandArgs } from '../commands/enqueue';
import { runGitApprovals, type GitApprovalItem } from '../commands/git-approvals';
import { registerAgentConfigCommands } from './agent-config-commands-wiring';
import { runOpenDashboard } from '../commands/open-dashboard';
import {
  runClearCompleted,
  runClearFailed,
  runMoveQueuedItemDown,
  runMoveQueuedItemUp,
  runPauseQueue,
  runResumeQueue
} from '../commands/queue-ops';
import { resumePausedQueueExecution } from '../commands/resume-queue-execution';
import { runRerunFromHistory } from '../commands/rerun-from-history';
import {
  runReportFailedRowExits,
  type ReportFailedRowExitsDeps
} from '../commands/report-failed-row-exits';
import { runRestartCanceledTask } from '../commands/restart-canceled-task';
import { runResume } from '../commands/resume';
import { runRetryActiveRun } from '../commands/retry-active-run';
import {
  runPausePhase,
  runRestartPhase,
  runResumePhase,
  type PhaseControlCommandDeps
} from '../commands/phase-control-commands';
import { runRetryPhaseNow } from '../commands/retry-phase-now';
import { runSchedule, type ScheduleCommandArgs } from '../commands/schedule';
import { runShowActiveRun } from '../commands/show-active-run';
import { runShowAuditLog } from '../commands/show-audit';
import {
  runStartQueueCommand,
  type StartQueueCommandArg
} from '../commands/start-queue';
import { registerQueueFailurePolicyCommand } from './queue-failure-policy-wiring';
import { registerAuditChainCommands } from './audit-commands-wiring';
import { registerEvidenceCommands } from './evidence-commands-wiring';
import { registerSqliteBackupCommands } from './sqlite-backup-commands-wiring';
import { registerLaneRecoveryCommands } from './lane-recovery-commands-wiring';
import {
  registerOperatorSecurityCommands,
  type OperatorSecurityCommandsWiringDeps
} from './operator-security-commands-wiring';
import type { TransportRouter } from '../monitor/transport/transport-router';
import type { OperatorAttribution } from '../lib/operator-attribution';
import type { RuntimeLogAccessor } from '../lib/runtime-log/runtime-log-settings';
import { registerQueueItemExitCommands } from './queue-item-exit-wiring';
import { readQueueFailurePolicyDefault } from './uncached-settings-accessors';
import type { SchegentWorkflowController } from '../controller/workflow-controller';
import { errorMessage } from '../lib/errors';
import { SanitizedLogger } from '../lib/logger';
import {
  isPlainRecord,
  isSafeEntityKey,
  setOwnProp
} from '../lib/operational-value-helpers';
import {
  registerGuardedCommand,
  type GuardedCommandDeps
} from './guarded-command-registration';
import type { QueueManager } from '../queue/queue-manager';
import type { ExecutionLeasePort } from '../services/auto-drain-coordinator';
import type { ExecutionLeaseManager } from '../state/execution-lease';
import type { QueueStartFailureRegistry } from '../services/queue-start-failure-registry';
import type { GuardedRunService } from '../services/guarded-run-service';
import type { ConnectedWorkflowRun } from '../state/connected-workflow-run';
import type { HistoryStore } from '../state/history-store';
import type { WorkspaceLockManager } from '../state/lock';
import type { WorkspaceStateStore } from '../state/workspace-state';
import type { ConnectedRunProjection, ControlProjection } from '../contracts/sidebar-ipc';
import {
  CONTROL_LEDGER_VERSION,
  type ControlFrame,
  type ControlLedger,
  type RootControlState
} from '../contracts/control-ledger';
import { buildControlProjection } from '../services/workflow-execution/control-command-service';
import {
  lookupRecord,
  parseRawControlLedger
} from '../services/workflow-execution/control-ledger-store';
import { createAttemptCostEstimator } from '../services/workflow-execution/attempt-cost-estimator';
import {
  readLiveHostSpendCapMicrousd,
  readStrictAttemptUpperBoundMicrousd
} from './uncached-settings-accessors';
import { DashboardBridge } from '../ui/dashboard/dashboard-bridge';
import { HistoryDescriptionStore } from '../services/history/history-description-store';
import type { Notifier } from '../ui/notifications';
import {
  projectConnectedRun,
  type ConnectedChildState
} from '../ui/sidebar/connected-run-projector';
import type { ConnectedRunPort } from '../ui/sidebar/commands/router-types';
import type { StateProjector } from '../ui/sidebar/state-projector';

interface Stage2UiWiringDeps {
  readonly extensionRoot: string;
  readonly workspaceRoot: string;
  readonly projector: StateProjector;
  readonly refreshCatalog: () => Promise<void>;
  readonly dispatch: ConstructorParameters<typeof DashboardBridge>[0]['dispatch'];
  readonly guardedRunService: GuardedRunService;
  readonly store: WorkspaceStateStore;
  readonly auditWriter: AuditLogWriter;
  readonly notifier: Notifier;
  readonly logger: SanitizedLogger;
  readonly controller: SchegentWorkflowController;
  readonly queue: QueueManager;
  readonly lock: WorkspaceLockManager;
  // FR-R3-150 (T1620) — the queue-scoped Clean All orchestrator releases a
  // queue's execution lease directly by id (D5); this is the same manager
  // instance the controller and the deactivate path share (one window, one
  // set of leases, per `extension.ts`'s own note at its `executionLease` wire).
  readonly executionLease: ExecutionLeasePort & Partial<Pick<ExecutionLeaseManager, 'releaseAll'>>;
  readonly historyStore: HistoryStore;
  readonly getWorkspaceFolders: () => readonly vscode.WorkspaceFolder[] | undefined;
  /**
   * Feature 195 (T018, FR-021) — the same registry `AutoDrainCoordinator`
   * writes to at step 2a, read here so an explicit Start Queue can report a
   * halt as a refusal naming the failed task, rather than the pre-feature
   * asynchronous `accepted`.
   */
  readonly queueStartFailures: Pick<QueueStartFailureRegistry, 'get'>;
  /** FR-R4-F04 (D4) — private storage, where the deletion removes a Run's recovery checkpoint. */
  readonly globalStorageRoot: string;
  /** FR-R4-F04 (D5) — asked when the shared legacy transport ages out. */
  readonly transportRouter: Pick<TransportRouter, 'legacyAgesOutBy' | 'measure'>;
  /** FR-R4-F04 (P4) — the operator attribution the reset command replaces. */
  readonly operatorAttribution: Pick<OperatorAttribution, 'reset'>;
  /** FR-R4-F04 (B3) — where the runtime log is, for the diagnostics bundle's lines for one Run. */
  readonly runtimeLogAccessor: Pick<RuntimeLogAccessor, 'read'>;
  /** Principal Review F5/F6 — SecretStorage and standalone scanner consent seam for operator commands. */
  readonly secrets: OperatorSecurityCommandsWiringDeps['secrets'];
  readonly scannerConsent: OperatorSecurityCommandsWiringDeps['scannerConsent'];
}

export interface Stage2UiWiring {
  readonly dashboardBridge: DashboardBridge;
  dispose(): void;
}

/**
 * Feature 088 (T040) — the host-side facade over connected-run state.
 *
 * It lives here rather than in `extension.ts` for a budget reason recorded in
 * [plan.md D7](../../../specs/088-workflow-continuation/plan.md): activation is
 * at its LOC ceiling, and this is composition it can name in a few lines instead
 * of building inline. It holds no state of its own — every method reads the
 * store on call — so it is safe to construct once and share between the message
 * router (which mutates) and the projector (which reads).
 */
export interface ConnectedRunService extends ConnectedRunPort {
  getConnectedRun?(connectedRunId: string): ConnectedWorkflowRun | null;
  /** Every connected run, already folded to the shape the snapshot carries. */
  listProjections(): readonly ConnectedRunProjection[];
}

type ConnectedRunStore = Pick<
  WorkspaceStateStore,
  'getRequest' | 'getConnectedRun' | 'getConnectedRuns' | 'compareAndSetConnectedRun'
> &
  Partial<Pick<WorkspaceStateStore, 'getRawControlLedger'>>;

/**
 * One child Pipeline Run's state, read from the queue and then from history.
 *
 * The queue is authoritative while an item is in it, including after it reaches
 * a terminal status — the "done" section of the queue is the same array. History
 * is the second reading and exists for one case: an operator who clears completed
 * items would otherwise turn every child reference in every connected run into an
 * unresolvable one, leaving finished nodes projecting as `hydrating` forever.
 *
 * `null` when neither knows the id. That is *no observation*, not a state: the
 * projector falls the node through to its decision fold and the launcher's gate
 * reads it as settled, which is what keeps a dead reference from wedging a run.
 *
 * `pending` and `paused` both read as `in-flight` because the only question this
 * answers is whether the child has settled, and neither has (see
 * data-model.md "Derived" on why the name is `in-flight`).
 *
 * FR-R3-002 (T283) — the queue read is `getRequest`, not `getQueue()`. The
 * argument-less read resolved to the Default queue, so a child in flight on any
 * other queue was simply absent from the array, fell through to history, and
 * resolved `null` — which, per the paragraph above, the launcher's gate reads as
 * **settled**. A live child was therefore reported as finished. `getRequest`
 * names the *Task*, and the store resolves whichever queue owns it; a caller
 * that holds a Task id and no queue id has an honest way to ask.
 */
function readChildState(
  store: ConnectedRunStore,
  readHistoryState: (queueItemId: string) => ConnectedChildState | null,
  queueItemId: string
): ConnectedChildState | null {
  const request = store.getRequest(queueItemId);
  if (request !== null) {
    if (request.status === 'completed') return 'completed';
    if (request.status === 'failed') return 'failed';
    if (request.status === 'canceled') return 'canceled';
    if (request.status === 'pending') return 'pending';
    return 'in-flight';
  }
  return readHistoryState(queueItemId);
}

const FALLBACK_SANITIZER = new SanitizedLogger();

interface RunControlProjectionContext {
  readonly projections?: Readonly<Record<string, ControlProjection>>;
  readonly ledgerRoot?: RootControlState;
}

interface ControlProjectionPassContext {
  readonly ledger: ControlLedger | null;
  readonly nowWallMs: number;
  readonly isTrusted: boolean;
  readonly sanitize: (value: string) => string;
  readonly desktopEstimator: ReturnType<typeof createAttemptCostEstimator>;
  readonly liveHostCapMicrousd: number | undefined;
}

function createControlProjectionPassContext(
  store: ConnectedRunStore,
  logger?: Pick<SanitizedLogger, 'warn' | 'sanitize'>
): ControlProjectionPassContext | null {
  if (store.getRawControlLedger === undefined) return null;
  try {
    const parsed = parseRawControlLedger(store.getRawControlLedger());
    if (!parsed.ok) return null;
    const desktopEstimator = createAttemptCostEstimator({
      readOperatorFloorMicrousd: readStrictAttemptUpperBoundMicrousd,
      readLiveHostCapMicrousd: readLiveHostSpendCapMicrousd
    });
    return {
      ledger: parsed.ledger,
      nowWallMs: Date.now(),
      isTrusted: vscode.workspace.isTrusted,
      sanitize: (value: string): string => (logger ?? FALLBACK_SANITIZER).sanitize(value),
      desktopEstimator,
      liveHostCapMicrousd: desktopEstimator.readLiveHostCapMicrousd?.()
    };
  } catch {
    return null;
  }
}

function readControlContextForRun(
  store: ConnectedRunStore,
  run: ConnectedWorkflowRun,
  logger?: Pick<SanitizedLogger, 'warn' | 'sanitize'>,
  passCtx?: ControlProjectionPassContext | null
): RunControlProjectionContext {
  if (run.controlState === undefined || store.getRawControlLedger === undefined) {
    return {};
  }
  try {
    const ctx = passCtx !== undefined ? passCtx : createControlProjectionPassContext(store, logger);
    if (ctx === null || ctx.ledger === null) return {};
    const { ledger, nowWallMs, isTrusted, sanitize, desktopEstimator, liveHostCapMicrousd } = ctx;
    const root = lookupRecord(ledger.roots, run.controlState.ledgerRunId);
    if (
      root === undefined ||
      root.version !== CONTROL_LEDGER_VERSION ||
      root.connectedRunId !== run.connectedRunId ||
      !isPlainRecord(root.fence) ||
      !isPlainRecord(root.rootBudget) ||
      !isPlainRecord(root.framesByKey)
    ) {
      return {};
    }
    const byInv: Record<string, ControlProjection> = {};
    for (const frameCandidate of Object.values(root.framesByKey)) {
      if (!isPlainRecord(frameCandidate) || frameCandidate.kind !== 'candidate-block') continue;
      if (
        typeof frameCandidate.invocationId !== 'string' ||
        !isSafeEntityKey(frameCandidate.invocationId)
      ) {
        continue;
      }
      const frame = frameCandidate as ControlFrame;
      const frameWf = run.frozenClosure?.workflowsById[frame.workflowId];
      setOwnProp(
        byInv,
        frame.invocationId,
        buildControlProjection({
          root,
          frame,
          ledger,
          nowWallMs,
          currentHostEpoch: 'production-epoch',
          isTrusted,
          sanitize,
          hasTryNowDispatcher: true,
          estimateCandidateCost: (slot) => {
            const node = frameWf?.nodes.find((n) => n.nodeId === slot.nodeId);
            const phase =
              node?.phaseId !== undefined
                ? run.frozenClosure?.phasesById[node.phaseId]
                : undefined;
            return desktopEstimator.estimateAttemptUpperBound({
              backend: slot.backend,
              phase,
              run,
              workflow: frameWf,
              candidateId: slot.candidateId,
              nodeId: slot.nodeId
            });
          },
          liveHostCapMicrousd
        })
      );
    }
    return {
      ...(Object.keys(byInv).length > 0 ? { projections: Object.freeze(byInv) } : {}),
      ledgerRoot: root
    };
  } catch {
    return {};
  }
}

/** Constructs the facade above. Pure composition — no VS Code API is touched. */
export function createConnectedRunService(
  store: ConnectedRunStore,
  history: Pick<HistoryStore, 'list'>,
  logger?: Pick<SanitizedLogger, 'warn' | 'sanitize'>
): ConnectedRunService {
  // Round 10 L079 — index history by task id until the list changes (same
  // reference + length + boundary entries check HistoryStore uses), keeping
  // launch/continuation `readChildState` reading live queue state while
  // memoizing child lookups across one `listProjections()` pass.
  type HistoryList = ReturnType<Pick<HistoryStore, 'list'>['list']>;
  let indexedHistoryRef: HistoryList | null = null;
  let indexedHistoryLen = -1;
  let indexedHistoryFirst: HistoryList[number] | undefined;
  let indexedHistoryLast: HistoryList[number] | undefined;
  let historyByFeatureId = new Map<string, ConnectedChildState>();
  const readHistoryState = (queueItemId: string): ConnectedChildState | null => {
    const entries = history.list();
    const first = entries[0];
    const last = entries[entries.length - 1];
    if (
      entries !== indexedHistoryRef ||
      entries.length !== indexedHistoryLen ||
      first !== indexedHistoryFirst ||
      last !== indexedHistoryLast
    ) {
      const next = new Map<string, ConnectedChildState>();
      for (const entry of entries) {
        if (!next.has(entry.featureId)) {
          next.set(entry.featureId, entry.terminalStatus);
        }
      }
      indexedHistoryRef = entries;
      indexedHistoryLen = entries.length;
      indexedHistoryFirst = first;
      indexedHistoryLast = last;
      historyByFeatureId = next;
    }
    return historyByFeatureId.get(queueItemId) ?? null;
  };
  const reader = (queueItemId: string): ConnectedChildState | null =>
    readChildState(store, readHistoryState, queueItemId);
  return {
    get: (connectedRunId) => store.getConnectedRun(connectedRunId),
    getConnectedRun: (connectedRunId) => store.getConnectedRun(connectedRunId),
    compareAndSetConnectedRun: (next, expectedRevision) =>
      store.compareAndSetConnectedRun(next, expectedRevision),
    readChildState: reader,
    projectRun: (run, childReader = reader) => {
      const controlCtx = readControlContextForRun(store, run, logger);
      return projectConnectedRun(run, childReader, controlCtx.projections, controlCtx.ledgerRoot);
    },
    listProjections: () => {
      const passCache = new Map<string, ConnectedChildState | null>();
      const passReader = (queueItemId: string): ConnectedChildState | null => {
        if (passCache.has(queueItemId)) return passCache.get(queueItemId) ?? null;
        const resolved = reader(queueItemId);
        passCache.set(queueItemId, resolved);
        return resolved;
      };
      const runs = Object.values(store.getConnectedRuns());
      const passControlCtx =
        store.getRawControlLedger !== undefined &&
        runs.some((run) => run.controlState !== undefined)
          ? createControlProjectionPassContext(store, logger)
          : null;
      const projections: ConnectedRunProjection[] = [];
      for (const run of runs) {
        try {
          const controlCtx = readControlContextForRun(store, run, logger, passControlCtx);
          projections.push(
            projectConnectedRun(run, passReader, controlCtx.projections, controlCtx.ledgerRoot)
          );
        } catch (err) {
          const safeRunId = (logger ?? FALLBACK_SANITIZER)
            .sanitize(run.connectedRunId)
            .slice(0, 128);
          const errorCode = err instanceof Error ? err.name : 'unknown-error';
          logger?.warn('connected-run: skipped malformed run during sidebar projection', {
            runId: safeRunId,
            errorCode
          });
        }
      }
      return Object.freeze(projections);
    }
  };
}

/** What the failed-row report writes when the extension's version cannot be read as a version. */
const UNKNOWN_VERSION = 'unknown';
const EXTENSION_VERSION_PATTERN = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]{1,64})?$/;

/**
 * FR-R4-F16 (feature 244, contract M2.3) — the ports of "Schegent: Report Failed-Row Exits".
 *
 * Read-only by construction: it is handed the clock, two reads of queue state, the version, a way to
 * open an unsaved document, and the logger and notifier, and no audit writer, queue manager, controller
 * or lock, so the command cannot append, start work or take a lease. The workspace root is
 * `deps.workspaceRoot`, never the first workspace folder read directly (hard rule 31). The policy
 * default is read on call, through the uncached accessor, because an operator who changes the setting
 * means it.
 */
function failedRowCensusPorts(deps: Stage2UiWiringDeps): ReportFailedRowExitsDeps {
  return {
    workspaceRoot: deps.workspaceRoot,
    now: Date.now,
    readQueueStates: () => deps.store.getQueueStates(),
    readPolicyDefault: () => readQueueFailurePolicyDefault(deps.workspaceRoot),
    // The version is shown in the report, so it is accepted by pattern and nothing else.
    extensionVersion: () => {
      const version: unknown = vscode.extensions.getExtension('schegent.schegent')?.packageJSON?.version;
      return typeof version === 'string' && EXTENSION_VERSION_PATTERN.test(version) ? version : UNKNOWN_VERSION;
    },
    openReport: async (content) => {
      const document = await vscode.workspace.openTextDocument({ language: 'markdown', content });
      await vscode.window.showTextDocument(document, { preview: false });
    },
    logger: deps.logger,
    notifier: deps.notifier
  };
}

/**
 * Registers the operator command surface and owns its dashboard bridge.
 * Workflow/runtime composition stays in extension activation; this module is
 * the single lifecycle owner for VS Code UI command registrations.
 */
export function registerStage2Ui(deps: Stage2UiWiringDeps): Stage2UiWiring {
  const dashboardBridge = new DashboardBridge({
    extensionRoot: deps.extensionRoot,
    projector: deps.projector,
    dispatch: deps.dispatch,
    logger: deps.logger
  });
  // FR-R3-071 — one store instance for the sidecar READ half, shared by both
  // replay commands. The write half lives on the recorder's own instance
  // (createHistoryRecorder); the two address the same files by construction,
  // because refs are derived from run ids alone.
  const historyDescriptions = new HistoryDescriptionStore({
    workspaceRoot: deps.workspaceRoot,
    logger: deps.logger
  });
  const queueOpsCtx = {
    queue: deps.queue,
    lock: deps.lock,
    notifier: deps.notifier,
    logger: deps.logger,
    store: deps.store,
    onQueueResumed: async (queueId: string) => {
      await resumePausedQueueExecution(queueId, {
        store: deps.store,
        guardedRunService: deps.guardedRunService,
        controller: deps.controller,
        logger: deps.logger
      });
    }
  };
  /**
   * FR-R3-154 (T1645) — the three Phase controls take the same three
   * dependencies, named once so the registrations below stay one line each.
   */
  const phaseControlCommandDeps = (d: typeof deps): PhaseControlCommandDeps => ({
    controller: d.controller,
    notifier: d.notifier,
    logger: d.logger,
    store: d.store
  });

  // FR-R3-136 (FR-005, FR-006) — the trust guard every registration below goes
  // through. `isWorkspaceTrusted` is a thunk, not a captured boolean: a command
  // outlives its registration and can be invoked programmatically at any later
  // time, including after `onDidGrantWorkspaceTrust` has fired. Reading vscode
  // directly here matches `sidebar-router-wiring.ts`, which passes the same shape
  // to the message router — one idiom for this in the codebase, not two.
  const guard: GuardedCommandDeps = {
    isWorkspaceTrusted: () => vscode.workspace.isTrusted,
    notifier: deps.notifier,
    logger: deps.logger,
    isOwner: () => deps.lock.hasPrimacy()
  };

  const commands: vscode.Disposable[] = [
    // The argument annotations on the handlers below are new with the guard, and
    // they are a tightening rather than noise: `vscode.commands.registerCommand`
    // types its handler as `(...args: any[]) => any`, so every one of these
    // parameters was implicitly `any` and the palette could hand a command the
    // wrong shape without a compile error.
    registerGuardedCommand(guard, 'schegent.auto', async (args: AutoCommandArgs | undefined) => {
      const res = await runAuto(args, {
        guardedRunService: deps.guardedRunService,
        store: deps.store,
        audit: deps.auditWriter,
        notifier: deps.notifier,
        logger: deps.logger,
        hasLegacyPipeline: () => deps.controller.getCatalog().defaultPipelineId !== ''
      });
      if (res.drainedQueueId) void deps.controller.drainQueuedWork(res.drainedQueueId).catch((err) => deps.logger.warn(`auto: auto-drain failed: ${errorMessage(err)}`));
    }),
    registerGuardedCommand(guard, 'schegent.enqueue', async (args: EnqueueCommandArgs) => {
      const result = await runEnqueue(args, {
        guardedRunService: deps.guardedRunService,
        store: deps.store,
        audit: deps.auditWriter,
        logger: deps.logger,
        via: 'dashboard-submit',
        promptForInput: false
      });
      if (result?.result.outcome === 'enqueued') {
        // FR-R3-002 (T279) — drain the queue the task actually landed on.
        // `runEnqueue` has already refused an unnamed queue, so `args.queueId`
        // is a valid fallback for the case where the inserted row could not be
        // read back; the argument-less drain this replaces always swept Default.
        const drainTarget = result.queueId ?? args.queueId;
        void deps.controller.drainQueuedWork(drainTarget).catch((err) =>
          deps.logger.warn(`enqueue: auto-drain failed: ${errorMessage(err)}`)
        );
      }
      return result;
    }),
    registerGuardedCommand(guard, 'schegent.schedule', async (args: ScheduleCommandArgs | undefined) => {
      const res = await runSchedule(args, {
        guardedRunService: deps.guardedRunService, notifier: deps.notifier, logger: deps.logger
      });
      if (res.drainedQueueId) void deps.controller.drainQueuedWork(res.drainedQueueId).catch((err) => deps.logger.warn(`schedule: auto-drain failed: ${errorMessage(err)}`));
    }),
    registerGuardedCommand(guard, 'schegent.resume', (prompt?: string) =>
      runResume({
        store: deps.store, controller: deps.controller, lock: deps.lock, notifier: deps.notifier, logger: deps.logger,
        ...(prompt !== undefined ? { prompt } : {}),
        phaseControl: phaseControlCommandDeps(deps)
      })
    ),
    registerGuardedCommand(guard, 
      'schegent.startQueue',
      (arg?: StartQueueCommandArg) =>
        runStartQueueCommand(arg, {
          guardedRunService: deps.guardedRunService,
          controller: deps.controller,
          logger: deps.logger,
          startFailures: deps.queueStartFailures
        })
    ),
    registerGuardedCommand(guard, 'schegent.cancel', (arg?: { taskId?: string }) =>
      runCancel({
        controller: deps.controller,
        store: deps.store,
        queue: deps.queue,
        audit: deps.auditWriter,
        notifier: deps.notifier,
        logger: deps.logger,
        ...(typeof arg?.taskId === 'string' ? { taskId: arg.taskId } : {})
      })
    ),
    registerGuardedCommand(guard,
      'schegent.restartCanceledTask',
      async (arg?: { taskId?: string }) => {
        const result = await runRestartCanceledTask({
          store: deps.store,
          queue: deps.queue,
          audit: deps.auditWriter,
          notifier: deps.notifier,
          logger: deps.logger,
          taskId: typeof arg?.taskId === 'string' ? arg.taskId : ''
        });
        if (result.ok) {
          // Restoring a row to `pending` is the same state transition
          // `schegent.enqueue` performs above, and needs the same trigger: the
          // drain coordinator is edge-triggered, so without this the restarted
          // Task waits for an unrelated event. `result.queueId` is the queue the
          // row actually landed on, never a defaulted sweep of Default.
          void deps.controller.drainQueuedWork(result.queueId).catch((err) =>
            deps.logger.warn(
              `restartCanceledTask: auto-drain failed: ${errorMessage(err)}`
            )
          );
        }
        return result;
      }
    ),
    registerGuardedCommand(guard, 'schegent.showAuditLog', () =>
      runShowAuditLog({ workspaceRoot: deps.workspaceRoot, notifier: deps.notifier })
    ),
    registerGuardedCommand(guard, 'schegent.reportFailedRowExits', () =>
      runReportFailedRowExits(failedRowCensusPorts(deps))
    ),
    // FR-R3-146 (FR-012, SC-005) — the observe-and-withdraw surface for the
    // durable Git grants. Both thunks read the store when the command runs, not
    // when the wiring is built: the rule `run-safety-wiring.ts:204-206` states for
    // the grant lookup itself, and for the same reason — an operator who clears
    // state mid-session means it.
    registerGuardedCommand(guard, 'schegent.gitApprovals', () =>
      runGitApprovals({
        grants: () => deps.store.getGitPlanGrants(),
        forget: (fingerprint) => deps.store.forgetGitPlanGrant(fingerprint),
        forgetAll: () => deps.store.forgetAllGitPlanGrants(),
        pick: (items) =>
          Promise.resolve(
            vscode.window.showQuickPick<GitApprovalItem & vscode.QuickPickItem>(
              items as (GitApprovalItem & vscode.QuickPickItem)[],
              {
                title: 'Schegent: Git Approvals',
                placeHolder: 'Plans this workspace approves without asking. Pick one to withdraw it.',
                // The detail line carries the phases and the fingerprint, and it
                // is the reason this list answers "what did I grant" at all.
                matchOnDetail: true
              }
            )
          ),
        // `modal: true`, like both consent modals: withdrawing a security decision
        // is answered, not dismissed past.
        confirm: (message, detail, approveLabel) =>
          Promise.resolve(
            vscode.window.showWarningMessage(message, { modal: true, detail }, approveLabel)
          ),
        info: (message) => deps.notifier.info(message)
      })
    ),
    ...registerAgentConfigCommands(guard, { store: deps.store, notifier: deps.notifier }),
    // FR-R3-112 — the chain verification, from the surface rather than only from a shell. FR-R4-F03 (TA3):
    // registered with the reset command in `audit-commands-wiring.ts`, because this function is at its bound.
    ...registerAuditChainCommands(guard, {
      workspaceRoot: deps.workspaceRoot,
      notifier: deps.notifier,
      logger: deps.logger,
      auditWriter: deps.auditWriter
    }),
    // FR-R4-F04 (TA4) — export audit log, export Run evidence and delete Run evidence, registered
    // together in `evidence-commands-wiring.ts` because this function is at its bound.
    ...registerEvidenceCommands(guard, {
      workspaceRoot: deps.workspaceRoot,
      store: deps.store, historyStore: deps.historyStore,
      auditWriter: deps.auditWriter,
      notifier: deps.notifier,
      logger: deps.logger,
      globalStorageRoot: deps.globalStorageRoot,
      transportRouter: deps.transportRouter,
      operatorAttribution: deps.operatorAttribution,
      runtimeLogAccessor: deps.runtimeLogAccessor
    }),
    // FR-R7-03 — SQLite store backup, verify, and restore commands, registered in their own module.
    ...registerSqliteBackupCommands(guard, {
      workspaceRoot: deps.workspaceRoot, globalStorageRoot: deps.globalStorageRoot,
      store: deps.store, controller: deps.controller, lock: deps.lock,
      auditWriter: deps.auditWriter, notifier: deps.notifier, projector: deps.projector, refreshCatalog: deps.refreshCatalog, logger: deps.logger
    }),
    // FR-R8-01 (01-07) — Guarded installed-editor execution lane inspection and recovery commands.
    ...registerLaneRecoveryCommands(guard, {
      workspaceRoot: deps.workspaceRoot,
      globalStorageRoot: deps.globalStorageRoot,
      store: deps.store,
      notifier: deps.notifier,
      logger: deps.logger
    }),
    // Principal Review F5/F6 — Standalone native scanner consent/revocation & OTLP SecretStorage commands.
    ...registerOperatorSecurityCommands(guard, {
      store: deps.store, secrets: deps.secrets, scannerConsent: deps.scannerConsent, auditWriter: deps.auditWriter, notifier: deps.notifier, logger: deps.logger
    }),
    // Feature 195 (T064) — retry and attested completion, the two queue-item
    // exits that must offer the queue a drain; extracted together for the
    // reason `queue-item-exit-wiring.ts` records.
    ...registerQueueItemExitCommands(guard, {
      queueOps: queueOpsCtx,
      controller: deps.controller,
      logger: deps.logger
    }),
    registerGuardedCommand(guard, 'schegent.moveQueuedItemUp', (arg) =>
      runMoveQueuedItemUp(arg, queueOpsCtx)
    ),
    registerGuardedCommand(guard, 'schegent.moveQueuedItemDown', (arg) =>
      runMoveQueuedItemDown(arg, queueOpsCtx)
    ),
    registerGuardedCommand(guard, 'schegent.clearAll', () =>
      runClearAll({
        controller: deps.controller,
        store: deps.store,
        queue: deps.queue,
        audit: deps.auditWriter,
        lock: deps.lock,
        ...(deps.executionLease.releaseAll !== undefined
          ? { executionLease: { releaseAll: () => deps.executionLease.releaseAll!() } }
          : {}),
        notifier: deps.notifier,
        logger: deps.logger
      })
    ),
    // FR-R3-150 (T1618/T1620) — the queue-scoped Clean All, addressed by
    // `queueId`; registered-only (no palette entry), called only from
    // `cmd-clear-queue.ts`. `schegent.clearAll` above stays workspace-wide.
    registerGuardedCommand(guard, 'schegent.clearQueue', (queueId: string) =>
      runClearQueue(
        {
          controller: deps.controller, queue: deps.queue, executionLease: deps.executionLease,
          audit: deps.auditWriter, lock: deps.lock, notifier: deps.notifier, logger: deps.logger
        },
        queueId
      )
    ),
    registerGuardedCommand(guard, 'schegent.clearCompleted', () =>
      runClearCompleted(queueOpsCtx)
    ),
    registerGuardedCommand(guard, 'schegent.clearFailed', () =>
      runClearFailed(queueOpsCtx)
    ),
    registerGuardedCommand(guard, 'schegent.pauseQueue', (arg) =>
      runPauseQueue(arg, queueOpsCtx)
    ),
    registerGuardedCommand(guard, 'schegent.resumeQueue', () =>
      runResumeQueue(queueOpsCtx)
    ),
    registerQueueFailurePolicyCommand(guard, { queue: deps.queue, logger: deps.logger }), // T037
    registerGuardedCommand(guard, 'schegent.rerunFromHistory', async (arg) => {
      const res = await runRerunFromHistory(arg, {
        guarded: deps.guardedRunService, history: deps.historyStore, descriptions: historyDescriptions, lock: deps.lock, notifier: deps.notifier, logger: deps.logger
      });
      if (res.drainedQueueId) void deps.controller.drainQueuedWork(res.drainedQueueId).catch((err) => deps.logger.warn(`rerunFromHistory: auto-drain failed: ${errorMessage(err)}`));
    }),
    registerGuardedCommand(guard, 'schegent.showActiveRun', (arg) =>
      runShowActiveRun(arg, { notifier: deps.notifier, logger: deps.logger })
    ),
    registerGuardedCommand(guard, 'schegent.openDashboard', (arg) =>
      runOpenDashboard(arg, {
        bridge: dashboardBridge,
        notifier: deps.notifier,
        logger: deps.logger,
        getWorkspaceFolders: deps.getWorkspaceFolders
      })
    ),
    registerGuardedCommand(guard, 'schegent.retryActiveRun', async (arg) => {
      const res = await runRetryActiveRun(arg, {
        store: deps.store, controller: deps.controller, phaseControl: phaseControlCommandDeps(deps), queue: deps.queue, history: deps.historyStore, descriptions: historyDescriptions, lock: deps.lock, guarded: deps.guardedRunService, notifier: deps.notifier, logger: deps.logger
      });
      if (res.drainedQueueId) void deps.controller.drainQueuedWork(res.drainedQueueId).catch((err) => deps.logger.warn(`retryActiveRun: auto-drain failed: ${errorMessage(err)}`));
    }),
    registerGuardedCommand(guard, 'schegent.retryPhaseNow', (arg) =>
      runRetryPhaseNow(arg, {
        controller: deps.controller,
        lock: deps.lock,
        notifier: deps.notifier,
        logger: deps.logger
      })
    ),
    // Feature 093 (FR-018 / T080) — the sidebar always passes the addressed
    // queue; a human invoking these from the palette passes nothing and the
    // controller resolves a sole Run, refusing when N are in flight.
    //
    // FR-R3-154 (T1645) — the three bodies moved to
    // `src/commands/phase-control-commands.ts` so their `MutationResult` is
    // returned instead of warned about and dropped. `registerGuardedCommand`
    // preserves a handler's return value, which is what carries the outcome
    // back through `executeCommand` to the sidebar route.
    registerGuardedCommand(guard, 'schegent.pausePhase', (queueId?: string) =>
      runPausePhase(queueId, phaseControlCommandDeps(deps))
    ),
    registerGuardedCommand(guard,
      'schegent.resumePhase',
      (prompt?: string, queueId?: string) =>
        runResumePhase(prompt, queueId, phaseControlCommandDeps(deps))
    ),
    registerGuardedCommand(guard, 'schegent.restartPhase', (queueId?: string) =>
      runRestartPhase(queueId, phaseControlCommandDeps(deps))
    ),
    registerGuardedCommand(guard, 'schegent.redetectClaudeTransport', () => {
      deps.notifier.info(
        'Schegent: Claude CLI now natively streams prompts over stdin. No transport redetection is necessary.'
      );
    }),
    wireMultiRootWorkspaceWatcher(
      guard.isWorkspaceTrusted,
      deps.auditWriter,
      deps.notifier,
      {
        workspaceRoot: deps.workspaceRoot,
        hasPrimacy: () => deps.lock.hasPrimacy()
      }
    )
  ];
  return {
    dashboardBridge,
    dispose(): void {
      dashboardBridge.dispose();
      for (const command of commands) command.dispose();
    }
  };
}

export function wireMultiRootWorkspaceWatcher(
  isWorkspaceTrusted: () => boolean,
  auditWriter: AuditLogWriter,
  notifier: Notifier,
  options?: {
    readonly workspaceRoot?: string;
    readonly hasPrimacy?: () => Promise<boolean>;
  }
): vscode.Disposable {
  return vscode.workspace.onDidChangeWorkspaceFolders(() => {
    if (!isWorkspaceTrusted()) return;
    const expectedRoot = options?.workspaceRoot;
    const initialCanonical = getCanonicalWorkspaceRoot();
    if (expectedRoot !== undefined && initialCanonical?.uri.fsPath !== expectedRoot) {
      return;
    }
    void (async () => {
      if (options?.hasPrimacy !== undefined) {
        let isPrimary = false;
        try {
          isPrimary = await options.hasPrimacy();
        } catch {
          isPrimary = false;
        }
        if (!isPrimary) return;
      }
      const canonicalFolder = getCanonicalWorkspaceRoot();
      if (expectedRoot !== undefined && canonicalFolder?.uri.fsPath !== expectedRoot) {
        return;
      }
      await maybeShowMultiRootWarning({
        workspaceFolders: vscode.workspace.workspaceFolders,
        canonicalFolder,
        suppressWarning: vscode.workspace
          .getConfiguration('schegent')
          .get<boolean>('multiRoot.suppressWarning', false),
        auditWriter,
        notifier
      });
    })();
  });
}
