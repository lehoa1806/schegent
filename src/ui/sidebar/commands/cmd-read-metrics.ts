import type { ReadMetricsCommand, ReadMetricsResponse } from '../messages';
import type { CommandHandler, HandlerContext } from './handler-contract';
import { ack } from './handler-helpers';
import { withPrimary } from './primacy-gate';
import { buildMetricsCoverage, EMPTY_CUMULATIVE_TOTALS } from '../../../metrics/metrics-rollup';

import { errorMessage } from '../../../lib/errors';

// Feature 073 T010 — this handler gates on primacy to prevent multi-window races
// during archive scans. It was written when `CMD_READ_METRICS` was not in
// `MUTATING_COMMANDS`, so the router's gate never ran and the gate had to be here.
//
// FR-R4-F05 (FR-003) — the router gates it now, trust then primacy, because it
// appends a `metrics-view-opened` row; it is not serialized. The gate below is
// redundant and stays, so the handler is never the unguarded one if the declaration
// moves (`PRIMACY_GATED_READ_HANDLERS`, `tests/lint/primacy-predicate-split.test.ts`).
//
// FR-R3-024 (FR-009) — it was here, and it did nothing: the handler awaited
// `checkPrimary(ctx)` and discarded the verdict, so a secondary window scanned
// the archives anyway. `withPrimary` takes the gated work as an argument, so
// there is no verdict to discard.
//
// The gate wraps `emitViewOpenedOnce` too, deliberately: `metrics-view-opened`
// fires at most once per session, and letting a refused read spend it would mean
// the primary window's first real open never emitted the event.
//
// Workspace root reaches this handler only via ctx.deps.metricsService,
// which wireStage2() constructs once at activation with a resolved
// workspaceRoot — this file never reads workspaceFolders directly.
export const handler: CommandHandler<ReadMetricsCommand> = async (ctx, command) => {
  await withPrimary(ctx, command, () => readMetrics(ctx, command));
};

async function readMetrics(
  ctx: HandlerContext,
  command: ReadMetricsCommand
): Promise<void> {
  await emitViewOpenedOnce(ctx);

  const req = command.payload ?? {};
  const includesArchives = req.includeArchives ?? false;
  const emptyResponse: ReadMetricsResponse = {
    tasks: [],
    phaseTypeAggregates: [],
    costTimeline: [],
    // FR-R3-009 — zeroed totals with `available: false` coverage. A rejection
    // means "nothing was read", and the coverage window says so rather than
    // presenting a zero as an all-time figure.
    cumulative: EMPTY_CUMULATIVE_TOTALS,
    coverage: buildMetricsCoverage({
      rollupAvailable: false,
      rollupRuns: 0,
      includesArchives
    }),
    meta: {
      includesArchives,
      totalScannedEntries: 0,
      parseWarnings: 0
    }
  };

  if (!ctx.deps.metricsService) {
    await ack(ctx, 'rejected', 'internal-error', emptyResponse);
    return;
  }

  let response: ReadMetricsResponse;
  try {
    response = await ctx.deps.metricsService.read(req);
  } catch (err) {
    ctx.deps.logger.warn(
      `sidebar router: metrics read failed: ${ctx.deps.logger.sanitize(
        errorMessage(err)
      )}`
    );
    await ack(ctx, 'rejected', 'internal-error', emptyResponse);
    return;
  }

  await ack(ctx, 'accepted', undefined, response);
}

// contracts/metrics-view-opened-event.md — emitted at most once per
// session (first CMD_READ_METRICS dispatch this activation). The tracker
// object is constructed once in wireStage2() alongside sessionId, so its
// lifetime matches "session" as defined by the contract.
async function emitViewOpenedOnce(ctx: HandlerContext): Promise<void> {
  const state = ctx.deps.metricsViewOpenedState;
  if (!state || state.emitted) return;
  if (!ctx.deps.audit || !ctx.deps.sessionId) return;
  state.emitted = true;
  try {
    await ctx.deps.audit.append({
      runId: 'metrics-dashboard',
      phase: 'metrics',
      iteration: 0,
      eventType: 'metrics-view-opened',
      payload: { viewCorrelationId: ctx.deps.sessionId },
      outcome: 'info',
      correlationId: ctx.correlationId
    });
  } catch (err) {
    ctx.deps.logger.warn(
      `sidebar router: metrics-view-opened audit append failed: ${ctx.deps.logger.sanitize(
        errorMessage(err)
      )}`
    );
  }
}
