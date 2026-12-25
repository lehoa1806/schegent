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
