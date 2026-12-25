import { describe, expect, it } from 'vitest';
import { hydratePhaseSlice, type PersistedPhaseBuilderSlice } from '../builder-webview-state';
import type { WorkflowSnapshot } from '../snapshot-types';

function makeSnapshot(revision: string, phases: readonly { phaseId: string; name: string }[]): WorkflowSnapshot {
  return {
    phaseCatalog: {
      state: 'ready',
      revision,
      warnings: [],
      effective: phases.map((p) => ({
        phaseId: p.phaseId,
        name: p.name,
        version: 1,
        instruction: `Run ${p.phaseId}.`
      })),
      records: phases.map((p) => ({
        key: `${p.phaseId}::0`,
        phaseId: p.phaseId,
        status: 'effective',
        definition: {
          phaseId: p.phaseId,
          name: p.name,
          version: 1,
          instruction: `Run ${p.phaseId}.`
        },
        display: {},
        errors: []
      }))
    }
  } as unknown as WorkflowSnapshot;
}

describe('hydratePhaseSlice (M002)', () => {
  it('starts a fresh undo history from rebased rows when catalog revision moved', () => {
    const oldPhaseOne = {
      id: 'phase-one',
      name: 'Local Edit One',
      version: 1,
      instruction: 'Run phase-one.',
      sourceKey: 'phase-one::0',
      sourceStatus: 'effective' as const,
      sourceErrors: [],
      persisted: true
    };
    const oldPhaseTwo = {
      id: 'phase-two',
      name: 'Old Catalog Two',
      version: 1,
      instruction: 'Run phase-two.',
      sourceKey: 'phase-two::0',
      sourceStatus: 'effective' as const,
      sourceErrors: [],
      persisted: true
    };
    const persisted: PersistedPhaseBuilderSlice = {
      adoptedRevision: 'rev-1',
      phases: [oldPhaseOne, oldPhaseTwo],
      selectedIndex: 0,
      mutation: { kind: 'edit', phaseId: 'phase-one' },
      mutationSourceKey: 'phase-one::0',
      history: [
        [{ ...oldPhaseOne, name: 'Initial One' }, oldPhaseTwo],
        [oldPhaseOne, oldPhaseTwo]
      ],
      historyIndex: 1,
      editStateById: {}
    };

    const hydrated = hydratePhaseSlice(
      persisted,
      makeSnapshot('rev-2', [
        { phaseId: 'phase-one', name: 'Initial One' },
        { phaseId: 'phase-two', name: 'Newer Host Two' }
      ])
    );

    expect(hydrated.adoptedRevision).toBe('rev-2');
    expect(hydrated.phases.find((p) => p.id === 'phase-one')?.name).toBe('Local Edit One');
    expect(hydrated.phases.find((p) => p.id === 'phase-two')?.name).toBe('Newer Host Two');
    // Old catalog history must NOT remain accessible via Undo.
    expect(hydrated.history).toHaveLength(1);
    expect(hydrated.historyIndex).toBe(0);
    expect(hydrated.history[0].find((p) => p.id === 'phase-two')?.name).toBe('Newer Host Two');
  });
});

describe('boundHistorySnapshots & pushWorkflowHistory (L076)', () => {
  it('matches forward-eviction semantics on small, oversized, and single-oversized inputs', async () => {
    const { boundHistorySnapshots } = await import('../builder-history-bound');

    // Small input: keeps all entries.
    expect(boundHistorySnapshots(['a', 'b', 'c'], 50, 1000)).toEqual(['a', 'b', 'c']);

    // Oversized input: drops oldest entries until within byte cap.
    const items = ['1111111111', '2222222222', '3333333333', '4444444444'];
    // Each JSON stringified item is 12 bytes; cap 25 bytes keeps newest 2 entries.
    expect(boundHistorySnapshots(items, 50, 25)).toEqual(['3333333333', '4444444444']);

    // Single oversized newest entry: always preserves the newest entry alone.
    expect(boundHistorySnapshots(['small', 'x'.repeat(200)], 50, 20)).toEqual(['x'.repeat(200)]);

    // Entry cap applies before byte cap.
    expect(boundHistorySnapshots(['a', 'b', 'c', 'd'], 2, 1000)).toEqual(['c', 'd']);
  });

  it('stepWorkflowHistory returns an unaliased copy so editing after undo cannot mutate history', async () => {
    const { pushWorkflowHistory, stepWorkflowHistory } = await import(
      '../../components/PipelineBuilderEditors/workflow-catalog-actions'
    );
    const { makeNewWorkflowDraft } = await import(
      '../../components/PipelineBuilderEditors/workflow-catalog-state'
    );

    const v1 = makeNewWorkflowDraft([]);
    const v2 = { ...v1, name: 'Second Name', nodes: [{ nodeId: 'n1', kind: 'phase' as const, phaseId: 'p1' }] };
    const track = pushWorkflowHistory({}, v1.sourceKey, v1, v2);
    const undone = stepWorkflowHistory(track, v1.sourceKey, -1);
    expect(undone).not.toBeNull();
    undone!.workflow.name = 'Mutated Locally';
    // Stored history snapshot at index 0 must remain untouched.
    expect(undone!.nextHistory[v1.sourceKey].snapshots[0].name).toBe('New Workflow');
  });
});
