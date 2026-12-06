// The declaration side of `test-affected.mjs`, so `typecheck:tests` can see the planner without the
// script becoming TypeScript. Same arrangement as `gate-distance.d.mts`.

/** One changed path, relative to the repository root. `?` is an untracked file. */
export interface AffectedChange {
  readonly status: string;
  readonly path: string;
}

export type AffectedPlan =
  | { readonly kind: 'none' }
  | { readonly kind: 'full'; readonly trigger: string; readonly reason: string }
  | { readonly kind: 'affected'; readonly related: readonly string[]; readonly webviewChanged: boolean };

/** Decides what to run for a set of changed paths. */
export function planAffectedRun(changes: readonly AffectedChange[]): AffectedPlan;

/** Parses `git diff --name-status -z --no-renames`. */
export function parseNameStatus(text: string): AffectedChange[];

/** Parses `git ls-files --others --exclude-standard -z` as untracked changes. */
export function parseUntracked(text: string): AffectedChange[];

/** The number of test files a Vitest JSON report ran; zero when it names none. */
export function selectedFileCount(reportText: string): number;

/** A base ref git cannot mistake for an option. */
export function isAcceptableBaseRef(ref: string): boolean;
