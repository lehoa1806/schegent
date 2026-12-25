import { describe, expect, it } from 'vitest';
import type { AuditLogWriter } from '../../../src/audit/audit-log-writer';
import {
  runGrantNativeReviewScanner,
  runRevokeNativeReviewScanner,
  scannerConsentApproveLabel,
  type NativeReviewScannerCommandDeps,
  type NativeReviewScannerConsentPort,
  type NativeReviewScannerConsentUi
} from '../../../src/commands/native-review-scanner-consent';
import { CONFIGURATION_TARGET_GLOBAL } from '../../../src/config/general-settings';
import type {
  AcceptanceBinding,
  BindingInput,
  ExecutableUnresolvedCause,
  FingerprintRecord,
  ReviewScannerId
} from '../../../src/contracts/containment-qualification';
import { ALLOW_UNCONTAINED_SCANNER_SETTING } from '../../../src/services/backend-containment-policy';

type AuditLogAppendInput = Parameters<AuditLogWriter['append']>[0];
type AuditEntry = Awaited<ReturnType<AuditLogWriter['append']>>;

function makeFingerprint(version: string, digestHex: string): FingerprintRecord {
  return {
    digest: digestHex,
    components: {
      backend: 'codex-security',
      version,
      os: 'darwin',
      arch: 'arm64',
      mechanism: 'none',
      'environment-policy': 'env-digest',
      'flag-surface': 'flags-digest'
    }
  };
}

function makeBinding(fp: FingerprintRecord): AcceptanceBinding {
  return {
    fingerprint: fp,
    origin: 'consent',
    boundAt: '2026-12-25T00:00:00.000Z'
  };
}

interface TestHarnessOptions {
  readonly initialSetting?: unknown;
  readonly useInspect?: boolean;
  readonly initialBinding?: BindingInput;
  readonly inspectResult?:
    | { readonly ok: true; readonly fingerprint: FingerprintRecord; readonly resolvedPath: string; readonly binaryDigest: string }
    | { readonly ok: false; readonly cause: ExecutableUnresolvedCause }
    | { readonly throwError: Error };
  readonly confirmResult?: boolean | { readonly throwError: Error };
  readonly onConfirm?: () => void;
  readonly isWorkspaceTrusted?: () => boolean;
  readonly hasPrimacy?: () => Promise<boolean> | boolean;
  readonly onConfigUpdate?: (key: string, value: unknown, target: unknown) => Promise<void> | void;
  readonly onRecordBinding?: (scanner: ReviewScannerId, fp: FingerprintRecord) => Promise<void> | void;
  readonly onRevokeBinding?: (scanner: ReviewScannerId) => Promise<boolean> | boolean;
  readonly onAuditAppend?: (entry: AuditLogAppendInput) => Promise<void> | void;
}

function createHarness(opts: TestHarnessOptions = {}) {
  let settingValue: unknown = opts.initialSetting;
  let binding: BindingInput = opts.initialBinding ?? null;
  const settingUpdates: Array<{ key: string; value: unknown; target: unknown }> = [];
  const bindingHistory: Array<{ op: 'record'; fp: FingerprintRecord } | { op: 'revoke' }> = [];
  const auditEntries: AuditLogAppendInput[] = [];
  const uiMessages: string[] = [];
  const logs: string[] = [];

  const defaultFp = makeFingerprint('0.9.1', 'a'.repeat(64));

  const config: NativeReviewScannerCommandDeps['config'] = {
    get: <T>(key: string) =>
      key === ALLOW_UNCONTAINED_SCANNER_SETTING ? (settingValue as T | undefined) : undefined,
    ...(opts.useInspect === true
      ? {
          inspect: <T>(key: string) =>
            key === ALLOW_UNCONTAINED_SCANNER_SETTING
              ? (settingValue !== undefined ? { globalValue: settingValue as T } : {})
              : undefined
        }
      : {}),
    update: async (key: string, value: unknown, target?: unknown) => {
      settingUpdates.push({ key, value, target });
      if (opts.onConfigUpdate !== undefined) {
        await opts.onConfigUpdate(key, value, target);
      }
      if (key === ALLOW_UNCONTAINED_SCANNER_SETTING) {
        settingValue = value;
      }
    }
  };

  const consent: NativeReviewScannerConsentPort = {
    inspectScannerForConsent: async () => {
      if (opts.inspectResult !== undefined) {
        if ('throwError' in opts.inspectResult) {
          throw opts.inspectResult.throwError;
        }
        return opts.inspectResult;
      }
      return {
        ok: true,
        fingerprint: defaultFp,
        resolvedPath: `/usr/local/bin/codex-security-${defaultFp.components.version}`,
        binaryDigest: defaultFp.digest
      };
    },
    recordScannerAcceptance: async (scanner, fp) => {
      bindingHistory.push({ op: 'record', fp });
      if (opts.onRecordBinding !== undefined) {
        await opts.onRecordBinding(scanner, fp);
      }
      binding = makeBinding(fp);
    },
    revokeScannerAcceptance: async (scanner) => {
      bindingHistory.push({ op: 'revoke' });
      if (opts.onRevokeBinding !== undefined) {
        return await opts.onRevokeBinding(scanner);
      }
      const had = binding !== null;
      binding = null;
      return had;
    },
    readScannerBinding: () => binding
  };

  const ui: NativeReviewScannerConsentUi = {
    confirmModal: async () => {
      opts.onConfirm?.();
      if (typeof opts.confirmResult === 'object') {
        throw opts.confirmResult.throwError;
      }
      return opts.confirmResult ?? true;
    },
    info: (m) => uiMessages.push(`info:${m}`),
    warn: (m) => uiMessages.push(`warn:${m}`),
    error: (m) => uiMessages.push(`error:${m}`)
  };

  const deps: NativeReviewScannerCommandDeps = {
    config,
    consent,
    ui,
    logger: {
      info: (m) => logs.push(`info:${m}`),
      warn: (m) => logs.push(`warn:${m}`)
    },
    auditWriter: {
      append: async (entry) => {
        if (opts.onAuditAppend !== undefined) {
          await opts.onAuditAppend(entry);
        }
        auditEntries.push(entry);
        return {
          ...entry,
          id: `audit-${auditEntries.length}`,
          timestamp: '2026-12-25T00:00:00.000Z'
        } as AuditEntry;
      }
    },
    ...(opts.isWorkspaceTrusted !== undefined ? { isWorkspaceTrusted: opts.isWorkspaceTrusted } : {}),
    ...(opts.hasPrimacy !== undefined ? { hasPrimacy: opts.hasPrimacy } : {})
  };

  return {
    deps,
    defaultFp,
    getSetting: () => settingValue,
    getBinding: () => binding,
    settingUpdates,
    bindingHistory,
    auditEntries,
    uiMessages,
    logs
  };
}

describe('M051 — native-review-scanner-consent refusal and rollback paths', () => {
  it('rejects unsupported scanner ids for both grant and revoke without mutating state', async () => {
    const h = createHarness({ initialSetting: ['codex-security'] });
    expect(await runGrantNativeReviewScanner(h.deps, 'unknown-scanner')).toEqual({
      outcome: 'invalid-scanner'
    });
    expect(await runGrantNativeReviewScanner(h.deps, { scanner: 'other' })).toEqual({
      outcome: 'invalid-scanner'
    });
    expect(await runRevokeNativeReviewScanner(h.deps, 123)).toEqual({
      outcome: 'invalid-scanner'
    });
    expect(h.settingUpdates).toEqual([]);
    expect(h.bindingHistory).toEqual([]);
    expect(h.auditEntries).toEqual([]);
    expect(h.uiMessages.filter((m) => m.startsWith('warn:'))).toHaveLength(3);
  });

  it('handles inspect failures and unresolved executables (not-found and not-executable)', async () => {
    const inspectErr = createHarness({
      inspectResult: { throwError: new Error('EACCES stat failed') }
    });
    expect(await runGrantNativeReviewScanner(inspectErr.deps)).toEqual({
      outcome: 'write-failed',
      scanner: 'codex-security'
    });
    expect(inspectErr.getBinding()).toBeNull();
    expect(inspectErr.getSetting()).toBeUndefined();
    expect(inspectErr.auditEntries).toEqual([]);
    expect(inspectErr.uiMessages.some((m) => m.startsWith('error:'))).toBe(true);

    for (const cause of ['not-found', 'not-executable'] as const) {
      const unresolved = createHarness({ inspectResult: { ok: false, cause } });
      expect(await runGrantNativeReviewScanner(unresolved.deps, { scanner: 'codex-security' })).toEqual({
        outcome: 'unresolved',
        scanner: 'codex-security',
        cause
      });
      expect(unresolved.getBinding()).toBeNull();
      expect(unresolved.getSetting()).toBeUndefined();
      expect(unresolved.auditEntries).toEqual([]);
      expect(unresolved.uiMessages.some((m) => m.startsWith('warn:'))).toBe(true);
    }
  });

  it('records denied audit entry on modal decline and makes zero mutations on modal throw', async () => {
    const declined = createHarness({ confirmResult: false });
    expect(await runGrantNativeReviewScanner(declined.deps)).toEqual({
      outcome: 'denied',
      scanner: 'codex-security'
    });
    expect(declined.getBinding()).toBeNull();
    expect(declined.getSetting()).toBeUndefined();
    expect(declined.auditEntries).toHaveLength(1);
    expect(declined.auditEntries[0]).toMatchObject({
      eventType: 'scanner-consent-changed',
      outcome: 'info',
      payload: { scanner: 'codex-security', action: 'denied' }
    });

    const modalThrows = createHarness({
      confirmResult: { throwError: new Error('dialog dismissed unexpectedly') }
    });
    expect(await runGrantNativeReviewScanner(modalThrows.deps)).toEqual({
      outcome: 'denied',
      scanner: 'codex-security'
    });
    expect(modalThrows.getBinding()).toBeNull();
    expect(modalThrows.getSetting()).toBeUndefined();
    expect(modalThrows.auditEntries).toEqual([]);
    expect(modalThrows.logs.some((l) => l.includes('modal-failed'))).toBe(true);
  });

  it('refuses post-modal when workspace trust or window primacy is lost while modal was open', async () => {
    let trusted = true;
    const lostTrust = createHarness({
      confirmResult: true,
      onConfirm: () => {
        trusted = false;
      },
      isWorkspaceTrusted: () => trusted,
      hasPrimacy: () => true
    });
    expect(await runGrantNativeReviewScanner(lostTrust.deps)).toEqual({
      outcome: 'denied',
      scanner: 'codex-security'
    });
    expect(lostTrust.getBinding()).toBeNull();
    expect(lostTrust.getSetting()).toBeUndefined();
    expect(lostTrust.auditEntries).toEqual([]);
    expect(lostTrust.logs.some((l) => l.includes('workspace-untrusted'))).toBe(true);

    let primacy = true;
    const lostPrimacy = createHarness({
      confirmResult: true,
      onConfirm: () => {
        primacy = false;
      },
      isWorkspaceTrusted: () => true,
      hasPrimacy: async () => primacy
    });
    expect(await runGrantNativeReviewScanner(lostPrimacy.deps)).toEqual({
      outcome: 'denied',
      scanner: 'codex-security'
    });
    expect(lostPrimacy.getBinding()).toBeNull();
    expect(lostPrimacy.getSetting()).toBeUndefined();
    expect(lostPrimacy.auditEntries).toEqual([]);
    expect(lostPrimacy.logs.some((l) => l.includes('ownership-lost'))).toBe(true);
  });

  it('rolls back binding when global settings write throws: no prior binding, prior valid binding, future-schema, and rollback error', async () => {
    // 1. No prior binding -> revoked.
    const noPrior = createHarness({
      initialBinding: null,
      initialSetting: [],
      onConfigUpdate: () => {
        throw new Error('settings.json read-only');
      }
    });
    expect(await runGrantNativeReviewScanner(noPrior.deps)).toEqual({
      outcome: 'write-failed',
      scanner: 'codex-security'
    });
    expect(noPrior.getBinding()).toBeNull();
    expect(noPrior.getSetting()).toEqual([]);
    expect(noPrior.auditEntries).toEqual([]);
    expect(noPrior.bindingHistory.map((e) => e.op)).toEqual(['record', 'revoke']);

    // 2. Prior valid binding -> old fingerprint restored.
    const previousFp = makeFingerprint('0.8.0', 'b'.repeat(64));
    const withPrior = createHarness({
      initialBinding: makeBinding(previousFp),
      initialSetting: [],
      onConfigUpdate: () => {
        throw new Error('settings.json read-only');
      }
    });
    expect(await runGrantNativeReviewScanner(withPrior.deps)).toEqual({
      outcome: 'write-failed',
      scanner: 'codex-security'
    });
    expect(withPrior.getBinding()).toEqual(makeBinding(previousFp));
    expect(withPrior.getSetting()).toEqual([]);
    expect(withPrior.auditEntries).toEqual([]);
    expect(withPrior.bindingHistory).toEqual([
      { op: 'record', fp: withPrior.defaultFp },
      { op: 'record', fp: previousFp }
    ]);

    // 3. Prior future-schema binding -> revoked instead of attempting to re-record future schema.
    const futureSchema = createHarness({
      initialBinding: 'future-schema',
      initialSetting: [],
      onConfigUpdate: () => {
        throw new Error('settings.json read-only');
      }
    });
    expect(await runGrantNativeReviewScanner(futureSchema.deps)).toEqual({
      outcome: 'write-failed',
      scanner: 'codex-security'
    });
    expect(futureSchema.getBinding()).toBeNull();
    expect(futureSchema.getSetting()).toEqual([]);
    expect(futureSchema.auditEntries).toEqual([]);
    expect(futureSchema.bindingHistory.map((e) => e.op)).toEqual(['record', 'revoke']);

    // 4. Rollback itself throws -> warning logged, still returns write-failed cleanly.
    const rollbackFails = createHarness({
      initialBinding: null,
      initialSetting: [],
      onConfigUpdate: () => {
        throw new Error('settings write failed');
      },
      onRevokeBinding: () => {
        throw new Error('memento unavailable');
      }
    });
    expect(await runGrantNativeReviewScanner(rollbackFails.deps)).toEqual({
      outcome: 'write-failed',
      scanner: 'codex-security'
    });
    expect(rollbackFails.logs.some((l) => l.includes('rollback-failed'))).toBe(true);
    expect(rollbackFails.auditEntries).toEqual([]);
  });

  it('grants cleanly using inspect globalValue and tolerates audit append failure', async () => {
    expect(scannerConsentApproveLabel('codex-security')).toContain('codex-security');
    const h = createHarness({
      initialSetting: [],
      useInspect: true,
      onAuditAppend: () => {
        throw new Error('disk full');
      }
    });
    const res = await runGrantNativeReviewScanner(h.deps, 'codex-security');
    expect(res).toEqual({
      outcome: 'granted',
      scanner: 'codex-security',
      fingerprintDigest: h.defaultFp.digest
    });
    expect(h.getBinding()).toEqual(makeBinding(h.defaultFp));
    expect(h.getSetting()).toEqual(['codex-security']);
    expect(h.settingUpdates[0]?.target).toBe(CONFIGURATION_TARGET_GLOBAL);
    expect(h.logs.some((l) => l.includes('audit-append-failed'))).toBe(true);
  });

  it('revokes fail-closed when already absent, when binding clear fails, or when settings update fails', async () => {
    // 1. Neither binding nor setting present -> already-absent.
    const absent = createHarness({ initialSetting: [], initialBinding: null });
    expect(await runRevokeNativeReviewScanner(absent.deps)).toEqual({
      outcome: 'already-absent',
      scanner: 'codex-security'
    });
    expect(absent.auditEntries).toEqual([]);

    // 2. Binding clear fails -> global setting is STILL removed, partial revocation audited, returns write-failed.
    const fp = makeFingerprint('0.9.1', 'c'.repeat(64));
    const bindingClearFails = createHarness({
      initialSetting: ['codex-security'],
      initialBinding: makeBinding(fp),
      onRevokeBinding: () => {
        throw new Error('memento write error');
      }
    });
    expect(await runRevokeNativeReviewScanner(bindingClearFails.deps)).toEqual({
      outcome: 'write-failed',
      scanner: 'codex-security'
    });
    expect(bindingClearFails.getSetting()).toEqual([]);
    expect(bindingClearFails.getBinding()).toEqual(makeBinding(fp));
    expect(bindingClearFails.auditEntries).toHaveLength(1);
    expect(bindingClearFails.auditEntries[0]).toMatchObject({
      outcome: 'success',
      payload: {
        scanner: 'codex-security',
        action: 'revoked',
        removedSetting: true,
        clearedBinding: false
      }
    });

    // 3. Global setting write fails -> workspace binding is STILL cleared, partial revocation audited, returns write-failed.
    const settingWriteFails = createHarness({
      initialSetting: ['codex-security'],
      initialBinding: makeBinding(fp),
      onConfigUpdate: () => {
        throw new Error('settings.json read-only');
      }
    });
    expect(await runRevokeNativeReviewScanner(settingWriteFails.deps)).toEqual({
      outcome: 'write-failed',
      scanner: 'codex-security'
    });
    expect(settingWriteFails.getBinding()).toBeNull();
    expect(settingWriteFails.getSetting()).toEqual(['codex-security']);
    expect(settingWriteFails.auditEntries).toHaveLength(1);
    expect(settingWriteFails.auditEntries[0]).toMatchObject({
      outcome: 'success',
      payload: {
        scanner: 'codex-security',
        action: 'revoked',
        removedSetting: false,
        clearedBinding: true
      }
    });

    // 4. Both succeed -> revoked, binding cleared, setting removed, audited.
    const okRevoke = createHarness({
      initialSetting: ['codex-security'],
      initialBinding: makeBinding(fp),
      useInspect: true
    });
    expect(await runRevokeNativeReviewScanner(okRevoke.deps)).toEqual({
      outcome: 'revoked',
      scanner: 'codex-security',
      removedSetting: true,
      clearedBinding: true
    });
    expect(okRevoke.getBinding()).toBeNull();
    expect(okRevoke.getSetting()).toEqual([]);
    expect(okRevoke.auditEntries).toHaveLength(1);
    expect(okRevoke.auditEntries[0]).toMatchObject({
      outcome: 'success',
      payload: {
        scanner: 'codex-security',
        action: 'revoked',
        removedSetting: true,
        clearedBinding: true
      }
    });
  });
});
