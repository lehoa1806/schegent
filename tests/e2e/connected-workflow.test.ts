// FR-R3-129 (T1491, FR-003) & Feature 348 (`FR-R10-08` `S05`) — a connected
// composable Workflow's terminal transition wiring in `run-safety-wiring.ts`.
//
// Feature 348 (`S05`) retired legacy Pipeline-node `recordChildTerminal` /
// `makeChildRunFactsReader` routing; composable Workflows route every terminal
// leaf Run through `recordConnectedWorkflowTransition` -> `completeNodeAttemptSerialized`.
// This suite pins that production wiring and verifies it remains best-effort.

import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

describe('the terminal path reaches the composable workflow coordinator (FR-R3-129 / Feature 348 S05)', () => {
  it('run-safety-wiring routes a terminal Run into recordConnectedWorkflowTransition and has retired legacy recordChildTerminal', async () => {
    const wiring = await fs.readFile(
      path.resolve(__dirname, '..', '..', 'src', 'activation', 'run-safety-wiring.ts'),
      'utf8'
    );
    const composableWiring = await fs.readFile(
      path.resolve(__dirname, '..', '..', 'src', 'activation', 'composable-workflow-safety-wiring.ts'),
      'utf8'
    );
    expect(wiring).not.toContain('recordChildTerminal');
    expect(wiring).not.toContain('makeChildRunFactsReader');
    expect(composableWiring).not.toContain('recordChildTerminal');
    expect(composableWiring).not.toContain('makeChildRunFactsReader');

    const terminalAt = wiring.indexOf('onRunTerminal:');
    expect(terminalAt, 'onRunTerminal is gone').toBeGreaterThan(0);
    const handler = wiring.slice(terminalAt, wiring.indexOf('\n    }', terminalAt));
    expect(
      handler,
      'the terminal handler no longer reaches recordConnectedWorkflowTransition'
    ).toContain('recordConnectedWorkflowTransition');

    const routingAt = composableWiring.indexOf('async function recordConnectedWorkflowTransition');
    expect(routingAt, 'recordConnectedWorkflowTransition is gone').toBeGreaterThan(0);
    const routing = composableWiring.slice(routingAt);
    expect(routing, 'the routing record is not guarded').toMatch(/try\s*\{/);
    expect(routing).toMatch(/logger\.warn/);
    expect(routing).toContain('completeNodeAttemptSerialized');
  });
});
