// Feature 033 — Windows platform adapter for the telemetry sampler.
//
// Shells out to `powershell.exe Get-Process -Id <PID>` with `shell: false`
// and parses the output into a `TelemetrySnapshot`. Pure parsers are exposed
// for unit tests; `windowsShellOut` wraps them with the spawn + timeout logic.
//
// Round 10 M045: computes a real CPU percentage from two consecutive samples
// (`deltaCpuSeconds * 1000 / deltaWallMs * 100`) instead of surfacing cumulative
// processor seconds as `% CPU` (first sample reports `cpuPercent: null`).
// Round 10 M046: returns `uptimeMs: null` so `TelemetrySamplerImpl` fills uptime
// from the process `startedAt` timestamp it tracks rather than extension import time.
// Round 10 O07: parses stdout on child `close` instead of `exit` so buffered stdout
// cannot truncate.
//
// This module has NO `vscode` import.

import type { TelemetrySnapshot } from '../telemetry-snapshot';
import type { ShellOutFn } from './platform-ps';
import { spawnCommandFor } from '../../lib/spawn-command';

const SPAWN_TIMEOUT_MS = 1000;
const MAX_TRACKED_CPU_BASELINES = 64;
const MAX_POWERSHELL_STDOUT_BYTES = 64 * 1024;

export interface WindowsRawProcessSample {
  readonly cpuSeconds: number;
  readonly memoryRssBytes: number;
  readonly status: TelemetrySnapshot['status'];
}

export interface WindowsCpuBaseline {
  readonly cpuSeconds: number;
  readonly sampledAtMs: number;
}

/**
 * Pure parser for `powershell.exe Get-Process -Id <PID> | Select-Object
 * CPU,WorkingSet,Status | Format-Table -HideTableHeaders` output.
 *
 * Returns `{ cpuSeconds, memoryRssBytes, status }` or `null` on malformed/empty output.
 */
export function parsePowerShellRawSample(rawText: string): WindowsRawProcessSample | null {
  if (typeof rawText !== 'string') return null;
  const trimmed = rawText.trim();
  if (!trimmed) return null;
  if (/Cannot find a process/i.test(trimmed)) return null;
  const lines = trimmed
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  for (const line of lines) {
    if (/^-+/.test(line)) continue;
    const parts = line.split(/\s+/);
    if (parts.length < 2) continue;
    const cpuPart = parts[0];
    const workingSetPart = parts[1];
    if (cpuPart === undefined || workingSetPart === undefined) continue;
    const cpuSeconds = Number.parseFloat(cpuPart);
    const workingSet = Number.parseInt(workingSetPart, 10);
    if (!Number.isFinite(cpuSeconds) || !Number.isFinite(workingSet)) continue;
    if (cpuSeconds < 0 || workingSet < 0) continue;
    const statusRaw = parts[2] ?? 'Running';
    const status: TelemetrySnapshot['status'] =
      statusRaw.toLowerCase() === 'running' ? 'active' : 'sleeping';
    return Object.freeze({ cpuSeconds, memoryRssBytes: workingSet, status });
  }
  return null;
}

/**
 * Compute instantaneous CPU percentage (0–100 per core, matching POSIX `ps %cpu`)
 * between two Windows `Get-Process` CPU-second readings. Returns `null` when no
 * prior baseline exists, wall time did not advance, or CPU counter reset (PID reuse).
 */
export function computeWindowsCpuPercent(
  previous: WindowsCpuBaseline | undefined,
  currentCpuSeconds: number,
  nowMs: number
): number | null {
  if (previous === undefined) return null;
  const elapsedMs = nowMs - previous.sampledAtMs;
  const deltaCpuSeconds = currentCpuSeconds - previous.cpuSeconds;
  if (elapsedMs <= 0 || deltaCpuSeconds < 0) return null;
  const percent = ((deltaCpuSeconds * 1000) / elapsedMs) * 100;
  return Number.isFinite(percent) ? Math.round(percent * 10) / 10 : null;
}

/**
 * Pure parser returning a frozen `TelemetrySnapshot`. When `previous` is provided,
 * derives real CPU % from the delta (`M045`); when omitted, `cpuPercent` is `null`
 * so cumulative processor seconds are never mislabeled as a percentage.
 */
export function parsePowerShellOutput(
  rawText: string,
  now: number,
  pid: number,
  uptimeMs: number | null,
  previous?: WindowsCpuBaseline
): TelemetrySnapshot | null {
  const sample = parsePowerShellRawSample(rawText);
  if (sample === null) return null;
  return Object.freeze({
    pid,
    status: sample.status,
    cpuPercent: computeWindowsCpuPercent(previous, sample.cpuSeconds, now),
    memoryRssBytes: sample.memoryRssBytes,
    uptimeMs,
    sampledAt: new Date(now).toISOString()
  });
}

/**
 * Stateful converter tracking the previous `(cpuSeconds, sampledAtMs)` per PID
 * (FIFO-bounded at `MAX_TRACKED_CPU_BASELINES`) to compute real CPU % across
 * consecutive Windows samples while returning `uptimeMs: null` (`M045`, `M046`).
 */
export function createWindowsSampleConverter(): (
  rawText: string,
  now: number,
  pid: number
) => TelemetrySnapshot | null {
  const baselines = new Map<number, WindowsCpuBaseline>();
  return (rawText: string, now: number, pid: number): TelemetrySnapshot | null => {
    const sample = parsePowerShellRawSample(rawText);
    if (sample === null) return null;
    const prev = baselines.get(pid);
    const cpuPercent = computeWindowsCpuPercent(prev, sample.cpuSeconds, now);
    if (!baselines.has(pid) && baselines.size >= MAX_TRACKED_CPU_BASELINES) {
      const oldest = baselines.keys().next().value;
      if (oldest !== undefined) baselines.delete(oldest);
    }
    baselines.set(pid, { cpuSeconds: sample.cpuSeconds, sampledAtMs: now });
    return Object.freeze({
      pid,
      status: sample.status,
      cpuPercent,
      memoryRssBytes: sample.memoryRssBytes,
      uptimeMs: null,
      sampledAt: new Date(now).toISOString()
    });
  };
}

/**
 * Spawn `powershell.exe` and return the parsed `TelemetrySnapshot`, or null on
 * any non-success path. Never throws.
 *
 * Returns `uptimeMs: null` so `TelemetrySamplerImpl` fills uptime from each
 * process's recorded `startedAt` (`M046`), computes real CPU % across samples
 * (`M045`), and parses stdout on `close` so buffered output is complete (`O07`).
 */
export function createWindowsShellOut(_startedAt?: number): ShellOutFn {
  const convert = createWindowsSampleConverter();
  return async (pid: number): Promise<TelemetrySnapshot | null> => {
    if (!Number.isSafeInteger(pid) || pid <= 0) return null;
    const { spawn } = await import('child_process');
    return new Promise<TelemetrySnapshot | null>((resolve) => {
      let child;
      let settled = false;
      let stdout = '';
      let stdoutBytes = 0;
      const finalize = (value: TelemetrySnapshot | null): void => {
        if (settled) return;
        settled = true;
        resolve(value);
      };
      try {
        // Review gap GC-24 & FR-R7-18 (N10): resolve `powershell.exe` along strictly absolute
        // PATH entries only so libuv/CreateProcessW never searches cwd on Windows.
        const command = spawnCommandFor('powershell.exe', process.env, 'win32');
        child = spawn(
          command,
          [
            '-NoProfile',
            '-Command',
            `Get-Process -Id ${pid} | Select-Object CPU,WorkingSet,Status | Format-Table -HideTableHeaders`
          ],
          { shell: false, stdio: ['ignore', 'pipe', 'ignore'] }
        );
      } catch {
        finalize(null);
        return;
      }
      const timer = setTimeout(() => {
        try {
          child.stdout.destroy();
          child.kill('SIGTERM');
        } catch {
          // ignore
        }
        finalize(null);
      }, SPAWN_TIMEOUT_MS);
      timer.unref();
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        stdoutBytes += Buffer.byteLength(chunk, 'utf8');
        if (stdoutBytes > MAX_POWERSHELL_STDOUT_BYTES) {
          clearTimeout(timer);
          try {
            child.stdout.destroy();
            child.kill('SIGTERM');
          } catch {
            // ignore
          }
          finalize(null);
          return;
        }
        stdout += chunk;
      });
      child.on('error', () => {
        clearTimeout(timer);
        finalize(null);
      });
      child.on('close', (code: number | null) => {
        clearTimeout(timer);
        if (code !== 0) {
          finalize(null);
          return;
        }
        finalize(convert(stdout, Date.now(), pid));
      });
    });
  };
}

/**
 * Default Windows adapter — returns `uptimeMs: null` (filled by `TelemetrySamplerImpl`
 * from each tracked process's `startedAt`) and computes CPU % from consecutive samples.
 */
export const windowsShellOut: ShellOutFn = createWindowsShellOut();
