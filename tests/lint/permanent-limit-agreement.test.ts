import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { envelopePresent } from './envelope-presence';

/**
 * FR-R3-083 (T1149) — three documents must agree that these limits are permanent,
 * and a gate fails when any one of them stops saying so.
 *
 * WHY THIS NEEDS A GATE AT ALL
 *
 * A permanent limit is the easiest kind of statement to lose. It describes
 * something that is not going to change, so nobody revisits it; and it lives in
 * three places at once, because an operator, an architect and a maintainer each
 * arrive from a different direction. The failure is not that someone argues with
 * it — it is that one copy gets rewritten during an unrelated edit and now two
 * documents disagree about whether the product is going to close a hole.
 *
 * `FR-R3-063` established that a documented invariant with no mechanical guard is
 * a defect rather than a convention. This is that rule applied to the one class of
 * statement whose whole value is that it stays put.
 *
 * WHAT IS BOUND, AND WHAT IS SEPARATE
 *
 * Three documents state the SAME limit — the native-binding decision — from three
 * angles: the record itself (the authority), `docs/operations/backends.md` (the
 * operator's view of the Job Object escape), and the migration ledger (the
 * mechanism's view of `openat`/`renameat`).
 *
 * `workspace-ownership-fencing.md` is checked as its OWN assertion, not as a fourth
 * copy. Its limit is a different one — the mount's exclusive-create atomicity —
 * and `FR-R3-083` §5 requires the `FR-R3-040` disclosure be strengthened to
 * *permanent* without being duplicated into a second authority. So it must say
 * `permanent` and must cite the record; it must not restate the record's reasoning.
 *
 * HERMETIC (FR-R3-033, T1118a): file sets are read with `readFileSync`, never by
 * spawning a binary this project does not declare.
 */
const REPO_ROOT = resolve(__dirname, '..', '..');
const WORKSPACE_ROOT = resolve(REPO_ROOT, '..');
const HAS_ENVELOPE = envelopePresent();

const RECORD = 'docs/architecture/native-binding-decision.md';
const OPERATIONS = 'docs/user/backends-and-sandboxing.md';
const LEDGER = 'tests/lint/safe-open-migration.test.ts';
const FENCING_ADR = 'docs/architecture/workspace-ownership-fencing.md';

function readRepo(relPath: string): string {
  return readFileSync(resolve(REPO_ROOT, ...relPath.split('/')), 'utf8');
}
function readWorkspace(relPath: string): string {
  return readFileSync(resolve(WORKSPACE_ROOT, ...relPath.split('/')), 'utf8');
}

const BOUND_DOCUMENTS: readonly {
  readonly path: string;
  readonly what: string;
  readonly scope: 'repo' | 'workspace';
}[] = [
  { path: RECORD, what: 'the decision itself', scope: 'workspace' },
  { path: OPERATIONS, what: "the operator's view of the Job Object escape", scope: 'repo' },
  { path: LEDGER, what: "the mechanism's view of the openat/renameat residuals", scope: 'repo' }
];

describe('permanent-limit agreement (FR-R3-083)', () => {
  it.each(BOUND_DOCUMENTS)('$path states the limit is permanent ($what)', ({ path, scope }) => {
    if (scope === 'workspace' && !HAS_ENVELOPE) return;
    const body = scope === 'workspace' ? readWorkspace(path) : readRepo(path);
    expect(body).toMatch(/PERMANENT|Permanent limit|permanent, not current|permanently|permanent limit/i);
  });

  it('safe-open-migration ledger cites the decision record rather than re-arguing it', () => {
    expect(readRepo(LEDGER)).toContain('native-binding-decision.md');
  });

  it.skipIf(!HAS_ENVELOPE)('keeps the fencing ADR as its own assertion, not a fourth copy', () => {
    const adr = readWorkspace(FENCING_ADR);
    expect(adr).toMatch(/permanent, not current|permanently/);
    expect(adr).toContain('native-binding-decision.md');
    expect(adr).not.toContain('prebuild matrix');
  });

  it.skipIf(!HAS_ENVELOPE)('fails loudly if the record itself stops taking a decision', () => {
    const record = readWorkspace(RECORD);
    expect(record).toContain('DECIDED');
    expect(record).toMatch(/rejected/);
    expect(record).toMatch(/reverse|reopen/i);
  });
});
