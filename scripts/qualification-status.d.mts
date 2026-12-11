// FR-R9-05 (FR-003, FR-004) — type declarations for `qualification-status.mjs`.
import type { QualificationAdvisoryVerdict, QualificationRecord } from './backend-qualification.mjs';

export type ParsedQualificationStatusArgs =
  | {
      readonly ok: true;
      readonly warnOnly: boolean;
      readonly strict: boolean;
      readonly recordPath: string;
      readonly now: string | null;
      readonly head: string | null;
    }
  | { readonly ok: false; readonly error: string };

export declare function parseQualificationStatusArgs(
  argv: readonly string[]
): ParsedQualificationStatusArgs;

export declare function inspectQualificationStatus(deps?: {
  readonly recordPath?: string;
  readonly head?: string | null;
  readonly now?: string;
  readonly readRecord?: () => QualificationRecord | null;
  readonly readHeadCommit?: () => string | null;
  readonly probeInstalledVersions?: () => Record<string, string | null>;
  readonly changedQualificationPaths?: (
    commit: string | null | undefined,
    head?: string
  ) => string[] | null;
  readonly computeQualificationSourceFingerprint?: () => string | null;
}): QualificationAdvisoryVerdict;

export declare function formatQualificationStatus(
  advisory: QualificationAdvisoryVerdict
): readonly string[];

export declare function qualificationStatusExitCode(
  advisory: QualificationAdvisoryVerdict,
  options?: { readonly warnOnly?: boolean; readonly strict?: boolean }
): 0 | 1;

export declare function formatCompactQualificationWarning(
  advisory: QualificationAdvisoryVerdict,
  prefix?: string
): string | null;
