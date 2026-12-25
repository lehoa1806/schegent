/**
 * Review gap GC-10 (2026-11-12) — the per-phase and per-evaluation readers of the spend, retry and
 * loop limits apply the tighten-only rule: a repository layer may lower a limit and never raise,
 * clear or disable it. A fake `inspect` layers keys the way the editor does.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('vscode', () => ({
  workspace: { getConfiguration: () => configurationFor() },
  Uri: { file: (path: string) => ({ fsPath: path }) }
}));

import {
  readAuditLossPolicy,
  readEphemeralVendorSessions,
  readForceContinueOnRetryCap,
  readForceContinueOnRetryCapLimit,
  readHandoffContentRetentionPolicy,
  readMaxUnchangedComparisons,
  readMaxUnchangedComparisonsLimit,
  readQueueFailurePolicyDefault,
  readRetryCap,
  readSpendLimits,
  readSqliteBackupRetentionPolicy
} from '../../../src/activation/uncached-settings-accessors';

interface Layers {
  readonly default?: unknown;
  readonly global?: unknown;
  readonly workspace?: unknown;
  readonly folder?: unknown;
}

let table: Readonly<Record<string, Layers>> = {};
const configurationFor = (): unknown => ({
  get: (key: string, fallback?: unknown) => {
    const layers = table[key] ?? {};
    return layers.folder ?? layers.workspace ?? layers.global ?? layers.default ?? fallback;
  },
  inspect: (key: string) => {
    const layers = table[key] ?? {};
    return {
      key,
      defaultValue: layers.default,
      globalValue: layers.global,
      workspaceValue: layers.workspace,
      workspaceFolderValue: layers.folder
    };
  }
});

const ROOT = '/workspace';

describe('GC-10 — uncached run-limit readers are tighten-only', () => {
  it('a workspace cannot clear or raise the user spend caps', () => {
    table = {
      'spend.maxUsdPerRun': { default: null, global: 5, workspace: null },
      'spend.maxTokensPerRun': { default: null, global: 1000, workspace: 50_000 }
    };

    expect(readSpendLimits()).toEqual({
      limitUsd: { value: 5, origin: 'user' },
      limitTokens: { value: 1000, origin: 'user' }
    });
  });

  it('a workspace can set a spend cap the operator left open', () => {
    table = { 'spend.maxUsdPerRun': { default: null, workspace: 2 } };

    expect(readSpendLimits().limitUsd).toEqual({ value: 2, origin: 'workspace' });
  });

  it('a workspace cannot turn on continuing past the retry cap', () => {
    table = { 'retry.forceContinueOnCap': { default: false, workspace: true } };

    expect(readForceContinueOnRetryCap(ROOT)).toBe(false);
    expect(readForceContinueOnRetryCapLimit(ROOT)).toEqual({ value: false, origin: 'default' });
  });

  it('a folder can turn it off when the user turned it on', () => {
    table = { 'retry.forceContinueOnCap': { default: false, global: true, folder: false } };

    expect(readForceContinueOnRetryCapLimit(ROOT)).toEqual({ value: false, origin: 'workspace-folder' });
  });

  it('a workspace cannot raise the user retry cap, and can lower it', () => {
    table = { 'retry.maxAttempts': { default: 5, global: 2, workspace: 5 } };
    expect(readRetryCap(ROOT)).toBe(2);

    table = { 'retry.maxAttempts': { default: 5, global: 4, folder: 1 } };
    expect(readRetryCap(ROOT)).toBe(1);
  });

  it('an out-of-range user retry cap still reads as the manifest maximum', () => {
    table = { 'retry.maxAttempts': { default: 5, global: 20 } };

    expect(readRetryCap(ROOT)).toBe(5);
  });

  it('a workspace cannot turn off or widen the user unchanged-comparison bound', () => {
    table = { 'loop.maxUnchangedComparisons': { default: 0, global: 3, workspace: 0 } };
    expect(readMaxUnchangedComparisons(ROOT)).toBe(3);

    table = { 'loop.maxUnchangedComparisons': { default: 0, global: 3, folder: 7 } };
    expect(readMaxUnchangedComparisonsLimit(ROOT)).toEqual({ value: 3, origin: 'user' });
  });

  it('a workspace can turn the bound on', () => {
    table = { 'loop.maxUnchangedComparisons': { default: 0, workspace: 2 } };

    expect(readMaxUnchangedComparisonsLimit(ROOT)).toEqual({ value: 2, origin: 'workspace' });
  });
});

describe('250 BUG-002 (FR-017a) — readAuditLossPolicy reads strictly global user scope', () => {
  it('defaults to auto-reanchor when unset and ignores workspace and folder overrides', () => {
    table = { 'audit.lossPolicy': { default: 'auto-reanchor', workspace: 'block', folder: 'degrade' } };
    expect(readAuditLossPolicy()).toBe('auto-reanchor');
  });

  it('honors global user block/degrade/auto-reanchor even when workspace tries to override it', () => {
    table = { 'audit.lossPolicy': { global: 'block', workspace: 'auto-reanchor', folder: 'degrade' } };
    expect(readAuditLossPolicy()).toBe('block');

    table = { 'audit.lossPolicy': { global: 'degrade', workspace: 'auto-reanchor' } };
    expect(readAuditLossPolicy()).toBe('degrade');

    table = { 'audit.lossPolicy': { global: 'auto-reanchor', workspace: 'block' } };
    expect(readAuditLossPolicy()).toBe('auto-reanchor');
  });

  it('fails conservatively to block when global user value is invalid', () => {
    table = { 'audit.lossPolicy': { global: 'bypass-all' } };
    expect(readAuditLossPolicy()).toBe('block');

    table = { 'audit.lossPolicy': { global: 123 } };
    expect(readAuditLossPolicy()).toBe('block');
  });
});

describe('FR-R9-04 — globalStorage retention bounds are application-scoped and ephemeralVendorSessions is tighten-only', () => {
  it('ignores workspace and folder overrides for handoffContentRetention* and backupRetention*', () => {
    table = {
      'storage.handoffContentRetentionMaxAgeDays': { global: 14, workspace: 3650, folder: 1 },
      'storage.handoffContentRetentionMaxBytes': { global: 4_194_304, workspace: 1_073_741_824 },
      'storage.backupRetentionMaxAgeDays': { global: 60, workspace: 1, folder: 1 },
      'storage.backupRetentionMaxCount': { global: 25, workspace: 1, folder: 1 },
      'storage.backupRetentionMaxBytes': { global: 4_294_967_296, workspace: 67_108_864 }
    };

    expect(readHandoffContentRetentionPolicy(ROOT)).toEqual({
      maxAgeDays: 14,
      maxBytes: 4_194_304
    });
    expect(readSqliteBackupRetentionPolicy(ROOT)).toEqual({
      maxAgeDays: 60,
      maxCount: 25,
      maxBytes: 4_294_967_296
    });
  });

  it('falls back to manifest defaults when globalValue is absent or out of range even if workspace sets a value', () => {
    table = {
      'storage.handoffContentRetentionMaxAgeDays': { workspace: 1 },
      'storage.backupRetentionMaxCount': { global: 0, workspace: 1 },
      'storage.backupRetentionMaxAgeDays': { global: 99999, folder: 2 }
    };

    expect(readHandoffContentRetentionPolicy(ROOT)).toEqual({
      maxAgeDays: 30,
      maxBytes: 33_554_432
    });
    expect(readSqliteBackupRetentionPolicy(ROOT)).toEqual({
      maxAgeDays: 30,
      maxCount: 10,
      maxBytes: 2_147_483_648
    });
  });

  it('enforces tighten-only resolution on readEphemeralVendorSessions (true at any layer wins)', () => {
    table = { 'privacy.ephemeralVendorSessions': { default: false, global: true, workspace: false, folder: false } };
    expect(readEphemeralVendorSessions(ROOT)).toBe(true);

    table = { 'privacy.ephemeralVendorSessions': { default: false, global: false, workspace: true, folder: false } };
    expect(readEphemeralVendorSessions(ROOT)).toBe(true);

    table = { 'privacy.ephemeralVendorSessions': { default: false, global: false, folder: true } };
    expect(readEphemeralVendorSessions(ROOT)).toBe(true);

    table = { 'privacy.ephemeralVendorSessions': { default: false, global: false, workspace: false, folder: false } };
    expect(readEphemeralVendorSessions(ROOT)).toBe(false);
  });

  it('defaults unknown queue.haltOnTaskFailure values fail-closed to halt-on-failure (M040)', () => {
    for (const bad of [true, 'haltonfailure', '', 123, null]) {
      table = { 'queue.haltOnTaskFailure': { global: bad } };
      expect(readQueueFailurePolicyDefault(ROOT)).toBe('halt-on-failure');
    }
    table = { 'queue.haltOnTaskFailure': { global: 'continue' } };
    expect(readQueueFailurePolicyDefault(ROOT)).toBe('continue');
    table = { 'queue.haltOnTaskFailure': { global: 'halt-on-failure' } };
    expect(readQueueFailurePolicyDefault(ROOT)).toBe('halt-on-failure');
    table = {};
    expect(readQueueFailurePolicyDefault(ROOT)).toBe('halt-on-failure');
  });
});
