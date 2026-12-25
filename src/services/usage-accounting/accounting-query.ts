/**
 * FR-R6-F06 (FR-017, FR-018, FR-022, NFR-003) — bounded, revisioned aggregate reads.
 *
 * Delegates aggregate query execution to the single shared pure query implementation in
 * `accounting-query-worker-entry.ts` (`M138`) so synchronous host reads and read-only worker
 * reads share one SQL/cursor/aggregation/completeness implementation.
 *
 * Zero `vscode` imports (host-agnostic service module).
 */
import {
  ACCOUNTING_CALCULATION_VERSION,
  ACCOUNTING_POLICY_VERSION,
  ATTEMPT_OUTCOMES,
  GAP_KINDS,
  MEASURES,
  OCCUPANCY_MEASURES,
  type AccountingBounds,
  type AccountingResult,
  type GapKind
} from '../../contracts/usage-accounting/accounting-types';
import {
  DIMENSION_VALUE_PATTERNS,
  MAX_QUERY_CURSOR_CHARS,
  MAX_REPORTED_GAP_KINDS,
  type AccountingGapRow,
  type AccountingQueryRequest,
  type AccountingQueryResponse,
  type ReadGapsRequest,
  type ReadGapsResponse
} from '../../contracts/usage-accounting/query-contract';
import type { NodeSqliteConnection } from '../sqlite-store';
import {
  CURSOR_SEPARATOR,
  executeAccountingQuery,
  refuseAccountingQuery,
  type AccountingQueryReader
} from './accounting-query-worker-entry';

export interface QueryContext {
  readonly bounds: AccountingBounds;
  readonly monotonicMs: () => number;
  readonly signal?: AbortSignal | undefined;
}

const GAP_CURSOR_VERSION = '1';

/** Runs a validated query. Store errors other than an overflow propagate to the facade. */
export function runAccountingQuery(
  conn: NodeSqliteConnection,
  request: AccountingQueryRequest & { readonly limit: number },
  ctx: QueryContext
): AccountingResult<AccountingQueryResponse> {
  const started = ctx.monotonicMs();
  const reader: AccountingQueryReader = {
    scalar: (sql, ...params) => conn.scalar(sql, ...params),
    get: <T>(sql: string, ...params: readonly (string | number | bigint | null | Uint8Array)[]) =>
      conn.get<T>(sql, ...params),
    all: <T>(sql: string, ...params: readonly (string | number | bigint | null | Uint8Array)[]) =>
      conn.all<T>(sql, ...params)
  };
  return executeAccountingQuery(reader, request, ctx.bounds, {
    policyVersion: ACCOUNTING_POLICY_VERSION,
    calculationVersion: ACCOUNTING_CALCULATION_VERSION,
    maxQueryCursorChars: MAX_QUERY_CURSOR_CHARS,
    maxReportedGapKinds: MAX_REPORTED_GAP_KINDS,
    attemptOutcomes: ATTEMPT_OUTCOMES,
    measures: MEASURES,
    occupancyMeasures: [...OCCUPANCY_MEASURES],
    patterns: DIMENSION_VALUE_PATTERNS,
    overDeadline: () =>
      ctx.signal?.aborted === true || ctx.monotonicMs() - started > ctx.bounds.queryDeadlineMs
  });
}

/** `1~<kind>~<scope>`; the kind is a closed enum, so the scope is everything after it. */
function decodeGapCursor(cursor: string): { readonly kind: string; readonly scope: string } | undefined {
  const first = cursor.indexOf(CURSOR_SEPARATOR);
  const second = cursor.indexOf(CURSOR_SEPARATOR, first + 1);
  if (first < 0 || second < 0 || cursor.slice(0, first) !== GAP_CURSOR_VERSION) return undefined;
  const kind = cursor.slice(first + 1, second);
  const scope = cursor.slice(second + 1);
  if (!(GAP_KINDS as readonly string[]).includes(kind) || scope.length === 0) return undefined;
  return { kind, scope };
}

interface RawGap {
  readonly gap_kind: GapKind;
  readonly scope_key: string;
  readonly count: number | bigint;
  readonly first_seen_utc: string;
  readonly last_seen_utc: string;
}

/** One keyset page of the counted gaps, ordered by kind then scope. */
export function readGapsPage(
  conn: NodeSqliteConnection,
  request: ReadGapsRequest & { readonly limit: number }
): AccountingResult<ReadGapsResponse> {
  const after = request.cursor === undefined ? undefined : decodeGapCursor(request.cursor);
  if (request.cursor !== undefined && after === undefined) {
    return refuseAccountingQuery('invalid-query', 'cursor');
  }
  const keyset = after === undefined ? '' : 'WHERE (gap_kind, scope_key) > (?, ?)';
  const fetched = conn.all<RawGap>(
    `SELECT gap_kind, scope_key, count, first_seen_utc, last_seen_utc FROM accounting_gaps ${keyset}
      ORDER BY gap_kind, scope_key LIMIT ?`,
    ...(after === undefined ? [] : [after.kind, after.scope]),
    request.limit + 1
  );
  const page = fetched.slice(0, request.limit);
  const gaps: AccountingGapRow[] = page.map((row) => ({
    kind: row.gap_kind,
    scopeKey: row.scope_key,
    count: Number(row.count),
    firstSeenUtc: row.first_seen_utc,
    lastSeenUtc: row.last_seen_utc
  }));
  const last = page.at(-1);
  const nextCursor =
    fetched.length > request.limit && last !== undefined
      ? [GAP_CURSOR_VERSION, last.gap_kind, last.scope_key].join(CURSOR_SEPARATOR)
      : undefined;
  return { ok: true, value: { gaps, ...(nextCursor !== undefined ? { nextCursor } : {}) } };
}
