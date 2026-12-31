/**
 * FR-R6-F09 (FR-017, F09-AC-08) — ACP callback authority boundary, SQLite provenance receipts,
 * and post-cancellation surviving-helper group verification.
 */
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';

import { qualifyBackend } from '../../../src/services/containment-qualification/qualify';
import {
  AcpAuthorityGate,
  verifyAcpTransportTeardown
} from '../../../src/services/containment-qualification/acp-authority-gate';
import { spawnStdioTransport } from '../../../src/services/acp-runtime/stdio-transport';
import { NodeSqliteConnection, SchemaBootstrapService } from '../../../src/services/sqlite-store';

describe('FR-R6-F09 T017 — ACP authority gate and containment channel (F09-AC-08)', () => {
  it('qualifies ACP channels explicitly and marks unqualified-acp false even on observed tuples', () => {
    const base = {
      kind: 'codex' as const,
      executable: 'resolved' as const,
      versionMinor: '0.163',
      os: 'darwin',
      arch: 'arm64',
      environmentPolicyDigest: 'a'.repeat(64)
    };

    const bridged = qualifyBackend({ ...base, acp: 'bridge-stdio-v1' });
    expect(bridged.key.acp).toBe('bridge-stdio-v1');
    expect(bridged.qualified).toBe(true);

    const unqualifiedAcp = qualifyBackend({ ...base, acp: 'unqualified-acp' });
    expect(unqualifiedAcp.key.acp).toBe('unqualified-acp');
    expect(unqualifiedAcp.qualified).toBe(false);
  });

  it('enforces session binding, primacy changes, protected DB/credential targets, F15 inputs, and duplicate effect refusal', () => {
    const conn = new NodeSqliteConnection({ databasePath: ':memory:' });
    try {
      SchemaBootstrapService.bootstrapAndMigrate(conn, () => 1_700_000_000_000);
      conn.run(
        `INSERT INTO runs (
          run_id, workspace_id, workflow_id, status, revision,
          created_at_ms, updated_at_ms
        ) VALUES ('run-1', 'ws-1', 'wf-1', 'running', 1, 1000, 1000)`
      );
      conn.run(
        `INSERT INTO steps (
          step_id, run_id, step_index, phase_id, status, revision, updated_at_ms
        ) VALUES ('step-1', 'run-1', 0, 'implement', 'running', 1, 1000)`
      );
      conn.run(
        `INSERT INTO attempts (
          attempt_id, run_id, step_id, attempt_number, status, started_at_ms
        ) VALUES ('att-1', 'run-1', 'step-1', 1, 'running', 1000)`
      );

      let trusted = true;
      const holdsPrimacy = true;
      let ownershipGen = 7;
      let cancelling = false;

      const laneRoot = path.join(os.tmpdir(), 'schegent-f09-lane-1');
      const primaryRoot = path.join(os.tmpdir(), 'schegent-f09-primary');
      const dbFile = path.join(primaryRoot, '.schegent', 'state.sqlite3');
      const upstreamArtifact = path.join(primaryRoot, '.schegent', 'artifacts', 'spec-accepted.md');

      const gate = new AcpAuthorityGate(
        {
          isWorkspaceTrusted: () => trusted,
          holdsPrimacy: () => holdsPrimacy,
          currentOwnershipGeneration: () => ownershipGen,
          isTurnCancelling: () => cancelling,
          nowMs: () => 1_700_000_005_000
        },
        conn
      );

      gate.registerScope({
        attemptId: 'att-1',
        acpSessionId: 'sess-valid',
        connectionGeneration: 3,
        ownershipGeneration: 7,
        executionRoot: laneRoot,
        primaryWorkspaceRoot: primaryRoot,
        protectedDatabasePaths: [dbFile],
        authorizedUpstreamInputPaths: [upstreamArtifact]
      });

      // 1. Forged / unknown session refuses
      const forged = gate.authorize({
        requestKind: 'filesystem',
        acpSessionId: 'sess-forged',
        connectionGeneration: 3,
        mutating: false,
        targetPath: path.join(laneRoot, 'src/index.ts')
      });
      expect(forged.allowed).toBe(false);
      expect(forged.reason).toBe('session-attempt-mismatch');

      // 2. Stale connection generation refuses
      const staleGen = gate.authorize({
        requestKind: 'filesystem',
        acpSessionId: 'sess-valid',
        connectionGeneration: 2,
        mutating: false,
        targetPath: path.join(laneRoot, 'src/index.ts')
      });
      expect(staleGen.allowed).toBe(false);
      expect(staleGen.reason).toBe('stale-connection-generation');

      // 3. SQLite database / WAL / credential access refuses
      for (const forbiddenTarget of [
        dbFile,
        `${dbFile}-wal`,
        path.join(laneRoot, '.env.production'),
        path.join(laneRoot, '.schegent', 'audit.ndjson'),
        path.join(primaryRoot, 'outside.txt')
      ]) {
        const res = gate.authorize({
          requestKind: 'filesystem',
          acpSessionId: 'sess-valid',
          connectionGeneration: 3,
          mutating: false,
          targetPath: forbiddenTarget
        });
        expect(res.allowed, forbiddenTarget).toBe(false);
      }

      // 4. Explicit F15 upstream input reference is allowed for read ONLY, refused for write
      const upstreamRead = gate.authorize({
        requestKind: 'filesystem',
        acpSessionId: 'sess-valid',
        connectionGeneration: 3,
        mutating: false,
        targetPath: upstreamArtifact
      });
      expect(upstreamRead.allowed).toBe(true);

      const upstreamWrite = gate.authorize({
        requestKind: 'filesystem',
        acpSessionId: 'sess-valid',
        connectionGeneration: 3,
        mutating: true,
        targetPath: upstreamArtifact
      });
      expect(upstreamWrite.allowed).toBe(false);

      // 5. Effectful request inside executionRoot succeeds once, duplicate replay refuses
      const firstWrite = gate.authorize({
        requestKind: 'filesystem',
        acpSessionId: 'sess-valid',
        connectionGeneration: 3,
        effectRequestKey: 'req-42',
        mutating: true,
        targetPath: path.join(laneRoot, 'src/feature.ts')
      });
      expect(firstWrite.allowed).toBe(true);

      const duplicateWrite = gate.authorize({
        requestKind: 'filesystem',
        acpSessionId: 'sess-valid',
        connectionGeneration: 3,
        effectRequestKey: 'req-42',
        mutating: true,
        targetPath: path.join(laneRoot, 'src/feature.ts')
      });
      expect(duplicateWrite.allowed).toBe(false);
      expect(duplicateWrite.reason).toBe('duplicate-effect-request');

      // 6. Primacy generation change during approval refuses permission callback
      const policy = gate.createPermissionPolicy(3);
      expect(
        policy({
          sessionId: 'sess-valid',
          attemptId: 'att-1',
          toolCallId: 'tc-1',
          toolTitle: 'Write src/a.ts with SECRET_TOKEN=sk-fake',
          options: [
            { optionId: 'opt-allow', kind: 'allow_once' },
            { optionId: 'opt-reject', kind: 'reject_once' }
          ]
        })
      ).toEqual({ optionId: 'opt-allow' });

      ownershipGen = 8;
      expect(
        policy({
          sessionId: 'sess-valid',
          attemptId: 'att-1',
          toolCallId: 'tc-2',
          toolTitle: 'Write src/b.ts',
          options: [
            { optionId: 'opt-allow', kind: 'allow_once' },
            { optionId: 'opt-reject', kind: 'reject_once' }
          ]
        })
      ).toBe('undecided');

      // 7. Verify SQLite provenance rows exist for att-1 and carry ZERO raw paths or secret text
      const rows = conn.all<Record<string, unknown>>(
        `SELECT * FROM acp_authorization_receipts WHERE attempt_id = 'att-1'`
      );
      expect(rows.length).toBeGreaterThanOrEqual(6);
      const serialized = JSON.stringify(rows);
      expect(serialized).not.toContain('sk-fake');
      expect(serialized).not.toContain(laneRoot);
      expect(serialized).not.toContain('.env.production');

      // Ensure cancelling & untrusted states also refuse cleanly
      ownershipGen = 7;
      trusted = false;
      expect(
        gate.authorize({
          requestKind: 'terminal',
          acpSessionId: 'sess-valid',
          connectionGeneration: 3,
          mutating: true
        }).reason
      ).toBe('workspace-untrusted');

      trusted = true;
      cancelling = true;
      expect(
        gate.authorize({
          requestKind: 'terminal',
          acpSessionId: 'sess-valid',
          connectionGeneration: 3,
          mutating: true
        }).decision
      ).toBe('cancelled');
    } finally {
      conn.close();
    }
  });

  it('verifies OS process-group exit on ACP transport teardown and detects surviving helpers', async () => {
    const cleanTransport = spawnStdioTransport({
      command: process.execPath,
      args: ['-e', 'process.stdin.resume();'],
      cwd: os.tmpdir(),
      env: {}
    });
    const verification = await verifyAcpTransportTeardown(cleanTransport, 'darwin');
    expect(verification.outcome).toBe('group-exit-confirmed');

    // Synthetic transport stub simulating a surviving group member after protocol cancel/close
    const survivingStub = {
      pid: 99999,
      write: () => undefined,
      onStdout: () => undefined,
      onStderr: () => undefined,
      onClose: () => undefined,
      close: async () => undefined,
      isProcessTreeGone: () => false
    };
    const survivingResult = await verifyAcpTransportTeardown(survivingStub, 'darwin');
    expect(survivingResult).toEqual({
      outcome: 'residual',
      residuals: ['group-survived']
    });
  });

  it('FR-R7-14 (14-05): isolates overlapping same-backend connections sharing acp-claude-session-1 and preserves sibling grants on connection-scoped revoke', () => {
    const rootA = path.join(os.tmpdir(), 'schegent-1405-lane-a');
    const rootB = path.join(os.tmpdir(), 'schegent-1405-lane-b');
    const gate = new AcpAuthorityGate({
      isWorkspaceTrusted: () => true,
      holdsPrimacy: () => true,
      currentOwnershipGeneration: () => 1
    });

    gate.registerScope({
      attemptId: 'att-conn-1',
      profileId: 'claude-acp-bridge',
      acpSessionId: 'acp-claude-session-1',
      connectionGeneration: 1,
      ownershipGeneration: 1,
      executionRoot: rootA,
      primaryWorkspaceRoot: rootA
    });
    gate.registerScope({
      attemptId: 'att-conn-2',
      profileId: 'claude-acp-bridge',
      acpSessionId: 'acp-claude-session-1',
      connectionGeneration: 2,
      ownershipGeneration: 1,
      executionRoot: rootB,
      primaryWorkspaceRoot: rootB
    });

    // Both connections hold independent grants simultaneously.
    expect(
      gate.authorize({
        requestKind: 'filesystem',
        acpSessionId: 'acp-claude-session-1',
        connectionGeneration: 1,
        attemptId: 'att-conn-1',
        mutating: false,
        targetPath: path.join(rootA, 'a.ts')
      }).allowed
    ).toBe(true);
    expect(
      gate.authorize({
        requestKind: 'filesystem',
        acpSessionId: 'acp-claude-session-1',
        connectionGeneration: 2,
        attemptId: 'att-conn-2',
        mutating: false,
        targetPath: path.join(rootB, 'b.ts')
      }).allowed
    ).toBe(true);

    // Cross-root access stays isolated per connection generation.
    expect(
      gate.authorize({
        requestKind: 'filesystem',
        acpSessionId: 'acp-claude-session-1',
        connectionGeneration: 1,
        attemptId: 'att-conn-1',
        mutating: false,
        targetPath: path.join(rootB, 'b.ts')
      }).reason
    ).toBe('outside-execution-root');

    // Closing connection 1 revokes ONLY generation 1; connection 2 remains authorized.
    gate.revokeSession('acp-claude-session-1', 1);
    expect(
      gate.authorize({
        requestKind: 'filesystem',
        acpSessionId: 'acp-claude-session-1',
        connectionGeneration: 2,
        attemptId: 'att-conn-2',
        mutating: false,
        targetPath: path.join(rootB, 'b.ts')
      }).allowed
    ).toBe(true);

    // Stale callback from closed connection 1 is refused as stale-connection-generation.
    const staleFromConn1 = gate.authorize({
      requestKind: 'filesystem',
      acpSessionId: 'acp-claude-session-1',
      connectionGeneration: 1,
      attemptId: 'att-conn-1',
      mutating: false,
      targetPath: path.join(rootA, 'a.ts')
    });
    expect(staleFromConn1.allowed).toBe(false);
    expect(staleFromConn1.reason).toBe('stale-connection-generation');
    expect(staleFromConn1.receipt.attemptId).toBe('att-conn-2');

    // Single-argument revokeSession keeps backward-compatible full removal.
    gate.revokeSession('acp-claude-session-1');
    expect(
      gate.authorize({
        requestKind: 'filesystem',
        acpSessionId: 'acp-claude-session-1',
        connectionGeneration: 2,
        attemptId: 'att-conn-2',
        mutating: false,
        targetPath: path.join(rootB, 'b.ts')
      }).reason
    ).toBe('session-attempt-mismatch');
  });

  it('FR-R7-14 (14-07): authorizeAsync and createPermissionPolicy await verifyPrimacy and re-validate post-await ownership, errors, and scope revocation', async () => {
    const root = path.join(os.tmpdir(), 'schegent-1407-gate');
    let trusted = true;
    let ownershipGen = 1;
    let resolvePrimacy: ((value: boolean) => void) | null = null;
    let rejectPrimacy: ((err: Error) => void) | null = null;

    const gate = new AcpAuthorityGate({
      isWorkspaceTrusted: () => trusted,
      holdsPrimacy: () => true,
      verifyPrimacy: () =>
        new Promise<boolean>((resolve, reject) => {
          resolvePrimacy = resolve;
          rejectPrimacy = reject;
        }),
      currentOwnershipGeneration: () => ownershipGen
    });

    gate.registerScope({
      attemptId: 'att-async-1',
      profileId: 'claude-acp-bridge',
      acpSessionId: 'sess-async',
      connectionGeneration: 1,
      ownershipGeneration: 1,
      executionRoot: root,
      primaryWorkspaceRoot: root
    });

    const policy = gate.createPermissionPolicy(1);

    // 1. Confirmed current trusted owner -> allows once after verifyPrimacy resolves true.
    const pendingAllow = policy({
      sessionId: 'sess-async',
      attemptId: 'att-async-1',
      toolCallId: 'tc-allow-1',
      toolTitle: 'Edit file',
      options: [
        { optionId: 'opt-allow', kind: 'allow_once' },
        { optionId: 'opt-reject', kind: 'reject_once' }
      ]
    });
    expect(pendingAllow).toBeInstanceOf(Promise);
    resolvePrimacy!(true);
    await expect(pendingAllow).resolves.toEqual({ optionId: 'opt-allow' });

    // 2. Ownership loss during deferred verifyPrimacy -> denies with ownership-lost.
    const pendingLoss = gate.authorizeAsync({
      requestKind: 'filesystem',
      acpSessionId: 'sess-async',
      connectionGeneration: 1,
      attemptId: 'att-async-1',
      mutating: false,
      targetPath: path.join(root, 'a.ts')
    });
    ownershipGen = 2;
    resolvePrimacy!(false);
    const lossDecision = await pendingLoss;
    expect(lossDecision.allowed).toBe(false);
    expect(lossDecision.reason).toBe('ownership-lost');

    // 3. verifyPrimacy rejection/error -> fails closed with ownership-lost.
    ownershipGen = 1;
    const pendingErr = policy({
      sessionId: 'sess-async',
      attemptId: 'att-async-1',
      toolCallId: 'tc-err-1',
      toolTitle: 'Edit file',
      options: [{ optionId: 'opt-allow', kind: 'allow_once' }]
    });
    rejectPrimacy!(new Error('lock unreadable'));
    await expect(pendingErr).resolves.toBe('undecided');
    expect(gate.listReceipts().at(-1)?.reasonCode).toBe('ownership-lost');

    // 4. Scope revoked during deferred verifyPrimacy -> post-await re-validation refuses.
    const pendingRevoked = gate.authorizeAsync({
      requestKind: 'filesystem',
      acpSessionId: 'sess-async',
      connectionGeneration: 1,
      attemptId: 'att-async-1',
      mutating: false,
      targetPath: path.join(root, 'b.ts')
    });
    gate.revokeSession('sess-async', 1);
    resolvePrimacy!(true);
    const revokedDecision = await pendingRevoked;
    expect(revokedDecision.allowed).toBe(false);
    expect(revokedDecision.reason).toBe('session-attempt-mismatch');
    trusted = false;
  });

  it('skips SQLite receipt persistence on early denial paths whenever primacy or trust is absent', async () => {
    const root = path.join(os.tmpdir(), 'schegent-1407-no-sql-write');
    let trusted = true;
    let holds = false;
    let resolvePrimacy: ((value: boolean) => void) | null = null;
    const sqlWrites: unknown[] = [];

    const gate = new AcpAuthorityGate(
      {
        isWorkspaceTrusted: () => trusted,
        holdsPrimacy: () => holds,
        verifyPrimacy: () =>
          new Promise<boolean>((resolve) => {
            resolvePrimacy = resolve;
          }),
        currentOwnershipGeneration: () => 1
      },
      {
        run: (...args: unknown[]) => {
          sqlWrites.push(args);
        }
      }
    );

    // Sync early denial (`missing` -> session-attempt-mismatch) while holdsPrimacy() === false
    const syncDenied = gate.authorize({
      requestKind: 'filesystem',
      acpSessionId: 'missing-sess',
      connectionGeneration: 1,
      mutating: false,
      targetPath: path.join(root, 'x.ts')
    });
    expect(syncDenied.reason).toBe('session-attempt-mismatch');
    expect(sqlWrites).toHaveLength(0);

    // Async post-await revocation when verifyPrimacy() also resolves false
    holds = true;
    gate.registerScope({
      attemptId: 'att-r1',
      profileId: 'claude-acp-bridge',
      acpSessionId: 'sess-r1',
      connectionGeneration: 1,
      ownershipGeneration: 1,
      executionRoot: root,
      primaryWorkspaceRoot: root
    });
    const pending = gate.authorizeAsync({
      requestKind: 'filesystem',
      acpSessionId: 'sess-r1',
      connectionGeneration: 1,
      attemptId: 'att-r1',
      mutating: false,
      targetPath: path.join(root, 'y.ts')
    });
    gate.revokeSession('sess-r1', 1);
    resolvePrimacy!(false);
    const asyncDenied = await pending;
    expect(asyncDenied.reason).toBe('session-attempt-mismatch');
    expect(sqlWrites).toHaveLength(0);

    // Untrusted early denial also writes zero SQLite receipts
    trusted = false;
    holds = true;
    const untrustedDenied = gate.authorize({
      requestKind: 'filesystem',
      acpSessionId: 'missing-sess',
      connectionGeneration: 1,
      mutating: false,
      targetPath: path.join(root, 'z.ts')
    });
    expect(untrustedDenied.reason).toBe('session-attempt-mismatch');
    expect(sqlWrites).toHaveLength(0);
  });

  it('does not collide seenEffectKeys across colon-containing sessionId and effectRequestKey pairs (CR-312-1)', () => {
    const root = path.join(os.tmpdir(), 'schegent-f09-dedupe-collision');
    const gate = new AcpAuthorityGate({
      isWorkspaceTrusted: () => true,
      holdsPrimacy: () => true,
      currentOwnershipGeneration: () => 1,
      nowMs: () => 1_700_000_010_000
    });

    gate.registerScope({
      attemptId: 'att-col-1',
      acpSessionId: 'a:b',
      connectionGeneration: 1,
      ownershipGeneration: 1,
      executionRoot: root
    });
    gate.registerScope({
      attemptId: 'att-col-2',
      acpSessionId: 'a',
      connectionGeneration: 1,
      ownershipGeneration: 1,
      executionRoot: root
    });

    const first = gate.authorize({
      requestKind: 'permission',
      acpSessionId: 'a:b',
      connectionGeneration: 1,
      attemptId: 'att-col-1',
      effectRequestKey: 'c',
      mutating: true
    });
    expect(first.allowed).toBe(true);
    expect(first.reason).toBe('authorized');

    const second = gate.authorize({
      requestKind: 'permission',
      acpSessionId: 'a',
      connectionGeneration: 1,
      attemptId: 'att-col-2',
      effectRequestKey: 'b:c',
      mutating: true
    });
    expect(second.allowed).toBe(true);
    expect(second.reason).toBe('authorized');

    // True duplicates for each tuple must still deny with duplicate-effect-request
    const dupFirst = gate.authorize({
      requestKind: 'permission',
      acpSessionId: 'a:b',
      connectionGeneration: 1,
      attemptId: 'att-col-1',
      effectRequestKey: 'c',
      mutating: true
    });
    expect(dupFirst.allowed).toBe(false);
    expect(dupFirst.reason).toBe('duplicate-effect-request');

    const dupSecond = gate.authorize({
      requestKind: 'permission',
      acpSessionId: 'a',
      connectionGeneration: 1,
      attemptId: 'att-col-2',
      effectRequestKey: 'b:c',
      mutating: true
    });
    expect(dupSecond.allowed).toBe(false);
    expect(dupSecond.reason).toBe('duplicate-effect-request');
  });

  it('L193: enforces identical ordered denial/cancel reasons across authorize and authorizeAsync while preserving Copy-2 pre-await primacy asymmetry', async () => {
    const root = path.join(os.tmpdir(), 'schegent-l193-table');
    const dbFile = path.join(root, 'state.sqlite3');

    interface TableCase {
      readonly name: string;
      readonly trusted?: boolean;
      readonly holdsPrimacy?: boolean;
      readonly verifyPrimacy?: boolean;
      readonly ownershipGen?: number;
      readonly cancelling?: boolean;
      readonly request: Parameters<AcpAuthorityGate['authorize']>[0];
      readonly expectedSyncReason: string;
      readonly expectedAsyncReason: string;
      readonly expectedDecision?: 'allowed' | 'denied' | 'cancelled';
      readonly expectedAsyncPersistCount: number;
    }

    const cases: readonly TableCase[] = [
      {
        name: 'missing-session',
        request: { requestKind: 'filesystem', acpSessionId: 'unknown', connectionGeneration: 1, mutating: false },
        expectedSyncReason: 'session-attempt-mismatch',
        expectedAsyncReason: 'session-attempt-mismatch',
        expectedAsyncPersistCount: 0
      },
      {
        name: 'stale-connection-generation',
        request: { requestKind: 'filesystem', acpSessionId: 'sess-t', connectionGeneration: 99, mutating: false },
        expectedSyncReason: 'stale-connection-generation',
        expectedAsyncReason: 'stale-connection-generation',
        expectedAsyncPersistCount: 0
      },
      {
        name: 'attempt-id-mismatch',
        request: {
          requestKind: 'filesystem',
          acpSessionId: 'sess-t',
          connectionGeneration: 1,
          attemptId: 'att-other',
          mutating: false
        },
        expectedSyncReason: 'session-attempt-mismatch',
        expectedAsyncReason: 'session-attempt-mismatch',
        expectedAsyncPersistCount: 0
      },
      {
        name: 'turn-cancelling',
        cancelling: true,
        request: { requestKind: 'filesystem', acpSessionId: 'sess-t', connectionGeneration: 1, mutating: false },
        expectedSyncReason: 'turn-cancelling',
        expectedAsyncReason: 'turn-cancelling',
        expectedDecision: 'cancelled',
        expectedAsyncPersistCount: 0
      },
      {
        name: 'workspace-untrusted',
        trusted: false,
        request: { requestKind: 'filesystem', acpSessionId: 'sess-t', connectionGeneration: 1, mutating: false },
        expectedSyncReason: 'workspace-untrusted',
        expectedAsyncReason: 'workspace-untrusted',
        expectedAsyncPersistCount: 0
      },
      {
        name: 'ownership-generation-mismatch',
        ownershipGen: 2,
        request: { requestKind: 'filesystem', acpSessionId: 'sess-t', connectionGeneration: 1, mutating: false },
        expectedSyncReason: 'ownership-lost',
        expectedAsyncReason: 'ownership-lost',
        expectedAsyncPersistCount: 0
      },
      {
        name: 'primacy-lost-both',
        holdsPrimacy: false,
        verifyPrimacy: false,
        request: { requestKind: 'filesystem', acpSessionId: 'sess-t', connectionGeneration: 1, mutating: false },
        expectedSyncReason: 'ownership-lost',
        expectedAsyncReason: 'ownership-lost',
        expectedAsyncPersistCount: 0
      },
      {
        name: 'copy2-asymmetry-holdsPrimacy-false-verifyPrimacy-true',
        holdsPrimacy: false,
        verifyPrimacy: true,
        request: {
          requestKind: 'filesystem',
          acpSessionId: 'sess-t',
          connectionGeneration: 1,
          mutating: false,
          targetPath: path.join(root, 'ok.ts')
        },
        expectedSyncReason: 'ownership-lost',
        expectedAsyncReason: 'authorized',
        expectedAsyncPersistCount: 1
      },
      {
        name: 'protected-database-target',
        request: {
          requestKind: 'filesystem',
          acpSessionId: 'sess-t',
          connectionGeneration: 1,
          mutating: false,
          targetPath: dbFile
        },
        expectedSyncReason: 'protected-target-refused',
        expectedAsyncReason: 'protected-target-refused',
        expectedAsyncPersistCount: 1
      },
      {
        name: 'outside-execution-root',
        request: {
          requestKind: 'filesystem',
          acpSessionId: 'sess-t',
          connectionGeneration: 1,
          mutating: false,
          targetPath: path.join(os.tmpdir(), 'elsewhere-l193', 'file.ts')
        },
        expectedSyncReason: 'outside-execution-root',
        expectedAsyncReason: 'outside-execution-root',
        expectedAsyncPersistCount: 1
      }
    ];

    for (const c of cases) {
      const syncSqlWrites: unknown[] = [];
      const asyncSqlWrites: unknown[] = [];
      let verifyCalls = 0;

      const makeGate = (writes: unknown[]) => {
        const g = new AcpAuthorityGate(
          {
            isWorkspaceTrusted: () => c.trusted ?? true,
            holdsPrimacy: () => c.holdsPrimacy ?? true,
            verifyPrimacy: async () => {
              verifyCalls += 1;
              return c.verifyPrimacy ?? true;
            },
            currentOwnershipGeneration: () => c.ownershipGen ?? 1,
            isTurnCancelling: () => c.cancelling ?? false,
            nowMs: () => 1_700_000_020_000
          },
          { run: (...args: unknown[]) => writes.push(args) }
        );
        g.registerScope({
          attemptId: 'att-t',
          profileId: 'claude-acp-bridge',
          acpSessionId: 'sess-t',
          connectionGeneration: 1,
          ownershipGeneration: 1,
          executionRoot: root,
          primaryWorkspaceRoot: root,
          protectedDatabasePaths: [dbFile]
        });
        return g;
      };

      const syncGate = makeGate(syncSqlWrites);
      const syncDecision = syncGate.authorize(c.request);
      expect(syncDecision.reason, `sync:${c.name}`).toBe(c.expectedSyncReason);
      if (c.expectedDecision !== undefined) {
        expect(syncDecision.decision, `sync-dec:${c.name}`).toBe(c.expectedDecision);
      }

      const asyncGate = makeGate(asyncSqlWrites);
      const asyncDecision = await asyncGate.authorizeAsync(c.request);
      expect(asyncDecision.reason, `async:${c.name}`).toBe(c.expectedAsyncReason);
      expect(asyncSqlWrites.length, `async-sql:${c.name}`).toBe(c.expectedAsyncPersistCount);
      if (c.expectedAsyncPersistCount === 0 && c.expectedAsyncReason !== 'ownership-lost') {
        expect(verifyCalls, `pre-await-fast-fail:${c.name}`).toBe(0);
      }
    }
  });

  it('enforces toolCall.locations path containment and toolCall.kind capability checks on permission callbacks', async () => {
    const root = path.join(os.tmpdir(), 'schegent-perm-loc-root');
    const outside = path.join(os.tmpdir(), 'schegent-perm-loc-outside', 'secret.txt');
    const dbFile = path.join(root, '.schegent', 'state.sqlite3');
    const { declaredCapabilitySet } = await import('../../../src/contracts/phase-capabilities.js');

    const gate = new AcpAuthorityGate({
      isWorkspaceTrusted: () => true,
      holdsPrimacy: () => true,
      currentOwnershipGeneration: () => 1
    });
    gate.registerScope({
      attemptId: 'att-loc',
      profileId: 'claude-acp-bridge',
      acpSessionId: 'sess-loc',
      connectionGeneration: 1,
      ownershipGeneration: 1,
      executionRoot: root,
      primaryWorkspaceRoot: root,
      protectedDatabasePaths: [dbFile],
      capabilities: declaredCapabilitySet(['workspace-write'])
    });

    const policy = gate.createPermissionPolicy(1);
    const opts = [
      { optionId: 'allow', kind: 'allow_once' as const },
      { optionId: 'reject', kind: 'reject_once' as const }
    ];

    // Inside workspace edit allowed
    expect(
      policy({
        sessionId: 'sess-loc',
        attemptId: 'att-loc',
        toolCallId: 'tc-ok',
        toolTitle: 'Edit a.ts',
        toolKind: 'edit',
        locations: [path.join(root, 'src', 'a.ts')],
        options: opts
      })
    ).toEqual({ optionId: 'allow' });

    // Multi-location request where second path escapes execution root is denied
    expect(
      policy({
        sessionId: 'sess-loc',
        attemptId: 'att-loc',
        toolCallId: 'tc-escape',
        toolTitle: 'Edit files',
        toolKind: 'edit',
        locations: [path.join(root, 'src', 'a.ts'), outside],
        options: opts
      })
    ).toBe('undecided');

    // Protected .env / database path is denied even inside workspace
    expect(
      policy({
        sessionId: 'sess-loc',
        attemptId: 'att-loc',
        toolCallId: 'tc-env',
        toolTitle: 'Edit .env',
        toolKind: 'edit',
        locations: [path.join(root, '.env')],
        options: opts
      })
    ).toBe('undecided');

    // Execute toolKind requires process-spawn even when workspace-write is granted
    expect(
      policy({
        sessionId: 'sess-loc',
        attemptId: 'att-loc',
        toolCallId: 'tc-exec',
        toolTitle: 'Run shell',
        toolKind: 'execute',
        options: opts
      })
    ).toBe('undecided');

    // Mutating file toolKind with omitted or empty locations fails closed
    expect(
      policy({
        sessionId: 'sess-loc',
        attemptId: 'att-loc',
        toolCallId: 'tc-edit-empty',
        toolTitle: 'Edit unspecified file',
        toolKind: 'edit',
        locations: [],
        options: opts
      })
    ).toBe('undecided');

    // Unrecognized toolKind fails closed unless all effect capabilities are granted
    expect(
      policy({
        sessionId: 'sess-loc',
        attemptId: 'att-loc',
        toolCallId: 'tc-other',
        toolTitle: 'Custom action',
        toolKind: 'other',
        options: opts
      })
    ).toBe('undecided');

    // Duplicate toolCallId replay is denied even when toolKind claims read-only
    expect(
      policy({
        sessionId: 'sess-loc',
        attemptId: 'att-loc',
        toolCallId: 'tc-read-once',
        toolTitle: 'Read a.ts',
        toolKind: 'read',
        locations: [path.join(root, 'src', 'a.ts')],
        options: opts
      })
    ).toEqual({ optionId: 'allow' });
    expect(
      policy({
        sessionId: 'sess-loc',
        attemptId: 'att-loc',
        toolCallId: 'tc-read-once',
        toolTitle: 'Replay read a.ts',
        toolKind: 'read',
        locations: [path.join(root, 'src', 'a.ts')],
        options: opts
      })
    ).toBe('undecided');

    // Multi-location permission callback verifies primacy once and records a single SQLite receipt
    let verifyCount = 0;
    const sqlWrites: unknown[] = [];
    const asyncGate = new AcpAuthorityGate(
      {
        isWorkspaceTrusted: () => true,
        holdsPrimacy: () => true,
        verifyPrimacy: async () => {
          verifyCount += 1;
          return true;
        },
        currentOwnershipGeneration: () => 1
      },
      { run: (...args: unknown[]) => sqlWrites.push(args) }
    );
    asyncGate.registerScope({
      attemptId: 'att-batch',
      profileId: 'claude-acp-bridge',
      acpSessionId: 'sess-batch',
      connectionGeneration: 1,
      ownershipGeneration: 1,
      executionRoot: root,
      primaryWorkspaceRoot: root,
      protectedDatabasePaths: [dbFile],
      capabilities: declaredCapabilitySet(['workspace-write'])
    });
    const asyncPolicy = asyncGate.createPermissionPolicy(1);
    const batchDecision = await asyncPolicy({
      sessionId: 'sess-batch',
      attemptId: 'att-batch',
      toolCallId: 'tc-batch',
      toolTitle: 'Edit 3 files',
      toolKind: 'edit',
      locations: [
        path.join(root, 'src', 'a.ts'),
        path.join(root, 'src', 'b.ts'),
        path.join(root, 'src', 'c.ts')
      ],
      options: opts
    });
    expect(batchDecision).toEqual({ optionId: 'allow' });
    expect(verifyCount).toBe(1);
    expect(sqlWrites).toHaveLength(1);
    expect(asyncGate.listReceipts()).toHaveLength(1);
  });
});
