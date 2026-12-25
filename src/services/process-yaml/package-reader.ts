// Feature 086 T034 — the reading primitives a package of any kind needs.
//
// Feature 085 wrote all of this inside `pipeline-document.ts`, which was right
// while there was one package kind. Feature 086 adds a second, and these pieces
// are the ones that turned out to be about PACKAGES rather than about Pipelines:
// coercing a scalar the way the catalog will see it, synthesizing a
// prototype-less mapping, admitting a section against a closed key set, refusing
// a second root, finding a repeated declared id, and putting the envelope back on
// an included body so the shipped reader for that kind can do the work.
//
// The alternative to a shared module was to export them from `pipeline-document`,
// which would have made the Pipeline reader the de-facto library for a third
// kind, or to copy them, which would fork `plainValue` — and `plainValue` is the
// one thing standing between a `__proto__` key in a document nobody here wrote
// and a prototype on an object handed straight to a catalog validator. A forked
// copy of a security-relevant rule is the failure mode this module exists to
// prevent.
//
// What is NOT here: anything that knows a kind's field names, admitted key sets,
// or validator. Those stay in the reader for that kind, so this module cannot
// become a place where the two kinds' rules quietly converge.

import { defect, unknownField } from './phase-yaml-validator';
import type {
  ImportDefect,
  YamlMappingEntry,
  YamlMappingNode,
  YamlNode
} from './types';
import { PHASE_YAML_API_VERSION } from './types';
import { plainValue, scalarValue } from './yaml-plain-value';

export { plainValue, scalarValue };

/** How much of an author-supplied value a refusal may quote back. */
const ECHO_MAX = 64;

export function echo(value: string): string {
  return value.length <= ECHO_MAX ? value : value.slice(0, ECHO_MAX);
}

export function hasOwn(target: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(target, key);
}

/**
 * Collect the admitted keys of one section into the raw object the catalog
 * validator reads, reporting anything the closed format does not admit.
 */
export function admitSection(
  section: YamlMappingNode,
  admitted: ReadonlySet<string>,
  raw: Record<string, unknown>,
  defects: ImportDefect[],
  rename?: Readonly<Record<string, string>>
): void {
  for (const entry of section.entries) {
    if (!admitted.has(entry.key)) {
      defects.push(unknownField(entry.key));
      continue;
    }
    const key = rename?.[entry.key] ?? entry.key;
    if (hasOwn(raw, key)) continue;
    raw[key] = plainValue(entry.value);
  }
}

/**
 * FR-003a — a package has exactly one root. An included resource that repeats
 * `apiVersion` or `kind` is a second one, and the whole document is refused
 * before any resource is classified so FR-026 holds.
 */
export function declaresSecondRoot(items: readonly YamlNode[]): boolean {
  return items.some(
    (item) =>
      item.kind === 'mapping' &&
      item.entries.some((entry) => entry.key === 'apiVersion' || entry.key === 'kind')
  );
}

/**
 * The id an included resource DECLARES, before anyone asks whether it is a good
 * one.
 *
 * Read raw rather than taken from classification, because the check it feeds runs
 * before any resource is classified (FR-026) and because a malformed resource
 * still declared something. Classification reports `resourceId: null` for an id
 * that fails the pattern — correct there, since a malformed row claims no id for
 * dependency resolution — but reusing that answer here would let a well-formed
 * resource silently win over a broken twin, which is exactly the outcome the
 * duplicate-id refusal excludes.
 *
 * An absent or empty declaration is not a claim: two resources that name no id
 * are not two claims on one id, and each reports its own defect.
 */
function declaredId(item: YamlNode, idKey: string): string | null {
  if (item.kind !== 'mapping') return null;
  const metadata = item.entries.find((entry) => entry.key === 'metadata');
  if (metadata === undefined || metadata.value.kind !== 'mapping') return null;
  const declared = metadata.value.entries.find((entry) => entry.key === idKey);
  if (declared === undefined || declared.value.kind !== 'scalar') return null;
  if (declared.value.value.length === 0) return null;
  return declared.value.value;
}

/**
 * The first id two resources in one section both claim, or `null`.
 *
 * Ids are compared **within** a section only. Each section is a different
 * catalog, so a Phase spelled like the Pipeline that includes it is not a second
 * claim on the Pipeline's id; and a package declares exactly one root by
 * construction, because `declaresSecondRoot` has already refused anything else.
 *
 * `idKey` is the section's own spelling — `id` for a Pipeline, `phaseId` for a
 * Phase. Passing it in rather than trying both keeps a Phase that happens to
 * carry an `id` key from being read as a claim: that key is an unknown field
 * there, and this scan is not the place that says so.
 */
export function firstRepeatedDeclaredId(
  items: readonly YamlNode[],
  idKey: string
): string | null {
  const seen = new Set<string>();
  for (const item of items) {
    const declared = declaredId(item, idKey);
    if (declared === null) continue;
    if (seen.has(declared)) return declared;
    seen.add(declared);
  }
  return null;
}

/**
 * An included resource as the standalone document it is the body of.
 *
 * The package declared `apiVersion` and `kind` once, for every resource in it.
 * Putting them back on each body is what lets the shipped reader for that kind do
 * the work: the defects and the id an included resource gets are the ones a
 * standalone document of that kind would have got, produced by the same rules
 * rather than by a second copy of them (FR-008).
 */
export function standaloneNode(item: YamlMappingNode, kind: string): YamlMappingNode {
  const declare = (key: string, value: string): YamlMappingEntry => ({
    key,
    value: { kind: 'scalar', value, quoted: false, line: item.line },
    line: item.line
  });
  return {
    kind: 'mapping',
    line: item.line,
    entries: [
      declare('apiVersion', PHASE_YAML_API_VERSION),
      declare('kind', kind),
      ...item.entries
    ]
  };
}

/**
 * The `included` section, read once.
 *
 * `present` is whether the key exists at all — a references-only document has no
 * `included`, which is not a defect. `declared` is every named section whose key
 * exists whatever its shape, and `bySection` is only those that are well-formed
 * sequences; the two differ exactly for a section that is present and malformed,
 * which is why both are reported. Which sections are MANDATORY is the caller's
 * rule, not this function's: a Pipeline package's `included` carries Phases or
 * nothing, while a Workflow's three export depths differ precisely in which of
 * its sections they write, so a shared "at least one" rule would either refuse a
 * legal document or admit an empty section.
 *
 * The defects belong to the ROOT resource: there is no other resource to own
 * them, and ignoring a malformed `included` would quietly drop resources the
 * document declared.
 */
export interface IncludedRead {
  readonly present: boolean;
  readonly declared: ReadonlySet<string>;
  readonly bySection: ReadonlyMap<string, readonly YamlNode[]>;
  readonly defects: readonly ImportDefect[];
}

/**
 * Read `included` once, because its items feed two things that must agree: the
 * second-root and duplicate-id gates, which run before anything is classified,
 * and the per-item classification after them.
 *
 * `sections` is ordered, and callers iterate it in that order, so the read order
 * is the write order and a package's resources are classified in the order the
 * document declares them. A section the caller did not name is an unknown key.
 */
export function readIncludedSections(
  node: YamlMappingNode,
  sections: readonly string[]
): IncludedRead {
  const bySection = new Map<string, readonly YamlNode[]>();
  const declared = new Set<string>();
  const entry = node.entries.find((candidate) => candidate.key === 'included');
  if (entry === undefined) return { present: false, declared, bySection, defects: [] };

  const defects: ImportDefect[] = [];
  if (entry.value.kind !== 'mapping') {
    defects.push(defect('included', 'mapping-required', 'included must be a mapping'));
    return { present: true, declared, bySection, defects };
  }

  const admitted = new Set(sections);
  for (const child of entry.value.entries) {
    if (!admitted.has(child.key)) defects.push(unknownField(`included.${child.key}`));
  }

  for (const section of sections) {
    const found = entry.value.entries.find((candidate) => candidate.key === section);
    if (found === undefined) continue;
    declared.add(section);
    if (found.value.kind !== 'sequence') {
      defects.push(
        defect(
          `included.${section}`,
          'sequence-required',
          `included.${section} must be a sequence`
        )
      );
      continue;
    }
    bySection.set(section, found.value.items);
  }

  return { present: true, declared, bySection, defects };
}
