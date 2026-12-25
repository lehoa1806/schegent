import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve as resolvePath } from 'node:path';
import {
  WORKFLOW_ERROR_FIELD_MAX,
  WORKFLOW_ID_MAX_LEN,
  validateWorkflowDefinition
} from '../../../src/config/workflow-definition-validator';

const codes = (result: { readonly errors: readonly { readonly code: string }[] }): string[] =>
  result.errors.map((error) => error.code);

const fields = (result: { readonly errors: readonly { readonly field: string }[] }): string[] =>
  result.errors.map((error) => error.field);

// These cases use the pre-FR-R5-F08 node `pipelineId` shape, which the validator now refuses by
// default (feature 285 FR-010). They pin the stored-row read, which opts in as the Workflow catalog
// does (FR-011); the default is pinned in the legacy-fields block at the end of this file.
const validateStored = (
  raw: unknown,
  options: Parameters<typeof validateWorkflowDefinition>[1] = {}
): ReturnType<typeof validateWorkflowDefinition> =>
  validateWorkflowDefinition(raw, { allowLegacyPipelineId: true, ...options });

const validRow = (): Record<string, unknown> => ({
  id: 'design-then-implement',
  name: 'Design then implement',
  version: 1,
  nodes: [
    { nodeId: 'design', pipelineId: 'design-review' },
    { nodeId: 'implement', pipelineId: 'standard' }
  ],
  connections: [
    {
      from: { nodeId: 'design', portId: 'decision' },
      to: { nodeId: 'implement', portId: 'brief' }
    }
  ],
  startNodeIds: ['design']
});

describe('identity and grammar (FR-005)', () => {
  it('accepts a well-formed row and normalizes the authored id', () => {
    const result = validateStored(validRow());
    expect(result.errors).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.definition?.workflowId).toBe('design-then-implement');
  });

  it('accepts the portable workflowId key and normalizes it to the same internal shape', () => {
    const { id: _id, ...rest } = validRow();
    const portable = validateStored({ workflowId: 'design-then-implement', ...rest });
    const legacy = validateStored(validRow());
    expect(portable.errors).toEqual([]);
    expect(portable.definition).toEqual(legacy.definition);
  });

  it('rejects a row that authors both id and workflowId', () => {
    const result = validateStored({ ...validRow(), workflowId: 'design-then-implement' });
    expect(codes(result)).toContain('identity-ambiguous');
  });

  it('rejects a workflowId outside the portable grammar', () => {
    for (const bad of ['Design', '1design', 'design_then', 'design then', '-design', '']) {
      const result = validateStored({ ...validRow(), id: bad });
      expect(codes(result)).toContain('invalid-pattern');
    }
  });

  it('rejects a workflowId longer than 64 characters', () => {
    const long = `a${'b'.repeat(WORKFLOW_ID_MAX_LEN)}`;
    expect(long.length).toBe(WORKFLOW_ID_MAX_LEN + 1);
    const result = validateStored({ ...validRow(), id: long });
    expect(codes(result)).toContain('invalid-pattern');
  });

  it('accepts a workflowId of exactly 64 characters', () => {
    const exact = `a${'b'.repeat(WORKFLOW_ID_MAX_LEN - 1)}`;
    expect(exact.length).toBe(WORKFLOW_ID_MAX_LEN);
    const result = validateStored({ ...validRow(), id: exact });
    expect(result.errors).toEqual([]);
  });

  it('rejects a nodeId outside the portable grammar or over 64 characters', () => {
    const badPattern = validateStored({
      ...validRow(),
      nodes: [{ nodeId: 'Design', pipelineId: 'design-review' }],
      startNodeIds: ['Design']
    });
    expect(codes(badPattern)).toContain('invalid-pattern');
    expect(fields(badPattern)).toContain('nodes[0].nodeId');

    const tooLong = `a${'b'.repeat(WORKFLOW_ID_MAX_LEN)}`;
    const badLength = validateStored({
      ...validRow(),
      nodes: [{ nodeId: tooLong, pipelineId: 'design-review' }],
      startNodeIds: [tooLong]
    });
    expect(codes(badLength)).toContain('invalid-pattern');
  });

  it('bounds the reported field path so a deep connection path still fits the projection cap', () => {
    const result = validateStored({ ...validRow(), nodes: 'nope' });
    for (const field of fields(result)) {
      expect(field.length).toBeLessThanOrEqual(WORKFLOW_ERROR_FIELD_MAX);
    }
    expect(WORKFLOW_ERROR_FIELD_MAX).toBe(48);
  });
});

describe('name and version (FR-001)', () => {
  it('rejects an empty or whitespace-only name', () => {
    for (const bad of ['', '   ', '\t']) {
      const result = validateStored({ ...validRow(), name: bad });
      expect(codes(result)).toContain('invalid-length');
    }
  });

  it('rejects a non-string name', () => {
    const result = validateStored({ ...validRow(), name: 42 });
    expect(codes(result)).toContain('invalid-length');
  });

  it('rejects a version that is not a positive integer', () => {
    for (const bad of [0, -1, 1.5, Number.NaN, '1']) {
      const result = validateStored({ ...validRow(), version: bad });
      expect(codes(result)).toContain('positive-integer-required');
    }
  });

  it('defaults an absent version to 1', () => {
    const { version: _version, ...rest } = validRow();
    const result = validateStored(rest);
    expect(result.errors).toEqual([]);
    expect(result.definition?.version).toBe(1);
  });
});

describe('nodes (FR-002, FR-009)', () => {
  it('rejects a duplicate nodeId and names the duplicate', () => {
    const result = validateStored({
      ...validRow(),
      nodes: [
        { nodeId: 'design', pipelineId: 'design-review' },
        { nodeId: 'design', pipelineId: 'standard' }
      ]
    });
    expect(codes(result)).toContain('duplicate-node-id');
    const duplicate = result.errors.find((error) => error.code === 'duplicate-node-id');
    expect(duplicate?.message).toContain('design');
    expect(duplicate?.field).toBe('nodes[1].nodeId');
  });

  // Feature 285: a node with no target used to be read as a Pipeline node missing its
  // `pipelineId`. It is now `missing-node-target` even on the stored-row read, so the reason
  // names the current fields.
  it('rejects a node carrying no target as missing-node-target', () => {
    const missing = validateStored({
      ...validRow(),
      nodes: [{ nodeId: 'design' }],
      startNodeIds: ['design']
    });
    expect(codes(missing)).toContain('missing-node-target');
    expect(fields(missing)).toContain('nodes[0]');
    expect(fields(missing)).not.toContain('nodes[0].pipelineId');
  });

  it('rejects an empty node list', () => {
    const result = validateStored({ ...validRow(), nodes: [], startNodeIds: [] });
    expect(codes(result)).toContain('non-empty-required');
  });

  it('accepts two nodes referencing the same Pipeline (FR-003)', () => {
    const result = validateStored({
      ...validRow(),
      nodes: [
        { nodeId: 'first', pipelineId: 'standard' },
        { nodeId: 'second', pipelineId: 'standard' }
      ],
      connections: [
        { from: { nodeId: 'first', portId: 'plan' }, to: { nodeId: 'second', portId: 'brief' } }
      ],
      startNodeIds: ['first']
    });
    expect(result.errors).toEqual([]);
    expect(result.definition?.nodes).toHaveLength(2);
  });
});

describe('allowed starts (FR-015)', () => {
  it('rejects an empty start set', () => {
    const result = validateStored({ ...validRow(), startNodeIds: [] });
    expect(codes(result)).toContain('invalid-start-set');
  });

  it('rejects an absent start set', () => {
    const { startNodeIds: _starts, ...rest } = validRow();
    const result = validateStored(rest);
    expect(codes(result)).toContain('invalid-start-set');
  });

  it('rejects a start naming a node that does not exist', () => {
    const result = validateStored({ ...validRow(), startNodeIds: ['ghost'] });
    expect(codes(result)).toContain('invalid-start-set');
    const error = result.errors.find((entry) => entry.code === 'invalid-start-set');
    expect(error?.message).toContain('ghost');
  });

  it('accepts several allowed starts', () => {
    const result = validateStored({
      ...validRow(),
      startNodeIds: ['design', 'implement']
    });
    expect(result.errors).toEqual([]);
    expect(result.definition?.startNodeIds).toEqual(['design', 'implement']);
  });
});

describe('unrecognized authored fields round-trip (FR-007, SC-013)', () => {
  it('preserves unknown top-level keys without interpreting them, and keeps them out of display', () => {
    const result = validateStored({
      ...validRow(),
      futureField: { nested: true },
      anotherOne: 'kept'
    });

    expect(result.errors).toEqual([]);
    expect(result.unrecognized).toEqual({ futureField: { nested: true }, anotherOne: 'kept' });
    expect(Object.keys(result.display)).not.toContain('futureField');
    expect(Object.keys(result.display)).not.toContain('anotherOne');
    // The parsed definition is the recognized shape only — unknown keys never leak into it.
    expect(Object.keys(result.definition ?? {})).not.toContain('futureField');
  });

  it('reports no unrecognized keys for a row that authors only known fields', () => {
    const result = validateStored(validRow());
    expect(result.unrecognized).toEqual({});
  });

  it('exposes only scalar recognized fields through display', () => {
    const result = validateStored(validRow());
    expect(result.display.name).toBe('Design then implement');
    expect(result.display.id).toBe('design-then-implement');
    // Structural fields are read from `definition`, not re-flattened into `display`.
    expect(result.display.nodes).toBeUndefined();
  });
});

describe('defect accumulation (FR-019)', () => {
  it('reports every independent field defect in one pass rather than returning at the first', () => {
    const result = validateStored({
      id: 'Bad Id',
      name: '',
      version: 0,
      nodes: [
        { nodeId: 'design', pipelineId: 'design-review' },
        { nodeId: 'design', pipelineId: 'standard' }
      ],
      connections: [],
      startNodeIds: ['ghost']
    });

    expect(codes(result)).toEqual(
      expect.arrayContaining([
        'invalid-pattern',
        'invalid-length',
        'positive-integer-required',
        'duplicate-node-id',
        'invalid-start-set'
      ])
    );
    expect(result.ok).toBe(false);
    expect(result.definition).toBeNull();
  });

  it('rejects a non-object entry without throwing', () => {
    for (const bad of [null, undefined, 42, 'row', []]) {
      const result = validateStored(bad);
      expect(result.ok).toBe(false);
      expect(codes(result)).toContain('object-required');
    }
  });
});

describe('unified Workflow definition contract (FR-R5-F01-T01, T02, T03)', () => {
  it('accepts Phase-referenced and child-Workflow-referenced nodes, ports, handoff, return transitions, bindings, executionDefaults, and recommendedNext', () => {
    const result = validateWorkflowDefinition({
      id: 'unified-review-flow',
      name: 'Unified Review Flow',
      version: 1,
      inputs: [{ portId: 'spec-doc', label: 'Spec Doc', type: 'text', required: true }],
      outputs: [
        { portId: 'final-report', label: 'Final Report', type: 'markdown', required: true },
        { portId: 'rework-notes', label: 'Rework Notes', type: 'markdown', required: false }
      ],
      nodes: [
        { nodeId: 'specify', kind: 'phase', phaseId: 'specify' },
        { nodeId: 'sub-review', kind: 'workflow', workflowId: 'child-review' }
      ],
      connections: [
        {
          from: { nodeId: 'specify' },
          to: { nodeId: 'sub-review' },
          handoff: 'manual'
        },
        {
          from: { nodeId: 'sub-review' },
          to: { nodeId: 'return', kind: 'return' },
          handoff: 'auto'
        }
      ],
      bindings: [
        {
          kind: 'input',
          nodeId: 'specify',
          inputKey: 'spec-doc',
          source: { from: 'workflow-input', portId: 'spec-doc' }
        },
        {
          kind: 'output',
          nodeId: 'sub-review',
          portId: 'final-report',
          sourcePortId: 'report'
        }
      ],
      executionDefaults: {
        runner: 'claude',
        model: 'claude-3-7-sonnet',
        effort: 'high',
        timeoutSeconds: 600
      },
      recommendedNext: ['release-flow'],
      startNodeIds: ['specify']
    });

    expect(result.errors).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.definition?.nodes[0]?.phaseId).toBe('specify');
    expect(result.definition?.nodes[1]?.workflowId).toBe('child-review');
    expect(result.definition?.outputs?.[0]?.required).toBe(true);
    expect(result.definition?.outputs?.[1]?.required).toBe(false);
    expect(result.definition?.connections[0]?.handoff).toBe('manual');
    expect(result.definition?.connections[1]?.to.kind).toBe('return');
    expect(result.definition?.bindings).toHaveLength(2);
    expect(result.definition?.executionDefaults?.effort).toBe('high');
    expect(result.definition?.recommendedNext).toEqual(['release-flow']);
  });

  it('rejects positional phaseIndex addressing with index-addressing-forbidden', () => {
    const result = validateWorkflowDefinition({
      id: 'bad-index-wf',
      name: 'Bad Index WF',
      version: 1,
      nodes: [{ nodeId: 'specify', kind: 'phase', phaseId: 'specify' }],
      connections: [],
      bindings: [
        {
          kind: 'input',
          phaseIndex: 0,
          nodeId: 'specify',
          inputKey: 'brief',
          source: { from: 'workflow-input', portId: 'brief' }
        }
      ],
      startNodeIds: ['specify']
    });

    expect(codes(result)).toContain('index-addressing-forbidden');
  });

  it('rejects stored derivedInputs and derivedOutputs with derived-ports-not-storable', () => {
    const result = validateWorkflowDefinition({
      ...validRow(),
      derivedInputs: [],
      derivedOutputs: []
    });

    expect(codes(result)).toContain('derived-ports-not-storable');
  });

  it('validates all canonical fixtures in tests/fixtures/workflow-definitions/', () => {
    for (const file of [
      'linear-phase-workflow.json',
      'branching-review-workflow.json',
      'nested-parent-workflow.json'
    ]) {
      const raw = JSON.parse(
        readFileSync(
          resolvePath(__dirname, '../../fixtures/workflow-definitions', file),
          'utf8'
        )
      ) as unknown;
      const result = validateWorkflowDefinition(raw);
      expect(result.errors, file).toEqual([]);
      expect(result.ok, file).toBe(true);
    }
  });
});

describe('legacy Pipeline fields are refused by default (OD-2, feature 285 FR-010)', () => {
  const phaseRow = (): Record<string, unknown> => ({
    id: 'phase-flow',
    name: 'Phase flow',
    version: 1,
    nodes: [
      { nodeId: 'design', kind: 'phase', phaseId: 'design' },
      { nodeId: 'implement', kind: 'phase', phaseId: 'implement' }
    ],
    connections: [{ from: { nodeId: 'design' }, to: { nodeId: 'implement' } }],
    bindings: [
      {
        kind: 'input',
        nodeId: 'implement',
        inputKey: 'brief',
        source: { from: 'node-output', nodeId: 'design', portId: 'decision' }
      }
    ],
    startNodeIds: ['design']
  });

  const legacyNodeRow = (): Record<string, unknown> => ({
    ...phaseRow(),
    nodes: [
      { nodeId: 'design', pipelineId: 'design-review' },
      { nodeId: 'implement', kind: 'phase', phaseId: 'implement' }
    ]
  });

  const legacyBindingRow = (): Record<string, unknown> => ({
    ...phaseRow(),
    bindings: [
      {
        kind: 'input',
        nodeId: 'implement',
        inputKey: 'brief',
        source: { from: 'node-output', nodeId: 'design', outputKey: 'decision' }
      }
    ]
  });

  const errorFor = (
    result: ReturnType<typeof validateWorkflowDefinition>,
    field: string
  ): { readonly code: string; readonly message: string } | undefined =>
    result.errors.find((error) => error.field === field);

  it('refuses a node pipelineId with legacy-pipeline-field and names its replacement', () => {
    const result = validateWorkflowDefinition(legacyNodeRow());
    expect(result.ok).toBe(false);
    const error = errorFor(result, 'nodes[0].pipelineId');
    expect(error?.code).toBe('legacy-pipeline-field');
    expect(error?.message).toContain('pipelineId');
    expect(error?.message).toContain('phaseId');
    expect(error?.message).toContain('workflowId');
    expect(codes(result)).not.toContain('unknown-field');
    expect(codes(result)).not.toContain('missing-node-target');
  });

  it('refuses a binding source outputKey with legacy-pipeline-field and names portId', () => {
    const result = validateWorkflowDefinition(legacyBindingRow());
    expect(result.ok).toBe(false);
    const error = result.errors.find((entry) => entry.field.endsWith('.outputKey'));
    expect(error?.code).toBe('legacy-pipeline-field');
    expect(error?.message).toContain('outputKey');
    expect(error?.message).toContain('portId');
    expect(codes(result)).not.toContain('unknown-field');
  });

  it('still reads both fields when a caller opts in explicitly (FR-011)', () => {
    const node = validateWorkflowDefinition(legacyNodeRow(), { allowLegacyPipelineId: true });
    expect(node.errors).toEqual([]);
    expect(node.definition?.nodes.at(0)?.pipelineId).toBe('design-review');
    const binding = validateWorkflowDefinition(legacyBindingRow(), { allowLegacyPipelineId: true });
    expect(binding.errors).toEqual([]);
  });

  it('accepts a Phase-only row with no options', () => {
    expect(validateWorkflowDefinition(phaseRow()).errors).toEqual([]);
  });

  it('Round 10 M039: refuses reserved names prototype and constructor on non-node ids, while accepting constructor as a nodeId', () => {
    // workflowId
    for (const badId of ['prototype', 'constructor']) {
      const res = validateWorkflowDefinition({ ...phaseRow(), id: badId });
      expect(res.ok, `workflowId=${badId}`).toBe(false);
      expect(res.errors.some((e) => e.field === 'workflowId' && e.code === 'invalid-pattern')).toBe(true);
    }
    // portId (inputs & outputs)
    for (const badPort of ['prototype', 'constructor']) {
      const inRes = validateWorkflowDefinition({
        ...phaseRow(),
        inputs: [{ portId: badPort, label: 'Bad', type: 'text' }]
      });
      expect(inRes.ok, `input portId=${badPort}`).toBe(false);
      expect(inRes.errors.some((e) => e.field === 'inputs[0].portId' && e.code === 'invalid-pattern')).toBe(true);

      const outRes = validateWorkflowDefinition({
        ...phaseRow(),
        outputs: [{ portId: badPort, label: 'Bad', type: 'markdown' }]
      });
      expect(outRes.ok, `output portId=${badPort}`).toBe(false);
      expect(outRes.errors.some((e) => e.field === 'outputs[0].portId' && e.code === 'invalid-pattern')).toBe(true);
    }
    // phaseId & workflowId node target
    const badPhase = validateWorkflowDefinition({
      ...phaseRow(),
      nodes: [{ nodeId: 'design', kind: 'phase', phaseId: 'prototype' }],
      connections: [],
      bindings: [],
      startNodeIds: ['design']
    });
    expect(badPhase.ok).toBe(false);
    expect(badPhase.errors.some((e) => e.field === 'nodes[0].phaseId' && e.code === 'invalid-pattern')).toBe(true);

    // nodeId: prototype is refused, constructor is accepted for legacy Workflows
    const badNode = validateWorkflowDefinition({
      ...phaseRow(),
      nodes: [{ nodeId: 'prototype', kind: 'phase', phaseId: 'design' }],
      connections: [],
      bindings: [],
      startNodeIds: ['prototype']
    });
    expect(badNode.ok).toBe(false);
    expect(badNode.errors.some((e) => e.field === 'nodes[0].nodeId' && e.code === 'invalid-pattern')).toBe(true);

    const legacyConstructorNode = validateWorkflowDefinition({
      id: 'legacy-constructor-step',
      name: 'Legacy constructor step',
      version: 1,
      nodes: [{ nodeId: 'constructor', kind: 'phase', phaseId: 'design' }],
      connections: [],
      startNodeIds: ['constructor']
    });
    expect(legacyConstructorNode.errors).toEqual([]);
    expect(legacyConstructorNode.ok).toBe(true);
  });
});
