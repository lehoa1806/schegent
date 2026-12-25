// How a step runs (FR-R5-F33 / FR-R5-F34): once, repeated until a result field
// matches, or once per item of a bounded collection.
//
// The inspector's Control tab offers the three as one choice. The two default
// controls moved here from `WorkflowNodeControlEditor.svelte` unchanged, so a step
// switched on from the choice saves what the old checkboxes saved.

import {
  DEFAULT_FOR_EACH_MAX_ITEMS,
  DEFAULT_FOR_EACH_ON_ITEM_ERROR,
  DEFAULT_REPEAT_ON_EXHAUSTED,
  isTypedLeafTest,
  type DecisionFieldValue,
  type ForEachControl,
  type PortableWorkflowDefinition,
  type RepeatControl,
  type TypedCondition,
  type TypedLeaf,
  type TypedOperator,
  type WorkflowNode,
  type WorkflowNodeControl
} from '../../lib/snapshot-types';
import { conditionRightArity } from './workflow-catalog-state';

/** The choices, in the order the Control tab lists them. */
export const NODE_CONTROL_KINDS = ['once', 'repeat', 'for-each'] as const;
export type NodeControlKind = (typeof NODE_CONTROL_KINDS)[number];

export interface NodeControlChoice {
  readonly kind: NodeControlKind;
  readonly title: string;
  readonly description: string;
}

export const NODE_CONTROL_CHOICES: readonly NodeControlChoice[] = [
  { kind: 'once', title: 'Once', description: 'Run the step a single time.' },
  { kind: 'repeat', title: 'Repeat until…', description: 'Rerun until a result field matches, up to a cap.' },
  { kind: 'for-each', title: 'For each…', description: 'Run once per item of a collection, in order.' }
];

const CONTROL_WORDS: Record<WorkflowNodeControl['kind'], string> = {
  repeat: 'Repeat',
  'for-each': 'For each'
};

const DEFAULT_REPEAT_ITERATIONS = 3;
const FALLBACK_RESULT_FIELD = 'approved';
const DEFAULT_COLLECTION_PORT = 'itemsFile';
const FALLBACK_ITEM_PORT = 'item';

export function controlKindOf(node: Pick<WorkflowNode, 'control'>): NodeControlKind {
  return node.control?.kind ?? 'once';
}

/** The name of a looping control, as the warning before discarding it says it. */
export function controlKindWord(kind: WorkflowNodeControl['kind']): string {
  return CONTROL_WORDS[kind];
}

/** Repeat until the child's first decision result field is true, three passes at most. */
export function defaultRepeatControl(child: PortableWorkflowDefinition | null): RepeatControl {
  const firstField = child?.decisionResults?.fields.at(0)?.fieldId ?? FALLBACK_RESULT_FIELD;
  return {
    version: 1,
    kind: 'repeat',
    maxIterations: DEFAULT_REPEAT_ITERATIONS,
    until: {
      version: 1,
      kind: 'typed',
      test: {
        left: { source: 'result-field', fieldId: firstField },
        operator: 'equals',
        right: true
      }
    },
    carry: [],
    onExhausted: DEFAULT_REPEAT_ON_EXHAUSTED
  };
}

/** Feed each item of a Workflow input file to the child's first input port. */
export function defaultForEachControl(child: PortableWorkflowDefinition | null): ForEachControl {
  const firstInputPort = child?.inputs?.at(0)?.portId ?? FALLBACK_ITEM_PORT;
  return {
    version: 1,
    kind: 'for-each',
    collection: { source: 'workflow-input', portId: DEFAULT_COLLECTION_PORT },
    itemInputPortId: firstInputPort,
    maxItems: DEFAULT_FOR_EACH_MAX_ITEMS,
    onItemError: DEFAULT_FOR_EACH_ON_ITEM_ERROR
  };
}

/** The control a step carries once this kind is chosen; none for a step that runs once. */
export function controlForKind(
  kind: NodeControlKind,
  child: PortableWorkflowDefinition | null
): WorkflowNodeControl | undefined {
  if (kind === 'repeat') return defaultRepeatControl(child);
  if (kind === 'for-each') return defaultForEachControl(child);
  return undefined;
}

const ORDERING_OPERATORS: ReadonlySet<TypedOperator> = new Set([
  'greaterThan',
  'greaterThanOrEqual',
  'lessThan',
  'lessThanOrEqual'
]);

/**
 * Return the simple comparison of a Repeat `until` condition, or `null` when it is a
 * grouped (`all` / `any`) condition that the simple editor must keep read-only (`M092`).
 */
export function repeatConditionLeaf(until: TypedCondition): TypedLeaf | null {
  return isTypedLeafTest(until.test) ? until.test : null;
}

/** Parse one user-typed literal into boolean, finite number, or raw string. */
export function parseRepeatRightLiteral(raw: string): DecisionFieldValue {
  const trimmed = raw.trim();
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  const num = Number(trimmed);
  if (trimmed.length > 0 && Number.isFinite(num)) return num;
  return raw;
}

/**
 * Switch the comparison operator of a simple Repeat stop condition while shaping `right`
 * to match the operator's arity (`exists` -> absent, `in` -> homogeneous list, others -> single value).
 */
export function withRepeatOperator(leaf: TypedLeaf, operator: TypedOperator): TypedLeaf {
  const arity = conditionRightArity(operator);
  if (arity === 'none') {
    return { left: leaf.left, operator };
  }
  if (arity === 'list') {
    const existing = leaf.right;
    const list: readonly DecisionFieldValue[] = Array.isArray(existing)
      ? existing.length > 0
        ? [...existing]
        : [true]
      : existing !== undefined
        ? [existing]
        : [true];
    return { left: leaf.left, operator, right: list };
  }
  const existing = leaf.right;
  const fallback: DecisionFieldValue = ORDERING_OPERATORS.has(operator) ? 0 : true;
  const scalar: DecisionFieldValue = Array.isArray(existing)
    ? (existing.at(0) ?? fallback)
    : existing !== undefined
      ? existing
      : fallback;
  return { left: leaf.left, operator, right: scalar };
}

/**
 * Replace the `in`-list values of a simple Repeat stop condition. Parses each text to its
 * literal type only when all items share one primitive type (the host rejects mixed-type lists);
 * otherwise keeps every item as a string (`M092`).
 */
export function withRepeatValues(leaf: TypedLeaf, texts: readonly string[]): TypedLeaf {
  const parsed = texts.map((text) => parseRepeatRightLiteral(text));
  const firstType = parsed.length > 0 ? typeof parsed.at(0) : 'string';
  const homogeneous = parsed.every((item) => typeof item === firstType);
  const values: readonly DecisionFieldValue[] = homogeneous ? parsed : [...texts];
  return { ...leaf, right: values };
}
