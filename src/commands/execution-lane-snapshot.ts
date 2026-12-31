/**
 * Read-only execution-lane snapshot builders extracted from `execution-lane-recovery.ts`.
 *
 * - `readLaneSnapshotFromSqlitePort`: constant-query batched reads over a read-only
 *   `SqliteConnectionPort` (zero N+1 per-lane or per-request queries).
 * - `readLaneSnapshotFromService`: paged live service reads with bounded concurrency
 *   Git inspection (`GIT_PROBE_CONCURRENCY = 4`).
 *
 * Zero `vscode` imports (host-agnostic).
 */

import {
  LANE_PAGE_LIMIT_MAX,
  type IntegrationRequestView,
  type LaneResult,
  type LaneView
} from '../contracts/execution-lanes';
import {
  JOURNAL_COLUMNS,
  RECEIPT_COLUMNS,
  REQUEST_COLUMNS,
  journalFromRow,
  receiptFromRow,
  requestFromRow,
  type JournalRow,
  type ReceiptRow,
  type RequestRow
} from '../services/execution-lanes/integration-store-rows';
import { requestViewOf } from '../services/execution-lanes/integration-views';
import type {
  LaneGitObservation,
  LaneJournalEntryView,
  LaneService
} from '../services/execution-lanes/lane-service';
import {
  CANDIDATE_COLUMNS,
  LANE_COLUMNS,
  candidateFromRow,
  laneFromRow,
  laneViewOf,
  type CandidateRow,
  type LaneRow
} from '../services/execution-lanes/lane-store-rows';
import type { SqliteConnectionPort } from '../state/sqlite-operational-port';

export interface ReadOnlyLaneSnapshot {
  readonly lanes: readonly LaneView[];
  readonly requests: readonly IntegrationRequestView[];
  readonly journalsByRequestId: Readonly<Record<string, readonly LaneJournalEntryView[] | undefined>>;
  readonly gitByLaneId: Readonly<Record<string, LaneGitObservation | undefined>>;
  readonly targetTips: Readonly<Record<string, string | null | undefined>>;
  readonly gitProbed: boolean;
  readonly modeNote: string;
}

const MAX_REPORT_ITEMS = 200;
const GIT_PROBE_CONCURRENCY = 4;
const SQL_IN_BATCH_SIZE = 500;

function collectPaged<T>(
  fetchPage: (cursor: string | undefined) => LaneResult<{ readonly items: readonly T[]; readonly nextCursor: string | null }>
): readonly T[] {
  const items: T[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = fetchPage(cursor);
    if (!page.ok) break;
    items.push(...page.value.items);
    if (page.value.nextCursor === null || page.value.nextCursor === cursor) break;
    cursor = page.value.nextCursor;
  }
  return items;
}

function sqlPlaceholders(count: number): string {
  return Array.from({ length: count }, () => '?').join(', ');
}

/** Builds a read-only lane snapshot from a live `LaneService` (probing Git only when `allowLiveGit`). */
export async function readLaneSnapshotFromService(
  service: LaneService,
  options: { readonly allowLiveGit: boolean; readonly modeNote?: string }
): Promise<ReadOnlyLaneSnapshot> {
  const lanes = collectPaged((cursor) =>
    service.listLanes({ limit: LANE_PAGE_LIMIT_MAX, ...(cursor === undefined ? {} : { cursor }) })
  );
  const requests = collectPaged((cursor) =>
    service.listRequests({ limit: LANE_PAGE_LIMIT_MAX, ...(cursor === undefined ? {} : { cursor }) })
  );
  const journalsByRequestId: Record<string, readonly LaneJournalEntryView[]> = {};
  for (const request of requests.slice(-MAX_REPORT_ITEMS)) {
    const journal = service.listRequestJournal({ requestId: request.requestId });
    if (journal.ok) journalsByRequestId[request.requestId] = journal.value;
  }

  const gitByLaneId: Record<string, LaneGitObservation> = {};
  let targetTips: Readonly<Record<string, string | null>> = {};
  if (options.allowLiveGit) {
    const refsByLane = new Map<string, string[]>();
    const allRefs: string[] = [];
    for (const req of requests) {
      allRefs.push(req.targetRef);
      const list = refsByLane.get(req.laneId) ?? [];
      list.push(req.targetRef);
      refsByLane.set(req.laneId, list);
    }
    try {
      targetTips = await service.resolveTargetRefTips(allRefs);
    } catch {
      // Git unavailable in workspace; preserve persisted SQLite facts with unavailable Git markers.
      targetTips = {};
    }
    const probeLanes = lanes.filter((lane) => lane.state !== 'removed');
    let nextIndex = 0;
    const workerCount = Math.min(GIT_PROBE_CONCURRENCY, probeLanes.length);
    const workers = Array.from({ length: workerCount }, async () => {
      for (;;) {
        const lane = probeLanes.at(nextIndex);
        nextIndex += 1;
        if (lane === undefined) return;
        try {
          const obs = await service.inspectLaneGitState({
            laneId: lane.laneId,
            targetRefs: refsByLane.get(lane.laneId) ?? []
          });
          if (obs.ok) gitByLaneId[lane.laneId] = obs.value;
        } catch {
          // Individual lane Git probe failure must not hide persisted lane state.
        }
      }
    });
    await Promise.all(workers);
  }

  return {
    lanes,
    requests,
    journalsByRequestId,
    gitByLaneId,
    targetTips,
    gitProbed: options.allowLiveGit,
    modeNote:
      options.modeNote ??
      (options.allowLiveGit
        ? 'Live read-only Git observations collected from the trusted primary workspace.'
        : 'Live Git inspection skipped in Restricted Mode (untrusted workspace).')
  };
}

/**
 * Reads persisted execution lanes, candidates, integration requests, receipts, and journals from a
 * zero-mutation read-only `SqliteConnectionPort` without creating tables or spawning Git.
 */
export function readLaneSnapshotFromSqlitePort(
  conn: SqliteConnectionPort,
  workspaceId: string,
  modeNote: string
): ReadOnlyLaneSnapshot {
  const empty: ReadOnlyLaneSnapshot = {
    lanes: [], requests: [], journalsByRequestId: {}, gitByLaneId: {}, targetTips: {}, gitProbed: false, modeNote
  };
  const hasLanesTable = conn.get<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'execution_lanes'"
  );
  if (hasLanesTable === undefined) return empty;

  const parsedLanes = conn
    .all<LaneRow & Record<string, unknown>>(
      `SELECT ${LANE_COLUMNS} FROM execution_lanes WHERE workspace_id = ? ORDER BY created_at, lane_id`,
      workspaceId
    )
    .map(laneFromRow);

  const latestCandidateByLaneId = new Map<string, ReturnType<typeof candidateFromRow>>();
  for (let i = 0; i < parsedLanes.length; i += SQL_IN_BATCH_SIZE) {
    const batchIds = parsedLanes.slice(i, i + SQL_IN_BATCH_SIZE).map((lane) => lane.laneId);
    const candRows = conn.all<CandidateRow & Record<string, unknown>>(
      `SELECT ${CANDIDATE_COLUMNS} FROM lane_candidates WHERE lane_id IN (${sqlPlaceholders(batchIds.length)}) ORDER BY lane_id ASC, candidate_seq DESC`,
      ...batchIds
    );
    for (const candRow of candRows) {
      if (!latestCandidateByLaneId.has(candRow.lane_id)) {
        latestCandidateByLaneId.set(candRow.lane_id, candidateFromRow(candRow));
      }
    }
  }
  const lanes = parsedLanes.map((lane) =>
    laneViewOf(lane, latestCandidateByLaneId.get(lane.laneId) ?? null)
  );

  const parsedRequests = conn
    .all<RequestRow & Record<string, unknown>>(
      `SELECT ${REQUEST_COLUMNS} FROM lane_integration_requests WHERE workspace_id = ? ORDER BY created_at, request_id`,
      workspaceId
    )
    .map(requestFromRow);

  const receiptByRequestId = new Map<string, ReturnType<typeof receiptFromRow>>();
  const journalsByRequestMap = new Map<string, ReturnType<typeof journalFromRow>[]>();
  for (let i = 0; i < parsedRequests.length; i += SQL_IN_BATCH_SIZE) {
    const batchIds = parsedRequests.slice(i, i + SQL_IN_BATCH_SIZE).map((req) => req.requestId);
    const inClause = sqlPlaceholders(batchIds.length);
    const receiptRows = conn.all<ReceiptRow & Record<string, unknown>>(
      `SELECT ${RECEIPT_COLUMNS} FROM lane_review_receipts WHERE request_id IN (${inClause})`,
      ...batchIds
    );
    for (const receiptRow of receiptRows) {
      receiptByRequestId.set(receiptRow.request_id, receiptFromRow(receiptRow));
    }
    const journalRows = conn.all<JournalRow & Record<string, unknown>>(
      `SELECT ${JOURNAL_COLUMNS} FROM lane_integration_journal WHERE request_id IN (${inClause}) ORDER BY request_id ASC, entry_seq ASC`,
      ...batchIds
    );
    for (const journalRow of journalRows) {
      const list = journalsByRequestMap.get(journalRow.request_id);
      const parsed = journalFromRow(journalRow);
      if (list !== undefined) list.push(parsed);
      else journalsByRequestMap.set(journalRow.request_id, [parsed]);
    }
  }

  const requests: IntegrationRequestView[] = [];
  const journalsByRequestId: Record<string, readonly LaneJournalEntryView[]> = {};
  for (const req of parsedRequests) {
    const journals = journalsByRequestMap.get(req.requestId) ?? [];
    const priorBlockedReasons = journals.flatMap((e) =>
      e.kind === 'reconcile' && e.outcome === 'blocked' && e.observedTip === null && e.reason !== null && e.reason !== 'review-stale'
        ? [e.reason]
        : []
    );
    requests.push(requestViewOf(req, receiptByRequestId.get(req.requestId) ?? null, priorBlockedReasons));
    journalsByRequestId[req.requestId] = journals.map(
      ({ entryId, seq, kind, method, candidateCommit, expectedCommit, observedTip, outcome, reason, recordedAt }) => ({
        entryId, seq, kind, method, candidateCommit, expectedCommit, observedTip, outcome, reason, recordedAt
      })
    );
  }
  return { ...empty, lanes, requests, journalsByRequestId };
}
