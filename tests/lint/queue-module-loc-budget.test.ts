/**
 * FR-R9-03 (SC-001) — Locks the raw physical line count ceiling (< 800 raw lines)
 * for the `QueueManager` facade and each extracted collaborator under `src/queue/`.
 */

import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(__dirname, '..', '..');
const MAX_RAW_LINES = 800;

const QUEUE_DIR = resolve(REPO_ROOT, 'src/queue');
const QUEUE_MODULES = readdirSync(QUEUE_DIR)
  .filter((name) => name.endsWith('.ts') && !name.endsWith('.d.ts'))
  .sort()
  .map((name) => `src/queue/${name}`);

describe('FR-R9-03 — QueueManager facade and all src/queue modules stay under 800 raw lines', () => {
  it('discovers src/queue/queue-manager.ts and its extracted collaborators', () => {
    expect(QUEUE_MODULES).toContain('src/queue/queue-manager.ts');
    expect(QUEUE_MODULES.length).toBeGreaterThanOrEqual(6);
  });

  for (const relPath of QUEUE_MODULES) {
    it(`${relPath} is strictly under ${MAX_RAW_LINES} raw lines`, () => {
      const text = readFileSync(resolve(REPO_ROOT, relPath), 'utf8');
      const rawLines = text.split(/\r?\n/).length - (text.endsWith('\n') ? 1 : 0);
      expect(rawLines, `${relPath} grew to ${rawLines} raw lines`).toBeLessThan(MAX_RAW_LINES);
    });
  }
});
