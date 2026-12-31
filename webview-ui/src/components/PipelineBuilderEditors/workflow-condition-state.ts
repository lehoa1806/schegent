// R-23 — Workflow connection condition authoring helpers extracted from `workflow-catalog-state.ts`.

import {
  WORKFLOW_NODE_TERMINAL_STATUSES,
  type WorkflowCondition,
  type WorkflowConditionLiteral,
  type WorkflowConditionOperand,
  type WorkflowConditionOperator
} from '../../lib/snapshot-types';
import type { MutableWorkflow } from './types';
import { inRange, updateWorkflowConnection } from './workflow-graph-primitives';

export const WORKFLOW_CONDITION_OPERAND_SOURCES = [
  'node-output',
  'node-status'
] as const satisfies readonly WorkflowConditionOperand['source'][];
export type WorkflowConditionOperandSource =
  (typeof WORKFLOW_CONDITION_OPERAND_SOURCES)[number];

/** `exists` takes no right operand, `in` takes a list, the rest take one literal. */
export type WorkflowConditionRightArity = 'none' | 'one' | 'list';

export function conditionRightArity(operator: WorkflowConditionOperator): WorkflowConditionRightArity {
  if (operator === 'exists') return 'none';
  if (operator === 'in') return 'list';
  return 'one';
}

/** A field-level edit to a condition. Values are edited through the helpers below. */
export interface WorkflowConditionPatch {
  readonly source?: WorkflowConditionOperandSource;
  readonly nodeId?: string;
  readonly field?: string;
  readonly operator?: WorkflowConditionOperator;
}

export function makeWorkflowCondition(nodeId: string): WorkflowCondition {
  return { left: { source: 'node-status', nodeId }, operator: 'equals', right: 'completed' };
}

/** The right operand as a list, whatever form it was authored in. */
export function conditionValues(
  condition: WorkflowCondition
): readonly WorkflowConditionLiteral[] {
  const right = condition.right;
  if (right === undefined) return [];
  return isLiteralList(right) ? right : [right];
}

export function updateWorkflowCondition(
  workflow: MutableWorkflow,
  index: number,
  patch: WorkflowConditionPatch
): MutableWorkflow {
  const current = conditionAt(workflow, index);
  if (current === null) return workflow;

  let left = current.left;
  if (patch.source !== undefined && patch.source !== left.source) {
    left =
      patch.source === 'node-output'
        ? { source: 'node-output', nodeId: left.nodeId, field: '' }
        : { source: 'node-status', nodeId: left.nodeId };
  }
  if (patch.nodeId !== undefined) left = { ...left, nodeId: patch.nodeId };
  if (patch.field !== undefined && left.source === 'node-output') {
    left = { ...left, field: patch.field };
  }

  const operator = patch.operator ?? current.operator;
  return writeCondition(workflow, index, left, operator, current.right);
}

/** Replace one authored value. Index 0 addresses the single slot of a scalar operator. */
export function updateWorkflowConditionValue(
  workflow: MutableWorkflow,
  index: number,
  valueIndex: number,
  value: WorkflowConditionLiteral
): MutableWorkflow {
  const current = conditionAt(workflow, index);
  if (current === null) return workflow;
  const values = conditionValues(current);
  if (!inRange(valueIndex, values.length)) return workflow;
  const next = values.map((entry, i) => (i === valueIndex ? value : entry));
  return writeCondition(workflow, index, current.left, current.operator, next);
}

/** Append an empty slot to an `in` list. A no-op for any other operator. */
export function addWorkflowConditionValue(
  workflow: MutableWorkflow,
  index: number
): MutableWorkflow {
  const current = conditionAt(workflow, index);
  if (current === null || conditionRightArity(current.operator) !== 'list') return workflow;
  const next = [...conditionValues(current), seedLiteral(current.left.source)];
  return writeCondition(workflow, index, current.left, current.operator, next);
}

/** Drop one value from an `in` list, never the last: an empty list is rejected. */
export function removeWorkflowConditionValue(
  workflow: MutableWorkflow,
  index: number,
  valueIndex: number
): MutableWorkflow {
  const current = conditionAt(workflow, index);
  if (current === null || conditionRightArity(current.operator) !== 'list') return workflow;
  const values = conditionValues(current);
  if (!inRange(valueIndex, values.length) || values.length <= 1) return workflow;
  const next = values.filter((_, i) => i !== valueIndex);
  return writeCondition(workflow, index, current.left, current.operator, next);
}

export function parseWorkflowConditionLiteral(text: string): WorkflowConditionLiteral {
  return text;
}

export function parseWorkflowPriority(text: string): number | undefined {
  const trimmed = text.trim();
  if (trimmed === '') return undefined;
  const value = Number(trimmed);
  return Number.isInteger(value) ? value : undefined;
}

export function formatWorkflowConditionLiteral(
  value: WorkflowConditionLiteral | undefined
): string {
  return value === undefined ? '' : String(value);
}

function conditionAt(workflow: MutableWorkflow, index: number): WorkflowCondition | null {
  if (!inRange(index, workflow.connections.length)) return null;
  const condition = workflow.connections[index]?.condition;
  return condition !== undefined && 'left' in condition ? condition : null;
}

function writeCondition(
  workflow: MutableWorkflow,
  index: number,
  left: WorkflowConditionOperand,
  operator: WorkflowConditionOperator,
  right: WorkflowCondition['right']
): MutableWorkflow {
  const reconciled = reconcileRight(right, operator, left.source);
  return updateWorkflowConnection(workflow, index, {
    condition: { left, operator, ...(reconciled !== undefined ? { right: reconciled } : {}) }
  });
}

function reconcileRight(
  right: WorkflowCondition['right'],
  operator: WorkflowConditionOperator,
  source: WorkflowConditionOperandSource
): WorkflowCondition['right'] {
  const arity = conditionRightArity(operator);
  if (arity === 'none') return undefined;
  const authored = right === undefined ? [] : isLiteralList(right) ? right : [right];
  const values = authored.filter(
    (value) => source !== 'node-status' || isTerminalStatus(value)
  );
  if (arity === 'list') return values.length > 0 ? values : [seedLiteral(source)];
  return values.length > 0 ? values[0] : seedLiteral(source);
}

function isLiteralList(
  right: WorkflowCondition['right']
): right is readonly WorkflowConditionLiteral[] {
  return Array.isArray(right);
}

function seedLiteral(source: WorkflowConditionOperandSource): WorkflowConditionLiteral {
  return source === 'node-status' ? WORKFLOW_NODE_TERMINAL_STATUSES[0] : '';
}

function isTerminalStatus(value: WorkflowConditionLiteral): boolean {
  return (
    typeof value === 'string' &&
    (WORKFLOW_NODE_TERMINAL_STATUSES as readonly string[]).includes(value)
  );
}
