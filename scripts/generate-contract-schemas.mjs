#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import {
  ALL_IPC_COMMANDS,
  HOST_MESSAGES,
  HOST_MESSAGE_DEFINITIONS,
  IPC_COMMAND_FAMILIES,
  SHARED_IPC_DEFS,
  SIDEBAR_IPC_SCHEMA_VERSION as sidebarIpcSchemaVersion
} from './contracts/ipc-descriptors/index.mjs';
import {
  HOST_SNAPSHOT_IMPORTS,
  SHARED_SNAPSHOT_DEFS,
  SNAPSHOT_DECLARATIONS,
  SNAPSHOT_SCHEMA_VERSION,
  WEBVIEW_LEAF_ALIASES,
  WEBVIEW_LOCAL_IMPORTS
} from './contracts/snapshot-descriptors.mjs';
import {
  emitHostIpcTypes,
  emitHostSnapshotTypes,
  emitTypeExpr
} from './contracts/emit-types.mjs';
import { emitFamilyValidatorModule } from './contracts/emit-validators.mjs';
import { buildSidebarIpcJsonSchema } from './contracts/emit-json-schema.mjs';
import { emitWebviewSnapshotMirror } from './contracts/emit-webview-mirror.mjs';
import {
  emitWebviewBackendDescriptors,
  emitWebviewBackendKinds,
  extractBackendDescriptorTable,
  validateBackendManifestParity,
  validateSettingsSchemaParity
} from './contracts/emit-backend-descriptors.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHECK_ONLY = process.argv.includes('--check');
const GENERATED_SCHEMA_VERSION = 1;

function repoPath(...parts) {
  return path.join(REPO_ROOT, ...parts);
}

function readText(relativePath) {
  return fs.readFileSync(repoPath(relativePath), 'utf8');
}

function unwrapExpression(node) {
  let current = node;
  while (
    ts.isAsExpression(current)
    || ts.isTypeAssertionExpression(current)
    || ts.isParenthesizedExpression(current)
  ) {
    current = current.expression;
  }
  if (
    ts.isCallExpression(current)
    && ts.isPropertyAccessExpression(current.expression)
    && current.expression.getText() === 'Object.freeze'
    && current.arguments.length > 0
  ) {
    return unwrapExpression(current.arguments[0]);
  }
  return current;
}

class SourceExtractor {
  constructor(relativePath) {
    this.relativePath = relativePath;
    this.text = readText(relativePath);
    this.sourceFile = ts.createSourceFile(
      relativePath,
      this.text,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS
    );
    this.initializers = new Map();
    this.stringConstants = new Map();
    this.numberConstants = new Map();
    this.collectConstants(this.sourceFile);
  }

  collectConstants(node) {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const name = node.name.text;
      const initializer = unwrapExpression(node.initializer);
      this.initializers.set(name, initializer);
      if (ts.isStringLiteral(initializer) || ts.isNoSubstitutionTemplateLiteral(initializer)) {
        this.stringConstants.set(name, initializer.text);
      }
      if (ts.isNumericLiteral(initializer)) {
        this.numberConstants.set(name, Number(initializer.text));
      }
    }
    ts.forEachChild(node, (child) => this.collectConstants(child));
  }

  stringConst(name) {
    const value = this.stringConstants.get(name);
    if (value === undefined) {
      throw new Error(`${this.relativePath}: missing string constant ${name}`);
    }
    return value;
  }

  numberConst(name) {
    const value = this.numberConstants.get(name);
    if (value === undefined) {
      throw new Error(`${this.relativePath}: missing number constant ${name}`);
    }
    return value;
  }

  stringArray(name, seen = new Set()) {
    if (seen.has(name)) {
      throw new Error(`${this.relativePath}: circular const array ${name}`);
    }
    seen.add(name);
    const initializer = this.initializers.get(name);
    if (!initializer) {
      throw new Error(`${this.relativePath}: missing const array ${name}`);
    }
    const arrayNode = unwrapExpression(initializer);
    if (!ts.isArrayLiteralExpression(arrayNode)) {
      throw new Error(`${this.relativePath}: ${name} is not an array literal`);
    }
    const values = [];
    for (const element of arrayNode.elements) {
      if (ts.isSpreadElement(element)) {
        const spreadExpression = unwrapExpression(element.expression);
        if (!ts.isIdentifier(spreadExpression)) {
          throw new Error(`${this.relativePath}: unsupported spread in ${name}`);
        }
        values.push(...this.stringArray(spreadExpression.text, seen));
        continue;
      }
      const valueExpression = unwrapExpression(element);
      if (ts.isStringLiteral(valueExpression) || ts.isNoSubstitutionTemplateLiteral(valueExpression)) {
        values.push(valueExpression.text);
        continue;
      }
      if (ts.isIdentifier(valueExpression)) {
        values.push(this.stringConst(valueExpression.text));
        continue;
      }
      throw new Error(`${this.relativePath}: unsupported array element in ${name}`);
    }
    seen.delete(name);
    return values;
  }

  stringUnion(name) {
    let result = null;
    const collect = (node) => {
      if (ts.isLiteralTypeNode(node) && ts.isStringLiteral(node.literal)) {
        return [node.literal.text];
      }
      if (ts.isUnionTypeNode(node)) {
        return node.types.flatMap((child) => collect(child));
      }
      return [];
    };
    const visit = (node) => {
      if (ts.isTypeAliasDeclaration(node) && node.name.text === name) {
        result = collect(node.type);
        return;
      }
      ts.forEachChild(node, visit);
    };
    visit(this.sourceFile);
    if (!result) {
      throw new Error(`${this.relativePath}: missing string union ${name}`);
    }
    return result;
  }

  interfaceProperties(name) {
    let result = null;
    const visit = (node) => {
      if (ts.isInterfaceDeclaration(node) && node.name.text === name) {
        result = node.members
          .filter(ts.isPropertySignature)
          .map((member) => ({
            name: member.name.getText(this.sourceFile),
            optional: Boolean(member.questionToken),
            type: member.type ? normalizeWhitespace(member.type.getText(this.sourceFile)) : 'unknown'
          }));
        return;
      }
      ts.forEachChild(node, visit);
    };
    visit(this.sourceFile);
    if (!result) {
      throw new Error(`${this.relativePath}: missing interface ${name}`);
    }
    return result;
  }
}

function normalizeWhitespace(value) {
  return value.replace(/\s+/g, ' ').trim();
}

function json(value) {
  return JSON.stringify(value, null, 2) + '\n';
}

function tsLiteral(value) {
  return JSON.stringify(value, null, 2);
}

function makeSchema(name, title, generatedFrom, properties, required = Object.keys(properties)) {
  return {
    '$schema': 'https://json-schema.org/draft/2020-12/schema',
    '$id': `https://schegent.local/contracts/${name}.schema.json`,
    title,
    'x-generatedBy': 'scripts/generate-contract-schemas.mjs',
    'x-generatedSchemaVersion': GENERATED_SCHEMA_VERSION,
    'x-generatedFrom': generatedFrom,
    type: 'object',
    additionalProperties: false,
    required,
    properties
  };
}

function enumProperty(values) {
  return {
    type: 'array',
    items: { type: 'string', enum: values },
    uniqueItems: true
  };
}

function interfaceProperty(properties) {
  return {
    type: 'array',
    items: {
      type: 'object',
      additionalProperties: false,
      required: ['name', 'optional', 'type'],
      properties: {
        name: { type: 'string' },
        optional: { type: 'boolean' },
        type: { type: 'string' }
      }
    },
    default: properties
  };
}

function settingsPropertyFromPackage(key, property) {
  const type = Array.isArray(property.type) ? property.type.join('|') : property.type;
  return {
    key,
    type: property.enum ? 'enum' : type,
    default: property.default,
    scope: property.scope ?? 'resource',
    enum: property.enum ?? null,
    minimum: property.minimum ?? null,
    maximum: property.maximum ?? null,
    pattern: property.pattern ?? null,
    itemType: property.items?.type ?? null,
    itemPattern: property.items?.pattern ?? null,
    itemEnum: property.items?.enum ?? null
  };
}


/**
 * FR-R3-035 — the webview copies of the expression sandbox and the fatal-signature
 * registry are emitted from their host originals rather than maintained beside them.
 *
 * Threat T11 names `src/lib/retry-condition.ts` as the sole entry point for
 * evaluating operator expressions. It existed twice, and parity was inferred from
 * byte equality by a test whose own header recorded that it could not import the
 * webview source across the CJS/ESM line. The host copy is authoritative at run
 * time, so webview-only drift is a UX defect; the dangerous direction is the
 * reverse — a fix applied to the mirror, or an edit made to whichever copy the
 * editor opened first. Generation makes that impossible rather than discouraged.
 *
 * The two files do NOT have the same relationship, and treating them alike would
 * be a regression:
 *
 *   * `retry-condition.ts` is a genuine full-file mirror. It imports nothing, so
 *     the host source is emitted verbatim under a generated banner.
 *   * `fatal-signature-registry.ts` is a deliberate PROJECTION. The host is 253
 *     lines; the webview carries the shared type declarations and the
 *     `SIGNATURE_STREAMS` literal and none of the matching or classification
 *     logic. Emitting the whole host file would drag host-only logic into the
 *     webview bundle.
 *
 * The banner is produced here rather than hand-maintained. A hand-written banner
 * is exactly the kind of delta that makes byte equality brittle — it was the
 * four-line difference the previous parity test had to special-case.
 */
function generatedBanner(sourcePath) {
  return [
    '// GENERATED FILE — do not edit.',
    `//`,
    `// Emitted from ${sourcePath} by scripts/generate-contract-schemas.mjs.`,
    '// Edit the source and run: npm run contracts:generate',
    '//',
    '// `npm run contracts:check` (the first target of verify:all) fails when this',
    '// file and its source disagree, so a fix applied here alone cannot ship.',
    ''
  ].join('\n');
}

/** The host file verbatim, under a generated banner. */
function mirrorWholeFile(sourcePath) {
  const source = readText(sourcePath).replace(/\r\n/g, '\n');
  return `${generatedBanner(sourcePath)}\n${source.replace(/\n+$/, '')}\n`;
}

/**
 * The shared slice of the fatal-signature registry, selected from the AST by
 * declaration name rather than by scanning the text for punctuation.
 *
 * The first version located the end of the `FATAL_SIGNATURES` statement with
 * `indexOf(';', indexOf(')', anchor))`. An ordinary refactor breaks that: give
 * the `.map()` callback a block body and the first `)` belongs to the arrow's
 * parameter list while the first `;` belongs to a statement inside it, so the
 * slice ends mid-declaration and the generator writes syntactically invalid
 * TypeScript while reporting success.
 *
 * `contracts:check` does not catch that, and the reason is worth stating because
 * it applies to every generated artifact here: the check compares a file to a
 * fresh regeneration of itself. Corruption that is deterministic is therefore
 * *stable*, and stable output is exactly what the check calls correct. Staleness
 * and validity are different properties, and only the first was ever being
 * verified. `assertParses` below closes that gap.
 *
 * Selecting whole top-level statements by name also fixes a second problem the
 * text slice had: anything a future edit inserts between the two anchors — a
 * host-only helper, an import — was swept into the projection by position.
 * Nothing between them is copied now, only what is named.
 */
const FATAL_SIGNATURE_PROJECTION = Object.freeze([
  'FatalSignature',
  'FatalStream',
  'BOTH_STREAMS',
  'STDERR_ONLY',
  'FatalSignatureSpec',
  'SIGNATURE_STREAMS',
  'FATAL_SIGNATURES'
]);

/** The declared name of a top-level statement, or null if it has none. */
function declaredName(statement) {
  if (ts.isTypeAliasDeclaration(statement) || ts.isInterfaceDeclaration(statement)) {
    return statement.name.text;
  }
  if (ts.isVariableStatement(statement)) {
    const declaration = statement.declarationList.declarations[0];
    return declaration && ts.isIdentifier(declaration.name) ? declaration.name.text : null;
  }
  return null;
}

function projectFatalSignatures(sourcePath) {
  const text = readText(sourcePath).replace(/\r\n/g, '\n');
  const source = ts.createSourceFile(sourcePath, text, ts.ScriptTarget.Latest, true);

  const byName = new Map();
  for (const statement of source.statements) {
    const name = declaredName(statement);
    if (name !== null) byName.set(name, statement);
  }

  const missing = FATAL_SIGNATURE_PROJECTION.filter((name) => !byName.has(name));
  if (missing.length > 0) {
    throw new Error(
      `${sourcePath}: cannot project ${missing.join(', ')} — no top-level declaration with that ` +
        `name. The projection names what it copies; if a declaration was renamed, rename it in ` +
        `FATAL_SIGNATURE_PROJECTION rather than widening the selection.`
    );
  }

  // Emitted in source order, each statement with its leading comments, so the
  // projection reads like the region it comes from.
  const chosen = FATAL_SIGNATURE_PROJECTION.map((name) => byName.get(name)).sort(
    (a, b) => a.getStart(source, true) - b.getStart(source, true)
  );
  const shared = chosen
    .map((statement) => text.slice(statement.getStart(source, true), statement.getEnd()))
    .join('\n\n');

  const note = [
    '// This is a PROJECTION, not a whole-file mirror: the host module also owns',
    '// the matching and classification surface (FatalSource, EffectiveSignature,',
    '// FatalMatch, and the classifier), which the webview does not need and must',
    '// not carry. Only the declarations named in FATAL_SIGNATURE_PROJECTION appear',
    '// here, selected from the AST by name — not sliced out of a text range.',
    ''
  ].join('\n');
  return `${generatedBanner(sourcePath)}${note}\n${shared}\n`;
}

/**
 * Check that the generated JSON still contains the expected schema or inventory.
 * A deterministic generator can produce a valid but empty JSON object.
 */
function assertSubstantive(relativePath, content, requiredKeys) {
  const parsed = JSON.parse(content);
  const degenerate = requiredKeys.filter((key) => {
    const value = parsed[key];
    return value === null || typeof value !== 'object' || Object.keys(value).length === 0;
  });
  if (degenerate.length > 0) {
    throw new Error(
      `refusing to write ${relativePath}: generated ${degenerate.join(', ')} missing or empty`
    );
  }
  return content;
}

function assertLocalSchemaReferences(relativePath, schema) {
  const inspect = (node, location) => {
    if (node === null || typeof node !== 'object') return;
    if (typeof node.$ref === 'string' && node.$ref.startsWith('#/')) {
      const tokens = node.$ref.slice(2).split('/').map((part) => part.replace(/~1/g, '/').replace(/~0/g, '~'));
      const target = tokens.reduce(
        (current, token) => current !== null && typeof current === 'object' && Object.hasOwn(current, token)
          ? current[token]
          : undefined,
        schema
      );
      if (typeof target !== 'boolean' && (target === null || typeof target !== 'object' || Array.isArray(target))) {
        throw new Error(`refusing to write ${relativePath}: unresolved schema reference ${node.$ref} at ${location}`);
      }
    }
    for (const keyword of ['$defs', 'properties']) {
      for (const [key, child] of Object.entries(node[keyword] ?? {})) {
        inspect(child, `${location}/${keyword}/${key}`);
      }
    }
    for (const keyword of ['allOf', 'anyOf', 'oneOf']) {
      (node[keyword] ?? []).forEach((child, index) => inspect(child, `${location}/${keyword}/${index}`));
    }
    for (const keyword of ['additionalProperties', 'items', 'not', 'propertyNames']) {
      inspect(node[keyword], `${location}/${keyword}`);
    }
  };
  inspect(schema, '#');
  return schema;
}

/** Refuse to write TypeScript that does not parse. */
function assertParses(relativePath, content) {
  const parsed = ts.createSourceFile(relativePath, content, ts.ScriptTarget.Latest, true);
  const diagnostics = parsed.parseDiagnostics ?? [];
  if (diagnostics.length > 0) {
    const first = diagnostics[0];
    const { line } = parsed.getLineAndCharacterOfPosition(first.start ?? 0);
    throw new Error(
      `refusing to write ${relativePath}: the generated TypeScript does not parse ` +
        `(line ${line + 1}: ${ts.flattenDiagnosticMessageText(first.messageText, ' ')}). ` +
        `This is a generator defect, not a source defect — contracts:check cannot catch it, ` +
        `because deterministic corruption matches a regeneration of itself.`
    );
  }
  return content;
}

function writeOrCheck(relativePath, content, sourceDescriptor) {
  const absolutePath = repoPath(relativePath);
  const sourceNote = sourceDescriptor ? ` (source: ${sourceDescriptor})` : '';
  if (CHECK_ONLY) {
    let existing = '';
    try {
      existing = fs.readFileSync(absolutePath, 'utf8');
    } catch (err) {
      if (err.code === 'ENOENT') {
        return [`missing generated file: ${relativePath}${sourceNote}`];
      }
      throw err;
    }
    return existing === content ? [] : [`stale generated file: ${relativePath}${sourceNote}`];
  }
  fs.mkdirSync(path.dirname(absolutePath), { recursive: true });
  fs.writeFileSync(absolutePath, content, 'utf8');
  return [];
}

const sidebar = new SourceExtractor('src/contracts/sidebar-ipc.ts');
const audit = new SourceExtractor('src/contracts/audit-events.ts');
const state = new SourceExtractor('src/state/workflow-run.ts');
const stateSchema = new SourceExtractor('src/contracts/state-schema.ts');
const decisionResults = new SourceExtractor('src/contracts/decision-results.ts');
const workflowControls = new SourceExtractor('src/contracts/workflow-controls.ts');
const recoveryEnvelope = new SourceExtractor('src/contracts/recovery-envelope.ts');
const backendAvailability = new SourceExtractor('src/contracts/backend-availability.ts');
const queueSnapshot = new SourceExtractor('src/contracts/queue-snapshot.ts');
const featureRequest = new SourceExtractor('src/queue/feature-request.ts');
const featureRequestTypes = new SourceExtractor('src/contracts/feature-request-types.ts');
const runner = new SourceExtractor('src/runner/invocation-result.ts');

const packageJson = JSON.parse(readText('package.json'));
const backendDescriptorData = extractBackendDescriptorTable(REPO_ROOT);
validateBackendManifestParity({ ...backendDescriptorData, packageJson });
validateSettingsSchemaParity(REPO_ROOT, { ...backendDescriptorData, packageJson });
const settingsProperties = packageJson.contributes.configuration.properties;
const settings = Object.keys(settingsProperties)
  .sort()
  .map((key) => settingsPropertyFromPackage(key, settingsProperties[key]));

const commandTypes = sidebar.stringArray('COMMAND_TYPES');
const hostMessageTypes = sidebar.stringArray('HOST_MESSAGE_TYPES');
const sidebarIpcSchemaPath = 'src/contracts/generated/schemas/sidebar-ipc.schema.json';
const ipcDescriptorSources = [
  'scripts/contracts/ipc-descriptors/index.mjs',
  'scripts/contracts/ipc-descriptors/host-messages.mjs',
  ...IPC_COMMAND_FAMILIES.map(({ sourcePath }) => sourcePath)
];
function assertDescriptorCoverage(label, types, descriptors) {
  const registered = new Set(descriptors.map(({ type }) => type));
  const missing = types.filter((type) => !registered.has(type));
  const extra = [...registered].filter((type) => !types.includes(type));
  const duplicateCount = descriptors.length - registered.size + types.length - new Set(types).size;
  if (missing.length > 0 || extra.length > 0 || duplicateCount > 0) {
    throw new Error(
      `IPC ${label} descriptor mismatch: missing=[${missing.join(', ')}], ` +
      `extra=[${extra.join(', ')}], duplicates=${duplicateCount}`
    );
  }
}
assertDescriptorCoverage('command', commandTypes, ALL_IPC_COMMANDS);
assertDescriptorCoverage('host message', hostMessageTypes, HOST_MESSAGES);
const workflowSnapshotDecl = SNAPSHOT_DECLARATIONS.find((decl) => decl.name === 'WorkflowSnapshot');
if (!workflowSnapshotDecl) {
  throw new Error('scripts/contracts/snapshot-descriptors.mjs: missing WorkflowSnapshot descriptor');
}
const workflowSnapshotFields = Object.entries(workflowSnapshotDecl.schema.fields).map(([name, field]) => {
  const baseType = emitTypeExpr(field.schema, { mode: 'host', indent: '' }).replace(/\s+/g, ' ').trim();
  const fullType = field.nullable ? `${baseType} | null` : baseType;
  return { name, optional: Boolean(field.optional), type: fullType };
});
const auditEventTypes = audit.stringArray('ALL_AUDIT_EVENT_TYPES');
const queueStatuses = queueSnapshot.stringArray('QUEUE_STATUS');
const featureRequestStatuses = featureRequestTypes.stringUnion('FeatureRequestStatus');
const workflowRunStatuses = state.stringUnion('WorkflowRunStatus');
const manualPauseCauses = state.stringUnion('ManualPauseCause');
const delayedRetryCauses = state.stringUnion('DelayedRetryCause');
const attemptOutcomeStatuses = decisionResults.stringArray('ATTEMPT_OUTCOME_STATUSES');
const attemptOutcomeReasons = decisionResults.stringArray('ATTEMPT_OUTCOME_REASONS');
const attemptOutcomeRecoveries = decisionResults.stringArray('ATTEMPT_OUTCOME_RECOVERIES');
const workflowControlKinds = workflowControls.stringArray('WORKFLOW_CONTROL_KINDS');
const candidateAvailabilityPolicies = workflowControls.stringArray('CANDIDATE_AVAILABILITY_POLICIES');
const candidateBudgetModes = workflowControls.stringArray('CANDIDATE_BUDGET_MODES');
const repeatOnExhaustedPolicies = workflowControls.stringArray('REPEAT_ON_EXHAUSTED_POLICIES');
const forEachOnItemErrorPolicies = workflowControls.stringArray('FOR_EACH_ON_ITEM_ERROR_POLICIES');
const recoveryWorkspaceCoverages = recoveryEnvelope.stringArray('RECOVERY_WORKSPACE_COVERAGE_VALUES');
const recoveryWorkspaceAttributions = recoveryEnvelope.stringArray('RECOVERY_WORKSPACE_ATTRIBUTION_VALUES');
const recoveryEffectCertainties = recoveryEnvelope.stringArray('RECOVERY_EFFECT_CERTAINTY_VALUES');
const quotaIdentityKinds = backendAvailability.stringArray('QUOTA_IDENTITY_KINDS');
const quotaStatusCheckSupports = backendAvailability.stringArray('QUOTA_STATUS_CHECK_SUPPORTS');
const quotaObservationStatuses = backendAvailability.stringArray('QUOTA_OBSERVATION_STATUSES');
const quotaObservationSources = backendAvailability.stringArray('QUOTA_OBSERVATION_SOURCES');

const schemas = {
  'src/contracts/generated/schemas/sidebar-ipc.schema.json': buildSidebarIpcJsonSchema({
    generatedSchemaVersion: GENERATED_SCHEMA_VERSION,
    ipcSchemaVersion: sidebarIpcSchemaVersion,
    snapshotSchemaVersion: SNAPSHOT_SCHEMA_VERSION,
    commandTypes,
    hostMessageTypes,
    workflowSnapshotFields,
    commands: ALL_IPC_COMMANDS,
    hostMessages: HOST_MESSAGES,
    sharedDefs: { ...SHARED_IPC_DEFS, ...SHARED_SNAPSHOT_DEFS },
    snapshotDeclarations: SNAPSHOT_DECLARATIONS,
    sourceFiles: [
      'src/contracts/sidebar-ipc.ts',
      'scripts/contracts/ipc-descriptors/index.mjs',
      'scripts/contracts/snapshot-descriptors.mjs'
    ]
  }),
  'src/contracts/generated/schemas/audit-events.schema.json': makeSchema(
    'audit-events',
    'Schegent Audit Event Contract',
    ['src/contracts/audit-events.ts'],
    {
      auditSchemaVersion: { type: 'integer', const: audit.numberConst('AUDIT_SCHEMA_VERSION') },
      auditEventTypes: enumProperty(auditEventTypes),
      unknownAuditEventPolicy: {
        type: 'string',
        const: 'warn-and-preserve'
      }
    }
  ),
  'src/contracts/generated/schemas/settings.schema.json': makeSchema(
    'settings',
    'Schegent Settings Contract',
    ['package.json', 'src/config/settings-schema.ts'],
    {
      settings: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['key', 'type', 'default', 'scope', 'enum', 'minimum', 'maximum', 'pattern', 'itemType', 'itemPattern', 'itemEnum'],
          properties: {
            key: { type: 'string' },
            type: { type: 'string' },
            default: {},
            scope: { type: 'string' },
            enum: { anyOf: [{ type: 'array', items: { type: 'string' } }, { type: 'null' }] },
            minimum: { anyOf: [{ type: 'number' }, { type: 'null' }] },
            maximum: { anyOf: [{ type: 'number' }, { type: 'null' }] },
            pattern: { anyOf: [{ type: 'string' }, { type: 'null' }] },
            itemType: { anyOf: [{ type: 'string' }, { type: 'null' }] },
            itemPattern: { anyOf: [{ type: 'string' }, { type: 'null' }] },
            itemEnum: { anyOf: [{ type: 'array', items: { type: 'string' } }, { type: 'null' }] }
          }
        },
        default: settings
      }
    }
  ),
  'src/contracts/generated/schemas/queue.schema.json': makeSchema(
    'queue',
    'Schegent Queue Contract',
    ['src/contracts/queue-snapshot.ts', 'src/queue/feature-request.ts'],
    {
      queueStatuses: enumProperty(queueStatuses),
      featureRequestStatuses: enumProperty(featureRequestStatuses),
      featureRequestFields: interfaceProperty(featureRequest.interfaceProperties('FeatureRequest')),
      queueStateFields: interfaceProperty(featureRequest.interfaceProperties('QueueState'))
    }
  ),
  'src/contracts/generated/schemas/state.schema.json': makeSchema(
    'state',
    'Schegent Workflow State Contract',
    ['src/contracts/state-schema.ts', 'src/state/workflow-run.ts', 'src/contracts/decision-results.ts', 'src/contracts/workflow-controls.ts', 'src/contracts/recovery-envelope.ts'],
    {
      stateSchemaVersion: { type: 'integer', const: stateSchema.numberConst('STATE_SCHEMA_VERSION') },
      workflowRunStatuses: enumProperty(workflowRunStatuses),
      manualPauseCauses: enumProperty(manualPauseCauses),
      delayedRetryCauses: enumProperty(delayedRetryCauses),
      workflowRunFields: interfaceProperty(state.interfaceProperties('WorkflowRun')),
      attemptOutcomeStatuses: enumProperty(attemptOutcomeStatuses),
      attemptOutcomeReasons: enumProperty(attemptOutcomeReasons),
      attemptOutcomeRecoveries: enumProperty(attemptOutcomeRecoveries),
      workflowControlKinds: enumProperty(workflowControlKinds),
      candidateAvailabilityPolicies: enumProperty(candidateAvailabilityPolicies),
      candidateBudgetModes: enumProperty(candidateBudgetModes),
      repeatOnExhaustedPolicies: enumProperty(repeatOnExhaustedPolicies),
      forEachOnItemErrorPolicies: enumProperty(forEachOnItemErrorPolicies),
      recoveryWorkspaceCoverages: enumProperty(recoveryWorkspaceCoverages),
      recoveryWorkspaceAttributions: enumProperty(recoveryWorkspaceAttributions),
      recoveryEffectCertainties: enumProperty(recoveryEffectCertainties)
    }
  ),
  'src/contracts/generated/schemas/backend-runner.schema.json': makeSchema(
    'backend-runner',
    'Schegent Backend Runner Contract',
    ['src/contracts/backend-kinds.ts', 'src/contracts/backend-descriptors.ts', 'src/contracts/backend-runner.ts', 'src/runner/invocation-result.ts', 'src/contracts/backend-availability.ts'],
    {
      supportedBackends: enumProperty(backendDescriptorData.supportedBackends),
      invocationRequestFields: interfaceProperty(runner.interfaceProperties('InvocationRequest')),
      rawInvocationOutputFields: interfaceProperty(runner.interfaceProperties('RawInvocationOutput')),
      quotaIdentityKinds: enumProperty(quotaIdentityKinds),
      quotaStatusCheckSupports: enumProperty(quotaStatusCheckSupports),
      quotaObservationStatuses: enumProperty(quotaObservationStatuses),
      quotaObservationSources: enumProperty(quotaObservationSources)
    }
  )
};

const contractFamilies = [
  {
    family: 'sidebar-ipc',
    status: 'generated',
    description: 'Webview commands, acknowledgements, host push message literals, and snapshot field names.',
    sourceFiles: ['src/contracts/sidebar-ipc.ts', 'src/ui/sidebar/snapshot.ts'],
    schemaFiles: ['src/contracts/generated/schemas/sidebar-ipc.schema.json'],
    typescriptBinding: 'src/contracts/generated/boundary-contracts.ts',
    reviewPolicy: 'Regenerate and review literal diffs with every IPC contract change.'
  },
  {
    family: 'settings',
    status: 'generated',
    description: 'Schegent configuration keys and contribution constraints.',
    sourceFiles: ['package.json', 'src/config/settings-schema.ts'],
    schemaFiles: ['src/contracts/generated/schemas/settings.schema.json'],
    typescriptBinding: 'src/contracts/generated/boundary-contracts.ts',
    reviewPolicy: 'Regenerate after adding or changing any schegent.* setting.'
  },
  {
    family: 'queue',
    status: 'generated',
    description: 'Queue snapshot and persisted feature request status literals.',
    sourceFiles: ['src/contracts/queue-snapshot.ts', 'src/queue/feature-request.ts'],
    schemaFiles: ['src/contracts/generated/schemas/queue.schema.json'],
    typescriptBinding: 'src/contracts/generated/boundary-contracts.ts',
    reviewPolicy: 'Regenerate when queue status or feature request fields change.'
  },
  {
    family: 'workflow-state',
    status: 'generated',
    description: 'Workflow run status, pause causes, retry causes, and state schema version.',
    sourceFiles: ['src/contracts/state-schema.ts', 'src/state/workflow-run.ts', 'src/contracts/decision-results.ts', 'src/contracts/workflow-controls.ts', 'src/contracts/recovery-envelope.ts'],
    schemaFiles: ['src/contracts/generated/schemas/state.schema.json'],
    typescriptBinding: 'src/contracts/generated/boundary-contracts.ts',
    reviewPolicy: 'Regenerate with every persisted workflow state shape change.'
  },
  {
    family: 'audit-events',
    status: 'generated',
    description: 'Structured audit event literals and audit schema version.',
    sourceFiles: ['src/contracts/audit-events.ts'],
    schemaFiles: ['src/contracts/generated/schemas/audit-events.schema.json'],
    typescriptBinding: 'src/contracts/generated/boundary-contracts.ts',
    reviewPolicy: 'Regenerate with every audit taxonomy change; unknown events must remain warn-and-preserve.'
  },
  {
    family: 'backend-runner',
    status: 'generated',
    description: 'Backend runner request and raw invocation result field names.',
    sourceFiles: ['src/contracts/backend-runner.ts', 'src/runner/invocation-result.ts', 'src/contracts/backend-availability.ts'],
    schemaFiles: ['src/contracts/generated/schemas/backend-runner.schema.json'],
    typescriptBinding: 'src/contracts/generated/boundary-contracts.ts',
    reviewPolicy: 'Regenerate with every runner request/result boundary change.'
  },
  {
    family: 'raw-transcript-bytes',
    status: 'typescript-only',
    description: 'Unredacted raw transcript sink bytes under .schegent/sessions/raw-<runId>.log.',
    sourceFiles: ['src/audit/raw-transcript-writer.ts'],
    schemaFiles: [],
    typescriptBinding: null,
    reviewPolicy: 'Do not generate UI-facing schemas for raw transcript bytes.',
    exclusionReason: 'Sink-only unredacted bytes are intentionally never surfaced to UI or generated cross-release schemas.'
  }
];

const tsBinding = `// AUTO-GENERATED by scripts/generate-contract-schemas.mjs. Do not edit by hand.\n`
  + `// Run npm run contracts:generate from repo/ to refresh.\n\n`
  + `export const GENERATED_CONTRACT_SCHEMA_VERSION = ${GENERATED_SCHEMA_VERSION} as const;\n\n`
  + `export const SIDEBAR_COMMAND_TYPES = ${tsLiteral(commandTypes)} as const;\n\n`
  + `export const HOST_MESSAGE_TYPES = ${tsLiteral(hostMessageTypes)} as const;\n\n`
  + `export const AUDIT_EVENT_TYPES = ${tsLiteral(auditEventTypes)} as const;\n\n`
  + `export const SETTINGS_KEYS = ${tsLiteral(settings.map((entry) => entry.key))} as const;\n\n`
  + `export const QUEUE_STATUSES = ${tsLiteral(queueStatuses)} as const;\n\n`
  + `export const FEATURE_REQUEST_STATUSES = ${tsLiteral(featureRequestStatuses)} as const;\n\n`
  + `export const WORKFLOW_RUN_STATUSES = ${tsLiteral(workflowRunStatuses)} as const;\n\n`
  + `export const CONTRACT_FAMILIES = ${tsLiteral(contractFamilies)} as const;\n`;

const generated = new Map([
  ['src/contracts/generated/boundary-contracts.ts', tsBinding],
  [
    'src/contracts/generated/schemas/contract-families.json',
    assertSubstantive(
      'src/contracts/generated/schemas/contract-families.json',
      json({
        generatedBy: 'scripts/generate-contract-schemas.mjs',
        generatedSchemaVersion: GENERATED_SCHEMA_VERSION,
        families: contractFamilies
      }),
      ['families']
    )
  ],
  ...Object.entries(schemas).map(([relativePath, schema]) => [
    relativePath,
    assertSubstantive(
      relativePath,
      json(assertLocalSchemaReferences(relativePath, schema)),
      relativePath === sidebarIpcSchemaPath ? ['properties', 'required', '$defs'] : ['properties', 'required']
    )
  ]),
  [
    'webview-ui/src/lib/retry-condition.ts',
    assertParses(
      'webview-ui/src/lib/retry-condition.ts',
      mirrorWholeFile('src/lib/retry-condition.ts')
    )
  ],
  [
    'webview-ui/src/lib/fatal-signature-registry.ts',
    assertParses(
      'webview-ui/src/lib/fatal-signature-registry.ts',
      projectFatalSignatures('src/lib/fatal-signature-registry.ts')
    )
  ],
  [
    // Feature 193 (T038, FR-001/FR-009) — the canonical `ActionKey` tuple.
    // Same relationship as `retry-condition.ts` above: a genuine full-file
    // mirror, since the source has no imports of its own to drag in.
    'webview-ui/src/lib/generated/action-keys.ts',
    assertParses(
      'webview-ui/src/lib/generated/action-keys.ts',
      mirrorWholeFile('src/contracts/action-keys.ts')
    )
  ],
  [
    // Feature 195 (T006, FR-001) — the queue failure-policy vocabulary. Same
    // relationship as `action-keys.ts` above: a genuine full-file mirror,
    // since the source is deliberately import-free (see that file's header).
    'webview-ui/src/lib/generated/queue-failure-policy.ts',
    assertParses(
      'webview-ui/src/lib/generated/queue-failure-policy.ts',
      mirrorWholeFile('src/contracts/queue-failure-policy.ts')
    )
  ],
  [
    'src/contracts/generated/sidebar-ipc-types.ts',
    assertParses(
      'src/contracts/generated/sidebar-ipc-types.ts',
      emitHostIpcTypes({
        schemaVersion: sidebarIpcSchemaVersion,
        commands: ALL_IPC_COMMANDS,
        hostMessages: HOST_MESSAGES,
        hostMessageDefinitions: HOST_MESSAGE_DEFINITIONS,
        sourcePath: 'scripts/contracts/ipc-descriptors/index.mjs'
      })
    )
  ],
  ...IPC_COMMAND_FAMILIES.map((family) => [
    family.outputPath,
    assertParses(
      family.outputPath,
      emitFamilyValidatorModule({
        family: family.family,
        sourcePath: family.sourcePath,
        headerNotes: family.headerNotes,
        commands: family.commands
      })
    )
  ]),
  [
    'src/contracts/generated/snapshot-types.ts',
    assertParses(
      'src/contracts/generated/snapshot-types.ts',
      emitHostSnapshotTypes({
        snapshotSchemaVersion: SNAPSHOT_SCHEMA_VERSION,
        hostImports: HOST_SNAPSHOT_IMPORTS,
        declarations: SNAPSHOT_DECLARATIONS,
        sourcePath: 'scripts/contracts/snapshot-descriptors.mjs'
      })
    )
  ],
  [
    'webview-ui/src/lib/generated/snapshot-mirror.ts',
    assertParses(
      'webview-ui/src/lib/generated/snapshot-mirror.ts',
      emitWebviewSnapshotMirror({
        snapshotSchemaVersion: SNAPSHOT_SCHEMA_VERSION,
        webviewLocalImports: WEBVIEW_LOCAL_IMPORTS,
        webviewLeafAliases: WEBVIEW_LEAF_ALIASES,
        declarations: SNAPSHOT_DECLARATIONS,
        sourcePath: 'scripts/contracts/snapshot-descriptors.mjs'
      })
    )
  ],
  [
    'webview-ui/src/lib/generated/backend-kinds.ts',
    assertParses(
      'webview-ui/src/lib/generated/backend-kinds.ts',
      emitWebviewBackendKinds(backendDescriptorData)
    )
  ],
  [
    'webview-ui/src/lib/generated/backend-descriptors.ts',
    assertParses(
      'webview-ui/src/lib/generated/backend-descriptors.ts',
      emitWebviewBackendDescriptors(backendDescriptorData)
    )
  ]
]);

const artifactSources = new Map([
  ['src/contracts/generated/sidebar-ipc-types.ts', ipcDescriptorSources.join(', ')],
  ['src/contracts/generated/snapshot-types.ts', 'scripts/contracts/snapshot-descriptors.mjs'],
  ['webview-ui/src/lib/generated/snapshot-mirror.ts', 'scripts/contracts/snapshot-descriptors.mjs'],
  [
    'webview-ui/src/lib/generated/backend-kinds.ts',
    'src/contracts/backend-kinds.ts, src/contracts/backend-descriptors.ts'
  ],
  [
    'webview-ui/src/lib/generated/backend-descriptors.ts',
    'src/contracts/backend-kinds.ts, src/contracts/backend-descriptors.ts'
  ],
  [
    sidebarIpcSchemaPath,
    [...ipcDescriptorSources, 'scripts/contracts/snapshot-descriptors.mjs'].join(', ')
  ],
  ...IPC_COMMAND_FAMILIES.map((family) => [family.outputPath, family.sourcePath])
]);

const failures = [];
for (const [relativePath, content] of generated) {
  failures.push(...writeOrCheck(relativePath, content, artifactSources.get(relativePath)));
}

if (failures.length > 0) {
  console.error('Generated contract artifacts are stale.');
  for (const failure of failures) {
    console.error(`- ${failure}`);
  }
  console.error('Run: npm run contracts:generate');
  process.exit(1);
}

if (!CHECK_ONLY) {
  console.log(`Generated ${generated.size} contract artifact(s).`);
}
