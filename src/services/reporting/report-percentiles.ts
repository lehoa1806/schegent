/**
 * FR-R6-F11 (FR-008) — duration distributions with nearest-rank percentiles.
 *
 * The p-th percentile of `n` known samples is the `ceil(p * n / 100)`-th smallest. Integer
 * percents keep that rank exact. An unknown sample (null) counts as missing and never enters the
 * percentiles; with no known sample every percentile is `unavailable`.
 *
 * Zero `vscode` imports (host-agnostic service module).
 */
import type { Distribution, PercentileValue } from '../../contracts/reporting/report-rows';

export type DurationBasis = Distribution['basis'];

function nearestRank(sorted: Float64Array, percent: number): PercentileValue {
  if (sorted.length === 0) {
    return 'unavailable';
  }
  const rank = Math.max(1, Math.ceil((percent * sorted.length) / 100));
  return sorted[rank - 1] ?? 'unavailable';
}

/** The distribution of `samples`, where null is a member whose duration is not known. */
export function distributionOf(basis: DurationBasis, samples: readonly (number | null)[]): Distribution {
  let knownCount = 0;
  for (let i = 0; i < samples.length; i += 1) {
    if (samples[i] !== null) knownCount += 1;
  }
  const sorted = new Float64Array(knownCount);
  let writeIdx = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const sample = samples[i];
    if (sample !== null && sample !== undefined) {
      sorted[writeIdx] = sample;
      writeIdx += 1;
    }
  }
  sorted.sort();
  return Object.freeze({
    unit: 'ms',
    basis,
    samples: samples.length,
    known: knownCount,
    missing: samples.length - knownCount,
    p50: nearestRank(sorted, 50),
    p90: nearestRank(sorted, 90),
    p99: nearestRank(sorted, 99),
    method: 'nearest-rank'
  });
}
