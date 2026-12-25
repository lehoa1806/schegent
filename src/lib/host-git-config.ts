/**
 * Review gap GC-11 (2026-11-12) — config overrides every host spawn of git carries.
 *
 * A host git call runs inside the operator's repository, so the repository's own config would
 * otherwise decide what else runs: `core.fsmonitor` names a program git runs on `status` and
 * `diff`, and `.git/hooks` or a repository `core.hooksPath` runs on `merge`, `checkout` and
 * `commit`. Command-line `-c` outranks every config file, so these two switch both off.
 *
 * `/dev/null` as the hooks directory works because git looks hooks up as `<dir>/<name>`, and no
 * such path can exist under it on any platform git runs on.
 *
 * Two more repository-named programs are handled per call, not here. A host `diff` that writes a
 * patch passes `--no-ext-diff --no-textconv`, so neither `diff.external` nor a
 * `diff.<driver>.textconv` runs (a textconv also replaced the file's content in the patch). The
 * only host merge is `merge --ff-only`, which never invokes a merge driver. Clean and smudge
 * filters stay on by decision: switching them off would make `add -A` in a lane store the raw
 * worktree bytes, which for an encrypting filter is the plaintext.
 */
export const HOST_GIT_CONFIG_OVERRIDES: readonly string[] = Object.freeze([
  '-c',
  'core.fsmonitor=false',
  '-c',
  'core.hooksPath=/dev/null'
]);

/** `args` with {@link HOST_GIT_CONFIG_OVERRIDES} in front, as git's global options. */
export function withHostGitConfig(args: readonly string[]): string[] {
  return [...HOST_GIT_CONFIG_OVERRIDES, ...args];
}

/**
 * Round 10 M110 — environment variables stripped from every host Git call
 * case-insensitively so an inherited `GIT_DIR`, `GIT_INDEX_FILE`, or config
 * redirect from a parent shell/git process cannot redirect host git reads or
 * writes to another repository.
 */
export const HOST_GIT_STRIPPED_ENV: readonly string[] = Object.freeze([
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_COMMON_DIR',
  'GIT_NAMESPACE',
  'GIT_SHALLOW_FILE',
  'GIT_REPLACE_REF_BASE',
  'GIT_ATTR_SOURCE',
  'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_COUNT',
  'GIT_LITERAL_PATHSPECS',
  'GIT_GLOB_PATHSPECS',
  'GIT_NOGLOB_PATHSPECS',
  'GIT_ICASE_PATHSPECS',
  'GIT_PREFIX',
  'GIT_EXEC_PATH',
  'GIT_CONFIG_GLOBAL',
  'GIT_CONFIG_SYSTEM',
  'GIT_CONFIG',
  'GIT_EXTERNAL_DIFF',
  'GIT_TEMPLATE_DIR',
  'GIT_SSH_COMMAND',
  'GIT_SSH',
  'GIT_ASKPASS',
  'SSH_ASKPASS',
  'GIT_PAGER',
  'GIT_EDITOR',
  'GIT_SEQUENCE_EDITOR'
]);

const HOST_GIT_STRIPPED_SET = new Set(HOST_GIT_STRIPPED_ENV);
const HOST_GIT_STRIPPED_PREFIXES: readonly string[] = Object.freeze([
  'GIT_CONFIG_KEY_',
  'GIT_CONFIG_VALUE_'
]);

function isStrippedHostGitEnvKey(key: string): boolean {
  const upper = key.toUpperCase();
  if (HOST_GIT_STRIPPED_SET.has(upper)) return true;
  for (const prefix of HOST_GIT_STRIPPED_PREFIXES) {
    if (upper.startsWith(prefix)) return true;
  }
  return false;
}

/**
 * Copy `base`, drop {@link HOST_GIT_STRIPPED_ENV} and `GIT_CONFIG_KEY_*` /
 * `GIT_CONFIG_VALUE_*` case-insensitively, and set `GIT_TERMINAL_PROMPT=0`.
 */
export function buildHostGitEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(base)) {
    if (value === undefined) continue;
    if (isStrippedHostGitEnvKey(key)) continue;
    if (key.toUpperCase() === 'GIT_TERMINAL_PROMPT') continue;
    env[key] = value;
  }
  env.GIT_TERMINAL_PROMPT = '0';
  return env;
}

/**
 * Round 10 M110 — generous timeouts for host Git spawns outside the lane engine.
 * Metadata reads (`rev-parse`, `symbolic-ref`, `show-ref`) use 30 s; whole-tree
 * `diff` and `status` captures use 60 s to match the lane engine's bound.
 */
export const HOST_GIT_READ_TIMEOUT_MS = 30_000;
export const HOST_GIT_DIFF_TIMEOUT_MS = 60_000;

const MAX_BUFFER_ERROR_CODE = 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';

/** Typed failure raised when a host Git subprocess exceeds its timeout. */
export class HostGitTimeoutError extends Error {
  constructor(
    public readonly subcommand: string,
    public readonly timeoutMs: number
  ) {
    super(`host git ${subcommand} timed out after ${timeoutMs} ms`);
    this.name = 'HostGitTimeoutError';
  }
}

/**
 * True when a `child_process.execFile` rejection came from its `timeout` firing
 * rather than a `maxBuffer` kill or normal non-zero exit.
 */
export function isHostGitTimeoutError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const candidate = error as { killed?: unknown; code?: unknown };
  if (candidate.code === MAX_BUFFER_ERROR_CODE) return false;
  return candidate.killed === true;
}
