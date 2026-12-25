import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import * as AuthoritativeAudit from '../../../src/contracts/audit-events';
import * as AuthoritativeSidebar from '../../../src/contracts/sidebar-ipc';
import * as Generated from '../../../src/contracts/generated/boundary-contracts';

const REPO_ROOT = resolve(__dirname, '../../..');

describe('generated shared contract artifacts', () => {
  it('are fresh relative to the source contract files', () => {
    expect(() =>
      execFileSync(
        process.execPath,
        ['scripts/generate-contract-schemas.mjs', '--check'],
        { cwd: REPO_ROOT, encoding: 'utf8' }
      )
    ).not.toThrow();
  });

  it('mirror authoritative sidebar command and host message literals', () => {
    expect(Generated.SIDEBAR_COMMAND_TYPES).toEqual(AuthoritativeSidebar.COMMAND_TYPES);
    expect(Generated.HOST_MESSAGE_TYPES).toEqual(AuthoritativeSidebar.HOST_MESSAGE_TYPES);
  });

  it('mirror authoritative audit event literals and preserve unknown-event policy metadata', () => {
    expect(Generated.AUDIT_EVENT_TYPES).toEqual(AuthoritativeAudit.ALL_AUDIT_EVENT_TYPES);

    const schema = JSON.parse(
      readFileSync(
        resolve(REPO_ROOT, 'src/contracts/generated/schemas/audit-events.schema.json'),
        'utf8'
      )
    ) as { properties: { unknownAuditEventPolicy: { const: string } } };
    expect(schema.properties.unknownAuditEventPolicy.const).toBe('warn-and-preserve');
  });

  it('classifies every PRD release-boundary family', () => {
    const families = new Set(Generated.CONTRACT_FAMILIES.map((family) => family.family));
    expect(families).toEqual(
      new Set([
        'sidebar-ipc',
        'settings',
        'queue',
        'workflow-state',
        'audit-events',
        'backend-runner',
        'raw-transcript-bytes'
      ])
    );
  });

  it('does not generate raw transcript bytes into UI-facing schemas', () => {
    const manifest = JSON.parse(
      readFileSync(
        resolve(REPO_ROOT, 'src/contracts/generated/schemas/contract-families.json'),
        'utf8'
      )
    ) as { families: readonly { family: string; status: string; schemaFiles: readonly string[] }[] };
    const rawTranscript = manifest.families.find(
      (family) => family.family === 'raw-transcript-bytes'
    );
    expect(rawTranscript).toMatchObject({
      status: 'typescript-only',
      schemaFiles: []
    });
  });

  it('L148 — collectStringUnion fails closed when a union contains an unsupported non-literal member', async () => {
    const ts = await import('typescript');
    const helpers = (await import('../../../scripts/contracts/ast-helpers.mjs' as string)) as {
      collectStringUnion: (node: import('typescript').TypeNode, ctx?: string, sf?: import('typescript').SourceFile) => string[];
    };
    const parseType = (code: string) => {
      const sf = ts.createSourceFile('probe.ts', code, ts.ScriptTarget.Latest, true);
      const decl = sf.statements.find(ts.isTypeAliasDeclaration)!;
      return { sf, type: decl.type };
    };

    const valid = parseType("type Status = 'a' | 'b';");
    expect(helpers.collectStringUnion(valid.type, 'probe:Status', valid.sf)).toEqual(['a', 'b']);

    const badRef = parseType("type Status = 'a' | OtherStatus;");
    expect(() => helpers.collectStringUnion(badRef.type, 'probe:Status', badRef.sf)).toThrow(
      /unsupported union member/
    );

    const badNum = parseType("type Status = 'a' | 42;");
    expect(() => helpers.collectStringUnion(badNum.type, 'probe:Status', badNum.sf)).toThrow(
      /unsupported union member/
    );
  });

  it('L147 — emitFamilyValidatorModule supports all object field modifiers inside discUnion arms', async () => {
    const { emitFamilyValidatorModule } = (await import(
      '../../../scripts/contracts/emit-validators.mjs' as string
    )) as {
      emitFamilyValidatorModule: (spec: Record<string, unknown>) => string;
    };
    const { d } = (await import('../../../scripts/contracts/descriptor-dsl.mjs' as string)) as {
      d: Record<string, (...args: unknown[]) => unknown>;
    };

    const code = emitFamilyValidatorModule({
      family: 'probe',
      sourcePath: 'scripts/contracts/ipc-descriptors/probe.mjs',
      commands: [
        d.command({
          type: 'CMD_PROBE',
          interfaceName: 'ProbeCommand',
          validatorName: 'validateProbeCommand',
          payloadMode: 'required',
          payload: d.discUnion('op', {
            run: d.obj({
              op: d.field(d.lit('run')),
              iter: d.field(d.num(), { nullWhenAbsent: true }),
              note: d.field(d.str(), { optional: true, omitIfEmpty: true }),
              force: d.field(d.bool(), { optional: true, omitIfFalse: true }),
              rev: d.field(d.str(), { optional: true, ignoreInvalid: true })
            })
          })
        })
      ]
    });

    expect(code).toContain('arm_iterRaw === null || arm_iterRaw === undefined');
    expect(code).toContain('...(arm_note ? { note: arm_note } : {})');
    expect(code).toContain('...(arm_force === true ? { force: true as const } : {})');
    expect(code).toContain("if (typeof arm_revRaw === 'string')");
  });
});
