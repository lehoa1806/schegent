import { reportFailed, reportRefused } from '../../../contracts/reporting/report-outcomes';
import { historyErrorCode } from '../../../services/history/error-code';
import type { ReadReportCommand, ReadReportResponse } from '../messages';
import type { CommandHandler, HandlerContext } from './handler-contract';
import { ack } from './handler-helpers';

// FR-R6-F11 (FR-001..FR-022, NFR-006) — read-only historical reporting queries and active-query
// cancellation. Starts no process, writes no persisted state or file, and appends no audit row.

const activeReportAborts = new WeakMap<object, AbortController>();

function beginActiveQuery(scope: object): AbortController {
  const existing = activeReportAborts.get(scope);
  if (existing !== undefined) {
    existing.abort();
  }
  const next = new AbortController();
  activeReportAborts.set(scope, next);
  return next;
}

function finishActiveQuery(scope: object, controller: AbortController): void {
  if (activeReportAborts.get(scope) === controller) {
    activeReportAborts.delete(scope);
  }
}

type QueryReadOp = Exclude<ReadReportCommand['payload']['op'], 'cancelActive'>;

function buildFailureResponse(
  op: QueryReadOp,
  failure: ReturnType<typeof reportRefused> | ReturnType<typeof reportFailed>
): ReadReportResponse {
  return { op, result: failure } as ReadReportResponse;
}

async function ackReportResult(
  ctx: HandlerContext,
  response: ReadReportResponse,
  result: { readonly ok: boolean; readonly outcome?: string }
): Promise<void> {
  await ack(ctx, result.ok ? 'accepted' : 'rejected', result.ok ? undefined : result.outcome, response);
}

async function withActiveAbort<T>(
  scope: object,
  work: (signal: AbortSignal) => Promise<T>
): Promise<T> {
  const controller = beginActiveQuery(scope);
  try {
    return await work(controller.signal);
  } finally {
    finishActiveQuery(scope, controller);
  }
}

export const handler: CommandHandler<ReadReportCommand> = async (ctx, command) => {
  const payload = command.payload;
  const scope = ctx.deps;

  if (payload.op === 'cancelActive') {
    const current = activeReportAborts.get(scope);
    const hadActive = current !== undefined && !current.signal.aborted;
    if (current !== undefined) {
      current.abort();
      activeReportAborts.delete(scope);
    }
    const response: ReadReportResponse = { op: 'cancelActive', canceled: hadActive };
    await ack(ctx, 'accepted', undefined, response);
    return;
  }

  const api = ctx.deps.reportingApi?.();
  if (!api) {
    const unavailable = reportRefused('accounting-unavailable');
    await ack(ctx, 'rejected', 'accounting-unavailable', buildFailureResponse(payload.op, unavailable));
    return;
  }

  try {
    switch (payload.op) {
      case 'run': {
        const result = await withActiveAbort(scope, (signal) => api.runReport(payload.query, signal));
        await ackReportResult(ctx, { op: 'run', result }, result);
        return;
      }
      case 'page': {
        const result = api.readPage({ cursor: payload.cursor });
        await ackReportResult(ctx, { op: 'page', result }, result);
        return;
      }
      case 'drillDown': {
        const result = api.drillDown({ reportId: payload.reportId, rootId: payload.rootId });
        await ackReportResult(ctx, { op: 'drillDown', result }, result);
        return;
      }
      case 'close': {
        const result = api.closeReport({ reportId: payload.reportId });
        await ackReportResult(ctx, { op: 'close', result }, result);
        return;
      }
      case 'listSaved': {
        const result = api.listSavedReports(payload.request ?? {});
        await ackReportResult(ctx, { op: 'listSaved', result }, result);
        return;
      }
      case 'rerunSaved': {
        const result = await withActiveAbort(scope, (signal) =>
          api.rerunSavedReport({ reportId: payload.reportId }, signal)
        );
        await ackReportResult(ctx, { op: 'rerunSaved', result }, result);
        return;
      }
      case 'reproduceSaved': {
        const result = await withActiveAbort(scope, (signal) =>
          api.reproduceSavedReport({ reportId: payload.reportId }, signal)
        );
        await ackReportResult(ctx, { op: 'reproduceSaved', result }, result);
        return;
      }
    }
    const unhandled: never = payload;
    return unhandled;
  } catch (err) {
    ctx.deps.logger.warn(`sidebar router: report read failed: ${historyErrorCode(err)}`);
    const failed = reportFailed('source-read-failed');
    await ack(ctx, 'rejected', 'source-read-failed', buildFailureResponse(payload.op, failed));
  }
};
