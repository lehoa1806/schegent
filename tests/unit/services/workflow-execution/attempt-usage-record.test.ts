import { describe, expect, it } from 'vitest';
import { NO_SPEND_OBSERVED, type RunSpendTotal } from '../../../../src/services/spend-bound';
import { buildAttemptUsageRecord } from '../../../../src/services/workflow-execution/attempt-usage-record';
import { validateUsageRecord } from '../../../../src/services/workflow-execution/control-usage-accounting';

const PRICED_TOTAL: RunSpendTotal = {
  costUsd: 0.05,
  totalTokens: 1200,
  completeness: { kind: 'complete' },
  countedRowIds: new Set(['row-1'])
};

const TOKEN_ONLY_TOTAL: RunSpendTotal = {
  costUsd: undefined,
  totalTokens: 2500,
  completeness: { kind: 'complete' },
  countedRowIds: new Set(['row-2'])
};

describe('buildAttemptUsageRecord (Round 10 M101)', () => {
  it.each([
    {
      label: 'trusted dollars produce verified costMicrousd',
      backend: 'claude' as const,
      observed: PRICED_TOTAL,
      trust: 'enforced' as const,
      expectedQuality: 'verified' as const,
      expectedMicrousd: 50_000
    },
    {
      label: 'untrusted dollars produce unavailable without costMicrousd',
      backend: 'claude' as const,
      observed: PRICED_TOTAL,
      trust: 'not-trustworthy' as const,
      expectedQuality: 'unavailable' as const,
      expectedMicrousd: undefined
    },
    {
      label: 'no observed amount produces unavailable without costMicrousd',
      backend: 'claude' as const,
      observed: NO_SPEND_OBSERVED,
      trust: 'enforced' as const,
      expectedQuality: 'unavailable' as const,
      expectedMicrousd: undefined
    },
    {
      label: 'backend without dollar amounts produces unavailable without costMicrousd',
      backend: 'codex' as const,
      observed: TOKEN_ONLY_TOTAL,
      trust: 'enforced' as const,
      expectedQuality: 'unavailable' as const,
      expectedMicrousd: undefined
    }
  ])('$label', ({ backend, observed, trust, expectedQuality, expectedMicrousd }) => {
    const record = buildAttemptUsageRecord({
      attemptId: 'att-m101',
      backend,
      observed,
      trust
    });
    expect(record.quality).toBe(expectedQuality);
    expect(record.costMicrousd).toBe(expectedMicrousd);
    expect(validateUsageRecord(record).ok).toBe(true);
  });
});
