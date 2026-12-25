import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import ts from 'typescript';

/**
 * FR-R3-053 — a module that writes to or reads from a path under the workspace
 * must go through `openWithinRoot`, not a raw `fs` call on a composed pathname.
 *
 * Why a gate and not a convention: the H-02 escape was not exotic. It was
 * `path.join` + `mkdir -p` + `appendFile`, the obvious way to write a file, in
 * the module whose whole job is the evidence record. Any new sink written the
 * obvious way reintroduces it, and no reviewer catches that reliably.
 *
 * HOW THE REMAINING WORK IS TRACKED
 *
 * `UNMIGRATED` is the honest state of the migration, not an exemption list.
 * Every entry is a module FR-R3-053 names and this cycle did not reach. Two
 * rules keep it from becoming permanent:
 *
 *   - Nothing may be ADDED to it. A new sink either uses the primitive or fails
 *     this gate; the list only shrinks.
 *   - An entry that no longer needs to be there fails the gate too, so a
 *     migration cannot land without striking its own line.
 *
 * That is the difference between a tracked debt and a silent cap. Sampling which
 * modules to check, or exempting by directory, is what let this class of defect
 * live in the audit writer through several reviews.
 *
 * WHAT THIS LEDGER CANNOT CLOSE (FR-R3-080, T1078)
 *
 * The walk `lstat`s each component and then opens the leaf with `O_NOFOLLOW`.
 * That closes the no-race hole — a path that IS a link, or that goes through
 * one, is refused. It does not close the window between one component's `lstat`
 * and the next syscall: an adversary who wins that interval can still swap a
 * component the walk has already passed.
 *
 * Closing it needs a handle-relative walk — `openat` against each directory's
 * descriptor — and Node exposes no `openat`; `/proc/self/fd` is Linux-only. So
 * it needs a native binding, which was a dependency decision this ledger could
 * not take.
 *
 * **That decision has now been taken, and the answer is no** —
 * `docs/architecture/native-binding-decision.md`, 2026-08-25, `FR-R3-083` stage 1. The
 * consequence for this file is `PERMANENT_LIMIT` below: the residual stops being an open follow-up
 * and becomes a stated limit, so it is never read as an `UNMIGRATED` entry awaiting a cycle that
 * will not come. `package.json` gains nothing, permanently.
 *
 * The `ATOMIC_PUBLISH_RENAME_RESIDUAL` list below is the same residual in its
 * sharpest form: `rename` cannot be made handle-relative at all without
 * `renameat`, so those sites cannot be struck by any amount of care in
 * this repository. It keeps its own list and its own assertion — that every entry is a `rename` and
 * nothing else — and joins `PERMANENT_LIMIT` by CLASSIFICATION rather than by being merged into it.
 * Merging would discard that assertion, which is the only thing that stops a module acquiring a raw
 * `open` and being sheltered by a line it earned for a `rename`.
 */
const REPO_ROOT = resolve(__dirname, '..', '..');
const SRC = resolve(REPO_ROOT, 'src');

/**
 * Raw filesystem calls that resolve a pathname, and therefore follow symlinks.
 *
 * FR-R3-078 (feature 153) added `rename`.
 * Round 10 (M115) replaced the regex matcher (`fs[a-zA-Z]*\.call(`) with a
 * TypeScript AST scanner that resolves `node:fs` / `fs` / `node:fs/promises` /
 * `fs/promises` imports across namespace, default, named, aliased, `promises`,
 * `require(...)`, and synchronous (`*Sync`) bindings so named imports like
 * `import { open } from 'node:fs/promises'` can no longer slip past this gate.
 */
const RAW_FS_CALL_NAMES = new Set([
  'appendFile',
  'writeFile',
  'readFile',
  'createWriteStream',
  'createReadStream',
  'mkdir',
  'open',
  'rename',
  'appendFileSync',
  'writeFileSync',
  'readFileSync',
  'mkdirSync',
  'openSync',
  'renameSync'
]);

const NODE_FS_SPECIFIER = /^(?:node:)?fs(?:\/promises)?$/;

/**
 * The other shape, and the one that nearly slipped past this gate:
 * `runtime-log-sink.ts` and `cli-transport-sink.ts` take their filesystem calls
 * as INJECTED function ports (`readonly appendFile?: AppendFn`), so the raw call
 * happens at the wiring site and the direct-call scanner above sees nothing.
 */
const INJECTED_FS_PORT = /\breadonly\s+\w+\??:\s*(AppendFn|WriteFileFn|MkdirFn|ReadFileFn)\b/;

function scanRawFsCallsInSource(sourceText: string, fileName = 'synthetic.ts'): readonly string[] {
  const sf = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.Latest, true);
  const namespaceNames = new Set<string>();
  const directCallNames = new Map<string, string>();
  const found: string[] = [];

  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
      if (!NODE_FS_SPECIFIER.test(stmt.moduleSpecifier.text)) continue;
      const clause = stmt.importClause;
      if (clause === undefined || clause.isTypeOnly) continue;
      if (clause.name !== undefined) {
        namespaceNames.add(clause.name.text);
      }
      const bindings = clause.namedBindings;
      if (bindings !== undefined) {
        if (ts.isNamespaceImport(bindings)) {
          namespaceNames.add(bindings.name.text);
        } else if (ts.isNamedImports(bindings)) {
          for (const element of bindings.elements) {
            if (element.isTypeOnly) continue;
            const imported = (element.propertyName ?? element.name).text;
            if (imported === 'promises') {
              namespaceNames.add(element.name.text);
            } else if (RAW_FS_CALL_NAMES.has(imported)) {
              directCallNames.set(element.name.text, imported);
            }
          }
        }
      }
    }
  }

  const recordRequireBindings = (decl: ts.VariableDeclaration): void => {
    const init = decl.initializer;
    if (
      init === undefined ||
      !ts.isCallExpression(init) ||
      !ts.isIdentifier(init.expression) ||
      init.expression.text !== 'require' ||
      init.arguments.length !== 1
    ) {
      return;
    }
    const arg = init.arguments.at(0);
    if (arg === undefined || !ts.isStringLiteral(arg) || !NODE_FS_SPECIFIER.test(arg.text)) {
      return;
    }
    if (ts.isIdentifier(decl.name)) {
      namespaceNames.add(decl.name.text);
    } else if (ts.isObjectBindingPattern(decl.name)) {
      for (const el of decl.name.elements) {
        const imported =
          el.propertyName !== undefined && ts.isIdentifier(el.propertyName)
            ? el.propertyName.text
            : ts.isIdentifier(el.name)
              ? el.name.text
              : null;
        if (imported === null || !ts.isIdentifier(el.name)) continue;
        if (imported === 'promises') {
          namespaceNames.add(el.name.text);
        } else if (RAW_FS_CALL_NAMES.has(imported)) {
          directCallNames.set(el.name.text, imported);
        }
      }
    }
  };

  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node)) {
      recordRequireBindings(node);
    }
    if (ts.isCallExpression(node)) {
      const expr = node.expression;
      if (ts.isIdentifier(expr)) {
        const mapped = directCallNames.get(expr.text);
        if (mapped !== undefined) found.push(mapped);
      } else if (ts.isPropertyAccessExpression(expr)) {
        const propName = expr.name.text;
        if (RAW_FS_CALL_NAMES.has(propName)) {
          if (ts.isIdentifier(expr.expression) && namespaceNames.has(expr.expression.text)) {
            found.push(propName);
          } else if (
            ts.isPropertyAccessExpression(expr.expression) &&
            expr.expression.name.text === 'promises' &&
            ts.isIdentifier(expr.expression.expression) &&
            namespaceNames.has(expr.expression.expression.text)
          ) {
            found.push(propName);
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sf);
  return found;
}

function hasInjectedFsPort(sourceText: string): boolean {
  const codeOnly = sourceText
    .split(/\r?\n/)
    .filter((line) => {
      const trimmed = line.trim();
      return !trimmed.startsWith('//') && !trimmed.startsWith('*') && !trimmed.startsWith('/*');
    })
    .join('\n');
  return INJECTED_FS_PORT.test(codeOnly);
}

/**
 * Modules still on a raw filesystem call, which this cycle did not reach. Each
 * is filed as follow-on work; see the item file's "what was not done".
 *
 * ELEVEN of these are NOT in the list FR-R3-053 names. The review enumerated the
 * sinks it had found by reading; this gate enumerates them by measuring, and
 * found the catalog store, the metrics rollup, the history description store,
 * the run checkpoint service, the ownership store and the cold-start audit
 * reader as well. That gap is itself a finding: the migration was scoped from a
 * hand-built list.
 */
const UNMIGRATED: readonly string[] = [
  // `services/run-request/local-input-validator.ts` struck 2026-08-26 (FR-R3-080)
  // — and the strike is a DEFECT FIX, not migration hygiene, which is the finding
  // this entry produced on its way out.
  //
  // It was carried here from `FR-R3-053` §5 and assigned to `FR-R3-080` by that
  // item's closure "so it is not orphaned". Nobody re-read the line to ask what
  // the unmigrated call actually let through. It let through this:
  // `resolveWithinWorkspace` is purely lexical, and the leaf `O_NOFOLLOW` guards
  // only the final component, so a symlinked ANCESTOR inside the workspace
  // pointing outside it satisfied the check and was never examined — the verdict
  // came back `usable` for a path that is not in the workspace. The repro is filed
  // with the envelope's bug records in `docs/features/bugs/`, under
  // `local-input-validator-ancestor-symlink` — named rather than linked, because
  // that tree is outside this repository.
  //
  // Both entry points now go through the component walk. The lexical check stays
  // and stays first, per `resolveRunOutputs`' ordering rule.
  //
  // The cost of carrying a containment gap on a debt list: a ledger entry reads
  // as "not reached yet", never as "open defect".
  // `audit/raw-transcript-writer.ts` struck 2026-08-25 (FR-R3-078, feature 153) —
  // fully migrated. The entry used to read "the APPEND path is migrated; the
  // promotion/rename and spool-root calls are not", and a partially migrated
  // module is an unmigrated one. All three are now closed: `doWriteEnd` opens
  // through `openWithinRoot` instead of re-resolving a judged pathname,
  // `finalizeRun` promotes descriptor-to-descriptor and then removes the source
  // through the contained-removal helper, and the spool root is created by
  // `ensureAnchorWithinRoot` anchored at its OS-temp parent.
  //
  // Two things this strike does NOT claim. The promotion is no longer atomic —
  // Node exposes no `renameat`, so handle-relative promotion costs `rename`'s
  // atomicity; a crash between copy and removal leaves the pending transcript
  // intact and the next finalize reclaims it. And the spool root is anchored at
  // the OS temp parent rather than beneath the workspace root, because spools
  // are deliberately outside the workspace and relocating unredacted scratch
  // into the tree a run is editing would widen the exposure. Both are recorded
  // at their call sites in the module as well as here.
  //
  // This gate is also the non-vacuity control for the promotion: the adversarial
  // fixture in tests/unit/audit/raw-transcript-writer-containment.test.ts cannot
  // discriminate the check-to-use window (the old shape refused that arrangement
  // too), and a raw `fs.rename` returning to this module fails HERE, by name.
  // `audit/verbose-diagnostic-writer.ts` struck 2026-08-24 — fully migrated. Left
  // as a comment rather than deleted silently: the ledger only shrinks, and
  // recording which line went is how that stays checkable.
  // `controller/phase-sidecar-reader.ts` struck 2026-08-25 (FR-R3-080, T1067) —
  // the read goes through the checked walk. It already opened with `O_NOFOLLOW`,
  // which the module's own comment correctly described as closing the window on
  // the FINAL component; what it said nothing about was the components ABOVE it,
  // where a link redirects the open before the kernel ever looks at the leaf.
  // The walk covers both and keeps the `O_NOFOLLOW` leaf open, so the fstat and
  // descriptor-read discipline that comment describes is unchanged. A link at
  // any depth now reports `path-symlink-redirect`, which the leaf-only ELOOP
  // branch used to report for the leaf alone.
  // `host-services/catalog-fs-adapter.ts` struck 2026-08-25 (FR-R3-069, feature 152) —
  // fully migrated: reads and writes go through `openWithinRootByPath`, the
  // store chain is created by `ensureAnchorWithinRoot` beneath the workspace
  // root, and judgments anchor at the workspace rather than at the store.
  // FR-R3-080 (T1064, feature 153) — the SEC-07 APPEND window is closed and the
  // entry stays, because the module is not fully migrated and a partially
  // migrated module is an unmigrated one.
  //
  // What changed: the append used to prove the target once and then write to the
  // PATHNAME on every line — the module's own comment said the residual out
  // loud ("a target replaced mid-run with no accompanying settings change keeps
  // its cached verdict until the next clear") and named paying `realpath` per
  // line as the only way to shrink it. It now holds the DESCRIPTOR the walk
  // produced, so the window is gone rather than narrowed, and the walk costs one
  // open per target rather than one resolution per line. The roots are still read
  // fresh on every append, so a narrowing is not inherited.
  //
  // What remains: rotation's `rename`/`unlink` and the `stat`/`readdir` reads go
  // through injected function ports, which is what this gate's `INJECTED_FS_PORT`
  // arm sees. Each destructive step proves its own path with the link form first,
  // so they are check-then-act on a pathname — the same class, on the once-per-
  // rollover half rather than the once-per-line half. Closing them means either a
  // handle-relative rename (`FR-R3-083`'s dependency question) or removing the
  // injected ports, which are this module's only test seam.
  // `metrics/metrics-rollup-reader.ts` and `metrics/metrics-rollup-writer.ts`
  // struck 2026-08-25 (FR-R3-082, T1098) — in ONE visit each, which is the cost
  // that item was deferred to avoid paying twice. The same change that migrated
  // the path calls also applied the FR-R3-050 I/O barrier, added the trim with
  // its carry-forward header, and moved both sides onto the streaming reader in
  // `metrics/metrics-rollup-stream.ts` (which is where the reads now go, and
  // which walks).
  //
  // The trim publishes through a `rename`, which is the atomic-publish residual
  // named below. It is listed there rather than here because it is the same
  // trade every durable file in this repository makes, and because `renameat`
  // is not Node's to offer.
  // FR-R3-080 (T1065, feature 153) — the SEC-07 APPEND window is closed and the
  // entry stays, for the same reason its twin `lib/runtime-log/runtime-log-sink.ts`
  // does. The append holds the descriptor the walk produced instead of writing to
  // a pathname a verdict once approved, and the configured root is re-read per
  // record so a change of scope is not inherited.
  //
  // What keeps it here: rotation's rename/unlink still act on pathnames behind
  // their own link-form verdicts, and the `appendFile` port survives as the
  // failure-injection seam for the warn-once-per-cause tests (EACCES, ENOSPC,
  // ENOENT-parent cannot be induced reliably on a real filesystem). Production
  // supplies no such port — but an injected write port is a pathname write by
  // another name, and pretending otherwise is what a ledger exists to prevent.
  // `services/history/history-description-store.ts` struck 2026-08-25
  // (FR-R3-080, feature 153) — the SEC-06 check-then-act write is migrated. The
  // `containedPathFor` verdict that used to precede it is gone from the write
  // path rather than kept in front of the walk: leaving it would have made it
  // the deciding check again, one resolution earlier than the effect. Both
  // properties it enforced survive — "under `.schegent/history/`" is structural
  // (segments derived from a ref this module minted from a `SAFE_RUN_ID`), and
  // "inside the workspace" is what the walk answers at the point of effect. The
  // read and remove paths keep the verdict, because their refs arrive from
  // persisted state an operator can edit.
  // `services/phase-log/phase-log-reader.ts` struck 2026-08-25 (FR-R3-080,
  // T1070) — the bounded tail now reads from a descriptor the walk produced. The
  // FR-R3-052 bound is untouched; only where the descriptor comes from changed.
  // `services/phase-log/phase-log-tail-session.ts` struck 2026-08-25 (FR-R3-080,
  // T1071) — same change, plus the trusted root the session needed to do it. The
  // root is REQUIRED on the session's deps rather than optional: a tail with no
  // root would open by pathname, which is the state being left. The registry
  // already held it, since it composes the file path from it.
  // `state/ownership-fs.ts` struck 2026-08-25 (FR-R3-069, feature 152). The
  // 2026-08-24 attempt was reverted because the port's containment root WAS the
  // directory `ensureDir` must create and `openWithinRoot` never creates its
  // own root — measured as every election refusing `io-failed ENOENT`. The fix
  // took both halves that note named: the workspace root threaded through
  // `createDiskOwnershipFs` as the trusted anchor, and the root-creating
  // primitive (`ensureAnchorWithinRoot`) for the store chain itself.
  // `ui/sidebar/audit-tail-coldstart.ts` struck 2026-08-25 (FR-R3-082, T1095) —
  // in one visit, which is what the item's sequencing asks for: the same change
  // that put the read through the checked walk also bounded it to the last
  // 256 KiB (`REL-07`: it read a whole audit log to show a tail, at activation,
  // over content a cloned workspace can plant). The skip is reported, so a tail
  // that starts megabytes in cannot pass for a short log.
];

/**
 * FR-R3-080 (T1068, T1069) — modules the detector matches by NAME, not by call.
 *
 * `catalog/catalog-manifest.ts` and `catalog/version-record.ts` were on
 * `UNMIGRATED` because they contain `fs.readFile(...)`. They do — but `fs` there
 * is a PARAMETER of type `CatalogFsPort`, whose `readFile` takes path SEGMENTS
 * and whose adapter (`host-services/catalog-fs-adapter.ts`) was migrated to the checked
 * walk by feature 152. Neither module imports node's filesystem at all.
 *
 * So the entries were never work; they were a false positive the ledger had been
 * carrying as debt. Striking them for a migration that never needed to happen
 * would be a false claim, so they are recorded here instead, and the assertion
 * below is what makes the claim checkable: a module on this list that acquires a
 * real `node:fs` import fails the gate.
 */
/**
 * FR-R3-053 closure decision (2026-08-25) — modules whose only raw call is on
 * their own TRUST ANCHOR, which the walk by definition cannot create.
 *
 * `openWithinRoot` trusts its root and never creates it. A module whose root is
 * outside the workspace, and beneath no higher root this extension owns, has
 * nowhere to anchor a walk — so its one `mkdir` is not debt, it is the boundary
 * the walk starts from.
 *
 * This was on `UNMIGRATED` from the beginning, correctly, because "one reasoned
 * call" is exactly what a ledger should show. Keeping it there permanently is a
 * different thing: it makes the debt count include a line that can never move,
 * which makes "drained" unreachable and therefore meaningless as a target. So
 * the reasoned call is recorded HERE, where it is still counted, still asserted,
 * and no longer confused with work.
 *
 * The assertion below is what keeps that honest: a module on this list that
 * acquires any raw call other than the anchor `mkdir` fails the gate.
 */
const TRUST_ANCHOR: readonly string[] = [
  // `context.globalStorageUri.fsPath` — VS Code's per-extension global storage.
  // Outside any workspace, and its parent is VS Code's own extension-storage
  // directory, which this extension neither owns nor may create. There is no
  // higher trusted root to anchor at; `ensureAnchorWithinRoot` resolved exactly
  // this shape for the raw-transcript spool root, and it does not apply here.
  // Every WORKSPACE-adjacent path in this module was migrated by FR-R3-053.
  'services/run-checkpoint-service.ts',
  // FR-R4-F03 (R13) — the same root, for the audit head checkpoint store: the extension's
  // per-user storage, which the walk cannot create. This module holds the anchor `mkdir` and
  // nothing else; the checkpoint directory and file beneath it go through the walk in
  // `audit/audit-checkpoint-store.ts`. The anchor and the publish rename are two modules because
  // this gate admits a module to this list or to the atomic-publish list, never both.
  'audit/audit-checkpoint-root.ts'
];

const READS_THROUGH_MIGRATED_PORT: readonly string[] = [
  'catalog/catalog-manifest.ts',
  'catalog/version-record.ts'
];

/**
 * FR-R3-078 (feature 153) — modules whose ONLY remaining raw call is the rename
 * half of an atomic publish, and what that costs.
 *
 * Widening `RAW_PATH_CALL` to cover `rename` surfaced three sites the detector
 * had never looked at. None of them is a new sink and none was written since the
 * migration: each is `write temp through the checked walk` → `fs.rename(temp,
 * final)` inside a directory the walk already proved. Two of the three
 * (`host-services/catalog-fs-adapter.ts`, `state/ownership-fs.ts`) were STRUCK from
 * `UNMIGRATED` by feature 152, and they were struck honestly — against a
 * detector that could not see a rename. That is a finding about the gate, and it
 * is recorded here rather than repaired by narrowing the regex back.
 *
 * These are listed separately from `UNMIGRATED` because the remaining exposure is
 * a different one. An unmigrated sink resolves a pathname it was handed; these
 * publish a file they created themselves, inside a directory they proved, and the
 * residual window is the same one no Node primitive can close: `rename` cannot be
 * made handle-relative without `renameat`, which needs a native binding. That
 * dependency question was `FR-R3-083`'s, it has been answered **no**
 * (`docs/architecture/native-binding-decision.md`), and this list is what consumed it: every entry
 * here is a PERMANENT limit, recorded as such in `PERMANENT_LIMIT` below.
 *
 * What is NOT permitted here: a rename of a pathname a caller supplied, or a
 * rename whose destination directory was not walked. `FR-R3-078` had one of
 * those — `raw-transcript-writer.ts`'s promotion — and it was replaced with a
 * descriptor copy rather than added to this list.
 */
/**
 * Modules on `ATOMIC_PUBLISH_RENAME_RESIDUAL` that ALSO open a directory, read-only, to sync it
 * (feature 254, FR-R4-F07, FR-039; research R22).
 *
 * A file's `sync` makes its contents durable; the directory entry that names it is a separate write, and
 * flushing it needs a descriptor on the directory itself. `openWithinRoot` refuses a directory leaf
 * (`not-a-regular-file`) by design, so the primitive cannot express this and the open is a raw one. It is
 * narrow on every axis the list above is narrow on: the flag is `'r'`, so it creates, truncates and removes
 * nothing; the directory is the parent of a file the adapter has JUST written through the checked walk, so
 * its path was proven contained for that write; and its only effect is a `sync` and a `close`. A module on
 * this list is still held to `open` and `rename` and nothing else, so it cannot shelter a `mkdir` or a
 * `writeFile`.
 */
const DIRECTORY_SYNC_OPEN: readonly string[] = [
  'host-services/catalog-fs-adapter.ts',
  'services/sqlite-store/store-relocation-files.ts'
];

const ATOMIC_PUBLISH_RENAME_RESIDUAL: readonly string[] = [
  'audit/audit-log-writer.ts',
  // FR-R4-F03 (R13) — the audit head checkpoint store. The temp file it renames FROM is written
  // through the checked walk, and a containment proof precedes the publish; the rename itself
  // cannot be handle-relative, for the reason this list exists. Its anchor `mkdir` is the other
  // module, `audit/audit-checkpoint-root.ts`, on `TRUST_ANCHOR`.
  'audit/audit-checkpoint-store.ts',
  'host-services/catalog-fs-adapter.ts',
  // FR-R3-082 (T1098) — added by the trim, which publishes a compacted rollup
  // through a rename. The temp file it renames FROM is written through the
  // checked walk; the publish itself cannot be, for the reason this list exists.
  'metrics/metrics-rollup-writer.ts',
  // FR-R4-F04 (feature 251) — the transport store's compaction. The sibling temp file it renames FROM is
  // written through the checked walk (`wx`, `0600`), a containment proof of both names precedes the
  // rename, and the destination directory is one the walk proved; the rename itself cannot be
  // handle-relative, for the reason this list exists. Every other open the store makes (the Run file,
  // the stage file, the legacy reads) goes through the walk.
  'monitor/transport/run-transport-store.ts',
  // FR-R6-F11 (research R8) — a report export's overwrite publish. The partial it renames FROM is
  // created through the checked walk (`wx`, `0600`) in the destination's resolved anchor, and a
  // containment proof of both names as direct entries of that anchor precedes the rename; the
  // rename itself cannot be handle-relative, for the reason this list exists. The no-overwrite
  // publish is a `link`, which never replaces a file.
  'services/reporting/export-publisher.ts',
  // FR-R7-10 — one-time crash-safe SQLite store relocation into globalStorageUri. Staged copies,
  // crash-recovery journals, and receipts are created inside the resolved anchor via `openWithinRoot`
  // (`0600` / `0400`). Both entries are contained direct children of the anchor and checked for
  // redirects before `fsp.rename`.
  'services/sqlite-store/store-relocation-files.ts',
  // FR-R9-04 — atomic `manifest.pinned` toggle for SQLite store backups. The temp manifest is
  // created via `openWithinRoot` (`wx`, `0600`), synced, and both temp and target direct child
  // paths are verified via `resolveContainedLink` + `realpath` before `fsp.rename`.
  'services/sqlite-store/backup-retention.ts',
  'state/ownership-fs.ts'
];

/**
 * FR-R3-083 (T1143-T1146) — residuals that CANNOT BE CLOSED IN THIS RUNTIME.
 *
 * A third disposition, and the reason it has to exist: `UNMIGRATED` only shrinks, and every rule
 * around it — nothing may be added, a stale entry fails — is built on the premise that each line is
 * work someone will eventually do. A residual that no amount of work in this repository can close
 * does not fit that premise. Left in `UNMIGRATED` it would be permanent debt wearing the costume of
 * tracked debt; left out of the ledger entirely it would be invisible.
 *
 * So it is named here, with what is missing and where the decision was taken. The decision is
 * `docs/architecture/native-binding-decision.md` (2026-08-25): a native binding is NOT acceptable for
 * this product, because it would be its first runtime dependency and a compiled one. That record
 * states the branch it rejected, what that branch would have bought, and the three things that would
 * reopen it.
 *
 * This list is NOT an exemption. Two rules keep it honest, and both are asserted below:
 *
 *   - Every entry names a real `site` on disk. A site that has been deleted or moved fails, exactly
 *     as a stale `UNMIGRATED` line does — a permanent list is still a checked list.
 *   - Every entry cites the record, and the record is resolved on disk, so moving it fails here.
 *
 * `ATOMIC_PUBLISH_RENAME_RESIDUAL` is classified by the `renameat` entry below. It is deliberately
 * NOT merged in: that list carries an assertion this one cannot make (every entry is a `rename` and
 * nothing else), and a merge would spend it for tidiness.
 */
interface PermanentLimit {
  /** What stays open, in one line. */
  readonly residual: string;
  /** A real path under `src/` or `tests/`, relative to the repository root. */
  readonly site: string;
  /** The syscall or OS object that would close it, and that Node does not reach. */
  readonly missingPrimitive: string;
}

/** The one authority. Resolved on disk below, so a rename fails here rather than rotting. */
const NATIVE_BINDING_RECORD = 'docs/architecture/native-binding-decision.md';

const PERMANENT_LIMIT: readonly PermanentLimit[] = [
  {
    residual:
      'A component swapped between its own lstat and the next syscall, on a path already inside a trusted root.',
    site: 'src/lib/safe-open.ts',
    missingPrimitive: 'openat(2) — a handle-relative walk. /proc/self/fd is Linux-only.'
  },
  {
    residual:
      'Atomic publish: the rename half of write-temp-then-publish resolves both pathnames.',
    site: 'tests/lint/safe-open-migration.test.ts',
    missingPrimitive: 'renameat(2). This is the ATOMIC_PUBLISH_RENAME_RESIDUAL list above, classified.'
  },
  {
    residual:
      'Atomic publish of the audit head checkpoint (FR-R4-F03): the rename resolves both pathnames, ' +
      'in a directory the walk proved. The anchor mkdir is the other module of R13\'s split.',
    site: 'src/audit/audit-checkpoint-store.ts',
    missingPrimitive: 'renameat(2). The same ATOMIC_PUBLISH_RENAME_RESIDUAL residual, for the checkpoint store.'
  },
  {
    residual:
      'Path-based removal TOCTOU window (contained unlink, artifact deletion, and audit archive pruning) between resolveContainedLink/lstat and unlink.',
    site: 'src/lib/path-containment.ts',
    missingPrimitive: 'openat(2) / unlinkat(2) — descriptor-relative removal.'
  },
  {
    residual:
      'On Windows, a descendant that re-parents itself escapes taskkill /T. On POSIX, one that calls setsid escapes its group.',
    site: 'src/runner/process-tree.ts',
    missingPrimitive: 'A Job Object with kill-on-close.'
  },
  {
    residual:
      'At the Windows leaf, the reparse ATTRIBUTE is reachable but the reparse TAG is not, so a mount point cannot be told from a placeholder.',
    site: 'src/lib/safe-open.ts',
    missingPrimitive: 'FSCTL_GET_REPARSE_POINT / GetFileInformationByHandleEx.'
  }
];

/**
 * FR-R3-080 (2026-08-26) — sinks whose filesystem calls are MIGRATED, and whose
 * only remaining flag is an injected function port that exists as a test seam.
 *
 * WHY THIS IS A DISPOSITION AND NOT DEBT
 *
 * The detector flags a module for `INJECTED_FS_PORT` as well as for a raw call,
 * and it is right to: a sink that takes `appendFile` as a parameter could have
 * its raw call relocated to a composition root rather than removed, which is not
 * a migration. So the question is never "does the port exist" but "does anything
 * production SUPPLY one" — and the assertion below has measured that at zero
 * since T1066.
 *
 * Both modules here hold the descriptor the walk produced and re-read their roots
 * per write; their append windows were closed by `FR-R3-080`'s first pass. What
 * is left is the seam itself, and it cannot be removed without removing the
 * tests it exists for: `EACCES`, `ENOSPC` and `ENOENT-parent` cannot be induced
 * reliably on a real filesystem, and the warn-once-per-cause behaviour is only
 * observable by inducing them.
 *
 * That makes it the same shape as `TRUST_ANCHOR`: a line that cannot move is not
 * debt, and a shrink-only list containing one makes "drained" unreachable. It is
 * still checked — the assertion below proves production supplies nothing, and a
 * module here that acquires a RAW call fails the general sweep by name.
 *
 * Their rotation `rename`/`unlink` is a separate residual and is the `renameat`
 * question, answered permanently in
 * `docs/architecture/native-binding-decision.md`.
 */
const TEST_ONLY_FS_PORT: readonly string[] = [
  'lib/runtime-log/runtime-log-sink.ts'
  // FR-R4-F04 (feature 251) — `monitor/cli-transport-sink.ts` is struck: it holds no filesystem call and
  // no injected port any more. Its writes are the router's store's (`monitor/transport/run-transport-store.ts`,
  // on `ATOMIC_PUBLISH_RENAME_RESIDUAL` below), and the failure-injection seam moved with them, to a store
  // a test passes to the router, which is a subclass and not a function port.
];

/**
 * Modules that are not workspace sinks or sources at all, so the primitive does
 * not apply. Kept short and reasoned, because a broad exemption is how a gate
 * stops gating.
 */
const NOT_A_WORKSPACE_SINK: readonly string[] = [
  // FR-R3-079 (T1060) — the OUTPUT side was never counted, and the reason it is
  // still not listed is a measurement rather than an omission. The 2026-08-24
  // register noted that `services/run-request/local-input-validator.ts` is on the
  // ledger while its sibling `output-target-validator.ts` is not; re-measured on
  // 2026-08-25, that validator makes no filesystem call at all — existence is
  // asked of an injected probe, and the probe (`services/run-output/run-output-probe.ts`)
  // uses `lstat`, which observes and never opens. Nothing was missed, so nothing
  // is added; the item's "add it if it is not fully migrated" resolves to the
  // other arm, and this comment is where that resolution is recorded so the
  // question is not re-opened from the register alone.
  //
  // The output side's real gap was never a raw call. It was that the containment
  // verdict was LEXICAL and taken once; `services/dispatch-output-guard.ts` is
  // where that is answered, at the point of effect.
  // The primitive itself.
  'lib/safe-open.ts',
  // Answers "is this contained?" for one-shot operations; the primitive's peer,
  // not a consumer.
  'lib/path-containment.ts',
  // VS Code global-storage and extension-install paths, outside any workspace.
  'extension.ts',
  // FR-R3-119 — the same paths, in the span that moved. `wireStage2()` was 1,221
  // lines in `extension.ts`; its `MessageRouter` construction is now here. Listed
  // for the reason `extension.ts` is listed above, not by analogy: the calls are
  // byte-identical and address the same global-storage and extension-install
  // locations, which are outside any workspace by construction.
  'activation/sidebar-router-wiring.ts',
  // Operator-chosen export destination, deliberately outside the workspace.
  'commands/export-audit.ts',
  // FR-R3-085 — same shape as `commands/export-audit.ts` above, and listed for
  // the same reason rather than by analogy: an evidence export WRITES to a
  // directory the operator names, which is outside the workspace by design, so
  // `openWithinRoot` (whose whole contract is "within the workspace root") cannot
  // express it. What must not happen — a write escaping the destination through a
  // pre-planted link — is checked by `resolveContainedForWrite` against the
  // destination as its root.
  //
  // Its workspace-side READS are not excused by this entry: each resolves through
  // `resolveContainedTarget` and reads the RESOLVED path, so a symlink planted
  // under `.schegent/` cannot pull a file from outside the workspace into an
  // artifact the operator is about to hand to someone else.
  'services/evidence-export.ts',
  // Reads the extension's own bundled webview asset, not a workspace path.
  'ui/sidebar/html.ts',
  // Twin of `ui/sidebar/html.ts` — reads the extension's bundled `dist/webview/dashboard.html`
  // asset synchronously, not a workspace path.
  'ui/dashboard/dashboard-html.ts',
  // Round 10 (M115) — reads the host `codex-security` scanner executable resolved from the
  // sanitized `PATH` (outside the workspace) after `realpathSync` + `statSync` to verify its
  // SHA-256 digest before spawning.
  'runner/native-review-launch.ts',
  // FR-R4-F07 (feature 254, FR-003) — the document the operator chose in an open dialog, read before its
  // size is known. The path is the operator's, named in a modal dialog, and may be anywhere on disk, so
  // `openWithinRoot` (whose whole contract is "within the workspace root") cannot express it. It was an
  // inline `vscode.workspace.fs.readFile` in `activation/sidebar-router-wiring.ts`, which is listed above
  // for the same reason, and moved out so its size is judged before its contents. The open is read-only
  // (`'r'`), it creates and removes nothing, and what it returns is bytes the parser refuses or reads.
  'activation/process-yaml-document-read.ts'
];

/**
 * Round 10 (M115) — standalone read-only audit chain verifier that MUST keep zero
 * relative imports so `npm run audit:verify` can load it directly under
 * `node --experimental-strip-types scripts/verify-audit-chain.ts`.
 *
 * It cannot import `src/lib/safe-open.ts`, so it implements its own component `lstat`
 * walk + `O_NOFOLLOW` leaf open + `fstat` regular-file check. Both constraints (zero
 * relative imports and `O_NOFOLLOW` usage) are asserted below.
 */
const STANDALONE_ZERO_RELATIVE_IMPORT_READER: readonly string[] = ['audit/audit-chain.ts'];

function sourceFiles(dir: string): readonly string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...sourceFiles(full));
      continue;
    }
    if (entry.name.endsWith('.ts')) out.push(full);
  }
  return out;
}

function rawCallers(): readonly string[] {
  const out: string[] = [];
  for (const file of sourceFiles(SRC)) {
    const sourceText = readFileSync(file, 'utf8');
    const calls = scanRawFsCallsInSource(sourceText, file);
    if (calls.length === 0 && !hasInjectedFsPort(sourceText)) continue;
    out.push(relative(SRC, file).split(/[/\\]/).join('/'));
  }
  return out.sort();
}

describe('safe-open migration (FR-R3-053)', () => {
  const callers = rawCallers();

  it('finds raw filesystem callers at all', () => {
    // Without this the AST scanner could stop matching and every assertion
    // below would pass by finding nothing.
    expect(callers.length).toBeGreaterThan(5);
  });

  it('catches named, aliased, promises, sync, and require node:fs imports (M115)', () => {
    expect(
      scanRawFsCallsInSource(`import { open } from 'node:fs/promises'; export const f = () => open('x', 'r');`)
    ).toEqual(['open']);
    expect(
      scanRawFsCallsInSource(
        `import { open as openRegularFile, createReadStream as readIt } from 'node:fs'; openRegularFile('x', 'r'); readIt('y');`
      )
    ).toEqual(['open', 'createReadStream']);
    expect(
      scanRawFsCallsInSource(`import { promises as fsp } from 'node:fs'; fsp.readFile('x', 'utf8');`)
    ).toEqual(['readFile']);
    expect(
      scanRawFsCallsInSource(`import * as fs from 'node:fs'; fs.promises.open('x', 'r'); fs.readFileSync('y');`)
    ).toEqual(['open', 'readFileSync']);
    expect(
      scanRawFsCallsInSource(
        `import { openSync, writeFileSync, appendFileSync, mkdirSync, renameSync } from 'node:fs'; openSync('a', 0); writeFileSync('a', 'b'); appendFileSync('a', 'b'); mkdirSync('a'); renameSync('a', 'b');`
      )
    ).toEqual(['openSync', 'writeFileSync', 'appendFileSync', 'mkdirSync', 'renameSync']);
    expect(
      scanRawFsCallsInSource(`const { readFile: rf } = require('fs/promises'); rf('x');`)
    ).toEqual(['readFile']);
    // Comments and type-only imports must not trigger false positives.
    expect(
      scanRawFsCallsInSource(
        `// fs.open('x', 'r')\nimport type { open } from 'node:fs/promises';\nexport type OpenFn = typeof open;`
      )
    ).toEqual([]);
  });

  it('has no raw path call outside the tracked and reasoned sets', () => {
    const known = new Set([
      ...UNMIGRATED,
      ...NOT_A_WORKSPACE_SINK,
      ...STANDALONE_ZERO_RELATIVE_IMPORT_READER,
      ...ATOMIC_PUBLISH_RENAME_RESIDUAL,
      ...READS_THROUGH_MIGRATED_PORT,
      ...TEST_ONLY_FS_PORT,
      ...TRUST_ANCHOR
    ]);
    const unexpected = callers.filter((f) => !known.has(f));
    // A new entry here is a new sink built the way the H-02 escape was built.
    // Use `openWithinRoot`, or add a reasoned line to NOT_A_WORKSPACE_SINK.
    expect(unexpected).toEqual([]);
  });

  it('keeps standalone zero-relative-import audit readers self-contained and O_NOFOLLOW-guarded (M115)', () => {
    for (const relPath of STANDALONE_ZERO_RELATIVE_IMPORT_READER) {
      const sourceText = readFileSync(join(SRC, ...relPath.split('/')), 'utf8');
      const sf = ts.createSourceFile(relPath, sourceText, ts.ScriptTarget.Latest, true);
      const relativeImports: string[] = [];
      for (const stmt of sf.statements) {
        if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
          const spec = stmt.moduleSpecifier.text;
          if (spec.startsWith('./') || spec.startsWith('../')) {
            relativeImports.push(spec);
          }
        }
      }
      expect({ relPath, relativeImports }).toEqual({ relPath, relativeImports: [] });
      expect(sourceText).toContain('O_NOFOLLOW');
    }
  });

  it('is DRAINED — and says so by measuring, not by transcription', () => {
    // FR-R3-080's whole purpose, reached 2026-08-26. The assertion below
    // ("lists nothing stale") passes vacuously on an empty list, so the drain
    // needs its own statement or the milestone is invisible in the gate that owns
    // it.
    //
    // Deliberately asserts EMPTY rather than a number. `FR-R3-067`'s rule is that
    // a count lives where it is measured; the moment this reads `toHaveLength(3)`
    // it is a transcription that goes stale on the next strike.
    expect(UNMIGRATED).toEqual([]);
  });

  it('still fails a NEW raw sink, so a drained list is not a disabled gate', () => {
    // The failure mode of reaching zero: the list is empty, every assertion over
    // it is vacuous, and the gate quietly stops gating. What keeps it live is the
    // sweep — `rawCallers()` measures the tree and the "no raw path call outside
    // the tracked and reasoned sets" assertion refuses anything unaccounted for.
    // This pins that the sweep still SEES modules, which is the one way that
    // assertion could pass by finding nothing.
    expect(rawCallers().length).toBeGreaterThan(5);
  });

  it('keeps the test-only fs ports free of any raw filesystem call', () => {
    // The disposition covers an injected PORT, and nothing else. A module here
    // that acquires a raw call would otherwise be sheltered by a line it earned
    // for a seam — the same failure `keeps the atomic-publish residual list to
    // renames only` exists to prevent for that list.
    const offenders: string[] = [];
    for (const relPath of TEST_ONLY_FS_PORT) {
      const sourceText = readFileSync(join(SRC, ...relPath.split('/')), 'utf8');
      // `rename`/`unlink` are the rotation residual and are expected; anything
      // else is a raw call this disposition does not cover.
      const kinds = scanRawFsCallsInSource(sourceText, relPath);
      const unexpected = [...new Set(kinds)].filter((k) => k !== 'rename');
      if (unexpected.length > 0) offenders.push(`${relPath}: ${unexpected.join(', ')}`);
    }
    expect(offenders).toEqual([]);
  });

  it('lists nothing in UNMIGRATED that no longer needs to be there', () => {
    const current = new Set(callers);
    const stale = UNMIGRATED.filter((f) => !current.has(f));
    // A migration must strike its own line. Otherwise the list records work as
    // outstanding after it is done, and stops meaning anything.
    expect(stale).toEqual([]);
  });

  it('keeps the audit path migrated', () => {
    // The one FR-R3-053 confirmed exploitable with no race. Named explicitly so
    // a regression here fails as itself and not as a count.
    //
    // FR-R3-078 qualified this, and the qualification is the honest reading: the
    // audit writer's APPEND path — the H-02 escape itself — is migrated and must
    // stay migrated, which is what the `UNMIGRATED` assertion below pins. Its
    // archive `rename` is the atomic-publish residual above, listed by name.
    expect(UNMIGRATED).not.toContain('audit/audit-log-writer.ts');
    expect(callers).not.toContain('audit/schegent-gitignore.ts');
    // Round 10 (M115): both audit readers, raw transcript spool streams, and seatbelt
    // gitlink reads now go through safe-open primitives instead of raw pathname calls.
    expect(callers).not.toContain('metrics/metrics-service.ts');
    expect(callers).not.toContain('services/history/audit-pointer-resolver.ts');
    expect(callers).not.toContain('audit/raw-transcript-writer.ts');
    expect(callers).not.toContain('services/os-sandbox/seatbelt-profile.ts');
    // And the residual is exactly the rename, not a re-opened append path.
    const body = readFileSync(join(SRC, 'audit', 'audit-log-writer.ts'), 'utf8');
    const rawCalls = scanRawFsCallsInSource(body, 'audit/audit-log-writer.ts');
    expect(rawCalls.every((kind) => kind === 'rename')).toBe(true);
  });

  it('keeps the trust-anchor list to its anchor call and nothing else', () => {
    // The list exists for one call on one directory. A module that acquired a
    // second raw call — or moved its anchor somewhere a walk COULD reach — must
    // not be sheltered by having been on it.
    for (const relPath of TRUST_ANCHOR) {
      const sourceText = readFileSync(join(SRC, ...relPath.split('/')), 'utf8');
      const kinds = scanRawFsCallsInSource(sourceText, relPath);
      expect({ relPath, kinds: [...new Set(kinds)] }).toEqual({ relPath, kinds: ['mkdir'] });
    }
  });

  it('keeps the port-reading list free of any real filesystem import', () => {
    // What makes a `fs.readFile(...)` in these modules safe is that `fs` is a
    // `CatalogFsPort` parameter and not node's. The moment one imports the real
    // thing, that reasoning stops holding and this fails.
    for (const relPath of READS_THROUGH_MIGRATED_PORT) {
      const body = readFileSync(join(SRC, ...relPath.split('/')), 'utf8');
      expect({ relPath, importsNodeFs: /from '(node:)?fs(\/promises)?'/.test(body) }).toEqual({
        relPath,
        importsNodeFs: false
      });
    }
  });

  it('keeps the injected fs ports out of production wiring (FR-R3-080, T1066)', () => {
    // The `INJECTED_FS_PORT` arm above catches a sink that TAKES a filesystem
    // function. It cannot see whether anything SUPPLIES one — and a raw call
    // that moves from the sink to its composition root has not been migrated,
    // it has been relocated. Measured 2026-08-25: neither production wiring site
    // passes one, so the ports are a test seam and nothing more.
    //
    // This assertion is what keeps that true. A production site that starts
    // supplying `appendFile`/`mkdir`/`writeFile`/`readFile` fails here, by name.
    const wiring = [
      'activation/backend-wiring.ts',
      'activation/sidebar-router-wiring.ts', // FR-R3-119 — the span that left extension.ts
      'monitor/cli-transport-sink.ts',
      'extension.ts'
    ];
    const supplied: string[] = [];
    for (const relPath of wiring) {
      const body = readFileSync(join(SRC, ...relPath.split('/')), 'utf8')
        .split(/\r?\n/)
        .filter((line) => {
          const trimmed = line.trim();
          return (
            !trimmed.startsWith('//') && !trimmed.startsWith('*') && !trimmed.startsWith('/*')
          );
        })
        .join('\n');
      if (/\b(appendFile|mkdir|writeFile|readFile)\s*:\s*(fs[a-zA-Z]*\.|\()/.test(body)) {
        supplied.push(relPath);
      }
    }
    expect(supplied).toEqual([]);
  });

  it('keeps every permanent-limit entry pointing at a site that exists', () => {
    // FR-R3-083 (T1146) — the staleness rule that governs UNMIGRATED governs this
    // list too. "Cannot be closed" is not "need not be checked": a site that was
    // deleted or moved leaves an entry describing a residual in a file nobody can
    // find, which is worse than no entry because it reads as covered.
    const missing = PERMANENT_LIMIT.filter(
      (entry) => !existsSync(resolve(REPO_ROOT, ...entry.site.split('/')))
    ).map((entry) => entry.site);
    expect(missing).toEqual([]);
  });

  it('keeps the permanent-limit list non-empty and pointed at a record that resolves', () => {
    // FR-R3-083 (T1145) — the citation is the whole mechanism. Without it a reader
    // arriving here learns that something is permanent and not why, which is the
    // shape of claim this round has spent itself removing.
    expect(PERMANENT_LIMIT.length).toBeGreaterThan(0);
    expect(existsSync(resolve(REPO_ROOT, ...NATIVE_BINDING_RECORD.split('/')))).toBe(true);
    const record = readFileSync(resolve(REPO_ROOT, ...NATIVE_BINDING_RECORD.split('/')), 'utf8');
    // The record must actually take the decision, not merely discuss it. A record
    // that says "under consideration" cannot be what a permanent limit rests on.
    expect(record).toContain('DECIDED');
    for (const entry of PERMANENT_LIMIT) {
      expect(entry.missingPrimitive.trim().length).toBeGreaterThan(0);
      expect(entry.residual.trim().length).toBeGreaterThan(0);
    }
  });

  it('classifies the atomic-publish rename residual without merging the two lists', () => {
    // FR-R3-026a — the rename list keeps its own assertion (renames only, checked
    // below). PERMANENT_LIMIT names it rather than absorbing it, so neither claim
    // is spent for the other.
    const renameEntry = PERMANENT_LIMIT.find((entry) =>
      entry.missingPrimitive.includes('renameat')
    );
    expect(renameEntry).toBeDefined();
    expect(ATOMIC_PUBLISH_RENAME_RESIDUAL.length).toBeGreaterThan(0);
    // The two lists hold different element types on purpose: one is a file list
    // with a call-shape assertion, the other is a residual record. A future merge
    // would have to delete one of them, and this is where that shows up.
    expect(typeof ATOMIC_PUBLISH_RENAME_RESIDUAL[0]).toBe('string');
    expect(typeof PERMANENT_LIMIT[0]).toBe('object');
  });

  it('keeps the atomic-publish residual list to renames only', () => {
    // The list exists for one call shape. A module that acquired a raw `open` or
    // `mkdir` must not be sheltered by having been on it for a `rename`.
    for (const relPath of ATOMIC_PUBLISH_RENAME_RESIDUAL) {
      const sourceText = readFileSync(join(SRC, ...relPath.split('/')), 'utf8');
      const kinds = scanRawFsCallsInSource(sourceText, relPath);
      // A module on `DIRECTORY_SYNC_OPEN` is held to exactly `open` and `rename`: the `open` must be
      // there (an entry whose open has gone is stale) and nothing else may be.
      const expected = DIRECTORY_SYNC_OPEN.includes(relPath) ? ['open', 'rename'] : ['rename'];
      expect({ relPath, kinds: [...new Set(kinds)].sort() }).toEqual({ relPath, kinds: expected });
    }
  });
});
