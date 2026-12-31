import { describe, it, expect, beforeEach, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { MetricsRollupWriter } from '../../../src/metrics/metrics-rollup-writer';
import { readMetricsRollup, metricsRollupPath } from '../../../src/metrics/metrics-rollup-reader';
import {
  composeCumulativeTotals,
  EMPTY_CUMULATIVE_TOTALS,
  serializeCarryForward
} from '../../../src/metrics/metrics-rollup';
import { streamRollup } from '../../../src/metrics/metrics-rollup-stream';
import { SanitizedLogger } from '../../../src/lib/logger';

/**
 * FR-R3-082 (T1090, T1092) — the metrics rollup's two durability properties.
 *
 * `REL-06`, in the writer's own words: "The file is never rewritten, never
 * trimmed." That was candour, and it was also the finding. The second half was
 * the per-append timeout: a `Promise.race` against the write, which bounds the
 * WAIT and not the WRITE — the timer fires, the chain advances, and the I/O is
 * still outstanding, free to land after the next append. `M-02`'s shape, fixed
 * for `AuditLogWriter` under FR-R3-050 and not here.
 *
 * NON-VACUITY, measured: restoring `Promise.race([appendFile, setTimeout])` in
 * `write()` lets the wedged append below be overtaken by the next one — the
 * reorder, reproduced, with the second record landing in the file before the
 * first. Reverted, and the file re-run green.
 */
let workspaceRoot: string;
let logger: SanitizedLogger;

/**
 * A writer whose FIRST append stalls until released.
 *
 * A subclass rather than an injected port or a module mock. The module
 * namespace is not spyable under ESM, and an injected write port is what this
 * round has spent several items establishing the cost of — it has to be
 * defaulted, and a default is off in production the moment someone forgets. A
 * subclass has no production surface: nothing constructs one but this file.
 */
function wedgedWriter(delayMs?: number): { writer: MetricsRollupWriter; releaseWedge: () => void } {
  let release: () => void = () => undefined;
  const wedged = new Promise<void>((resolve) => {
    release = resolve;
  });
  let call = 0;
  class WedgedWriter extends MetricsRollupWriter {
    protected override async appendBytes(line: string): Promise<void> {
      call += 1;
      if (call === 1) {
        if (delayMs === undefined) await wedged;
        else await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
      await super.appendBytes(line);
    }
  }
  return { writer: new WedgedWriter({ workspaceRoot, logger }), releaseWedge: () => release() };
}

const record = (runId: string, costUsd?: number) => ({
  runId,
  terminalStatus: 'completed' as const,
  startedAt: '2026-08-25T00:00:00.000Z',
  endedAt: '2026-08-25T00:01:00.000Z',
  durationMs: 60_000,
  phasesTotal: 3,
  phasesCompleted: 3,
  phasesSkipped: 0,
  backendInvocations: 2,
  ...(costUsd === undefined ? {} : { costUsd })
});

beforeEach(async () => {
  workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'metrics-durability-'));
  await fs.mkdir(path.join(workspaceRoot, '.schegent'), { recursive: true });
  logger = new SanitizedLogger();
});

describe('FR-R3-082 — the append chain waits for the write (T1089, T1090)', () => {
  it('does not advance past an outstanding write when the caller times out', async () => {
    const { writer, releaseWedge } = wedgedWriter();

    // Wedge the filesystem for the FIRST append only. The second is free to
    // proceed the instant the chain lets it — and the chain must not.
    const first = writer.append(record('run-wedged'));
    const second = writer.append(record('run-after'));

    // The caller of the wedged append is answered — a wedged disk must not stall
    // the phase waiting on it.
    await expect(first).resolves.toBeTruthy();

    // ...and the second append has NOT landed, because the chain is still
    // holding on the first write. This is the assertion the old shape failed.
    //
    // The settle is load-bearing: without it this reads the file in the same
    // tick the caller was answered, and a released chain would not have written
    // yet either — the assertion would pass for both shapes and prove nothing.
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect((await streamRollup(workspaceRoot, metricsRollupPath(workspaceRoot))).records).toEqual([]);

    releaseWedge();
    await second;

    // Order preserved: the wedged write landed first, as the chain promised.
    const streamed = await streamRollup(workspaceRoot, metricsRollupPath(workspaceRoot));
    expect(streamed.records.map((entry) => entry.runId)).toEqual(['run-wedged', 'run-after']);
  }, 20_000);

  it('answers a slow-but-bounded append as appended, not as a failure', async () => {
    const { writer, releaseWedge } = wedgedWriter(50);
    const outcome = await writer.append(record('run-slow'));
    expect(outcome.outcome).toBe('appended');
    releaseWedge();
  });
});

describe('FR-R3-082 — a trim loses history, never totals (T1091, T1092)', () => {
  /**
   * A writer that keeps only three records, so a discard is observable without
   * writing five thousand of them. The arithmetic under test is what happens to
   * the discarded records' totals; the size of the window is not what makes it
   * true.
   */
  class SmallWindowWriter extends MetricsRollupWriter {
    protected override retainedRecordsAfterTrim(): number {
      return 3;
    }
  }

  async function seed(count: number, costEach: number): Promise<void> {
    const writer = new MetricsRollupWriter({ workspaceRoot, logger });
    for (let i = 0; i < count; i += 1) {
      await writer.append(record(`run-${i}`, costEach));
    }
  }

  it('keeps every cumulative total non-decreasing across a trim', async () => {
    await seed(40, 0.25);
    const before = await readMetricsRollup(workspaceRoot, logger);
    const totalsBefore = composeCumulativeTotals(before.records, [], before.carryForward).totals;

    // Force the trim by writing a header-and-records file over the threshold,
    // rather than by appending 8 MiB of real records: the property under test is
    // the arithmetic across a trim, and the threshold is not what makes it true.
    // The padding goes FIRST, ahead of the records. The reader is bounded and
    // keeps the tail (newest last in an append-only file), so padding appended
    // after the records would push the records themselves outside the bound and
    // the fixture would be measuring the read bound rather than the trim.
    const padded =
      `${' '.repeat(9 * 1024 * 1024)}\n` +
      (await fs.readFile(metricsRollupPath(workspaceRoot), 'utf8'));
    await fs.writeFile(metricsRollupPath(workspaceRoot), padded);

    await new SmallWindowWriter({ workspaceRoot, logger }).append(record('run-trigger', 0.25));

    const after = await readMetricsRollup(workspaceRoot, logger);
    const totalsAfter = composeCumulativeTotals(after.records, [], after.carryForward).totals;

    // Every field, not just cost: a trim that preserved the money and lost the
    // phase counts would still be a trim that lost totals.
    for (const key of Object.keys(totalsBefore) as Array<keyof typeof totalsBefore>) {
      if (typeof totalsBefore[key] !== 'number') continue;
      expect({ key, value: totalsAfter[key] as number }).toEqual({
        key,
        value: expect.any(Number)
      });
      expect(totalsAfter[key] as number).toBeGreaterThanOrEqual(totalsBefore[key] as number);
    }
    // And the new run is counted on top, not instead.
    expect(totalsAfter.runs).toBe(totalsBefore.runs + 1);
    // The trim really bit: the file holds fewer records than runs, which is the
    // arrangement the header exists to make readable.
    expect(after.records.length).toBeLessThan(totalsAfter.runs);
    expect(after.carryForward).toBeDefined();
  }, 30_000);

  it('reads a header-less rollup exactly as before', async () => {
    // Every rollup written before this feature has no header, and no schema
    // version moved for it.
    await seed(3, 1);
    const read = await readMetricsRollup(workspaceRoot, logger);
    expect(read.carryForward).toBeUndefined();
    expect(read.records).toHaveLength(3);
    expect(composeCumulativeTotals(read.records, []).totals.runs).toBe(3);
  });

  it('carries the run count forward, so a trimmed rollup does not read as lost history', async () => {
    await seed(5, 2);
    const before = await readMetricsRollup(workspaceRoot, logger);
    const runsBefore = composeCumulativeTotals(before.records, [], before.carryForward).rollupRuns;

    // The padding goes FIRST, ahead of the records. The reader is bounded and
    // keeps the tail (newest last in an append-only file), so padding appended
    // after the records would push the records themselves outside the bound and
    // the fixture would be measuring the read bound rather than the trim.
    const padded =
      `${' '.repeat(9 * 1024 * 1024)}\n` +
      (await fs.readFile(metricsRollupPath(workspaceRoot), 'utf8'));
    await fs.writeFile(metricsRollupPath(workspaceRoot), padded);
    await new SmallWindowWriter({ workspaceRoot, logger }).append(record('run-trigger', 2));

    const after = await readMetricsRollup(workspaceRoot, logger);
    const composed = composeCumulativeTotals(after.records, [], after.carryForward);
    expect(composed.rollupRuns).toBe(runsBefore + 1);
  }, 30_000);

  /** POSIX-only: `mode` is not an enforceable concept on Windows. */
  const posixOnly = process.platform === 'win32' ? it.skip : it;
  /** What umask 022 leaves a file at. */
  const WIDENED_FILE = 0o644;

  posixOnly('says what the trim narrowed when a crashed trim left a widened temp (feature 217, FR-003)', async () => {
    // The temp is opened `w` and published by rename, so the mode it is narrowed
    // to is the mode the rollup is left at, and the narrowing is the trim's to
    // report.
    await seed(5, 1);
    const padded =
      `${' '.repeat(9 * 1024 * 1024)}\n` +
      (await fs.readFile(metricsRollupPath(workspaceRoot), 'utf8'));
    await fs.writeFile(metricsRollupPath(workspaceRoot), padded);
    const leftover = `${metricsRollupPath(workspaceRoot)}.trim`;
    await fs.writeFile(leftover, 'partial');
    await fs.chmod(leftover, WIDENED_FILE);
    const trimLogger = new SanitizedLogger();
    const warn = vi.spyOn(trimLogger, 'warn');

    await new SmallWindowWriter({ workspaceRoot, logger: trimLogger }).append(record('run-trigger', 1));

    expect((await fs.stat(metricsRollupPath(workspaceRoot))).mode & 0o777).toBe(0o600);
    expect(
      warn.mock.calls.map(([message]) => String(message)).filter((message) => message.startsWith('metrics rollup:'))
    ).toEqual(['metrics rollup: an evidence file granted access beyond its owner (mode 644); narrowed to owner-only']);
  }, 30_000);
});

describe('FR-R3-082 — neither side materializes the whole file (T1093, T1094)', () => {
  it('reads a rollup split across many chunks without losing a straddling line', async () => {
    // A chunk boundary lands mid-record roughly always. A reader that dropped
    // the straddling line would lose one run per chunk, silently.
    const writer = new MetricsRollupWriter({ workspaceRoot, logger });
    for (let i = 0; i < 500; i += 1) await writer.append(record(`run-${i}`, 0.01));

    const streamed = await streamRollup(workspaceRoot, metricsRollupPath(workspaceRoot));
    expect(streamed.records).toHaveLength(500);
    expect(streamed.unreadableRecords).toBe(0);
    expect(streamed.records[0]?.runId).toBe('run-0');
    expect(streamed.records[499]?.runId).toBe('run-499');
  }, 30_000);

  it('counts an unusable line rather than dropping it silently', async () => {
    const writer = new MetricsRollupWriter({ workspaceRoot, logger });
    await writer.append(record('run-good'));
    await fs.appendFile(metricsRollupPath(workspaceRoot), 'not json at all\n');

    const streamed = await streamRollup(workspaceRoot, metricsRollupPath(workspaceRoot));
    expect(streamed.records).toHaveLength(1);
    expect(streamed.unreadableRecords).toBe(1);
  });
});

describe('FR-R3-082 — the rollup path is walked, not composed (T1098)', () => {
  it('refuses an append when `.schegent` becomes a link out of the workspace', async () => {
    // `.schegent/` is a directory a cloned workspace controls. The verdict this
    // replaced refused a link planted AT the rollup and could say nothing about
    // a link at a component above it.
    const outside = path.join(path.dirname(workspaceRoot), 'outside-rollup');
    await fs.mkdir(outside, { recursive: true });
    await fs.rm(path.join(workspaceRoot, '.schegent'), { recursive: true, force: true });
    await fs.symlink(outside, path.join(workspaceRoot, '.schegent'), 'dir');

    const outcome = await new MetricsRollupWriter({ workspaceRoot, logger }).append(
      record('run-swapped', 1)
    );
    expect(outcome.outcome).toBe('failed');
    // Nothing was written through the link.
    expect(await fs.readdir(outside)).toEqual([]);
  });

  it('refuses a READ through a swapped component rather than reporting zero history', async () => {
    // An empty rollup means "zero runs", which is a claim about the workspace.
    // A rollup that cannot be proven is not a claim about anything.
    await new MetricsRollupWriter({ workspaceRoot, logger }).append(record('run-1', 1));
    const outside = path.join(path.dirname(workspaceRoot), 'outside-read');
    await fs.mkdir(outside, { recursive: true });
    await fs.rm(path.join(workspaceRoot, '.schegent'), { recursive: true, force: true });
    await fs.symlink(outside, path.join(workspaceRoot, '.schegent'), 'dir');

    const read = await readMetricsRollup(workspaceRoot, logger);
    // Reported as unavailable, which the projection already distinguishes from
    // an empty rollup.
    expect(read.available).toBe(false);
  });
});

describe('FR-R3-082 — the streaming read is bounded (T1093)', () => {
  it('keeps the newest records and REPORTS what the bound skipped', async () => {
    // A rollup this large means the trim never ran — a workspace whose
    // `.schegent` refuses every trim, or a file written before trimming existed.
    // The chunked read bounds the buffer and not the output, so without a bound
    // on the records themselves this is the same unbounded residency the
    // whole-file read had, with extra steps: previously a >2 GiB file threw
    // `ERR_FS_FILE_TOO_LARGE` and was caught; an unbounded record array just
    // exhausts the heap instead.
    const logPath = metricsRollupPath(workspaceRoot);
    await new MetricsRollupWriter({ workspaceRoot, logger }).append(record('run-oldest', 1));
    const older = await fs.readFile(logPath, 'utf8');
    await fs.writeFile(logPath, older + ' '.repeat(9 * 1024 * 1024) + '\n');
    await fs.appendFile(logPath, '');
    const writer = new MetricsRollupWriter({ workspaceRoot, logger });
    // Bypass the trim so the oversized file survives the read under test.
    await fs.appendFile(
      logPath,
      JSON.stringify({
        v: 1,
        runId: 'run-newest',
        terminalStatus: 'completed',
        startedAt: '2026-08-25T00:00:00.000Z',
        endedAt: '2026-08-25T00:01:00.000Z',
        durationMs: 60_000,
        phasesTotal: 1,
        phasesCompleted: 1,
        phasesSkipped: 0,
        backendInvocations: 1
      }) + '\n'
    );
    expect(writer).toBeDefined();

    const streamed = await streamRollup(workspaceRoot, logPath);
    // The newest record survived the bound; the oldest, behind 9 MiB of filler,
    // did not — and the skip is reported rather than presented as history that
    // was never there.
    expect(streamed.records.map((entry) => entry.runId)).toContain('run-newest');
    expect(streamed.skippedBytes).toBeGreaterThan(0);
  }, 30_000);

  it('reports nothing skipped for an ordinary rollup', async () => {
    await new MetricsRollupWriter({ workspaceRoot, logger }).append(record('run-1', 1));
    const streamed = await streamRollup(workspaceRoot, metricsRollupPath(workspaceRoot));
    expect(streamed.skippedBytes).toBe(0);
    expect(streamed.records).toHaveLength(1);
  });
});

describe('Round 10 L051 & L162 — trim read bound, double-trim durability, and short-write protection', () => {
  class TinyWindowWriter extends MetricsRollupWriter {
    protected override retainedRecordsAfterTrim(): number {
      return 3;
    }
  }

  it('preserves carry-forward totals across two consecutive trims past 8 MiB (L162)', async () => {
    const writer = new TinyWindowWriter({ workspaceRoot, logger });
    const rollupFile = metricsRollupPath(workspaceRoot);
    await fs.mkdir(path.dirname(rollupFile), { recursive: true });

    // Seed a rollup starting with a carry-forward header ($100 / 50 runs) + 5 live records + >8 MiB padding
    // so trim #1 must read from byte 0 (preserving the $100 header, not dropping it at the 8 MiB tail bound).
    const header = serializeCarryForward({
      trimmedThrough: '2026-08-01T00:00:00.000Z',
      runs: 50,
      totals: {
        ...EMPTY_CUMULATIVE_TOTALS,
        runs: 50,
        completedRuns: 50,
        durationMs: 50_000,
        phasesTotal: 50,
        phasesCompleted: 50,
        backendInvocations: 50,
        costUsd: 100
      }
    });
    const liveLines = Array.from({ length: 5 }, (_, i) =>
      JSON.stringify({
        v: 1,
        runId: `run-first-${i}`,
        terminalStatus: 'completed',
        startedAt: '2026-08-25T00:00:00.000Z',
        endedAt: `2026-08-25T00:01:0${i}.000Z`,
        durationMs: 1_000,
        phasesTotal: 1,
        phasesCompleted: 1,
        phasesSkipped: 0,
        backendInvocations: 1,
        costUsd: 2
      })
    ).join('\n');
    const padTo9MiB = `${' '.repeat(9 * 1024 * 1024)}\n`;
    await fs.writeFile(rollupFile, `${header}${liveLines}\n${padTo9MiB}`);

    // Trim #1: header ($100, 50 runs) + 5 live ($10, 5 runs) + trigger1 ($3, 1 run) = $113 / 56 runs
    await writer.append(record('run-trim-1', 3));
    const afterTrim1 = await readMetricsRollup(workspaceRoot, logger);
    const composed1 = composeCumulativeTotals(afterTrim1.records, [], afterTrim1.carryForward);
    expect(composed1.rollupRuns).toBe(56);
    expect(composed1.totals.costUsd).toBeCloseTo(113, 6);

    // Push past 8 MiB AGAIN with padding AFTER the new carry-forward header, then trigger Trim #2
    const afterTrim1Bytes = await fs.readFile(rollupFile, 'utf8');
    await fs.writeFile(rollupFile, `${afterTrim1Bytes}${padTo9MiB}`);
    await writer.append(record('run-trim-2', 4));

    const afterTrim2 = await readMetricsRollup(workspaceRoot, logger);
    const composed2 = composeCumulativeTotals(afterTrim2.records, [], afterTrim2.carryForward);
    expect(composed2.rollupRuns).toBe(57);
    expect(composed2.totals.costUsd).toBeCloseTo(117, 6);
  }, 30_000);

  it('leaves a rollup above the 16 MiB trim read bound untrimmed and warns once (L162)', async () => {
    const warnLogger = new SanitizedLogger();
    const warnSpy = vi.spyOn(warnLogger, 'warn');
    const writer = new TinyWindowWriter({ workspaceRoot, logger: warnLogger });
    const rollupFile = metricsRollupPath(workspaceRoot);
    await fs.mkdir(path.dirname(rollupFile), { recursive: true });

    const header = serializeCarryForward({
      trimmedThrough: '2026-08-01T00:00:00.000Z',
      runs: 10,
      totals: {
        ...EMPTY_CUMULATIVE_TOTALS,
        runs: 10,
        completedRuns: 10,
        durationMs: 10_000,
        phasesTotal: 10,
        phasesCompleted: 10,
        backendInvocations: 10,
        costUsd: 25
      }
    });
    const padOver16MiB = Buffer.alloc(16 * 1024 * 1024 + 4096, 0x20);
    await fs.writeFile(rollupFile, Buffer.concat([Buffer.from(header, 'utf8'), padOver16MiB, Buffer.from('\n')]));
    const sizeBefore = (await fs.stat(rollupFile)).size;

    await writer.append(record('run-over-16m-1', 1));
    await writer.append(record('run-over-16m-2', 1));

    // Original leading bytes were NOT rewritten/truncated away
    expect((await fs.stat(rollupFile)).size).toBeGreaterThan(sizeBefore);
    const oversizedWarnings = warnSpy.mock.calls.filter(([msg]) =>
      String(msg).includes('exceeds the trim read bound')
    );
    expect(oversizedWarnings).toHaveLength(1);
  }, 30_000);

  it('leaves the original rollup intact when the trim temp write stalls short (L051)', async () => {
    const writer = new TinyWindowWriter({ workspaceRoot, logger });
    const rollupFile = metricsRollupPath(workspaceRoot);
    await fs.mkdir(path.dirname(rollupFile), { recursive: true });
    // Seed 4 records (> retained window of 3) so the trim writes a carry-forward header
    const seededRecords = Array.from({ length: 4 }, (_, i) =>
      JSON.stringify({
        v: 1,
        runId: `run-orig-${i}`,
        terminalStatus: 'completed',
        startedAt: '2026-08-25T00:00:00.000Z',
        endedAt: `2026-08-25T00:01:0${i}.000Z`,
        durationMs: 1_000,
        phasesTotal: 1,
        phasesCompleted: 1,
        phasesSkipped: 0,
        backendInvocations: 1,
        costUsd: 5
      })
    ).join('\n');
    const seeded = `${' '.repeat(9 * 1024 * 1024)}\n${seededRecords}\n`;
    await fs.writeFile(rollupFile, seeded);

    // Intercept FileHandle.prototype.write when the trim temp writes the carry-forward header
    const probeHandle = await fs.open(rollupFile, 'r');
    const fileHandleProto = Object.getPrototypeOf(probeHandle) as {
      write: (...args: unknown[]) => Promise<{ bytesWritten: number; buffer: unknown }>;
    };
    await probeHandle.close();

    const origWrite = fileHandleProto.write;
    let trimWrites = 0;
    const writeSpy = vi.spyOn(fileHandleProto, 'write').mockImplementation(function (
      this: unknown,
      buf: unknown,
      offset?: unknown,
      length?: unknown,
      position?: unknown
    ) {
      if (Buffer.isBuffer(buf) && buf.toString('utf8').includes('"kind":"carry-forward"')) {
        trimWrites += 1;
        if (trimWrites === 1) {
          return origWrite.call(this, buf, offset ?? 0, Math.min(Number(length ?? buf.length), 32));
        }
        return Promise.resolve({ bytesWritten: 0, buffer: buf });
      }
      return origWrite.call(this, buf, offset, length, position);
    });

    try {
      await writer.append(record('run-short-trim', 2));
      expect(trimWrites).toBeGreaterThanOrEqual(2);
      // Trim failed, so original seeded file + appended run-short-trim remain intact (no carry-forward cut file)
      const content = await fs.readFile(rollupFile, 'utf8');
      expect(content).toContain('run-orig-0');
      expect(content).toContain('run-short-trim');
      expect(content).not.toContain('carry-forward');
    } finally {
      writeSpy.mockRestore();
    }
  }, 30_000);

  it('decodes multi-byte UTF-8 characters split across the 64 KiB chunk boundary without U+FFFD corruption (R-13)', async () => {
    const rollupFile = metricsRollupPath(workspaceRoot);
    const targetRunId = 'run-utf8-😀-boundary';
    const targetLine = `${JSON.stringify({
      v: 1,
      runId: targetRunId,
      terminalStatus: 'completed',
      startedAt: '2026-08-25T00:00:00.000Z',
      endedAt: '2026-08-25T00:01:00.000Z',
      durationMs: 1_000,
      phasesTotal: 1,
      phasesCompleted: 1,
      phasesSkipped: 0,
      backendInvocations: 1,
      costUsd: 1
    })}\n`;
    const prefixBeforeEmojiBytes = Buffer.byteLength(targetLine.slice(0, targetLine.indexOf('😀')), 'utf8');
    // Pad the preceding line so the 4-byte UTF-8 emoji straddles the 65,536-byte chunk boundary (2 bytes before, 2 bytes after).
    const padLength = 65_536 - prefixBeforeEmojiBytes - 2 - 1;
    const content = `${' '.repeat(padLength)}\n${targetLine}`;
    await fs.writeFile(rollupFile, content, 'utf8');

    const streamed = await streamRollup(workspaceRoot, rollupFile);
    expect(streamed.unreadableRecords).toBe(0);
    expect(streamed.records.map((entry) => entry.runId)).toEqual([targetRunId]);
  });
});
