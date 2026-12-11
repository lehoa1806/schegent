import type {
  BuildIdentityValue,
  BuildReuseReason,
  BuildReuseVerdict,
  EvaluateBuildReuseOptions,
  WriteBuildStampOptions
} from './build-reuse.mjs';

export interface RunWebviewBuildOptions {
  readonly root?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly readIdentity?: (opts: { readonly env?: Readonly<Record<string, string | undefined>> }) => BuildIdentityValue;
  readonly evaluate?: (options: EvaluateBuildReuseOptions) => BuildReuseVerdict;
  readonly writeStamp?: (options: WriteBuildStampOptions) => boolean;
  readonly runVite?: () => number;
}

export interface RunWebviewBuildOutcome {
  readonly status: number;
  readonly reused: boolean;
  readonly reason: BuildReuseReason;
}

export function runWebviewBuild(options?: RunWebviewBuildOptions): RunWebviewBuildOutcome;
