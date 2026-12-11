export const UNAVAILABLE_PROVENANCE_MARKER: '(pre-rewrite provenance unavailable)';
export const RELEASE_EVIDENCE_DOCS: readonly ['README.md', 'docs/release/preview-rc-evidence.md'];

export type PinKind = 'commit-pin' | 'gate-archive-path' | 'archived-gate-short-pin';
export type OwningRepo = 'repo' | 'workspace';
export type PinProvenance = 'live' | 'pre-rewrite-unavailable';

export interface ReleaseEvidencePin {
  readonly document: string;
  readonly line: number;
  readonly kind: PinKind;
  readonly token: string;
  readonly owningRepo: OwningRepo;
  readonly provenance: PinProvenance;
}

export interface ReleaseProvenanceFailure {
  readonly document: string;
  readonly line: number;
  readonly code:
    | 'unresolved-live-commit'
    | 'stale-unavailable-marker'
    | 'missing-gate-archive'
    | 'invalid-gate-archive'
    | 'mismatched-archive-head';
  readonly token: string;
  readonly message: string;
}

export interface ReleaseProvenanceDocument {
  readonly path: string;
  readonly content: string;
}

export interface VerifyReleaseEvidenceOptions {
  readonly repoRoot?: string;
  readonly workspaceRoot?: string | null;
  readonly documents?: readonly ReleaseProvenanceDocument[];
  readonly resolveCommit?: (owningRepo: OwningRepo, sha: string) => string | null;
  readonly listGateRecords?: () => readonly string[];
  readonly readGateRecord?: (relPath: string) => string | null;
}

export interface VerifyReleaseEvidenceResult {
  readonly ok: boolean;
  readonly checked: number;
  readonly unavailableHistorical: number;
  readonly failures: readonly ReleaseProvenanceFailure[];
}

export function detectWorkspaceRoot(repoRoot?: string): string | null;
export function extractReleasePins(documentRelPath: string, markdown: string): ReleaseEvidencePin[];
export function verifyReleaseEvidenceProvenance(
  options?: VerifyReleaseEvidenceOptions
): VerifyReleaseEvidenceResult;
