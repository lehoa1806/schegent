import { describe, expect, it } from 'vitest';
import { IDLE_GENERAL_SETTINGS } from '../../../../lib/snapshot-types';
import { rebaseDraft, snapshotToDraft } from '../settings-draft';

describe('rebaseDraft (H07)', () => {
  it('returns the full next projection on initial sync when previousProjected is null', () => {
    const next = snapshotToDraft({ ...IDLE_GENERAL_SETTINGS, retryMaxAttempts: 4 });
    const current = snapshotToDraft(IDLE_GENERAL_SETTINGS);
    const result = rebaseDraft(null, next, current);
    expect(result.draft.retryMaxAttempts).toBe(4);
    expect(result.changedKeys).toContain('retryMaxAttempts');
  });

  it('keeps unsaved local edits on untouched keys while adopting externally changed keys', () => {
    const prev = snapshotToDraft({
      ...IDLE_GENERAL_SETTINGS,
      retryMaxAttempts: 2,
      loopMaxIterations: 10,
      cliEnvironmentAllowlist: ['PATH'],
      spendMaxUsdPerRun: null
    });
    const current = {
      ...prev,
      loopMaxIterations: 25,
      cliEnvironmentAllowlist: ['PATH', 'CUSTOM_VAR'],
      spendMaxUsdPerRun: 1.5
    };
    const next = snapshotToDraft({
      ...IDLE_GENERAL_SETTINGS,
      retryMaxAttempts: 5,
      loopMaxIterations: 10,
      cliEnvironmentAllowlist: ['PATH'],
      spendMaxUsdPerRun: null
    });

    const result = rebaseDraft(prev, next, current);
    expect(result.changedKeys).toEqual(['retryMaxAttempts']);
    expect(result.draft.retryMaxAttempts).toBe(5);
    expect(result.draft.loopMaxIterations).toBe(25);
    expect(result.draft.cliEnvironmentAllowlist).toEqual(['PATH', 'CUSTOM_VAR']);
    expect(result.draft.spendMaxUsdPerRun).toBe(1.5);
  });

  it('replaces an array or clearable key when its host-projected value changed externally', () => {
    const prev = snapshotToDraft({
      ...IDLE_GENERAL_SETTINGS,
      cliEnvironmentAllowlist: ['PATH'],
      spendMaxUsdPerRun: 2
    });
    const current = {
      ...prev,
      cliEnvironmentAllowlist: ['PATH', 'LOCAL_ONLY'],
      spendMaxUsdPerRun: 3,
      retryMaxAttempts: 4
    };
    const next = snapshotToDraft({
      ...IDLE_GENERAL_SETTINGS,
      cliEnvironmentAllowlist: ['PATH', 'HOST_ADDED'],
      spendMaxUsdPerRun: null
    });

    const result = rebaseDraft(prev, next, current);
    expect(result.changedKeys).toContain('cliEnvironmentAllowlist');
    expect(result.changedKeys).toContain('spendMaxUsdPerRun');
    expect(result.draft.cliEnvironmentAllowlist).toEqual(['PATH', 'HOST_ADDED']);
    expect(result.draft.spendMaxUsdPerRun).toBeNull();
    expect(result.draft.retryMaxAttempts).toBe(4);
  });
});
