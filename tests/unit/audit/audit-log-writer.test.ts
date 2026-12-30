import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import { AuditLogWriter } from '../../../src/audit/audit-log-writer';
import { verifyAuditChainAt } from '../../../src/audit/audit-chain';
import { SanitizedLogger } from '../../../src/lib/logger';
import { writeAllToHandle } from '../../../src/lib/write-all';

let tmpRoot: string;

beforeEach(async () => {
  tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'schegent-audit-'));
});

afterEach(async () => {
  vi.useRealTimers();
  await fs.rm(tmpRoot, { recursive: true, force: true });
});

describe('AuditLogWriter.append', () => {
  it('writes JSONL entries to .schegent/audit.log', async () => {
    const writer = new AuditLogWriter({ workspaceRoot: tmpRoot }, new SanitizedLogger());
    const entry = await writer.append({
      runId: 'run-1',
      phase: 'speckit-specify',
      iteration: 1,
      eventType: 'phase-end',
      payload: { ok: true },
      outcome: 'success'
    });
    expect(entry.id).toBeTruthy();
    expect(entry.timestamp).toBeTruthy();

    const contents = await fs.readFile(path.join(tmpRoot, '.schegent', 'audit.log'), 'utf8');
    expect(contents.trim().split('\n')).toHaveLength(1);
    const parsed = JSON.parse(contents.trim());
    expect(parsed.runId).toBe('run-1');
  });

  it('creates a local .schegent/.gitignore without overwriting existing operator content', async () => {
    const writer = new AuditLogWriter({ workspaceRoot: tmpRoot }, new SanitizedLogger());
    await writer.append({
      runId: 'run-1',
      phase: 'speckit-specify',
      iteration: 1,
      eventType: 'phase-end',
      payload: { ok: true },
      outcome: 'success'
    });
    const ignorePath = path.join(tmpRoot, '.schegent', '.gitignore');
    const first = await fs.readFile(ignorePath, 'utf8');
    expect(first).toContain('*');

    await fs.writeFile(ignorePath, 'operator-managed\n', 'utf8');
    await writer.append({
      runId: 'run-2',
      phase: 'speckit-specify',
      iteration: 1,
      eventType: 'phase-end',
      payload: { ok: true },
      outcome: 'success'
    });

    await expect(fs.readFile(ignorePath, 'utf8')).resolves.toBe('operator-managed\n');
  });

  it('appends multiple entries in order', async () => {
    const writer = new AuditLogWriter({ workspaceRoot: tmpRoot }, new SanitizedLogger());
    await writer.append({
      runId: 'r', phase: 'speckit-specify', iteration: 1, eventType: 'phase-start', payload: {}, outcome: 'info'
    });
    await writer.append({
      runId: 'r', phase: 'speckit-specify', iteration: 1, eventType: 'phase-end', payload: {}, outcome: 'success'
    });

    const lines = (await fs.readFile(path.join(tmpRoot, '.schegent', 'audit.log'), 'utf8')).trim().split('\n');
    expect(lines).toHaveLength(2);
    const a = JSON.parse(lines[0]);
    const b = JSON.parse(lines[1]);
    expect(a.eventType).toBe('phase-start');
    expect(b.eventType).toBe('phase-end');
  });

  it('rotates when size threshold exceeded', async () => {
    const writer = new AuditLogWriter(
      { workspaceRoot: tmpRoot, rotationSizeBytes: 100 },
      new SanitizedLogger()
    );
    await writer.append({
      runId: 'r', phase: 'speckit-specify', iteration: 1, eventType: 'phase-end', payload: { padding: 'x'.repeat(150) }, outcome: 'success'
    });
    await writer.append({
      runId: 'r', phase: 'speckit-specify', iteration: 2, eventType: 'phase-end', payload: { padding: 'y'.repeat(50) }, outcome: 'success'
    });

    const dirEntries = await fs.readdir(path.join(tmpRoot, '.schegent'));
    const archives = dirEntries.filter((n) => n.startsWith('audit.log.'));
    expect(archives.length).toBeGreaterThanOrEqual(1);
  });

  it('never overwrites archives during repeated same-second rotations', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-08-01T12:34:56.789Z'));
    const writer = new AuditLogWriter(
      {
        workspaceRoot: tmpRoot,
        rotationSizeBytes: 1,
        retentionMaxArchives: 100
      },
      new SanitizedLogger()
    );
    const entryCount = 40;
    for (let iteration = 0; iteration < entryCount; iteration += 1) {
      await writer.append({
        runId: 'burst-rotation',
        phase: 'speckit-implement',
        iteration,
        eventType: 'phase-end',
        payload: { iteration },
        outcome: 'success'
      });
    }

    const auditDir = path.join(tmpRoot, '.schegent');
    const files = (await fs.readdir(auditDir)).filter((name) =>
      name === 'audit.log' || name.startsWith('audit.log.')
    );
    const entries = (
      await Promise.all(files.map((name) => fs.readFile(path.join(auditDir, name), 'utf8')))
    )
      .flatMap((contents) => contents.trim().split('\n').filter(Boolean))
      .map((line) => JSON.parse(line) as { iteration: number });

    expect(entries).toHaveLength(entryCount);
    expect(entries.map((entry) => entry.iteration).sort((a, b) => a - b)).toEqual(
      Array.from({ length: entryCount }, (_, index) => index)
    );
    expect(new Set(files).size).toBe(files.length);
  });

  it('projects command-bearing cli payloads to metadata before writing', async () => {
    const writer = new AuditLogWriter({ workspaceRoot: tmpRoot }, new SanitizedLogger());
    await writer.append({
      runId: 'r',
      phase: 'speckit-specify',
      iteration: 1,
      eventType: 'cli-invocation',
      payload: { args: 'Bearer abcdefghijklmnopqrst' },
      outcome: 'info'
    });
    const contents = await fs.readFile(path.join(tmpRoot, '.schegent', 'audit.log'), 'utf8');
    expect(contents).not.toContain('Bearer');
    expect(contents).not.toContain('abcdefghijklmnopqrst');
    expect(contents).toContain('"operation":"phase"');
  });

  it('serializes concurrent appends in order', async () => {
    const writer = new AuditLogWriter({ workspaceRoot: tmpRoot }, new SanitizedLogger());
    const writes = Array.from({ length: 5 }, (_, i) =>
      writer.append({
        runId: 'r', phase: 'speckit-specify', iteration: i, eventType: 'phase-end', payload: { i }, outcome: 'success'
      })
    );
    await Promise.all(writes);
    const lines = (await fs.readFile(path.join(tmpRoot, '.schegent', 'audit.log'), 'utf8')).trim().split('\n');
    expect(lines).toHaveLength(5);
    const iterations = lines.map((l) => JSON.parse(l).iteration);
    expect(iterations).toEqual([0, 1, 2, 3, 4]);
  });

  // A metric named `__proto__` must not abort the run, and must not be reported as
  // a secret.
  //
  // `append()` writes only if the sanitizer and the projection agree key-for-key,
  // and a disagreement is reported as `secret-detected` — the one signal on the
  // evidence surface an operator has to be able to trust. The two disagreed here:
  // `projectValue()` builds its object with `Object.fromEntries` (CreateDataProperty,
  // so `__proto__` lands as a real own property and survives `JSON.stringify`),
  // while `SanitizedLogger.sanitizeValue()` still assigns `out[key] = cleaned` onto
  // a `{}` literal, which for that one key invokes the inherited setter and silently
  // discards a number. So the projected payload stringified with the metric and the
  // sanitized one stringified without it, every time, and the mismatch threw.
  //
  // The name is reachable without any operator cooperation: the parser's
  // `METRIC_IDENT_RE` admits it, so an agent printing `__proto__: 3` in its audit
  // block is enough. The throw propagates through `maybeEmit` and `run()`'s
  // try/finally to `drive()`, which rethrows — a run-ending crash triggered by model
  // output, reported to the operator as a leaked secret.
  it('accepts a metric named __proto__ instead of rejecting the payload as a secret', async () => {
    const writer = new AuditLogWriter({ workspaceRoot: tmpRoot }, new SanitizedLogger());
    const metrics: Record<string, number> = Object.create(null);
    metrics['__proto__'] = 3;
    metrics.failing_tests = 1;

    await expect(
      writer.append({
        runId: 'r-proto',
        phase: 'speckit-implement',
        iteration: 2,
        eventType: 'phase.retry_evaluated',
        payload: { phaseId: 'implement', metrics, decision: true, missingKeys: [], stalled: 2 },
        outcome: 'info'
      })
    ).resolves.toBeTruthy();

    const contents = await fs.readFile(path.join(tmpRoot, '.schegent', 'audit.log'), 'utf8');
    expect(contents).toContain('"failing_tests":1');
    // Dropped, not carried: `__proto__` must not reach the JSONL, because the
    // metadata-only export copies `metrics` through as a value and a consumer that
    // merges the export would take a prototype-pollution-shaped key with it.
    expect(contents).not.toContain('__proto__');
  });
});

describe('AuditLogWriter.subscribe', () => {
  it('fires listener once per append with the full entry', async () => {
    const writer = new AuditLogWriter({ workspaceRoot: tmpRoot }, new SanitizedLogger());
    const received: Array<{ id: string; iteration: number }> = [];
    writer.subscribe((entry) => {
      received.push({ id: entry.id, iteration: entry.iteration });
    });

    const a = await writer.append({
      runId: 'r', phase: 'speckit-specify', iteration: 1, eventType: 'phase-start', payload: {}, outcome: 'info'
    });
    const b = await writer.append({
      runId: 'r', phase: 'speckit-specify', iteration: 2, eventType: 'phase-end', payload: {}, outcome: 'success'
    });

    expect(received).toHaveLength(2);
    expect(received[0].id).toBe(a.id);
    expect(received[0].iteration).toBe(1);
    expect(received[1].id).toBe(b.id);
    expect(received[1].iteration).toBe(2);
  });

  it('disposing prevents subsequent fires for that listener only', async () => {
    const writer = new AuditLogWriter({ workspaceRoot: tmpRoot }, new SanitizedLogger());
    const a: number[] = [];
    const b: number[] = [];
    const subA = writer.subscribe((e) => a.push(e.iteration));
    writer.subscribe((e) => b.push(e.iteration));

    await writer.append({
      runId: 'r', phase: 'speckit-specify', iteration: 1, eventType: 'phase-start', payload: {}, outcome: 'info'
    });
    subA.dispose();
    await writer.append({
      runId: 'r', phase: 'speckit-specify', iteration: 2, eventType: 'phase-end', payload: {}, outcome: 'success'
    });

    expect(a).toEqual([1]);
    expect(b).toEqual([1, 2]);
  });

  it('isolates a throwing listener from other subscribers', async () => {
    const writer = new AuditLogWriter({ workspaceRoot: tmpRoot }, new SanitizedLogger());
    const ok: number[] = [];
    writer.subscribe(() => {
      throw new Error('boom');
    });
    writer.subscribe((e) => ok.push(e.iteration));

    await writer.append({
      runId: 'r', phase: 'speckit-specify', iteration: 7, eventType: 'phase-end', payload: {}, outcome: 'success'
    });

    expect(ok).toEqual([7]);
  });

  it('notifies sanitized live subscribers even when the durable append fails', async () => {
    await fs.writeFile(path.join(tmpRoot, '.schegent'), 'not-a-directory', 'utf8');
    const writer = new AuditLogWriter({ workspaceRoot: tmpRoot }, new SanitizedLogger());
    const received: unknown[] = [];
    writer.subscribe((entry) => received.push(entry));

    await expect(
      writer.append({
        runId: 'r',
        phase: 'speckit-specify',
        iteration: 1,
        eventType: 'cli-invocation',
        payload: { token: 'Bearer abcdefghijklmnopqrst' },
        outcome: 'info'
      })
    ).rejects.toThrow();

    expect(received).toHaveLength(1);
    expect(JSON.stringify(received[0])).not.toContain('Bearer');
    expect(JSON.stringify(received[0])).not.toContain('abcdefghijklmnopqrst');
  });
});

/**
 * Feature 217 (FR-002, FR-003) — the audit chain is owner-only, and narrowing an
 * existing widened log leaves it the SAME file. The chain is hash-linked, so a
 * recreate or truncate to change the mode would break the very record whose
 * exposure is being fixed. Every assertion reads the mode back from disk.
 */
describe('AuditLogWriter — owner-only evidence (feature 217)', () => {
  /** POSIX-only: `mode` is not an enforceable concept on Windows. */
  const posixOnly = process.platform === 'win32' ? it.skip : it;

  const modeOf = async (p: string): Promise<number> => (await fs.lstat(p)).mode & 0o777;

  const entry = (iteration: number): Parameters<AuditLogWriter['append']>[0] => ({
    runId: 'r-217',
    phase: 'speckit-implement',
    iteration,
    eventType: 'phase-end',
    payload: {},
    outcome: 'success'
  });

  posixOnly('narrows a log an earlier release left widened, in place, and the chain still verifies (FR-002)', async () => {
    const auditDir = path.join(tmpRoot, '.schegent');
    const logFile = path.join(auditDir, 'audit.log');
    const earlier = new AuditLogWriter({ workspaceRoot: tmpRoot }, new SanitizedLogger());
    await earlier.append(entry(1));
    await earlier.append(entry(2));
    // What a release that predates the declared modes left behind under umask 022.
    await fs.chmod(logFile, 0o644);
    await fs.chmod(auditDir, 0o755);
    const before = await fs.lstat(logFile);
    const earlierBytes = await fs.readFile(logFile, 'utf8');

    const logger = new SanitizedLogger();
    const warn = vi.spyOn(logger, 'warn');
    const writer = new AuditLogWriter({ workspaceRoot: tmpRoot }, logger);
    await writer.append(entry(3));

    const after = await fs.lstat(logFile);
    expect(after.mode & 0o777).toBe(0o600);
    expect(await modeOf(auditDir)).toBe(0o700);
    expect(after.ino, 'narrowed, not recreated').toBe(before.ino);
    const contents = await fs.readFile(logFile, 'utf8');
    expect(contents.startsWith(earlierBytes), 'not truncated').toBe(true);
    expect(contents.trim().split('\n')).toHaveLength(3);
    expect(verifyAuditChainAt(auditDir)?.verdict).toMatchObject({ ok: true, entries: 3 });

    const narrowing = warn.mock.calls
      .map(([message]) => String(message))
      .filter((message) => message.includes('owner-only'));
    expect(narrowing).toEqual([
      expect.stringMatching(/directory.*\b755\b/),
      expect.stringMatching(/file.*\b644\b/)
    ]);
    for (const message of narrowing) {
      expect(message, 'path-free').not.toContain(tmpRoot);
      expect(message).not.toContain('audit.log');
    }
  });

  posixOnly('narrows the archives retention keeps, and never an operator file beside them', async () => {
    const auditDir = path.join(tmpRoot, '.schegent');
    const rotating = new AuditLogWriter(
      { workspaceRoot: tmpRoot, rotationSizeBytes: 1 },
      new SanitizedLogger()
    );
    await rotating.append(entry(1));
    await rotating.append(entry(2));
    const archive = (await fs.readdir(auditDir)).find((name) => /^audit\.log\.\d{8}-\d{6}/.test(name));
    expect(archive, 'the rotation left an archive').toBeDefined();
    const archivePath = path.join(auditDir, archive as string);
    // A rename keeps the mode, so an archive rotated out of a widened log is widened too.
    await fs.chmod(archivePath, 0o644);
    const archived = await fs.readFile(archivePath, 'utf8');
    const operatorFile = path.join(auditDir, 'audit.log.backup');
    await fs.writeFile(operatorFile, 'operator copy\n');
    await fs.chmod(operatorFile, 0o644);

    const writer = new AuditLogWriter({ workspaceRoot: tmpRoot }, new SanitizedLogger());
    // FR-R4-F03 (FR-013) — construction is read-only, so the retention sweep that narrows what it
    // keeps is the explicit maintenance step, not the constructor.
    await writer.runArchiveMaintenance();
    await writer.append(entry(3));

    expect(await modeOf(archivePath)).toBe(0o600);
    expect(await fs.readFile(archivePath, 'utf8'), 'narrowed, not rewritten').toBe(archived);
    expect(await modeOf(operatorFile), 'not an archive Schegent wrote').toBe(0o644);
    expect(verifyAuditChainAt(auditDir)?.verdict).toMatchObject({ ok: true, entries: 3 });
  });

  posixOnly('never narrows through a symbolic link an archive slot holds (FR-003)', async () => {
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'schegent-audit-outside-'));
    try {
      const outsider = path.join(outside, 'not-evidence.txt');
      await fs.writeFile(outsider, 'someone else\n');
      await fs.chmod(outsider, 0o644);
      await fs.mkdir(path.join(tmpRoot, '.schegent'), { recursive: true });
      await fs.symlink(outsider, path.join(tmpRoot, '.schegent', 'audit.log.20260901-120000'));

      const writer = new AuditLogWriter({ workspaceRoot: tmpRoot }, new SanitizedLogger());
      await writer.append(entry(1));

      expect(await modeOf(outsider), 'the link target is untouched').toBe(0o644);
      expect(await fs.readFile(path.join(tmpRoot, '.schegent', 'audit.log'), 'utf8')).toContain('r-217');
    } finally {
      await fs.rm(outside, { recursive: true, force: true });
    }
  });

  posixOnly('says what the ignore-file drop narrowed, through its own subject (FR-003)', async () => {
    // The ignore file is dropped before the first append, and its open walks
    // `.schegent/` with a declared mode. So on a fresh but widened directory it
    // is that open, not the append's, that narrows it: the append then finds
    // `.schegent/` already owner-only and has nothing to say.
    const WIDENED_DIR = 0o755;
    const auditDir = path.join(tmpRoot, '.schegent');
    await fs.mkdir(auditDir);
    await fs.chmod(auditDir, WIDENED_DIR);
    const logger = new SanitizedLogger();
    const warn = vi.spyOn(logger, 'warn');

    await new AuditLogWriter({ workspaceRoot: tmpRoot }, logger).append(entry(1));

    expect(await modeOf(auditDir)).toBe(0o700);
    expect(
      warn.mock.calls.map(([message]) => String(message)).filter((message) => message.startsWith('audit log:'))
    ).toEqual([
      'audit log: an evidence directory granted access beyond its owner (mode 755); narrowed to owner-only'
    ]);
  });

  it('M035: writeAllToHandle loops short kernel writes so cut records are never truncated', async () => {
    const chunks: Buffer[] = [];
    const shortHandle = {
      write: async (buf: Buffer, offset: number, length: number) => {
        const step = Math.min(3, length);
        chunks.push(Buffer.from(buf.subarray(offset, offset + step)));
        return { bytesWritten: step };
      }
    };
    const payload = Buffer.from('{"removedCount":5,"boundary":"cut-record"}\n', 'utf8');
    await writeAllToHandle(shortHandle, payload);
    expect(Buffer.concat(chunks).toString('utf8')).toBe(payload.toString('utf8'));
  });
});
