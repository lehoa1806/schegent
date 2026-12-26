/**
 * Feature 352 (`S04`) — Pure scanner-admission contract interfaces split out of
 * `scanner-admission.ts` so `spawn-admission-gate.ts` and `native-review-launch.ts`
 * can reference them without closing a type-import cycle.
 */

import type {
  ExecutableUnresolvedCause,
  FingerprintRecord,
  ReviewScannerId,
  SpawnAdmissionDecision
} from '../../contracts/containment-qualification';

export type ResolvedScannerExecutable =
  | { readonly ok: true; readonly resolvedPath: string; readonly binaryDigest: string }
  | { readonly ok: false; readonly cause: ExecutableUnresolvedCause };

export interface ScannerAdmissionGate {
  admitScanner(input: {
    readonly scanner: ReviewScannerId;
    readonly runId: string | undefined;
    readonly env?: Readonly<Record<string, string>>;
    readonly cancellationSignal?: AbortSignal;
  }): Promise<SpawnAdmissionDecision>;
  inspectScannerForConsent(input: {
    readonly scanner: ReviewScannerId;
    readonly env?: Readonly<Record<string, string>>;
    readonly cancellationSignal?: AbortSignal;
  }): Promise<
    | { readonly ok: true; readonly fingerprint: FingerprintRecord; readonly resolvedPath: string; readonly binaryDigest: string }
    | { readonly ok: false; readonly cause: ExecutableUnresolvedCause }
  >;
}
