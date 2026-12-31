/**
 * R-24 — Pure ACP session-binding validation, workspace-root normalization, and
 * bounded in-memory session-binding store relocated from
 * `src/services/acp-runtime/acp-durable-runtime-store.ts` into `src/lib/`.
 *
 * Zero `vscode` imports. Zero upper-layer imports.
 */

import * as path from 'node:path';
import type {
  AcpPersistedSessionBinding,
  AcpSessionBindingStore
} from '../contracts/acp-runner-ports';
import { SUPPORTED_BACKENDS } from '../contracts/backend-kinds';
import { isAgentIdentifier, isSafeProviderSessionId } from './acp-agent-identifier';
import { canonicalizePathWithTailSync } from './protected-path-match';

export const ACP_SESSION_BINDING_MAX_ENTRIES = 512;

const EPHEMERAL_BRIDGE_SESSION_RE = new RegExp(
  `^acp-(?:${SUPPORTED_BACKENDS.join('|')})-session-\\d+$`
);

export function normalizeAcpWorkspaceRoot(workspaceRoot: string): string {
  const resolved = path.resolve(workspaceRoot);
  const canonical = canonicalizePathWithTailSync(resolved);
  return canonical.ok ? canonical.canonical : resolved;
}

export function isEphemeralBridgeSessionId(sessionId: string): boolean {
  return EPHEMERAL_BRIDGE_SESSION_RE.test(sessionId);
}

export function isValidProviderSessionId(providerSessionId: string): boolean {
  return isSafeProviderSessionId(providerSessionId) && !isEphemeralBridgeSessionId(providerSessionId);
}

export function createInMemoryAcpSessionBindingStore(
  maxEntries: number = ACP_SESSION_BINDING_MAX_ENTRIES
): AcpSessionBindingStore {
  const entries = new Map<string, AcpPersistedSessionBinding>();
  return {
    getBinding(persistedSessionId: string): AcpPersistedSessionBinding | null {
      return entries.get(persistedSessionId) ?? null;
    },
    putBinding(binding): void {
      if (!isAgentIdentifier(binding.persistedSessionId)) return;
      if (!isValidProviderSessionId(binding.providerSessionId)) return;
      const normalized: AcpPersistedSessionBinding = {
        schemaVersion: 1,
        persistedSessionId: binding.persistedSessionId,
        backend: binding.backend,
        workspaceRoot: normalizeAcpWorkspaceRoot(binding.workspaceRoot),
        providerSessionId: binding.providerSessionId,
        updatedAtMs: binding.updatedAtMs
      };
      entries.delete(normalized.persistedSessionId);
      entries.set(normalized.persistedSessionId, normalized);
      while (entries.size > maxEntries) {
        const oldestKey = entries.keys().next().value;
        if (oldestKey === undefined) break;
        entries.delete(oldestKey);
      }
    }
  };
}
