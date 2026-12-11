// FR-R9-05 (FR-005, FR-006) — type declarations for `verify-deterministic.mjs`.
import type { DeterministicReviewClock } from './review-cadence.mjs';

export declare const DETERMINISTIC_STEPS: readonly string[];
export declare const CALENDAR_TEST_FILES: readonly string[];

export type ParsedDeterministicArgs =
  | {
      readonly ok: true;
      readonly printPlan: boolean;
      readonly calendar: boolean;
      readonly referenceTime: string | null;
    }
  | { readonly ok: false; readonly error: string };

export interface DeterministicPlan {
  readonly steps: readonly string[];
  readonly excludedSuites: readonly string[];
  readonly clock: DeterministicReviewClock;
  readonly env: NodeJS.ProcessEnv;
}

export interface DeterministicRunResult {
  readonly ok: boolean;
  readonly exitCode: number;
  readonly failedStep: string | null;
  readonly plan: DeterministicPlan;
  readonly executed: readonly { readonly step: string; readonly exitCode: number }[];
}

export declare function parseDeterministicArgs(argv: readonly string[]): ParsedDeterministicArgs;

export declare function buildDeterministicPlan(options?: {
  readonly referenceTime?: string | null;
  readonly cwd?: string;
  readonly baseEnv?: Readonly<Record<string, string | undefined>>;
  readonly readCommitTimestamp?: (cwd: string) => string;
}): DeterministicPlan;

export declare function runDeterministicVerification(options?: {
  readonly referenceTime?: string | null;
  readonly cwd?: string;
  readonly baseEnv?: Readonly<Record<string, string | undefined>>;
  readonly spawn?: typeof import('node:child_process').spawnSync;
  readonly readCommitTimestamp?: (cwd: string) => string;
  readonly log?: (line: string) => void;
}): DeterministicRunResult;

export interface CalendarRunResult {
  readonly ok: boolean;
  readonly exitCode: number;
  readonly files: readonly string[];
}

export declare function runCalendarVerification(options?: {
  readonly cwd?: string;
  readonly baseEnv?: Readonly<Record<string, string | undefined>>;
  readonly spawn?: typeof import('node:child_process').spawnSync;
  readonly log?: (line: string) => void;
}): CalendarRunResult;
