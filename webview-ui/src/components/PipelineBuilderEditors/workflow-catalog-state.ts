// Feature 083 (US1, T037) — Workflow Builder draft state facade.
//
// Plain TypeScript, no Svelte runes and no DOM. R-23 decomposed cohesive sections into
// `workflow-graph-primitives.ts`, `workflow-condition-state.ts`,
// `workflow-candidate-block-state.ts`, and `workflow-draft-validation-state.ts` while
// preserving every public export on this module path and keeping `MAX_WORKFLOW_NESTING_DEPTH`
// declared directly here for `tests/lint/workflow-nesting-limit-parity.test.ts`.

import type {
  PipelineExecutionDefaults,
  PortablePhaseDefinition,
  PortablePipelineDefinition,
  PortableWorkflowDefinition,
  WorkflowBinding,
  WorkflowInputPort,
  WorkflowNode,
  WorkflowOutputPort
} from '../../lib/snapshot-types';
import type { MutableWorkflow } from './types';
import {
  addWorkflowConnection,
  addWorkflowNode,
  copyBinding,
  copyCandidateBlockControl,
  copyConnection,
  copyDecisionResults,
  copyNode,
  freeIdentifier,
  inRange,
  moveWorkflowConnection,
  moveWorkflowNode,
  removeWorkflowConnection,
  removeWorkflowNode,
  sourceRecordToMutableWorkflow,
  toSaveWorkflowRow,
  toggleWorkflowStartNode,
  updateWorkflowConnection,
  updateWorkflowNode,
  type WorkflowConnectionPatch
} from './workflow-graph-primitives';
import {
  WORKFLOW_NAME_MAX_LEN,
  buildChildWorkflowPreviewWithMaxDepth,
  type ChildWorkflowPreview
} from './workflow-draft-validation-state';

export type WorkflowNodeTarget =
  | string
  | { readonly kind: 'phase'; readonly phaseId: string }
  | { readonly kind: 'workflow'; readonly workflowId: string }
  | { readonly kind: 'pipeline'; readonly pipelineId: string };

export const MAX_WORKFLOW_NESTING_DEPTH = 8;

export type { PortablePhaseDefinition, WorkflowConnectionPatch };
export {
  addWorkflowConnection,
  addWorkflowNode,
  copyCandidateBlockControl,
  copyDecisionResults,
  moveWorkflowConnection,
  moveWorkflowNode,
  removeWorkflowConnection,
  removeWorkflowNode,
  sourceRecordToMutableWorkflow,
  toSaveWorkflowRow,
  toggleWorkflowStartNode,
  updateWorkflowConnection,
  updateWorkflowNode
};
export * from './workflow-condition-state';
export * from './workflow-candidate-block-state';
export {
  FIELD_ERROR_MESSAGE_MAX_LEN,
  MAX_VISIBLE_FIELD_ERRORS,
  WORKFLOW_DESCRIPTION_MAX_LEN,
  WORKFLOW_ID_PATTERN,
  WORKFLOW_LABEL_MAX_LEN,
  WORKFLOW_NAME_MAX_LEN,
  dependentWorkflowsForPhase,
  dependentWorkflowsForWorkflow,
  formatWorkflowSaveRejection,
  isWorkflowDirty,
  savedDefectsOutsideIssues,
  validateWorkflowDraft,
  visibleWorkflowDefects,
  workflowErrorAnchor,
  type ChildWorkflowPreview,
  type ChildWorkflowPreviewNode,
  type VisibleWorkflowDefects,
  type WorkflowDraftError,
  type WorkflowErrorAnchor
} from './workflow-draft-validation-state';

/** Drafts created in this webview so far; only ever incremented, never reset. */
let draftSequence = 0;

function nextDraftSourceKey(
  workflowId: string,
  takenSourceKeys: readonly string[] = []
): string {
  const taken = new Set(takenSourceKeys);
  let candidate: string;
  do {
    draftSequence += 1;
    candidate = `${workflowId}::draft-${draftSequence}`;
  } while (taken.has(candidate));
  return candidate;
}

/** A blank draft, with an id and sourceKey no row in the catalog already uses (M004). */
export function makeNewWorkflowDraft(
  takenIds: readonly string[],
  takenSourceKeys: readonly string[] = []
): MutableWorkflow {
  const workflowId = freeIdentifier('new-workflow', takenIds);
  return {
    workflowId,
    name: 'New Workflow',
    version: 1,
    nodes: [],
    connections: [],
    startNodeIds: [],
    sourceKey: nextDraftSourceKey(workflowId, takenSourceKeys),
    sourceStatus: 'effective',
    sourceErrors: [],
    persisted: false,
    derivedInputs: [],
    derivedOutputs: []
  };
}

/** A copy of `source` under a free id and sourceKey, unsaved (M004). */
export function makeDuplicateWorkflowDraft(
  source: MutableWorkflow,
  takenIds: readonly string[],
  takenSourceKeys: readonly string[] = []
): MutableWorkflow {
  const workflowId = freeIdentifier(`${source.workflowId}-copy`, takenIds);
  return {
    ...source,
    workflowId,
    name: `${source.name} (copy)`.slice(0, WORKFLOW_NAME_MAX_LEN),
    ...(source.inputs ? { inputs: source.inputs.map((port) => ({ ...port })) } : {}),
    ...(source.outputs ? { outputs: source.outputs.map((port) => ({ ...port })) } : {}),
    nodes: source.nodes.map(copyNode),
    connections: source.connections.map(copyConnection),
    ...(source.bindings ? { bindings: source.bindings.map(copyBinding) } : {}),
    startNodeIds: [...source.startNodeIds],
    ...(source.executionDefaults ? { executionDefaults: { ...source.executionDefaults } } : {}),
    ...(source.recommendedNext ? { recommendedNext: [...source.recommendedNext] } : {}),
    ...(source.control ? { control: copyCandidateBlockControl(source.control) } : {}),
    ...(source.decisionResults ? { decisionResults: copyDecisionResults(source.decisionResults) } : {}),
    sourceKey: nextDraftSourceKey(workflowId, takenSourceKeys),
    sourceStatus: 'effective',
    sourceErrors: [],
    persisted: false,
    derivedInputs: [],
    derivedOutputs: []
  };
}

export function makeWorkflowNodeDraft(
  workflow: MutableWorkflow,
  target: WorkflowNodeTarget
): WorkflowNode {
  const nodeId = freeIdentifier('node', workflow.nodes.map((node) => node.nodeId));
  if (typeof target === 'string') {
    return { nodeId, pipelineId: target };
  }
  if (target.kind === 'phase') {
    return { nodeId, kind: 'phase', phaseId: target.phaseId };
  }
  if (target.kind === 'workflow') {
    return { nodeId, kind: 'workflow', workflowId: target.workflowId };
  }
  return { nodeId, pipelineId: target.pipelineId };
}

export function appendWorkflowNode(
  workflow: MutableWorkflow,
  target: WorkflowNodeTarget
): MutableWorkflow {
  const first = workflow.nodes.length === 0;
  const node = makeWorkflowNodeDraft(workflow, target);
  const appended = addWorkflowNode(workflow, node);
  return first ? toggleWorkflowStartNode(appended, node.nodeId) : appended;
}

function buildDefaultEndpoint(
  node: WorkflowNode,
  pipelines: readonly PortablePipelineDefinition[],
  direction: 'in' | 'out',
  workflows: readonly Pick<PortableWorkflowDefinition, 'workflowId' | 'inputs' | 'outputs'>[] = []
): { readonly nodeId: string; readonly portId?: string } {
  if (node.kind === 'phase' || node.phaseId !== undefined) {
    return { nodeId: node.nodeId };
  }
  const ports = workflowPortIds(node, pipelines, direction, workflows);
  if (node.kind === 'workflow' || node.workflowId !== undefined) {
    return ports[0] ? { nodeId: node.nodeId, portId: ports[0] } : { nodeId: node.nodeId };
  }
  return { nodeId: node.nodeId, portId: ports[0] ?? '' };
}

export function insertWorkflowNodeAfter(
  workflow: MutableWorkflow,
  sourceNodeId: string,
  target: WorkflowNodeTarget,
  pipelines: readonly PortablePipelineDefinition[],
  workflows: readonly Pick<PortableWorkflowDefinition, 'workflowId' | 'inputs' | 'outputs'>[] = []
): MutableWorkflow {
  const source = workflow.nodes.find((node) => node.nodeId === sourceNodeId);
  if (!source) return workflow;
  const node = makeWorkflowNodeDraft(workflow, target);
  return addWorkflowConnection(addWorkflowNode(workflow, node), {
    from: buildDefaultEndpoint(source, pipelines, 'out', workflows),
    to: buildDefaultEndpoint(node, pipelines, 'in', workflows)
  });
}

export function spliceWorkflowNodeIntoConnection(
  workflow: MutableWorkflow,
  index: number,
  target: WorkflowNodeTarget,
  pipelines: readonly PortablePipelineDefinition[],
  workflows: readonly Pick<PortableWorkflowDefinition, 'workflowId' | 'inputs' | 'outputs'>[] = []
): MutableWorkflow {
  if (!inRange(index, workflow.connections.length)) return workflow;
  const connection = workflow.connections[index];
  if (connection === undefined || connection.from.nodeId === connection.to.nodeId) return workflow;
  const node = makeWorkflowNodeDraft(workflow, target);
  const inserted = addWorkflowNode(workflow, node);
  const rerouted = updateWorkflowConnection(inserted, index, {
    to: buildDefaultEndpoint(node, pipelines, 'in', workflows)
  });
  return addWorkflowConnection(rerouted, {
    from: buildDefaultEndpoint(node, pipelines, 'out', workflows),
    to: {
      nodeId: connection.to.nodeId,
      ...(connection.to.portId !== undefined ? { portId: connection.to.portId } : {}),
      ...(connection.to.kind !== undefined ? { kind: connection.to.kind } : {})
    }
  });
}

export function addWorkflowBranch(
  workflow: MutableWorkflow,
  sourceNodeId: string,
  pipelines: readonly PortablePipelineDefinition[],
  workflows: readonly Pick<PortableWorkflowDefinition, 'workflowId' | 'inputs' | 'outputs'>[] = []
): MutableWorkflow {
  const source = workflow.nodes.find((node) => node.nodeId === sourceNodeId);
  if (!source) return workflow;
  const outgoing = workflow.connections.filter((edge) => edge.from.nodeId === sourceNodeId);
  const target = workflow.nodes.find((node) => node.nodeId !== sourceNodeId) ?? source;
  const fallback = outgoing.length > 0 && !outgoing.some((edge) => edge.isDefault === true);
  return addWorkflowConnection(workflow, {
    from: buildDefaultEndpoint(source, pipelines, 'out', workflows),
    to: buildDefaultEndpoint(target, pipelines, 'in', workflows),
    ...(fallback ? { isDefault: true } : {})
  });
}

export function retargetWorkflowConnection(
  workflow: MutableWorkflow,
  index: number,
  end: 'from' | 'to',
  patch: { readonly nodeId?: string; readonly portId?: string; readonly kind?: 'node' | 'return' },
  pipelines: readonly PortablePipelineDefinition[],
  workflows: readonly Pick<PortableWorkflowDefinition, 'workflowId' | 'inputs' | 'outputs'>[] = []
): MutableWorkflow {
  if (!inRange(index, workflow.connections.length)) return workflow;
  const connection = workflow.connections[index];
  if (connection === undefined) return workflow;
  const current = connection[end];
  if (patch.nodeId !== undefined && patch.nodeId !== current.nodeId) {
    const node = workflow.nodes.find((entry) => entry.nodeId === patch.nodeId);
    const direction = end === 'from' ? 'out' : 'in';
    const nextEndpoint = node
      ? buildDefaultEndpoint(node, pipelines, direction, workflows)
      : { nodeId: patch.nodeId, portId: '' };
    return updateWorkflowConnection(workflow, index, { [end]: nextEndpoint });
  }
  if (end === 'to' && patch.kind === 'node' && !workflow.nodes.some((node) => node.nodeId === current.nodeId)) {
    const sourceNodeId = workflow.connections.at(index)?.from.nodeId;
    const target =
      workflow.nodes.find((node) => node.nodeId !== sourceNodeId) ??
      workflow.nodes.find((node) => node.nodeId === sourceNodeId);
    if (target) {
      return updateWorkflowConnection(workflow, index, { to: buildDefaultEndpoint(target, pipelines, 'in', workflows) });
    }
  }
  if (patch.portId !== undefined || patch.kind !== undefined) {
    const nextPortId = patch.portId !== undefined ? patch.portId : current.portId;
    const keptKind = (current as { kind?: 'node' | 'return' }).kind;
    const nextKind = end !== 'to' || patch.kind === 'node' ? undefined : (patch.kind ?? keptKind);
    return updateWorkflowConnection(workflow, index, {
      [end]: {
        nodeId: current.nodeId,
        ...(nextPortId !== undefined && nextPortId !== ''
          ? { portId: nextPortId }
          : nextPortId === '' && workflow.nodes.find((n) => n.nodeId === current.nodeId)?.pipelineId !== undefined
            ? { portId: '' }
            : {}),
        ...(nextKind !== undefined ? { kind: nextKind } : {})
      }
    });
  }
  return workflow;
}

export function workflowPortIds(
  node: WorkflowNode | undefined,
  pipelines: readonly PortablePipelineDefinition[],
  direction: 'in' | 'out',
  workflows: readonly Pick<PortableWorkflowDefinition, 'workflowId' | 'inputs' | 'outputs'>[] = []
): readonly string[] {
  if (node?.workflowId !== undefined) {
    const child = workflows.find((entry) => entry.workflowId === node.workflowId);
    if (!child) return [];
    const ports = direction === 'in' ? child.inputs : child.outputs;
    return Array.isArray(ports) ? ports.map((port) => port.portId) : [];
  }
  const pipeline = pipelines.find((entry) => entry.pipelineId === node?.pipelineId);
  if (!pipeline) return [];
  const ports = direction === 'in' ? pipeline.inputs : pipeline.outputs;
  return Array.isArray(ports) ? ports.map((port) => port.portId) : [];
}

export function addWorkflowInputPort(
  workflow: MutableWorkflow,
  port?: Partial<WorkflowInputPort>
): MutableWorkflow {
  const existing = workflow.inputs ?? [];
  const portId = port?.portId ?? freeIdentifier('input', existing.map((p) => p.portId));
  const next: WorkflowInputPort = {
    portId,
    label: port?.label ?? 'Input',
    type: port?.type ?? 'text',
    ...(port?.required !== undefined ? { required: port.required } : { required: true }),
    ...(port?.description !== undefined ? { description: port.description } : {})
  };
  return { ...workflow, inputs: [...existing, next] };
}

export function updateWorkflowInputPort(
  workflow: MutableWorkflow,
  index: number,
  patch: Partial<WorkflowInputPort>
): MutableWorkflow {
  const existing = workflow.inputs ?? [];
  if (!inRange(index, existing.length)) return workflow;
  const inputs = existing.map((port, i) => (i === index ? { ...port, ...patch } : port));
  return { ...workflow, inputs };
}

export function removeWorkflowInputPort(
  workflow: MutableWorkflow,
  index: number
): MutableWorkflow {
  const existing = workflow.inputs ?? [];
  if (!inRange(index, existing.length)) return workflow;
  return { ...workflow, inputs: existing.filter((_, i) => i !== index) };
}

export function addWorkflowOutputPort(
  workflow: MutableWorkflow,
  port?: Partial<WorkflowOutputPort>
): MutableWorkflow {
  const existing = workflow.outputs ?? [];
  const portId = port?.portId ?? freeIdentifier('output', existing.map((p) => p.portId));
  const next: WorkflowOutputPort = {
    portId,
    label: port?.label ?? 'Output',
    type: port?.type ?? 'markdown',
    ...(port?.required !== undefined ? { required: port.required } : { required: true }),
    ...(port?.description !== undefined ? { description: port.description } : {})
  };
  return { ...workflow, outputs: [...existing, next] };
}

export function updateWorkflowOutputPort(
  workflow: MutableWorkflow,
  index: number,
  patch: Partial<WorkflowOutputPort>
): MutableWorkflow {
  const existing = workflow.outputs ?? [];
  if (!inRange(index, existing.length)) return workflow;
  const outputs = existing.map((port, i) => (i === index ? { ...port, ...patch } : port));
  return { ...workflow, outputs };
}

export function removeWorkflowOutputPort(
  workflow: MutableWorkflow,
  index: number
): MutableWorkflow {
  const existing = workflow.outputs ?? [];
  if (!inRange(index, existing.length)) return workflow;
  return { ...workflow, outputs: existing.filter((_, i) => i !== index) };
}

export function addWorkflowBinding(
  workflow: MutableWorkflow,
  binding: WorkflowBinding
): MutableWorkflow {
  const existing = workflow.bindings ?? [];
  return { ...workflow, bindings: [...existing, copyBinding(binding)] };
}

export function updateWorkflowBinding(
  workflow: MutableWorkflow,
  index: number,
  binding: WorkflowBinding
): MutableWorkflow {
  const existing = workflow.bindings ?? [];
  if (!inRange(index, existing.length)) return workflow;
  const bindings = existing.map((entry, i) => (i === index ? copyBinding(binding) : entry));
  return { ...workflow, bindings };
}

export function removeWorkflowBinding(
  workflow: MutableWorkflow,
  index: number
): MutableWorkflow {
  const existing = workflow.bindings ?? [];
  if (!inRange(index, existing.length)) return workflow;
  return { ...workflow, bindings: existing.filter((_, i) => i !== index) };
}

export function updateWorkflowExecutionDefaults(
  workflow: MutableWorkflow,
  patch: Partial<PipelineExecutionDefaults>
): MutableWorkflow {
  const next: PipelineExecutionDefaults = {
    ...(workflow.executionDefaults ?? {}),
    ...patch
  };
  return { ...workflow, executionDefaults: next };
}

export function updateWorkflowRecommendedNext(
  workflow: MutableWorkflow,
  recommendedNext: readonly string[]
): MutableWorkflow {
  return { ...workflow, recommendedNext: [...recommendedNext] };
}

export function buildChildWorkflowPreview(
  workflowId: string,
  workflows: readonly { readonly workflowId: string; readonly name?: string; readonly nodes: readonly WorkflowNode[] }[],
  ancestorIds: readonly string[] = [],
  depth = 1
): ChildWorkflowPreview {
  return buildChildWorkflowPreviewWithMaxDepth(
    workflowId,
    workflows,
    ancestorIds,
    depth,
    MAX_WORKFLOW_NESTING_DEPTH
  );
}
