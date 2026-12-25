/**
 * Review gap GC-10 (2026-11-12) — a repository's `.vscode/settings.json` may tighten an operator's
 * spend, retry or loop limit and never loosen or clear it. The operator's value is the user layer,
 * else the manifest default.
 */
import { describe, expect, it } from 'vitest';

import {
  RUN_LIMIT_KEYS,
  findInvalidSpendCapSetting,
  mergeIdleTimeoutLayers,
  resolveRunLimit
} from '../../../src/config/tighten-only-limits';

describe('GC-10 — run limits a workspace may only tighten', () => {
  it('covers exactly the spend, retry, loop and invocation time limits', () => {
    expect([...RUN_LIMIT_KEYS].sort()).toEqual([
      'invocation.idleTimeoutSeconds',
      'invocation.maxDurationSeconds',
      'loop.maxIterations',
      'loop.maxUnchangedComparisons',
      'retry.forceContinueOnCap',
      'retry.maxAttempts',
      'spend.maxTokensPerRun',
      'spend.maxUsdPerRun'
    ]);
  });

  it('returns the manifest default from the default layer when nothing is set', () => {
    expect(resolveRunLimit('spend.maxUsdPerRun', undefined)).toEqual({
      value: null,
      origin: 'default',
      ignoredLayers: []
    });
    expect(resolveRunLimit('retry.maxAttempts', {})).toEqual({ value: 5, origin: 'default', ignoredLayers: [] });
  });

  describe('spend ceilings, where null is no bound', () => {
    it('ignores a workspace value above the user cap', () => {
      expect(resolveRunLimit('spend.maxUsdPerRun', { globalValue: 5, workspaceValue: 10 })).toEqual({
        value: 5,
        origin: 'user',
        ignoredLayers: ['workspace']
      });
    });

    it('ignores a workspace null that would clear the user cap', () => {
      expect(resolveRunLimit('spend.maxTokensPerRun', { globalValue: 1000, workspaceValue: null })).toEqual({
        value: 1000,
        origin: 'user',
        ignoredLayers: ['workspace']
      });
    });

    it('lets a workspace set a cap where the operator has none', () => {
      expect(resolveRunLimit('spend.maxUsdPerRun', { defaultValue: null, workspaceValue: 3 })).toEqual({
        value: 3,
        origin: 'workspace',
        ignoredLayers: []
      });
    });

    it('takes the tightest of user, workspace and folder', () => {
      expect(
        resolveRunLimit('spend.maxUsdPerRun', { globalValue: 5, workspaceValue: 2, workspaceFolderValue: 1 })
      ).toEqual({ value: 1, origin: 'workspace-folder', ignoredLayers: [] });
    });

    it('ignores a workspace value outside the setting schema', () => {
      expect(resolveRunLimit('spend.maxUsdPerRun', { globalValue: 5, workspaceFolderValue: 0 })).toEqual({
        value: 5,
        origin: 'user',
        ignoredLayers: ['workspace-folder']
      });
    });
  });

  describe('retry.forceContinueOnCap', () => {
    it('ignores a workspace true', () => {
      expect(resolveRunLimit('retry.forceContinueOnCap', { defaultValue: false, workspaceValue: true })).toEqual({
        value: false,
        origin: 'default',
        ignoredLayers: ['workspace']
      });
    });

    it('lets a workspace false override a user true', () => {
      expect(
        resolveRunLimit('retry.forceContinueOnCap', { globalValue: true, workspaceFolderValue: false })
      ).toEqual({ value: false, origin: 'workspace-folder', ignoredLayers: [] });
    });
  });

  describe('retry and loop ceilings', () => {
    it('ignores a workspace retry cap above the user cap and accepts one below', () => {
      expect(resolveRunLimit('retry.maxAttempts', { globalValue: 2, workspaceValue: 5 })).toEqual({
        value: 2,
        origin: 'user',
        ignoredLayers: ['workspace']
      });
      expect(resolveRunLimit('retry.maxAttempts', { defaultValue: 5, workspaceValue: 3 })).toEqual({
        value: 3,
        origin: 'workspace',
        ignoredLayers: []
      });
    });

    it('ignores a workspace iteration cap above the default', () => {
      expect(resolveRunLimit('loop.maxIterations', { defaultValue: 10, workspaceValue: 20 })).toEqual({
        value: 10,
        origin: 'default',
        ignoredLayers: ['workspace']
      });
    });

    it('does not report a workspace value equal to the operator value', () => {
      expect(resolveRunLimit('loop.maxIterations', { globalValue: 4, workspaceValue: 4 })).toEqual({
        value: 4,
        origin: 'user',
        ignoredLayers: []
      });
    });
  });

  describe('loop.maxUnchangedComparisons, where 0 is no bound', () => {
    it('lets a workspace turn the bound on', () => {
      expect(
        resolveRunLimit('loop.maxUnchangedComparisons', { defaultValue: 0, workspaceValue: 3 })
      ).toEqual({ value: 3, origin: 'workspace', ignoredLayers: [] });
    });

    it('ignores a workspace 0 that would turn the user bound off, and a larger bound', () => {
      expect(resolveRunLimit('loop.maxUnchangedComparisons', { globalValue: 3, workspaceValue: 0 })).toEqual({
        value: 3,
        origin: 'user',
        ignoredLayers: ['workspace']
      });
      expect(
        resolveRunLimit('loop.maxUnchangedComparisons', { globalValue: 3, workspaceFolderValue: 5 })
      ).toEqual({ value: 3, origin: 'user', ignoredLayers: ['workspace-folder'] });
    });
  });

  // GC-10 follow-up (2026-11-12) — the idle window and the wall-clock bound stop a runaway invocation,
  // so a repository may shorten them and never lengthen them.
  describe('invocation time bounds', () => {
    it('ignores a workspace idle window or wall-clock bound longer than the operator\'s', () => {
      expect(resolveRunLimit('invocation.idleTimeoutSeconds', { defaultValue: 5400, workspaceValue: 86_400 })).toEqual({
        value: 5400,
        origin: 'default',
        ignoredLayers: ['workspace']
      });
      expect(resolveRunLimit('invocation.maxDurationSeconds', { globalValue: 7200, workspaceFolderValue: 600 })).toEqual({
        value: 600,
        origin: 'workspace-folder',
        ignoredLayers: []
      });
    });

    it('takes the operator\'s legacy idle value as the baseline, and the legacy repository layers only while the new key is unset', () => {
      expect(
        mergeIdleTimeoutLayers({ defaultValue: 5400, workspaceValue: 9000 }, { defaultValue: 5400, globalValue: 300 })
      ).toEqual({ defaultValue: 5400, globalValue: 300, workspaceValue: 9000, workspaceFolderValue: undefined });
      expect(
        mergeIdleTimeoutLayers({ defaultValue: 5400, globalValue: 600 }, { defaultValue: 5400, workspaceFolderValue: 300 })
      ).toEqual({ defaultValue: 5400, globalValue: 600, workspaceValue: undefined, workspaceFolderValue: undefined });
      expect(
        mergeIdleTimeoutLayers({ defaultValue: 5400 }, { defaultValue: 5400, workspaceValue: 300 })
      ).toEqual({ defaultValue: 5400, globalValue: undefined, workspaceValue: 300, workspaceFolderValue: undefined });
    });
  });

  describe('Round 10 M113 — out-of-range user layer values are checked against schema', () => {
    it('falls back to schema default for globalValue 0 on time and iteration limits, with and without valid repo value', () => {
      expect(resolveRunLimit('invocation.idleTimeoutSeconds', { globalValue: 0 })).toEqual({
        value: 5400,
        origin: 'default',
        ignoredLayers: []
      });
      expect(
        resolveRunLimit('invocation.idleTimeoutSeconds', { globalValue: 0, workspaceValue: 600 })
      ).toEqual({
        value: 600,
        origin: 'workspace',
        ignoredLayers: []
      });
      expect(resolveRunLimit('invocation.maxDurationSeconds', { globalValue: 0 })).toEqual({
        value: 21600,
        origin: 'default',
        ignoredLayers: []
      });
      expect(
        resolveRunLimit('invocation.maxDurationSeconds', { globalValue: 0, workspaceValue: 1800 })
      ).toEqual({
        value: 1800,
        origin: 'workspace',
        ignoredLayers: []
      });
      expect(resolveRunLimit('loop.maxIterations', { globalValue: 0 })).toEqual({
        value: 10,
        origin: 'default',
        ignoredLayers: []
      });
      expect(
        resolveRunLimit('loop.maxIterations', { globalValue: 0, workspaceValue: 4 })
      ).toEqual({
        value: 4,
        origin: 'workspace',
        ignoredLayers: []
      });
    });

    it('keeps an out-of-range numeric spend cap of 0 rather than loosening to no cap', () => {
      expect(resolveRunLimit('spend.maxUsdPerRun', { globalValue: 0 })).toEqual({
        value: 0,
        origin: 'user',
        ignoredLayers: []
      });
      expect(resolveRunLimit('spend.maxTokensPerRun', { globalValue: 0 })).toEqual({
        value: 0,
        origin: 'user',
        ignoredLayers: []
      });
    });

    it('fails closed and flags non-numeric user spend caps so Run admission can refuse and name the setting', () => {
      expect(resolveRunLimit('spend.maxUsdPerRun', { globalValue: 'five' })).toEqual({
        value: 0,
        origin: 'user',
        ignoredLayers: [],
        invalidUserValue: true
      });
      expect(
        findInvalidSpendCapSetting((key) =>
          key === 'spend.maxUsdPerRun' ? { globalValue: 'five' } : undefined
        )
      ).toBe('schegent.spend.maxUsdPerRun');
      expect(
        findInvalidSpendCapSetting((key) =>
          key === 'spend.maxTokensPerRun' ? { globalValue: true } : undefined
        )
      ).toBe('schegent.spend.maxTokensPerRun');
      expect(findInvalidSpendCapSetting(() => ({ globalValue: 5 }))).toBeNull();
    });
  });
});
