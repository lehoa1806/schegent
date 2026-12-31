// R-23 — Low-level pure Workflow graph copy, index, and mutator primitives shared
// across the Workflow Builder state modules without circular imports.

import {
  type CandidateBlockControl,
  type WorkflowBinding,
  type WorkflowCatalogSourceProjection,
  type WorkflowConnection,
  type WorkflowDecisionResults,
  type WorkflowNode
} from '../../lib/snapshot-types';
import type { SaveWorkflowRow } from '../../lib/definition-rows';
import type { MutableWorkflow } from './types';
import { plainClone } from '../../lib/plain-clone';

export function copyCandidateBlockControl(control: CandidateBlockControl): CandidateBlockControl {
  return {
    version: 1,
    kind: 'candidate-block',
    candidates: control.candidates.map((c) => ({
      candidateId: c.candidateId,
      nodeId: c.nodeId,
      ...(c.priority !== undefined ? { priority: c.priority } : {}),
      ...(c.maxAttempts !== undefined ? { maxAttempts: c.maxAttempts } : {}),
      ...(c.retry !== undefined ? { retry: { ...c.retry } } : {}),
      ...(c.allowUnverifiedTrial !== undefined ? { allowUnverifiedTrial: c.allowUnverifiedTrial } : {})
    })),
    ...(control.availabilityPolicy !== undefined ? { availabilityPolicy: control.availabilityPolicy } : {}),
    ...(control.maxDispatches !== undefined ? { maxDispatches: control.maxDispatches } : {}),
    ...(control.monitoringWindowMs !== undefined ? { monitoringWindowMs: control.monitoringWindowMs } : {}),
    ...(control.budget !== undefined ? { budget: { ...control.budget } } : {})
  };
}

export function copyDecisionResults(dr: WorkflowDecisionResults): WorkflowDecisionResults {
  return {
    version: 1,
    fields: dr.fields.map((f) => ({ ...f })),
    bindings: dr.bindings.map((b) => ({
      fieldId: b.fieldId,
      source: { ...b.source }
    }))
  };
}

export function copyNode(node: WorkflowNode): WorkflowNode {
  return {
    nodeId: node.nodeId,
    ...(node.kind !== undefined ? { kind: node.kind } : {}),
    ...(node.phaseId !== undefined ? { phaseId: node.phaseId } : {}),
    ...(node.workflowId !== undefined ? { workflowId: node.workflowId } : {}),
    ...(node.pipelineId !== undefined ? { pipelineId: node.pipelineId } : {}),
    ...(node.label !== undefined && node.label.trim().length > 0 ? { label: node.label } : {}),
    ...(node.control !== undefined ? { control: plainClone(node.control) } : {})
  };
}

export function copyBinding(binding: WorkflowBinding): WorkflowBinding {
  if (binding.kind === 'input') {
    return {
      kind: 'input',
      nodeId: binding.nodeId,
      inputKey: binding.inputKey,
      ...(binding.type !== undefined ? { type: binding.type } : {}),
      ...(binding.required !== undefined ? { required: binding.required } : {}),
      source:
        binding.source.from === 'workflow-input'
          ? { from: 'workflow-input', portId: binding.source.portId }
          : { from: 'node-output', nodeId: binding.source.nodeId, portId: binding.source.portId },
      ...(binding.selection !== undefined ? { selection: binding.selection } : {})
    };
  }
  return {
    kind: 'output',
    nodeId: binding.nodeId,
    portId: binding.portId,
    ...(binding.outputKey !== undefined ? { outputKey: binding.outputKey } : {}),
    ...(binding.sourcePortId !== undefined ? { sourcePortId: binding.sourcePortId } : {}),
    ...(binding.type !== undefined ? { type: binding.type } : {}),
    ...(binding.label !== undefined ? { label: binding.label } : {}),
    ...(binding.selection !== undefined ? { selection: binding.selection } : {})
  };
}

export function copyConnection(connection: WorkflowConnection): WorkflowConnection {
  return {
    from: {
      nodeId: connection.from.nodeId,
      ...(connection.from.portId !== undefined ? { portId: connection.from.portId } : {})
    },
    to: {
      nodeId: connection.to.nodeId,
      ...(connection.to.portId !== undefined ? { portId: connection.to.portId } : {}),
      ...(connection.to.kind !== undefined ? { kind: connection.to.kind } : {})
    },
    ...(connection.handoff !== undefined ? { handoff: connection.handoff } : {}),
    ...(connection.condition !== undefined
      ? {
        condition:
          'left' in connection.condition
            ? {
              left: { ...connection.condition.left },
              operator: connection.condition.operator,
              ...(connection.condition.right !== undefined
                ? {
                  right: Array.isArray(connection.condition.right)
                    ? [...connection.condition.right]
                    : connection.condition.right
                }
                : {})
            }
            : plainClone(connection.condition)
      }
      : {}),
    ...(connection.priority !== undefined ? { priority: connection.priority } : {}),
    ...(connection.isDefault !== undefined ? { isDefault: connection.isDefault } : {}),
    ...(connection.selection !== undefined ? { selection: connection.selection } : {}),
    // F15-FR-01: an authored handoff policy must survive any edge edit made in the builder.
    ...(connection.contextPolicy !== undefined ? { contextPolicy: plainClone(connection.contextPolicy) } : {})
  };
}

export function inRange(index: number, length: number): boolean {
  return Number.isInteger(index) && index >= 0 && index < length;
}

/** `null` when the move would leave the list, so the caller can no-op cleanly. */
export function movedWithin<T>(items: readonly T[], index: number, delta: number): T[] | null {
  const target = index + delta;
  if (!inRange(index, items.length) || !inRange(target, items.length)) return null;
  const next = [...items];
  const [moved] = next.splice(index, 1);
  if (moved === undefined) return null;
  next.splice(target, 0, moved);
  return next;
}

export function freeIdentifier(base: string, takenIds: readonly string[]): string {
  const taken = new Set(takenIds);
  if (!taken.has(base)) return base;
  for (let n = 2; n < 1000; n++) {
    const candidate = `${base}-${n}`;
    if (!taken.has(candidate)) return candidate;
  }
  return base;
}

export function readDisplayString(
  display: Readonly<Record<string, unknown>>,
  key: string
): string | undefined {
  const value = display[key];
  return typeof value === 'string' ? value : undefined;
}

export function readDisplayNumber(
  display: Readonly<Record<string, unknown>>,
  key: string
): number | undefined {
  const value = display[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

export function truncate(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}

export function sourceRecordToMutableWorkflow(
  record: WorkflowCatalogSourceProjection
): MutableWorkflow {
  const definition = record.definition;
  const display = record.display;
  return {
    workflowId: definition?.workflowId ?? readDisplayString(display, 'workflowId') ?? record.workflowId,
    name: definition?.name ?? readDisplayString(display, 'name') ?? '',
    ...(definition?.description !== undefined ? { description: definition.description } : {}),
    version: definition?.version ?? readDisplayNumber(display, 'version') ?? 1,
    ...(definition?.inputs !== undefined ? { inputs: definition.inputs.map((port) => ({ ...port })) } : {}),
    ...(definition?.outputs !== undefined ? { outputs: definition.outputs.map((port) => ({ ...port })) } : {}),
    nodes: (definition?.nodes ?? []).map(copyNode),
    connections: (definition?.connections ?? []).map(copyConnection),
    ...(definition?.bindings !== undefined ? { bindings: definition.bindings.map(copyBinding) } : {}),
    startNodeIds: [...(definition?.startNodeIds ?? [])],
    ...(definition?.executionDefaults !== undefined
      ? { executionDefaults: { ...definition.executionDefaults } }
      : {}),
    ...(definition?.recommendedNext !== undefined
      ? { recommendedNext: [...definition.recommendedNext] }
      : {}),
    ...(definition?.control !== undefined
      ? { control: copyCandidateBlockControl(definition.control) }
      : {}),
    ...(definition?.decisionResults !== undefined
      ? { decisionResults: copyDecisionResults(definition.decisionResults) }
      : {}),
    sourceKey: record.key,
    sourceStatus: record.status,
    sourceErrors: record.errors,
    persisted: true,
    derivedInputs: record.derivedInputs,
    derivedOutputs: record.derivedOutputs
  };
}

export function toSaveWorkflowRow(workflow: MutableWorkflow): SaveWorkflowRow {
  const description = workflow.description?.trim();
  const hasExecutionDefaults =
    workflow.executionDefaults !== undefined &&
    Object.values(workflow.executionDefaults).some((v) => v !== undefined && v !== '');
  return {
    workflowId: workflow.workflowId,
    name: workflow.name,
    ...(description ? { description } : {}),
    version: workflow.version,
    ...(workflow.inputs && workflow.inputs.length > 0
      ? { inputs: workflow.inputs.map((port) => ({ ...port })) }
      : {}),
    ...(workflow.outputs && workflow.outputs.length > 0
      ? { outputs: workflow.outputs.map((port) => ({ ...port })) }
      : {}),
    nodes: workflow.nodes.map(copyNode),
    connections: workflow.connections.map(copyConnection),
    ...(workflow.bindings && workflow.bindings.length > 0
      ? { bindings: workflow.bindings.map(copyBinding) }
      : {}),
    startNodeIds: [...workflow.startNodeIds],
    ...(hasExecutionDefaults ? { executionDefaults: { ...workflow.executionDefaults } } : {}),
    ...(workflow.recommendedNext && workflow.recommendedNext.length > 0
      ? { recommendedNext: [...workflow.recommendedNext] }
      : {}),
    ...(workflow.control !== undefined
      ? { control: copyCandidateBlockControl(workflow.control) }
      : {}),
    ...(workflow.decisionResults !== undefined
      ? { decisionResults: copyDecisionResults(workflow.decisionResults) }
      : {})
  };
}

/** Append a node. Appends, never inserts: authored order is the operator's. */
export function addWorkflowNode(workflow: MutableWorkflow, node: WorkflowNode): MutableWorkflow {
  return { ...workflow, nodes: [...workflow.nodes, copyNode(node)] };
}

/** Replace one node in place. An out-of-range index is a no-op. */
export function updateWorkflowNode(
  workflow: MutableWorkflow,
  index: number,
  patch: Partial<WorkflowNode>
): MutableWorkflow {
  if (!inRange(index, workflow.nodes.length)) return workflow;
  const nodes = workflow.nodes.map((node, i) =>
    i === index ? copyNode({ ...node, ...patch }) : node
  );
  return { ...workflow, nodes };
}

export function removeWorkflowNode(workflow: MutableWorkflow, index: number): MutableWorkflow {
  if (!inRange(index, workflow.nodes.length)) return workflow;
  const targetNode = workflow.nodes[index];
  if (targetNode === undefined) return workflow;
  const removedId = targetNode.nodeId;
  const nextBindings = workflow.bindings?.filter((binding) => {
    if (binding.nodeId === removedId) return false;
    if (binding.kind === 'input' && binding.source.from === 'node-output' && binding.source.nodeId === removedId) {
      return false;
    }
    return true;
  });
  const nextNodes = workflow.nodes
    .filter((_, i) => i !== index)
    .map((node) => {
      if (
        node.control?.kind === 'for-each' &&
        node.control.collection.source === 'node-output' &&
        node.control.collection.nodeId === removedId
      ) {
        return copyNode({
          ...node,
          control: {
            ...node.control,
            collection: { source: 'workflow-input', portId: node.control.collection.portId }
          }
        });
      }
      return node;
    });
  const nextDecisionResults = workflow.decisionResults
    ? {
        ...workflow.decisionResults,
        bindings: workflow.decisionResults.bindings.filter(
          (b) => !(b.source.kind === 'node-result' && b.source.nodeId === removedId)
        )
      }
    : undefined;
  const { control: existingControl, ...withoutControl } = workflow;
  const nextCandidates = existingControl?.candidates.filter((c) => c.nodeId !== removedId);
  const nextControl =
    existingControl && nextCandidates && nextCandidates.length > 0
      ? { ...existingControl, candidates: nextCandidates }
      : undefined;
  const nextStartNodeIds =
    nextControl !== undefined
      ? nextControl.candidates.map((c) => c.nodeId)
      : workflow.startNodeIds.filter((nodeId) => nodeId !== removedId);
  return {
    ...withoutControl,
    nodes: nextNodes,
    connections: workflow.connections.filter(
      (edge) => edge.from.nodeId !== removedId && edge.to.nodeId !== removedId
    ),
    ...(nextBindings !== undefined ? { bindings: nextBindings } : {}),
    ...(nextDecisionResults !== undefined ? { decisionResults: nextDecisionResults } : {}),
    ...(nextControl !== undefined ? { control: nextControl } : {}),
    startNodeIds: nextStartNodeIds
  };
}

/** Append a connection at the end of the authored list. */
export function addWorkflowConnection(
  workflow: MutableWorkflow,
  connection: WorkflowConnection
): MutableWorkflow {
  return { ...workflow, connections: [...workflow.connections, copyConnection(connection)] };
}

/** Replace one connection in place. An out-of-range index is a no-op. */
export type WorkflowConnectionPatch = {
  [K in keyof WorkflowConnection]?: WorkflowConnection[K] | undefined;
};

export function updateWorkflowConnection(
  workflow: MutableWorkflow,
  index: number,
  patch: WorkflowConnectionPatch
): MutableWorkflow {
  if (!inRange(index, workflow.connections.length)) return workflow;
  const connections = workflow.connections.map((edge, i) => {
    if (i !== index) return edge;
    const from = patch.from ?? edge.from;
    const to = patch.to ?? edge.to;
    const handoff = 'handoff' in patch ? patch.handoff : edge.handoff;
    const condition = 'condition' in patch ? patch.condition : edge.condition;
    const priority = 'priority' in patch ? patch.priority : edge.priority;
    const isDefault = 'isDefault' in patch ? patch.isDefault : edge.isDefault;
    const selection = 'selection' in patch ? patch.selection : edge.selection;
    const contextPolicy = 'contextPolicy' in patch ? patch.contextPolicy : edge.contextPolicy;
    return copyConnection({
      from,
      to,
      ...(handoff !== undefined ? { handoff } : {}),
      ...(condition !== undefined ? { condition } : {}),
      ...(priority !== undefined ? { priority } : {}),
      ...(isDefault !== undefined ? { isDefault } : {}),
      ...(selection !== undefined ? { selection } : {}),
      ...(contextPolicy !== undefined ? { contextPolicy } : {})
    });
  });
  return { ...workflow, connections };
}

/** Remove one connection by position, closing the gap. */
export function removeWorkflowConnection(
  workflow: MutableWorkflow,
  index: number
): MutableWorkflow {
  if (!inRange(index, workflow.connections.length)) return workflow;
  return { ...workflow, connections: workflow.connections.filter((_, i) => i !== index) };
}

/** Add or drop one allowed start, preserving the order the operator picked. */
export function toggleWorkflowStartNode(
  workflow: MutableWorkflow,
  nodeId: string
): MutableWorkflow {
  const startNodeIds = workflow.startNodeIds.includes(nodeId)
    ? workflow.startNodeIds.filter((entry) => entry !== nodeId)
    : [...workflow.startNodeIds, nodeId];
  return { ...workflow, startNodeIds };
}

/** Move one node `delta` places. Out-of-range on either end is a no-op. */
export function moveWorkflowNode(
  workflow: MutableWorkflow,
  index: number,
  delta: number
): MutableWorkflow {
  const nodes = movedWithin(workflow.nodes, index, delta);
  return nodes === null ? workflow : { ...workflow, nodes };
}

/** Move one connection `delta` places; the authored order is the tie-break. */
export function moveWorkflowConnection(
  workflow: MutableWorkflow,
  index: number,
  delta: number
): MutableWorkflow {
  const connections = movedWithin(workflow.connections, index, delta);
  return connections === null ? workflow : { ...workflow, connections };
}
