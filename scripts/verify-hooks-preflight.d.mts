// FR-R9-05 (FR-001, FR-002) — type declarations for `verify-hooks-preflight.mjs`.

export interface HookPreflightResult {
  readonly layout: 'nested' | 'standalone';
  readonly exitCode: 0 | 1 | 2;
  readonly delegatedScript: string | null;
  readonly stdout: string;
  readonly stderr: string;
}

export type ParsedHooksPreflightArgs =
  | { readonly ok: true; readonly workspace: string | null; readonly repo: string | null }
  | { readonly ok: false; readonly error: string };

export declare function parseHooksPreflightArgs(argv: readonly string[]): ParsedHooksPreflightArgs;

export declare function inspectStandaloneRepoHooks(
  repoDir: string,
  options?: {
    readonly spawn?: typeof import('node:child_process').spawnSync;
    readonly env?: NodeJS.ProcessEnv;
  }
): HookPreflightResult;

export declare function runHooksPreflight(options?: {
  readonly repoDir?: string;
  readonly workspaceDir?: string | null;
  readonly spawn?: typeof import('node:child_process').spawnSync;
  readonly env?: NodeJS.ProcessEnv;
}): HookPreflightResult;
