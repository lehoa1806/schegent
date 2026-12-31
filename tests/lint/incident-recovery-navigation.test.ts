/**
 * FR-R9-06 (FR-013–FR-014, Contract 5) — Verifies structural operator navigation
 * from the documentation index (`docs/README.md`) through the incident recovery
 * symptom triage table (`docs/operations/incident-recovery-guide.md`) to both
 * owning recovery runbooks (`sqlite-rollback-runbook.md` and
 * `workflow-control-recovery.md`) without duplicating step-by-step procedures.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(__dirname, '..', '..');
const read = (rel: string): string => readFileSync(resolve(REPO_ROOT, rel), 'utf8');

function extractMarkdownLinks(markdown: string): Array<{ label: string; target: string }> {
  const links: Array<{ label: string; target: string }> = [];
  for (const [, label = '', target = ''] of markdown.matchAll(/\[([^\]]+)\]\(([^)]+)\)/g)) {
    if (label.length > 0 && target.length > 0) {
      links.push({ label, target });
    }
  }
  return links;
}

function extractSection(markdown: string, heading: string): string {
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

function parseTableRows(sectionMarkdown: string): string[][] {
  const rows: string[][] = [];
  for (const line of sectionMarkdown.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('|') || !trimmed.endsWith('|')) continue;
    const cells = trimmed
      .slice(1, -1)
      .split('|')
      .map((cell) => cell.trim());
    if (cells.every((cell) => /^:?-+:?$/.test(cell))) continue;
    rows.push(cells);
  }
  return rows.slice(1); // drop header row
}

function evaluateIncidentRecoveryNavigation(docsIndex: string, incidentGuide: string): {
  readonly ok: boolean;
  readonly failures: readonly string[];
} {
  const failures: string[] = [];

  const indexTargets = extractMarkdownLinks(docsIndex).map((link) => link.target);
  if (!indexTargets.includes('user/troubleshooting-and-recovery.md')) {
    failures.push('docs/README.md does not link directly to user/troubleshooting-and-recovery.md');
  }

  const triageSection = extractSection(incidentGuide, '## Symptom triage');
  if (triageSection.trim().length === 0) {
    failures.push('incident-recovery-guide.md is missing the ## Symptom triage section');
    return { ok: false, failures };
  }

  const rows = parseTableRows(triageSection);
  if (rows.length < 4) {
    failures.push(`## Symptom triage table expected >= 4 symptom rows (found ${rows.length})`);
  }

  const rowLinks = rows.map((cells) => extractMarkdownLinks(cells.join(' ')).map((l) => l.target));
  const hasSqliteRollbackRoute = rowLinks.some((targets) =>
    targets.some(
      (target) =>
        target === '../reference/sqlite-rollback-runbook.md' ||
        target.startsWith('../reference/sqlite-rollback-runbook.md#') ||
        target === 'sqlite-rollback-runbook.md' ||
        target.startsWith('sqlite-rollback-runbook.md#')
    )
  );
  const hasWorkflowControlRoute = rowLinks.some((targets) =>
    targets.some(
      (target) =>
        target === '../reference/workflow-control-recovery.md' ||
        target.startsWith('../reference/workflow-control-recovery.md#') ||
        target === 'workflow-control-recovery.md' ||
        target.startsWith('workflow-control-recovery.md#')
    )
  );

  if (!hasSqliteRollbackRoute) {
    failures.push('## Symptom triage table lacks a direct route to sqlite-rollback-runbook.md');
  }
  if (!hasWorkflowControlRoute) {
    failures.push('## Symptom triage table lacks a direct route to workflow-control-recovery.md');
  }

  // Procedures must remain in their owning runbooks rather than being duplicated in the triage guide.
  if (/^##\s+.*Monitoring Window Renewal/im.test(incidentGuide)) {
    failures.push('incident-recovery-guide.md duplicates workflow-control-recovery.md procedure section');
  }
  if (/^##\s+.*Cross-Version Downgrade Rollback/im.test(incidentGuide)) {
    failures.push('incident-recovery-guide.md duplicates sqlite-rollback-runbook.md procedure section');
  }

  return { ok: failures.length === 0, failures };
}

describe('FR-R9-06 — operator incident recovery navigation', () => {
  it('routes from docs/README.md through ## Symptom triage to both SQLite rollback and workflow-control recovery runbooks', () => {
    const verdict = evaluateIncidentRecoveryNavigation(
      read('docs/README.md'),
      read('docs/user/troubleshooting-and-recovery.md')
    );
    expect(verdict.failures, verdict.failures.join('\n')).toEqual([]);
    expect(verdict.ok).toBe(true);
  });

  it('NON-VACUITY: fails if either SQLite rollback or workflow-control recovery route is dropped from ## Symptom triage', () => {
    const index = '- [Incident Guide](user/troubleshooting-and-recovery.md)\n';
    const missingWorkflowRoute = [
      '# Guide',
      '## Symptom triage',
      '| What you observe | Jump to | Action |',
      '|---|---|---|',
      '| SQLite store | [Rollback](sqlite-rollback-runbook.md) | Follow runbook |',
      '| State writes | [S2](#s2) | Reload |',
      '| Lane stuck | [S3](#s3) | Recover |',
      '| Paused run | No link | Check logs |'
    ].join('\n');

    const badWorkflow = evaluateIncidentRecoveryNavigation(index, missingWorkflowRoute);
    expect(badWorkflow.ok).toBe(false);
    expect(badWorkflow.failures).toEqual([
      '## Symptom triage table lacks a direct route to workflow-control-recovery.md'
    ]);

    const missingSqliteRoute = missingWorkflowRoute
      .replace('sqlite-rollback-runbook.md', '#symptom-1')
      .replace('No link', '[Control](workflow-control-recovery.md)');
    const badSqlite = evaluateIncidentRecoveryNavigation(index, missingSqliteRoute);
    expect(badSqlite.ok).toBe(false);
    expect(badSqlite.failures).toEqual([
      '## Symptom triage table lacks a direct route to sqlite-rollback-runbook.md'
    ]);
  });
});
