// FR-R4-F14 (spec 242, contract N6, FR-011 to FR-017, FR-025) — the failure notices.
//
// One row per cause except `start_failed`, whose notice is the classification's own announcement
// (research R10). Each row pins the exact text of contract N3 as a literal, so a reworded sentence
// fails here and not in front of an operator, and the rules every text shares: the full Resume title
// wherever a Resume is advised, never a bare "Schegent: Resume", never a promise of a "Retry feature"
// button or a "Show last error" action that does not exist (N3.1), and the outcome before the action.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  FAILURE_CAUSE_LABELS,
  type FailureCause
} from '../../../src/contracts/failure-cause';
import {
  HISTORY_MISSING_CAUSE,
  HISTORY_SHORTER_CAUSE,
  REANCHOR_AUDIT_CHECKPOINT_COMMAND,
  RESET_AUDIT_CHECKPOINT_COMMAND,
  lossRecoveryCommand,
  type HistoryLossCode
} from '../../../src/contracts/audit-integrity-condition';
import { SanitizedLogger } from '../../../src/lib/logger';
import {
  failureNotice,
  markCompletedTitle,
  ROW_TITLE_HINT_LENGTH,
  SHOW_LAST_ERROR_SENTENCE,
  RESUME_FAILED_WORKFLOW_TITLE,
  type FailureNoticeInput
} from '../../../src/services/failure-notice';

const sanitizer = new SanitizedLogger();
const sanitize = (value: string): string => sanitizer.sanitize(value);

const PHASE = 'speckit-implement';
const TITLE = 'Add the export button';
const RESUME = '"Schegent: Resume Paused or Failed Workflow"';
const MARK_COMPLETED = `"Mark '${TITLE}' as completed"`;

interface Row {
  readonly input: FailureNoticeInput;
  readonly expected: string;
  /** The clause that states the outcome. It must come before the first action title. */
  readonly outcome: string;
  readonly advisesResume: boolean;
}

const ROWS: Record<Exclude<FailureCause, 'start_failed'>, Row> = {
  cap_exhausted: {
    input: { cause: 'cap_exhausted', phase: PHASE, taskTitle: TITLE, iteration: 5, iterationCap: 5, sanitize },
    expected:
      `Schegent: ${PHASE} reached its iteration cap (iteration 5 of 5) with its retry condition still ` +
      `unmet, so the run failed. ${RESUME} gives ${PHASE} one more attempt, and it fails the same way ` +
      `unless the blocker is resolved first. If you finished the work by hand, record it with ` +
      `${MARK_COMPLETED}.`,
    outcome: 'so the run failed.',
    advisesResume: true
  },
  last_phase_issues_remain: {
    input: { cause: 'last_phase_issues_remain', phase: PHASE, taskTitle: TITLE, sanitize },
    expected:
      `Schegent: ${PHASE} failed — the last phase reported remaining issues, so the run did not ` +
      `complete. Fix the issues first, then use ${RESUME} to run ${PHASE} again. If you finished the ` +
      `work by hand, record it with ${MARK_COMPLETED}.`,
    outcome: 'the last phase reported remaining issues, so the run did not complete.',
    advisesResume: true
  },
  incomplete_turn_unresolved: {
    input: { cause: 'incomplete_turn_unresolved', phase: PHASE, sanitize },
    expected:
      `Schegent: ${PHASE} did not finish its turn, even after the automatic resumes, so the run ` +
      `failed. ${RESUME} runs ${PHASE} again.`,
    outcome: 'so the run failed.',
    advisesResume: true
  },
  fatal_signature: {
    input: { cause: 'fatal_signature', phase: PHASE, sanitize },
    expected:
      `Schegent: ${PHASE} stopped because the backend's output matched a fatal error pattern, so the ` +
      `run failed. Find the error in the run's transcript or the runtime log and fix its cause before ` +
      `using ${RESUME}.`,
    outcome: 'so the run failed.',
    advisesResume: true
  },
  phase_failed: {
    input: { cause: 'phase_failed', phase: PHASE, sanitize },
    expected:
      `Schegent: ${PHASE} failed, so the run failed. Check the run's transcript for what went wrong ` +
      `before using ${RESUME} to run ${PHASE} again.`,
    outcome: 'so the run failed.',
    advisesResume: true
  },
  phase_timeout: {
    input: { cause: 'phase_timeout', phase: PHASE, sanitize },
    expected:
      `Schegent: ${PHASE} ran out of time, so the run failed. ${RESUME} runs ${PHASE} again; if it ` +
      `keeps running out of time, check what it was waiting on before resuming.`,
    outcome: 'so the run failed.',
    advisesResume: true
  },
  judged_metrics_unchanged: {
    input: {
      cause: 'judged_metrics_unchanged',
      phase: PHASE,
      taskTitle: TITLE,
      iteration: 3,
      iterationCap: 10,
      stalledCount: 2,
      sanitize
    },
    expected:
      `Schegent: ${PHASE} stopped at iteration 3 of 10 because the figures its retry condition reads ` +
      `were unchanged across the last 2 comparisons, so the run failed before reaching its iteration ` +
      `cap. Work the condition does not measure may still have happened. Resolve what blocks the ` +
      `condition first; then ${RESUME} runs ${PHASE} again at iteration 3, with the iterations left ` +
      `up to the cap. If you finished the work by hand, record it with ${MARK_COMPLETED}.`,
    outcome: 'so the run failed before reaching its iteration cap.',
    advisesResume: true
  },
  runner_probe_failed: {
    input: { cause: 'runner_probe_failed', runnerKind: 'claude', sanitize },
    expected:
      `Schegent: the run failed before its first phase because the claude CLI is missing or does not ` +
      `start. Install or repair it, then use ${RESUME}; the resume checks the CLI again.`,
    outcome: 'the run failed before its first phase',
    advisesResume: true
  },
  audit_evidence_unavailable: {
    input: { cause: 'audit_evidence_unavailable' },
    expected:
      'Schegent: execution stopped because required structured audit evidence is unavailable. ' +
      'Resolve the evidence sink and reload the workspace before resuming.',
    outcome: 'execution stopped',
    advisesResume: false
  }
};

const FORBIDDEN_FRAGMENTS = ['"Schegent: Resume"', 'Retry feature', 'Schegent: Resume Queue', 'Show last error'];

describe('failureNotice — one text per cause (FR-011 to FR-017)', () => {
  for (const [cause, row] of Object.entries(ROWS)) {
    describe(cause, () => {
      const notice = failureNotice(row.input);

      it('is the exact text of contract N3, on one line', () => {
        expect(notice.message).toBe(row.expected);
        expect(notice.message).not.toMatch(/[\n\r]| {2}/);
      });

      it('names no action that does not exist (N3.1)', () => {
        for (const fragment of FORBIDDEN_FRAGMENTS) {
          expect(notice.message.includes(fragment), fragment).toBe(false);
        }
      });

      it('carries the full Resume title wherever it advises a Resume', () => {
        expect(notice.message.includes(RESUME_FAILED_WORKFLOW_TITLE)).toBe(row.advisesResume);
      });

      it('states the outcome before the first action title', () => {
        const outcomeAt = notice.message.indexOf(row.outcome);
        expect(outcomeAt).toBeGreaterThanOrEqual(0);
        const actionAts = [RESUME_FAILED_WORKFLOW_TITLE, 'Mark \''].map((title) => notice.message.indexOf(title)).filter((at) => at >= 0);
        for (const actionAt of actionAts) expect(outcomeAt).toBeLessThan(actionAt);
      });

      it("sets the status bar's detail to the cause's fixed label (N4)", () => {
        expect(notice.statusDetail).toBe(FAILURE_CAUSE_LABELS[cause as keyof typeof ROWS]);
      });
    });
  }

  it('covers every cause except start_failed, which keeps the classification announcement', () => {
    expect(Object.keys(ROWS).sort()).toEqual(
      Object.keys(FAILURE_CAUSE_LABELS).filter((cause) => cause !== 'start_failed').sort()
    );
  });
});

describe('failureNotice — the cap notice (FR-014, D10)', () => {
  const cap = (stalledCount?: number) =>
    failureNotice({
      cause: 'cap_exhausted',
      phase: PHASE,
      taskTitle: TITLE,
      iteration: 10,
      iterationCap: 10,
      ...(stalledCount === undefined ? {} : { stalledCount }),
      sanitize
    }).message;

  it('states the unchanged-metrics count when it is greater than one', () => {
    expect(cap(9)).toContain(
      'with its retry condition still unmet, so the run failed. Its metrics were unchanged across the last 9 comparisons. '
    );
  });

  it('states no count for 1, for 0 or when absent', () => {
    for (const message of [cap(1), cap(0), cap()]) {
      expect(message).not.toContain('unchanged');
      expect(message).not.toContain('comparisons');
    }
  });

  it('reports the iteration as "iteration N of CAP", not "after N iterations"', () => {
    expect(cap()).toContain('(iteration 10 of 10)');
    expect(cap()).not.toMatch(/after \d+ iterations/);
  });

  it('says a Resume fails the same way only unless the blocker is resolved first', () => {
    expect(cap()).toContain('unless the blocker is resolved first');
    expect(cap()).not.toMatch(/\b(never|cannot|will not work)\b/i);
  });

  it('offers the hand-finished route by the exact title of the row button', () => {
    expect(cap()).toContain(markCompletedTitle(TITLE, sanitize));
    expect(markCompletedTitle(TITLE, sanitize)).toBe(`Mark '${TITLE}' as completed`);
  });
});

// FR-R5-F19 (spec 278, T19.2, FR-007) — the cap notice names a fresh-budget Restart only when the caller
// says the subject Run exposes that action. The caller derives the flag from the legal-action authority
// (`decidePhaseControl`), so this notice never carries a rule of its own; here the flag is plain input.
describe('failureNotice — the cap notice and Restart (FR-007)', () => {
  const RESTART_SENTENCE = `Restart runs ${PHASE} again from iteration 1 with a fresh iteration budget.`;
  const cap = (extra: { restartExposed?: boolean; recordWritten?: boolean } = {}): string =>
    failureNotice({
      cause: 'cap_exhausted',
      phase: PHASE,
      taskTitle: TITLE,
      iteration: 10,
      iterationCap: 10,
      ...extra,
      sanitize
    }).message;

  it('states the fresh-budget Restart once when the subject Run exposes it', () => {
    const message = cap({ restartExposed: true });
    expect(message).toContain(RESTART_SENTENCE);
    expect(message.split(RESTART_SENTENCE)).toHaveLength(2);
  });

  it('puts the Restart sentence after the Resume advice and before the hand-finished route', () => {
    const message = cap({ restartExposed: true });
    expect(message.indexOf('unless the blocker is resolved first')).toBeLessThan(message.indexOf(RESTART_SENTENCE));
    expect(message.indexOf(RESTART_SENTENCE)).toBeLessThan(message.indexOf(MARK_COMPLETED));
  });

  it('names no Restart when the Run does not expose it', () => {
    expect(cap({ restartExposed: false })).not.toContain('Restart');
  });

  it('is byte-identical to the not-exposed notice when the flag is omitted, so no caller drifts silently', () => {
    expect(cap()).toBe(cap({ restartExposed: false }));
    expect(cap()).not.toContain('Restart');
  });

  it('keeps the record pointer last when both the Restart sentence and a record are present', () => {
    const message = cap({ restartExposed: true, recordWritten: true });
    expect(message.endsWith(SHOW_LAST_ERROR_SENTENCE)).toBe(true);
    expect(message).toContain(RESTART_SENTENCE);
  });

  it('stays one line of single spaces with the Restart sentence present', () => {
    const message = cap({ restartExposed: true });
    expect(message).not.toMatch(/[\r\n\t]/);
    expect(message).not.toMatch(/ {2}/);
  });

  it('can fail: the exposed and not-exposed notices differ by exactly the Restart sentence', () => {
    expect(cap({ restartExposed: true })).not.toBe(cap({ restartExposed: false }));
    expect(cap({ restartExposed: true }).replace(` ${RESTART_SENTENCE}`, '')).toBe(cap({ restartExposed: false }));
  });
});

// FR-R4-F17 (feature 245, contract C4, FR-015, FR-016) — the notice for a loop stopped on unchanged
// judged metrics. It states the stop as a measurement, never as "no progress", and it advises
// resolving the blocker before the Resume it names.
describe('failureNotice — the unchanged-metrics notice (FR-015, FR-016, C4)', () => {
  const stop = (stalledCount?: number): string =>
    failureNotice({
      cause: 'judged_metrics_unchanged',
      phase: PHASE,
      taskTitle: TITLE,
      iteration: 2,
      iterationCap: 10,
      ...(stalledCount === undefined ? {} : { stalledCount }),
      sanitize
    }).message;

  it('says "the last 1 comparison" for a count of 1 (C4.1)', () => {
    expect(stop(1)).toContain('were unchanged across the last 1 comparison, so the run failed');
    expect(stop(1)).not.toContain('1 comparisons');
  });

  it('says "its recent comparisons" when the count is absent, 0, negative or NaN (C4.1)', () => {
    for (const message of [stop(), stop(0), stop(-3), stop(Number.NaN), stop(Number.POSITIVE_INFINITY)]) {
      expect(message).toContain('were unchanged across its recent comparisons, so the run failed');
      expect(message).not.toMatch(/the last \S+ comparison/);
    }
  });

  it('prints the three integers through Math.trunc (C4.5)', () => {
    const message = failureNotice({
      cause: 'judged_metrics_unchanged',
      phase: PHASE,
      taskTitle: TITLE,
      iteration: 3.9,
      iterationCap: 10.2,
      stalledCount: 2.7,
      sanitize
    }).message;
    expect(message).toContain('stopped at iteration 3 of 10 because');
    expect(message).toContain('across the last 2 comparisons');
    expect(message).toContain('again at iteration 3, with');
    expect(message).not.toMatch(/\d\.\d/);
  });

  it('states the operator-facing clauses in the order of D7 (C4.3)', () => {
    const message = stop(2);
    const clauses = [
      `${PHASE} stopped at iteration 2 of 10`,
      'unchanged across the last 2 comparisons',
      'the run failed before reaching its iteration cap',
      'Work the condition does not measure may still have happened.',
      'Resolve what blocks the condition first',
      RESUME,
      'again at iteration 2, with the iterations left up to the cap.',
      MARK_COMPLETED
    ];
    const positions = clauses.map((clause) => message.indexOf(clause));
    for (const [index, position] of positions.entries()) {
      expect(position, clauses[index]).toBeGreaterThanOrEqual(0);
    }
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
  });

  it('never claims that no progress or no work was made, and puts the resolve sentence first (C4.4)', () => {
    for (const message of [stop(1), stop(2), stop(49), stop()]) {
      for (const phrase of ['no progress', 'no work', 'stuck', 'nothing happened']) {
        expect(message.toLowerCase().includes(phrase), phrase).toBe(false);
      }
      expect(message.indexOf('Resolve what blocks the condition first')).toBeGreaterThanOrEqual(0);
      expect(message.indexOf('Resolve what blocks the condition first')).toBeLessThan(
        message.indexOf(RESUME_FAILED_WORKFLOW_TITLE)
      );
    }
  });

  it("sets the status bar's detail to the fixed label (C4.6)", () => {
    const notice = failureNotice({
      cause: 'judged_metrics_unchanged',
      phase: PHASE,
      taskTitle: TITLE,
      iteration: 2,
      iterationCap: 10,
      stalledCount: 2,
      sanitize
    });
    expect(notice.statusDetail).toBe(FAILURE_CAUSE_LABELS.judged_metrics_unchanged);
    expect(notice.statusDetail).toBe('Judged metrics unchanged');
  });
});

describe('failureNotice — interpolated strings are stripped, redacted and cut (FR-013, hard rules 1 and 2)', () => {
  const SECRET = 'sk-ant-' + 'A'.repeat(30);
  const hostile = `\u0007bell ${SECRET} ` + 'x'.repeat(300);

  it('renders a title stripped of control characters, redacted, and cut to 24 code points plus "..."', () => {
    const title = markCompletedTitle(hostile, sanitize);
    expect(title).not.toContain('\u0007');
    expect(title).not.toContain(SECRET);
    expect(title).not.toContain('AAAA');
    expect(title).toBe(`Mark '${Array.from(`bell [REDACTED] ${'x'.repeat(300)}`).slice(0, 24).join('')}...' as completed`);
  });

  it('leaves a title of 24 code points or fewer whole, with no suffix', () => {
    expect(markCompletedTitle('a'.repeat(24), sanitize)).toBe(`Mark '${'a'.repeat(24)}' as completed`);
    expect(markCompletedTitle('a'.repeat(25), sanitize)).toBe(`Mark '${'a'.repeat(24)}...' as completed`);
  });

  it('never splits a surrogate pair when it cuts', () => {
    const astral = '\u{1F600}'.repeat(30);
    const title = markCompletedTitle(astral, sanitize);
    expect(title).toBe(`Mark '${'\u{1F600}'.repeat(24)}...' as completed`);
  });

  it('redacts a secret that straddles the cut before cutting it', () => {
    const straddling = `${'y'.repeat(20)}${SECRET}`;
    const title = markCompletedTitle(straddling, sanitize);
    expect(title).not.toContain('sk-ant');
    expect(title).not.toContain('AAAA');
  });

  it('applies the same cleaning to the phase and the runner kind', () => {
    const phase = failureNotice({ cause: 'phase_failed', phase: `\u0007${SECRET}`, sanitize }).message;
    expect(phase).not.toContain('\u0007');
    expect(phase).not.toContain(SECRET);
    const kind = failureNotice({ cause: 'runner_probe_failed', runnerKind: `\u0007${SECRET}`, sanitize }).message;
    expect(kind).not.toContain('\u0007');
    expect(kind).not.toContain(SECRET);
  });

  it('applies the same cleaning to the unchanged-metrics notice (C4.7, SC-007)', () => {
    const message = failureNotice({
      cause: 'judged_metrics_unchanged',
      phase: `\u0007${SECRET}`,
      taskTitle: hostile,
      iteration: 2,
      iterationCap: 10,
      stalledCount: 2,
      sanitize
    }).message;
    expect(message).not.toContain('\u0007');
    expect(message).not.toContain(SECRET);
    expect(message).not.toContain('AAAA');
    expect(message).toContain('[REDACTED]');
    expect(message).toContain(`Mark '${Array.from(`bell [REDACTED] ${'x'.repeat(300)}`).slice(0, 24).join('')}...' as completed`);
  });

  it('redacts with the host\'s own redaction set when no sanitizer is passed', () => {
    const planted = failureNotice({ cause: 'phase_failed', phase: `x ${SECRET}` }).message;
    expect(planted).not.toContain(SECRET);
    expect(planted).toContain('[REDACTED]');
    expect(markCompletedTitle(SECRET)).not.toContain('AAAA');
  });

  it('takes no field that could carry agent output, a warning, an audit block or a signature (FR-025)', () => {
    const withWarnings = failureNotice({
      cause: 'phase_failed',
      phase: PHASE,
      sanitize,
      // @ts-expect-error the input type has no field for the parser's warnings
      warnings: ['planted-warning-sentinel']
    });
    expect(withWarnings.message).not.toContain('planted-warning-sentinel');

    const withSignature = failureNotice({
      cause: 'fatal_signature',
      phase: PHASE,
      sanitize,
      // @ts-expect-error nor for the fatal signature's text
      fatalCause: 'fatal-signature:planted-signature-sentinel'
    });
    expect(withSignature.message).not.toContain('planted-signature-sentinel');

    const withMetrics = failureNotice({
      cause: 'judged_metrics_unchanged',
      phase: PHASE,
      taskTitle: TITLE,
      iteration: 2,
      iterationCap: 10,
      stalledCount: 2,
      sanitize,
      // @ts-expect-error nor for the judged metrics, whose names and values stay out of the notice
      metrics: { planted_metric_sentinel: 41 }
    });
    expect(withMetrics.message).not.toContain('planted_metric_sentinel');
    expect(withMetrics.message).not.toContain('41');
  });
});

describe('the titles the notices name are pinned to their sources (FR-013)', () => {
  const repoRoot = resolve(__dirname, '../../..');

  it('RESUME_FAILED_WORKFLOW_TITLE equals the manifest title of schegent.resume', () => {
    const manifest = JSON.parse(readFileSync(resolve(repoRoot, 'package.json'), 'utf8')) as {
      contributes: { commands: Array<{ command: string; title: string }> };
    };
    const title = manifest.contributes.commands.find((entry) => entry.command === 'schegent.resume')?.title;
    expect(RESUME_FAILED_WORKFLOW_TITLE).toBe(title);
  });

  it("ROW_TITLE_HINT_LENGTH and the '...' suffix match QueueItemActions.svelte's labelHint", () => {
    const source = readFileSync(
      resolve(repoRoot, 'webview-ui/src/components/QueueItemActions.svelte'),
      'utf8'
    );
    const expression = /const labelHint = \$derived\(\s*item\.label\.length > (\d+) \? `\$\{item\.label\.slice\(0, (\d+)\)\}(\.\.\.)` : item\.label\s*\);/.exec(
      source
    );
    expect(expression, 'the labelHint expression changed; update failure-notice.ts and this pin').not.toBeNull();
    const [, comparedAt, slicedAt, suffix] = expression ?? [];
    expect(Number(comparedAt)).toBe(ROW_TITLE_HINT_LENGTH);
    expect(Number(slicedAt)).toBe(ROW_TITLE_HINT_LENGTH);
    expect(suffix).toBe('...');
    expect(markCompletedTitle('z'.repeat(ROW_TITLE_HINT_LENGTH + 1), sanitize)).toContain(
      `${'z'.repeat(ROW_TITLE_HINT_LENGTH)}${suffix}`
    );
  });
});

// FR-R4-F15 (feature 243, contract C6.5, C7.12, D13) — the two notices that used to say nothing about
// what was open now point at "Show last error", but only when a failure record was actually written.
describe('failureNotice — the retained-diagnostics sentence (FR-022, D13)', () => {
  const SHOW_LAST_ERROR = '"Show last error" lists what was open.';
  const POINTED = ['cap_exhausted', 'last_phase_issues_remain', 'judged_metrics_unchanged'] as const;
  const inputFor = (cause: (typeof POINTED)[number], recordWritten?: boolean): FailureNoticeInput =>
    ({ ...ROWS[cause].input, ...(recordWritten === undefined ? {} : { recordWritten }) }) as FailureNoticeInput;

  for (const cause of POINTED) {
    describe(cause, () => {
      const base = ROWS[cause].expected;

      it('appends the sentence once, after a single space, when the record was written', () => {
        const message = failureNotice(inputFor(cause, true)).message;
        expect(message).toBe(`${base} ${SHOW_LAST_ERROR}`);
        expect(message.split(SHOW_LAST_ERROR)).toHaveLength(2);
        expect(message).not.toMatch(/[\n\r]| {2}/);
      });

      it('is byte-identical to the feature 242 text when no record was written', () => {
        expect(failureNotice(inputFor(cause, false)).message).toBe(base);
      });

      it('is byte-identical to the feature 242 text when the input says nothing about a record', () => {
        expect(failureNotice(inputFor(cause)).message).toBe(base);
      });

      it('keeps the status bar detail as the cause label, whatever the record', () => {
        for (const recordWritten of [true, false, undefined]) {
          expect(failureNotice(inputFor(cause, recordWritten)).statusDetail).toBe(FAILURE_CAUSE_LABELS[cause]);
        }
      });

      it('still states the outcome before the first action title, and ends on the new sentence', () => {
        const message = failureNotice(inputFor(cause, true)).message;
        expect(message.indexOf(ROWS[cause].outcome)).toBeLessThan(message.indexOf(RESUME_FAILED_WORKFLOW_TITLE));
        expect(message.endsWith(SHOW_LAST_ERROR)).toBe(true);
      });
    });
  }

  it('gives no other cause the sentence, even if a caller passes the field anyway', () => {
    for (const [cause, row] of Object.entries(ROWS)) {
      if (
        cause === 'cap_exhausted' ||
        cause === 'last_phase_issues_remain' ||
        cause === 'judged_metrics_unchanged'
      ) {
        continue;
      }
      const message = failureNotice({ ...row.input, recordWritten: true } as unknown as FailureNoticeInput).message;
      expect(message, cause).toBe(row.expected);
    }
  });
});

// 250 BUG-001 (FR-017, US4-11, SC-009 (a) and (e); contract O7) — the run-start notice under a history
// loss. The gate stays fail-closed; the notice now names the reason code and the one command that is the
// way back in the current state: the in-place re-anchor while any `audit.log*` is present, the reset when
// none is. It gives no reload advice, because a reload changes nothing. Every other cause, `chain-broken`
// included, and a notice built with no audit facts at all, keep feature 242's text byte for byte.
describe('failureNotice — the audit notice under a history loss (250 BUG-001, contract O7)', () => {
  const TODAY = ROWS.audit_evidence_unavailable.expected;
  const loss = (auditCause: HistoryLossCode, chainFilesPresent?: boolean): string =>
    failureNotice({
      cause: 'audit_evidence_unavailable',
      auditCause,
      ...(chainFilesPresent === undefined ? {} : { chainFilesPresent })
    }).message;

  it('names history-shorter and the re-anchor while chain files are present, with no reload advice', () => {
    const message = loss(HISTORY_SHORTER_CAUSE, true);
    expect(message).toContain(HISTORY_SHORTER_CAUSE);
    expect(message).toContain(`"${REANCHOR_AUDIT_CHECKPOINT_COMMAND.title}"`);
    expect(message).not.toContain(RESET_AUDIT_CHECKPOINT_COMMAND.title);
    expect(message).not.toMatch(/reload/i);
  });

  it('names history-missing and the reset when no chain file is present, with no reload advice', () => {
    const message = loss(HISTORY_MISSING_CAUSE, false);
    expect(message).toContain(HISTORY_MISSING_CAUSE);
    expect(message).toContain(`"${RESET_AUDIT_CHECKPOINT_COMMAND.title}"`);
    expect(message).not.toContain(REANCHOR_AUDIT_CHECKPOINT_COMMAND.title);
    expect(message).not.toMatch(/reload/i);
  });

  it('picks the command by whether chain files are present, and by the code only when that is unknown', () => {
    expect(loss(HISTORY_SHORTER_CAUSE, false)).toContain(RESET_AUDIT_CHECKPOINT_COMMAND.title);
    expect(loss(HISTORY_MISSING_CAUSE, true)).toContain(REANCHOR_AUDIT_CHECKPOINT_COMMAND.title);
    expect(loss(HISTORY_SHORTER_CAUSE)).toContain(REANCHOR_AUDIT_CHECKPOINT_COMMAND.title);
    expect(loss(HISTORY_MISSING_CAUSE)).toContain(RESET_AUDIT_CHECKPOINT_COMMAND.title);
  });

  it('states the outcome first, stays one line, and names no action that does not exist', () => {
    for (const message of [loss(HISTORY_SHORTER_CAUSE, true), loss(HISTORY_MISSING_CAUSE, false)]) {
      expect(message.startsWith('Schegent: execution stopped')).toBe(true);
      expect(message).not.toMatch(/[\n\r]| {2}/);
      for (const fragment of FORBIDDEN_FRAGMENTS) expect(message.includes(fragment), fragment).toBe(false);
    }
  });

  it("keeps today's text for every other cause, chain-broken included, and when nothing is known", () => {
    expect(failureNotice({ cause: 'audit_evidence_unavailable' }).message).toBe(TODAY);
    expect(failureNotice({ cause: 'audit_evidence_unavailable', chainFilesPresent: true }).message).toBe(TODAY);
    expect(failureNotice({ cause: 'audit_evidence_unavailable', chainFilesPresent: false }).message).toBe(TODAY);
    const chainBroken = failureNotice({
      cause: 'audit_evidence_unavailable',
      // @ts-expect-error the audit cause is closed to the two loss codes; chain-broken keeps today's text
      auditCause: 'chain-broken',
      chainFilesPresent: true
    });
    expect(chainBroken.message).toBe(TODAY);
    expect(failureNotice({ cause: 'audit_evidence_unavailable', auditCause: HISTORY_SHORTER_CAUSE }).statusDetail).toBe(
      FAILURE_CAUSE_LABELS.audit_evidence_unavailable
    );
  });

  it('lossRecoveryCommand picks the re-anchor while chain files are present and the reset when none is', () => {
    expect(lossRecoveryCommand(true)).toBe(REANCHOR_AUDIT_CHECKPOINT_COMMAND);
    expect(lossRecoveryCommand(false)).toBe(RESET_AUDIT_CHECKPOINT_COMMAND);
  });

  it('both command titles equal their manifest titles', () => {
    const manifest = JSON.parse(readFileSync(resolve(__dirname, '../../..', 'package.json'), 'utf8')) as {
      contributes: { commands: Array<{ command: string; title: string }> };
    };
    for (const command of [RESET_AUDIT_CHECKPOINT_COMMAND, REANCHOR_AUDIT_CHECKPOINT_COMMAND]) {
      const entry = manifest.contributes.commands.find((candidate) => candidate.command === command.id);
      expect(entry?.title, command.id).toBe(command.title);
    }
  });
});
