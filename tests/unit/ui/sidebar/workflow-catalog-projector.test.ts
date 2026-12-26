// Feature 083 (US1, T029) — projection guarantees C1–C13 from
// `specs/083-workflow-graph-builder/contracts/workflow-catalog-snapshot.md`.
//
// The projector is the last host stage before operator-authored strings reach
// the webview, so these tests pin the two properties that stop being provable
// once the shape drifts: every source row survives (C1) and every string is
// sanitized exactly once and bounded (C5, C7).
//
// Feature 099 (T496f, FR-042) — one layer. C1's "every row from every layer"
// becomes "every stored row", which is the same retention claim over the same
// rows; C2's precedence walk has nothing left to order, and the case it settled
// — one id claimed twice — is now settled by invalidating both.

import { describe, expect, it } from 'vitest';
import type {
  PhaseDefinition,
  PhaseSourceRecord
} from '../../../../src/contracts/process-definitions';
import type {
  PipelineDefinition,
  PipelineSourceRecord
} from '../../../../src/contracts/pipeline-definitions';
import type { WorkflowCatalogResolution } from '../../../../src/contracts/workflow-definitions';
import { resolveWorkflowCatalog } from '../../../../src/config/workflow-catalog';
import { deriveWorkflowPorts } from '../../../../src/config/workflow-derived-ports';
import { SanitizedLogger } from '../../../../src/lib/logger';
import {
  composeWorkflowCatalogProjection,
  projectWorkflowCatalog
} from '../../../../src/ui/sidebar/workflow-catalog-projector';

const STANDARD: PipelineDefinition = {
  pipelineId: 'standard',
  name: 'Standard',
  version: 1,
  phaseIds: ['plan'],
  inputs: [{ portId: 'brief', label: 'Brief', type: 'text' }],
  outputs: [{ portId: 'plan', label: 'Plan', type: 'markdown' }],
  bindings: [],
  recommendedNext: []
};

const effectiveRecord = (pipeline: PipelineDefinition): PipelineSourceRecord => ({
  key: `${pipeline.pipelineId}::0`,
  pipelineId: pipeline.pipelineId,
  status: 'effective',
  definition: pipeline,
  display: {},
  errors: []
});

const PIPELINES = {
  effective: [STANDARD],
  records: [effectiveRecord(STANDARD)]
};

const PLAN_PHASE: PhaseDefinition = {
  phaseId: 'plan',
  name: 'Plan',
  version: 1,
  instruction: 'Plan it.'
};

const effectivePhaseRecord = (phase: PhaseDefinition): PhaseSourceRecord => ({
  key: `${phase.phaseId}::0`,
  phaseId: phase.phaseId,
  status: 'effective',
  definition: phase,
  display: {},
  errors: []
});

const invalidPhaseRecord = (phaseId: string, message: string): PhaseSourceRecord => ({
  key: `${phaseId}::0`,
  phaseId,
  status: 'invalid',
  definition: null,
  display: {},
  errors: [{ phaseId, field: 'instruction', code: 'non-empty-required', message }]
});

const PHASES = {
  effective: [PLAN_PHASE],
  records: [effectivePhaseRecord(PLAN_PHASE)]
};

const row = (id: string, overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  id,
  name: id,
  version: 1,
  nodes: [{ nodeId: 'a', phaseId: 'plan' }],
  connections: [],
  startNodeIds: ['a'],
  ...overrides
});

/** Two Phase nodes with declared Workflow input/output ports. */
const pairRow = (id: string): Record<string, unknown> => ({
  id,
  name: id,
  version: 1,
  inputs: [{ portId: 'brief', label: 'Brief', type: 'text' }],
  outputs: [{ portId: 'plan', label: 'Plan', type: 'markdown' }],
  bindings: [
    { kind: 'output', nodeId: 'first', portId: 'plan', outputKey: 'plan', type: 'markdown' }
  ],
  nodes: [
    { nodeId: 'first', phaseId: 'plan' },
    { nodeId: 'second', phaseId: 'plan' }
  ],
  connections: [
    { from: { nodeId: 'first' }, to: { nodeId: 'second' } }
  ],
  startNodeIds: ['first']
});

/** The store's revision for the Workflow catalog, asserted by identity in C4. */
const SEEDED_WORKFLOW_REVISION = 'rev-workflow-projector';

const resolve = (input: {
  rows?: readonly unknown[];
  phases?: { effective: readonly PhaseDefinition[]; records: readonly PhaseSourceRecord[] };
  pipelines?: { effective: readonly PipelineDefinition[]; records: readonly PipelineSourceRecord[] };
}): WorkflowCatalogResolution =>
  resolveWorkflowCatalog({
    rows: input.rows ?? [],
    revision: SEEDED_WORKFLOW_REVISION,
    phaseCatalog: input.phases ?? PHASES,
    pipelineCatalog: input.pipelines ?? PIPELINES
  });

const sanitize = (value: string): string => new SanitizedLogger().sanitize(value);

const project = (input: Parameters<typeof resolve>[0]) =>
  projectWorkflowCatalog(resolve(input), {
    sanitize,
    effectivePipelines: (input.pipelines ?? PIPELINES).effective
  });

/** Every string leaf reachable from the projection, for the whole-shape scans. */
function strings(value: unknown, into: string[] = []): string[] {
  if (typeof value === 'string') into.push(value);
  else if (Array.isArray(value)) for (const entry of value) strings(entry, into);
  else if (value && typeof value === 'object') {
    for (const entry of Object.values(value)) strings(entry, into);
  }
  return into;
}

describe('projectWorkflowCatalog — record retention (C1, C2, C3)', () => {
  it('projects every stored row in authored order, including invalid ones', () => {
    const projection = project({
      rows: [row('alpha'), { id: 'broken', name: '' }, row('beta')]
    });
    expect(projection.state).toBe('ready');
    expect(projection.records.map((record) => [record.workflowId, record.status])).toEqual([
      ['alpha', 'effective'],
      ['broken', 'invalid'],
      ['beta', 'effective']
    ]);
  });

  // Feature 099 — the row that used to arrive `shadowed` was the second claim on
  // an id, kept so the operator could see and edit it. Two rows claiming one id
  // are both invalid now, but retention is the same guarantee: neither row is
  // dropped, and each is separately addressable.
  it('keeps both rows when two claim one id, rather than dropping either', () => {
    const projection = project({ rows: [row('dup'), row('dup', { name: 'second claim' })] });
    expect(projection.records.map((record) => [record.workflowId, record.status])).toEqual([
      ['dup', 'invalid'],
      ['dup', 'invalid']
    ]);
    expect(projection.effective).toEqual([]);
  });

  it('keys a record `${workflowId}::${index}`, keeping duplicate ids distinct', () => {
    const projection = project({ rows: [row('dup'), row('dup')] });
    expect(projection.records.map((record) => record.key)).toEqual(['dup::0', 'dup::1']);
  });

  it('projects only effective definitions in `effective`, never an invalid one', () => {
    const projection = project({ rows: [row('alpha'), { id: 'broken', name: '' }] });
    expect(projection.effective.map((definition) => definition.workflowId)).toEqual(['alpha']);
    expect(projection.records.find((record) => record.workflowId === 'broken')?.definition).toBeNull();
  });

  it('echoes the store revision the webview must send back as expectedRevision (C4)', () => {
    const resolution = resolve({ rows: [row('alpha')] });
    const projection = projectWorkflowCatalog(resolution, {
      sanitize,
      effectivePipelines: PIPELINES.effective
    });
    expect(projection.revision).toBe(resolution.revision);
    expect(projection.revision).toBe(SEEDED_WORKFLOW_REVISION);
    expect(projection).not.toHaveProperty('revisions');
  });
});

describe('projectWorkflowCatalog — sanitization and bounds (C5, C6, C7)', () => {
  it('sanitizes an authored secret out of a name exactly once', () => {
    const projection = project({
      rows: [row('alpha', { name: 'ghp_0123456789abcdefghijklmnopqrstuvwxyzAB build' })]
    });
    const name = projection.records[0]?.definition?.name ?? '';
    expect(name).not.toContain('ghp_0123456789');
    expect(name).toContain('build');
  });

  it('sanitizes node labels, connection endpoints, start ids, and display alike', () => {
    const secret = ['sk', '-ant-', 'api03-0123456789abcdefghijklmnopqrstuvwxyz0123456789'].join('');
    const projection = project({
      rows: [
        {
          id: 'alpha',
          name: 'Alpha',
          description: `see ${secret}`,
          version: 1,
          nodes: [{ nodeId: 'a', pipelineId: 'standard', label: `node ${secret}` }],
          connections: [],
          startNodeIds: ['a']
        }
      ]
    });
    expect(strings(projection).some((value) => value.includes(secret))).toBe(false);
  });

  it('sanitizes the ports, bindings, execution defaults and recommendations of a unified Workflow alike', () => {
    // These are the fields a unified Workflow carries that a Pipeline-backed one
    // did not copy raw: nothing about them is closed, so each can hold a secret.
    const secret = ['sk', '-ant-', 'api03-0123456789abcdefghijklmnopqrstuvwxyz0123456789'].join('');
    const resolution = resolveWorkflowCatalog({
      rows: [
        {
          workflowId: 'flow',
          name: 'Flow',
          version: 1,
          inputs: [
            {
              portId: 'brief',
              label: `Brief ${secret}`,
              type: 'text',
              required: true,
              description: `see ${secret}`
            }
          ],
          outputs: [
            {
              portId: 'report',
              label: `Report ${secret}`,
              type: 'markdown',
              required: true,
              description: `see ${secret}`
            }
          ],
          nodes: [{ nodeId: 'step', kind: 'phase', phaseId: 'specify' }],
          connections: [],
          bindings: [
            {
              kind: 'input',
              nodeId: 'step',
              inputKey: 'brief',
              source: { from: 'workflow-input', portId: 'brief' }
            },
            {
              kind: 'output',
              nodeId: 'step',
              portId: 'report',
              outputKey: 'report',
              type: 'markdown',
              label: `from ${secret}`
            }
          ],
          startNodeIds: ['step'],
          executionDefaults: { model: `claude ${secret}` },
          recommendedNext: [secret]
        }
      ],
      revision: 'w-rev-secret',
      phaseCatalog: {
        effective: [{ phaseId: 'specify', name: 'Specify', version: 1, instruction: 'Write spec' }],
        records: [
          {
            key: 'specify::0',
            phaseId: 'specify',
            status: 'effective',
            definition: { phaseId: 'specify', name: 'Specify', version: 1, instruction: 'Write spec' },
            display: {},
            errors: []
          }
        ]
      }
    });
    const projection = projectWorkflowCatalog(resolution, { sanitize, effectivePipelines: [] });
    const projected = projection.records.find((record) => record.workflowId === 'flow');
    // A record that failed validation carries no definition and would pass the
    // scan below for the wrong reason.
    expect(projected?.definition).toBeDefined();
    expect(strings(projection).some((value) => value.includes(secret))).toBe(false);
    expect(projected?.definition?.inputs?.at(0)?.label).toContain('Brief');
    expect(projected?.definition?.executionDefaults?.model).toContain('claude');
  });

  it('caps each projected error field at its declared length', () => {
    const projection = project({
      rows: [
        row('alpha', {
          nodes: [{ nodeId: 'a'.repeat(200), pipelineId: 'standard' }],
          startNodeIds: ['a'.repeat(200)]
        })
      ]
    });
    for (const error of projection.records[0]?.errors ?? []) {
      expect(error.field.length).toBeLessThanOrEqual(48);
      expect(error.code.length).toBeLessThanOrEqual(64);
      expect(error.message.length).toBeLessThanOrEqual(512);
    }
  });

  it('truncates a record past 20 errors and reports the truncation as a warning, never a drop', () => {
    const nodes = Array.from({ length: 25 }, (_, index) => ({
      nodeId: `n${index}`,
      pipelineId: `missing-${index}`
    }));
    const projection = project({
      rows: [row('alpha', { nodes, startNodeIds: ['n0'] })]
    });
    const record = projection.records[0];
    expect(record?.errors.length).toBe(20);
    expect(projection.warnings.map((warning) => warning.code)).toContain(
      'workflow-errors-truncated'
    );
  });

  it('projects no run identifier, session value, or absolute workspace path', () => {
    const projection = project({ rows: [pairRow('alpha')] });
    for (const value of strings(projection)) {
      expect(value.startsWith('/')).toBe(false);
      expect(value).not.toMatch(/[A-Za-z]:\\/);
      expect(value).not.toMatch(/\brunId\b|\bsessionId\b/);
    }
  });
});

describe('projectWorkflowCatalog — warnings, not errors (C8, C9)', () => {
  it('carries soft-cap breaches as warnings and keeps state ready', () => {
    const projection = project({
      rows: Array.from({ length: 21 }, (_, index) => row(`w${index}`))
    });
    expect(projection.state).toBe('ready');
    // Feature 099 — the cap was per scope and the code said so; one layer, one code.
    expect(projection.warnings.map((warning) => warning.code)).toContain('workflow-soft-cap');
  });

  it('projects a whole-catalog failure as state error with empty records', () => {
    const projection = composeWorkflowCatalogProjection(
      {
        getWorkflowCatalog: () => {
          throw new Error('catalog read failed');
        }
      },
      sanitize
    );
    expect(projection?.state).toBe('error');
    expect(projection?.records).toEqual([]);
    expect(projection?.effective).toEqual([]);
    expect(projection?.error?.code).toBe('workflow-catalog-unavailable');
  });

  it('projects state error when the Pipeline catalog the ports derive from throws', () => {
    const warnings: string[] = [];
    const projection = composeWorkflowCatalogProjection(
      {
        getWorkflowCatalog: () => resolve({ rows: [row('alpha')] }),
        getPipelineCatalog: () => {
          throw new Error('pipeline catalog read failed');
        }
      },
      sanitize,
      (message) => warnings.push(message)
    );
    expect(projection?.state).toBe('error');
    expect(warnings).toHaveLength(1);
  });

  it('projects no field at all when the host has not resolved a catalog yet', () => {
    expect(
      composeWorkflowCatalogProjection({ getWorkflowCatalog: () => undefined }, sanitize)
    ).toBeUndefined();
    expect(composeWorkflowCatalogProjection({}, sanitize)).toBeUndefined();
  });

  it('derives ports from the composer-supplied effective Pipeline catalog', () => {
    const projection = composeWorkflowCatalogProjection(
      {
        getWorkflowCatalog: () => resolve({ rows: [pairRow('alpha')] }),
        getPipelineCatalog: () => ({ effective: PIPELINES.effective })
      },
      sanitize
    );
    expect(projection?.records[0]?.derivedInputs).toEqual([
      { nodeId: 'first', portId: 'brief', label: 'Brief', type: 'text' }
    ]);
  });
});

describe('projectWorkflowCatalog — derived ports (C11)', () => {
  it('computes the same port surface the validator does, and never writes it back', () => {
    const resolution = resolve({ rows: [pairRow('alpha')] });
    const projection = projectWorkflowCatalog(resolution, {
      sanitize,
      effectivePipelines: PIPELINES.effective
    });
    const definition = resolution.records[0]?.definition;
    expect(definition).not.toBeNull();
    const expected = deriveWorkflowPorts(definition!, PIPELINES.effective);
    expect(projection.records[0]?.derivedInputs).toEqual(expected.inputs);
    expect(projection.records[0]?.derivedOutputs).toEqual(expected.outputs);
    expect(projection.records[0]?.derivedInputs).toEqual([
      { nodeId: 'first', portId: 'brief', label: 'Brief', type: 'text' }
    ]);
    expect(projection.records[0]?.derivedOutputs).toEqual([
      { nodeId: 'first', portId: 'plan', label: 'Plan', type: 'markdown' }
    ]);
    expect(definition).not.toHaveProperty('derivedInputs');
    expect(Object.keys(projection.effective[0] ?? {})).not.toContain('derivedInputs');
  });

  it('projects empty port lists for a record with no definition', () => {
    const projection = project({ rows: [{ id: 'broken', name: '' }] });
    expect(projection.records[0]?.derivedInputs).toEqual([]);
    expect(projection.records[0]?.derivedOutputs).toEqual([]);
  });
});

describe('projectWorkflowCatalog — authored order and Phase drift (C12, C13)', () => {
  it('preserves authored node and connection order with no sort', () => {
    const nodes = [
      { nodeId: 'zulu', phaseId: 'plan' },
      { nodeId: 'alpha', phaseId: 'plan' },
      { nodeId: 'mike', phaseId: 'plan' }
    ];
    const connections = [
      { from: { nodeId: 'alpha' }, to: { nodeId: 'mike' } },
      { from: { nodeId: 'zulu' }, to: { nodeId: 'alpha' } }
    ];
    const projection = project({
      rows: [row('alpha', { nodes, connections, startNodeIds: ['zulu'] })]
    });
    const definition = projection.records[0]?.definition;
    expect(definition?.nodes.map((node) => node.nodeId)).toEqual(['zulu', 'alpha', 'mike']);
    expect(definition?.connections.map((connection) => connection.from.nodeId)).toEqual([
      'alpha',
      'zulu'
    ]);
  });

  it('marks a Workflow whose node names an unknown Phase invalid and names the Phase', () => {
    const projection = project({
      rows: [row('alpha', { nodes: [{ nodeId: 'a', phaseId: 'nope' }] })]
    });
    const record = projection.records[0];
    expect(record?.status).toBe('invalid');
    expect(record?.errors.map((error) => error.code)).toContain('unknown-phase');
    expect(record?.errors.some((error) => error.message.includes('nope'))).toBe(true);
  });

  it('names the transitive cause when the referenced Phase is itself invalid', () => {
    const projection = project({
      rows: [row('alpha', { nodes: [{ nodeId: 'a', phaseId: 'broken' }] })],
      phases: {
        effective: [PLAN_PHASE],
        records: [effectivePhaseRecord(PLAN_PHASE), invalidPhaseRecord('broken', 'instruction "ghost" is missing')]
      }
    });
    const record = projection.records[0];
    expect(record?.status).toBe('invalid');
    expect(record?.errors.map((error) => error.code)).toContain('phase-invalid');
    expect(record?.errors.some((error) => error.message.includes('ghost'))).toBe(true);
  });

  it('projects unified Phase and child-Workflow compositions with inputs, outputs, bindings, executionDefaults, and recommendedNext without Pipeline definitions (FR-R5-F05-T02)', () => {
    const childRow = {
      workflowId: 'child-flow',
      name: 'Child Flow',
      version: 1,
      inputs: [{ portId: 'spec', label: 'Spec', type: 'text', required: true }],
      outputs: [{ portId: 'report', label: 'Report', type: 'markdown', required: true }],
      nodes: [{ nodeId: 'step-a', kind: 'phase', phaseId: 'specify', label: 'Specify Step' }],
      connections: [],
      bindings: [
        {
          kind: 'input',
          nodeId: 'step-a',
          inputKey: 'spec',
          type: 'text',
          required: true,
          source: { from: 'workflow-input', portId: 'spec' }
        },
        {
          kind: 'output',
          nodeId: 'step-a',
          portId: 'report',
          outputKey: 'report',
          type: 'markdown'
        }
      ],
      startNodeIds: ['step-a'],
      executionDefaults: { runner: 'claude', model: 'claude-sonnet-4-6', effort: 'high', timeoutSeconds: 600 },
      recommendedNext: ['parent-flow']
    };
    const parentRow = {
      workflowId: 'parent-flow',
      name: 'Parent Flow',
      version: 1,
      inputs: [{ portId: 'brief', label: 'Brief', type: 'text', required: true }],
      outputs: [{ portId: 'final', label: 'Final', type: 'markdown', required: true }],
      nodes: [
        { nodeId: 'p1', kind: 'phase', phaseId: 'specify', label: 'Draft Spec' },
        { nodeId: 'c1', kind: 'workflow', workflowId: 'child-flow', label: 'Run Child' }
      ],
      connections: [
        { from: { nodeId: 'p1' }, to: { nodeId: 'c1' }, handoff: 'manual' }
      ],
      bindings: [
        {
          kind: 'input',
          nodeId: 'p1',
          inputKey: 'brief',
          type: 'text',
          required: true,
          source: { from: 'workflow-input', portId: 'brief' }
        },
        {
          kind: 'input',
          nodeId: 'c1',
          inputKey: 'spec',
          source: { from: 'node-output', nodeId: 'p1', portId: 'spec-out' }
        },
        {
          kind: 'output',
          nodeId: 'c1',
          portId: 'final',
          sourcePortId: 'report'
        }
      ],
      startNodeIds: ['p1']
    };
    const resolution = resolveWorkflowCatalog({
      rows: [childRow, parentRow],
      revision: 'w-rev-1',
      phaseCatalog: {
        effective: [{ phaseId: 'specify', name: 'Specify', version: 1, instruction: 'Write spec' }],
        records: [
          {
            key: 'specify::0',
            phaseId: 'specify',
            status: 'effective',
            definition: { phaseId: 'specify', name: 'Specify', version: 1, instruction: 'Write spec' },
            display: {},
            errors: []
          }
        ]
      }
    });
    const projection = projectWorkflowCatalog(resolution, {
      sanitize,
      effectivePipelines: []
    });
    expect(projection.state).toBe('ready');
    expect(projection.effective).toHaveLength(2);
    const projectedChild = projection.records.find((r) => r.workflowId === 'child-flow')?.definition;
    const projectedParent = projection.records.find((r) => r.workflowId === 'parent-flow')?.definition;
    expect(projectedChild?.inputs).toEqual([{ portId: 'spec', label: 'Spec', type: 'text', required: true }]);
    expect(projectedChild?.outputs).toEqual([{ portId: 'report', label: 'Report', type: 'markdown', required: true }]);
    expect(projectedChild?.executionDefaults).toEqual({
      runner: 'claude',
      model: 'claude-sonnet-4-6',
      effort: 'high',
      timeoutSeconds: 600
    });
    expect(projectedChild?.recommendedNext).toEqual(['parent-flow']);
    expect(projectedParent?.nodes).toEqual([
      { nodeId: 'p1', kind: 'phase', phaseId: 'specify', label: 'Draft Spec' },
      { nodeId: 'c1', kind: 'workflow', workflowId: 'child-flow', label: 'Run Child' }
    ]);
    expect(projectedParent?.connections[0]?.handoff).toBe('manual');
    expect(projectedParent?.bindings).toHaveLength(3);
  });
});
