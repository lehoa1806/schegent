// Feature 100 (FR-R3-016) T505 — the effective catalog is the set of Active
// versions (FR-007).
//
// The redefinition needs no resolver rewrite, which is exactly why it needs a
// test. `effective` has always meant "the rows that resolved", and the rows have
// always been whatever the projection handed over; FR-006 changes what the
// projection can hand over, so the redefinition happens entirely upstream of the
// three `resolve*Catalog` functions and none of them mentions a version. That is
// the right shape and an invisible one. Without this file the property is held up
// by a single `if (definition.body === null) continue;` in `snapshot-rows.ts` and
// nothing states what depends on it.
//
// What is pinned, end to end for each of the three kinds: a store holding one
// published definition and one saved-but-unpublished draft resolves to an
// effective catalog containing the published one only, and the draft's body
// appears nowhere in the resolution — not in `effective`, not in `records`, and
// not as a Pipeline a Workflow node can address (FR-008, FR-009).
//
// This is deliberately the full path — snapshot, then `storedRows`, then the
// resolver — rather than the resolver alone. Handing a resolver a pre-filtered
// row list would test the filter's caller and assume the filter, and the filter is
// the entire mechanism.

import { describe, expect, it } from 'vitest';
import { storedDraftOnlyRows, storedRows } from '../../../src/catalog';
import { resolvePhaseCatalog } from '../../../src/config/process-catalog';
import { resolvePipelineCatalog } from '../../../src/config/pipeline-catalog';
import { resolveWorkflowCatalog } from '../../../src/config/workflow-catalog';
import type {
  CatalogKind,
  CatalogSnapshot,
  StoredDefinition
} from '../../../src/contracts/catalog-store';

const PUBLISHED = 'published-one';
const DRAFT_ONLY = 'draft-only-one';

/** A body that would resolve cleanly if the resolver were ever handed it. */
const PHASE_BODY = (id: string) => ({
  id,
  name: id,
  version: 1,
  instruction: 'Do the thing.',
  sideEffects: 'workspace',
  evidencePolicy: 'required'
});

const PIPELINE_BODY = (id: string) => ({
  id,
  name: id,
  version: 1,
  phases: ['plan']
});

const WORKFLOW_BODY = (id: string) => ({
  id,
  name: id,
  version: 1,
  nodes: [{ nodeId: 'a', phaseId: 'plan' }],
  connections: [],
  startNodeIds: ['a']
});

/**
 * A store holding one Active definition and one that is Draft-only.
 *
 * The Draft-only entry is the whole subject: `activeVersionId` and `body` are
 * `null` because nothing has been published, while `draftVersionId` and
 * `draftBody` carry the operator's unfinished work (FR-004, FR-006). Its
 * `draftBody` is a body that WOULD resolve — a malformed one would drop out for
 * the wrong reason and the test would pass while proving nothing.
 */
function snapshotWith(kind: CatalogKind, body: (id: string) => unknown): CatalogSnapshot {
  const base = {
    kind,
    status: 'effective' as const,
    createdAt: 1,
    updatedAt: 1,
    versions: []
  };
  const definitions: readonly StoredDefinition[] = [
    {
      ...base,
      id: PUBLISHED,
      activeVersionId: 'v1',
      body: body(PUBLISHED),
      draftVersionId: null,
      draftBody: null
    },
    {
      ...base,
      id: DRAFT_ONLY,
      activeVersionId: null,
      body: null,
      draftVersionId: 'v1',
      draftBody: body(DRAFT_ONLY)
    }
  ];
  return {
    storeFormatVersion: 1,
    definitions,
    faults: [],
    collectable: [],
    revisions: { phase: 'r1', pipeline: 'r1', workflow: 'r1' }
  };
}

describe('T505 — the effective Phase catalog is the Active versions only (FR-007)', () => {
  const resolved = resolvePhaseCatalog({
    rows: storedRows(snapshotWith('phase', PHASE_BODY), 'phase'),
    revision: 'r1'
  });

  it('resolves the published Phase', () => {
    expect(resolved.effective.map((definition) => definition.phaseId)).toEqual([PUBLISHED]);
  });

  it('does not resolve the draft-only Phase', () => {
    expect(resolved.effective.some((definition) => definition.phaseId === DRAFT_ONLY)).toBe(false);
  });

  it('does not even give the draft-only Phase a source record', () => {
    // Not merely absent from `effective` but absent from `records` too. A draft is
    // not a row awaiting repair, and `records` is read by launch, export, preflight
    // and the run planner — a draft there would be executable work.
    //
    // BUG-001 (101) corrected the rationale this comment used to carry. It said the
    // resolver "is never told it exists", which was the reason the Builder lost a
    // just-saved definition: the row existed nowhere, so the surface that has to
    // show it had nothing to show. The resolver IS told now, through
    // `draftOnlyRows`, and keeps the row in `draftOnlyRecords` — a second list this
    // assertion still holds over, because the separation is the point.
    expect(resolved.records.map((record) => record.phaseId)).toEqual([PUBLISHED]);
  });

  it('reports no error for the draft it never saw', () => {
    // The failure mode this rules out: a draft leaking in as an `invalid` row and
    // decorating the Builder with defects on work the operator is mid-way through.
    expect(resolved.records.flatMap((record) => record.errors)).toEqual([]);
  });
});

describe('T505 — the effective Pipeline catalog is the Active versions only (FR-007)', () => {
  const phaseCatalog = resolvePhaseCatalog({
    rows: [{ ...(PHASE_BODY('plan') as object) }],
    revision: 'r1'
  });
  const resolved = resolvePipelineCatalog({
    rows: storedRows(snapshotWith('pipeline', PIPELINE_BODY), 'pipeline'),
    revision: 'r1',
    phaseCatalog: phaseCatalog.effective
  });

  it('resolves the published Pipeline', () => {
    expect(resolved.effective.map((definition) => definition.pipelineId)).toEqual([PUBLISHED]);
  });

  it('does not resolve the draft-only Pipeline', () => {
    expect(resolved.records.map((record) => record.pipelineId)).toEqual([PUBLISHED]);
  });

  it('cannot be launched from a draft: the draft id is in neither list', () => {
    // FR-009 restated as an assertion. `effective` is what the launch surface
    // offers, `records` is what the Builder lists, and an unpublished Pipeline is
    // in neither.
    const everyId = [
      ...resolved.effective.map((definition) => definition.pipelineId),
      ...resolved.records.map((record) => record.pipelineId)
    ];
    expect(everyId).not.toContain(DRAFT_ONLY);
  });
});

describe('T505 — the effective Workflow catalog is the Active versions only (FR-007)', () => {
  const phaseCatalog = resolvePhaseCatalog({
    rows: [{ ...(PHASE_BODY('plan') as object) }],
    revision: 'r1'
  });
  const pipelineCatalog = {
    effective: [
      {
        pipelineId: 'standard',
        name: 'Standard',
        version: 1,
        phaseIds: ['plan'],
        inputs: [],
        outputs: [],
        bindings: [],
        recommendedNext: []
      }
    ],
    records: [
      {
        key: 'standard::0',
        pipelineId: 'standard',
        status: 'effective' as const,
        definition: {
          pipelineId: 'standard',
          name: 'Standard',
          version: 1,
          phaseIds: ['plan'],
          inputs: [],
          outputs: [],
          bindings: [],
          recommendedNext: []
        },
        display: {},
        errors: []
      }
    ]
  };
  const resolved = resolveWorkflowCatalog({
    rows: storedRows(snapshotWith('workflow', WORKFLOW_BODY), 'workflow'),
    revision: 'r1',
    phaseCatalog,
    pipelineCatalog
  });

  it('resolves the published Workflow', () => {
    expect(resolved.effective.map((definition) => definition.workflowId)).toEqual([PUBLISHED]);
  });

  it('does not resolve the draft-only Workflow', () => {
    expect(resolved.records.map((record) => record.workflowId)).toEqual([PUBLISHED]);
  });
});

describe('T505 — publication is the only way into the effective catalog', () => {
  it('the same definition resolves once its draft becomes the active version', () => {
    // The other half of the property, and the one that proves the tests above are
    // about the pointer rather than about the body: nothing changes but which
    // field holds it, and the definition appears.
    const snapshot = snapshotWith('phase', PHASE_BODY);
    const published: CatalogSnapshot = {
      ...snapshot,
      definitions: snapshot.definitions.map((definition) =>
        definition.id === DRAFT_ONLY
          ? {
              ...definition,
              activeVersionId: 'v1',
              body: definition.draftBody,
              draftVersionId: null,
              draftBody: null
            }
          : definition
      )
    };
    const resolved = resolvePhaseCatalog({
      rows: storedRows(published, 'phase'),
      revision: 'r1'
    });
    expect(resolved.effective.map((definition) => definition.phaseId).sort()).toEqual(
      [PUBLISHED, DRAFT_ONLY].sort()
    );
  });

  it('a draft body is never read by the projection the resolvers consume', () => {
    // The mechanism, asserted directly at the seam. Every kind, one statement: the
    // projection reads `body` and nothing else, so a change that fell back to
    // `draftBody` would put unpublished work in front of the runner.
    for (const [kind, body] of [
      ['phase', PHASE_BODY],
      ['pipeline', PIPELINE_BODY],
      ['workflow', WORKFLOW_BODY]
    ] as const) {
      const rows = storedRows(snapshotWith(kind, body), kind);
      expect(rows).toHaveLength(1);
      expect(JSON.stringify(rows)).not.toContain(DRAFT_ONLY);
    }
  });
});

// ---------------------------------------------------------------------------
// BUG-001 (101) — the draft rows the resolvers are now handed stay in their own list.
//
// The fix gave each resolver an optional `draftOnlyRows` so the Builder can list a
// saved-but-unpublished definition. That is a new way for a draft body to reach a
// resolver, and every property above is a statement about what a resolver must
// NOT do with one. Passing the rows and re-asserting the same properties is what
// keeps the fix from quietly becoming the leak the file was written to rule out.
// ---------------------------------------------------------------------------

describe('BUG-001 (101) — a draft row reaches `draftOnlyRecords` and nothing else', () => {
  const phaseSnapshot = snapshotWith('phase', PHASE_BODY);
  const phase = resolvePhaseCatalog({
    rows: storedRows(phaseSnapshot, 'phase'),
    draftOnlyRows: storedDraftOnlyRows(phaseSnapshot, 'phase'),
    revision: 'r1'
  });

  const planCatalog = resolvePhaseCatalog({
    rows: [{ ...(PHASE_BODY('plan') as object) }],
    revision: 'r1'
  });
  const pipelineSnapshot = snapshotWith('pipeline', PIPELINE_BODY);
  const pipeline = resolvePipelineCatalog({
    rows: storedRows(pipelineSnapshot, 'pipeline'),
    draftOnlyRows: storedDraftOnlyRows(pipelineSnapshot, 'pipeline'),
    revision: 'r1',
    phaseCatalog: planCatalog.effective
  });

  const standard = {
    pipelineId: 'standard',
    name: 'Standard',
    version: 1,
    phaseIds: ['plan'],
    inputs: [],
    outputs: [],
    bindings: [],
    recommendedNext: []
  };
  const workflowSnapshot = snapshotWith('workflow', WORKFLOW_BODY);
  const workflow = resolveWorkflowCatalog({
    rows: storedRows(workflowSnapshot, 'workflow'),
    draftOnlyRows: storedDraftOnlyRows(workflowSnapshot, 'workflow'),
    revision: 'r1',
    phaseCatalog: planCatalog,
    pipelineCatalog: {
      effective: [standard],
      records: [
        {
          key: 'standard::0',
          pipelineId: 'standard',
          status: 'effective' as const,
          definition: standard,
          display: {},
          errors: []
        }
      ]
    }
  });

  const KINDS = [
    { name: 'phase', resolved: phase, idOf: (row: { phaseId: string }) => row.phaseId },
    {
      name: 'pipeline',
      resolved: pipeline,
      idOf: (row: { pipelineId: string }) => row.pipelineId
    },
    {
      name: 'workflow',
      resolved: workflow,
      idOf: (row: { workflowId: string }) => row.workflowId
    }
  ] as const;

  describe.each(KINDS)('$name', ({ resolved, idOf }) => {
    it('carries the draft as its own source record', () => {
      // The half the Builder needs, and the half that did not exist before: without
      // this the operator saves a new definition and watches it vanish.
      expect(resolved.draftOnlyRecords.map((record) => idOf(record as never))).toEqual([
        DRAFT_ONLY
      ]);
    });

    it('keeps the draft out of `effective`', () => {
      // FR-007. `effective` is what a run gets.
      expect(JSON.stringify(resolved.effective)).not.toContain(DRAFT_ONLY);
    });

    it('keeps the draft out of `records`', () => {
      // FR-009 and hard rule 64. `records` is read by launch, export and preflight,
      // so a draft here is a definition the operator never published becoming
      // triggerable.
      expect(resolved.records.map((record) => idOf(record as never))).toEqual([PUBLISHED]);
    });

    it('reports no warning about the draft', () => {
      // A draft's defects belong to its author, not to the workspace's catalog
      // advisories — a soft-cap or duplicate warning raised by unpublished work
      // would be the host complaining about something it does not run.
      expect(resolved.warnings).toEqual([]);
    });
  });

  it('does not let a draft invalidate the published definition it shadows', () => {
    // The sharpest failure the two-list shape rules out. A new definition saved
    // under an id that is already published is a duplicate — and if the two lists
    // were checked together, the duplicate rule would flip the PUBLISHED row to
    // `invalid` and drop it from `effective`. An unpublished edit would then have
    // changed what runs, which is the one thing FR-009 forbids by name.
    const collidingSnapshot: CatalogSnapshot = {
      ...phaseSnapshot,
      definitions: phaseSnapshot.definitions.map((definition) =>
        definition.id === DRAFT_ONLY
          ? { ...definition, draftBody: PHASE_BODY(PUBLISHED) }
          : definition
      )
    };
    const resolved = resolvePhaseCatalog({
      rows: storedRows(collidingSnapshot, 'phase'),
      draftOnlyRows: storedDraftOnlyRows(collidingSnapshot, 'phase'),
      revision: 'r1'
    });
    expect(resolved.effective.map((definition) => definition.phaseId)).toEqual([PUBLISHED]);
    expect(resolved.records[0].status).toBe('effective');
    expect(resolved.records[0].errors).toEqual([]);
  });

  it('gives the two lists distinct record keys', () => {
    // The colliding case again, at the surface that consumes it: the Builder renders
    // both lists in one keyed `{#each}`, where two rows sharing a key is a render
    // error rather than a wrong badge.
    const collidingSnapshot: CatalogSnapshot = {
      ...phaseSnapshot,
      definitions: phaseSnapshot.definitions.map((definition) =>
        definition.id === DRAFT_ONLY
          ? { ...definition, draftBody: PHASE_BODY(PUBLISHED) }
          : definition
      )
    };
    const resolved = resolvePhaseCatalog({
      rows: storedRows(collidingSnapshot, 'phase'),
      draftOnlyRows: storedDraftOnlyRows(collidingSnapshot, 'phase'),
      revision: 'r1'
    });
    const keys = [
      ...resolved.records.map((record) => record.key),
      ...resolved.draftOnlyRecords.map((record) => record.key)
    ];
    expect(new Set(keys).size).toBe(keys.length);
  });
});

// ---------------------------------------------------------------------------
// Feature 101 (FR-R3-017) T024a — the consequence of FR-026b, at the layer that
// decides what a run gets.
//
// Everything above is about a definition with no active version. This is the
// state feature 101 makes reachable from the UI for the first time: a definition
// that IS live and has an unpublished edit sitting on top of it. Before 101, a
// Builder save republished the whole layer, so `'active-with-draft'` could not
// occur from the surface at all and this case had nothing to protect.
//
// T020-T022 assert the surface never moves the pointer. This asserts what that
// buys — SC-001a's headline claim, that saving does not change what a run uses.
// Without it the claim is checked only by the absence of a publish dispatch, and
// an absence is evidence about the caller, not about the resolution.
// ---------------------------------------------------------------------------

const EDITED_MARKER = 'edited-but-unpublished';

/** One definition, published, with a differing draft on top of it (FR-004). */
function activeWithDraft(kind: CatalogKind, body: (id: string) => unknown): CatalogSnapshot {
  const published = body(PUBLISHED) as Record<string, unknown>;
  return {
    storeFormatVersion: 1,
    definitions: [
      {
        kind,
        id: PUBLISHED,
        status: 'effective',
        createdAt: 1,
        updatedAt: 2,
        activeVersionId: 'v1',
        body: published,
        draftVersionId: 'v2',
        // A body that would resolve just as cleanly, differing only in a field the
        // assertion can see. A malformed draft would be excluded for the wrong
        // reason and the test would pass while proving nothing.
        draftBody: { ...published, name: EDITED_MARKER },
        versions: []
      }
    ],
    faults: [],
    collectable: [],
    revisions: { phase: 'r1', pipeline: 'r1', workflow: 'r1' }
  } as unknown as CatalogSnapshot;
}

describe('T024a — an unpublished save changes nothing about what a run uses (FR-026b, SC-001a)', () => {
  it('resolves the Phase at its published body, not its draft', () => {
    const resolved = resolvePhaseCatalog({
      rows: storedRows(activeWithDraft('phase', PHASE_BODY), 'phase'),
      revision: 'r1'
    });
    expect(resolved.effective).toHaveLength(1);
    expect(resolved.effective[0].name).toBe(PUBLISHED);
  });

  it('resolves the Pipeline at its published body, not its draft', () => {
    const phaseCatalog = resolvePhaseCatalog({
      rows: [{ ...(PHASE_BODY('plan') as object) }],
      revision: 'r1'
    });
    const resolved = resolvePipelineCatalog({
      rows: storedRows(activeWithDraft('pipeline', PIPELINE_BODY), 'pipeline'),
      revision: 'r1',
      phaseCatalog: phaseCatalog.effective
    });
    expect(resolved.effective).toHaveLength(1);
    expect(resolved.effective[0].name).toBe(PUBLISHED);
  });

  it('resolves the Workflow at its published body, not its draft', () => {
    const phaseCatalog = resolvePhaseCatalog({
      rows: [{ ...(PHASE_BODY('plan') as object) }],
      revision: 'r1'
    });
    const standard = {
      pipelineId: 'standard',
      name: 'Standard',
      version: 1,
      phaseIds: ['plan'],
      inputs: [],
      outputs: [],
      bindings: [],
      recommendedNext: []
    };
    const resolved = resolveWorkflowCatalog({
      rows: storedRows(activeWithDraft('workflow', WORKFLOW_BODY), 'workflow'),
      revision: 'r1',
      phaseCatalog,
      pipelineCatalog: {
        effective: [standard],
        records: [
          {
            key: 'standard::0',
            pipelineId: 'standard',
            status: 'effective' as const,
            definition: standard,
            display: {},
            errors: []
          }
        ]
      }
    });
    expect(resolved.effective).toHaveLength(1);
    expect(resolved.effective[0].name).toBe(PUBLISHED);
  });

  it('leaves the edited body out of the resolution entirely, for every kind', () => {
    // Not just out of `effective`: out of `records` and out of every display
    // projection too. A surface that rendered the draft as though it were live
    // would be the same defect one layer up.
    for (const [kind, body] of [
      ['phase', PHASE_BODY],
      ['pipeline', PIPELINE_BODY],
      ['workflow', WORKFLOW_BODY]
    ] as const) {
      const rows = storedRows(activeWithDraft(kind, body), kind);
      expect(JSON.stringify(rows)).not.toContain(EDITED_MARKER);
    }
  });
});
