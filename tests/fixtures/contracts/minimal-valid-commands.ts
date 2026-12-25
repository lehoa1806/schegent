// Shared minimal valid inbound IPC command fixtures for all 72 COMMAND_TYPES.
// Every fixture satisfies the production ingress validator `validateInboundMessage`.

import type { CommandType, SidebarCommand } from '../../../src/contracts/sidebar-ipc';

const EMPTY_LAUNCH_REQUEST = { inputs: [], supplemental: [], outputs: [] };

export const MINIMAL_VALID_PAYLOADS: Readonly<Partial<Record<CommandType, unknown>>> = Object.freeze({
  CMD_START: { description: 'run task' },
  CMD_CANCEL: { taskId: 'task-1' },
  CMD_REMOVE_QUEUE_ITEM: { id: 'task-1', confirmed: true },
  CMD_RETRY_QUEUE_ITEM: { id: 'task-1' },
  CMD_MOVE_QUEUE_ITEM_UP: { id: 'task-1' },
  CMD_MOVE_QUEUE_ITEM_DOWN: { id: 'task-1' },
  CMD_CLEAR_COMPLETED: { queueId: 'default' },
  CMD_CLEAR_QUEUE: { queueId: 'default' },
  CMD_MODIFY_TASK: { taskId: 'task-1', description: 'updated' },
  CMD_REORDER_TASK: { taskId: 'task-1', newPosition: 0 },
  CMD_RESTART_CANCELED_TASK: { taskId: 'task-1' },
  CMD_REMOVE_TASK_PHASE: { taskId: 'task-1', phaseId: 'plan', confirmed: true },
  CMD_CREATE_QUEUE: { name: 'Release' },
  CMD_RENAME_QUEUE: { queueId: 'q-1', name: 'Hotfix' },
  CMD_DELETE_QUEUE: { queueId: 'q-1' },
  CMD_SAVE_QUEUE_SETTINGS: { globalConcurrencyCap: 2, defaultQueueId: 'default' },
  CMD_SET_QUEUE_FAILURE_POLICY: { queueId: 'default', policy: 'halt-on-failure' },
  CMD_ATTEST_TASK_COMPLETED: { taskId: 'task-1', confirmed: true },
  CMD_MOVE_TASK: { taskId: 'task-1', targetQueueId: 'q-2' },
  CMD_RETRY_PHASE_NOW: { queueId: 'default' },
  CMD_PAUSE_PHASE: { queueId: 'default' },
  CMD_RESUME_PHASE: { queueId: 'default' },
  CMD_RESTART_PHASE: { queueId: 'default', phaseId: 'plan' },
  CMD_SKIP_PHASE: { queueId: 'default', runId: 'run-1', phaseId: 'plan' },
  CMD_DISABLE_PHASE: { queueId: 'default', phaseId: 'plan' },
  CMD_ENABLE_PHASE: { queueId: 'default', phaseId: 'plan' },
  CMD_SET_PHASE_BREAKPOINT: { queueId: 'default', runId: 'run-1', phaseId: 'plan' },
  CMD_CLEAR_PHASE_BREAKPOINT: { queueId: 'default', runId: 'run-1', phaseId: 'plan' },
  CMD_SET_CONFIRM_SUPPRESSION: { actionKey: 'queue.clean-all', suppressed: true },
  CMD_SAVE_MODELS: { models: {} },
  CMD_SAVE_GENERAL_SETTINGS: { updates: {} },
  CMD_PING_BACKEND: { runner: 'claude' },
  CMD_SET_UNCONTAINED_BACKEND_GRANT: { kind: 'claude', granted: true },
  CMD_RERUN_FROM_HISTORY: { runId: 'run-1' },
  CMD_OPEN_HISTORY_ITEM_DETAILS: { id: 'run-1' },
  CMD_RESOLVE_AUDIT_POINTER: { runId: 'run-1' },
  CMD_RESOLVE_HISTORY_DESCRIPTION: { runId: 'run-1' },
  CMD_READ_FAILURE_RECORD: { queueId: 'default', taskId: 'task-1' },
  CMD_OPEN_DECISION_RECORD: { rowId: 'task-1' },
  CMD_SAVE_DEFINITION_DRAFT: {
    kind: 'phase',
    id: 'specify',
    expectedDraftVersion: 'no-draft',
    body: null
  },
  CMD_PUBLISH_DEFINITION: { kind: 'phase', id: 'specify', expectedDraftVersion: 'v1' },
  CMD_DEACTIVATE_DEFINITION: { kind: 'phase', id: 'specify', expectedDraftVersion: 'v1' },
  CMD_RESTORE_DEFINITION_VERSION: {
    kind: 'phase',
    id: 'specify',
    expectedDraftVersion: 'v1',
    fromVersionId: 'v1'
  },
  CMD_DISCARD_DEFINITION_DRAFT: { kind: 'phase', id: 'specify', expectedDraftVersion: 'v1' },
  CMD_PUBLISH_PACKAGE: {
    layers: [
      {
        kind: 'phase',
        expectedRevision: 'rev-phase-0',
        definitions: [{ id: 'specify', body: null }]
      }
    ]
  },
  CMD_READ_DEFINITION_VERSION: { kind: 'phase', id: 'specify', versionId: 'v2' },
  CMD_EXPORT_PROCESS_YAML: { resourceKind: 'phase', resourceId: 'specify' },
  CMD_PREFLIGHT_PROCESS_YAML: {},
  CMD_READ_PHASE_LOG: {
    selection: { queueId: 'default', taskId: 'task-1', pipelineId: 'speckit', phaseId: 'plan', iterationN: 1 }
  },
  CMD_START_PHASE_LOG_TAIL: {
    selection: { queueId: 'default', taskId: 'task-1', pipelineId: 'speckit', phaseId: 'plan', iterationN: 1 }
  },
  CMD_STOP_PHASE_LOG_TAIL: { sessionId: 'session-1' },
  CMD_ACK_PHASE_LOG_TAIL: { sessionId: 'session-1', batchSeq: 0 },
  CMD_READ_METRICS: {},
  CMD_READ_STORAGE_DETAILS: {},
  CMD_READ_USAGE_ACCOUNTING: { query: {} },
  CMD_READ_REPORT: { op: 'listSaved' },
  CMD_MUTATE_REPORT: { op: 'deleteSaved', reportId: 'rep-1', confirmed: true },
  CMD_LAUNCH_PIPELINE: { request: { pipelineId: 'default', ...EMPTY_LAUNCH_REQUEST } },
  CMD_LAUNCH_WORKFLOW: {
    workflowId: 'release',
    startNodeId: 'n-triage',
    request: { pipelineId: 'triage-flow', ...EMPTY_LAUNCH_REQUEST }
  },
  CMD_CONTINUE_WORKFLOW: {
    connectedRunId: 'connected-run-1',
    expectedRevision: 0,
    nodeId: 'n-ship',
    request: { pipelineId: 'ship-flow', ...EMPTY_LAUNCH_REQUEST }
  },
  CMD_REMOVE_CONNECTED_RUN: { connectedRunId: 'connected-run-1', confirmed: true },
  CMD_READ_EXECUTION_VISIBILITY: { op: 'runtimePosture' },
  CMD_OPEN_CHANGE_REVIEW: { op: 'cancelOpen' },
  CMD_DECIDE_PHASE_HANDOFF: {
    op: 'approve',
    handoffId: 'handoff-1',
    expectedRevision: 1,
    decisionId: 'dec-1'
  }
});

export function minimalValidCommand(
  type: CommandType,
  correlationId = `c-${type}`
): SidebarCommand {
  const payload = MINIMAL_VALID_PAYLOADS[type];
  const envelope = { type, correlationId };
  return (payload === undefined ? envelope : { ...envelope, payload }) as SidebarCommand;
}
