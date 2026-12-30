// FR-R5-F32 (F32-T04, F32-T05, F32-T06, F32-T07) — Component tests for CandidateBlockInspector.

import { cleanup, fireEvent, render } from '@testing-library/svelte';
import { tick } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ContinueWorkflowResult, ControlCommandEnvelope } from '../../../lib/messages';
import type { ControlProjection } from '../../../lib/snapshot-types';
import {
  buildCandidateBlockStateFixture,
  CANDIDATE_BLOCK_FRAME_STATES
} from '../../../../../tests/helpers/workflow-control-fixture';
import {
  formatControlTimestamp,
  formatEffectCertaintyLabel,
  formatRecoveryCoverageLabel
} from '../candidate-block-inspector-format';

const sendControlSpy = vi.fn<
  (command: ControlCommandEnvelope) => Promise<ContinueWorkflowResult>
>();

vi.mock('../../../lib/workflow-run-ipc', () => ({
  sendWorkflowControlCommand: (command: ControlCommandEnvelope) => sendControlSpy(command)
}));

import CandidateBlockInspector from '../CandidateBlockInspector.svelte';

beforeEach(() => {
  sendControlSpy.mockReset();
  sendControlSpy.mockResolvedValue({
    outcome: 'control-acknowledged',
    acknowledgement: {
      version: 1,
      commandId: 'cmd-1',
      outcome: 'accepted',
      generation: 2
    }
  });
});

afterEach(() => {
  cleanup();
});

describe('CandidateBlockInspector — 10 frame states & candidate identity (F32-T04)', () => {
  it('renders all 10 candidate-block frame states from buildCandidateBlockStateFixture', () => {
    for (const state of CANDIDATE_BLOCK_FRAME_STATES) {
      const fixture = buildCandidateBlockStateFixture(state);
      const { getByTestId, unmount } = render(CandidateBlockInspector, {
        props: { projection: fixture }
      });

      expect(getByTestId('candidate-block-inspector').getAttribute('data-frame-state')).toBe(
        state
      );
      expect(getByTestId('candidate-block-inspector-state').textContent.trim()).toBe(state);
      unmount();
    }
  });

  it('distinguishes two candidates sharing the same backend by their Phase identity, quota identity, and attempts vs enclosing business iteration', () => {
    const projection = buildCandidateBlockStateFixture('waiting-availability', {
      attemptsUsed: 3,
      maxDispatches: 12,
      rootDispatchesUsed: 7,
      rootMaxDispatches: 100,
      enclosingIteration: 2,
      enclosingMaxIterations: 5,
      candidates: [
        {
          candidateId: 'cand-claude-fast',
          nodeId: 'node-claude-fast',
          backend: 'claude',
          priority: 1,
          authoredOrder: 0,
          attemptsUsed: 2,
          maxAttempts: 3,
          eligibility: 'eligible',
          policyExcluded: false,
          availabilityStatus: 'rate-limited',
          availabilitySource: 'settlement-evidence',
          fresh: true,
          quotaIdentity: 'claude:shared-team',
          permitWaitPosition: 1,
          phaseId: 'phase-fast-triage',
          phaseName: 'Fast Triage',
          instructionSummary: 'Run quick root-cause triage.',
          operatorKind: 'structured-result'
        },
        {
          candidateId: 'cand-claude-deep',
          nodeId: 'node-claude-deep',
          backend: 'claude',
          priority: 2,
          authoredOrder: 1,
          attemptsUsed: 1,
          maxAttempts: 4,
          eligibility: 'retired',
          retirementReason: 'attempts-exhausted',
          policyExcluded: true,
          availabilityStatus: 'quota-exhausted',
          availabilitySource: 'ping-probe',
          fresh: false,
          quotaIdentity: 'claude:shared-team',
          permitWaitPosition: 2,
          phaseId: 'phase-deep-audit',
          phaseName: 'Deep Audit',
          instructionSummary: 'Perform exhaustive architectural audit.',
          operatorKind: 'diagnostic-result'
        }
      ]
    });

    const { getByTestId } = render(CandidateBlockInspector, {
      props: { projection }
    });

    expect(getByTestId('candidate-block-inspector-block-dispatches').textContent).toContain(
      '3 / 12'
    );
    expect(getByTestId('candidate-block-inspector-root-dispatches').textContent).toContain(
      '7 / 100'
    );
    expect(getByTestId('candidate-block-inspector-enclosing-iteration').textContent).toContain(
      '2 / 5'
    );

    expect(
      getByTestId('candidate-inspector-phase-identity-cand-claude-fast').textContent
    ).toContain('Fast Triage');
    expect(
      getByTestId('candidate-inspector-phase-identity-cand-claude-fast').textContent
    ).toContain('structured-result');
    expect(
      getByTestId('candidate-inspector-phase-identity-cand-claude-deep').textContent
    ).toContain('Deep Audit');
    expect(
      getByTestId('candidate-inspector-phase-identity-cand-claude-deep').textContent
    ).toContain('diagnostic-result');

    expect(getByTestId('candidate-inspector-attempts-cand-claude-fast').textContent).toContain(
      '2 / 3 (1 remaining)'
    );
    expect(getByTestId('candidate-inspector-status-cand-claude-deep').textContent).toContain(
      'retired'
    );
    expect(getByTestId('candidate-inspector-status-cand-claude-deep').textContent).toContain(
      'Excluded by operator policy'
    );
    expect(getByTestId('candidate-inspector-quota-cand-claude-fast').textContent).toContain(
      'claude:shared-team'
    );
    expect(getByTestId('candidate-inspector-quota-cand-claude-fast').textContent).toContain(
      'wait position #1'
    );
  });

  it('formats reset/deadline timestamps in UTC and Asia/Ho_Chi_Minh with explicit day-rollover display', () => {
    // Reference: 2026-04-15T16:00:00Z (which is 2026-04-15 23:00:00 in Asia/Ho_Chi_Minh)
    const refMs = Date.parse('2026-04-15T16:00:00.000Z');
    // Target: 2026-04-15T18:30:00Z (same day in UTC, next day 2026-04-16 01:30:00 in Asia/Ho_Chi_Minh)
    const targetMs = Date.parse('2026-04-15T18:30:00.000Z');

    const utcFormatted = formatControlTimestamp(targetMs, {
      timeZone: 'UTC',
      referenceTimeMs: refMs
    });
    expect(utcFormatted).toContain('2026-04-15');
    expect(utcFormatted).toContain('18:30:00');
    expect(utcFormatted).not.toContain('day rollover');

    const hcmFormatted = formatControlTimestamp(targetMs, {
      timeZone: 'Asia/Ho_Chi_Minh',
      referenceTimeMs: refMs
    });
    expect(hcmFormatted).toContain('2026-04-16');
    expect(hcmFormatted).toContain('01:30:00');
    expect(hcmFormatted).toContain('day rollover');
  });
});

describe('CandidateBlockInspector — recovery coverage, effect certainty & spend honesty (F32-T05)', () => {
  it('never defaults missing recovery coverage to complete or missing effect certainty to safe', () => {
    expect(formatRecoveryCoverageLabel(undefined)).toBe('Not recorded (unavailable)');
    expect(formatEffectCertaintyLabel(undefined)).toBe('Not recorded (unknown)');

    const minimal = buildCandidateBlockStateFixture('executing');
    const { getByTestId } = render(CandidateBlockInspector, {
      props: { projection: minimal }
    });

    expect(getByTestId('candidate-block-inspector-recovery-coverage').textContent).toBe(
      'Not recorded (unavailable)'
    );
    expect(getByTestId('candidate-block-inspector-effect-certainty').textContent).toBe(
      'Not recorded (unknown)'
    );
  });

  it('renders partial recovery coverage with manifest truncation, uncertain effect, strict-usd spend quality, overshoot notes, durable notices, and evidence refs', () => {
    const rich: ControlProjection = buildCandidateBlockStateFixture('intervention-required', {
      recoveryCoverage: 'partial',
      manifestTruncated: true,
      preexistingDirtyCount: 4,
      effectCertainty: 'uncertain',
      spendMode: 'strict-usd',
      spendEnforcementQuality: 'estimated',
      verifiedMicrousd: 120000,
      estimatedMicrousd: 185000,
      unpricedAttemptCount: 1,
      maxMicrousd: 250000,
      activeAttemptOvershootNote:
        'Active attempt #2 exceeded soft estimate by $0.0150 before settlement.',
      durableNotices: [
        'Candidate cand-primary hit rate-limit HTTP 429; waiting for reset.',
        'Workspace snapshot restored with 4 preexisting dirty paths preserved.'
      ],
      evidenceRefs: ['ev-ledger-001', 'ev-handover-002']
    });

    const { getByTestId } = render(CandidateBlockInspector, {
      props: { projection: rich }
    });

    expect(getByTestId('candidate-block-inspector-recovery-coverage').textContent).toContain(
      'partial (manifest truncated, 4 preexisting dirty path(s) preserved)'
    );
    expect(getByTestId('candidate-block-inspector-effect-certainty').textContent).toBe(
      'uncertain'
    );
    expect(getByTestId('candidate-block-inspector-spend-mode').textContent).toBe('strict-usd');
    expect(getByTestId('candidate-block-inspector-spend-quality').textContent).toBe('estimated');
    expect(getByTestId('candidate-block-inspector-spend-summary').textContent).toContain(
      'Unpriced attempts: 1'
    );
    expect(getByTestId('candidate-block-inspector-overshoot-note').textContent).toContain(
      'exceeded soft estimate'
    );
    expect(getByTestId('candidate-block-inspector-durable-notices').textContent).toContain(
      'Workspace snapshot restored'
    );
    expect(getByTestId('candidate-block-inspector-evidence-refs').textContent).toContain(
      'ev-ledger-001'
    );
  });

  it('shows Unavailable for verified, estimated, and unpriced spend totals when unrecorded (M101)', () => {
    const unrecorded: ControlProjection = buildCandidateBlockStateFixture('executing', {
      spendEnforcementQuality: 'unavailable',
      verifiedMicrousd: undefined,
      estimatedMicrousd: undefined,
      unpricedAttemptCount: undefined
    });
    const { getByTestId } = render(CandidateBlockInspector, {
      props: { projection: unrecorded }
    });
    expect(getByTestId('candidate-block-inspector-spend-quality').textContent).toBe('unavailable');
    expect(getByTestId('candidate-block-inspector-spend-summary').textContent).toMatch(
      /Unavailable[\s\S]*Unavailable[\s\S]*Unavailable/
    );
  });
});

describe('CandidateBlockInspector — legal operator controls & stale-generation protection (F32-T06)', () => {
  it('separates renew-monitoring from resume when monitoring-expired and displays refusal reason on disabled resume', async () => {
    const expired = buildCandidateBlockStateFixture('monitoring-expired', {
      generation: 5
    });
    const { getByTestId } = render(CandidateBlockInspector, {
      props: { projection: expired }
    });

    const renewBtn = getByTestId('candidate-control-action-renew-monitoring') as HTMLButtonElement;
    const resumeBtn = getByTestId('candidate-control-action-resume') as HTMLButtonElement;

    expect(renewBtn.disabled).toBe(false);
    expect(resumeBtn.disabled).toBe(true);
    expect(getByTestId('candidate-control-reason-resume').textContent).toBe('monitoring-expired');

    await fireEvent.click(renewBtn);
    await tick();
    await tick();

    expect(sendControlSpy).toHaveBeenCalledTimes(1);
    expect(sendControlSpy.mock.calls[0][0].commandId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
    );
    expect(sendControlSpy.mock.calls[0][0]).toMatchObject({
      version: 1,
      expectedGeneration: 5,
      action: { kind: 'renew-monitoring' }
    });
    expect(getByTestId('candidate-control-feedback').textContent).toContain(
      'Accepted renew-monitoring'
    );
  });

  it('correlates stale-generation refusals to the initiating subject and rejects older generation updates', async () => {
    sendControlSpy.mockResolvedValueOnce({
      outcome: 'control-acknowledged',
      acknowledgement: {
        version: 1,
        commandId: 'cmd-stale',
        outcome: 'refused',
        generation: 9,
        reason: 'stale-generation'
      }
    });

    const waiting = buildCandidateBlockStateFixture('waiting-availability', {
      generation: 4
    });
    const { getByTestId } = render(CandidateBlockInspector, {
      props: { projection: waiting }
    });

    await fireEvent.click(getByTestId('candidate-control-action-check-now'));
    await tick();
    await tick();

    const feedback = getByTestId('candidate-control-feedback');
    expect(feedback.getAttribute('data-feedback-kind')).toBe('refused');
    expect(feedback.getAttribute('data-subject-invocation-id')).toBe(waiting.invocationId);
    expect(feedback.textContent).toContain('stale-generation');

    // Subsequent click on the still-stale generation 4 is blocked client-side before sending
    await fireEvent.click(getByTestId('candidate-control-action-check-now'));
    await tick();
    expect(sendControlSpy).toHaveBeenCalledTimes(1);
    expect(getByTestId('candidate-control-feedback').textContent).toContain(
      'generation 4 is older than current generation 9'
    );
  });
});

// Finding 231 of the webview port review. The inspector sits on the Run page, inside the
// dashboard's `.sg` root and outside the Builder's `.pb` scope, so its selects take
// sg-core's field and form control, the only ones styled there, and its words follow the
// redesign's sentence case.
describe('CandidateBlockInspector — on the Run page', () => {
  function renderWithEvidence() {
    return render(CandidateBlockInspector, {
      props: {
        projection: buildCandidateBlockStateFixture('waiting-availability', {
          evidenceRefs: ['evidence-1']
        })
      }
    });
  }

  it('names the block and labels its parts in sentence case', () => {
    const inspector = renderWithEvidence().getByTestId('candidate-block-inspector');
    expect(inspector.querySelector('h4')?.textContent).toBe('Candidate block');
    expect(inspector.getAttribute('aria-label')).toBe('Candidate block run inspector');
    const labels = [...inspector.querySelectorAll('.cb-card-label, .field > span')].map(
      (label) => label.textContent.trim()
    );
    expect(labels).toEqual([
      'Workspace recovery coverage',
      'Effect certainty',
      'Spend mode & quality',
      'Evidence references:',
      'Target candidate',
      'Availability policy',
      'Allowed candidates:'
    ]);
  });

  it('names its actions in sentence case', () => {
    const buttons = renderWithEvidence()
      .getByTestId('candidate-control-action-buttons')
      .querySelectorAll('button');
    expect([...buttons].map((button) => button.textContent.trim())).toEqual([
      'Check readiness now',
      'Counted try now',
      'Select candidate (next admission)',
      'Apply policy',
      'Apply candidate subset',
      'Renew monitoring window',
      'Pause block',
      'Resume block',
      'Cancel block'
    ]);
  });

  it('draws its two selects as the shared form control inside a field', () => {
    const { getByTestId } = renderWithEvidence();
    for (const testId of ['candidate-control-target-select', 'candidate-control-policy-select']) {
      const select = getByTestId(testId);
      expect(select.classList.contains('input')).toBe(true);
      expect(select.classList.contains('select-input')).toBe(false);
      expect(select.closest('label')?.classList.contains('field')).toBe(true);
    }
  });
});

describe('Round 10 H10 — unsent policy and candidate-subset choices survive ticks and target changes', () => {
  function twoCandidateProjection(overrides: Partial<ControlProjection> = {}): ControlProjection {
    return buildCandidateBlockStateFixture('waiting-availability', {
      invocationId: 'inv-1',
      generation: 2,
      availabilityPolicy: 'first-ready',
      selectedCandidateId: 'cand-1',
      candidates: [
        {
          candidateId: 'cand-1',
          nodeId: 'node-1',
          backend: 'claude',
          priority: 1,
          authoredOrder: 0,
          attemptsUsed: 0,
          maxAttempts: 3,
          eligibility: 'eligible',
          policyExcluded: false,
          availabilityStatus: 'ready',
          availabilitySource: 'ping-probe',
          fresh: true
        },
        {
          candidateId: 'cand-2',
          nodeId: 'node-2',
          backend: 'codex',
          priority: 2,
          authoredOrder: 1,
          attemptsUsed: 0,
          maxAttempts: 3,
          eligibility: 'eligible',
          policyExcluded: false,
          availabilityStatus: 'ready',
          availabilitySource: 'ping-probe',
          fresh: true
        }
      ],
      ...overrides
    });
  }

  it('keeps an unsent availabilityPolicy choice when target candidate changes or a new snapshot arrives', async () => {
    const { getByTestId, rerender } = render(CandidateBlockInspector, {
      props: { projection: twoCandidateProjection() }
    });
    const policySelect = getByTestId('candidate-control-policy-select') as HTMLSelectElement;
    const targetSelect = getByTestId('candidate-control-target-select') as HTMLSelectElement;

    await fireEvent.change(policySelect, { target: { value: 'wait-for-selected' } });
    expect(policySelect.value).toBe('wait-for-selected');

    // Changing target candidate must not wipe unsent policy.
    await fireEvent.change(targetSelect, { target: { value: 'cand-2' } });
    await tick();
    expect(policySelect.value).toBe('wait-for-selected');

    // New snapshot generation with unchanged host policy must not wipe unsent policy.
    await rerender({ projection: twoCandidateProjection({ generation: 3 }) });
    await tick();
    expect(policySelect.value).toBe('wait-for-selected');
  });

  it('keeps an unsent candidate-subset untick when target candidate changes or a new snapshot arrives', async () => {
    const { getByTestId, rerender } = render(CandidateBlockInspector, {
      props: { projection: twoCandidateProjection() }
    });
    const check2 = getByTestId('candidate-control-allow-checkbox-cand-2') as HTMLInputElement;
    const targetSelect = getByTestId('candidate-control-target-select') as HTMLSelectElement;

    expect(check2.checked).toBe(true);
    await fireEvent.click(check2);
    expect(check2.checked).toBe(false);

    await fireEvent.change(targetSelect, { target: { value: 'cand-2' } });
    await tick();
    expect(check2.checked).toBe(false);

    await rerender({ projection: twoCandidateProjection({ generation: 3 }) });
    await tick();
    expect(check2.checked).toBe(false);
  });

  it('reseeds policy independently when host policy changes without wiping unsent candidate ticks', async () => {
    const { getByTestId, rerender } = render(CandidateBlockInspector, {
      props: { projection: twoCandidateProjection() }
    });
    const policySelect = getByTestId('candidate-control-policy-select') as HTMLSelectElement;
    const check2 = getByTestId('candidate-control-allow-checkbox-cand-2') as HTMLInputElement;

    await fireEvent.click(check2);
    expect(check2.checked).toBe(false);

    await rerender({
      projection: twoCandidateProjection({ generation: 3, availabilityPolicy: 'wait-for-selected' })
    });
    await tick();
    expect(policySelect.value).toBe('wait-for-selected');
    expect(check2.checked).toBe(false);
  });

  it('resets highestObservedGeneration and local controls when switching to a different invocation subject', async () => {
    const { getByTestId, rerender } = render(CandidateBlockInspector, {
      props: { projection: twoCandidateProjection({ invocationId: 'inv-high', generation: 9 }) }
    });
    await fireEvent.change(getByTestId('candidate-control-policy-select'), {
      target: { value: 'wait-for-selected' }
    });

    // Switch to a different invocation with lower generation (1) -> must not reject as stale.
    await rerender({
      projection: twoCandidateProjection({
        invocationId: 'inv-other',
        generation: 1,
        availabilityPolicy: 'first-ready'
      })
    });
    await tick();
    expect((getByTestId('candidate-control-policy-select') as HTMLSelectElement).value).toBe(
      'first-ready'
    );
    await fireEvent.click(getByTestId('candidate-control-action-set-policy'));
    expect(sendControlSpy).toHaveBeenCalledTimes(1);
    expect(sendControlSpy.mock.calls[0]![0].invocationId).toBe('inv-other');
    expect(sendControlSpy.mock.calls[0]![0].expectedGeneration).toBe(1);
  });

  it('evaluates Counted try now per selected candidate slot (Feature 350 S02)', async () => {
    const base = twoCandidateProjection();
    const withPerCandidateTryNow: ControlProjection = {
      ...base,
      candidates: [
        {
          ...base.candidates![0]!,
          allowUnverifiedTrial: false,
          tryNowAllowed: false,
          tryNowRefusalReason: 'candidate-ineligible'
        },
        {
          ...base.candidates![1]!,
          allowUnverifiedTrial: true,
          tryNowAllowed: true
        }
      ],
      legalActions: base.legalActions.map((a) =>
        a.kind === 'try-now'
          ? { kind: 'try-now', allowed: false, reason: 'candidate-ineligible' }
          : a
      )
    };
    const { getByTestId } = render(CandidateBlockInspector, {
      props: { projection: withPerCandidateTryNow }
    });
    const tryNowBtn = getByTestId('candidate-control-action-try-now') as HTMLButtonElement;
    // Slot 0 (cand-1) is selected by default -> disabled with candidate-ineligible
    expect(tryNowBtn.disabled).toBe(true);
    expect(getByTestId('candidate-control-reason-try-now').textContent).toBe('candidate-ineligible');

    // Switch target candidate to slot 1 (cand-2) -> Counted try now becomes enabled and dispatches for cand-2!
    await fireEvent.change(getByTestId('candidate-control-target-select'), {
      target: { value: 'cand-2' }
    });
    await tick();
    expect(tryNowBtn.disabled).toBe(false);
    await fireEvent.click(tryNowBtn);
    await tick();
    expect(sendControlSpy).toHaveBeenCalledTimes(1);
    expect(sendControlSpy.mock.calls[0]![0].action).toEqual({
      kind: 'try-now',
      candidateId: 'cand-2'
    });
  });

  it('requires explicit Hard Rule 30 stop confirmation before releasing held-uncertain permits (Feature 351 S03)', async () => {
    const withUncertain: ControlProjection = {
      ...twoCandidateProjection({
        state: 'intervention-required',
        resultReason: 'recovery-uncertain-effect'
      }),
      uncertainPermits: [
        {
          permitId: 'permit:att-uncertain-1',
          attemptId: 'att-uncertain-1',
          quotaIds: ['claude/default'],
          uncertainReason: 'recovery-uncertain-effect'
        }
      ]
    };

    const { getByTestId } = render(CandidateBlockInspector, {
      props: { projection: withUncertain }
    });

    expect(getByTestId('candidate-block-uncertain-permits-banner')).toBeTruthy();
    const releaseBtn = getByTestId('release-uncertain-permit-btn-permit:att-uncertain-1') as HTMLButtonElement;
    const confirmCheckbox = getByTestId('uncertain-permit-confirm-checkbox') as HTMLInputElement;

    // Disabled until operator explicitly confirms process stopped
    expect(confirmCheckbox.checked).toBe(false);
    expect(releaseBtn.disabled).toBe(true);

    await fireEvent.click(confirmCheckbox);
    await tick();
    expect(releaseBtn.disabled).toBe(false);

    await fireEvent.click(releaseBtn);
    await tick();
    expect(sendControlSpy).toHaveBeenCalledTimes(1);
    expect(sendControlSpy.mock.calls[0]![0].action).toEqual({
      kind: 'release-uncertain-permit',
      permitId: 'permit:att-uncertain-1',
      confirmedProcessStopped: true
    });
    // S03 / Hard Rule 30: confirmation checkbox must reset immediately after release.
    expect(confirmCheckbox.checked).toBe(false);
    expect(releaseBtn.disabled).toBe(true);
  });
});
