export const BUILD_STAMP_VERSION: 1;
export const FORCE_REBUILD_ENV: 'SCHEGENT_FORCE_REBUILD';
export const DEFAULT_STAMP_DIR: '.tmp/build-freshness';

export type BuildHalf = 'host' | 'webview';
export type BuildMode = 'development' | 'production';

export interface BuildIdentityValue {
  readonly commit: string;
  readonly dirty: boolean | 'unknown';
  readonly mode: BuildMode;
}

export interface BuildOutputDigest {
  readonly file: string;
  readonly digest: string;
  readonly bytes: number;
}

export type BuildReuseReason =
  | 'up-to-date'
  | 'force-rebuild'
  | 'unknown-identity'
  | 'unscannable-inputs'
  | 'missing-stamp'
  | 'corrupt-stamp'
  | 'inputs-changed'
  | 'mode-changed'
  | 'commit-changed'
  | 'dirty-state-changed'
  | 'module-graph-mismatch'
  | 'outputs-changed'
  | 'mtime-stale';

export interface EvaluateBuildReuseOptions {
  readonly half: BuildHalf;
  readonly root?: string;
  readonly stampDir?: string;
  readonly readIdentity?: (opts: { readonly env?: Readonly<Record<string, string | undefined>> }) => BuildIdentityValue;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly checkMtimeFreshness?: (half: BuildHalf, root: string) => boolean;
}

export interface BuildReuseVerdict {
  readonly reuse: boolean;
  readonly reason: BuildReuseReason;
  readonly stampPath: string;
  readonly inputDigest: string | null;
  readonly identity: BuildIdentityValue;
}

export interface WriteBuildStampOptions {
  readonly half: BuildHalf;
  readonly root?: string;
  readonly stampDir?: string;
  readonly inputDigest: string | null;
  readonly identity: BuildIdentityValue;
  readonly readIdentity?: (opts: { readonly env?: Readonly<Record<string, string | undefined>> }) => BuildIdentityValue;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly now?: () => string;
}

export function computeBuildInputDigest(half: BuildHalf, root?: string): string | null;
export function snapshotBuildOutputs(
  half: BuildHalf,
  root?: string,
  mode?: BuildMode
): BuildOutputDigest[] | null;
export function stampFilePath(half: BuildHalf, root?: string, stampDir?: string): string;
export function evaluateBuildReuse(options: EvaluateBuildReuseOptions): BuildReuseVerdict;
export function writeBuildFreshnessStamp(options: WriteBuildStampOptions): boolean;
