import { describe, expect, it } from 'vitest';
import type {
  PhaseDefinition,
  PhaseSourceRecord
} from '../../../src/contracts/process-definitions';
import type {
  PipelineDefinition,
  PipelineSourceRecord
} from '../../../src/contracts/pipeline-definitions';
import type {
  WorkflowCatalogResolution,
  WorkflowSourceRecord
} from '../../../src/contracts/workflow-definitions';
import {
  WORKFLOW_CATALOG_SOFT_CAP,
  WORKFLOW_NODE_SOFT_CAP,
  resolveWorkflowCatalog,
  workflowSourceIdentity
} from '../../../src/config/workflow-catalog';

/** The revision the store reported for this catalog. Echoed back, never derived. */
const REVISION = 'rev-workflow-1';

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

/** The healthy catalog every test uses unless it is specifically about Pipeline drift. */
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

/** A valid chain of `count` Phase nodes, every node reachable. */
const chainRow = (id: string, count: number): Record<string, unknown> => {
  const nodes = Array.from({ length: count }, (_, index) => ({
    nodeId: `n${index}`,
    phaseId: 'plan'
  }));
  const connections = Array.from({ length: count - 1 }, (_, index) => ({
    from: { nodeId: `n${index}` },
    to: { nodeId: `n${index + 1}` }
  }));
  return { id, name: id, version: 1, nodes, connections, startNodeIds: ['n0'] };
};

const resolve = (input: {
  rows?: readonly unknown[];
  revision?: string;
  phases?: { effective: readonly PhaseDefinition[]; records: readonly PhaseSourceRecord[] };
  pipelines?: { effective: readonly PipelineDefinition[]; records: readonly PipelineSourceRecord[] };
}): WorkflowCatalogResolution =>
  resolveWorkflowCatalog({
    rows: input.rows,
    revision: input.revision ?? REVISION,
    phaseCatalog: input.phases ?? PHASES,
    pipelineCatalog: input.pipelines ?? PIPELINES
  });

const forId = (
  resolution: WorkflowCatalogResolution,
  workflowId: string
): readonly WorkflowSourceRecord[] =>
  resolution.records.filter((record) => record.workflowId === workflowId);

const codes = (record: WorkflowSourceRecord | undefined): string[] =>
  (record?.errors ?? []).map((error) => error.code);

const warningCodes = (resolution: WorkflowCatalogResolution): string[] =>
  resolution.warnings.map((warning) => warning.code);

describe('workflowSourceIdentity', () => {
  it('reads the authored id and the portable workflowId alike', () => {
    expect(workflowSourceIdentity({ id: 'from-legacy' }, 0)).toBe('from-legacy');
    expect(workflowSourceIdentity({ workflowId: 'from-portable' }, 0)).toBe('from-portable');
  });

  it('gives a row that can supply no id a synthetic slot keyed by position', () => {
    expect(workflowSourceIdentity({}, 0)).toBe('?invalid-1');
    expect(workflowSourceIdentity(42, 4)).toBe('?invalid-5');
    expect(workflowSourceIdentity({ id: '   ' }, 1)).toBe('?invalid-2');
  });
});

// Feature 099 (T496f, FR-042/FR-043) — `describe('resolveWorkflowCatalog —
// precedence (FR-025)')` is gone, and with it three cases whose subject was the
// selection among layers:
//
//   - 'selects the workspace row and shadows user and built-in for the same
//     workflowId'
//   - 'selects the user row when only user and built-in define the id'
//   - 'promotes the lower scope when the higher one is invalid'
//
// All three assert a winner picked from competing copies, and `shadowed` — the
// status they read to name the losers — is a deleted arm of
// `WorkflowSourceStatus`. With one layer a clean row is selected by existing, so
// there is no weaker variant of these to keep: rewriting them as "the only row
// wins" would assert nothing an implementation could fail.
//
// The fourth case survives below because it was never about precedence: two ids
// resolving independently is a property of the catalog whatever its shape.
describe('resolveWorkflowCatalog — ids resolve independently', () => {
  it('keeps two distinct ids independent of one another', () => {
    const resolution = resolve({ rows: [row('alpha'), row('beta')] });

    expect(resolution.effective.map((definition) => definition.workflowId).sort()).toEqual([
      'alpha',
      'beta'
    ]);
  });
});

describe('resolveWorkflowCatalog — invalid rows are retained (FR-031)', () => {
  it('keeps a structurally invalid row as an invalid record with its defects attached', () => {
    const resolution = resolve({ rows: [row('broken', { nodes: [] })] });

    const record = forId(resolution, 'broken')[0];
    expect(record?.status).toBe('invalid');
    expect(record?.definition).toBeNull();
    expect(codes(record)).toContain('non-empty-required');
    expect(resolution.effective).toEqual([]);
  });

  it('keeps a row whose graph is defective and attaches the graph defect', () => {
    const resolution = resolve({
      rows: [
        row('dangling', {
          connections: [
            {
              from: { nodeId: 'a', portId: 'plan' },
              to: { nodeId: 'ghost', portId: 'brief' }
            }
          ]
        })
      ]
    });

    const record = forId(resolution, 'dangling')[0];
    expect(record?.status).toBe('invalid');
    expect(codes(record)).toContain('unresolved-endpoint');
  });

  it('keeps a row that can supply no id under a synthetic slot that never resolves', () => {
    const resolution = resolve({ rows: [{ name: 'nameless' }] });

    expect(resolution.records).toHaveLength(1);
    expect(resolution.records[0]?.workflowId).toBe('?invalid-1');
    expect(resolution.records[0]?.status).toBe('invalid');
    expect(resolution.effective).toEqual([]);
  });
});

describe('resolveWorkflowCatalog — duplicates inside the catalog', () => {
  // Feature 099 (T496f) — 'does not treat the same id in two scopes as a
  // duplicate' is gone: there are no two scopes to spread the id across, so the
  // case cannot be constructed at all. Its point was that `duplicate-in-scope`
  // was keyed on (scope, id) rather than id alone; the key is now id alone, and
  // that IS the rule the first case asserts. The error code keeps its string for
  // host/webview parity while its meaning becomes "twice in the one catalog".
  it('invalidates both rows when a workflowId repeats', () => {
    const resolution = resolve({ rows: [row('dup', { name: 'first' }), row('dup', { name: 'second' })] });

    const records = forId(resolution, 'dup');
    expect(records).toHaveLength(2);
    expect(records.every((record) => record.status === 'invalid')).toBe(true);
    expect(records.every((record) => record.definition === null)).toBe(true);
    expect(records.every((record) => codes(record).includes('duplicate-in-scope'))).toBe(true);
    expect(resolution.effective).toEqual([]);
  });

  it('gives each row a distinct record key so two rows never collapse', () => {
    const resolution = resolve({ rows: [row('dup'), row('dup')] });

    const keys = resolution.records.map((record) => record.key);
    expect(new Set(keys).size).toBe(keys.length);
  });
});

describe('resolveWorkflowCatalog — revision (FR-044a)', () => {
  // Feature 099 (T496f) — replaces `describe('workflowLayerRevision')`, whose
  // four cases pinned a hash the resolver computed itself: stability across key
  // order, sensitivity to content, absent-equals-empty, and the per-scope echo.
  // The resolver no longer computes one — the store issues it — so the first
  // three now belong to the store's content hashing, where
  // `tests/unit/catalog/` asserts them. What is left here is the only part that
  // was ever this resolver's: the string it was handed is the string it reports.
  //
  // Deliberately not re-derived. A test that recomputed the hash would assert
  // that two copies of the same computation agree, and would pass against a
  // value the store never issued.
  it('reports back the revision the store issued, verbatim', () => {
    const resolution = resolve({ rows: [row('alpha')], revision: 'rev-issued-by-the-store' });

    expect(resolution.revision).toBe('rev-issued-by-the-store');
  });

  it('reports the issued revision even for an absent row list', () => {
    // An empty catalog still has a revision: it is what a save must present to
    // prove it read the state it is overwriting.
    expect(resolve({ rows: undefined, revision: 'rev-empty' }).revision).toBe('rev-empty');
  });
});

describe('resolveWorkflowCatalog — soft caps warn and never refuse (FR-032)', () => {
  it('pins both thresholds at the code-fixed value of 20', () => {
    expect(WORKFLOW_CATALOG_SOFT_CAP).toBe(20);
    expect(WORKFLOW_NODE_SOFT_CAP).toBe(20);
  });

  it('warns once past 20 definitions and still resolves every one of them', () => {
    const rows = Array.from({ length: 21 }, (_, index) => row(`wf-${index}`));
    const resolution = resolve({ rows });

    expect(warningCodes(resolution).filter((code) => code === 'workflow-soft-cap')).toHaveLength(1);
    expect(resolution.effective).toHaveLength(21);
    expect(resolution.records.every((record) => record.status === 'effective')).toBe(true);
  });

  it('does not warn at exactly 20 definitions', () => {
    const rows = Array.from({ length: 20 }, (_, index) => row(`wf-${index}`));

    expect(warningCodes(resolve({ rows }))).not.toContain('workflow-soft-cap');
  });

  // Feature 099 (T496f) — 'warns per scope so a breach in one does not hide a
  // breach in the other' is gone. It asserted the cap was counted per layer
  // rather than over the merged set; with one layer there is one count, which
  // the case above already pins at exactly one warning. The `-scope` suffix left
  // the warning code with it: it is now `workflow-soft-cap`.

  it('warns past 20 nodes in one Workflow and still resolves it', () => {
    const resolution = resolve({ rows: [chainRow('long', 21)] });

    expect(warningCodes(resolution)).toContain('workflow-soft-cap-nodes');
    expect(resolution.warnings.find((warning) => warning.code === 'workflow-soft-cap-nodes')?.message).toContain(
      'long'
    );
    expect(resolution.effective).toHaveLength(1);
    expect(resolution.records[0]?.status).toBe('effective');
  });

  it('does not warn at exactly 20 nodes', () => {
    expect(warningCodes(resolve({ rows: [chainRow('long', 20)] }))).not.toContain(
      'workflow-soft-cap-nodes'
    );
  });

  it('ignores an authored key that tries to raise the threshold', () => {
    const rows = Array.from({ length: 21 }, (_, index) => row(`wf-${index}`, { softCap: 100 }));

    expect(warningCodes(resolve({ rows }))).toContain('workflow-soft-cap');
  });
});

describe('resolveWorkflowCatalog — Phase drift (FR-016, FR-017, US3 scenario 4)', () => {
  it('surfaces a Workflow whose Phase became invalid as invalid rather than dropping it', () => {
    const resolution = resolve({
      rows: [row('stored')],
      phases: {
        effective: [],
        records: [invalidPhaseRecord('plan', "Phase 'plan' instruction is missing")]
      }
    });

    const record = forId(resolution, 'stored')[0];
    expect(record).toBeDefined();
    expect(record?.status).toBe('invalid');
    expect(codes(record)).toContain('phase-invalid');
    expect(record?.errors[0]?.message).toContain('instruction');
    expect(resolution.effective).toEqual([]);
  });

  it('reports unknown-phase when the Phase is absent from the catalog entirely', () => {
    const resolution = resolve({
      rows: [row('stored')],
      phases: { effective: [], records: [] }
    });

    expect(codes(forId(resolution, 'stored')[0])).toContain('unknown-phase');
  });

  it('does not report drift for a Phase that still resolves despite a retained invalid record', () => {
    const resolution = resolve({
      rows: [row('stored')],
      phases: {
        effective: [PLAN_PHASE],
        records: [invalidPhaseRecord('plan', 'retained broken copy'), effectivePhaseRecord(PLAN_PHASE)]
      }
    });

    expect(forId(resolution, 'stored')[0]?.status).toBe('effective');
  });
});

// T044 — the cases above each resolve a stored Workflow once. FR-031 is about the
// *transition*: the row was authored while its Phase was healthy, the Phase
// later broke, and the Library must still list the row so the operator can see it
// and repair it.
describe('resolveWorkflowCatalog — drift is a transition, not a deletion (FR-031, T044)', () => {
  const STORED = row('stored', { name: 'Ship It' });
  const BROKEN_PLAN = {
    effective: [] as readonly PhaseDefinition[],
    records: [invalidPhaseRecord('plan', "Phase 'gone' instruction is missing")]
  };

  it('resolves the stored Workflow as effective while its Phase is healthy', () => {
    const before = resolve({ rows: [STORED], phases: PHASES });

    expect(before.records).toHaveLength(1);
    expect(before.records[0]?.status).toBe('effective');
    expect(before.records[0]?.definition).not.toBeNull();
    expect(before.effective.map((workflow) => workflow.workflowId)).toEqual(['stored']);
  });

  it('keeps the same record after the Phase breaks, flipped to invalid', () => {
    const before = resolve({ rows: [STORED], phases: PHASES });
    const after = resolve({ rows: [STORED], phases: BROKEN_PLAN });

    // Same row count and same record key: the Library renders one row either way,
    // so the operator sees a Workflow that went bad rather than one that went away.
    expect(after.records).toHaveLength(before.records.length);
    expect(after.records[0]?.key).toBe(before.records[0]?.key);
    expect(after.records[0]?.workflowId).toBe('stored');

    expect(after.records[0]?.status).toBe('invalid');
    expect(after.records[0]?.definition).toBeNull();
  });

  it('carries the transitive cause naming the unresolved Phase detail', () => {
    const after = resolve({ rows: [STORED], phases: BROKEN_PLAN });
    const errors = after.records[0]?.errors ?? [];

    expect(errors.map((error) => error.code)).toContain('phase-invalid');
    const drift = errors.find((error) => error.code === 'phase-invalid');
    expect(drift?.message).toContain('gone');
    expect(drift?.field).toBe('nodes[0].phaseId');
  });

  it('preserves the authored display fields so the row is still identifiable', () => {
    const before = resolve({ rows: [STORED], phases: PHASES });
    const after = resolve({ rows: [STORED], phases: BROKEN_PLAN });

    // A row the operator cannot name is a row they cannot find and repair.
    expect(after.records[0]?.display).toEqual(before.records[0]?.display);
    expect(after.records[0]?.display.name).toBe('Ship It');
  });

  it('withholds the drifted Workflow from the effective set', () => {
    const after = resolve({ rows: [STORED], phases: BROKEN_PLAN });

    expect(after.effective).toEqual([]);
  });

  it('restores the Workflow once the Phase is repaired, without operator edits', () => {
    const repaired = resolve({ rows: [STORED], phases: PHASES });

    expect(repaired.records[0]?.status).toBe('effective');
    expect(repaired.records[0]?.errors).toEqual([]);
    expect(repaired.effective.map((workflow) => workflow.workflowId)).toEqual(['stored']);
  });
});

// Feature 254 (FR-R4-F07, C-T4, contract C6; FR-031, US5 AS4) — a stored Workflow whose condition can
// never match loads as invalid, and the Workflow beside it is untouched.
//
// The catalog resolves every row independently, so refusing one Workflow must not move another. The
// invalid one keeps its record for display (the Builder shows the defect) and is withheld from the
// effective set, so nothing can launch it; the valid one is effective as before.

describe('a stored Workflow with an unreachable condition (C-T4, FR-031)', () => {
  const unreachable = row('unreachable', {
    nodes: [
      { nodeId: 'a', phaseId: 'plan' },
      { nodeId: 'b', phaseId: 'plan' }
    ],
    connections: [
      {
        from: { nodeId: 'a' },
        to: { nodeId: 'b' },
        // An ordering operator on a node status: v1 operands are text, so this can never match.
        condition: { left: { source: 'node-status', nodeId: 'a' }, operator: 'greaterThan', right: 'completed' }
      }
    ],
    startNodeIds: ['a']
  });
  const healthy = row('healthy');

  it('loads invalid, carrying the distinct defect at the condition', () => {
    const resolution = resolve({ rows: [unreachable, healthy] });
    const record = forId(resolution, 'unreachable').at(0);
    expect(record?.status).toBe('invalid');
    expect(record?.definition).toBeNull();
    expect(codes(record)).toEqual(['condition-comparison-unsupported']);
    expect(record?.errors.at(0)?.field).toBe('connections[0].condition');
  });

  it('keeps the other Workflow effective', () => {
    const resolution = resolve({ rows: [unreachable, healthy] });
    const record = forId(resolution, 'healthy').at(0);
    expect(record?.status).toBe('effective');
    expect(codes(record)).toEqual([]);
  });

  it('withholds only the invalid Workflow from the effective set', () => {
    const resolution = resolve({ rows: [unreachable, healthy] });
    expect(resolution.effective.map((workflow) => workflow.workflowId)).toEqual(['healthy']);
  });

  it('is effective again once the condition is repaired, with no other change', () => {
    const repaired = row('unreachable', {
      ...unreachable,
      connections: [
        {
          from: { nodeId: 'a' },
          to: { nodeId: 'b' },
          condition: { left: { source: 'node-status', nodeId: 'a' }, operator: 'equals', right: 'completed' }
        }
      ]
    });
    const resolution = resolve({ rows: [repaired, healthy] });
    expect(resolution.effective.map((workflow) => workflow.workflowId).sort()).toEqual([
      'healthy',
      'unreachable'
    ]);
  });
});

// Feature 348 (`FR-R10-08` `S05`, FR-004): legacy Pipeline-node Workflows are retired and load
// as invalid (`legacy-pipeline-field`, repairable in the Builder) and excluded from `effective`.
describe('a stored row with a retired Pipeline node (Feature 348 S05)', () => {
  it('loads as invalid with legacy-pipeline-field and stays out of effective', () => {
    const legacyRow = {
      id: 'stored-legacy',
      name: 'stored-legacy',
      version: 1,
      nodes: [{ nodeId: 'a', pipelineId: 'standard' }],
      connections: [],
      startNodeIds: ['a']
    };
    const resolution = resolve({ rows: [legacyRow] });
    const record = forId(resolution, 'stored-legacy').at(0);
    expect(record?.status).toBe('invalid');
    expect(codes(record)).toContain('legacy-pipeline-field');
    expect(resolution.effective).toEqual([]);
  });
});
