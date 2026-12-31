// FR-R6-F06 (T030, contracts/surfaces-and-wiring.md section 5) — usage accounting IPC helper. The
// SINGLE call site for `CMD_READ_USAGE_ACCOUNTING`.
//
// Components MUST NOT import the command constant or call `postCommand` for it directly: they route
// through `requestUsageAccounting()` below. Read-only, so it takes no `useConfirm` gate (hard rule 30
// governs destructive actions only), exactly like `storage-details-ipc.ts`, which this mirrors. No
// view uses it yet; F11 owns the reporting surfaces.
//
// The host answers once, on the ack, with the same `AccountingResult` the headless API returns. A
// refusal acks `rejected` and still carries its result, so a valid result is passed on whatever the
// status, and anything else becomes the `store-unavailable` refusal.
// @remarks Staging status (R2-23): retained on disk as the single IPC wrapper for
// `CMD_READ_USAGE_ACCOUNTING` pending F11 webview reporting surface adoption.

import { CMD_READ_USAGE_ACCOUNTING, type ReadUsageAccountingResponse } from './messages';
import { postCommand } from './vscode-api';
import { correlatedRead } from './correlated-read';
import { isValidReadUsageAccountingResponse } from '../../../src/contracts/runtime-validators';

const ACK_TIMEOUT_MS = 5000;

const STORE_UNAVAILABLE: ReadUsageAccountingResponse = { ok: false, refusal: { code: 'store-unavailable' } };

/** One revision-pinned accounting page; the host validates `query` exactly as the headless API does. */
export function requestUsageAccounting(query: unknown): Promise<ReadUsageAccountingResponse> {
  return correlatedRead<ReadUsageAccountingResponse>(
    () => postCommand(CMD_READ_USAGE_ACCOUNTING, { query }).correlationId,
    (ack) => (isValidReadUsageAccountingResponse(ack.result) ? ack.result : STORE_UNAVAILABLE),
    STORE_UNAVAILABLE,
    { timeoutMs: ACK_TIMEOUT_MS }
  );
}
