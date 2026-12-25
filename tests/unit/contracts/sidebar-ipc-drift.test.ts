import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import * as Authoritative from '../../../src/contracts/sidebar-ipc';
import { validateInboundMessage } from '../../../src/contracts/runtime-validators';
import * as HostShim from '../../../src/ui/sidebar/messages';
import { minimalValidCommand } from '../../fixtures/contracts/minimal-valid-commands';

// Drift guard for FR-024 / US4.
//
// The host shim is statically imported above so module identity can be
// asserted via `===`. The webview shim lives in a package configured with
// `"type": "module"` + bundler resolution, which cannot be statically
// imported from the host's Node16/CJS TS context (TS1479). Module identity
// for the webview shim is guaranteed at the source-text level: it is a
// single `export *` re-export of the authoritative module. We assert that
// invariant by reading the shim's source. If a future contributor adds a
// local declaration, fork in a divergent type, or repoints the path, this
// test fails.

const REPO_ROOT = path.resolve(__dirname, '../../..');

describe('sidebar-ipc drift guard (FR-024)', () => {
  it('host shim re-exports CMD_CANCEL identical to authoritative module', () => {
    expect(HostShim.CMD_CANCEL).toBe(Authoritative.CMD_CANCEL);
    expect(HostShim.CMD_CANCEL).toBe('CMD_CANCEL');
  });

  it('host shim shares SIDEBAR_IPC_SCHEMA_VERSION with authoritative module', () => {
    // FR-R3-110 (FR-103) — renamed from `SCHEMA_VERSION`, which collided with
    // `src/ui/sidebar/snapshot.ts`'s constant of the same name and a different value (3 vs 4) on
    // the same host -> webview path. The value did not change.
    expect(HostShim.SIDEBAR_IPC_SCHEMA_VERSION).toBe(Authoritative.SIDEBAR_IPC_SCHEMA_VERSION);
  });

  it('host shim exports the same COMMAND_TYPES list as authoritative module', () => {
    expect(HostShim.COMMAND_TYPES).toBe(Authoritative.COMMAND_TYPES);
  });

  it('discriminated union is exhaustive — validateInboundMessage accepts a minimal command of every COMMAND_TYPES literal and rejects foreign literals', () => {
    for (const literal of Authoritative.COMMAND_TYPES) {
      const minimal = minimalValidCommand(literal, 'c-test');
      const result = validateInboundMessage(minimal);
      expect(result.ok, `validateInboundMessage must accept minimal ${literal}: ${JSON.stringify(result)}`).toBe(true);
    }
    expect(validateInboundMessage({ type: 'NEVER_VALID_LITERAL', correlationId: 'c-test' }).ok).toBe(false);
  });

  it('rejects null, undefined, primitives, and objects without a type discriminator', () => {
    expect(validateInboundMessage(null).ok).toBe(false);
    expect(validateInboundMessage(undefined).ok).toBe(false);
    expect(validateInboundMessage('string').ok).toBe(false);
    expect(validateInboundMessage(42).ok).toBe(false);
    expect(validateInboundMessage({}).ok).toBe(false);
    expect(validateInboundMessage({ type: undefined }).ok).toBe(false);
    expect(validateInboundMessage({ type: undefined, correlationId: 'c-test' }).ok).toBe(false);
  });

  // Feature 085 (T068, research R8) — the export request is a discriminated union,
  // and the preflight request carries an empty object. Both are pinned through the
  // single ingress validator (`validateInboundMessage`).
  describe('process-yaml request shapes (FR-012, FR-020a, FR-055a)', () => {
    const exportCmd = (payload: unknown): unknown => ({
      type: Authoritative.CMD_EXPORT_PROCESS_YAML,
      correlationId: 'c-test',
      payload
    });

    it('accepts all three arms of the export union', () => {
      expect(
        validateInboundMessage(
          exportCmd({ resourceKind: 'phase', resourceId: 'specify' })
        ).ok
      ).toBe(true);
      expect(
        validateInboundMessage(
          exportCmd({ resourceKind: 'modelCatalog' })
        ).ok
      ).toBe(true);
      for (const inclusion of [
        'references-only',
        'include-closure'
      ] as const) {
        expect(
          validateInboundMessage(
            exportCmd({ resourceKind: 'workflow', resourceId: 'ship-it', inclusion })
          ).ok,
          `workflow export with inclusion '${inclusion}' must be accepted`
        ).toBe(true);
      }
    });

    it('rejects retired Pipeline export requests and retired inclusion modes', () => {
      expect(
        validateInboundMessage(
          exportCmd({
            resourceKind: 'pipeline',
            resourceId: 'default',
            inclusion: 'references-only'
          })
        ).ok,
        'Pipeline export is retired'
      ).toBe(false);
      expect(
        validateInboundMessage(
          exportCmd({
            resourceKind: 'workflow',
            resourceId: 'ship-it',
            inclusion: 'include-pipelines'
          })
        ).ok,
        '`include-pipelines` is retired'
      ).toBe(false);
      expect(
        validateInboundMessage(
          exportCmd({
            resourceKind: 'workflow',
            resourceId: 'ship-it',
            inclusion: 'include-referenced'
          })
        ).ok
      ).toBe(false);
    });

    it('rejects a Workflow export with a missing inclusion', () => {
      expect(
        validateInboundMessage(
          exportCmd({ resourceKind: 'workflow', resourceId: 'ship-it' })
        ).ok,
        'inclusion is required for a Workflow — it is the operator’s disclosure choice'
      ).toBe(false);
    });

    it('rejects a Phase export carrying an inclusion choice a Phase cannot have', () => {
      expect(
        validateInboundMessage(
          exportCmd({
            resourceKind: 'phase',
            resourceId: 'specify',
            inclusion: 'references-only'
          })
        ).ok
      ).toBe(false);
    });

    it('rejects an export naming a kind this format does not admit', () => {
      expect(
        validateInboundMessage(
          exportCmd({ resourceKind: 'queue', resourceId: 'default' })
        ).ok
      ).toBe(false);
      expect(
        validateInboundMessage(exportCmd({ resourceId: 'specify' })).ok
      ).toBe(false);
    });

    it('accepts an empty preflight payload and rejects every field, including 084’s kind', () => {
      const preflight = (payload: unknown): unknown => ({
        type: Authoritative.CMD_PREFLIGHT_PROCESS_YAML,
        correlationId: 'c-test',
        payload
      });
      expect(validateInboundMessage(preflight({})).ok).toBe(true);
      expect(
        validateInboundMessage(preflight({ resourceKind: 'phase' })).ok
      ).toBe(false);
      expect(
        validateInboundMessage(preflight({ path: '/tmp/x.pipeline.yaml' })).ok
      ).toBe(false);
      expect(validateInboundMessage(preflight(undefined)).ok).toBe(false);
    });
  });

  // Feature 082 (US1, T019) — the catalog write commands are one contract shape.
  // The original drift this guard caught was a save forgetting its revision or its
  // mutation, which would have left the Builder and the Phase editor disagreeing
  // about what a revisioned complete-layer save is.
  //
  // Feature 099 (T496f, FR-042/FR-043) — `scope` left the envelope with the layer
  // tier: there is one catalog, so a save has nowhere to aim.
  //
  // Feature 100 (T514, FR-051) — and the layer save itself is gone. What replaces
  // it is six commands whose payload IS the lifecycle-service request, so the
  // property to guard inverted: a payload must **not** re-declare its own fields.
  // A second declaration of the same five fields would be a second place for the
  // wire and the service to drift silently, both sides being structural. `scope`
  // and `mutation` are checked as retired fields rather than required ones.
  it('every lifecycle command payload is the service request, re-declared nowhere', () => {
    // Declared in the generated IPC contract module from declarative descriptors;
    // `sidebar-ipc/catalog-lifecycle.ts` and the barrel re-export them so all
    // public import sites stay stable without hand-written copies.
    const barrel = fs.readFileSync(path.join(REPO_ROOT, 'src/contracts/sidebar-ipc.ts'), 'utf8');
    const lifecycleModule = fs.readFileSync(
      path.join(REPO_ROOT, 'src/contracts/sidebar-ipc/catalog-lifecycle.ts'),
      'utf8'
    );
    const generatedSource = fs.readFileSync(
      path.join(REPO_ROOT, 'src/contracts/generated/sidebar-ipc-types.ts'),
      'utf8'
    );
    const REQUESTS: Readonly<Record<string, string>> = {
      SaveDefinitionDraftCommand: 'SaveDraftRequest',
      PublishDefinitionCommand: 'PublishRequest',
      DeactivateDefinitionCommand: 'DeactivateRequest',
      RestoreDefinitionVersionCommand: 'RestoreRequest',
      DiscardDefinitionDraftCommand: 'DiscardDraftRequest',
      PublishPackageCommand: 'PackagePublishRequest'
    };

    for (const [command, request] of Object.entries(REQUESTS)) {
      expect(barrel, `sidebar-ipc.ts must re-export ${command}`).toMatch(
        new RegExp(`export type \\{[^}]*${command}[^}]*\\} from '\\./sidebar-ipc/catalog-lifecycle'`)
      );
      expect(lifecycleModule, `catalog-lifecycle.ts must re-export ${command} from generated`).toMatch(
        new RegExp(`export type \\{[^}]*${command}[^}]*\\} from '\\.\\./generated/sidebar-ipc-types'`)
      );
      expect(lifecycleModule, `catalog-lifecycle.ts must not hand-declare ${command}`).not.toMatch(
        new RegExp(`export interface ${command}\\b`)
      );
      const declaration = generatedSource.match(
        new RegExp(`export interface ${command}[\\s\\S]*?\\n\\}`)
      )?.[0];
      expect(declaration, `${command} must declare a payload in generated/sidebar-ipc-types.ts`).toBeDefined();
      // One line, naming the request. Anything else is a re-declaration.
      expect(declaration, `${command} payload must be ${request} itself`).toMatch(
        new RegExp(`readonly payload:\\s*${request};`)
      );
      for (const retired of ['scope', 'mutation', 'expectedRevision']) {
        expect(declaration, `${command} must not carry '${retired}'`).not.toMatch(
          new RegExp(`^\\s*(readonly\\s+)?${retired}\\s*[?:]`, 'm')
        );
      }
    }
  });

  it('host shim re-exports the identical lifecycle command literals validated by validateInboundMessage', () => {
    const COMMANDS = [
      'CMD_SAVE_DEFINITION_DRAFT',
      'CMD_PUBLISH_DEFINITION',
      'CMD_DEACTIVATE_DEFINITION',
      'CMD_RESTORE_DEFINITION_VERSION',
      'CMD_DISCARD_DEFINITION_DRAFT',
      'CMD_PUBLISH_PACKAGE'
    ] as const;

    for (const command of COMMANDS) {
      const type = (Authoritative as unknown as Record<string, Authoritative.CommandType | undefined>)[command];
      expect(type, `sidebar-ipc must export ${command}`).toBeTypeOf('string');
      expect((HostShim as unknown as Record<string, unknown>)[command]).toBe(type);
      expect(validateInboundMessage(minimalValidCommand(type!, 'c-lifecycle')).ok).toBe(true);
    }
  });

  it('SIDEBAR_IPC_SCHEMA_VERSION is a numeric integer constant', () => {
    expect(typeof Authoritative.SIDEBAR_IPC_SCHEMA_VERSION).toBe('number');
    expect(Number.isInteger(Authoritative.SIDEBAR_IPC_SCHEMA_VERSION)).toBe(true);
  });

  it('webview shim source re-exports the authoritative IPC module via a single export-* statement', () => {
    const shimPath = path.join(REPO_ROOT, 'webview-ui/src/lib/messages.ts');
    const text = fs.readFileSync(shimPath, 'utf8');

    // Strip line and block comments before matching.
    const codeOnly = text
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');

    // Must contain exactly one export-* targeting the authoritative module.
    // The `.js` extension is required by the webview's "type": "module"
    // declaration; bundler resolution maps it to the .ts source.
    const exportStarMatches = codeOnly.match(
      /export\s+\*\s+from\s+['"][^'"]*src\/contracts\/sidebar-ipc(?:\.js)?['"]/g
    ) ?? [];
    expect(
      exportStarMatches,
      'webview shim must contain exactly one export-* re-export of src/contracts/sidebar-ipc'
    ).toHaveLength(1);

    // No other top-level `export ...` statements that could shadow or
    // diverge from the canonical surface.
    const otherExports = codeOnly.match(/^\s*export\s+(?!\*\s+from\s)\S/gm) ?? [];
    expect(
      otherExports,
      'webview shim must not declare any local exports beyond the export-*'
    ).toEqual([]);
  });

  it('host shim source re-exports the authoritative IPC module via a single export-* statement', () => {
    const shimPath = path.join(REPO_ROOT, 'src/ui/sidebar/messages.ts');
    const text = fs.readFileSync(shimPath, 'utf8');
    const codeOnly = text
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');
    const exportStarMatches = codeOnly.match(
      /export\s+\*\s+from\s+['"][^'"]*contracts\/sidebar-ipc(?:\.js)?['"]/g
    ) ?? [];
    expect(exportStarMatches).toHaveLength(1);
    const otherExports = codeOnly.match(/^\s*export\s+(?!\*\s+from\s)\S/gm) ?? [];
    expect(otherExports).toEqual([]);
  });
});
