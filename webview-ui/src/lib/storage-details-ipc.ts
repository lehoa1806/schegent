// FR-R6-F05 (FR-021, contract surfaces-and-wiring.md §5) — storage details IPC helper. The SINGLE
// call site for `CMD_READ_STORAGE_DETAILS`.
//
// Components MUST NOT import the command constant or call `postCommand` for it directly: they route
// through `requestStorageDetails()` below. Read-only, so it takes no `useConfirm` gate (hard rule 30
// governs destructive actions only), exactly like `failure-record-ipc.ts`, which this mirrors.
//
// There is no push counterpart: the host answers once, on the ack, with the same `LifecycleResult`
// the headless API returns. A refusal acks `rejected` and still carries its result, so a valid result
// is passed on whatever the status, and anything else becomes the `unavailable` refusal.

import { CMD_READ_STORAGE_DETAILS, type ReadStorageDetailsResponse } from './messages';
import { postCommand } from './vscode-api';
import { correlatedRead } from './correlated-read';
import { isValidReadStorageDetailsResponse } from '../../../src/contracts/runtime-validators';

const ACK_TIMEOUT_MS = 5000;

const UNAVAILABLE: ReadStorageDetailsResponse = {
  ok: false,
  refusal: { code: 'unavailable', message: 'storage details are unavailable' }
};

/** Storage pressure and one inventory page; pass the previous page's `nextCursor` for the next. */
export function requestStorageDetails(cursor?: string): Promise<ReadStorageDetailsResponse> {
  return correlatedRead<ReadStorageDetailsResponse>(
    () => postCommand(CMD_READ_STORAGE_DETAILS, cursor === undefined ? {} : { cursor }).correlationId,
    (ack) => (isValidReadStorageDetailsResponse(ack.result) ? ack.result : UNAVAILABLE),
    UNAVAILABLE,
    { timeoutMs: ACK_TIMEOUT_MS }
  );
}
