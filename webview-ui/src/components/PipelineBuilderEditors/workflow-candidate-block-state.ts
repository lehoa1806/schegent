// R-23 — Candidate-block authoring helpers extracted from `workflow-catalog-state.ts`.

import {
  DEFAULT_CANDIDATE_ATTEMPTS,
  DEFAULT_CANDIDATE_AVAILABILITY_POLICY,
  DEFAULT_CANDIDATE_BLOCK_DISPATCHES,
  DEFAULT_MONITORING_WINDOW_MS,
  MAX_CANDIDATES_PER_BLOCK,
  MIN_CANDIDATES_PER_BLOCK,
  type CandidateAvailabilityPolicy,
  type CandidateRetryPolicy,
  type CandidateSpec
} from '../../lib/snapshot-types';
import type { MutableWorkflow } from './types';
import {
  copyNode,
  freeIdentifier,
  inRange,
  removeWorkflowNode
} from './workflow-graph-primitives';

/**
 * Return an operator-facing reason if enabling a candidate block on `workflow`
 * would violate host candidate-block topology rules, or `null` when allowed (M091).
 */
export function candidateBlockEnableDisabledReason(workflow: MutableWorkflow): string | null {
  if (workflow.connections.length > 0) {
    return 'Remove all connections before enabling a candidate block.';
  }
  const hasNonPhaseNode = workflow.nodes.some(
    (n) => !(n.kind === 'phase' || (n.kind === undefined && n.phaseId !== undefined))
  );
  if (hasNonPhaseNode) {
    return 'Candidate blocks may contain only Phase steps.';
  }
  if (workflow.nodes.length > MAX_CANDIDATES_PER_BLOCK) {
    return `A candidate block supports at most ${MAX_CANDIDATES_PER_BLOCK} Phase steps.`;
  }
  return null;
}

/**
 * FR-R5-F32 (F32-T02) — Enable candidate-block control on a Workflow draft,
 * seeding 1..8 candidate rows from its existing Phase nodes (or creating one if empty).
 */
export function enableCandidateBlockControl(
  workflow: MutableWorkflow,
  defaultPhaseId = 'phase-1'
): MutableWorkflow {
  if (workflow.control !== undefined || candidateBlockEnableDisabledReason(workflow) !== null) {
    return workflow;
  }
  let nodes = [...workflow.nodes];
  if (nodes.length === 0) {
    nodes = [{ nodeId: 'cand-node-1', kind: 'phase', phaseId: defaultPhaseId }];
  }
  const phaseNodes = nodes.filter((n) => n.kind === 'phase' || n.phaseId !== undefined).slice(0, MAX_CANDIDATES_PER_BLOCK);
  const candidates: CandidateSpec[] = (phaseNodes.length > 0 ? phaseNodes : [nodes[0]!]).map((n, idx) => ({
    candidateId: freeIdentifier(`candidate-${idx + 1}`, []),
    nodeId: n.nodeId,
    priority: idx + 1,
    maxAttempts: DEFAULT_CANDIDATE_ATTEMPTS,
    allowUnverifiedTrial: false
  }));
  return {
    ...workflow,
    nodes,
    startNodeIds: candidates.map((c) => c.nodeId),
    control: {
      version: 1,
      kind: 'candidate-block',
      candidates,
      availabilityPolicy: DEFAULT_CANDIDATE_AVAILABILITY_POLICY,
      maxDispatches: DEFAULT_CANDIDATE_BLOCK_DISPATCHES,
      monitoringWindowMs: DEFAULT_MONITORING_WINDOW_MS
    }
  };
}

export function disableCandidateBlockControl(workflow: MutableWorkflow): MutableWorkflow {
  if (workflow.control === undefined) return workflow;
  const { control: _removed, ...rest } = workflow;
  return rest;
}

export function addCandidateRow(
  workflow: MutableWorkflow,
  phaseId = 'phase-1'
): MutableWorkflow {
  const control = workflow.control;
  if (!control || control.candidates.length >= MAX_CANDIDATES_PER_BLOCK) return workflow;
  const takenCandidateIds = control.candidates.map((c) => c.candidateId);
  const candidateId = freeIdentifier(`candidate-${control.candidates.length + 1}`, takenCandidateIds);
  const boundNodeIds = new Set(control.candidates.map((c) => c.nodeId));
  const unboundPhaseNode = workflow.nodes.find(
    (n) => (n.kind === 'phase' || n.phaseId !== undefined) && !boundNodeIds.has(n.nodeId)
  );
  let nodes = workflow.nodes;
  let targetNodeId: string;
  if (unboundPhaseNode) {
    targetNodeId = unboundPhaseNode.nodeId;
  } else {
    const takenNodeIds = workflow.nodes.map((n) => n.nodeId);
    targetNodeId = freeIdentifier(`cand-node-${control.candidates.length + 1}`, takenNodeIds);
    nodes = [...workflow.nodes, { nodeId: targetNodeId, kind: 'phase', phaseId }];
  }
  const nextCandidate: CandidateSpec = {
    candidateId,
    nodeId: targetNodeId,
    priority: control.candidates.length + 1,
    maxAttempts: DEFAULT_CANDIDATE_ATTEMPTS,
    allowUnverifiedTrial: false
  };
  const nextCandidates = [...control.candidates, nextCandidate];
  const nextStarts = Array.from(new Set([...workflow.startNodeIds, targetNodeId]));
  return {
    ...workflow,
    nodes,
    startNodeIds: nextStarts,
    control: {
      ...control,
      candidates: nextCandidates
    }
  };
}

export function removeCandidateRow(
  workflow: MutableWorkflow,
  index: number
): MutableWorkflow {
  const control = workflow.control;
  if (!control || control.candidates.length <= MIN_CANDIDATES_PER_BLOCK) return workflow;
  if (!inRange(index, control.candidates.length)) return workflow;
  const removed = control.candidates[index]!;
  const nodeIndex = workflow.nodes.findIndex((n) => n.nodeId === removed.nodeId);
  if (nodeIndex >= 0) return removeWorkflowNode(workflow, nodeIndex);
  const nextCandidates = control.candidates.filter((_, i) => i !== index);
  return {
    ...workflow,
    startNodeIds: nextCandidates.map((c) => c.nodeId),
    control: {
      ...control,
      candidates: nextCandidates
    }
  };
}

export function moveCandidateRow(
  workflow: MutableWorkflow,
  index: number,
  delta: number
): MutableWorkflow {
  const control = workflow.control;
  if (!control) return workflow;
  const targetIndex = index + delta;
  if (!inRange(index, control.candidates.length) || !inRange(targetIndex, control.candidates.length)) {
    return workflow;
  }
  const nextCandidates = [...control.candidates];
  const [moved] = nextCandidates.splice(index, 1);
  if (moved === undefined) return workflow;
  nextCandidates.splice(targetIndex, 0, moved);
  return {
    ...workflow,
    startNodeIds: nextCandidates.map((c) => c.nodeId),
    control: {
      ...control,
      candidates: nextCandidates
    }
  };
}

export interface CandidateRowPatch {
  readonly candidateId?: string;
  readonly nodeId?: string;
  readonly phaseId?: string;
  readonly priority?: number;
  readonly maxAttempts?: number;
  readonly retry?: CandidateRetryPolicy;
  readonly allowUnverifiedTrial?: boolean;
}

export function updateCandidateRow(
  workflow: MutableWorkflow,
  index: number,
  patch: CandidateRowPatch
): MutableWorkflow {
  const control = workflow.control;
  if (!control || !inRange(index, control.candidates.length)) return workflow;
  const current = control.candidates[index]!;
  const targetNodeId = patch.nodeId ?? current.nodeId;
  let nodes = workflow.nodes;
  if (patch.phaseId !== undefined) {
    const nextPhaseId = patch.phaseId;
    nodes = workflow.nodes.map((n) =>
      n.nodeId === targetNodeId
        ? copyNode({
            nodeId: n.nodeId,
            kind: 'phase' as const,
            phaseId: nextPhaseId,
            ...(n.label !== undefined ? { label: n.label } : {})
          })
        : n
    );
  }
  const updated: CandidateSpec = {
    candidateId: patch.candidateId ?? current.candidateId,
    nodeId: targetNodeId,
    ...(patch.priority !== undefined
      ? { priority: patch.priority }
      : current.priority !== undefined
        ? { priority: current.priority }
        : {}),
    ...(patch.maxAttempts !== undefined
      ? { maxAttempts: patch.maxAttempts }
      : current.maxAttempts !== undefined
        ? { maxAttempts: current.maxAttempts }
        : {}),
    ...(patch.retry !== undefined
      ? { retry: { ...patch.retry } }
      : current.retry !== undefined
        ? { retry: { ...current.retry } }
        : {}),
    ...(patch.allowUnverifiedTrial !== undefined
      ? { allowUnverifiedTrial: patch.allowUnverifiedTrial }
      : current.allowUnverifiedTrial !== undefined
        ? { allowUnverifiedTrial: current.allowUnverifiedTrial }
        : {})
  };
  const nextCandidates = control.candidates.map((c, i) => (i === index ? updated : c));
  return {
    ...workflow,
    nodes,
    control: {
      ...control,
      candidates: nextCandidates
    }
  };
}

export interface CandidateBlockPolicyPatch {
  readonly availabilityPolicy?: CandidateAvailabilityPolicy;
  readonly maxDispatches?: number;
  readonly monitoringWindowMs?: number;
  readonly maxMicrousd?: number | undefined;
}

export function updateCandidateBlockPolicy(
  workflow: MutableWorkflow,
  patch: CandidateBlockPolicyPatch
): MutableWorkflow {
  const control = workflow.control;
  if (!control) return workflow;
  const nextBudget =
    'maxMicrousd' in patch
      ? patch.maxMicrousd !== undefined
        ? ({ mode: 'strict-usd' as const, limitMicrousd: patch.maxMicrousd })
        : ({ mode: 'count-only' as const })
      : control.budget;
  const { budget: _oldBudget, ...restControl } = control;
  return {
    ...workflow,
    control: {
      ...restControl,
      ...(patch.availabilityPolicy !== undefined ? { availabilityPolicy: patch.availabilityPolicy } : {}),
      ...(patch.maxDispatches !== undefined ? { maxDispatches: patch.maxDispatches } : {}),
      ...(patch.monitoringWindowMs !== undefined ? { monitoringWindowMs: patch.monitoringWindowMs } : {}),
      ...(nextBudget !== undefined ? { budget: nextBudget } : {})
    }
  };
}
