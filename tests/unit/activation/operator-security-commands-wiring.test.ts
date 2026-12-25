// L074 — unit tests for `registerOperatorSecurityCommands` (`src/activation/operator-security-commands-wiring.ts`).
// Proves every one of the four security/credential commands enforces workspace ownership (primacy)
// and that storing or clearing a telemetry credential immediately invalidates the active exporter's
// cached credential.

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Notifier } from '../../../src/ui/notifications';

const {
  registered,
  showWarningMessage,
  showInputBox,
  configUpdate,
  configInspect,
  configGet,
  invalidateCredential,
  readConfiguredSecretKey
} = vi.hoisted(() => ({
  registered: new Map<string, (...args: unknown[]) => unknown>(),
  showWarningMessage: vi.fn(),
  showInputBox: vi.fn(),
  configUpdate: vi.fn(async () => undefined),
  configInspect: vi.fn(),
  configGet: vi.fn(),
  invalidateCredential: vi.fn(),
  readConfiguredSecretKey: vi.fn(() => 'schegent.otlp.token')
}));

vi.mock('vscode', () => ({
  commands: {
    registerCommand: (id: string, handler: (...args: unknown[]) => unknown) => {
      registered.set(id, handler);
      return { dispose: () => undefined };
    }
  },
  window: {
    showWarningMessage,
    showInputBox
  },
  workspace: {
    getConfiguration: () => ({
      get: configGet,
      inspect: configInspect,
      update: configUpdate
    })
  }
}));

vi.mock('../../../src/activation/sqlite-cutover-wiring', () => ({
  getSqliteCutoverCoordinator: () => ({
    getTelemetryHost: () => ({
      invalidateCredential
    })
  })
}));

vi.mock('../../../src/activation/uncached-settings-accessors', () => ({
  readTelemetryExportUserSettings: () => ({
    credentialSecretKey: readConfiguredSecretKey()
  })
}));

import {
  registerOperatorSecurityCommands,
  type OperatorSecurityCommandsWiringDeps
} from '../../../src/activation/operator-security-commands-wiring';
import type { GuardedCommandDeps } from '../../../src/activation/guarded-command-registration';
import type { WorkspaceStateStore } from '../../../src/state/workspace-state';

const ALL_FOUR_COMMANDS = [
  'schegent.grantNativeReviewScanner',
  'schegent.revokeNativeReviewScanner',
  'schegent.setTelemetryCredential',
  'schegent.clearTelemetryCredential'
] as const;

function makeWiring(options: { trusted: boolean; isOwner: () => Promise<boolean> }) {
  const warnings: string[] = [];
  const infos: string[] = [];
  const errors: string[] = [];
  const logs: Array<{ level: 'info' | 'warn'; message: string; context?: Record<string, unknown> }> = [];
  const auditEntries: unknown[] = [];
  const storedSecrets = new Map<string, string>();
  const deletedSecrets: string[] = [];
  const recordScannerAcceptance = vi.fn(async () => undefined);
  const revokeScannerAcceptance = vi.fn(async () => true);

  const guard: GuardedCommandDeps = {
    isWorkspaceTrusted: () => options.trusted,
    isOwner: options.isOwner,
    notifier: {
      warn: (message: string) => {
        warnings.push(message);
        return undefined;
      }
    },
    logger: {
      info: (message: string, context?: Record<string, unknown>) => {
        logs.push({ level: 'info', message, context });
      }
    }
  };

  const deps: OperatorSecurityCommandsWiringDeps = {
    store: {} as WorkspaceStateStore,
    secrets: {
      store: async (key: string, value: string) => {
        storedSecrets.set(key, value);
      },
      delete: async (key: string) => {
        deletedSecrets.push(key);
        storedSecrets.delete(key);
      }
    },
    scannerConsent: {
      inspectScannerForConsent: async () => ({
        ok: true as const,
        resolvedPath: '/usr/local/bin/codex-security',
        binaryDigest: 'a'.repeat(64),
        fingerprint: {
          digest: 'b'.repeat(64),
          components: {
            backend: 'codex-security',
            version: '1.0',
            os: 'darwin',
            arch: 'arm64',
            mechanism: 'none',
            'environment-policy': 'c'.repeat(64),
            'flag-surface': 'none'
          }
        }
      }),
      recordScannerAcceptance,
      revokeScannerAcceptance,
      readScannerBinding: () => null
    },
    auditWriter: {
      append: async (entry) => {
        auditEntries.push(entry);
        return {
          id: 'audit-1',
          timestamp: '2026-12-25T00:00:00.000Z',
          runId: entry.runId,
          phase: entry.phase,
          iteration: entry.iteration,
          eventType: entry.eventType,
          outcome: entry.outcome,
          payload: entry.payload
        };
      }
    },
    notifier: new Notifier({
      showInformationMessage: (m: string) => {
        infos.push(m);
        return Promise.resolve(undefined);
      },
      showWarningMessage: (m: string) => {
        warnings.push(m);
        return Promise.resolve(undefined);
      },
      showErrorMessage: (m: string) => {
        errors.push(m);
        return Promise.resolve(undefined);
      }
    }),
    logger: {
      info: (message: string, context?: Record<string, unknown>) => {
        logs.push({ level: 'info', message, context });
      },
      warn: (message: string, context?: Record<string, unknown>) => {
        logs.push({ level: 'warn', message, context });
      }
    }
  };

  const disposables = registerOperatorSecurityCommands(guard, deps);
  return {
    disposables,
    warnings,
    infos,
    errors,
    logs,
    auditEntries,
    storedSecrets,
    deletedSecrets,
    recordScannerAcceptance,
    revokeScannerAcceptance
  };
}

beforeEach(() => {
  registered.clear();
  showWarningMessage.mockReset();
  showInputBox.mockReset();
  configUpdate.mockClear();
  configInspect.mockReset();
  configGet.mockReset();
  invalidateCredential.mockClear();
  readConfiguredSecretKey.mockReturnValue('schegent.otlp.token');
});

describe('L074 — registerOperatorSecurityCommands ownership & credential-cache invalidation', () => {
  it('registers all four operator security commands', () => {
    const h = makeWiring({ trusted: true, isOwner: async () => true });
    expect(h.disposables).toHaveLength(4);
    for (const id of ALL_FOUR_COMMANDS) {
      expect(registered.has(id), id).toBe(true);
    }
  });

  it('refuses grantNativeReviewScanner and revokeNativeReviewScanner when the window is not the owner', async () => {
    const h = makeWiring({ trusted: true, isOwner: async () => false });

    expect(await registered.get('schegent.grantNativeReviewScanner')!('codex-security')).toBeUndefined();
    expect(await registered.get('schegent.revokeNativeReviewScanner')!('codex-security')).toBeUndefined();

    expect(h.recordScannerAcceptance).not.toHaveBeenCalled();
    expect(h.revokeScannerAcceptance).not.toHaveBeenCalled();
    expect(h.auditEntries).toEqual([]);
    expect(h.warnings).toHaveLength(2);
    expect(h.logs.filter((l) => l.message === 'command refused: not the owner window')).toHaveLength(2);
  });

  it('prevents non-owner windows from appending audit records for setTelemetryCredential and clearTelemetryCredential', async () => {
    const h = makeWiring({ trusted: true, isOwner: async () => false });

    // Non-owner sets a credential: SecretStorage update + cache invalidation occur, but audit append
    // is gated on `...primacy` and skipped with `secondary-window`.
    showInputBox.mockResolvedValueOnce('Bearer secret-token-value');
    const setRes = await registered.get('schegent.setTelemetryCredential')!('schegent.otlp.token');
    expect(setRes).toMatchObject({ outcome: 'stored', secretKey: 'schegent.otlp.token' });
    expect(invalidateCredential).toHaveBeenCalledWith('schegent.otlp.token');
    expect(h.auditEntries).toEqual([]);
    expect(h.logs.some((l) => l.message.includes('audit-skipped reason=secondary-window'))).toBe(true);

    invalidateCredential.mockClear();
    h.logs.length = 0;

    // Non-owner clears a credential: confirms modal, clears SecretStorage + invalidates cache,
    // skips workspace audit append because `hasPrimacy` returned false.
    showWarningMessage.mockResolvedValueOnce('Remove Credential');
    const clearRes = await registered.get('schegent.clearTelemetryCredential')!('schegent.otlp.token');
    expect(clearRes).toMatchObject({ outcome: 'cleared', secretKey: 'schegent.otlp.token' });
    expect(invalidateCredential).toHaveBeenCalledWith('schegent.otlp.token');
    expect(h.auditEntries).toEqual([]);
    expect(h.logs.some((l) => l.message.includes('audit-skipped reason=secondary-window'))).toBe(true);
  });

  it('invalidates the cached telemetry credential and appends audit entries when the owner sets or clears a credential', async () => {
    const h = makeWiring({ trusted: true, isOwner: async () => true });

    showInputBox.mockResolvedValueOnce('Bearer fresh-token-123');
    const setRes = await registered.get('schegent.setTelemetryCredential')!('schegent.otlp.token');
    expect(setRes).toMatchObject({ outcome: 'stored', secretKey: 'schegent.otlp.token', matchesConfiguredKey: true });
    expect(h.storedSecrets.get('schegent.otlp.token')).toBe('Bearer fresh-token-123');
    expect(invalidateCredential).toHaveBeenCalledTimes(1);
    expect(invalidateCredential).toHaveBeenCalledWith('schegent.otlp.token');
    expect(h.auditEntries).toHaveLength(1);

    showWarningMessage.mockResolvedValueOnce('Remove Credential');
    const clearRes = await registered.get('schegent.clearTelemetryCredential')!('schegent.otlp.token');
    expect(clearRes).toMatchObject({ outcome: 'cleared', secretKey: 'schegent.otlp.token' });
    expect(h.deletedSecrets).toEqual(['schegent.otlp.token']);
    expect(invalidateCredential).toHaveBeenCalledTimes(2);
    expect(invalidateCredential).toHaveBeenLastCalledWith('schegent.otlp.token');
    expect(h.auditEntries).toHaveLength(2);
  });
});
