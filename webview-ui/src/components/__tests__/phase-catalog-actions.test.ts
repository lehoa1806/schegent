import { describe, expect, it } from 'vitest';
import type { PhaseCatalogSourceRecord } from '../../lib/snapshot-types';
import {
  migrateEditStateKey,
  phaseDocumentPatch,
  phaseEditAtHistoryStep,
  updatePhaseRow
} from '../PipelineBuilderEditors/phase-catalog-actions';
import { sourceRecordToMutable } from '../PipelineBuilderEditors/phase-catalog-state';
import type { MutablePhase } from '../PipelineBuilderEditors/types';

function makeRecord(
  phaseId: string,
  overrides: Partial<NonNullable<PhaseCatalogSourceRecord['definition']>> = {}
): PhaseCatalogSourceRecord {
  const definition = {
    phaseId,
    name: `Phase ${phaseId}`,
    version: 1,
    instruction: `Run ${phaseId}.`,
    ...overrides
  };
  return {
    key: `${phaseId}::0`,
    phaseId,
    status: 'effective',
    definition,
    display: {},
    errors: []
  };
}

describe('phaseDocumentPatch (H05)', () => {
  it('sets omitted authored fields to undefined while preserving included fields', () => {
    const patch = phaseDocumentPatch({
      id: 'p1',
      name: 'Phase 1',
      version: 1,
      skill: 'my-skill'
    });
    expect(patch.id).toBe('p1');
    expect(patch.skill).toBe('my-skill');
    expect('instruction' in patch && patch.instruction === undefined).toBe(true);
    expect('description' in patch && patch.description === undefined).toBe(true);
    expect('retryCondition' in patch && patch.retryCondition === undefined).toBe(true);
    expect('phaseId' in patch).toBe(false);
  });
});

describe('migrateEditStateKey (O17)', () => {
  it('moves rawJsonMode across a draft sourceKey rename without losing state', () => {
    const next = migrateEditStateKey(
      { 'draft::new-phase': { rawJsonMode: true }, 'p1::0': { rawJsonMode: false } },
      'draft::new-phase',
      'draft::renamed-phase'
    );
    expect(next).toEqual({
      'p1::0': { rawJsonMode: false },
      'draft::renamed-phase': { rawJsonMode: true }
    });
  });
});

describe('phaseEditAtHistoryStep (H26)', () => {
  const recA = makeRecord('phase-a');
  const recB = makeRecord('phase-b');
  const rowA = sourceRecordToMutable(recA);
  const rowB = sourceRecordToMutable(recB);

  it('returns create for an unsaved row, edit for a diverged stored row, and null at adopted rows', () => {
    const draft: MutablePhase = {
      id: 'new-phase',
      name: 'New Phase',
      version: 1,
      instruction: 'Do work.',
      sourceKey: 'draft::new-phase',
      sourceStatus: 'effective',
      sourceErrors: [],
      persisted: false
    };
    const editedA: MutablePhase = { ...rowA, name: 'Edited A' };
    const history: MutablePhase[][] = [
      [rowA, rowB],
      [editedA, rowB],
      [rowA, rowB, draft]
    ];

    const atDraft = phaseEditAtHistoryStep(
      { phases: [rowA, rowB], selectedIndex: 0, mutation: null, mutationSourceKey: null },
      history,
      2,
      [recA, recB]
    );
    expect(atDraft.mutation).toEqual({ kind: 'create', phaseId: 'new-phase' });
    expect(atDraft.mutationSourceKey).toBe('draft::new-phase');
    expect(atDraft.selectedIndex).toBe(2);

    const atEdited = phaseEditAtHistoryStep(
      { phases: [rowA, rowB], selectedIndex: 1, mutation: null, mutationSourceKey: null },
      history,
      1,
      [recA, recB]
    );
    expect(atEdited.mutation).toEqual({ kind: 'edit', phaseId: 'phase-a' });
    expect(atEdited.mutationSourceKey).toBe('phase-a::0');
    expect(atEdited.selectedIndex).toBe(0);

    const atAdopted = phaseEditAtHistoryStep(
      {
        phases: [rowA, rowB, draft],
        selectedIndex: 2,
        mutation: { kind: 'create', phaseId: 'new-phase' },
        mutationSourceKey: 'draft::new-phase'
      },
      history,
      0,
      [recA, recB]
    );
    expect(atAdopted.mutation).toBeNull();
    expect(atAdopted.mutationSourceKey).toBeNull();
    expect(atAdopted.selectedIndex).toBeNull();
  });

  it('does not treat a newer catalog record of another Phase as a local edit', () => {
    const newerRecB = makeRecord('phase-b', { name: 'Host Updated B' });
    const history: MutablePhase[][] = [[rowA, rowB]];

    const result = phaseEditAtHistoryStep(
      { phases: [rowA, rowB], selectedIndex: 0, mutation: null, mutationSourceKey: null },
      history,
      0,
      [recA, newerRecB]
    );
    expect(result.mutation).toBeNull();
    expect(result.mutationSourceKey).toBeNull();
    expect(result.selectedIndex).toBe(0);
  });

  it('keeps a new Phase open after Undo of a typed ID', () => {
    const initialDraft: MutablePhase = {
      id: 'new-phase',
      name: 'New Phase',
      version: 1,
      instruction: 'Do work.',
      sourceKey: 'draft::new-phase',
      sourceStatus: 'effective',
      sourceErrors: [],
      persisted: false
    };
    const renamedEdit = updatePhaseRow(
      [rowA, initialDraft],
      1,
      { id: 'my-phase' },
      { kind: 'create', phaseId: 'new-phase' },
      'draft::new-phase'
    );
    expect(renamedEdit).not.toBeNull();

    const history: MutablePhase[][] = [[rowA], [rowA, initialDraft], renamedEdit!.phases];
    const undone = phaseEditAtHistoryStep(
      {
        phases: renamedEdit!.phases,
        selectedIndex: 1,
        mutation: renamedEdit!.mutation,
        mutationSourceKey: renamedEdit!.mutationSourceKey
      },
      history,
      1,
      [recA]
    );
    expect(undone.mutation).toEqual({ kind: 'create', phaseId: 'new-phase' });
    expect(undone.mutationSourceKey).toBe('draft::new-phase');
    expect(undone.selectedIndex).toBe(1);
  });
});
