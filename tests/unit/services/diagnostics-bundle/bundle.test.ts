// Feature 251 (FR-R4-F04, contract T23, SC-012, FR-034, FR-035, B2 to B9) — the diagnostics bundle, from the
// plan to the serialized file, over a fixture with two Runs, synthetic secrets and a runtime log over 3 MiB.
//
// What it pins: the plan lists every item with its share or its omission reason from sizes alone (it works on
// files whose contents cannot be read); the default bundle holds no raw marker, no synthetic secret and no
// absolute path; the serialized bundle is at most `DIAGNOSTICS_BUNDLE_MAX_BYTES` with truncation recorded per
// item and the OLDEST content the part that is cut; every item carries the selected `runId`; the sibling Run's
// lines and records are absent; and opting in to raw conversation adds the three raw items, still redacted and
// still inside the limit.
//
// Why: the filing's finding (O-19) is that an operator asked for help had nothing to send but the evidence
// directory, whose raw files hold prompts and source. Each "absent" claim is paired with a control that must
// hit: the same marker is in the fixture and in a file the bundle reads.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { SanitizedLogger } from '../../../../src/lib/logger';

import { collectBundle, probeBundle, runIdOfLogLine, truncateFront } from '../../../../src/services/diagnostics-bundle/bundle-collect';
import {
  BUNDLE_ITEM_IDS,
  BUNDLE_ITEM_SHARES,
  DIAGNOSTICS_BUNDLE_MAX_BYTES,
  planBundle,
  RAW_BUNDLE_ITEMS,
  RAW_OMISSION_REASON
} from '../../../../src/services/diagnostics-bundle/bundle-plan';
import { bundleFileName, serializeBundle } from '../../../../src/services/diagnostics-bundle/bundle-write';
import { buildBundleFixture, MARKERS, SECRETS, SELECTED_RUN, SIBLING_RUN, type BundleFixture } from './bundle-fixture';
import { UNKNOWN_BUILD_IDENTITY } from '../../../../src/lib/build-identity';

let fixture: BundleFixture;
type BuiltBundle = Awaited<ReturnType<typeof buildUncached>>;
const builtCache = new Map<boolean, BuiltBundle>();

beforeAll(async () => {
  fixture = await buildBundleFixture();
});

afterAll(async () => {
  // A case may have made a file unreadable; undo that so the removal can run.
  await Promise.all(fixture.rawFiles.map((file) => fs.chmod(file, 0o600).catch(() => undefined)));
  await fixture.cleanup();
});

async function buildUncached(includeRaw: boolean) {
  const probes = await probeBundle(fixture.sources, SELECTED_RUN);
  const plan = planBundle(probes, includeRaw);
  const items = await collectBundle(fixture.sources, SELECTED_RUN, plan);
  return {
    plan,
    items,
    serialized: serializeBundle({
      runId: SELECTED_RUN,
      createdAt: new Date('2026-10-31T00:00:00.000Z'),
      hostVersion: fixture.sources.hostVersion,
      rawConversationIncluded: includeRaw,
      items,
      omitted: plan.omitted
    })
  };
}

async function build(includeRaw: boolean): Promise<BuiltBundle> {
  let cached = builtCache.get(includeRaw);
  if (cached === undefined) {
    cached = await buildUncached(includeRaw);
    builtCache.set(includeRaw, cached);
  }
  return cached;
}

describe('the plan lists every item before any read (B2)', () => {
  it('names an included item with its share and an omitted one with its reason, for all eight items', async () => {
    const plan = planBundle(await probeBundle(fixture.sources, SELECTED_RUN), false);

    expect(plan.previewRows).toHaveLength(BUNDLE_ITEM_IDS.length);
    for (const item of BUNDLE_ITEM_IDS) {
      expect(plan.previewRows.some((row) => row.includes(item)), `${item} is listed`).toBe(true);
    }
    expect(plan.included.map((entry) => entry.item)).toEqual(['host', 'run-status', 'failure-records', 'audit-rows', 'runtime-log']);
    for (const entry of plan.included) expect(entry.share).toBe(BUNDLE_ITEM_SHARES[entry.item]);
    expect(plan.omitted.map((entry) => entry.item)).toEqual([...RAW_BUNDLE_ITEMS]);
    for (const entry of plan.omitted) expect(entry.reason).toBe(RAW_OMISSION_REASON);
  });

  it('probes sizes only: it succeeds on files whose contents cannot be read', async () => {
    if (process.platform === 'win32' || process.getuid?.() === 0) return;
    await Promise.all(fixture.rawFiles.map((file) => fs.chmod(file, 0o000)));
    try {
      const probes = await probeBundle(fixture.sources, SELECTED_RUN);

      for (const item of RAW_BUNDLE_ITEMS) {
        const probe = probes.find((candidate) => candidate.item === item);
        expect(probe?.available, `${item} is seen by its size`).toBe(true);
        expect(probe?.bytes ?? 0).toBeGreaterThan(0);
      }
      // The control: the same file cannot be opened for reading, so a probe that read would have failed.
      const unreadable = fixture.rawFiles[0]!;
      await expect(fs.readFile(unreadable, 'utf8')).rejects.toMatchObject({ code: 'EACCES' });
    } finally {
      await Promise.all(fixture.rawFiles.map((file) => fs.chmod(file, 0o600).catch(() => undefined)));
    }
  });

  it('lists an item nothing was recorded for, with that as its reason, not silently', () => {
    const plan = planBundle([], false);
    expect(plan.included).toEqual([]);
    expect(plan.omitted).toHaveLength(BUNDLE_ITEM_IDS.length);
    expect(plan.previewRows.join('\n')).toContain('nothing recorded for this Run');
  });
});

describe('the default bundle (FR-035, B6)', () => {
  it('holds no raw marker, no synthetic secret and no absolute path', async () => {
    const { serialized, items } = await build(false);

    // The controls: the fixture holds each marker in a file this Run's bundle reads or must decline.
    expect(items.find((item) => item.item === 'runtime-log')?.content).toContain(MARKERS.newestLog);
    expect(await fs.readFile(fixture.rawFiles[0]!, 'utf8')).toContain(MARKERS.rawTranscript);

    for (const marker of [MARKERS.rawTranscript, MARKERS.rawTransport, MARKERS.rawVerbose]) {
      expect(serialized.text, `${marker} is raw conversation`).not.toContain(marker);
    }
    for (const secret of Object.values(SECRETS)) expect(serialized.text).not.toContain(secret);
    expect(serialized.text).not.toContain(fixture.workspaceRoot);
    expect(serialized.text).not.toMatch(/\/Users\/|\/home\/|\/var\/folders\//);
    expect(serialized.bundle.manifest.rawConversationIncluded).toBe(false);
  });

  it('redacts a secret a line carried when it was written straight to the file', async () => {
    const { items } = await build(false);
    const log = items.find((item) => item.item === 'runtime-log')!;
    expect(log.content).toContain('[REDACTED]');
    expect(log.content).not.toContain(SECRETS.bearer);
    const settings = items.find((item) => item.item === 'host')!;
    expect(settings.content).not.toContain(SECRETS.anthropic);
    // A path outside the workspace becomes `[path]`; one inside it reads relative to the workspace.
    expect(settings.content).toContain('[path]');
    expect(settings.content).not.toContain('/srv/elsewhere');
    expect(settings.content).toContain('notes.md');
    expect(settings.content).not.toContain(fixture.workspaceRoot);
  });

  it('carries the Run status and this Run\'s failure record and audit row only', async () => {
    const { items } = await build(false);
    const byItem = new Map(items.map((item) => [item.item, item.content]));
    expect(byItem.get('run-status')).toContain('cap_exhausted');
    expect(byItem.get('failure-records')).toContain(MARKERS.failureSelected);
    expect(byItem.get('failure-records')).not.toContain(MARKERS.sibling);
    const auditRows = (byItem.get('audit-rows') ?? '').split('\n').filter((line) => line.length > 0);
    expect(auditRows).toHaveLength(1);
    expect(auditRows[0]).toContain('cli-invocation');
  });
});

describe('one Run only (B9, US7-6)', () => {
  it('has no sibling marker anywhere, with the control that the sibling marker is in the fixture', async () => {
    const log = await fs.readFile(`${fixture.workspaceRoot}/.schegent/syslog`, 'utf8');
    expect(log).toContain(MARKERS.sibling);

    for (const includeRaw of [false, true]) {
      const { serialized } = await build(includeRaw);
      expect(serialized.text, `raw=${includeRaw}`).not.toContain(MARKERS.sibling);
      expect(serialized.text).not.toContain(SIBLING_RUN);
    }
  });

  it('gives every item the selected Run id', async () => {
    const { serialized } = await build(true);
    expect(serialized.bundle.items.length).toBeGreaterThan(5);
    for (const item of serialized.bundle.items) expect(item.runId).toBe(SELECTED_RUN);
    expect(serialized.bundle.manifest.runId).toBe(SELECTED_RUN);
  });
});

describe('the size limit (SC-012, B5)', () => {
  it('stays within the limit, cuts the runtime log from the front and records it', async () => {
    const { serialized, items } = await build(false);
    const source = await fs.stat(`${fixture.workspaceRoot}/.schegent/syslog`);
    expect(source.size, 'the fixture log is over the 3 MiB share').toBeGreaterThan(BUNDLE_ITEM_SHARES['runtime-log']);

    expect(serialized.bytes).toBeLessThanOrEqual(DIAGNOSTICS_BUNDLE_MAX_BYTES);
    expect(Buffer.byteLength(serialized.text, 'utf8')).toBe(serialized.bytes);
    const log = items.find((item) => item.item === 'runtime-log')!;
    expect(log.truncated).toBe(true);
    expect(log.bytes).toBeLessThanOrEqual(BUNDLE_ITEM_SHARES['runtime-log']);
    expect(log.content, 'the newest line is kept').toContain(MARKERS.newestLog);
    expect(log.content, 'the oldest line is the part that is cut').not.toContain(MARKERS.oldestLog);
    const recorded = serialized.bundle.manifest.included.find((entry) => entry.item === 'runtime-log');
    expect(recorded?.truncated).toBe(true);
  });

  it('stays within the limit with raw conversation included and the largest item shrunk further when it must', async () => {
    const { serialized } = await build(true);
    expect(serialized.bytes).toBeLessThanOrEqual(DIAGNOSTICS_BUNDLE_MAX_BYTES);

    // A limit far under the content forces the shrink step: still within it, every cut item marked.
    const tight = serializeBundle(
      {
        runId: SELECTED_RUN,
        createdAt: new Date('2026-10-31T00:00:00.000Z'),
        hostVersion: '0.2.0',
        rawConversationIncluded: false,
        items: (await build(false)).items,
        omitted: []
      },
      512 * 1024
    );
    expect(tight.bytes).toBeLessThanOrEqual(512 * 1024);
    expect(tight.bundle.manifest.included.some((entry) => entry.truncated)).toBe(true);
  });
});

describe('opting in to raw conversation (FR-035, B4)', () => {
  it('adds the three raw items, redacted, inside the limit, and says so in the manifest', async () => {
    const { serialized, plan } = await build(true);

    expect(plan.omitted).toEqual([]);
    const included = serialized.bundle.manifest.included.map((entry) => entry.item);
    for (const item of RAW_BUNDLE_ITEMS) expect(included).toContain(item);
    for (const marker of [MARKERS.rawTranscript, MARKERS.rawTransport, MARKERS.rawVerbose]) {
      expect(serialized.text, `${marker} is included by choice`).toContain(marker);
    }
    for (const secret of Object.values(SECRETS)) expect(serialized.text).not.toContain(secret);
    expect(serialized.text).not.toContain(fixture.workspaceRoot);
    expect(serialized.bundle.manifest.rawConversationIncluded).toBe(true);
    expect(serialized.bytes).toBeLessThanOrEqual(DIAGNOSTICS_BUNDLE_MAX_BYTES);
  });
});

describe('the helpers', () => {
  it('names the file by Run and UTC stamp', () => {
    expect(bundleFileName(SELECTED_RUN, new Date('2026-10-31T07:08:09.000Z'))).toBe(
      `schegent-diagnostics-${SELECTED_RUN}-20261031T070809Z.json`
    );
  });

  it('reads the Run a log line names from its JSON context, and nothing from a line without one', () => {
    expect(runIdOfLogLine(`[t] INFO note {"runId":"${SELECTED_RUN}","phase":"p"}`)).toBe(SELECTED_RUN);
    expect(runIdOfLogLine('[t] INFO a message that mentions { braces } but no context')).toBeNull();
    expect(runIdOfLogLine(`[t] INFO has {a brace} then ctx {"runId":"${SIBLING_RUN}"}`)).toBe(SIBLING_RUN);
    expect(runIdOfLogLine('[t] INFO no context at all')).toBeNull();
  });

  it('cuts from the front on a line boundary and keeps a short text whole', () => {
    expect(truncateFront('short', 100)).toEqual({ text: 'short', truncated: false });
    const cut = truncateFront('aaaa\nbbbb\ncccc', 10);
    expect(cut.truncated).toBe(true);
    expect(cut.text.endsWith('cccc')).toBe(true);
    expect(cut.text.startsWith('aaaa')).toBe(false);
  });
});

describe('FR-R4-F09 — the host item shows which build is running (FR-032, T12, BI4)', () => {
  const hostItem = (items: readonly { item: string; content: string }[]) => {
    const found = items.find((entry) => entry.item === 'host');
    if (!found) throw new Error('the bundle has no host item');
    return JSON.parse(found.content) as { hostVersion: string; build: unknown; settings: unknown };
  };

  it('carries a build object, which is the unknown identity under a runner that stamped nothing', async () => {
    const { items } = await build(false);
    const host = hostItem(items);
    expect(host.build).toEqual(UNKNOWN_BUILD_IDENTITY);
    expect(host.hostVersion).toBe('0.2.0');
  });

  it('lists hostVersion, then build, then settings', async () => {
    const { items } = await build(false);
    expect(Object.keys(hostItem(items))).toEqual(['hostVersion', 'build', 'settings']);
  });

  it('shows a valid injected identity verbatim', async () => {
    const injected = { commit: '0123456789abcdef0123456789abcdef01234567', dirty: false, mode: 'production' } as const;
    const other = await buildBundleFixture({ hostBuild: injected });
    try {
      const probes = await probeBundle(other.sources, SELECTED_RUN);
      const items = await collectBundle(other.sources, SELECTED_RUN, planBundle(probes, false));
      expect(hostItem(items).build).toEqual(injected);
    } finally {
      await other.cleanup();
    }
  });

  it('keeps the settings redacted beside it: the identity does not open the item to a secret', async () => {
    const { items } = await build(false);
    const text = items.find((entry) => entry.item === 'host')?.content ?? '';
    expect(text).not.toContain(SECRETS.anthropic);
    expect(text).toContain('[path]');
  });

  it('counts the build in the plan\'s size estimate for the item', async () => {
    const probes = await probeBundle(fixture.sources, SELECTED_RUN);
    const host = probes.find((probe) => probe.item === 'host');
    const withoutBuild = Buffer.byteLength(
      JSON.stringify({ hostVersion: fixture.sources.hostVersion, settings: fixture.sources.hostSettings() }),
      'utf8'
    );
    expect(host?.bytes).toBeGreaterThan(withoutBuild);
  });

  it('leaves the bundle version at 1 and adds nothing to the top-level manifest', async () => {
    const { serialized } = await build(false);
    expect(serialized.bundle.version).toBe(1);
    expect(Object.keys(serialized.bundle.manifest)).toEqual([
      'runId',
      'createdAt',
      'hostVersion',
      'rawConversationIncluded',
      'included',
      'omitted'
    ]);
  });
});

describe('Round 10 M037 & L040 — verbose-diagnostics mtime ordering and scan-window truncation', () => {
  it('orders verbose diagnostics by mtime (oldest first, path tie-break) so newest phase survives 1 MiB cut (M037)', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'schegent-bundle-m037-'));
    try {
      const runId = 'run-m037';
      const base = path.join(tmp, '.schegent', 'sessions', runId, 'diagnostics', 'pipe-1');
      const tasksDir = path.join(base, 'tasks', 'iter-1');
      const implIter2 = path.join(base, 'implement', 'iter-2');
      const implIter10 = path.join(base, 'implement', 'iter-10');
      await fs.mkdir(tasksDir, { recursive: true });
      await fs.mkdir(implIter2, { recursive: true });
      await fs.mkdir(implIter10, { recursive: true });

      const tasksFile = path.join(tasksDir, 'stream.jsonl');
      const iter2File = path.join(implIter2, 'stream.jsonl');
      const iter10File = path.join(implIter10, 'stream.jsonl');

      // Alphabetically 'implement' < 'tasks' and 'iter-10' < 'iter-2', so alphabetical order
      // would keep 'tasks' and drop the newer 'implement/iter-10' once > 1 MiB.
      const padLine = `${'p'.repeat(200)}\n`;
      await fs.writeFile(tasksFile, `OLDER_TASKS_MARKER\n${padLine.repeat(3_500)}`, 'utf8');
      await fs.writeFile(iter2File, `MID_IMPL_ITER2_MARKER\n${padLine.repeat(2_000)}`, 'utf8');
      await fs.writeFile(iter10File, `${padLine.repeat(1_500)}NEWEST_IMPLEMENT_ITER10_MARKER\n`, 'utf8');

      const t1 = new Date('2026-12-01T10:00:00.000Z');
      const t2 = new Date('2026-12-01T10:05:00.000Z');
      const t3 = new Date('2026-12-01T10:10:00.000Z');
      await fs.utimes(tasksFile, t1, t1);
      await fs.utimes(iter2File, t2, t2);
      await fs.utimes(iter10File, t3, t3);

      const logger = new SanitizedLogger();
      const sources = {
        workspaceRoot: tmp,
        sanitize: (s: string) => logger.sanitize(s),
        sanitizeRecord: <T extends Record<string, unknown>>(r: T) => r,
        hostVersion: '0.2.0',
        hostBuild: UNKNOWN_BUILD_IDENTITY,
        hostSettings: () => ({}),
        runStatus: () => ({ id: runId }),
        runtimeLog: () => null
      };
      const probes = await probeBundle(sources, runId);
      const plan = planBundle(probes, true);
      const items = await collectBundle(sources, runId, plan);
      const verbose = items.find((i) => i.item === 'verbose-diagnostics');
      expect(verbose).toBeDefined();
      expect(verbose?.truncated).toBe(true);
      expect(verbose?.content).toContain('NEWEST_IMPLEMENT_ITER10_MARKER');
      expect(verbose?.content).not.toContain('OLDER_TASKS_MARKER');
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it('marks runtime-log truncated when readTail skips bytes past the 16 MiB scan window even if filtered lines fit the share (L040)', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'schegent-bundle-l040-'));
    try {
      const runId = 'run-l040';
      const logPath = path.join(tmp, '.schegent', 'syslog');
      await fs.mkdir(path.dirname(logPath), { recursive: true });
      // Write > 16 MiB of filler for another run followed by one short line for run-l040
      const filler = Buffer.alloc(16 * 1024 * 1024 + 4096, 0x20);
      const tailLine = Buffer.from(`\n2026-12-01T10:00:00.000Z INFO tail {"runId":"${runId}"}\n`, 'utf8');
      await fs.writeFile(logPath, Buffer.concat([filler, tailLine]));

      const logger = new SanitizedLogger();
      const sources = {
        workspaceRoot: tmp,
        sanitize: (s: string) => logger.sanitize(s),
        sanitizeRecord: <T extends Record<string, unknown>>(r: T) => r,
        hostVersion: '0.2.0',
        hostBuild: UNKNOWN_BUILD_IDENTITY,
        hostSettings: () => ({}),
        runStatus: () => ({ id: runId }),
        runtimeLog: () => ({ path: logPath, maxGenerations: 0 })
      };
      const probes = await probeBundle(sources, runId);
      const plan = planBundle(probes, false);
      const items = await collectBundle(sources, runId, plan);
      const runtimeLog = items.find((i) => i.item === 'runtime-log');
      expect(runtimeLog).toBeDefined();
      expect(runtimeLog?.content).toContain(runId);
      expect(runtimeLog?.bytes).toBeLessThan(BUNDLE_ITEM_SHARES['runtime-log']);
      expect(runtimeLog?.truncated).toBe(true);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});
