// Feature 084 T037–T040 — every decision the import surface makes, as pure
// functions the component only renders.
//
// Split out of `ProcessImportPreflight.svelte` because the same reason strings
// are needed twice: once by the plan table before the commit, and once by the
// result table after it (FR-042). One copy means the two cannot disagree about
// why a row was skipped.
//
// Nothing here posts, reads, or retains anything. The commit itself is the
// existing package publish — import adds no mutating IPC command (research R2)
// — so this module's job ends at building its request and reading its ack.
//
// Feature 085 T035 — the plan is now kind-tagged. Preflight takes no kind from
// the request (FR-055a), so one plan can carry Phase rows and Pipeline rows at
// once, and every question this module answers had to be re-asked per kind:
// which rows the operator is being shown (FR-056), which rows are eligible
// (FR-057), and which of those THIS commit can write.
//
// Feature 085 T048 / Feature 086 T054/T055 — a confirmed import carries up to three layers, Phases,
// Pipelines and Workflows, each with its OWN expected revision (FR-043), because they are three
// independently revisioned catalogs. That is also why the outcome has three values rather than two
// (FR-042a) and why a failed layer triggers no compensating delete (FR-042c): what landed is left in
// place, and the recovery is to publish any draft the import left and then import the same document
// again (FR-042b). Which layers landed decides what the operator has to look at next, so the partial
// sentence names them (FR-051).
//
// Feature 254 (FR-R4-F07, FR-013 to FR-020) — the layers travel in ONE `publishPackage` request.
// The host validates the whole document, with every candidate overlaid on the catalog, before it
// writes anything, and orders the passes itself, so this module no longer sends a layer and waits
// for it before the next. What it keeps is the report: the single acknowledgement is fanned out into
// one result per layer (`layerResultsOf`), and the result table reads those exactly as before.
//
// FR-R4-F07 audit G-RECOVERY — the recovery is two steps, because a package publish publishes only
// what its own operation wrote (FR-039a) and the next preflight counts a draft as present: inspecting
// the same document again plans a drafted row as a skip and anything that waits on it as blocked. The
// operator publishes the drafts from the Builder first, and only then does the re-run import what is
// still missing.
//
// Feature 099 (T494a, FR-043/FR-044) — the target scope is gone from every
// function here. "Which layer" and "which kind" were two independent axes: the
// kinds are the KIND axis and are untouched, because the three catalogs are
// still independently revisioned and the host writes them in dependency order
// (Phases, Pipelines, Workflows) inside the one package request. What
// collapsed is the other axis — the operator's choice of destination, the
// per-scope revision lookup, and the layer noun in every sentence a result
// carries.

import type { ImportPlan, ProcessYamlResourceKind } from '../../lib/messages';
import type { LifecycleResult } from '../../lib/catalog-lifecycle';
import type {
  PackageLayer,
  PackagePublishRequest
} from '../../../../src/contracts/catalog-lifecycle';
import { formatPhaseSaveRejection } from '../PipelineBuilderEditors/phase-catalog-state';
import { formatWorkflowSaveRejection } from '../PipelineBuilderEditors/workflow-catalog-state';
import { OUTCOME_NOT_YET_KNOWN_TEXT } from '../../lib/boundary-refusal-text';
import {
  DISPATCH_FAILED_REASON,
  IMPORT_NOT_YET_KNOWN,
  isTimedOut,
  phaseImportRows,
  reasonLines,
  savePhaseRowFromDefinition,
  saveWorkflowRowFromDefinition,
  workflowImportRows,
  type ImportResultRow
} from './process-import-plan-view';

export {
  commitStatement,
  confirmBlockedReason,
  confirmTargetBlockedReason,
  eligibleRows,
  isModelCatalogPlan,
  modelCatalogCommitStatement,
  modelCatalogImportRows,
  outcomeLabel,
  phaseImportRows,
  reasonLines,
  refusalHeadline,
  resourceKindLabel,
  savePhaseRowFromDefinition,
  saveWorkflowRowFromDefinition,
  workflowImportRows,
  type ConfirmGate,
  type ImportedPhaseDefinition,
  type ImportedWorkflowDefinition,
  type ImportResultOutcome,
  type ImportResultRow,
  type ImportSurfaceState,
  type ImportTargetGate
} from './process-import-plan-view';

export * from './model-catalog-import-commit';

export type ImportLayerKey = 'phases' | 'workflows';

/**
 * The one request an import commit sends, and the layer each part of it reports under.
 *
 * Feature 254 (FR-013) — replaces the list of one-layer writes this module used to build. `keys` runs
 * parallel to `request.layers`: one key per layer, in the same order, so the single acknowledgement
 * can be read layer by layer (`layerResultsOf`).
 */
export interface ImportPackage {
  readonly request: PackagePublishRequest;
  readonly keys: readonly ImportLayerKey[];
}

/**
 * The layer keys in dependency order — the one place the order is stated.
 *
 * Read by the outcome sentence to name the layers that landed. `buildImportPackage` spells the order
 * out in code instead, because each arm reads a different revision and builds a differently shaped
 * layer; a loop over this list would have to switch on the key anyway.
 */
const IMPORT_LAYER_ORDER: readonly ImportLayerKey[] = ['phases', 'workflows'];

/** The layer name used when the outcome sentence has to name what landed. */
const IMPORT_LAYER_LABELS: Readonly<Record<ImportLayerKey, string>> = {
  phases: 'Phases',
  workflows: 'Workflows'
};

/** The catalog kind each layer key carries, and back (Feature 254, data-model §6). */
const KIND_OF_LAYER: Readonly<Record<ImportLayerKey, 'phase' | 'workflow'>> = {
  phases: 'phase',
  workflows: 'workflow'
};
const LAYER_OF_KIND: Readonly<Record<'phase' | 'workflow', ImportLayerKey>> = {
  phase: 'phases',
  workflow: 'workflows'
};

export function buildImportPackage(plan: ImportPlan): ImportPackage | null {
  const phases = phaseImportRows(plan);
  const workflows = workflowImportRows(plan);
  const workflowRevision = plan.computedAgainstWorkflowRevision;
  if (workflows.length > 0 && workflowRevision === undefined) return null;

  const keys: ImportLayerKey[] = [];
  const layers: PackageLayer[] = [];
  if (phases.length > 0) {
    keys.push('phases');
    layers.push({
      kind: 'phase',
      expectedRevision: plan.computedAgainstRevision,
      definitions: phases.map((row) => {
        const body = savePhaseRowFromDefinition(row.definition);
        return { id: body.id, body };
      })
    });
  }
  if (workflows.length > 0 && workflowRevision !== undefined) {
    keys.push('workflows');
    layers.push({
      kind: 'workflow',
      expectedRevision: workflowRevision,
      definitions: workflows.map((row) => {
        const body = saveWorkflowRowFromDefinition(row.definition);
        return { id: body.workflowId, body };
      })
    });
  }
  return keys.length === 0 ? null : { request: { layers }, keys };
}

/** What a confirmed import did, taken as a whole (FR-042a). */
export type ImportCommitOutcome = 'imported' | 'partial' | 'failed' | 'unknown';

export interface ImportLayerResult {
  readonly key: ImportLayerKey;
  readonly ack: LifecycleResult;
}

/** The reason a layer carries when the package stopped before it was tried (Feature 254, data-model §6). */
const NOT_ATTEMPTED_REASON = 'not-attempted';
const PACKAGE_PARTIAL_REASON = 'package-partial';
const VALIDATION_FAILED_REASON = 'validation-failed';

/**
 * The host's `cause` for a layer whose publish failed on a stale revision is the store's word
 * (`stale`); the operator-facing refusal formatters know it as `stale-catalog`.
 */
function reasonOfCause(cause: string): string {
  if (cause === 'stale') return 'stale-catalog';
  return cause.length > 0 ? cause : PACKAGE_PARTIAL_REASON;
}

/** What a `package-partial` acknowledgement lists, read defensively (the webview trusts no payload). */
interface PartialPackage {
  readonly published: ReadonlySet<'phase' | 'workflow'>;
  readonly draftedOnly: ReadonlySet<'phase' | 'workflow'>;
  readonly failedKind: 'phase' | 'workflow';
  readonly cause: string;
}

const PACKAGE_KINDS: readonly string[] = ['phase', 'workflow'];

function isPackageKind(value: unknown): value is 'phase' | 'workflow' {
  return typeof value === 'string' && PACKAGE_KINDS.includes(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** `null` when the payload is not the documented shape, so a caller falls back to the plain reason. */
function readPartialPackage(result: unknown): PartialPackage | null {
  if (!isRecord(result)) return null;
  const { published, draftedOnly, failedKind, cause } = result;
  if (!Array.isArray(published) || !Array.isArray(draftedOnly)) return null;
  if (!isPackageKind(failedKind) || typeof cause !== 'string') return null;
  const publishedKinds = new Set<'phase' | 'workflow'>();
  for (const entry of published) {
    if (!isRecord(entry) || !isPackageKind(entry['kind'])) return null;
    publishedKinds.add(entry['kind']);
  }
  const draftedKinds = new Set<'phase' | 'workflow'>();
  for (const kind of draftedOnly) {
    if (!isPackageKind(kind)) return null;
    draftedKinds.add(kind);
  }
  return { published: publishedKinds, draftedOnly: draftedKinds, failedKind, cause };
}

/**
 * What the failed layer's result carries: the host's own word for the failure, and whether the draft
 * pass had already written the layer (the publish pass then failed on it), in which case it is on disk
 * as a draft and not published.
 */
function failedLayerResult(cause: string, drafted: boolean): { readonly failedCause: string; readonly draftedOnly: boolean } {
  return { failedCause: cause, draftedOnly: drafted };
}

function isDraftedMark(result: unknown): boolean {
  return isRecord(result) && result['draftedOnly'] === true;
}

function readFailedCause(result: unknown): string | null {
  return isRecord(result) && typeof result['failedCause'] === 'string' ? result['failedCause'] : null;
}

/** The facts a drafted-only layer's row states: which layer failed and why. */
function readDraftedInfo(result: unknown): { readonly failedKind: 'phase' | 'workflow'; readonly cause: string } | null {
  if (!isRecord(result)) return null;
  const { failedKind, cause } = result;
  return isPackageKind(failedKind) && typeof cause === 'string' ? { failedKind, cause } : null;
}

/** Whether this layer is on disk as a draft that was not published (FR-016). */
function landedAsDraft(ack: LifecycleResult): boolean {
  if (ack.status !== 'rejected') return false;
  if (ack.reason === PACKAGE_PARTIAL_REASON) return readDraftedInfo(ack.result) !== null;
  return isDraftedMark(ack.result);
}

function partialAckFor(key: ImportLayerKey, partial: PartialPackage): LifecycleResult {
  const kind = KIND_OF_LAYER[key];
  // The failed layer wins over drafted-only: the host lists it in both when the publish pass stopped
  // on a layer the draft pass had written, and the operator needs its cause.
  if (kind === partial.failedKind) {
    return {
      status: 'rejected',
      reason: reasonOfCause(partial.cause),
      result: failedLayerResult(partial.cause, partial.draftedOnly.has(kind))
    };
  }
  if (partial.published.has(kind)) return { status: 'accepted' };
  if (partial.draftedOnly.has(kind)) {
    return {
      status: 'rejected',
      reason: PACKAGE_PARTIAL_REASON,
      result: { failedKind: partial.failedKind, cause: partial.cause }
    };
  }
  return { status: 'rejected', reason: NOT_ATTEMPTED_REASON };
}

/**
 * The one acknowledgement of a package publish, as one result per layer (FR-015, data-model §6).
 *
 * | Acknowledgement | Each key |
 * |---|---|
 * | accepted | accepted |
 * | rejected `package-partial` | published: accepted. Failed: rejected with its cause. Drafted only: rejected, written as a draft. Any other: not attempted |
 * | rejected `validation-failed`, or any other reason | every key rejected with that acknowledgement, defects and all |
 * | a timeout | every key carries the timed-out acknowledgement, so every row reads unknown |
 *
 * Pure, and total over its input: a payload that is not the documented shape falls back to rejecting
 * every layer with the acknowledgement's own reason, which claims nothing about what landed.
 */
export function layerResultsOf(
  keys: readonly ImportLayerKey[],
  ack: LifecycleResult
): readonly ImportLayerResult[] {
  if (ack.status === 'rejected' && ack.reason === PACKAGE_PARTIAL_REASON) {
    const partial = readPartialPackage(ack.result);
    if (partial !== null) return keys.map((key) => ({ key, ack: partialAckFor(key, partial) }));
  }
  return keys.map((key) => ({ key, ack }));
}

/**
 * The three outcomes, read off the results of the one acknowledgement (FR-042a).
 *
 * `partial` exists because the layers are independently revisioned and a package can stop partway:
 * an earlier layer published and a later one failed, which as of feature 086 has two shapes (a Pipeline
 * layer after the Phases, and a Workflow layer after both). Counting accepted results is total over
 * either. It is reported rather than repaired: FR-042c forbids a compensating delete, so the honest
 * report is the only thing this surface owes the operator.
 *
 * Drafts do not count as live. A package that stopped before anything published is `failed` here, as
 * the headless importer reports it for the same package; what the sentence and the rows then say is
 * that the drafted layers are written (FR-016).
 *
 * An empty result list is `failed`, not `imported`. It means the commit sent nothing — a plan
 * `buildImportPackage` refused — and calling that success would put an "imported" line under a
 * document that was never written.
 */
export function commitOutcome(results: readonly ImportLayerResult[]): ImportCommitOutcome {
  if (results.length === 0) return 'failed';
  // FR-R4-F05 (I5) — the package request's wait ran out, so what it did is not yet known;
  // "nothing was written" would be a claim the host may still contradict.
  const last = results.at(-1);
  if (last !== undefined && isTimedOut(last.ack)) return 'unknown';
  const accepted = results.filter((result) => result.ack.status === 'accepted').length;
  if (accepted === results.length) return 'imported';
  return accepted === 0 ? 'failed' : 'partial';
}

/** The row text for a layer the package never reached (unchanged wording, Feature 085 T048). */
const NOT_REACHED_TEXT = 'Not written — the import stopped before this layer.';

/** The row text for a package the host refused whole, when no defect names the row (FR-014, P3). */
const PACKAGE_REFUSED_TEXT = 'Not written: the package was refused';

/** How many of a row's defects its detail line shows before it counts the rest. */
const ROW_DEFECTS_SHOWN = 3;

interface RowDefect {
  readonly kind: string;
  readonly id: string;
  readonly field: string;
  readonly message: string;
}

/** The defects of a `validation-failed` acknowledgement, read defensively. */
function readRowDefects(result: unknown): readonly RowDefect[] {
  if (!isRecord(result) || !Array.isArray(result['defects'])) return [];
  const defects: RowDefect[] = [];
  for (const entry of result['defects']) {
    if (!isRecord(entry)) continue;
    const { kind, id, field, message, code } = entry;
    if (typeof kind !== 'string' || typeof id !== 'string' || typeof field !== 'string') continue;
    defects.push({
      kind,
      id,
      field,
      message: typeof message === 'string' && message.length > 0 ? message : String(code ?? 'invalid value')
    });
  }
  return defects;
}

/**
 * What a refused package says about one row: the defects whose kind and id are the row's own, or that
 * the package was refused when none is (FR-014). Matching on both is what keeps a Phase defect off a
 * Pipeline row that happens to share its id.
 */
function refusedRowDetail(row: { readonly resourceKind: string; readonly resourceId: string | null }, result: unknown): string {
  const own = readRowDefects(result).filter(
    (defect) => defect.kind === row.resourceKind && defect.id === row.resourceId
  );
  if (own.length === 0) return PACKAGE_REFUSED_TEXT;
  const visible = own.slice(0, ROW_DEFECTS_SHOWN).map((defect) => `${defect.field}: ${defect.message}`);
  const remaining = own.length - visible.length;
  return `${VALIDATION_FAILED_REASON} — ${visible.join('; ')}${remaining > 0 ? `; +${remaining} more` : ''}`;
}

/** The row text of a layer that was written as a draft and not published (FR-016). */
function draftedLayerText(result: unknown): string {
  const info = readDraftedInfo(result);
  const failed = info === null ? 'a later' : `the ${IMPORT_LAYER_LABELS[LAYER_OF_KIND[info.failedKind]]}`;
  const cause = info === null || info.cause.length === 0 ? '' : ` (${reasonOfCause(info.cause)})`;
  return `Saved as a draft, not published — ${failed} layer failed${cause}. Publish this draft from the Builder, then inspect the same document again to import what is still missing.`;
}

/**
 * The layer acks, as one result per plan row (FR-042).
 *
 * Total over `plan.rows` by construction. Each `import` row reads the result of ITS OWN layer, which is
 * what lets a partial outcome be reported exactly: the Phases say imported and the Pipeline says why
 * it was not, in the same table. A layer the package never reached says that rather than borrowing
 * another layer's reason, and a refused package says, row by row, which definition the host found a
 * defect in and that the rest were refused with it (FR-014). Rows the commit never addressed keep the
 * outcome and the reason preflight gave them.
 *
 * Feature 099 (T494a, FR-043) — the `imported` detail used to name the scope the operator chose. There
 * is one catalog, so the row says it was imported and the destination is no longer a fact about the row.
 */
export function projectCommitResults(
  plan: ImportPlan,
  results: readonly ImportLayerResult[]
): readonly ImportResultRow[] {
  const failureFor = (key: ImportLayerKey): string | null => {
    const entry = results.find((result) => result.key === key);
    if (entry === undefined) return NOT_REACHED_TEXT;
    if (entry.ack.status === 'accepted') return null;
    if (entry.ack.reason === NOT_ATTEMPTED_REASON) return NOT_REACHED_TEXT;
    const drafted = landedAsDraft(entry.ack);
    // A layer the draft pass wrote and the publish pass then failed on carries its cause; one that was
    // only drafted carries the layer that failed.
    if (entry.ack.reason === PACKAGE_PARTIAL_REASON && drafted) return draftedLayerText(entry.ack.result);
    // One formatter per layer, never a shared one: each reads a differently
    // shaped structured payload, and the Workflow formatter alone reports the
    // suppressed-ancestry note a cycle produces.
    const text =
      key === 'phases'
        ? formatPhaseSaveRejection(entry.ack.reason, entry.ack.result)
        : formatWorkflowSaveRejection(
            entry.ack.reason,
            entry.ack.result as Parameters<typeof formatWorkflowSaveRejection>[1]
          );
    // The host's word for a failure the formatters have no sentence for (an errno, say) still has to
    // reach the operator: the row names the cause as the acknowledgement gave it.
    const cause = readFailedCause(entry.ack.result);
    const named =
      cause !== null && cause.length > 0 && reasonOfCause(cause) === cause && !text.includes(cause)
        ? `${text} (cause: ${cause})`
        : text;
    return drafted ? `${named.replace(/[.\s]+$/, '')}. The layer was saved as a draft and not published.` : named;
  };
  const layerOf = (kind: ProcessYamlResourceKind): ImportLayerKey => {
    if (kind === 'workflow') return 'workflows';
    return 'phases';
  };
  return plan.rows.map((row) => {
    if (row.outcome === 'skip') {
      return { resourceId: row.resourceId, outcome: 'skipped' as const, detail: reasonLines(row).join(' ') };
    }
    if (row.outcome === 'blocked') {
      return { resourceId: row.resourceId, outcome: 'blocked' as const, detail: reasonLines(row).join(' ') };
    }
    if (row.outcome === 'invalid') {
      return { resourceId: row.resourceId, outcome: 'invalid' as const, detail: reasonLines(row).join(' ') };
    }
    const layerAck = results.find((result) => result.key === layerOf(row.resourceKind))?.ack;
    if (layerAck !== undefined && isTimedOut(layerAck)) {
      return { resourceId: row.resourceId, outcome: 'unknown' as const, detail: OUTCOME_NOT_YET_KNOWN_TEXT };
    }
    if (layerAck?.status === 'rejected' && layerAck.reason === VALIDATION_FAILED_REASON) {
      return {
        resourceId: row.resourceId,
        outcome: 'failed' as const,
        detail: refusedRowDetail(row, layerAck.result)
      };
    }
    const failure = failureFor(layerOf(row.resourceKind));
    return failure === null
      ? {
          resourceId: row.resourceId,
          outcome: 'imported' as const,
          detail: 'Imported into the catalog.'
        }
      : { resourceId: row.resourceId, outcome: 'failed' as const, detail: failure };
  });
}

/** "A", "A and B", "A, B and C". */
function listLabels(labels: readonly string[]): string {
  if (labels.length <= 1) return labels[0] ?? '';
  return `${labels.slice(0, -1).join(', ')} and ${labels[labels.length - 1]}`;
}

/**
 * The whole-commit sentence shown above the result table (FR-042a, FR-042b/c,
 * FR-051).
 *
 * `partial` is the one that has to be written carefully. It states three facts
 * the per-row table cannot: which layers landed, that what landed is still there
 * — no compensating delete was performed and none is offered — and that the
 * recovery is to import the same document again, which is safe precisely because
 * an already-present id is a `skip` (FR-030). A draft counts as present, so when
 * one was left the recovery starts with publishing it (FR-R4-F07 audit G-RECOVERY).
 *
 * With three layers "part of this document" stopped being enough: which part
 * landed decides what the operator has to look at next. The layers are named
 * from the RESULTS rather than from the plan, so only a layer that actually came
 * back accepted can be named as written — a plan-derived list would name a layer
 * the package never reached.
 *
 * Feature 254 (FR-016) — a layer can also be on disk as a draft that was never published, and the
 * sentence says so: validating the whole document first is not a rollback, and "Nothing was written"
 * would be false of a package that drafted the Phases and then stopped.
 */
export function commitOutcomeStatement(
  outcome: ImportCommitOutcome,
  results: readonly ImportLayerResult[]
): string {
  if (outcome === 'imported') return 'Every eligible resource was written to the catalog.';
  if (outcome === 'unknown') return IMPORT_NOT_YET_KNOWN;
  const drafted = IMPORT_LAYER_ORDER.filter((key) =>
    results.some((result) => result.key === key && landedAsDraft(result.ack))
  ).map((key) => IMPORT_LAYER_LABELS[key]);
  const draftedSentence =
    drafted.length === 0
      ? ''
      : `${listLabels(drafted)} were saved as drafts and not published. `;
  const recovery =
    drafted.length === 0
      ? 'What was written is still there. Inspect the same document again to import the rest — anything already in the catalog is skipped.'
      : 'What was written is still there. Publish the drafts from the Builder, then inspect the same document again to import anything still missing — anything already in the catalog, drafts included, is skipped.';
  if (outcome === 'failed') {
    if (drafted.length === 0) return 'Nothing was written.';
    return `${draftedSentence}Nothing is live. ${recovery}`;
  }
  const landed = IMPORT_LAYER_ORDER.filter((key) =>
    results.some((result) => result.key === key && result.ack.status === 'accepted')
  ).map((key) => IMPORT_LAYER_LABELS[key]);
  const written =
    landed.length === 0
      ? 'Part of this document was'
      : `${listLabels(landed)} were`;
  const rest = drafted.length === 0 ? 'the rest of this document was not.' : draftedSentence.trimEnd();
  return `${written} written to the catalog; ${rest} ${recovery}`;
}

/**
 * The send, injected so the commit can be exercised without a host.
 *
 * Feature 101 (T029) — one member where there were three. The three were per-kind only in their
 * argument shape; each translated to the same package publish and returned the same `LifecycleResult`,
 * so the kind now travels in the layer rather than in the choice of function.
 *
 * Feature 254 (FR-013) — called once per commit, with every layer in the request.
 */
export interface ImportCommitDeps {
  readonly publishPackage: (request: PackagePublishRequest) => Promise<LifecycleResult>;
}

/**
 * The send threw instead of answering, at either commit track's boundary.
 *
 * `dispatch` in `lib/catalog-lifecycle.ts` resolves on every path it reaches,
 * including its own ack timeout, so a rejected promise can only come from a throw
 * inside its promise executor — `postCommand`'s `postMessage` (a `DataCloneError`
 * when the payload holds something structured clone cannot carry),
 * `markPending`, or `onceAck`. Each of those throws BEFORE the timeout is armed,
 * so nothing will ever settle that promise: an awaiting caller waits forever
 * unless the throw is turned back into the rejection shape it already handles.
 *
 * A fixed reason rather than the thrown message, for the reason the host's own
 * read failure is generic: this string is rendered, and a transport `Error` can
 * carry a path or a fragment of the payload. The detail stays in the console the
 * throw already reached.
 *
 * Declared here rather than beside `dispatch` on purpose — this module holds no
 * value import from `lib/catalog-lifecycle`, only a type one, and taking one
 * would pull the snapshot store and the host transport into a pure state module.
 */
const DISPATCH_FAILED: LifecycleResult = Object.freeze({
  status: 'rejected',
  reason: DISPATCH_FAILED_REASON
});

export interface ImportCommitReport {
  readonly outcome: ImportCommitOutcome;
  readonly results: readonly ImportLayerResult[];
  readonly rows: readonly ImportResultRow[];
}

/**
 * Send the plan as ONE package publication and report what happened (FR-013, FR-015, FR-042,
 * FR-051).
 *
 * Every layer is in the one request. The host validates the whole document, with every candidate
 * overlaid on the catalog, before it writes anything (FR-014), then drafts the layers and publishes
 * them in dependency order. This function therefore sends once and waits once; what used to be a
 * sequence is now the host's two passes, and what the operator sees is the fan-out of its one
 * acknowledgement (`layerResultsOf`). A partial outcome is reported layer by layer and nothing that
 * landed is retracted (FR-016, FR-042c): there is no second request, so there is nothing to undo
 * with.
 *
 * A throw is reported as a rejection of every layer rather than propagated. A sender that threw
 * landed nothing, so it IS a rejection, and letting it escape would discard the caller's own
 * in-flight bookkeeping. `DISPATCH_FAILED` names the one way `publishPackage` can reject rather than
 * resolve.
 *
 * Reports `failed` with no results, and sends nothing, for a plan `buildImportPackage` cannot build a
 * package from.
 */
export async function runImportCommit(
  plan: ImportPlan,
  deps: ImportCommitDeps
): Promise<ImportCommitReport> {
  const built = buildImportPackage(plan);
  if (built === null) return importCommitReport(plan, []);
  let ack: LifecycleResult;
  try {
    ack = await deps.publishPackage(built.request);
  } catch {
    ack = DISPATCH_FAILED;
  }
  return importCommitReport(plan, layerResultsOf(built.keys, ack));
}

/** The report for a set of layer results, on time or with a late answer in place (FR-R4-F05, I6). */
export function importCommitReport(
  plan: ImportPlan,
  results: readonly ImportLayerResult[]
): ImportCommitReport {
  return {
    outcome: commitOutcome(results),
    results,
    rows: projectCommitResults(plan, results)
  };
}

/**
 * The report for the late answer to a commit whose wait ran out (FR-R4-F05 I6, Feature 254 P9).
 *
 * The whole report is re-projected from the one acknowledgement, for every layer the commit sent. The
 * layers are the ones `buildImportPackage` yields for the same plan, so the keys here are the keys the
 * send used. Replacing only the last layer's result, as the sequence's handler had to, would leave the
 * earlier layers' rows reading "unknown" for good.
 */
export function lateImportCommitReport(plan: ImportPlan, late: LifecycleResult): ImportCommitReport {
  const keys = buildImportPackage(plan)?.keys ?? [];
  return importCommitReport(plan, layerResultsOf(keys, late));
}
