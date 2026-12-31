// Feature 092 (T095) — host → webview projection of the resolved Phase catalog.
//
// Extracted from `snapshot-composer.ts`, not newly written: the composition and
// its three text helpers moved here verbatim. The composer sits under a physical
// LOC budget pinned by `tests/lint/source-loc-budget.test.ts`, and this
// projection was the one catalog still composed inline — its two siblings,
// `pipeline-catalog-projection.ts` and `workflow-catalog-projector.ts`, already
// own their own modules, so this is the shape the directory was converging on.
//
// Every string crossing to the webview is sanitized exactly once, here, and
// bounded to its declared cap. The projection is derived state only: never
// persisted, never written to `WorkflowRun`, never audited.

import {
  PHASE_DESCRIPTION_MAX_LEN,
  PHASE_ID_MAX_LEN,
  PHASE_INSTRUCTION_MAX_LEN,
  PHASE_NAME_MAX_LEN,
  PHASE_RETRY_CONDITION_MAX_LEN,
  PHASE_SKILL_MAX_LEN,
  type PhaseDefinition,
  type PhaseSourceRecord
} from '../../contracts/process-definitions';
import { freezeResultContract } from '../../contracts/decision-results';
import type { BackendRunnerKind } from '../../contracts/backend-kinds';
import type { BackendMap } from '../../contracts/backend-descriptors';
import type { ResolvedPhaseCatalog } from '../../config/process-catalog';
import {
  NO_BUILDER_LIFECYCLE,
  arraysRefEqual,
  modelsMapEqual,
  type BuilderLifecycleLookup
} from './builder-lifecycle';
import { projectAuthoredDisplay } from './display-projection';
import type { PhaseCatalogProjection } from './snapshot';

type Sanitize = (value: string) => string;

const KEY_MAX = 160;
const FIELD_MAX = 32;
const CODE_MAX = 64;
const MESSAGE_MAX = 512;
const MODEL_MAX = 512;

export interface PhaseCatalogComposeOptions {
  readonly sanitize: Sanitize;
  readonly availableModels: BackendMap<readonly string[]>;
  readonly defaultRunnerKind: BackendRunnerKind;
  /**
   * Feature 101 (T014) — the lifecycle facts for this kind. Optional so a host
   * with no catalog store wired keeps projecting rows; every record then omits
   * `lifecycle`, which is the truth rather than a filled-in default.
   */
  readonly lifecycle?: BuilderLifecycleLookup;
}

function catalogText(value: string, sanitize: Sanitize, max: number): string {
  return sanitize(value).slice(0, max);
}

function projectPhaseDefinition(
  definition: PhaseDefinition,
  sanitize: Sanitize
): PhaseDefinition {
  const common = {
    phaseId: catalogText(definition.phaseId, sanitize, PHASE_ID_MAX_LEN),
    name: catalogText(definition.name, sanitize, PHASE_NAME_MAX_LEN),
    version: definition.version,
    ...(definition.description !== undefined
      ? { description: catalogText(definition.description, sanitize, PHASE_DESCRIPTION_MAX_LEN) }
      : {}),
    ...(definition.model !== undefined
      ? { model: catalogText(definition.model, sanitize, MODEL_MAX) }
      : {}),
    ...(definition.effort !== undefined ? { effort: definition.effort } : {}),
    ...(definition.timeoutSeconds !== undefined
      ? { timeoutSeconds: definition.timeoutSeconds }
      : {}),
    ...(definition.loopable !== undefined ? { loopable: definition.loopable } : {}),
    // Inert text on this path: the retry-condition grammar is owned by the
    // sandboxed DSL evaluator, and this projection neither parses nor inspects it.
    // Bounding it is not inspecting it — a length is not a parse (feature 111).
    ...(definition.retryCondition !== undefined
      ? {
          retryCondition: catalogText(
            definition.retryCondition,
            sanitize,
            PHASE_RETRY_CONDITION_MAX_LEN
          )
        }
      : {}),
    ...(definition.isRequired !== undefined ? { isRequired: definition.isRequired } : {}),
    ...(definition.runner !== undefined ? { runner: definition.runner } : {}),
    // The containment and bound declarations. THESE WERE MISSING, and the Builder
    // is why it mattered: it fills its editor from the projected definition and
    // serialises the result back as the save body, so a declaration that never
    // arrives cannot be saved — it is dropped on a save the operator is told
    // succeeded. Six of them reached the webview anyway, by accident, because
    // `recognizedDisplay` copies every authored scalar onto `display`;
    // `capabilities` is the sole array-valued authored field and could not use
    // that route, so a narrowed authority silently widened back to
    // `DEFAULT_CAPABILITY_SET` (every capability) on an unrelated edit.
    //
    // Enums and numbers, already validated to their declared sets and bounds by
    // `validatePhaseDefinition` — there is no free text here to sanitize, and
    // copying a value is not deciding anything with it, so this stays plumbing in
    // the sense `authored-fields-have-readers.test.ts` means.
    ...(definition.sideEffects !== undefined ? { sideEffects: definition.sideEffects } : {}),
    ...(definition.evidencePolicy !== undefined
      ? { evidencePolicy: definition.evidencePolicy }
      : {}),
    ...(definition.hostVerification !== undefined
      ? { hostVerification: definition.hostVerification }
      : {}),
    ...(definition.capabilities !== undefined
      ? { capabilities: Object.freeze([...definition.capabilities]) }
      : {}),
    ...(definition.spendBoundUsd !== undefined
      ? { spendBoundUsd: definition.spendBoundUsd }
      : {}),
    ...(definition.spendBoundTokens !== undefined
      ? { spendBoundTokens: definition.spendBoundTokens }
      : {}),
    ...(definition.forceContinueOnRetryCap !== undefined
      ? { forceContinueOnRetryCap: definition.forceContinueOnRetryCap }
      : {}),
    // FR-R3-157 — projected as a value, not as text: it is a closed enum the
    // validator has already checked, so there is nothing here for `sanitize` to
    // bound. Carried beside the boolean rather than in place of it, because the
    // Builder serializes what it was shown: a projection that dropped either
    // form would silently rewrite the author's phase on the next save.
    ...(definition.onRetryCap !== undefined ? { onRetryCap: definition.onRetryCap } : {}),
    ...(definition.nativeReview !== undefined ? { nativeReview: definition.nativeReview } : {}),
    ...(definition.resultContract !== undefined
      ? { resultContract: freezeResultContract(definition.resultContract) }
      : {})
  };
  return Object.freeze(
    definition.instruction !== undefined
      ? { ...common, instruction: catalogText(definition.instruction, sanitize, PHASE_INSTRUCTION_MAX_LEN) }
      : { ...common, skill: catalogText(definition.skill, sanitize, PHASE_SKILL_MAX_LEN) }
  );
}

/** The character cap for one authored Phase field's text, in `display` and in a list. */
function phaseDisplayMax(field: string): number {
  return field === 'instruction'
    ? PHASE_INSTRUCTION_MAX_LEN
    : field === 'retryCondition'
      ? PHASE_RETRY_CONDITION_MAX_LEN
      : field === 'description'
        ? PHASE_DESCRIPTION_MAX_LEN
        : field === 'skill'
          ? PHASE_SKILL_MAX_LEN
          : MODEL_MAX;
}

function projectDisplay(
  display: Readonly<Record<string, unknown>>,
  sanitize: Sanitize
): Readonly<Record<string, unknown>> {
  return projectAuthoredDisplay(display, sanitize, phaseDisplayMax);
}

interface PhaseCatalogMemo {
  readonly revision: string;
  readonly records: readonly PhaseSourceRecord[];
  readonly draftOnlyRecords: readonly PhaseSourceRecord[];
  readonly effective: readonly PhaseDefinition[];
  readonly warnings: readonly ResolvedPhaseCatalog['warnings'][number][];
  readonly sanitize: Sanitize;
  readonly availableModels: BackendMap<readonly string[]>;
  readonly defaultRunnerKind: BackendRunnerKind;
  readonly lifecycle: BuilderLifecycleLookup;
  readonly projection: PhaseCatalogProjection;
}

const PHASE_CATALOG_MEMO = new WeakMap<ResolvedPhaseCatalog, PhaseCatalogMemo>();

/** Projects the resolved Phase catalog, or `undefined` when the host has none. */
export function composePhaseCatalogProjection(
  phaseCatalog: ResolvedPhaseCatalog | undefined,
  options: PhaseCatalogComposeOptions
): PhaseCatalogProjection | undefined {
  if (!phaseCatalog) return undefined;
  const { sanitize, availableModels, defaultRunnerKind } = options;
  const lifecycleOf = options.lifecycle ?? NO_BUILDER_LIFECYCLE;
  const cached = PHASE_CATALOG_MEMO.get(phaseCatalog);
  if (
    cached !== undefined &&
    cached.revision === phaseCatalog.revision &&
    cached.sanitize === sanitize &&
    cached.defaultRunnerKind === defaultRunnerKind &&
    cached.lifecycle === lifecycleOf &&
    modelsMapEqual(cached.availableModels, availableModels) &&
    arraysRefEqual(cached.records, phaseCatalog.records) &&
    arraysRefEqual(cached.draftOnlyRecords, phaseCatalog.draftOnlyRecords) &&
    arraysRefEqual(cached.effective, phaseCatalog.effective) &&
    arraysRefEqual(cached.warnings, phaseCatalog.warnings)
  ) {
    return cached.projection;
  }
  const projectRecord = (record: PhaseSourceRecord) => {
    const definition = record.definition
      ? projectPhaseDefinition(record.definition, sanitize)
      : null;
    const runner = definition?.runner ?? defaultRunnerKind;
    // Keyed by the record's own `phaseId`, not by its `key`: the key carries a
    // positional suffix for the Library's repair affordance, and the manifest
    // knows a definition only by its id.
    const lifecycle = lifecycleOf(record.phaseId);
    return Object.freeze({
      key: catalogText(record.key, sanitize, KEY_MAX),
      phaseId: catalogText(record.phaseId, sanitize, PHASE_ID_MAX_LEN),
      status: record.status,
      definition,
      display: projectDisplay(record.display, sanitize),
      errors: Object.freeze(record.errors.map((error) => Object.freeze({
        field: catalogText(error.field, sanitize, FIELD_MAX),
        code: catalogText(error.code, sanitize, CODE_MAX),
        message: catalogText(error.message, sanitize, MESSAGE_MAX)
      }))),
      ...(definition?.model !== undefined
        ? { modelAvailable: (availableModels[runner] ?? []).includes(definition.model) }
        : {}),
      ...(lifecycle !== undefined ? { lifecycle } : {})
    });
  };
  const projection: PhaseCatalogProjection = Object.freeze({
    state: 'ready' as const,
    // BUG-001 (101) — the resolved rows, then the saved-but-unpublished ones. Both go
    // through the same projector, so a draft row is sanitized and capped by the
    // code that has always done it rather than by a second path beside it.
    //
    // Appended rather than interleaved because that is where the row already sat:
    // an unsaved new Phase is added at the end of the editor's list, so a save
    // leaves it exactly where the operator last saw it. `lifecycle` needs no
    // special handling — the lookup is keyed by definition id, and a draft-only
    // definition has an entry like any other.
    //
    // `effective` below is untouched: a draft is not part of what runs (100
    // FR-007), and the launch surface reads a record's `lifecycle.state` before it
    // offers anything, so a `draft` row contributes no launchable.
    records: Object.freeze([
      ...phaseCatalog.records.map(projectRecord),
      ...phaseCatalog.draftOnlyRecords.map(projectRecord)
    ]),
    effective: Object.freeze(
      phaseCatalog.effective.map((definition) => projectPhaseDefinition(definition, sanitize))
    ),
    revision: phaseCatalog.revision,
    warnings: Object.freeze(phaseCatalog.warnings.map((warning) => Object.freeze({
      code: catalogText(warning.code, sanitize, CODE_MAX),
      message: catalogText(warning.message, sanitize, MESSAGE_MAX)
    })))
  });
  PHASE_CATALOG_MEMO.set(phaseCatalog, {
    revision: phaseCatalog.revision,
    records: phaseCatalog.records.slice(),
    draftOnlyRecords: phaseCatalog.draftOnlyRecords.slice(),
    effective: phaseCatalog.effective.slice(),
    warnings: phaseCatalog.warnings.slice(),
    sanitize,
    availableModels,
    defaultRunnerKind,
    lifecycle: lifecycleOf,
    projection
  });
  return projection;
}
