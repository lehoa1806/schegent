// Feature 103 (T063, T064 — FR-038, FR-039) & Feature 348 (`FR-R10-08` `S05`) —
// re-running a Workflow from History is a Workflow launch (`CMD_LAUNCH_WORKFLOW`),
// and nothing else. `CMD_LAUNCH_PIPELINE` is retired.

import { describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

const mocks = vi.hoisted(() => ({
  workspaceRoot: '/tmp/schegent-history-rerun-contract' as string | null
}));

vi.mock('../../src/host-services/workspace-folder-picker', () => ({
  getCanonicalWorkspaceRoot: () =>
    mocks.workspaceRoot === null
      ? undefined
      : { uri: { fsPath: mocks.workspaceRoot, scheme: 'file' }, name: 'ws', index: 0 }
}));

import { CMD_LAUNCH_WORKFLOW } from '../../src/contracts/sidebar-ipc';
import { validateInboundMessage } from '../../src/contracts/runtime-validators';

function runRequest(overrides: Record<string, unknown> = {}): unknown {
  return {
    pipelineId: 'alpha',
    inputs: [{ portId: 'brief', type: 'text', value: 'ship it' }],
    supplemental: [{ kind: 'text', text: 'carried over from the run' }],
    outputs: [{ portId: 'report', target: 'out/report.md' }],
    ...overrides
  };
}

describe('Feature 348 S05 / FR-038 — History rerun reaches the single Workflow launch path', () => {
  const withQueue = (request: unknown, extra: Record<string, unknown> = {}): unknown => ({
    type: CMD_LAUNCH_WORKFLOW,
    correlationId: 'rerun-1',
    payload: {
      workflowId: 'wf-a',
      startNodeId: 'start',
      request,
      queueId: 'q-nightly',
      ...extra
    }
  });

  it('accepts a valid Workflow rerun submission carrying queueId', () => {
    expect(validateInboundMessage(withQueue(runRequest()))).toMatchObject({ ok: true });
  });

  it('refuses a forged catalogVersion inside the request or payload', () => {
    expect(
      validateInboundMessage(
        withQueue(runRequest({ catalogVersion: { kind: 'workflow', id: 'wf-a', versionId: 'v7' } }))
      )
    ).toMatchObject({ ok: false, reason: 'invalid-payload' });
    expect(
      validateInboundMessage(
        withQueue(runRequest(), { catalogVersion: { kind: 'workflow', id: 'wf-a', versionId: 'v7' } })
      )
    ).toMatchObject({ ok: false, reason: 'invalid-payload' });
  });

  it('refuses retired CMD_LAUNCH_PIPELINE at ingress as unknown-type', () => {
    expect(
      validateInboundMessage({
        type: 'CMD_LAUNCH_PIPELINE',
        correlationId: 'rerun-legacy',
        payload: { request: runRequest(), queueId: 'q-nightly' }
      })
    ).toMatchObject({ ok: false, reason: 'unknown-type' });
  });

  it('keeps a single host freeze-and-enqueue seam (node-run-starter.ts)', () => {
    const commandsDir = path.resolve(__dirname, '../../src/ui/sidebar/commands');
    const files = fs.readdirSync(commandsDir).filter((f) => f.endsWith('.ts'));
    expect(files).not.toContain('cmd-launch-pipeline.ts');
    expect(files).toContain('cmd-launch-workflow.ts');
  });
});
