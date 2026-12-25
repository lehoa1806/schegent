import { describe, expect, it } from 'vitest';
import {
  composeRunRequest,
  errorsByField,
  operatorPorts,
  overwriteRequestedPorts,
  supplementalErrors
} from '../run-composition';
import type { PipelineInputPort, PipelineOutputPort } from '../snapshot-types';
import type { RunRequestFieldError } from '../../../../src/contracts/run-request';

const INPUT_PORTS: readonly PipelineInputPort[] = [
  { portId: 'topic', label: 'Topic', type: 'text', required: true },
  { portId: 'carried', label: 'Carried', type: 'pipeline-output' }
];

const OUTPUT_PORTS: readonly PipelineOutputPort[] = [
  { portId: 'report', label: 'Report', type: 'markdown' },
  { portId: 'notes', label: 'Notes', type: 'markdown' }
];

describe('Round 10 H03 — run-composition target-scoped overwrite confirmation', () => {
  it('emits overwriteConfirmed only when confirmed target matches the current target exactly', () => {
    const matched = composeRunRequest({
      pipelineId: 'pipe-1',
      inputPorts: operatorPorts(INPUT_PORTS),
      outputPorts: OUTPUT_PORTS,
      inputValues: { topic: 'alpha' },
      supplementalValues: {},
      outputTargets: { report: 'docs/a.md', notes: 'docs/n.md' },
      sideEffectConfirmed: {},
      overwriteConfirmed: { report: 'docs/a.md' }
    });

    expect(matched.request.outputs).toEqual([
      { portId: 'report', target: 'docs/a.md', overwriteConfirmed: true },
      { portId: 'notes', target: 'docs/n.md' }
    ]);

    const changed = composeRunRequest({
      pipelineId: 'pipe-1',
      inputPorts: operatorPorts(INPUT_PORTS),
      outputPorts: OUTPUT_PORTS,
      inputValues: { topic: 'alpha' },
      supplementalValues: {},
      outputTargets: { report: 'docs/b.md', notes: 'docs/n.md' },
      sideEffectConfirmed: {},
      overwriteConfirmed: { report: 'docs/a.md' }
    });

    expect(changed.request.outputs).toEqual([
      { portId: 'report', target: 'docs/b.md' },
      { portId: 'notes', target: 'docs/n.md' }
    ]);
  });

  it('tracks supplemental positional keys and maps field/overwrite refusals', () => {
    const composed = composeRunRequest({
      pipelineId: 'pipe-1',
      inputPorts: operatorPorts(INPUT_PORTS),
      outputPorts: OUTPUT_PORTS,
      inputValues: {},
      supplementalValues: {
        'local-file': 'src/a.ts',
        url: 'https://example.test',
        instruction: 'be brief'
      },
      outputTargets: { report: 'docs/a.md' },
      sideEffectConfirmed: {},
      overwriteConfirmed: {}
    });

    expect(composed.supplementalKeys).toEqual(['local-file', 'url']);
    expect(composed.request.instructions).toBe('be brief');

    const errors: readonly RunRequestFieldError[] = [
      { field: 'supplemental[1]', code: 'type-mismatch', message: 'Bad URL' },
      { field: 'instructions', code: 'instructions-too-long', message: 'Too long' },
      { field: 'outputs.report', code: 'output-overwrite-unconfirmed', message: 'Exists' }
    ];
    expect(supplementalErrors(errors, composed.supplementalKeys)).toEqual(
      new Map([
        ['url', 'Bad URL'],
        ['instruction', 'Too long']
      ])
    );
    expect(errorsByField(errors).get('outputs.report')).toBe('Exists');
    expect(overwriteRequestedPorts(errors)).toEqual(new Set(['report']));
  });
});
