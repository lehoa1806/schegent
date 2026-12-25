/**
 * Test-only convenience wrapper over `createAuditCutAccumulator` (moved out of
 * `src/audit/audit-chain.ts` in Round 10 L185 because production retention streams
 * file-by-file via the accumulator directly).
 */
import {
  appendCutLine,
  createAuditCutAccumulator,
  finalizeAuditCutRecord,
  type AuditCutRecord
} from '../../src/audit/audit-chain';

export function cutRecordFor(
  removedLines: readonly string[],
  cutAtMs: number
): AuditCutRecord | null {
  const acc = createAuditCutAccumulator();
  for (const line of removedLines) {
    appendCutLine(acc, line);
  }
  return finalizeAuditCutRecord(acc, cutAtMs);
}
