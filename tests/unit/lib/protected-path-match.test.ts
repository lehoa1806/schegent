// Round 10 O12 — Per-invocation lstat/readlink memoization in protected-path-match.ts
// eliminates redundant stat calls over shared prefixes within a single match without
// caching across calls (so symlink mutations between invocations are always observed).

import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const lstatCounts = new Map<string, number>();

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const wrappedLstat = ((...args: Parameters<typeof actual.lstatSync>) => {
    const key = String(args[0]);
    lstatCounts.set(key, (lstatCounts.get(key) ?? 0) + 1);
    return actual.lstatSync(...args);
  }) as typeof actual.lstatSync;
  return {
    ...actual,
    lstatSync: wrappedLstat,
    default: { ...actual, lstatSync: wrappedLstat }
  };
});

import {
  doesSubtreeOverlapProtectedPathsSync,
  isTargetProtectedPathSync
} from '../../../src/lib/protected-path-match';

describe('Round 10 O12 — per-invocation lstat memoization in protected-path-match', () => {
  let rootDir: string;

  beforeEach(async () => {
    lstatCounts.clear();
    rootDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'schegent-o12-'));
    await fsp.mkdir(path.join(rootDir, 'a', 'b', 'c', '.schegent', 'sqlite'), { recursive: true });
    await fsp.writeFile(path.join(rootDir, 'a', 'b', 'c', '.schegent', 'sqlite', 'schegent.db'), 'db');
    await fsp.writeFile(path.join(rootDir, 'a', 'b', 'c', 'workspace.txt'), 'ok');
  });

  afterEach(async () => {
    await fsp.rm(rootDir, { recursive: true, force: true });
  });

  it('calls lstatSync at most once per distinct path component during a multi-protected-path check', () => {
    const sqliteDir = path.join(rootDir, 'a', 'b', 'c', '.schegent', 'sqlite');
    const protectedPaths = [
      path.join(sqliteDir, 'schegent.db'),
      path.join(sqliteDir, 'schegent.db-wal'),
      path.join(sqliteDir, 'schegent.db-shm')
    ];
    const target = path.join(rootDir, 'a', 'b', 'c', 'workspace.txt');

    lstatCounts.clear();
    expect(isTargetProtectedPathSync(target, protectedPaths)).toBe(false);
    expect(lstatCounts.size).toBeGreaterThan(0);
    for (const [statPath, count] of lstatCounts) {
      expect(count, `expected at most 1 lstatSync call for ${statPath}`).toBe(1);
    }

    lstatCounts.clear();
    expect(doesSubtreeOverlapProtectedPathsSync(path.join(rootDir, 'a', 'b'), protectedPaths)).toBe(true);
  });

  it('does not cache across top-level calls when a symlink changes between invocations', async () => {
    if (process.platform === 'win32') return;
    const sqliteDir = path.join(rootDir, 'a', 'b', 'c', '.schegent', 'sqlite');
    const dbPath = path.join(sqliteDir, 'schegent.db');
    const benignPath = path.join(rootDir, 'a', 'b', 'c', 'workspace.txt');
    const linkPath = path.join(rootDir, 'a', 'b', 'c', 'link-entry');

    await fsp.symlink(benignPath, linkPath);
    expect(isTargetProtectedPathSync(linkPath, [dbPath])).toBe(false);

    await fsp.unlink(linkPath);
    await fsp.symlink(dbPath, linkPath);
    expect(isTargetProtectedPathSync(linkPath, [dbPath])).toBe(true);
  });
});
