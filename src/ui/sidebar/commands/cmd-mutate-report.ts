import { reportFailed, reportRefused } from '../../../contracts/reporting/report-outcomes';
import { historyErrorCode } from '../../../services/history/error-code';
import type { MutateReportCommand, MutateReportResponse } from '../messages';
import type { CommandHandler, HandlerContext } from './handler-contract';
import { ack } from './handler-helpers';

// FR-R6-F11 (FR-016..FR-020) — gated concurrent report export and saved-report mutations.
//
// `export` obtains its destination exclusively from the host's native save dialog (`exportReportWithDialog`),
// so zero filesystem paths cross the webview IPC boundary in either direction.

type SavedMutateOp = Exclude<MutateReportCommand['payload']['op'], 'export'>;

function buildSavedFailureResponse(
  op: SavedMutateOp,
  failure: ReturnType<typeof reportRefused> | ReturnType<typeof reportFailed>
): MutateReportResponse {
  return { op, result: failure } as MutateReportResponse;
}

async function ackMutationResult(
  ctx: HandlerContext,
  response: MutateReportResponse,
  result: { readonly ok: boolean; readonly outcome?: string }
): Promise<void> {
  await ack(ctx, result.ok ? 'accepted' : 'rejected', result.ok ? undefined : result.outcome, response);
}

export const handler: CommandHandler<MutateReportCommand> = async (ctx, command) => {
  const payload = command.payload;

  if (payload.op === 'export') {
    if (!ctx.deps.exportReportWithDialog) {
      const response: MutateReportResponse = {
        op: 'export',
        exportOutcome: {
          outcome: 'completed',
          result: reportRefused('accounting-unavailable')
        }
      };
      await ack(ctx, 'rejected', 'accounting-unavailable', response);
      return;
    }
    try {
      const exportOutcome = await ctx.deps.exportReportWithDialog({
        reportId: payload.reportId,
        format: payload.format
      });
      const response: MutateReportResponse = { op: 'export', exportOutcome };
      if (exportOutcome.outcome === 'dialog-canceled') {
        await ack(ctx, 'rejected', 'canceled', response);
        return;
      }
      await ackMutationResult(ctx, response, exportOutcome.result);
      return;
    } catch (err) {
      ctx.deps.logger.warn(`sidebar router: report export failed: ${historyErrorCode(err)}`);
      const response: MutateReportResponse = {
        op: 'export',
        exportOutcome: { outcome: 'completed', result: reportFailed('write-failed') }
      };
      await ack(ctx, 'rejected', 'write-failed', response);
      return;
    }
  }

  const api = ctx.deps.reportingApi?.();
  if (!api) {
    const unavailable = reportRefused('accounting-unavailable');
    await ack(ctx, 'rejected', 'accounting-unavailable', buildSavedFailureResponse(payload.op, unavailable));
    return;
  }

  try {
    if (payload.op === 'save') {
      const result = api.saveReport({ reportId: payload.reportId });
      await ackMutationResult(ctx, { op: 'save', result }, result);
      return;
    }
    const result = api.deleteSavedReport({ reportId: payload.reportId });
    await ackMutationResult(ctx, { op: 'deleteSaved', result }, result);
  } catch (err) {
    ctx.deps.logger.warn(`sidebar router: saved report mutation failed: ${historyErrorCode(err)}`);
    const failedResult = reportFailed('write-failed');
    await ack(ctx, 'rejected', 'write-failed', buildSavedFailureResponse(payload.op, failedResult));
  }
};
