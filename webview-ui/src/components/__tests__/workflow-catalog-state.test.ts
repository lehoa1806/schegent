// Feature 083 (US1, T037) — Workflow Builder draft state.
//
// The module is plain TypeScript precisely so these rules are testable without a
// DOM. Three things are pinned here:
//
//   - authored node and connection order survives every draft operation
//     (FR-049) — add appends, edit replaces in place, remove closes the gap, and
//     nothing sorts;
//   - a host defect anchors to the control that produced it by parsing the field
//     path the host emits (`connections[2].to`, `nodes[0].nodeId`), with an
//     unrecognized or out-of-range path falling back to the Workflow level
//     rather than being dropped;
//   - the save row carries exactly the authored contract fields, so no
//     projection-only value (source status, scope badge, derived ports) can ride
//     back to the host.

import { describe, expect, it, vi } from 'vitest';
import {
  WORKFLOW_CONDITION_OPERATORS,
  WORKFLOW_NODE_TERMINAL_STATUSES,
  type PortablePipelineDefinition,
  type WorkflowCatalogSourceProjection,
  type WorkflowCondition,
  type WorkflowConditionOperator
} from '../../lib/snapshot-types';
import {
  addWorkflowBinding,
  addWorkflowBranch,
  addWorkflowConditionValue,
  addWorkflowConnection,
  addWorkflowInputPort,
  addWorkflowNode,
  addWorkflowOutputPort,
  appendWorkflowNode,
  buildChildWorkflowPreview,
  dependentWorkflowsForPhase,
  dependentWorkflowsForWorkflow,
  insertWorkflowNodeAfter,
  spliceWorkflowNodeIntoConnection,
  conditionRightArity,
  conditionValues,
  formatWorkflowConditionLiteral,
  formatWorkflowSaveRejection,
  isWorkflowDirty,
  makeDuplicateWorkflowDraft,
  makeNewWorkflowDraft,
  makeWorkflowCondition,
  parseWorkflowConditionLiteral,
  removeWorkflowConditionValue,
  removeWorkflowConnection,
  removeWorkflowNode,
  retargetWorkflowConnection,
  savedDefectsOutsideIssues,
  sourceRecordToMutableWorkflow,
  toSaveWorkflowRow,
  updateWorkflowExecutionDefaults,
  updateWorkflowRecommendedNext,
  updateWorkflowCondition,
  updateWorkflowConditionValue,
  updateWorkflowConnection,
  updateWorkflowNode,
  validateWorkflowDraft,
  visibleWorkflowDefects,
  workflowErrorAnchor,
  FIELD_ERROR_MESSAGE_MAX_LEN,
  MAX_VISIBLE_FIELD_ERRORS,
  WORKFLOW_CONDITION_OPERAND_SOURCES,
  WORKFLOW_LABEL_MAX_LEN,
  type WorkflowConditionRightArity,
  type WorkflowDraftError
} from '../PipelineBuilderEditors/workflow-catalog-state';
import type { MutableWorkflow } from '../PipelineBuilderEditors/types';

const RECORD: WorkflowCatalogSourceProjection = {
  key: 'release-train::0',
  workflowId: 'release-train',
  status: 'effective',
  definition: {
    workflowId: 'release-train',
    name: 'Release Train',
    description: 'Draft, then ship.',
    version: 2,
    // Deliberately not in dependency order: `ship` is listed first.
    nodes: [
      { nodeId: 'ship', pipelineId: 'release-pipeline' },
      { nodeId: 'draft', pipelineId: 'spec-pipeline' }
    ],
    connections: [
      { from: { nodeId: 'draft', portId: 'spec' }, to: { nodeId: 'ship', portId: 'brief' } }
    ],
    startNodeIds: ['draft']
  },
  display: {},
  errors: [],
  derivedInputs: [{ nodeId: 'draft', portId: 'goal', label: 'Goal', type: 'text' }],
  derivedOutputs: [{ nodeId: 'ship', portId: 'log', label: 'Log', type: 'markdown' }]
};

const row = (): MutableWorkflow => sourceRecordToMutableWorkflow(RECORD);

const error = (field: string): WorkflowDraftError => ({
  field,
  code: 'invalid-pattern',
  message: 'nope'
});

describe('sourceRecordToMutableWorkflow', () => {
  it('carries the authored graph and the source metadata the Library renders', () => {
    // Feature 099 (T496f, FR-042) — `scope` was the projection metadata the
    // Library rendered as a badge, and it goes with the layer tier. `sourceKey`
    // stays and is what distinguishes two rows claiming one id.
    const workflow = row();
    expect(workflow.workflowId).toBe('release-train');
    expect(workflow.version).toBe(2);
    expect(workflow.sourceStatus).toBe('effective');
    expect(workflow.sourceKey).toBe('release-train::0');
    expect(workflow.persisted).toBe(true);
    expect(workflow.nodes.map((node) => node.nodeId)).toEqual(['ship', 'draft']);
  });

  it('copies the nested graph rather than aliasing the projection', () => {
    const workflow = row();
    // Structural equality but no shared references, down to the endpoints: the
    // projection is host-owned and a draft edit must not reach into it.
    expect(workflow.nodes[0]).toEqual(RECORD.definition?.nodes[0]);
    expect(workflow.nodes[0]).not.toBe(RECORD.definition?.nodes[0]);
    expect(workflow.connections[0]).not.toBe(RECORD.definition?.connections[0]);
    expect(workflow.connections[0].from).not.toBe(RECORD.definition?.connections[0].from);
    expect(workflow.startNodeIds).not.toBe(RECORD.definition?.startNodeIds);
  });

  it('falls back to the authored display scalars when the record failed to parse', () => {
    const invalid: WorkflowCatalogSourceProjection = {
      ...RECORD,
      status: 'invalid',
      definition: null,
      display: { workflowId: 'broken', name: 'Broken', version: 3 },
      errors: [{ field: 'nodes', code: 'non-empty-required', message: 'needs a node' }]
    };
    const workflow = sourceRecordToMutableWorkflow(invalid);
    // An empty row would silently discard what the operator typed.
    expect(workflow.workflowId).toBe('broken');
    expect(workflow.name).toBe('Broken');
    expect(workflow.version).toBe(3);
    expect(workflow.nodes).toEqual([]);
    expect(workflow.sourceErrors).toHaveLength(1);
  });
});

describe('toSaveWorkflowRow', () => {
  it('emits only the authored contract fields', () => {
    expect(Object.keys(toSaveWorkflowRow(row())).sort()).toEqual([
      'connections',
      'description',
      'name',
      'nodes',
      'startNodeIds',
      'version',
      'workflowId'
    ]);
  });

  it('omits an empty description rather than sending a blank string', () => {
    const workflow = { ...row(), description: '   ' };
    expect('description' in toSaveWorkflowRow(workflow)).toBe(false);
  });

  it('preserves authored node and connection order (FR-049)', () => {
    const saved = toSaveWorkflowRow(row());
    expect(saved.nodes.map((node) => node.nodeId)).toEqual(['ship', 'draft']);
    expect(saved.startNodeIds).toEqual(['draft']);
  });
});

describe('node and connection row editing', () => {
  it('appends a node at the end and leaves the existing order alone', () => {
    const next = addWorkflowNode(row(), { nodeId: 'audit', pipelineId: 'audit-pipeline' });
    expect(next.nodes.map((node) => node.nodeId)).toEqual(['ship', 'draft', 'audit']);
  });

  it('edits a node in place without moving it', () => {
    const next = updateWorkflowNode(row(), 0, { pipelineId: 'other-pipeline' });
    expect(next.nodes[0]).toEqual({ nodeId: 'ship', pipelineId: 'other-pipeline' });
    expect(next.nodes.map((node) => node.nodeId)).toEqual(['ship', 'draft']);
  });

  it('stores no label for a cleared or blank Label field, which the host would refuse', () => {
    // The Label input patches on every keystroke, so clearing it patches `label: ''`. The host
    // validates an authored node label as 1..80 characters, so keeping the empty string would let
    // the draft save and then fail the Publish.
    const labelled = updateWorkflowNode(row(), 0, { label: 'Ship it' });
    expect(labelled.nodes.at(0)?.label).toBe('Ship it');

    const cleared = updateWorkflowNode(labelled, 0, { label: '' });
    expect(cleared.nodes.at(0)).toEqual({ nodeId: 'ship', pipelineId: 'release-pipeline' });
    expect(cleared.nodes.at(0)).not.toHaveProperty('label');

    const blank = updateWorkflowNode(labelled, 0, { label: '   ' });
    expect(blank.nodes.at(0)).not.toHaveProperty('label');
  });

  it('keeps a label as typed, including a trailing space the operator is still typing past', () => {
    const typing = updateWorkflowNode(row(), 0, { label: 'Ship ' });
    expect(typing.nodes.at(0)?.label).toBe('Ship ');
  });

  it('drops a node and every connection and allowed start that named it', () => {
    const next = removeWorkflowNode(row(), 1);
    expect(next.nodes.map((node) => node.nodeId)).toEqual(['ship']);
    // Leaving the dangling edge behind would send the host a graph the operator
    // never authored and get the whole layer rejected.
    expect(next.connections).toEqual([]);
    expect(next.startNodeIds).toEqual([]);
  });

  it('appends and edits connections in place, and removes by position', () => {
    const added = addWorkflowConnection(row(), {
      from: { nodeId: 'ship', portId: 'log' },
      to: { nodeId: 'draft', portId: 'goal' }
    });
    expect(added.connections).toHaveLength(2);
    expect(added.connections[1].from.portId).toBe('log');

    const edited = updateWorkflowConnection(added, 0, { priority: 5 });
    expect(edited.connections[0].priority).toBe(5);
    expect(edited.connections[0].from).toEqual({ nodeId: 'draft', portId: 'spec' });
    expect(edited.connections[1].from.portId).toBe('log');

    expect(removeWorkflowConnection(edited, 0).connections).toHaveLength(1);
  });

  it('keeps an authored context handoff policy when the edge is edited (F15-FR-01)', () => {
    const contextPolicy = {
      version: 1,
      approval: 'manual',
      session: 'fresh',
      selectors: []
    } as const;
    const withPolicy = addWorkflowConnection(row(), {
      from: { nodeId: 'ship', portId: 'log' },
      to: { nodeId: 'draft', portId: 'goal' },
      contextPolicy
    });
    expect(withPolicy.connections.at(1)?.contextPolicy).toEqual(contextPolicy);

    const edited = updateWorkflowConnection(withPolicy, 1, { priority: 3 });
    expect(edited.connections.at(1)?.priority).toBe(3);
    expect(edited.connections.at(1)?.contextPolicy).toEqual(contextPolicy);
  });

  it('ignores an out-of-range index instead of corrupting the draft', () => {
    const base = row();
    expect(updateWorkflowNode(base, 9, { pipelineId: 'x' }).nodes).toEqual(base.nodes);
    expect(removeWorkflowNode(base, -1).nodes).toEqual(base.nodes);
    expect(updateWorkflowConnection(base, 9, { priority: 1 }).connections).toEqual(
      base.connections
    );
    expect(removeWorkflowConnection(base, 9).connections).toEqual(base.connections);
  });

  it('marks an arm as a return and clears the mark back to the endpoint it named', () => {
    // The branch inspector's Return box writes `kind: 'return'` when ticked and
    // `kind: 'node'` when cleared. The run engine reads `to.kind` alone, so a cleared
    // box must leave no return behind: the arm goes back to the node and port it named.
    const returning = retargetWorkflowConnection(row(), 0, 'to', { kind: 'return' }, []);
    expect(returning.connections.at(0)?.to).toEqual({ nodeId: 'ship', portId: 'brief', kind: 'return' });

    const cleared = retargetWorkflowConnection(returning, 0, 'to', { kind: 'node' }, []);
    expect(cleared.connections.at(0)?.to).toEqual({ nodeId: 'ship', portId: 'brief' });
    expect(isWorkflowDirty(cleared, row())).toBe(false);
  });

  it('points a cleared return that named no step at the first step past its source', () => {
    // A YAML return may name no step; the host's parser then records the node id
    // `return`, which no step carries. Clearing the mark must still leave an arm that
    // names a declared step, chosen as a new branch's target is.
    const imported = updateWorkflowConnection(row(), 0, { to: { nodeId: 'return', kind: 'return' } });
    const cleared = retargetWorkflowConnection(imported, 0, 'to', { kind: 'node' }, []);
    expect(cleared.connections.at(0)?.to.nodeId).toBe('ship');
    expect(cleared.connections.at(0)?.to).not.toHaveProperty('kind');
  });
});

describe('makeNewWorkflowDraft', () => {
  it('produces an unsaved row with a free identifier', () => {
    // Feature 099 (T496f, FR-042, FR-043) — the target-scope argument left with
    // the picker that supplied it; a draft has one catalog to land in. What the
    // helper still decides is that the id is free and the row is unsaved.
    const draft = makeNewWorkflowDraft(['new-workflow']);
    expect(draft.persisted).toBe(false);
    expect(draft.workflowId).not.toBe('new-workflow');
    expect(draft.nodes).toEqual([]);
    expect(draft.startNodeIds).toEqual([]);
  });

  it('gives every draft a source key of its own, whatever the first one is renamed to', () => {
    // The editor keys drafts, edits and undo history by `sourceKey`. A key derived from the id the
    // draft was born with is not stable under rename: rename the first draft, add another, and
    // the id 'new-workflow' is free again, so both would be filed under the same key.
    const first = makeNewWorkflowDraft([]);
    const renamed: MutableWorkflow = { ...first, workflowId: 'renamed' };
    const second = makeNewWorkflowDraft([renamed.workflowId]);

    expect(second.workflowId).toBe(first.workflowId);
    expect(second.sourceKey).not.toBe(renamed.sourceKey);

    const copyOne = makeDuplicateWorkflowDraft(renamed, [renamed.workflowId, second.workflowId]);
    const copyTwo = makeDuplicateWorkflowDraft(renamed, [renamed.workflowId, second.workflowId]);
    expect(new Set([renamed.sourceKey, second.sourceKey, copyOne.sourceKey, copyTwo.sourceKey]).size).toBe(4);
  });

  it('never files a draft under a key the projection could assign to a stored record', () => {
    // Stored records are keyed `<workflowId>::<index>`; a draft key that ended in a number could
    // collide with one whose id happens to be 'draft'.
    expect(makeNewWorkflowDraft([]).sourceKey).not.toMatch(/::\d+$/);
  });
});

describe('workflowErrorAnchor', () => {
  const workflow = row();

  it.each([['workflowId'], ['name'], ['description'], ['version']])(
    'anchors the scalar %s beside its own control',
    (field) => {
      expect(workflowErrorAnchor(error(field), workflow)).toEqual({ kind: 'field', field });
    }
  );

  it.each([
    ['nodes[1].nodeId', 1],
    ['nodes[0].pipelineId', 0],
    ['nodes[0]', 0]
  ])('anchors %s to its node row', (field, index) => {
    expect(workflowErrorAnchor(error(field), workflow)).toEqual({ kind: 'node', index });
  });

  it.each([
    ['connections[0].to', 0],
    ['connections[0].condition.left.nodeId', 0],
    ['connections[0].selection', 0]
  ])('anchors %s to its connection row', (field, index) => {
    expect(workflowErrorAnchor(error(field), workflow)).toEqual({ kind: 'connection', index });
  });

  it('anchors the allowed-start set and its entries to the start control', () => {
    expect(workflowErrorAnchor(error('startNodeIds'), workflow)).toEqual({ kind: 'starts' });
    expect(workflowErrorAnchor(error('startNodeIds[0]'), workflow)).toEqual({ kind: 'starts' });
  });

  it('anchors the whole-list codes to their list rather than to a row', () => {
    expect(workflowErrorAnchor(error('nodes'), workflow)).toEqual({ kind: 'node-list' });
    expect(workflowErrorAnchor(error('connections'), workflow)).toEqual({
      kind: 'connection-list'
    });
  });

  it('falls back to the Workflow level for an out-of-range or unknown path', () => {
    // Never dropped: an error with nowhere of its own to land stays visible.
    expect(workflowErrorAnchor(error('nodes[42].nodeId'), workflow)).toEqual({ kind: 'workflow' });
    expect(workflowErrorAnchor(error('connections[42].to'), workflow)).toEqual({
      kind: 'workflow'
    });
    expect(workflowErrorAnchor(error('somethingElse'), workflow)).toEqual({ kind: 'workflow' });
  });
});

// The Issues list and the lifecycle panel split a Workflow's saved defects between them. Issues
// lists those the cap lets through that no step or branch owns, and the panel keeps the others
// on demand. One function says which saved defects the cap lets through and both read it, so
// no caller sets the order and the two cannot disagree about what lies past the cap.
describe('visibleWorkflowDefects and savedDefectsOutsideIssues', () => {
  const ON_A_STEP = 'nodes[0].pipelineId';
  const ON_A_BRANCH = 'connections[0].to';
  const ON_NO_ROW = 'somethingElse';

  const defect = (message: string, field = ON_NO_ROW): WorkflowDraftError => ({
    field,
    code: 'invalid-pattern',
    message
  });
  const numbered = (label: string, count: number, fields = [ON_NO_ROW]): WorkflowDraftError[] =>
    Array.from({ length: count }, (_, index) =>
      defect(`${label} ${index + 1}`, fields[index % fields.length])
    );
  const withSaved = (sourceErrors: readonly WorkflowDraftError[]): MutableWorkflow => ({
    ...row(),
    sourceErrors
  });
  const messages = (defects: readonly WorkflowDraftError[]): string[] =>
    defects.map((entry) => entry.message);

  it('lists the saved defects first, then the checks the draft fails, each under a cap of its own', () => {
    const workflow = withSaved(numbered('saved', 3));

    const visible = visibleWorkflowDefects(workflow, numbered('check', 4));

    expect(messages(visible.rest)).toEqual([
      'saved 1',
      'saved 2',
      'saved 3',
      'check 1',
      'check 2',
      'check 3',
      'check 4'
    ]);
    expect(visible.hiddenChecks).toBe(0);
    expect(savedDefectsOutsideIssues(workflow)).toEqual([]);
  });

  it('shows the checks the draft fails however many saved defects fill the cap, and counts those past it', () => {
    // Save stays disabled while the draft fails a check, so a check the saved defects pushed out
    // of sight would leave the operator no reason for it.
    const saved = numbered('saved', MAX_VISIBLE_FIELD_ERRORS);

    const visible = visibleWorkflowDefects(
      withSaved(saved),
      numbered('check', MAX_VISIBLE_FIELD_ERRORS + 2)
    );

    expect(messages(visible.rest)).toEqual([
      ...messages(saved),
      ...messages(numbered('check', MAX_VISIBLE_FIELD_ERRORS))
    ]);
    expect(visible.hiddenChecks).toBe(2);
  });

  it('sorts a visible defect onto the step or branch that owns it', () => {
    const workflow = withSaved([defect('saved step', ON_A_STEP), defect('saved 2')]);

    const visible = visibleWorkflowDefects(workflow, [defect('check branch', ON_A_BRANCH)]);

    expect(visible.byNode.map((defects) => messages(defects))).toEqual([['saved step'], []]);
    expect(visible.byConnection.map((defects) => messages(defects))).toEqual([['check branch']]);
    expect(messages(visible.rest)).toEqual(['saved 2']);
  });

  it('keeps on demand the saved defects a step or branch owns, and those past the cap', () => {
    const workflow = withSaved([
      defect('on a step', ON_A_STEP),
      defect('saved 2'),
      defect('on a branch', ON_A_BRANCH),
      defect('saved 4'),
      defect('saved 5'),
      defect('past the cap'),
      defect('past the cap, on a step', ON_A_STEP)
    ]);

    expect(messages(visibleWorkflowDefects(workflow, []).rest)).toEqual([
      'saved 2',
      'saved 4',
      'saved 5'
    ]);
    expect(messages(savedDefectsOutsideIssues(workflow))).toEqual([
      'on a step',
      'on a branch',
      'past the cap',
      'past the cap, on a step'
    ]);
  });

  it('lists each saved defect once, in Issues or in the panel, whatever the draft fails', () => {
    // Every mix of up to eight saved defects and eight draft checks, with a saved defect on a
    // step and one on a branch among each five. A saved defect in neither place is lost, and
    // one in both is listed twice beside the panel.
    const fields = [ON_NO_ROW, ON_A_STEP, ON_NO_ROW, ON_A_BRANCH, ON_NO_ROW];
    for (let savedCount = 0; savedCount <= 8; savedCount += 1) {
      for (let checkCount = 0; checkCount <= 8; checkCount += 1) {
        const saved = numbered('saved', savedCount, fields);
        const workflow = withSaved(saved);
        const checks = numbered('check', checkCount);
        const inIssues = messages(visibleWorkflowDefects(workflow, checks).rest);
        const inPanel = messages(savedDefectsOutsideIssues(workflow));

        for (const { message } of saved) {
          const places = [inIssues, inPanel].filter((list) => list.includes(message)).length;
          expect(places, `${message} of ${savedCount}, with ${checkCount} checks`).toBe(1);
        }
      }
    }
  });

  it('cuts a visible message at the bound and keeps the saved one whole for the panel', () => {
    const long = 'x'.repeat(FIELD_ERROR_MESSAGE_MAX_LEN + 40);
    const workflow = withSaved([defect(long), defect(long, ON_A_STEP)]);

    const visible = visibleWorkflowDefects(workflow, []);

    expect(visible.rest[0].message).toHaveLength(FIELD_ERROR_MESSAGE_MAX_LEN);
    expect(savedDefectsOutsideIssues(workflow)[0].message).toBe(long);
  });
});

describe('validateWorkflowDraft', () => {
  it('accepts a complete draft', () => {
    expect(validateWorkflowDraft(row(), [])).toEqual([]);
  });

  it.each([
    ['Bad Id', 'workflowId', 'invalid-pattern'],
    ['', 'workflowId', 'invalid-pattern']
  ])('rejects the identifier %s', (workflowId, field, code) => {
    const errors = validateWorkflowDraft({ ...row(), workflowId, persisted: false }, []);
    expect(errors).toContainEqual(expect.objectContaining({ field, code }));
  });

  it('rejects an identifier already taken in the target scope, but only for a draft', () => {
    const taken = ['release-train'];
    expect(validateWorkflowDraft({ ...row(), persisted: false }, taken)).toContainEqual(
      expect.objectContaining({ field: 'workflowId', code: 'duplicate-id' })
    );
    // A persisted row keeps its own id; that is not a collision with itself.
    expect(validateWorkflowDraft(row(), taken)).toEqual([]);
  });

  it('requires a name and at least one node', () => {
    const errors = validateWorkflowDraft(
      { ...row(), name: '  ', nodes: [], connections: [], startNodeIds: [] },
      []
    );
    // No `startNodeIds` entry: with no nodes there is nothing to choose from, so
    // asking the operator to pick a start would be an unsatisfiable instruction.
    expect(errors.map((entry) => entry.field).sort()).toEqual(['name', 'nodes']);
  });

  it('requires an allowed start once the graph has nodes', () => {
    expect(validateWorkflowDraft({ ...row(), startNodeIds: [] }, [])).toEqual([
      expect.objectContaining({ field: 'startNodeIds', code: 'invalid-start-set' })
    ]);
  });

  it('reports a duplicate node id, which the host would reject anyway (FR-009)', () => {
    const workflow = row();
    workflow.nodes[1] = { nodeId: 'ship', pipelineId: 'spec-pipeline' };
    expect(validateWorkflowDraft(workflow, [])).toContainEqual(
      expect.objectContaining({ field: 'nodes[1].nodeId', code: 'duplicate-node-id' })
    );
  });

  it.each(['inputs', 'outputs'] as const)('requires a %s port label of 1 to the host maximum characters', (side) => {
    // The host refuses a declared port whose trimmed label is empty or over the bound, and only at
    // Publish; checking here keeps a blank label from saving as a draft that can never publish.
    const port = { portId: 'topic', label: 'Topic', type: 'text' as const };
    const withLabel = (label: string): MutableWorkflow => ({ ...row(), [side]: [{ ...port, label }] });

    expect(validateWorkflowDraft(withLabel('Topic'), [])).toEqual([]);
    expect(validateWorkflowDraft(withLabel('   '), [])).toEqual([
      expect.objectContaining({ field: `${side}[0].label`, code: 'required' })
    ]);
    expect(
      validateWorkflowDraft(withLabel('x'.repeat(WORKFLOW_LABEL_MAX_LEN + 1)), [])
    ).toEqual([expect.objectContaining({ field: `${side}[0].label`, code: 'too-long' })]);
    expect(
      validateWorkflowDraft(withLabel('x'.repeat(WORKFLOW_LABEL_MAX_LEN)), [])
    ).toEqual([]);
  });

  it('reports a node label over the host maximum against that node', () => {
    const workflow = updateWorkflowNode(row(), 1, { label: 'x'.repeat(WORKFLOW_LABEL_MAX_LEN + 1) });
    expect(validateWorkflowDraft(workflow, [])).toEqual([
      expect.objectContaining({ field: 'nodes[1].label', code: 'too-long' })
    ]);
  });
});

describe('isWorkflowDirty', () => {
  it('compares the save shape, not the projection metadata', () => {
    expect(isWorkflowDirty(row(), null)).toBe(true);
    expect(isWorkflowDirty(row(), row())).toBe(false);
    expect(isWorkflowDirty({ ...row(), sourceStatus: 'invalid' }, row())).toBe(false);
    expect(isWorkflowDirty({ ...row(), name: 'Renamed' }, row())).toBe(true);
  });
});

describe('formatWorkflowSaveRejection', () => {
  it('lists the first few host defects and counts the rest', () => {
    const message = formatWorkflowSaveRejection('workflow-validation', {
      errors: [
        { workflowId: 'release-train', field: 'connections[0].to', message: 'unknown port' },
        { workflowId: 'release-train', field: 'nodes[0].pipelineId', message: 'unknown Pipeline' },
        { workflowId: 'release-train', field: 'startNodeIds', message: 'no start' },
        { workflowId: 'release-train', field: 'name', message: 'too long' }
      ],
      total: 9
    });
    expect(message).toContain('connections[0].to: unknown port');
    // 9 defects found, 4 forwarded — the count comes from the host's total, not
    // from the length of the truncated list.
    expect(message).toContain('+5 more');
  });

  it('states the recovery for a stale catalog and the suppression for a cycle', () => {
    expect(formatWorkflowSaveRejection('stale-catalog', undefined)).toContain('reapply');
    // Narrow on purpose: a cycle suppresses only the ancestry check, so the
    // notice must not claim condition checking as a whole was skipped.
    const message = formatWorkflowSaveRejection('workflow-validation', {
      errors: [{ field: 'connections[1]', code: 'graph-cycle', message: 'cycle' }],
      ancestryChecksSuppressed: true
    });
    expect(message).toContain('reads only an earlier node');
    expect(message).toContain('Cut the cycle');
  });

  // FR-R4-F05 (O1, FR-014; TA9) — this case pinned `trust-denied` passing through bare. A
  // code-shaped reason is still named, inside the shared boundary sentence, and free text and
  // the dispatch-failure code are not shown raw.
  it('names an unrecognized code-shaped reason inside the boundary sentence', () => {
    expect(formatWorkflowSaveRejection('trust-denied', undefined)).toBe(
      'The host refused this action (trust-denied).'
    );
  });

  it('never shows the bare dispatch-failure code or free text', () => {
    expect(formatWorkflowSaveRejection('command-dispatch-failed', undefined)).not.toContain(
      'command-dispatch-failed'
    );
    expect(formatWorkflowSaveRejection('write failed at /synthetic/user-252', undefined)).toBe(
      'The host refused this action.'
    );
  });
});

// Feature 083 (US4, T048) — condition authoring.
//
// What matters here is what the operator *cannot* do. A condition is structured
// data (FR-021): there is no expression to type, so every choice that decides
// meaning comes from a closed set and the only free text left is the value being
// compared against. These cases pin those sets, the right-operand arity rule
// (FR-024), and the coercions that keep a draft authorable while the operator
// switches operator or operand source — a switch that left the draft in a shape
// the host rejects would put a defect on screen the operator did not cause.
describe('condition authoring (T048)', () => {
  const conditional = (condition: WorkflowCondition) =>
    updateWorkflowConnection(row(), 0, { condition });
  const conditionOf = (workflow: MutableWorkflow): WorkflowCondition | undefined => {
    const condition = workflow.connections[0].condition;
    return condition !== undefined && 'left' in condition ? condition : undefined;
  };

  const OUTPUT_EQUALS: WorkflowCondition = {
    left: { source: 'node-output', nodeId: 'draft', field: 'risk' },
    operator: 'equals',
    right: 'high'
  };

  it('offers exactly the two operand sources the contract declares', () => {
    expect(WORKFLOW_CONDITION_OPERAND_SOURCES).toEqual(['node-output', 'node-status']);
  });

  it('assigns a right-operand arity to every operator the contract declares (FR-024)', () => {
    // The `Record` makes omitting an operator a compile error; the key check
    // catches one *removed* from the contract, which the type cannot.
    const ARITY: Record<WorkflowConditionOperator, WorkflowConditionRightArity> = {
      equals: 'one',
      notEquals: 'one',
      in: 'list',
      exists: 'none',
      greaterThan: 'one',
      greaterThanOrEqual: 'one',
      lessThan: 'one',
      lessThanOrEqual: 'one'
    };
    expect(Object.keys(ARITY).sort()).toEqual([...WORKFLOW_CONDITION_OPERATORS].sort());
    for (const operator of WORKFLOW_CONDITION_OPERATORS) {
      expect(conditionRightArity(operator)).toBe(ARITY[operator]);
    }
  });

  it('seeds a new condition that is valid against any node', () => {
    // `node-status` on purpose: `node-output` additionally requires the source
    // Pipeline to declare a structured output port and a field name, so it would
    // be rejected the moment it appeared.
    const condition = makeWorkflowCondition('draft');
    expect(condition).toEqual({
      left: { source: 'node-status', nodeId: 'draft' },
      operator: 'equals',
      right: 'completed'
    });
    // No expression key exists to carry authored text — the shape has no room.
    expect(Object.keys(condition).sort()).toEqual(['left', 'operator', 'right']);
    expect(Object.keys(condition.left).sort()).toEqual(['nodeId', 'source']);
  });

  it('rides back to the host verbatim, and clearing removes the key entirely', () => {
    const enabled = conditional(OUTPUT_EQUALS);
    expect(toSaveWorkflowRow(enabled).connections[0].condition).toEqual(OUTPUT_EQUALS);

    const cleared = updateWorkflowConnection(enabled, 0, { condition: undefined });
    // `condition: undefined` would serialize the key; absence is what the host
    // reads as "unconditional".
    expect('condition' in toSaveWorkflowRow(cleared).connections[0]).toBe(false);
  });

  it('leaves the draft untouched for an out-of-range index or an unconditional edge', () => {
    const unconditional = row();
    expect(updateWorkflowCondition(unconditional, 0, { operator: 'exists' })).toBe(unconditional);
    const enabled = conditional(OUTPUT_EQUALS);
    expect(updateWorkflowCondition(enabled, 7, { operator: 'exists' })).toBe(enabled);
  });

  it('re-shapes the right operand when the operator changes arity', () => {
    const scalar = conditional(OUTPUT_EQUALS);

    const exists = updateWorkflowCondition(scalar, 0, { operator: 'exists' });
    expect(conditionOf(exists)).toEqual({ left: OUTPUT_EQUALS.left, operator: 'exists' });
    expect('right' in conditionOf(exists)!).toBe(false);

    // Back from `exists`: a missing right operand is itself a defect, so one is
    // seeded rather than left for the host to reject.
    expect(conditionOf(updateWorkflowCondition(exists, 0, { operator: 'equals' }))?.right).toBe('');

    // An empty `in` list is rejected by the host, so the scalar is wrapped.
    const list = updateWorkflowCondition(scalar, 0, { operator: 'in' });
    expect(conditionOf(list)?.right).toEqual(['high']);
    expect(conditionOf(updateWorkflowCondition(exists, 0, { operator: 'in' }))?.right).toEqual(['']);

    // And narrowing back takes the first authored value, not the whole list.
    const widened = updateWorkflowConditionValue(addWorkflowConditionValue(list, 0), 0, 1, 'low');
    expect(conditionOf(widened)?.right).toEqual(['high', 'low']);
    expect(conditionOf(updateWorkflowCondition(widened, 0, { operator: 'notEquals' }))?.right).toBe(
      'high'
    );
  });

  it('re-shapes the operand when the source changes, keeping the node', () => {
    const output = conditional(OUTPUT_EQUALS);
    const status = updateWorkflowCondition(output, 0, { source: 'node-status' });
    // The `node-status` shape has no field, and `high` is not a run status.
    expect(conditionOf(status)?.left).toEqual({ source: 'node-status', nodeId: 'draft' });
    expect(conditionOf(status)?.right).toBe('completed');

    const back = updateWorkflowCondition(status, 0, { source: 'node-output' });
    expect(conditionOf(back)?.left).toEqual({
      source: 'node-output',
      nodeId: 'draft',
      field: ''
    });
    // Nothing coerces a `node-output` literal, so the status value survives.
    expect(conditionOf(back)?.right).toBe('completed');
  });

  it('keeps a right operand the new source still allows', () => {
    const failed = conditional({ ...OUTPUT_EQUALS, right: 'failed' });
    expect(conditionOf(updateWorkflowCondition(failed, 0, { source: 'node-status' }))?.right).toBe(
      'failed'
    );
    const mixed = conditional({
      left: OUTPUT_EQUALS.left,
      operator: 'in',
      right: ['completed', 'high']
    });
    expect(
      conditionOf(updateWorkflowCondition(mixed, 0, { source: 'node-status' }))?.right
    ).toEqual(['completed']);
    const none = conditional({ left: OUTPUT_EQUALS.left, operator: 'in', right: ['high'] });
    // Filtering everything out would leave the empty list the host rejects.
    expect(conditionOf(updateWorkflowCondition(none, 0, { source: 'node-status' }))?.right).toEqual([
      'completed'
    ]);
  });

  it('retargets the node and edits the field without disturbing the rest', () => {
    const connection = { ...row().connections[0], condition: OUTPUT_EQUALS, priority: 20 };
    const workflow = updateWorkflowConnection(row(), 0, connection);

    const retargeted = updateWorkflowCondition(workflow, 0, { nodeId: 'ship' });
    expect(conditionOf(retargeted)?.left).toEqual({
      source: 'node-output',
      nodeId: 'ship',
      field: 'risk'
    });
    expect(retargeted.connections[0].priority).toBe(20);

    expect(conditionOf(updateWorkflowCondition(workflow, 0, { field: 'severity' }))?.left).toEqual({
      source: 'node-output',
      nodeId: 'draft',
      field: 'severity'
    });

    // A `node-status` operand has no field, so the patch has nowhere to land.
    const status = conditional(makeWorkflowCondition('draft'));
    expect(conditionOf(updateWorkflowCondition(status, 0, { field: 'risk' }))?.left).toEqual({
      source: 'node-status',
      nodeId: 'draft'
    });
  });

  it('reads the right operand as a list whatever its authored form', () => {
    expect(conditionValues(OUTPUT_EQUALS)).toEqual(['high']);
    expect(conditionValues({ left: OUTPUT_EQUALS.left, operator: 'exists' })).toEqual([]);
    expect(
      conditionValues({ left: OUTPUT_EQUALS.left, operator: 'in', right: ['a', 'b'] })
    ).toEqual(['a', 'b']);
  });

  it('edits one value at a time, and never empties an `in` list', () => {
    const list = conditional({ left: OUTPUT_EQUALS.left, operator: 'in', right: ['high'] });

    const added = addWorkflowConditionValue(list, 0);
    expect(conditionOf(added)?.right).toEqual(['high', '']);
    expect(conditionOf(updateWorkflowConditionValue(added, 0, 1, 'low'))?.right).toEqual([
      'high',
      'low'
    ]);
    expect(conditionOf(removeWorkflowConditionValue(added, 0, 0))?.right).toEqual(['']);
    // Removing the last one would author the empty list the host rejects.
    expect(removeWorkflowConditionValue(list, 0, 0)).toBe(list);

    // A scalar operator has exactly one slot, addressed as index 0.
    const scalar = conditional(OUTPUT_EQUALS);
    expect(conditionOf(updateWorkflowConditionValue(scalar, 0, 0, 'low'))?.right).toBe('low');
    expect(updateWorkflowConditionValue(scalar, 0, 1, 'low')).toBe(scalar);
    // `exists` has no slot at all.
    const exists = conditional({ left: OUTPUT_EQUALS.left, operator: 'exists' });
    expect(addWorkflowConditionValue(exists, 0)).toBe(exists);
    expect(updateWorkflowConditionValue(exists, 0, 0, 'low')).toBe(exists);
  });

  it('seeds a new `in` value the current source allows', () => {
    const status = conditional({
      left: { source: 'node-status', nodeId: 'draft' },
      operator: 'in',
      right: ['completed']
    });
    expect(conditionOf(addWorkflowConditionValue(status, 0))?.right).toEqual([
      'completed',
      'completed'
    ]);
  });

  // Feature 254 (FR-R4-F07, C-T6, contract C8; TA5; FR-027) -- v1 operands are text, so a typed literal is
  // kept as the text typed. This read 'reads typed text as a scalar literal' and turned `5` into the
  // number 5 and `true` into the boolean: a number or boolean under `equals` can never match a text
  // operand, and the host now refuses it, so the Builder must not author one by accident. The cost of
  // the old rule was that the string "8" was not authorable at all.
  it('keeps typed text as text, whatever it spells', () => {
    expect(parseWorkflowConditionLiteral('8')).toBe('8');
    expect(parseWorkflowConditionLiteral('true')).toBe('true');
    expect(parseWorkflowConditionLiteral('false')).toBe('false');
    expect(parseWorkflowConditionLiteral('-2.5')).toBe('-2.5');
    expect(parseWorkflowConditionLiteral(' 8 ')).toBe(' 8 ');
    expect(parseWorkflowConditionLiteral('x')).toBe('x');
    expect(parseWorkflowConditionLiteral('')).toBe('');
    expect(parseWorkflowConditionLiteral('0x10')).toBe('0x10');
    expect(parseWorkflowConditionLiteral('007')).toBe('007');
    expect(parseWorkflowConditionLiteral('TRUE')).toBe('TRUE');
    expect(parseWorkflowConditionLiteral('5 apples')).toBe('5 apples');

    for (const text of ['true', 'false', '5', '-2.5', 'high', '', ' 8 ']) {
      expect(typeof parseWorkflowConditionLiteral(text)).toBe('string');
      expect(formatWorkflowConditionLiteral(parseWorkflowConditionLiteral(text))).toBe(text);
    }
    expect(formatWorkflowConditionLiteral(undefined)).toBe('');
  });

  it('still shows a stored numeric or boolean literal as its text, so it loads and can be repaired', () => {
    expect(formatWorkflowConditionLiteral(5)).toBe('5');
    expect(formatWorkflowConditionLiteral(true)).toBe('true');
  });

  it('only ever authors a status the contract calls terminal', () => {
    // The status control is a select over this set, and every coercion above
    // falls back into it — there is no path that stores `running`.
    expect(WORKFLOW_NODE_TERMINAL_STATUSES).toEqual(['completed', 'failed', 'canceled']);
    const status = updateWorkflowCondition(conditional(OUTPUT_EQUALS), 0, {
      source: 'node-status'
    });
    const values = conditionValues(conditionOf(status)!);
    expect(values.every((value) => WORKFLOW_NODE_TERMINAL_STATUSES.includes(value as never))).toBe(
      true
    );
  });
});

// The canvas Builder's two composite edits (see `workflow-flow-layout.ts` for the
// layout half). Both exist because the canvas offers one gesture where the list
// Builder offered two controls, and a gesture that lands as two separate edits
// renders an intermediate graph the operator never authored.
describe('canvas composite edits', () => {
  const pipeline = (
    pipelineId: string,
    ports: Pick<PortablePipelineDefinition, 'inputs' | 'outputs'>
  ): PortablePipelineDefinition =>
    ({
      pipelineId,
      name: pipelineId,
      version: 1,
      phaseIds: [],
      bindings: [],
      recommendedNext: [],
      ...ports
    }) as PortablePipelineDefinition;

  const PIPELINES: readonly PortablePipelineDefinition[] = [
    pipeline('spec-pipeline', {
      inputs: [{ portId: 'goal', label: 'Goal', type: 'text' }],
      outputs: [{ portId: 'spec', label: 'Spec', type: 'markdown' }]
    }),
    pipeline('release-pipeline', {
      inputs: [{ portId: 'brief', label: 'Brief', type: 'text' }],
      outputs: [{ portId: 'log', label: 'Log', type: 'markdown' }]
    }),
    pipeline('portless', { inputs: [], outputs: [] })
  ];

  describe('insertWorkflowNodeAfter', () => {
    it('appends the node and one connection wiring the source to it', () => {
      const next = insertWorkflowNodeAfter(row(), 'draft', 'release-pipeline', PIPELINES);

      expect(next.nodes).toHaveLength(3);
      const added = next.nodes[2];
      expect(added.pipelineId).toBe('release-pipeline');
      expect(next.connections).toHaveLength(2);
      expect(next.connections[1]).toEqual({
        from: { nodeId: 'draft', portId: 'spec' },
        to: { nodeId: added.nodeId, portId: 'brief' }
      });
    });

    it('never reuses an existing node identifier', () => {
      const once = insertWorkflowNodeAfter(row(), 'draft', 'spec-pipeline', PIPELINES);
      const twice = insertWorkflowNodeAfter(once, 'draft', 'spec-pipeline', PIPELINES);

      const ids = twice.nodes.map((node) => node.nodeId);
      expect(new Set(ids).size).toBe(ids.length);
    });

    it('leaves the draft untouched when the source node is not in it', () => {
      const before = row();
      expect(insertWorkflowNodeAfter(before, 'ghost', 'spec-pipeline', PIPELINES)).toEqual(before);
    });

    it('seeds empty port ids rather than throwing when a Pipeline declares none', () => {
      const next = insertWorkflowNodeAfter(row(), 'draft', 'portless', PIPELINES);

      // The host answers this with `unresolved-endpoint`; the point is that the
      // connection exists and is visible enough to retarget.
      expect(next.connections[1].to.portId).toBe('');
    });
  });

  describe('spliceWorkflowNodeIntoConnection', () => {
    it('retargets the arm at the new node and carries on to the original target', () => {
      const next = spliceWorkflowNodeIntoConnection(row(), 0, 'release-pipeline', PIPELINES);
      const added = next.nodes[2];

      expect(next.connections).toHaveLength(2);
      expect(next.connections[0]).toEqual({
        from: { nodeId: 'draft', portId: 'spec' },
        to: { nodeId: added.nodeId, portId: 'brief' }
      });
      expect(next.connections[1]).toEqual({
        from: { nodeId: added.nodeId, portId: 'log' },
        to: { nodeId: 'ship', portId: 'brief' }
      });
    });

    it('keeps the spliced arm branch metadata upstream and does not copy it downstream', () => {
      // The condition and the fallback marker say when THIS branch is taken, which
      // inserting a node on it did not change. Copying them downstream would
      // evaluate the condition twice and break one-default-per-source-node.
      const branching = updateWorkflowConnection(row(), 0, {
        condition: makeWorkflowCondition('draft'),
        isDefault: true,
        priority: 3
      });

      const next = spliceWorkflowNodeIntoConnection(branching, 0, 'release-pipeline', PIPELINES);

      expect(next.connections[0].condition).toBeDefined();
      expect(next.connections[0].isDefault).toBe(true);
      expect(next.connections[0].priority).toBe(3);
      expect(next.connections[1].condition).toBeUndefined();
      expect(next.connections[1].isDefault).toBeUndefined();
      expect(next.connections[1].priority).toBeUndefined();
    });

    it('leaves a self-connection alone rather than turning it into a longer cycle', () => {
      const selfEdge = addWorkflowConnection(row(), {
        from: { nodeId: 'draft', portId: 'spec' },
        to: { nodeId: 'draft', portId: 'goal' }
      });

      expect(spliceWorkflowNodeIntoConnection(selfEdge, 1, 'spec-pipeline', PIPELINES)).toEqual(
        selfEdge
      );
    });

    it('is a no-op for a connection index the draft does not hold', () => {
      const before = row();
      expect(spliceWorkflowNodeIntoConnection(before, 7, 'spec-pipeline', PIPELINES)).toEqual(
        before
      );
    });
  });

  describe('addWorkflowBranch', () => {
    it('does not mark the first arm on a node as the default', () => {
      // `ship` has no outgoing connection in the fixture.
      const next = addWorkflowBranch(row(), 'ship', PIPELINES);

      expect(next.connections).toHaveLength(2);
      expect(next.connections[1].from.nodeId).toBe('ship');
      expect(next.connections[1].isDefault).toBeUndefined();
    });

    it('seeds the second arm as the default, which is what makes a split terminate', () => {
      const next = addWorkflowBranch(row(), 'draft', PIPELINES);

      expect(next.connections[1].isDefault).toBe(true);
    });

    it('stops seeding a default once the node already has one', () => {
      const twoArms = addWorkflowBranch(row(), 'draft', PIPELINES);
      const threeArms = addWorkflowBranch(twoArms, 'draft', PIPELINES);

      expect(threeArms.connections.filter((edge) => edge.isDefault === true)).toHaveLength(1);
    });

    it('seeds a target that is not the source when another node exists', () => {
      const next = addWorkflowBranch(row(), 'draft', PIPELINES);

      expect(next.connections[1].to.nodeId).not.toBe('draft');
    });

    it('leaves the draft untouched when the source node is not in it', () => {
      const before = row();
      expect(addWorkflowBranch(before, 'ghost', PIPELINES)).toEqual(before);
    });
  });

  describe('FR-R5-F05 unified Phase + child-Workflow authoring state', () => {
    it('appends Phase and child Workflow nodes and seeds startNodeIds on the first node', () => {
      let draft = makeNewWorkflowDraft([]);
      draft = appendWorkflowNode(draft, { kind: 'phase', phaseId: 'speckit-specify' });
      draft = appendWorkflowNode(draft, { kind: 'workflow', workflowId: 'child-wf' });

      expect(draft.nodes).toEqual([
        { nodeId: 'node', kind: 'phase', phaseId: 'speckit-specify' },
        { nodeId: 'node-2', kind: 'workflow', workflowId: 'child-wf' }
      ]);
      expect(draft.startNodeIds).toEqual(['node']);
      expect(draft.connections).toEqual([]);
    });

    it('authors public ports, bindings, execution defaults, and recommendedNext in save payload', () => {
      let draft = makeNewWorkflowDraft([]);
      draft = appendWorkflowNode(draft, { kind: 'phase', phaseId: 'speckit-specify' });
      draft = addWorkflowInputPort(draft, { portId: 'goal', label: 'Goal', type: 'text', required: true });
      draft = addWorkflowOutputPort(draft, { portId: 'spec', label: 'Spec', type: 'markdown' });
      draft = addWorkflowBinding(draft, {
        kind: 'input',
        nodeId: 'node',
        inputKey: 'in',
        source: { from: 'workflow-input', portId: 'goal' }
      });
      draft = updateWorkflowExecutionDefaults(draft, { runner: 'claude', effort: 'high' });
      draft = updateWorkflowRecommendedNext(draft, ['follow-up']);

      const saved = toSaveWorkflowRow(draft);
      expect(saved.inputs).toEqual([{ portId: 'goal', label: 'Goal', type: 'text', required: true }]);
      expect(saved.outputs).toEqual([{ portId: 'spec', label: 'Spec', type: 'markdown', required: true }]);
      expect(saved.bindings).toHaveLength(1);
      expect(saved.executionDefaults).toEqual({ runner: 'claude', effort: 'high' });
      expect(saved.recommendedNext).toEqual(['follow-up']);
    });

    it('derives dependent Workflows and bounds child Workflow preview against cycles', () => {
      const wfA = {
        workflowId: 'wf-a',
        name: 'WF A',
        nodes: [
          { nodeId: 'p1', kind: 'phase' as const, phaseId: 'phase-1' },
          { nodeId: 'sub', kind: 'workflow' as const, workflowId: 'wf-b' }
        ]
      };
      const wfB = {
        workflowId: 'wf-b',
        name: 'WF B',
        nodes: [{ nodeId: 'loop', kind: 'workflow' as const, workflowId: 'wf-a' }]
      };

      expect(dependentWorkflowsForPhase('phase-1', [wfA, wfB])).toEqual([
        { workflowId: 'wf-a', name: 'WF A' }
      ]);
      expect(dependentWorkflowsForWorkflow('wf-b', [wfA, wfB])).toEqual([
        { workflowId: 'wf-a', name: 'WF A' }
      ]);

      const preview = buildChildWorkflowPreview('wf-a', [wfA, wfB]);
      expect(preview.nodes[1]?.children[0]?.truncatedReason).toBe('cycle');
    });

    it('H04 / L001 / H12 — preserves node.control, cleans up ForEach on node delete, and detaches proxy conditions/contextPolicy', () => {
      const repeatCtrl = {
        version: 1 as const,
        kind: 'repeat' as const,
        maxIterations: 4,
        until: {
          version: 1 as const,
          kind: 'typed' as const,
          test: { left: { source: 'result-field' as const, fieldId: 'ok' }, operator: 'equals' as const, right: true }
        },
        carry: [{ fieldId: 'notes', inputPortId: 'notes' }],
        onExhausted: 'pause' as const
      };
      const forEachCtrl = {
        version: 1 as const,
        kind: 'for-each' as const,
        collection: { source: 'node-output' as const, nodeId: 'producer', portId: 'items' },
        itemInputPortId: 'item',
        maxItems: 12,
        onItemError: 'continue' as const
      };
      const typedCondition = {
        version: 1 as const,
        kind: 'typed' as const,
        test: { left: { source: 'node-result' as const, nodeId: 'producer', fieldId: 'pass' }, operator: 'equals' as const, right: true }
      };
      const contextPolicy = {
        version: 1 as const,
        mode: 'explicit' as const,
        selectors: [{ kind: 'prior-output' as const, nodeId: 'producer', portId: 'items' }]
      };
      // Wrap nested structures in Proxy to simulate Svelte 5 $state proxies (which structuredClone rejects).
      const proxiedRepeat = new Proxy(repeatCtrl, {});
      const proxiedCond = new Proxy(typedCondition, {});
      const proxiedPolicy = new Proxy(contextPolicy, {});

      const loaded = sourceRecordToMutableWorkflow({
        key: 'wf-loop::0',
        workflowId: 'wf-loop',
        status: 'effective',
        definition: {
          workflowId: 'wf-loop',
          name: 'Loop WF',
          version: 1,
          nodes: [
            { nodeId: 'producer', kind: 'workflow', workflowId: 'child-a', label: 'Producer', control: proxiedRepeat },
            { nodeId: 'consumer', kind: 'workflow', workflowId: 'child-b', control: forEachCtrl }
          ],
          connections: [
            {
              from: { nodeId: 'producer', portId: 'items' },
              to: { nodeId: 'consumer', portId: 'items' },
              condition: proxiedCond,
              contextPolicy: proxiedPolicy
            }
          ],
          startNodeIds: ['producer']
        },
        errors: []
      } as never);

      // H04: control survives load -> save -> duplicate, and structuredClone accepts the saved body.
      expect(loaded.nodes[0]?.control).toEqual(repeatCtrl);
      expect(loaded.nodes[1]?.control).toEqual(forEachCtrl);
      const saved = toSaveWorkflowRow(loaded);
      expect(() => structuredClone(saved)).not.toThrow();
      expect(saved.nodes[0]?.control).toEqual(repeatCtrl);
      expect(saved.connections[0]?.condition).toEqual(typedCondition);
      expect(saved.connections[0]?.contextPolicy).toEqual(contextPolicy);

      const dup = makeDuplicateWorkflowDraft(loaded, ['wf-loop']);
      expect(dup.nodes[0]?.control).toEqual(repeatCtrl);

      // H04: patching control: undefined clears it.
      const cleared = updateWorkflowNode(loaded, 0, { control: undefined });
      expect(cleared.nodes[0]?.control).toBeUndefined();

      // L001: deleting `producer` converts `consumer`'s ForEach node-output source to workflow-input.
      const afterDelete = removeWorkflowNode(loaded, 0);
      expect(afterDelete.nodes).toHaveLength(1);
      expect(afterDelete.nodes[0]?.control).toEqual({
        ...forEachCtrl,
        collection: { source: 'workflow-input', portId: 'items' }
      });
    });

    it('M004: avoids colliding with a restored draft sourceKey after module reload', async () => {
      vi.resetModules();
      const reloaded = await import('../PipelineBuilderEditors/workflow-catalog-state');
      const existingKeys = ['new-workflow::draft-1'];
      const created = reloaded.makeNewWorkflowDraft([], existingKeys);
      expect(created.sourceKey).not.toBe('new-workflow::draft-1');
      expect(created.sourceKey).toBe('new-workflow::draft-2');

      const dup = reloaded.makeDuplicateWorkflowDraft(created, [created.workflowId], [
        ...existingKeys,
        created.sourceKey,
        'new-workflow-copy::draft-3'
      ]);
      expect(dup.sourceKey).toBe('new-workflow-copy::draft-4');
    });

    it('M005: keeps candidate-block topology, bindings, decisionResults, and startNodeIds valid across delete and move', async () => {
      const {
        enableCandidateBlockControl,
        removeCandidateRow,
        moveCandidateRow,
        candidateBlockEnableDisabledReason
      } = await import('../PipelineBuilderEditors/workflow-catalog-state');

      const assertValidCandidateTopology = (candidateWf: ReturnType<typeof makeNewWorkflowDraft>) => {
        const ctrl = candidateWf.control!;
        expect(candidateWf.connections).toEqual([]);
        const nodeIds = new Set(candidateWf.nodes.map((n) => n.nodeId));
        const candNodeIds = ctrl.candidates.map((c) => c.nodeId);
        expect(new Set(candNodeIds)).toEqual(nodeIds);
        expect(candidateWf.startNodeIds).toEqual(candNodeIds);
      };

      let wf = makeNewWorkflowDraft([]);
      wf = {
        ...wf,
        nodes: [
          { nodeId: 'n1', kind: 'phase', phaseId: 'phase-a' },
          { nodeId: 'n2', kind: 'phase', phaseId: 'phase-b' },
          { nodeId: 'n3', kind: 'phase', phaseId: 'phase-c' }
        ],
        bindings: [
          { kind: 'input', nodeId: 'n1', inputKey: 'in', source: { from: 'workflow-input', portId: 'p' } },
          { kind: 'input', nodeId: 'n2', inputKey: 'in', source: { from: 'workflow-input', portId: 'p' } }
        ],
        decisionResults: {
          version: 1,
          fields: [{ fieldId: 'ok', type: 'boolean', required: true }],
          bindings: [
            { fieldId: 'ok', source: { kind: 'node-result', nodeId: 'n1', fieldId: 'ok' } },
            { fieldId: 'ok', source: { kind: 'selected-candidate', fieldId: 'ok' } }
          ]
        },
        startNodeIds: ['n1', 'n2', 'n3']
      };
      expect(candidateBlockEnableDisabledReason(wf)).toBeNull();
      wf = enableCandidateBlockControl(wf, 'phase-a');

      // 1. Removing step n1 via removeWorkflowNode removes candidate-1, its bindings, and node-result decision binding.
      const afterStepDelete = removeWorkflowNode(wf, 0);
      expect(afterStepDelete.control?.candidates.map((c) => c.nodeId)).toEqual(['n2', 'n3']);
      expect(afterStepDelete.bindings?.some((b) => b.nodeId === 'n1')).toBe(false);
      expect(afterStepDelete.decisionResults?.bindings).toEqual([
        { fieldId: 'ok', source: { kind: 'selected-candidate', fieldId: 'ok' } }
      ]);
      assertValidCandidateTopology(afterStepDelete);

      // 2. Moving candidate order updates startNodeIds to match candidate order.
      const afterMove = moveCandidateRow(afterStepDelete, 0, 1);
      expect(afterMove.control?.candidates.map((c) => c.nodeId)).toEqual(['n3', 'n2']);
      assertValidCandidateTopology(afterMove);

      // 3. Removing a candidate via removeCandidateRow cleans up its bindings and rebuilds startNodeIds.
      const afterCandRemove = removeCandidateRow(afterMove, 1);
      expect(afterCandRemove.control?.candidates.map((c) => c.nodeId)).toEqual(['n3']);
      expect(afterCandRemove.bindings?.some((b) => b.nodeId === 'n2')).toBe(false);
      assertValidCandidateTopology(afterCandRemove);
    });

    it('M091: refuses enabling candidate block on connections, child workflows, or >8 phase nodes', async () => {
      const { candidateBlockEnableDisabledReason, enableCandidateBlockControl } = await import(
        '../PipelineBuilderEditors/workflow-catalog-state'
      );

      const base = makeNewWorkflowDraft([]);
      const withConn = {
        ...base,
        nodes: [
          { nodeId: 'a', kind: 'phase' as const, phaseId: 'p1' },
          { nodeId: 'b', kind: 'phase' as const, phaseId: 'p2' }
        ],
        connections: [{ from: { nodeId: 'a' }, to: { nodeId: 'b' } }]
      };
      expect(candidateBlockEnableDisabledReason(withConn)).toContain('connections');
      expect(enableCandidateBlockControl(withConn)).toBe(withConn);

      const withChildWf = {
        ...base,
        nodes: [{ nodeId: 'c', kind: 'workflow' as const, workflowId: 'child-wf' }]
      };
      expect(candidateBlockEnableDisabledReason(withChildWf)).toContain('only Phase');
      expect(enableCandidateBlockControl(withChildWf)).toBe(withChildWf);

      const withNinePhases = {
        ...base,
        nodes: Array.from({ length: 9 }, (_, i) => ({
          nodeId: `n${i + 1}`,
          kind: 'phase' as const,
          phaseId: 'p1'
        }))
      };
      expect(candidateBlockEnableDisabledReason(withNinePhases)).toContain('at most 8');
      expect(enableCandidateBlockControl(withNinePhases)).toBe(withNinePhases);
    });
  });
});
