/**
 * FR-R9-06 (FR-011–FR-012, Contract 4; replacing Post-merge Priority 4 prose
 * substring assertions) — Structural and behavioral parity gate for README
 * qualification claims and ARCHITECTURE snapshot-schema ownership.
 *
 * Replaces fragile wording-sensitive regexes and source-text substring checks
 * with:
 *   1. Structural Markdown table, code-span, and link extraction over
 *      `repo/README.md`, `repo/docs/release/backend-qualification-log.md`, and
 *      `repo/ARCHITECTURE.md`.
 *   2. Direct runtime execution of host `SnapshotTransport` and webview
 *      `reconcileSnapshotMessage` on an incompatible schema version.
 *   3. Explicit negative (broken contract / broken behavior fails) and
 *      positive (equivalently reworded prose passes) fixture proofs.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SCHEMA_VERSION } from '../../src/contracts/generated/snapshot-types';
import { SnapshotTransport } from '../../src/ui/sidebar/snapshot-transport';

const REPO_ROOT = resolve(__dirname, '..', '..');
const read = (rel: string): string => readFileSync(resolve(REPO_ROOT, rel), 'utf8');

const REQUIRED_PROVIDERS = ['Claude', 'Codex', 'Agy'] as const;
type ProviderName = (typeof REQUIRED_PROVIDERS)[number];

const QUALIFICATION_LOG_DOC = 'docs/release/backend-qualification-log.md';
const CONTAINMENT_QUALIFICATION_DOC = 'docs/architecture/backend-containment-qualification.md';
const UNCONTAINED_SETTING = 'schegent.backend.uncontainedBackends';

export interface QualificationParityVerdict {
  readonly ok: boolean;
  readonly failures: readonly string[];
  readonly observedProviders: readonly ProviderName[];
  readonly behavioralOutcome: string;
}

function stripFragment(target: string): string {
  const hash = target.indexOf('#');
  return hash === -1 ? target : target.slice(0, hash);
}

function extractMarkdownLinks(markdown: string): string[] {
  const targets: string[] = [];
  for (const [, target = ''] of markdown.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)) {
    if (target.length > 0) targets.push(stripFragment(target.trim()));
  }
  return targets;
}

function extractCodeSpans(markdown: string): ReadonlySet<string> {
  const spans = new Set<string>();
  for (const [, body = ''] of markdown.matchAll(/`([^`]+)`/g)) {
    if (body.length > 0) spans.add(body.trim());
  }
  return spans;
}

function extractHeadingSection(markdown: string, heading: string): string {
  const lines = markdown.split(/\r?\n/);
  const start = lines.findIndex((line) => line.trim() === heading);
  if (start === -1) return '';
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    if (/^##\s+/.test(line)) {
      end = i;
      break;
    }
  }
  return lines.slice(start + 1, end).join('\n');
}

function parseMarkdownTableRows(markdown: string): string[][] {
  const rows: string[][] = [];
  for (const line of markdown.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('|') || !trimmed.endsWith('|')) continue;
    const cells = trimmed
      .slice(1, -1)
      .split('|')
      .map((cell) => cell.trim());
    if (cells.length === 0 || cells.every((cell) => /^:?-+:?$/.test(cell))) continue;
    rows.push(cells);
  }
  return rows;
}

function parsePassedProviders(qualificationLog: string): ProviderName[] {
  const passed = new Set<ProviderName>();
  const rows = parseMarkdownTableRows(qualificationLog);
  for (const cells of rows) {
    const backend = cells[0] ?? '';
    const result = cells.at(-1) ?? '';
    if (!/^passed$/i.test(result)) continue;
    for (const provider of REQUIRED_PROVIDERS) {
      if (backend.toLowerCase() === provider.toLowerCase()) {
        passed.add(provider);
      }
    }
  }
  return REQUIRED_PROVIDERS.filter((provider) => passed.has(provider));
}

function evaluateReadmeQualificationParity(
  readme: string,
  qualificationLog: string
): Omit<QualificationParityVerdict, 'behavioralOutcome'> {
  const failures: string[] = [];
  const observedProviders = parsePassedProviders(qualificationLog);

  for (const provider of REQUIRED_PROVIDERS) {
    if (!observedProviders.includes(provider)) {
      failures.push(`qualification log lacks a Passed table row for provider ${provider}`);
    }
  }

  const supportSection = extractHeadingSection(readme, '## Support matrix');
  const supportRows = parseMarkdownTableRows(supportSection);
  const macRow = supportRows.find((cells) => /local\s+macos.*arm64/i.test(cells[0] ?? ''));
  if (macRow === undefined) {
    failures.push('README Support matrix table is missing the Local macOS arm64 row');
  } else {
    const statusCell = macRow[1] ?? '';
    const boldTokens = [...statusCell.matchAll(/\*\*([^*]+)\*\*/g)].map(([, token = '']) => token.trim());
    const hasObservedBadge = boldTokens.some((token) => /^observed\b/i.test(token));
    const hasUnqualifiedBadge = boldTokens.some((token) => /^unqualified\b/i.test(token));
    if (!hasObservedBadge || hasUnqualifiedBadge) {
      failures.push('README Local macOS arm64 row must carry an observed status badge (not unqualified)');
    }
    const rowLinks = new Set(extractMarkdownLinks(statusCell));
    if (!rowLinks.has(QUALIFICATION_LOG_DOC)) {
      failures.push(`README Local macOS arm64 row must link ${QUALIFICATION_LOG_DOC}`);
    }
    if (!rowLinks.has(CONTAINMENT_QUALIFICATION_DOC)) {
      failures.push(`README Local macOS arm64 row must link ${CONTAINMENT_QUALIFICATION_DOC}`);
    }
  }

  const postureSection = extractHeadingSection(readme, '## Backend permission posture');
  if (postureSection.trim().length === 0) {
    failures.push('README is missing the ## Backend permission posture section');
  } else {
    const postureLinks = new Set(extractMarkdownLinks(postureSection));
    const postureSpans = extractCodeSpans(postureSection);
    if (!postureLinks.has(CONTAINMENT_QUALIFICATION_DOC)) {
      failures.push(`README Backend permission posture must link ${CONTAINMENT_QUALIFICATION_DOC}`);
    }
    if (!postureLinks.has(QUALIFICATION_LOG_DOC)) {
      failures.push(`README Backend permission posture must link ${QUALIFICATION_LOG_DOC}`);
    }
    if (!postureSpans.has(UNCONTAINED_SETTING)) {
      failures.push(`README Backend permission posture must name setting ${UNCONTAINED_SETTING}`);
    }
  }

  return {
    ok: failures.length === 0,
    failures,
    observedProviders
  };
}

function evaluateArchitectureSchemaOwnership(
  arch: string,
  expectedSchemaVersion: number,
  expectedRefusalOutcome: string
): { readonly ok: boolean; readonly failures: readonly string[] } {
  const failures: string[] = [];
  const rows = parseMarkdownTableRows(arch);
  const schemaRow = rows.find((cells) => {
    const boundarySpans = extractCodeSpans(cells[0] ?? '');
    const constantSpans = extractCodeSpans(cells[1] ?? '');
    return boundarySpans.has('src/ui/sidebar/snapshot.ts') && constantSpans.has('SCHEMA_VERSION');
  });

  if (schemaRow === undefined) {
    failures.push('ARCHITECTURE.md Schema Versions table lacks the src/ui/sidebar/snapshot.ts / SCHEMA_VERSION row');
    return { ok: false, failures };
  }

  const currentSpans = extractCodeSpans(schemaRow[2] ?? '');
  if (!currentSpans.has(String(expectedSchemaVersion))) {
    failures.push(
      `ARCHITECTURE.md SCHEMA_VERSION row reports ${schemaRow[2] ?? '<empty>'} instead of runtime SCHEMA_VERSION=${expectedSchemaVersion}`
    );
  }

  const compatibilityCell = schemaRow[3] ?? '';
  const compatibilitySpans = extractCodeSpans(compatibilityCell);
  if (!compatibilitySpans.has('reconcileSnapshotMessage')) {
    failures.push('ARCHITECTURE.md SCHEMA_VERSION row must name receiver symbol reconcileSnapshotMessage');
  }
  if (!compatibilitySpans.has(expectedRefusalOutcome)) {
    failures.push(`ARCHITECTURE.md SCHEMA_VERSION row must name runtime refusal outcome ${expectedRefusalOutcome}`);
  }
  // Guard against misattributing refusal to the host transport while `reconcileSnapshotMessage`
  // is the sole incompatible-schema refusal owner (checked structurally by symbol placement +
  // behavioral test below).
  if (/host\s+`?SnapshotTransport`?\s+refuses/i.test(compatibilityCell)) {
    failures.push('ARCHITECTURE.md SCHEMA_VERSION row misattributes incompatible-snapshot refusal to host SnapshotTransport');
  }

  return { ok: failures.length === 0, failures };
}

interface IncompatibleSnapshotBehaviorResult {
  readonly routineMode: string;
  readonly wireMode: string;
  readonly outcome: string;
  readonly refusedVersion: unknown;
  readonly validOutcome: string;
}

function evaluateIncompatibleSnapshotBehavior(
  behavior: IncompatibleSnapshotBehaviorResult,
  expectedRefusedVersion: number
): { readonly ok: boolean; readonly failures: readonly string[] } {
  const failures: string[] = [];
  if (behavior.validOutcome !== 'applied') {
    failures.push(`expected valid baseline snapshot outcome 'applied', got '${behavior.validOutcome}'`);
  }
  if (behavior.routineMode !== 'routine') {
    failures.push(`expected steady-state delta mode 'routine', got '${behavior.routineMode}'`);
  }
  if (behavior.wireMode !== 'full') {
    failures.push(`expected incompatible snapshot to bypass delta encoding with mode 'full', got '${behavior.wireMode}'`);
  }
  if (behavior.outcome !== 'unknown-schema') {
    failures.push(`expected reconcileSnapshotMessage outcome 'unknown-schema', got '${behavior.outcome}'`);
  }
  if (behavior.refusedVersion !== expectedRefusedVersion) {
    failures.push(
      `expected refusedVersion=${expectedRefusedVersion}, got ${String(behavior.refusedVersion)}`
    );
  }
  return { ok: failures.length === 0, failures };
}

async function runIncompatibleSnapshotBehavior(): Promise<IncompatibleSnapshotBehaviorResult> {
  const { reconcileSnapshotMessage } = await import('../../webview-ui/src/lib/snapshot-merge.js');
  type ReceiverSnapshot = Parameters<typeof reconcileSnapshotMessage>[2];

  const transport = new SnapshotTransport();

  // 1. Establish a baseline on the transport with a valid snapshot carrying a suppressible slice
  // so `forceFull` flips to `false` and routine delta encoding is genuinely active.
  const validPayload = {
    schemaVersion: SCHEMA_VERSION,
    queues: [],
    history: []
  } as unknown as ReceiverSnapshot;
  const baselinePost = transport.preparePost(validPayload);
  const accepted = reconcileSnapshotMessage(
    null,
    null,
    baselinePost.message.payload,
    baselinePost.sync
  );

  // 2. Confirm a second identical valid snapshot uses routine delta encoding (`mode === 'routine'`).
  const routinePost = transport.preparePost(validPayload);

  // 3. Now send an incompatible-schema payload through the SAME active transport instance:
  // `SnapshotTransport` must bypass delta encoding and emit `mode === 'full'`, and
  // `reconcileSnapshotMessage` must refuse with `unknown-schema`.
  const incompatiblePayload = {
    schemaVersion: SCHEMA_VERSION + 999,
    queues: [],
    history: []
  };
  const preparedIncompatible = transport.preparePost(incompatiblePayload);
  const rejected = reconcileSnapshotMessage(
    accepted.outcome === 'applied' ? accepted.snapshot : null,
    routinePost.sync.revision,
    preparedIncompatible.message.payload as unknown as ReceiverSnapshot,
    preparedIncompatible.sync
  );

  return {
    routineMode: routinePost.sync.mode,
    wireMode: preparedIncompatible.sync.mode,
    outcome: rejected.outcome,
    refusedVersion: rejected.outcome === 'unknown-schema' ? rejected.schemaVersion : undefined,
    validOutcome: accepted.outcome
  };
}

describe('FR-R9-06 — structural & behavioral README qualification and snapshot ownership parity', () => {
  it('verifies live README qualification structure and real SnapshotTransport -> reconcileSnapshotMessage behavior', async () => {
    const behavior = await runIncompatibleSnapshotBehavior();
    const behaviorVerdict = evaluateIncompatibleSnapshotBehavior(behavior, SCHEMA_VERSION + 999);
    expect(behaviorVerdict.failures, behaviorVerdict.failures.join('\n')).toEqual([]);
    expect(behaviorVerdict.ok).toBe(true);

    const readmeVerdict = evaluateReadmeQualificationParity(
      read('README.md'),
      read(QUALIFICATION_LOG_DOC)
    );
    const verdict: QualificationParityVerdict = {
      ...readmeVerdict,
      behavioralOutcome: behavior.outcome
    };
    expect(verdict.failures, verdict.failures.join('\n')).toEqual([]);
    expect(verdict.ok).toBe(true);
    expect(verdict.observedProviders).toEqual([...REQUIRED_PROVIDERS]);
    expect(verdict.behavioralOutcome).toBe('unknown-schema');

    const archVerdict = evaluateArchitectureSchemaOwnership(
      read('ARCHITECTURE.md'),
      SCHEMA_VERSION,
      behavior.outcome
    );
    expect(archVerdict.failures, archVerdict.failures.join('\n')).toEqual([]);
    expect(archVerdict.ok).toBe(true);
  });

  it('NEGATIVE FIXTURES: broken qualification evidence, missing links, or wrong snapshot ownership fail the gate', () => {
    const brokenLog = [
      '| Backend | Installed version | Shipped transport | Result |',
      '|---|---|---|---|',
      '| Claude | `2.1.332` | ACP stdio bridge | Passed |',
      '| Codex | `0.171.0` | ACP stdio bridge | Failed |',
      '| Agy | `1.5.18` | Native ACP | Passed |'
    ].join('\n');

    const brokenReadme = [
      '## Support matrix',
      '| Platform | Status | Remaining |',
      '|---|---|---|',
      `| Local macOS, arm64 | **unqualified** (see [log](${QUALIFICATION_LOG_DOC})) | VoiceOver |`,
      '## Backend permission posture',
      `Only links [log](${QUALIFICATION_LOG_DOC}).`
    ].join('\n');

    const badReadme = evaluateReadmeQualificationParity(brokenReadme, brokenLog);
    expect(badReadme.ok).toBe(false);
    expect(badReadme.observedProviders).toEqual(['Claude', 'Agy']);
    expect(badReadme.failures.length).toBeGreaterThanOrEqual(4);

    const brokenArch = [
      '| Store / Boundary | Constant | Current | Compatibility & Refusals |',
      '|---|---|---|---|',
      '| Snapshot (`src/ui/sidebar/snapshot.ts`) | `SCHEMA_VERSION` | `99` | Host `SnapshotTransport` refuses mismatched versions. |'
    ].join('\n');

    const badArch = evaluateArchitectureSchemaOwnership(brokenArch, SCHEMA_VERSION, 'unknown-schema');
    expect(badArch.ok).toBe(false);
    expect(badArch.failures.length).toBe(4);

    // Behavioral negative fixtures: broken host transport (delta-encoding an incompatible schema)
    // and broken webview receiver (silently applying an incompatible schema) MUST both fail non-vacuously.
    const brokenTransportBehavior = evaluateIncompatibleSnapshotBehavior(
      {
        validOutcome: 'applied',
        routineMode: 'routine',
        wireMode: 'routine',
        outcome: 'unknown-schema',
        refusedVersion: SCHEMA_VERSION + 999
      },
      SCHEMA_VERSION + 999
    );
    expect(brokenTransportBehavior.ok).toBe(false);
    expect(brokenTransportBehavior.failures[0]).toContain("mode 'full'");

    const brokenReceiverBehavior = evaluateIncompatibleSnapshotBehavior(
      {
        validOutcome: 'applied',
        routineMode: 'routine',
        wireMode: 'full',
        outcome: 'applied',
        refusedVersion: undefined
      },
      SCHEMA_VERSION + 999
    );
    expect(brokenReceiverBehavior.ok).toBe(false);
    expect(brokenReceiverBehavior.failures.length).toBe(2);
  });

  it('POSITIVE EQUIVALENT-PROSE FIXTURES: editorial rewording that preserves structure, links, and symbols passes cleanly', () => {
    const rewordedLog = [
      '### Fresh canary table',
      '| Backend | Version | Transport | Result |',
      '|---|---|---|---|',
      '| Claude | `2.2.0` | stdio | Passed |',
      '| Codex | `0.180.0` | stdio | Passed |',
      '| Agy | `1.6.0` | native | Passed |'
    ].join('\n');

    const rewordedReadme = [
      '## Support matrix',
      '| Platform | Status | Open items |',
      '|---|---|---|',
      `| Local macOS, arm64 | **observed** — live connectivity recorded in [canary entries](${QUALIFICATION_LOG_DOC}#fresh-canary-table); sandbox boundaries tracked separately in [sandbox matrix](${CONTAINMENT_QUALIFICATION_DOC}). | VoiceOver |`,
      '',
      '## Backend permission posture',
      `Uncontained backends require explicit opt-in via \`${UNCONTAINED_SETTING}\`; inspect [sandbox evidence](${CONTAINMENT_QUALIFICATION_DOC}) and [connectivity runs](${QUALIFICATION_LOG_DOC}) before enabling.`
    ].join('\n');

    const goodReadme = evaluateReadmeQualificationParity(rewordedReadme, rewordedLog);
    expect(goodReadme.failures).toEqual([]);
    expect(goodReadme.ok).toBe(true);

    const rewordedArch = [
      '| Store / Boundary | Constant | Current | Compatibility & Refusals |',
      '|---|---|---|---|',
      `| Webview payload (\`src/ui/sidebar/snapshot.ts\`) | \`SCHEMA_VERSION\` | \`${SCHEMA_VERSION}\` | \`SnapshotTransport\` forwards unrecognized shapes uncompressed; \`reconcileSnapshotMessage\` emits \`unknown-schema\`. |`
    ].join('\n');

    const goodArch = evaluateArchitectureSchemaOwnership(rewordedArch, SCHEMA_VERSION, 'unknown-schema');
    expect(goodArch.failures).toEqual([]);
    expect(goodArch.ok).toBe(true);
  });
});
