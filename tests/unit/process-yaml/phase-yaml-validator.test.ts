// Feature 084 T015/T017 — the closed-format validator (test-first).
//
// Two refusal levels, and the difference matters (FR-027):
//
//   document — the file is not a thing we know how to read at all: no
//              apiVersion, no kind, or a version or kind we do not support.
//              No plan is produced.
//   resource — the file is one of ours but the resource inside it is
//              malformed. A plan row can still say so, naming every defect
//              in one pass rather than the first (FR-026).
//
// FR-001, FR-002, FR-005, FR-006, FR-008, FR-009, FR-026, QS-11, QS-19-22.

import { describe, it, expect } from 'vitest';
import {
  PHASE_RETRY_CONDITION_MAX_LEN,
  RETRY_CAP_OUTCOMES
} from '../../../src/contracts/process-definitions';
import { parseDocumentText } from '../../../src/services/process-yaml/yaml-parser';
import {
  DEFECT_FIELD_MAX,
  validatePhaseDocument
} from '../../../src/services/process-yaml/phase-yaml-validator';
import type {
  ImportDefect,
  PhaseYamlDocument
} from '../../../src/services/process-yaml/types';

function validate(text: string) {
  const parsed = parseDocumentText(text);
  if (!parsed.ok) {
    throw new Error(`fixture did not parse: ${parsed.refusal.code} ${parsed.refusal.message}`);
  }
  return validatePhaseDocument(parsed.node);
}

function accepted(text: string): PhaseYamlDocument {
  const result = validate(text);
  if (!result.ok) {
    const detail =
      result.kind === 'document'
        ? result.refusal.message
        : result.defects.map((d) => `${d.field}:${d.code}`).join(', ');
    throw new Error(`expected acceptance, got ${result.kind} refusal: ${detail}`);
  }
  return result.document;
}

function defects(text: string): readonly ImportDefect[] {
  const result = validate(text);
  if (result.ok) throw new Error('expected the resource to be refused');
  if (result.kind !== 'resource') {
    throw new Error(`expected a resource refusal, got a document refusal: ${result.refusal.code}`);
  }
  return result.defects;
}

function documentRefusal(text: string) {
  const result = validate(text);
  if (result.ok) throw new Error('expected the document to be refused');
  if (result.kind !== 'document') {
    throw new Error(`expected a document refusal, got defects on ${result.resourceId}`);
  }
  return result.refusal;
}

function doc(body: {
  apiVersion?: string | null;
  kind?: string | null;
  metadata?: readonly string[];
  spec?: readonly string[];
}): string {
  const lines: string[] = [];
  if (body.apiVersion !== null) lines.push(`apiVersion: ${body.apiVersion ?? 'schegent/v1'}`);
  if (body.kind !== null) lines.push(`kind: ${body.kind ?? 'Phase'}`);
  lines.push('metadata:');
  for (const line of body.metadata ?? ['phaseId: my-phase', 'name: My Phase', 'version: 1']) {
    lines.push(`  ${line}`);
  }
  lines.push('spec:');
  for (const line of body.spec ?? ['instruction: Do the thing']) {
    lines.push(`  ${line}`);
  }
  return `${lines.join('\n')}\n`;
}

describe('phase-yaml-validator — document level (FR-002, FR-027)', () => {
  it('admits only the two native review kinds', () => {
    for (const kind of ['code', 'security'] as const) {
      expect(accepted(doc({ spec: ['instruction: Fix confirmed findings', `nativeReview: ${kind}`] })).spec.nativeReview).toBe(kind);
    }
    expect(validate(doc({ spec: ['instruction: Fix confirmed findings', 'nativeReview: arbitrary-command'] })))
      .toMatchObject({ ok: false, kind: 'resource', defects: expect.arrayContaining([
        expect.objectContaining({ field: 'nativeReview', code: 'invalid-enum' })
      ]) });
  });
  it('accepts the minimal well-formed document', () => {
    expect(accepted(doc({}))).toEqual({
      apiVersion: 'schegent/v1',
      kind: 'Phase',
      metadata: { phaseId: 'my-phase', name: 'My Phase', version: 1 },
      spec: { instruction: 'Do the thing' }
    });
  });

  it('refuses a document that declares no apiVersion', () => {
    expect(documentRefusal(doc({ apiVersion: null })).code).toBe('unsupported-version');
  });

  it('refuses a document that declares no kind', () => {
    expect(documentRefusal(doc({ kind: null })).code).toBe('unsupported-kind');
  });

  it('refuses an unsupported apiVersion', () => {
    const refusal = documentRefusal(doc({ apiVersion: 'schegent/v2' }));
    expect(refusal.code).toBe('unsupported-version');
    expect(refusal.message).toContain('schegent/v1');
  });

  it('refuses an unsupported kind', () => {
    expect(documentRefusal(doc({ kind: 'Pipeline' })).code).toBe('unsupported-kind');
  });

  it('checks the version before the kind, so an unknown format is not misreported', () => {
    expect(documentRefusal(doc({ apiVersion: 'other/v9', kind: 'Pipeline' })).code).toBe(
      'unsupported-version'
    );
  });

  it('bounds the echoed value rather than reflecting the document back', () => {
    const refusal = documentRefusal(doc({ apiVersion: 'x'.repeat(5000) }));
    expect(refusal.message.length).toBeLessThanOrEqual(512);
  });
});

describe('phase-yaml-validator — closed key set (FR-001)', () => {
  it('refuses an unknown top-level key', () => {
    const found = defects(`${doc({})}extra: value\n`);
    expect(found).toContainEqual(expect.objectContaining({ field: 'extra', code: 'unknown-field' }));
  });

  it('refuses an unknown metadata key', () => {
    const found = defects(
      doc({ metadata: ['phaseId: my-phase', 'name: N', 'version: 1', 'author: someone'] })
    );
    expect(found).toContainEqual(
      expect.objectContaining({ field: 'author', code: 'unknown-field' })
    );
  });

  it('refuses an unknown spec key', () => {
    const found = defects(doc({ spec: ['instruction: i', 'shell: rm -rf /'] }));
    expect(found).toContainEqual(expect.objectContaining({ field: 'shell', code: 'unknown-field' }));
  });

  // T017 — FR-009. Each of these is a host-resolved field on the runtime
  // definition and none is portable. The closed-format rule is what refuses
  // them; there is no per-field denial list to keep in sync.
  //
  // Narrowed by feature 098 (FR-003): `sideEffects` and `evidencePolicy` are
  // authored intent, not host state, and are portable from this feature on —
  // their acceptance and their closed sets are asserted in the containment
  // describe below. The two that remain describe the host's own state (which
  // prompt build ran, which layer a row resolved from) and stay unwritable.
  it.each(['promptVersion', 'sourceScope'])(
    'refuses the non-portable field %s',
    (field) => {
      const found = defects(doc({ spec: ['instruction: i', `${field}: something`] }));
      expect(found).toContainEqual(
        expect.objectContaining({ field, code: 'unknown-field' })
      );
    }
  );

  it('refuses metadata or spec that is not a mapping', () => {
    const found = defects('apiVersion: schegent/v1\nkind: Phase\nmetadata: nope\nspec:\n  instruction: i\n');
    expect(found).toContainEqual(
      expect.objectContaining({ field: 'metadata', code: 'mapping-required' })
    );
  });

  it('refuses a document with no spec', () => {
    const found = defects('apiVersion: schegent/v1\nkind: Phase\nmetadata:\n  phaseId: p\n  name: N\n  version: 1\n');
    expect(found).toContainEqual(expect.objectContaining({ field: 'spec', code: 'required' }));
  });
});

describe('phase-yaml-validator — identity metadata (FR-005)', () => {
  it('requires phaseId to match the catalog id pattern', () => {
    const found = defects(doc({ metadata: ['phaseId: Not Valid', 'name: N', 'version: 1'] }));
    expect(found).toContainEqual(
      expect.objectContaining({ field: 'phaseId', code: 'invalid-pattern' })
    );
  });

  it('requires a name', () => {
    const found = defects(doc({ metadata: ['phaseId: p', 'version: 1'] }));
    expect(found).toContainEqual(expect.objectContaining({ field: 'name', code: 'required' }));
  });

  it('requires version to be a positive integer', () => {
    for (const raw of ['0', '-1', '1.5', 'abc']) {
      const found = defects(doc({ metadata: ['phaseId: p', 'name: N', `version: ${raw}`] }));
      expect(found).toContainEqual(
        expect.objectContaining({ field: 'version', code: 'positive-integer-required' })
      );
    }
  });

  it('refuses a quoted version, because the author marked it as text', () => {
    const found = defects(doc({ metadata: ['phaseId: p', 'name: N', 'version: "1"'] }));
    expect(found).toContainEqual(
      expect.objectContaining({ field: 'version', code: 'positive-integer-required' })
    );
  });

  it('accepts an optional description', () => {
    const document = accepted(
      doc({ metadata: ['phaseId: p', 'name: N', 'version: 1', 'description: What it does'] })
    );
    expect(document.metadata.description).toBe('What it does');
  });
});

describe('phase-yaml-validator — directive (FR-006, FR-007)', () => {
  it('refuses a resource carrying both instruction and skill', () => {
    const found = defects(doc({ spec: ['instruction: i', 'skill: speckit-plan'] }));
    expect(found).toContainEqual(
      expect.objectContaining({ field: 'directive', code: 'exactly-one-required' })
    );
  });

  it('refuses a resource carrying neither', () => {
    const found = defects(doc({ spec: ['model: opus'] }));
    expect(found).toContainEqual(
      expect.objectContaining({ field: 'directive', code: 'exactly-one-required' })
    );
  });

  it('carries skill through as a plain string without resolving it', () => {
    const document = accepted(doc({ spec: ['skill: does-not-exist-anywhere'] }));
    expect(document.spec.skill).toBe('does-not-exist-anywhere');
  });
});

describe('phase-yaml-validator — model reaches argv (FR-034, H5)', () => {
  // The definition validator refuses a model that is not a safe argv token (FR-R3-105); the reader called
  // it only non-blank, so a flag-shaped value previewed clean and was refused at the commit. The leaf is
  // shared now, and the parity differential holds the two together on every boundary.
  it.each([
    ['a flag', '--dangerously-skip-permissions', 'invalid-charset'],
    ['a space inside', '"two words"', 'invalid-charset'],
    ['over the length bound', `m${'x'.repeat(130)}`, 'invalid-length']
  ])('refuses a model that is %s, naming the field', (_label, value, code) => {
    const found = defects(doc({ spec: ['instruction: i', `model: ${value}`] }));
    expect(found).toContainEqual(expect.objectContaining({ field: 'model', code }));
  });

  it('still accepts a vendor-shaped model and still calls a blank one blank', () => {
    expect(accepted(doc({ spec: ['instruction: i', 'model: claude-opus-4.5:thinking/high'] })).spec.model).toBe(
      'claude-opus-4.5:thinking/high'
    );
    const found = defects(doc({ spec: ['instruction: i', 'model: " "'] }));
    expect(found).toContainEqual(expect.objectContaining({ field: 'model', code: 'non-empty-required' }));
  });
});

describe('phase-yaml-validator — portable behavior fields (FR-008)', () => {
  it('accepts every portable field at once', () => {
    const document = accepted(
      doc({
        spec: [
          'instruction: |-',
          '  line one',
          '  line two',
          'runner: claude',
          'model: opus',
          'effort: high',
          'timeoutSeconds: 120',
          'loopable: true',
          'isRequired: false',
          'retryCondition: attempts < 3'
        ]
      })
    );
    expect(document.spec).toEqual({
      instruction: 'line one\nline two',
      runner: 'claude',
      model: 'opus',
      effort: 'high',
      timeoutSeconds: 120,
      loopable: true,
      isRequired: false,
      retryCondition: 'attempts < 3'
    });
  });

  it('constrains runner to the values the catalog accepts', () => {
    const found = defects(doc({ spec: ['instruction: i', 'runner: rogue'] }));
    expect(found).toContainEqual(
      expect.objectContaining({ field: 'runner', code: 'invalid-enum' })
    );
  });

  it('constrains effort to the values the catalog accepts', () => {
    const found = defects(doc({ spec: ['instruction: i', 'effort: extreme'] }));
    expect(found).toContainEqual(
      expect.objectContaining({ field: 'effort', code: 'invalid-enum' })
    );
  });

  it('keeps the runner and effort compatibility rule the catalog enforces', () => {
    const found = defects(doc({ spec: ['instruction: i', 'runner: agy', 'effort: max'] }));
    expect(found).toContainEqual(
      expect.objectContaining({ field: 'effort', code: 'runner-incompatible' })
    );
  });

  it('constrains timeoutSeconds to the catalog range', () => {
    for (const raw of ['0', '3601', 'soon', '"120"']) {
      const found = defects(doc({ spec: ['instruction: i', `timeoutSeconds: ${raw}`] }));
      expect(found).toContainEqual(
        expect.objectContaining({ field: 'timeoutSeconds', code: 'invalid-range' })
      );
    }
  });

  it('requires booleans to be unquoted true or false', () => {
    for (const raw of ['yes', '1', '"true"']) {
      const found = defects(doc({ spec: ['instruction: i', `loopable: ${raw}`] }));
      expect(found).toContainEqual(
        expect.objectContaining({ field: 'loopable', code: 'boolean-required' })
      );
    }
  });

  it('carries retryCondition as text without judging the expression', () => {
    const document = accepted(
      doc({ spec: ['instruction: i', 'retryCondition: "this is not a valid expression"'] })
    );
    expect(document.spec.retryCondition).toBe('this is not a valid expression');
  });

  it('refuses an empty retryCondition', () => {
    const found = defects(doc({ spec: ['instruction: i', 'retryCondition: ""'] }));
    expect(found).toContainEqual(
      expect.objectContaining({ field: 'retryCondition', code: 'non-empty-required' })
    );
  });

  // Feature 111 (T691) — the length bound. It is a length check on an inert
  // string, so it does not make this module a second parse site: the case above
  // ('carries retryCondition as text without judging the expression') still holds,
  // and is what keeps these two assertions from being the same assertion.

  it('accepts a retryCondition of exactly the bound', () => {
    const atBound = `a > 0 or ${'b'.repeat(PHASE_RETRY_CONDITION_MAX_LEN - 13)} > 0`;
    expect(atBound).toHaveLength(PHASE_RETRY_CONDITION_MAX_LEN);
    const document = accepted(doc({ spec: ['instruction: i', `retryCondition: ${atBound}`] }));
    expect(document.spec.retryCondition).toBe(atBound);
  });

  it('refuses one character past the bound, as a length', () => {
    const over = `a > 0 or ${'b'.repeat(PHASE_RETRY_CONDITION_MAX_LEN - 12)} > 0`;
    expect(over).toHaveLength(PHASE_RETRY_CONDITION_MAX_LEN + 1);
    const found = defects(doc({ spec: ['instruction: i', `retryCondition: ${over}`] }));
    expect(found).toContainEqual(
      expect.objectContaining({ field: 'retryCondition', code: 'invalid-length' })
    );
    // The same sentence the catalog resolver and the runner emit, asserted whole
    // (FR-012): both numbers, and the identical wording on every route.
    expect(found.find((d) => d.field === 'retryCondition')?.message).toBe(
      `retryCondition is ${over.length} characters; the maximum is 512`
    );
  });

  it('refuses an over-long condition on length even when it is also unparseable', () => {
    // The import route never parses, so an over-long garbage string can only ever
    // come back as a length — pinning that this module did not quietly gain an
    // expression check alongside the length one.
    const found = defects(
      doc({ spec: ['instruction: i', `retryCondition: ${'('.repeat(600)}`] })
    );
    const codes = found.filter((d) => d.field === 'retryCondition').map((d) => d.code);
    expect(codes).toEqual(['invalid-length']);
  });
});

// Feature 098 T006 — the two containment fields, one case per row of the
// refusal table in `contracts/phase-document-fields.md`.
//
// The fields are validated by membership against a frozen literal set, in the
// shape `runner` and `effort` already use, and nothing here checks a
// cross-field rule: `sideEffects: git` under a Git-incapable runner is refused
// by the catalog-side save gate, and a second enforcement site would be two
// places that can disagree.
describe('phase-yaml-validator — containment fields (FR-001, FR-002)', () => {
  it.each(['none', 'workspace', 'git', 'unrestricted'])('accepts sideEffects: %s', (value) => {
    const document = accepted(doc({ spec: ['instruction: i', `sideEffects: ${value}`] }));
    expect(document.spec.sideEffects).toBe(value);
  });

  it.each(['required', 'best-effort', 'none'])('accepts evidencePolicy: %s', (value) => {
    const document = accepted(doc({ spec: ['instruction: i', `evidencePolicy: ${value}`] }));
    expect(document.spec.evidencePolicy).toBe(value);
  });

  it('accepts both fields alongside the rest of the spec', () => {
    const document = accepted(
      doc({
        spec: [
          'instruction: i',
          'runner: claude',
          'sideEffects: git',
          'evidencePolicy: best-effort'
        ]
      })
    );
    expect(document.spec).toEqual({
      instruction: 'i',
      runner: 'claude',
      sideEffects: 'git',
      evidencePolicy: 'best-effort'
    });
  });

  it('refuses a sideEffects value outside the closed set', () => {
    const found = defects(doc({ spec: ['instruction: i', 'sideEffects: readonly'] }));
    expect(found).toContainEqual(
      expect.objectContaining({
        field: 'sideEffects',
        code: 'invalid-enum',
        message: 'Phase sideEffects must be one of none, workspace, git, unrestricted'
      })
    );
  });

  // FR-R3-157 — `onRetryCap`, closed to the same registry the catalog validator
  // uses. The import path and the save path must refuse the same set, or a file
  // imports clean and is then rejected when the Builder writes it back.
  it('refuses an onRetryCap value outside the closed set', () => {
    const found = defects(doc({ spec: ['instruction: i', 'onRetryCap: continue-ish'] }));
    expect(found).toContainEqual(
      expect.objectContaining({
        field: 'onRetryCap',
        code: 'invalid-enum',
        message: 'Phase onRetryCap must be one of fail, continue, continue-degraded'
      })
    );
  });

  it.each(RETRY_CAP_OUTCOMES)('accepts onRetryCap: %s', (value) => {
    const document = accepted(doc({ spec: ['instruction: i', `onRetryCap: ${value}`] }));
    expect(document.spec.onRetryCap).toBe(value);
  });

  it('accepts both authored forms on one phase, carrying each verbatim (V2)', () => {
    // Contradictory on purpose: `onRetryCap: continue-degraded` beside
    // `forceContinueOnRetryCap: false`. The validator's job is to admit the
    // pair, not to reconcile it — precedence lives in `resolveRetryCapOutcome`,
    // the one resolution site (FR-007). Refusing the pair here would mean an
    // author could not add the new field without deleting the old one in the
    // same edit, which is the guarantee FR-002 makes loudest.
    const document = accepted(
      doc({
        spec: [
          'instruction: i',
          'onRetryCap: continue-degraded',
          'forceContinueOnRetryCap: false'
        ]
      })
    );
    expect(document.spec).toEqual({
      instruction: 'i',
      onRetryCap: 'continue-degraded',
      forceContinueOnRetryCap: false
    });
  });

  it('refuses an evidencePolicy value outside the closed set', () => {
    const found = defects(doc({ spec: ['instruction: i', 'evidencePolicy: maybe'] }));
    expect(found).toContainEqual(
      expect.objectContaining({
        field: 'evidencePolicy',
        code: 'invalid-enum',
        message: 'Phase evidencePolicy must be one of required, best-effort, none'
      })
    );
  });

  // A key with nothing after it parses as an empty mapping, so the empty and
  // the non-scalar rows of the refusal table reach the same shared path. Both
  // are asserted because the table lists both, and because a future reader
  // hitting one of them should find the case here rather than infer it. The
  // non-scalar case is written as a nested block mapping because a flow
  // collection never reaches the validator — the scanner refuses it outright.
  it.each([
    ['empty', ['sideEffects:']],
    ['a mapping', ['sideEffects:', '  a: b']]
  ])('refuses sideEffects that is %s', (_label, lines) => {
    const found = defects(doc({ spec: ['instruction: i', ...lines] }));
    expect(found).toContainEqual(
      expect.objectContaining({ field: 'sideEffects', code: 'scalar-required' })
    );
  });

  it('refuses a wrong-case key as an unknown key rather than reading it', () => {
    const found = defects(doc({ spec: ['instruction: i', 'SideEffects: git'] }));
    expect(found).toContainEqual(
      expect.objectContaining({ field: 'SideEffects', code: 'unknown-field' })
    );
  });

  it('accepts a document declaring neither field', () => {
    const document = accepted(doc({ spec: ['instruction: i'] }));
    expect(document.spec.sideEffects).toBeUndefined();
    expect(document.spec.evidencePolicy).toBeUndefined();
  });
});

describe('phase-yaml-validator — reports every defect in one pass (FR-026)', () => {
  it('names all four problems rather than stopping at the first', () => {
    const found = defects(
      doc({
        metadata: ['phaseId: Not Valid', 'version: 0', 'author: x'],
        spec: ['effort: extreme']
      })
    );
    const codes = found.map((d) => `${d.field}/${d.code}`);
    expect(codes).toEqual(
      expect.arrayContaining([
        'phaseId/invalid-pattern',
        'name/required',
        'version/positive-integer-required',
        'author/unknown-field',
        'effort/invalid-enum',
        'directive/exactly-one-required'
      ])
    );
  });

  it('bounds every defect field so a document cannot inject a wall of text', () => {
    const found = defects(doc({ metadata: ['phaseId: p', 'name: N', 'version: 1', `${'k'.repeat(200)}: v`] }));
    for (const defect of found) {
      // Asserted against the constant, not a literal: this bound and the catalog
      // validator's own came to disagree precisely because each was written as a
      // number in its own file.
      expect(defect.field.length).toBeLessThanOrEqual(DEFECT_FIELD_MAX);
      expect(defect.code.length).toBeLessThanOrEqual(64);
      expect(defect.message.length).toBeLessThanOrEqual(512);
    }
  });

  it('reports the resource id when it is readable, and null when it is not', () => {
    const withId = validate(doc({ spec: ['instruction: i', 'skill: s'] }));
    expect(withId.ok).toBe(false);
    if (!withId.ok && withId.kind === 'resource') expect(withId.resourceId).toBe('my-phase');

    const withoutId = validate(doc({ metadata: ['name: N', 'version: 1'] }));
    expect(withoutId.ok).toBe(false);
    if (!withoutId.ok && withoutId.kind === 'resource') expect(withoutId.resourceId).toBeNull();
  });

  it('Round 10 M077: rejects a __proto__ key inside resultContract without polluting prototypes', () => {
    const found = defects(
      doc({
        spec: [
          'instruction: Run checks',
          'resultContract:',
          '  version: 1',
          '  operator: json-path',
          '  __proto__:',
          '    polluted: true',
          '  source:',
          '    kind: stdout',
          '  fields:',
          '    - fieldId: status',
          '      type: string',
          '      required: true',
          '      selector: $.status',
          '  completion:',
          '    left:',
          '      source: result-field',
          '      fieldId: status',
          '    operator: equals',
          '    right: ok'
        ]
      })
    );
    expect(found.some((d) => d.field.includes('__proto__') || d.code === 'unknown-field')).toBe(true);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('Round 10 M078: pins exact invalid-enum messages for runner, effort, and hostVerification', () => {
    const found = defects(
      doc({
        spec: ['instruction: Run checks', 'runner: bogus', 'effort: extreme', 'hostVerification: bogus']
      })
    );
    expect(found).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          field: 'runner',
          code: 'invalid-enum',
          message: expect.stringContaining('Phase runner must be one of')
        }),
        expect.objectContaining({
          field: 'effort',
          code: 'invalid-enum',
          message: expect.stringContaining('Phase effort must be one of')
        }),
        expect.objectContaining({
          field: 'hostVerification',
          code: 'invalid-enum',
          message: expect.stringContaining('Phase hostVerification must be one of')
        })
      ])
    );
  });

  it('Round 10 L045: preserves full resultContract.fields[0].selector path (33 chars) without 32-char truncation', () => {
    const found = defects(
      doc({
        spec: [
          'instruction: Run checks',
          'resultContract:',
          '  version: 1',
          '  operator: json-path',
          '  source:',
          '    kind: stdout',
          '  fields:',
          '    - fieldId: status',
          '      type: string',
          '      required: true',
          '      selector: ""',
          '  completion:',
          '    left:',
          '      source: result-field',
          '      fieldId: status',
          '    operator: equals',
          '    right: ok'
        ]
      })
    );
    expect(found.map((d) => d.field)).toContain('resultContract.fields[0].selector');
  });
});
