// Feature 033 T012 + Round 10 M045/M046 — Coverage of Windows telemetry parser
// and two-sample CPU % derivation (`parsePowerShellRawSample`, `parsePowerShellOutput`,
// `createWindowsSampleConverter`).
//
// Pure parsers; run unconditionally on every platform.

import { describe, it, expect } from 'vitest';
import {
  computeWindowsCpuPercent,
  createWindowsSampleConverter,
  parsePowerShellOutput,
  parsePowerShellRawSample
} from '../../../src/telemetry/platform/platform-windows';

const PID = 12345;
const NOW = 1_700_000_000_000;
const UPTIME = 30_000;

describe('Feature 033 + Round 10 M045/M046 — Windows PowerShell parser and CPU % converter', () => {
  it('parses a happy row with raw CPU seconds, WorkingSet, and Status=Running', () => {
    const raw = '12.34 43210496 Running\n';
    const rawSample = parsePowerShellRawSample(raw);
    expect(rawSample).toEqual({
      cpuSeconds: 12.34,
      memoryRssBytes: 43_210_496,
      status: 'active'
    });

    // Without a previous sample, cpuPercent is null rather than mislabeling total CPU seconds as % (M045).
    const first = parsePowerShellOutput(raw, NOW, PID, UPTIME);
    expect(first).not.toBeNull();
    expect(first!.pid).toBe(PID);
    expect(first!.cpuPercent).toBeNull();
    expect(first!.memoryRssBytes).toBe(43_210_496);
    expect(first!.status).toBe('active');
    expect(first!.uptimeMs).toBe(UPTIME);
  });

  it('computes real CPU % from two consecutive Windows samples and returns null uptime (M045, M046)', () => {
    const convert = createWindowsSampleConverter();

    // Sample 1: 512.5 cumulative CPU seconds -> baseline recorded, cpuPercent is null, uptimeMs is null
    const s1 = convert('512.5 43210496 Running\n', NOW, PID);
    expect(s1).not.toBeNull();
    expect(s1!.cpuPercent).toBeNull();
    expect(s1!.uptimeMs).toBeNull();
    expect(s1!.memoryRssBytes).toBe(43_210_496);

    // Sample 2 (+2,000 ms wall clock, +1.0 CPU second -> 50% of one core)
    const s2 = convert('513.5 43210496 Running\n', NOW + 2_000, PID);
    expect(s2).not.toBeNull();
    expect(s2!.cpuPercent).toBe(50);
    expect(s2!.uptimeMs).toBeNull();

    // Sample 3 (+2,000 ms wall clock, +0.0 CPU second -> 0%, falls properly when idle)
    const s3 = convert('513.5 43210496 Running\n', NOW + 4_000, PID);
    expect(s3?.cpuPercent).toBe(0);

    // Sample 4 (CPU counter decreased, e.g., PID reuse -> null, never negative)
    const s4 = convert('1.0 10000000 Running\n', NOW + 6_000, PID);
    expect(s4?.cpuPercent).toBeNull();
  });

  it('computeWindowsCpuPercent handles zero/negative elapsed time cleanly', () => {
    expect(computeWindowsCpuPercent({ cpuSeconds: 10, sampledAtMs: NOW }, 11, NOW)).toBeNull();
    expect(computeWindowsCpuPercent({ cpuSeconds: 10, sampledAtMs: NOW }, 11, NOW - 100)).toBeNull();
    expect(computeWindowsCpuPercent({ cpuSeconds: 10, sampledAtMs: NOW }, 10.5, NOW + 2_000)).toBe(25);
  });

  it('maps Status=Running to active; missing status to active (Get-Process only returns live procs)', () => {
    const running = parsePowerShellOutput('12.34 43210496 Running', NOW, PID, UPTIME);
    expect(running?.status).toBe('active');

    const noStatus = parsePowerShellOutput('12.34 43210496', NOW, PID, UPTIME);
    expect(noStatus?.status).toBe('active');
  });

  it('maps non-Running status to sleeping', () => {
    const snap = parsePowerShellOutput('1.0 1000 Stopped', NOW, PID, UPTIME);
    expect(snap?.status).toBe('sleeping');
  });

  it('returns null on empty output', () => {
    expect(parsePowerShellOutput('', NOW, PID, UPTIME)).toBeNull();
  });

  it('returns null on "Cannot find a process" error text', () => {
    const raw = 'Get-Process : Cannot find a process with the process identifier 99999.';
    expect(parsePowerShellOutput(raw, NOW, PID, UPTIME)).toBeNull();
  });

  it('returns null on arbitrary text', () => {
    expect(parsePowerShellOutput('hello world', NOW, PID, UPTIME)).toBeNull();
    expect(parsePowerShellOutput('not a real row', NOW, PID, UPTIME)).toBeNull();
  });

  it('skips dash-separator lines in PowerShell table output', () => {
    const raw = '----        ---------- ------\n12.34 43210496 Running\n';
    const snap = parsePowerShellOutput(raw, NOW, PID, UPTIME, {
      cpuSeconds: 12.0,
      sampledAtMs: NOW - 1_000
    });
    expect(snap).not.toBeNull();
    expect(snap?.cpuPercent).toBe(34);
  });

  it('returns null on negative CPU', () => {
    expect(parsePowerShellOutput('-1.0 43210496 Running', NOW, PID, UPTIME)).toBeNull();
  });

  it('returns null on negative WorkingSet', () => {
    expect(parsePowerShellOutput('12.34 -1 Running', NOW, PID, UPTIME)).toBeNull();
  });

  it('returns null on non-numeric CPU', () => {
    expect(parsePowerShellOutput('abc 43210496 Running', NOW, PID, UPTIME)).toBeNull();
  });

  it('produces a frozen snapshot', () => {
    const snap = parsePowerShellOutput('12.34 43210496 Running', NOW, PID, UPTIME);
    expect(snap).not.toBeNull();
    expect(Object.isFrozen(snap!)).toBe(true);
  });

  it('preserves the uptime passed by caller and passes through null uptime', () => {
    expect(parsePowerShellOutput('12.34 43210496 Running', NOW, PID, 99_999)?.uptimeMs).toBe(99_999);
    expect(parsePowerShellOutput('12.34 43210496 Running', NOW, PID, null)?.uptimeMs).toBeNull();
  });
});
