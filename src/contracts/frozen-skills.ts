// FR-R9-01 (`S2` / `P3(b)`) — pure contracts for enqueue-time workspace skill snapshots
// persisted additively on `WorkflowRunPipeline.frozenSkills` (no SQLite schema bump).
//
// Zero acting-layer imports; zero `vscode` imports.

export const SKILL_REFERENCE_FORMS = ['named-skill', 'inline-instruction'] as const;
export type SkillReferenceForm = (typeof SKILL_REFERENCE_FORMS)[number];

export const FROZEN_SKILL_STATUSES = ['frozen', 'unresolved', 'unreadable'] as const;
export type FrozenSkillStatus = (typeof FROZEN_SKILL_STATUSES)[number];

export const FROZEN_SKILL_UNREADABLE_REASONS = [
  'symlink',
  'not-a-regular-file',
  'size-limit-exceeded',
  'total-bytes-limit-exceeded',
  'skill-count-limit-exceeded',
  'escapes-root',
  'invalid-name',
  'io-failed'
] as const;
export type FrozenSkillUnreadableReason = (typeof FROZEN_SKILL_UNREADABLE_REASONS)[number];

/** Maximum UTF-8 bytes captured for a single referenced skill file (128 KiB). */
export const MAX_FROZEN_SKILL_BYTES = 128 * 1024;
/** Maximum skill snapshots recorded for any single Phase. */
export const MAX_FROZEN_SKILLS_PER_PHASE = 16;
/** Maximum combined UTF-8 bytes captured across all frozen skills in one pipeline freeze (512 KiB). */
export const MAX_FROZEN_SKILL_TOTAL_BYTES = 512 * 1024;
/** Maximum characters permitted in a normalized skill identifier. */
export const MAX_SKILL_NAME_CHARS = 128;

/** Strict canonical digest format (`sha256:<64 lowercase hex>`). */
export const FROZEN_SKILL_SHA256_RE = /^sha256:[0-9a-f]{64}$/;

/** Strict normalized skill name grammar (rejects traversal, slashes, whitespace, leading `-`). */
export const FROZEN_SKILL_NAME_RE = /^[a-zA-Z][a-zA-Z0-9._:-]{0,127}$/;

/** Immutable enqueue-time snapshot of one referenced skill inside a frozen pipeline. */
export interface FrozenSkillSnapshot {
  readonly phaseId: string;
  readonly skillName: string;
  readonly referenceForm: SkillReferenceForm;
  readonly sourceToken: string;
  readonly relativePath: string | null;
  readonly status: FrozenSkillStatus;
  readonly body?: string;
  readonly sha256?: string;
  readonly byteLength?: number;
  readonly unreadableReason?: FrozenSkillUnreadableReason;
  readonly capturedAt: string;
}

/**
 * Raised fail-closed before spawn when a persisted `'frozen'` skill snapshot fails
 * SHA-256 or byte-length integrity verification at dispatch or resume.
 */
export class FrozenSkillIntegrityError extends Error {
  public readonly code = 'frozen-skill-integrity-mismatch' as const;

  public constructor(
    public readonly phaseId: string,
    public readonly skillName: string,
    public readonly reason:
      | 'missing-fields'
      | 'invalid-metadata'
      | 'size-limit-exceeded'
      | 'total-bytes-limit-exceeded'
      | 'byte-length-mismatch'
      | 'digest-mismatch'
      | 'manifest-mismatch'
  ) {
    super(
      `Frozen skill snapshot integrity check failed for phase '${phaseId}', skill '${skillName}' (${reason}).`
    );
    this.name = 'FrozenSkillIntegrityError';
  }
}

export function isFrozenSkillIntegrityError(error: unknown): error is FrozenSkillIntegrityError {
  return error instanceof FrozenSkillIntegrityError;
}
