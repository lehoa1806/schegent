/**
 * Round 9 Wave 2.4(b) — End-to-end trace of redacted `speckit-specify` outputs carrying
 * duplicate `=== SCHEGENT AUDIT LOG ===` blocks and out-of-region `[SCHEGENT_STATUS: CLEAR]`
 * termination tokens through `unwrapStreamJson` -> `parseAuditLogBlock` -> `parseInvocation`.
 *
 * Verifies:
 *  1. Two audit blocks where both carry a trailing `[SCHEGENT_STATUS: CLEAR]` emit both
 *     `[constitution] multiple audit blocks (2 found, ...)` and
 *     `[constitution] termination token outside audit region (1 occurrence, ...)`, while
 *     selecting the LAST audit block and classifying cleanly as `clean` (not silently masking
 *     the constitution warnings).
 *  2. Two audit blocks where the token only trails the FIRST block (and is absent after the
 *     LAST block) emits both warnings and resolves from the LAST block's clean fields
 *     (`open_questions: 0, critical_issues: 0`, exit 0) without reading the out-of-region token.
 *  3. Security boundary: an early `[SCHEGENT_STATUS: CLEAR]` printed after the FIRST block
 *     NEVER overrides an unresolved LAST audit block (`open_questions: 1` / `critical_issues: 1`).
 */

import { describe, expect, it } from 'vitest';
import { parseAuditLogBlock } from '../../../src/parser/audit-log-parser';
import { parseInvocation } from '../../../src/parser/stdout-parser';
import { unwrapStreamJson } from '../../../src/parser/stream-json-unwrapper';

function makeAuditBlock(opts: {
  readonly phase: string;
  readonly openQuestions: number;
  readonly criticalIssues: number;
  readonly notes: string;
}): string {
  return [
    '=== SCHEGENT AUDIT LOG ===',
    `phase: ${opts.phase}`,
    'files_created: ["specs/001-redacted/spec.md"]',
    'files_modified: []',
    'files_deleted: []',
    'commands_executed: ["git status"]',
    'network_calls: ["none"]',
    'ruleset_switches: ["none"]',
    `open_questions: ${opts.openQuestions}`,
    `critical_issues: ${opts.criticalIssues}`,
    `notes: ${opts.notes}`,
    '=== END AUDIT LOG ==='
  ].join('\n');
}

function wrapClaudeStreamJson(assistantTexts: readonly string[]): string {
  const lines = assistantTexts.map((text) =>
    JSON.stringify({
      type: 'assistant',
      message: { content: [{ type: 'text', text }] }
    })
  );
  lines.push(JSON.stringify({ type: 'result', subtype: 'success', is_error: false }));
  return `${lines.join('\n')}\n`;
}

describe('Round 9 Wave 2.4(b) — constitution duplicate audit block & out-of-region token trace', () => {
  it('traces two clean audit blocks + two termination tokens through stream-json unwrapper and parser', () => {
    const firstTurn = `${makeAuditBlock({
      phase: 'speckit-specify',
      openQuestions: 0,
      criticalIssues: 0,
      notes: 'draft summary'
    })}\n[SCHEGENT_STATUS: CLEAR]\n\n`;
    const finalTurn = `${makeAuditBlock({
      phase: 'speckit-specify',
      openQuestions: 0,
      criticalIssues: 0,
      notes: 'final summary'
    })}\n[SCHEGENT_STATUS: CLEAR]\n`;

    const unwrapped = unwrapStreamJson(wrapClaudeStreamJson([firstTurn, finalTurn]));
    expect(unwrapped.textSource).toBe('model');

    const audit = parseAuditLogBlock(unwrapped.text);
    expect(audit.entry?.notes).toBe('final summary');
    expect(audit.warnings.some((w) => w.includes('[constitution] multiple audit blocks (2 found'))).toBe(
      true
    );

    const parsed = parseInvocation({
      stdout: unwrapped.text,
      stderr: '',
      exitCode: 0,
      rateLimit: { matched: false, cause: '' },
      auditEntry: audit.entry,
      auditWarnings: audit.warnings,
      region: audit.region,
      textSource: unwrapped.textSource,
      evidencePolicy: 'required',
      evidencePolicyDeclaredAt: 'phase-definition'
    });

    expect(parsed.kind).toBe('clean');
    if (parsed.kind !== 'clean') throw new Error('expected clean');
    expect(parsed.auditEntry?.notes).toBe('final summary');
    expect(
      parsed.warnings?.some((w) => w.includes('[constitution] multiple audit blocks (2 found'))
    ).toBe(true);
    expect(
      parsed.warnings?.some((w) =>
        w.includes('[constitution] termination token outside audit region (1 occurrence')
      )
    ).toBe(true);
  });

  it('ignores an out-of-region CLEAR token when the final audit block omits a trailing token (fails closed to remaining_issues)', () => {
    const firstTurn = `${makeAuditBlock({
      phase: 'speckit-specify',
      openQuestions: 0,
      criticalIssues: 0,
      notes: 'first block with token'
    })}\n[SCHEGENT_STATUS: CLEAR]\n\n`;
    const finalTurn = `${makeAuditBlock({
      phase: 'speckit-specify',
      openQuestions: 0,
      criticalIssues: 0,
      notes: 'second block without trailing token'
    })}\n`;

    const unwrapped = unwrapStreamJson(wrapClaudeStreamJson([firstTurn, finalTurn]));
    const audit = parseAuditLogBlock(unwrapped.text);
    const parsed = parseInvocation({
      stdout: unwrapped.text,
      stderr: '',
      exitCode: 0,
      rateLimit: { matched: false, cause: '' },
      auditEntry: audit.entry,
      auditWarnings: audit.warnings,
      region: audit.region,
      textSource: unwrapped.textSource
    });

    // Fail-closed: an out-of-region CLEAR token after block 1 NEVER satisfies block 2's missing token.
    expect(parsed.kind).toBe('remaining_issues');
    if (parsed.kind !== 'remaining_issues') throw new Error('expected remaining_issues');
    expect(parsed.auditEntry?.notes).toBe('second block without trailing token');
    expect(
      parsed.warnings?.some((w) => w.includes('[constitution] multiple audit blocks (2 found'))
    ).toBe(true);
    expect(
      parsed.warnings?.some((w) =>
        w.includes('[constitution] termination token outside audit region (1 occurrence')
      )
    ).toBe(true);
  });

  it('forbids an early out-of-region CLEAR token from masking unresolved open_questions in the final audit block', () => {
    const firstTurn = `${makeAuditBlock({
      phase: 'speckit-specify',
      openQuestions: 0,
      criticalIssues: 0,
      notes: 'premature clear'
    })}\n[SCHEGENT_STATUS: CLEAR]\n\n`;
    const finalTurn = [
      'Open Questions:',
      '- Which auth provider should be used?',
      makeAuditBlock({
        phase: 'speckit-specify',
        openQuestions: 1,
        criticalIssues: 0,
        notes: 'unresolved question'
      })
    ].join('\n');

    const unwrapped = unwrapStreamJson(wrapClaudeStreamJson([firstTurn, finalTurn]));
    const audit = parseAuditLogBlock(unwrapped.text);
    const parsed = parseInvocation({
      stdout: unwrapped.text,
      stderr: '',
      exitCode: 0,
      rateLimit: { matched: false, cause: '' },
      auditEntry: audit.entry,
      auditWarnings: audit.warnings,
      region: audit.region,
      textSource: unwrapped.textSource
    });

    // Security invariant: earlier out-of-region CLEAR token cannot suppress unresolved final block.
    expect(parsed.kind).toBe('open_questions');
    if (parsed.kind !== 'open_questions') throw new Error('expected open_questions');
    expect(parsed.questions).toContain('Which auth provider should be used?');
    expect(
      parsed.warnings?.some((w) =>
        w.includes('[constitution] termination token outside audit region (1 occurrence')
      )
    ).toBe(true);
  });
});
