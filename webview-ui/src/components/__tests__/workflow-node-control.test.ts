// How a step runs: once, repeated until a result field matches, or once per item.
//
// The inspector's Control tab offers the three as one choice. Choosing Repeat or For
// each seeds the same default control the two checkboxes used to seed, so a step
// switched on in the redesigned tab saves exactly what it saved before.

import { describe, expect, it } from 'vitest';
import {
  TYPED_CONDITION_OPERATORS,
  type PortableWorkflowDefinition,
  type TypedCondition,
  type TypedLeaf
} from '../../lib/snapshot-types';
import { validateTypedCondition } from '../../../../src/contracts/decision-results';
import {
  NODE_CONTROL_CHOICES,
  NODE_CONTROL_KINDS,
  controlForKind,
  controlKindOf,
  controlKindWord,
  defaultForEachControl,
  defaultRepeatControl,
  repeatConditionLeaf,
  withRepeatOperator,
  withRepeatValues
} from '../PipelineBuilderEditors/workflow-node-control';

const CHILD: PortableWorkflowDefinition = {
  workflowId: 'wf-child',
  name: 'Child',
  version: 1,
  inputs: [{ portId: 'itemPayload', label: 'Item', type: 'text', required: true }],
  outputs: [],
  nodes: [{ nodeId: 'n1', kind: 'phase', phaseId: 'p1' }],
  connections: [],
  startNodeIds: ['n1'],
  decisionResults: {
    version: 1,
    fields: [{ fieldId: 'score', type: 'boolean', required: true }],
    bindings: [{ fieldId: 'score', source: { kind: 'node-result', nodeId: 'n1', fieldId: 'score' } }]
  }
};

describe('controlKindOf', () => {
  it('reads a step with no control as running once', () => {
    expect(controlKindOf({})).toBe('once');
  });

  it('reads the kind of the control the step carries', () => {
    expect(controlKindOf({ control: defaultRepeatControl(null) })).toBe('repeat');
    expect(controlKindOf({ control: defaultForEachControl(null) })).toBe('for-each');
  });
});

describe('the default controls', () => {
  it('repeats until the first decision result field of the child is true', () => {
    expect(defaultRepeatControl(CHILD)).toEqual({
      version: 1,
      kind: 'repeat',
      maxIterations: 3,
      until: {
        version: 1,
        kind: 'typed',
        test: { left: { source: 'result-field', fieldId: 'score' }, operator: 'equals', right: true }
      },
      carry: [],
      onExhausted: 'pause'
    });
  });

  it('falls back to an approved field when the child declares no decision results', () => {
    const test = defaultRepeatControl(null).until.test;
    expect('left' in test ? test.left : null).toEqual({ source: 'result-field', fieldId: 'approved' });
  });

  it('feeds each item to the first input port of the child', () => {
    expect(defaultForEachControl(CHILD)).toEqual({
      version: 1,
      kind: 'for-each',
      collection: { source: 'workflow-input', portId: 'itemsFile' },
      itemInputPortId: 'itemPayload',
      maxItems: 50,
      onItemError: 'stop'
    });
  });

  it('falls back to an item port when the child declares no inputs', () => {
    expect(defaultForEachControl(null).itemInputPortId).toBe('item');
  });
});

describe('controlForKind', () => {
  it('clears the control for a step that runs once', () => {
    expect(controlForKind('once', CHILD)).toBeUndefined();
  });

  it('seeds the default control of the chosen kind', () => {
    expect(controlForKind('repeat', CHILD)).toEqual(defaultRepeatControl(CHILD));
    expect(controlForKind('for-each', CHILD)).toEqual(defaultForEachControl(CHILD));
  });
});

describe('the choices', () => {
  it('offers every kind once, in the order the tab lists them', () => {
    expect(NODE_CONTROL_CHOICES.map((choice) => choice.kind)).toEqual([...NODE_CONTROL_KINDS]);
    expect(NODE_CONTROL_KINDS).toEqual(['once', 'repeat', 'for-each']);
  });

  it('names each looping kind in the words the discard warning uses', () => {
    expect(controlKindWord('repeat')).toBe('Repeat');
    expect(controlKindWord('for-each')).toBe('For each');
  });
});

describe('M092 — Repeat stop-condition helpers', () => {
  it('repeatConditionLeaf returns the leaf for simple tests and null for grouped conditions', () => {
    const simple: TypedCondition = {
      version: 1,
      kind: 'typed',
      test: { left: { source: 'result-field', fieldId: 'score' }, operator: 'equals', right: 90 }
    };
    const grouped: TypedCondition = {
      version: 1,
      kind: 'typed',
      test: {
        any: [
          { left: { source: 'result-field', fieldId: 'score' }, operator: 'greaterThanOrEqual', right: 90 },
          { left: { source: 'result-field', fieldId: 'approved' }, operator: 'equals', right: true }
        ]
      }
    };
    expect(repeatConditionLeaf(simple)).toEqual(simple.test);
    expect(repeatConditionLeaf(grouped)).toBeNull();
  });

  it('withRepeatOperator produces host-valid conditions for all 8 operators from a numeric leaf', () => {
    const base: TypedLeaf = {
      left: { source: 'result-field', fieldId: 'score' },
      operator: 'equals',
      right: 90
    };
    for (const op of TYPED_CONDITION_OPERATORS) {
      const next = withRepeatOperator(base, op);
      const verdict = validateTypedCondition(
        { version: 1, kind: 'typed', test: next },
        'until',
        { scope: 'repeat-until' }
      );
      expect(verdict.ok, `operator=${op}: ${JSON.stringify(verdict)}`).toBe(true);
      if (op === 'exists') expect('right' in next).toBe(false);
      if (op === 'in') expect(Array.isArray(next.right)).toBe(true);
    }

    // Switching from `exists` (no right) to an ordering operator defaults right to 0.
    const fromExists = withRepeatOperator(
      { left: { source: 'result-field', fieldId: 'score' }, operator: 'exists' },
      'greaterThan'
    );
    expect(fromExists.right).toBe(0);
  });

  it('withRepeatValues keeps homogeneous parsed types and falls back to strings on mixed lists', () => {
    const base: TypedLeaf = {
      left: { source: 'result-field', fieldId: 'code' },
      operator: 'in',
      right: [1]
    };
    expect(withRepeatValues(base, ['1', '2', '3']).right).toEqual([1, 2, 3]);
    expect(withRepeatValues(base, ['1', 'alpha']).right).toEqual(['1', 'alpha']);
  });
});
