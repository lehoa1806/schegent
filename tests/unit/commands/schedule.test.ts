// Feature 285 (OD-2, US3, FR-009, D7) & Feature 348 (`FR-R10-08` `S05`, `O13`) —
// `schegent.schedule` opens no Pipeline picker and refuses legacy `pipelineId` enqueues.

import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  quickPickCalls: 0,
  inputBoxCalls: 0,
  executed: [] as string[],
  revealFails: false
}));

vi.mock('vscode', () => ({
  window: {
    showQuickPick: async () => {
      mocks.quickPickCalls += 1;
      return undefined;
    },
    showInputBox: async () => {
      mocks.inputBoxCalls += 1;
      return 'A feature to schedule';
    }
  },
  commands: {
    executeCommand: async (command: string) => {
      mocks.executed.push(command);
      if (mocks.revealFails) throw new Error('view container is not registered');
      return undefined;
    }
  }
}));

import {
  SCHEDULE_FAILED_TOAST,
  SCHEDULE_LEGACY_PIPELINE_RETIRED_TOAST,
  SCHEDULE_NEEDS_A_WORKFLOW_GUIDANCE,
  runSchedule
} from '../../../src/commands/schedule';
import { SanitizedLogger } from '../../../src/lib/logger';

const SCHEGENT_VIEW = 'workbench.view.extension.schegent';

function makeCtx() {
  const scheduleOrEnqueue = vi.fn(async (_request: { pipelineId: string | null }) => ({
    outcome: 'enqueued',
    queueItemId: 'q-1'
  }));
  const notifier = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const ctx = {
    guardedRunService: { scheduleOrEnqueue },
    notifier,
    logger: new SanitizedLogger()
  } as unknown as Parameters<typeof runSchedule>[1];
  return { ctx, scheduleOrEnqueue, notifier };
}

beforeEach(() => {
  mocks.quickPickCalls = 0;
  mocks.inputBoxCalls = 0;
  mocks.executed.length = 0;
  mocks.revealFails = false;
  vi.spyOn(SanitizedLogger.prototype, 'error').mockImplementation(() => undefined);
});

describe('Feature 285 (FR-009) — schegent.schedule with no pipelineId', () => {
  for (const [name, args] of [
    ['no arguments', undefined],
    ['a description and no pipelineId', { description: 'a feature to schedule' }],
    ['an empty pipelineId', { description: 'a feature to schedule', pipelineId: '' }]
  ] as const) {
    it(`shows the guidance, reveals the Schegent view and enqueues nothing, given ${name}`, async () => {
      const { ctx, scheduleOrEnqueue, notifier } = makeCtx();

      await runSchedule(args, ctx);

      expect(mocks.quickPickCalls).toBe(0);
      expect(mocks.inputBoxCalls).toBe(0);
      expect(scheduleOrEnqueue).not.toHaveBeenCalled();
      expect(mocks.executed).toEqual([SCHEGENT_VIEW]);
      expect(notifier.info).toHaveBeenCalledTimes(1);
      expect(notifier.info).toHaveBeenCalledWith(SCHEDULE_NEEDS_A_WORKFLOW_GUIDANCE);
      expect(notifier.warn).not.toHaveBeenCalled();
      expect(notifier.error).not.toHaveBeenCalled();
    });
  }

  it('still shows the guidance when the view reveal fails, and logs the failure', async () => {
    const { ctx, scheduleOrEnqueue, notifier } = makeCtx();
    const warnLog = vi.spyOn(ctx.logger, 'warn');
    mocks.revealFails = true;

    await runSchedule(undefined, ctx);

    expect(notifier.info).toHaveBeenCalledTimes(1);
    expect(notifier.info).toHaveBeenCalledWith(SCHEDULE_NEEDS_A_WORKFLOW_GUIDANCE);
    expect(notifier.error).not.toHaveBeenCalled();
    expect(scheduleOrEnqueue).not.toHaveBeenCalled();
    expect(warnLog).toHaveBeenCalledWith(
      'schedule: the Schegent view could not be revealed',
      expect.objectContaining({
        error: expect.stringContaining('view container is not registered')
      })
    );
  });

  it('words the guidance as fixed text naming the composer, not a Pipeline picker', () => {
    expect(SCHEDULE_NEEDS_A_WORKFLOW_GUIDANCE).toBe(
      'Schegent: add work from a Queue in the Schegent view. Select Add work, then choose a Workflow.'
    );
  });
});

describe('Feature 348 S05 — schegent.schedule refuses explicit legacy pipelineId', () => {
  it('warns with retirement guidance, reveals the Schegent view, and enqueues nothing', async () => {
    const { ctx, scheduleOrEnqueue, notifier } = makeCtx();

    const result = await runSchedule(
      { description: 'a feature to schedule', pipelineId: 'alpha-flow' },
      ctx
    );

    expect(result).toEqual({});
    expect(mocks.quickPickCalls).toBe(0);
    expect(mocks.inputBoxCalls).toBe(0);
    expect(mocks.executed).toEqual([SCHEGENT_VIEW]);
    expect(scheduleOrEnqueue).not.toHaveBeenCalled();
    expect(notifier.warn).toHaveBeenCalledWith(SCHEDULE_LEGACY_PIPELINE_RETIRED_TOAST);
    expect(notifier.info).not.toHaveBeenCalled();
  });

  it('toasts fixed failure text without leaking paths when notifier throws', async () => {
    const PATH = '/synthetic/home/user-252/queue.json';
    const logger = new SanitizedLogger();
    const errorLog = vi.spyOn(logger, 'error');
    const notifier = {
      info: vi.fn(),
      warn: vi.fn(() => {
        throw new Error(`queue write failed at ${PATH}`);
      }),
      error: vi.fn()
    };

    await runSchedule(
      { description: 'a feature to schedule', pipelineId: 'alpha-flow' },
      { notifier: notifier as never, logger }
    );

    expect(notifier.error).toHaveBeenCalledWith(SCHEDULE_FAILED_TOAST);
    expect(JSON.stringify(notifier.error.mock.calls)).not.toContain('user-252');
    expect(errorLog).toHaveBeenCalledWith(
      'schedule: unexpected failure',
      expect.objectContaining({ error: expect.stringContaining('user-252') })
    );
  });
});
