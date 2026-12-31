import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { envelopePresent } from './envelope-presence';

const ROOT = resolve(__dirname, '../..');
const WORKSPACE_ROOT = resolve(ROOT, '..');
const HAS_ENVELOPE = envelopePresent();
const read = (path: string): string => readFileSync(resolve(ROOT, path), 'utf8');
const readWorkspace = (path: string): string => readFileSync(resolve(WORKSPACE_ROOT, path), 'utf8');

describe('accepted product-boundary decisions', () => {
  it('keeps offline execution outside the current promise and visible before submission', () => {
    const concepts = read('docs/user/concepts-and-capabilities.md');
    // Feature 285 (OD-2, FR-002): the Queue task composer carries the note the retired form did.
    const composer = read('webview-ui/src/components/QueueTaskComposer.svelte');
    expect(concepts).toMatch(/local-first,\s+not\s+offline/i);
    expect(concepts).toMatch(/offline/i);
    expect(composer).toContain('data-testid="dashboard-network-dependence-note"');
    expect(composer).toContain('Local-first, not offline');
  });

  it.skipIf(!HAS_ENVELOPE)('keeps remote, multi-user, and parallel execution behind the architecture gate', () => {
    const gate = readWorkspace('docs/architecture/remote-multi-user-expansion-gate.md');
    for (const section of [
      'Authentication and authorization',
      'Tenant and workspace isolation',
      'Durable scheduling and execution',
      'Distributed locking and idempotency',
      'Secret brokering',
      'Evidence, retention, and privacy',
      'Prompt-injection and tool policy',
      'Rollout and rollback',
      'Required threat model',
      'Exit criteria'
    ]) {
      expect(gate).toContain(section);
    }
    expect(gate).toContain('The concurrency cap remains pinned at one');
    expect(gate).toContain('Status update — feature 092');
    expect(gate).toContain('did not go through the implementation RFC');
    expect(read('ARCHITECTURE.md')).toContain('expansion architecture gate');
  });
});
