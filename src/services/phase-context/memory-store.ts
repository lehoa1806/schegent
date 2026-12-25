/**
 * FR-R6-F15 (F15-A; FR-011, FR-012, FR-015, NFR-004) — in-memory `HandoffStorePort`
 * implementation for unit and acceptance testing. It keeps a copy of each record, rebuilt field
 * by field and frozen, so nothing outside the store can change what was saved. Production
 * persistence uses `createSqliteHandoffStore` (`sqlite-handoff-store.ts`).
 *
 * Zero `vscode` imports (host-agnostic service module).
 */
import type { HandoffRecord, HandoffStorePort } from '../../contracts/phase-context/context-manifest';
import { freezeHandoffRecord } from './phase-context-helpers';

const NEW_RECORD_VERSION = 0;

/**
 * A store that lives as long as the value does. `save` stores only when the stored version is
 * the expected one (0 for a handoff with no record), and the stored record has the next version
 * whatever version the saved object names.
 */
export function createMemoryHandoffStore(): HandoffStorePort {
  const records = new Map<string, HandoffRecord>();
  return {
    load(handoffId) {
      return records.get(handoffId) ?? null;
    },
    save(record, expectedVersion) {
      const storedVersion = records.get(record.handoffId)?.version ?? NEW_RECORD_VERSION;
      if (storedVersion !== expectedVersion) return false;
      records.set(record.handoffId, freezeHandoffRecord(record, expectedVersion + 1));
      return true;
    }
  };
}
