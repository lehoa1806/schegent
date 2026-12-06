// FR-R4-F03 (FR-017; contract T13, O2, O3; R17; TA8, TA9) — `Schegent: Reset Audit History Checkpoint`.
//
// WHAT THE COMMAND IS FOR. After the audit history is lost, or removed on purpose, the head checkpoint
// outside the workspace keeps saying "established history existed here", and the loss finding would
// last for ever. The reset retires the checkpoint so the history that follows can begin, and the next
// history's first row is a reset record, so the history itself shows the reset. It is an owner-only,
// mutating command, it asks for modal confirmation, and it never deletes or moves evidence: it refuses
// while any `audit.log*` file is present, and tells the operator to move the history out first.
//
// REAL COMPONENTS. The real writer, the real checkpoint store and a real workspace. The one stub is
// `vscode.window.showWarningMessage`, the modal. Each row of contract O2's table is one case.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';

const { modal, registered } = vi.hoisted(() => ({
  modal: { answer: undefined as string | undefined, calls: [] as unknown[][], beforeAnswer: null as null | (() => Promise<void>) },
  registered: new Map<string, (...args: unknown[]) => unknown>()
}));

vi.mock('vscode', () => ({
  window: {
    showWarningMessage: async (...args: unknown[]) => {
      modal.calls.push(args);
      await modal.beforeAnswer?.();
      return modal.answer;
    }
  },
  commands: {
    registerCommand: (id: string, handler: (...args: unknown[]) => unknown) => {
      registered.set(id, handler);
      return { dispose: () => undefined };
    }
  }
}));

import { registerGuardedCommand } from '../../../src/activation/guarded-command-registration';
import { AuditLogWriter } from '../../../src/audit/audit-log-writer';
import { checkpointKey } from '../../../src/audit/audit-checkpoint';
import { createAuditCheckpointStore } from '../../../src/audit/audit-checkpoint-store';
import { ensureCheckpointRoot } from '../../../src/audit/audit-checkpoint-root';
import {
  REANCHOR_AUDIT_CHECKPOINT_TEXT,
  RESET_AUDIT_CHECKPOINT_TEXT,
  runReanchorAuditCheckpoint,
  runResetAuditCheckpoint
} from '../../../src/commands/reset-audit-checkpoint';
import { registerAuditChainCommands } from '../../../src/activation/audit-commands-wiring';
import { digestOf } from '../../../src/audit/audit-chain';
import type { CheckpointRead } from '../../../src/audit/audit-checkpoint';
import {
  REANCHOR_AUDIT_CHECKPOINT_COMMAND,
  RESET_AUDIT_CHECKPOINT_COMMAND
} from '../../../src/contracts/audit-integrity-condition';
import { SanitizedLogger } from '../../../src/lib/logger';
import { EvidenceHealthMonitor } from '../../../src/services/evidence-health/evidence-health-monitor';
import type { Notifier } from '../../../src/ui/notifications';

const ONE_ROW = (runId: string) =>
  ({ eventType: 'phase-start', runId, payload: { phase: 'implement' } }) as never;

describe('Reset Audit History Checkpoint (O2)', () => {
  let workspace: string;
  let storage: string;
  let key: string;
  let sent: Array<{ level: string; message: string }>;
  let monitor: EvidenceHealthMonitor;
  let owner: { fence: number | null };
  let writer: AuditLogWriter;
  const auditDir = (): string => path.join(workspace, '.schegent');
  const checkpointFile = (): string => path.join(storage, 'audit-checkpoints', `${key}.json`);

  const notifier = (): Pick<Notifier, 'info' | 'warn'> =>
    ({
      info: (message: string) => {
        sent.push({ level: 'info', message });
      },
      warn: (message: string) => {
        sent.push({ level: 'warn', message });
        return Promise.resolve(undefined);
      }
    }) as unknown as Pick<Notifier, 'info' | 'warn'>;

  const run = (): Promise<unknown> => runResetAuditCheckpoint({ workspaceRoot: workspace, notifier: notifier(), writer });

  /** Write history through a real writer with the checkpoint, and wait for the advance. */
  async function establishHistory(rows: number): Promise<void> {
    for (let n = 0; n < rows; n += 1) await writer.append(ONE_ROW(`row-${n}`));
    await vi.waitFor(async () => {
      const read = await createAuditCheckpointStore({ root: storage, key }).read();
      expect(read.status === 'active' ? read.checkpoint.position : -1).toBe(rows);
    });
  }

  /** Move the audit history out of `.schegent/` the way an operator would. */
  const moveHistoryOut = async (): Promise<void> => {
    await fs.rm(auditDir(), { recursive: true, force: true });
  };

  beforeEach(async () => {
    workspace = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'schegent-reset-ws-')));
    storage = await fs.mkdtemp(path.join(os.tmpdir(), 'schegent-reset-store-'));
    await ensureCheckpointRoot(storage);
    key = checkpointKey(workspace);
    sent = [];
    monitor = new EvidenceHealthMonitor();
    owner = { fence: 1 };
    modal.answer = RESET_AUDIT_CHECKPOINT_TEXT.confirmLabel;
    modal.calls = [];
    modal.beforeAnswer = null;
    registered.clear();
    writer = new AuditLogWriter(
      {
        workspaceRoot: workspace,
        authority: { currentFence: async () => owner.fence },
        checkpoint: createAuditCheckpointStore({ root: storage, key })
      },
      new SanitizedLogger([]),
      monitor
    );
  });

  afterEach(async () => {
    await fs.rm(workspace, { recursive: true, force: true });
    await fs.rm(storage, { recursive: true, force: true });
  });

  it('refuses while any audit.log file is present, and writes nothing', async () => {
    await establishHistory(3);
    const before = await fs.readFile(checkpointFile());

    await run();

    expect(sent).toEqual([{ level: 'warn', message: RESET_AUDIT_CHECKPOINT_TEXT.filesPresent }]);
    expect(modal.calls, 'no modal for a refusal').toEqual([]);
    expect((await fs.readFile(checkpointFile())).equals(before)).toBe(true);
    expect((await fs.readdir(auditDir())).some((name) => name.startsWith('audit.log'))).toBe(true);
  });

  it('says there is no checkpoint to reset when there is none, and writes nothing', async () => {
    await run();

    expect(sent).toEqual([{ level: 'info', message: RESET_AUDIT_CHECKPOINT_TEXT.absent }]);
    expect(modal.calls).toEqual([]);
    await expect(fs.stat(checkpointFile())).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('asks for modal confirmation, and writes nothing when the operator cancels', async () => {
    await establishHistory(3);
    await moveHistoryOut();
    const before = await fs.readFile(checkpointFile());
    modal.answer = undefined;

    await run();

    expect(modal.calls).toHaveLength(1);
    expect(modal.calls[0]?.[1], 'a modal, not a toast').toMatchObject({ modal: true });
    expect((await fs.readFile(checkpointFile())).equals(before), 'cancel leaves the checkpoint alone').toBe(true);
    expect(sent.some((entry) => entry.message === RESET_AUDIT_CHECKPOINT_TEXT.done)).toBe(false);
  });

  it('retires the checkpoint, clears the history finding and says what happens next, when confirmed', async () => {
    await establishHistory(3);
    await moveHistoryOut();
    monitor.reportFailure('audit', 'history-missing');

    await run();

    const parsed = JSON.parse(await fs.readFile(checkpointFile(), 'utf8')) as Record<string, unknown>;
    expect(parsed).toMatchObject({ state: 'retired', headDigest: '', position: 0, retiredPosition: 3 });
    expect(typeof parsed.retiredAtMs).toBe('number');
    expect(monitor.getSnapshot().audit.status, 'history-missing is cleared by the reset').toBe('healthy');
    expect(sent).toEqual([{ level: 'info', message: RESET_AUDIT_CHECKPOINT_TEXT.done }]);
    expect(RESET_AUDIT_CHECKPOINT_TEXT.done).toContain('reset record');
    await expect(fs.stat(auditDir()), 'the command deletes and moves nothing').rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('refuses at the step when this window stops being the owner after the modal', async () => {
    await establishHistory(3);
    await moveHistoryOut();
    const before = await fs.readFile(checkpointFile());
    modal.beforeAnswer = async () => {
      owner.fence = null;
    };

    await run();

    expect(sent).toEqual([{ level: 'warn', message: RESET_AUDIT_CHECKPOINT_TEXT.notOwner }]);
    expect((await fs.readFile(checkpointFile())).equals(before)).toBe(true);
  });

  it('refuses at the step when history reappears after the modal', async () => {
    await establishHistory(3);
    await moveHistoryOut();
    const before = await fs.readFile(checkpointFile());
    modal.beforeAnswer = async () => {
      await fs.mkdir(auditDir(), { recursive: true });
      await fs.writeFile(path.join(auditDir(), 'audit.log'), '');
    };

    await run();

    expect(sent).toEqual([{ level: 'warn', message: RESET_AUDIT_CHECKPOINT_TEXT.filesPresent }]);
    expect((await fs.readFile(checkpointFile())).equals(before)).toBe(true);
  });

  it('does not retire a checkpoint it cannot read, and says so', async () => {
    await establishHistory(1);
    await moveHistoryOut();
    await fs.writeFile(checkpointFile(), '{ not json');

    await run();

    expect(sent).toEqual([{ level: 'warn', message: RESET_AUDIT_CHECKPOINT_TEXT.unavailable }]);
    expect(await fs.readFile(checkpointFile(), 'utf8')).toBe('{ not json');
  });

  describe('through the guard (O3, TA8)', () => {
    const deps = (trusted: boolean, isOwner: () => Promise<boolean>) => {
      const warnings: string[] = [];
      return {
        warnings,
        deps: {
          isWorkspaceTrusted: () => trusted,
          notifier: { warn: (message: string) => void warnings.push(message) },
          logger: { info: () => undefined },
          isOwner
        }
      };
    };

    it('refuses untrusted with the trust refusal, before anything is read', async () => {
      await establishHistory(1);
      await moveHistoryOut();
      const h = deps(false, async () => true);
      registerGuardedCommand(h.deps, 'schegent.resetAuditCheckpoint', () => run());

      expect(await registered.get('schegent.resetAuditCheckpoint')!()).toBeUndefined();

      expect(modal.calls).toEqual([]);
      expect(h.warnings).toHaveLength(1);
      expect(JSON.parse(await fs.readFile(checkpointFile(), 'utf8'))).toMatchObject({ state: 'active' });
    });

    it('refuses in a window that is not the owner, with the palette wording', async () => {
      await establishHistory(1);
      await moveHistoryOut();
      const h = deps(true, async () => false);
      registerGuardedCommand(h.deps, 'schegent.resetAuditCheckpoint', () => run());

      expect(await registered.get('schegent.resetAuditCheckpoint')!()).toBeUndefined();

      expect(modal.calls).toEqual([]);
      expect(h.warnings).toEqual(['Schegent: another window holds the workspace lock; ignoring request.']);
    });
  });

  // 250 BUG-001 (FR-017, US4-10, contract O2b) — `Schegent: Re-anchor Audit History Checkpoint`. While any
  // `audit.log*` is present, the way back from a loss is to accept the current verified chain as the new
  // baseline in place: one `checkpoint-reanchored` row appended, the checkpoint set to the verified head,
  // the two loss causes cleared, and no file moved or deleted. `272` built it; Phase 9 registers it.
  describe('Re-anchor Audit History Checkpoint (O2b)', () => {
    const logFile = (): string => path.join(auditDir(), 'audit.log');
    const rows = async (): Promise<string[]> =>
      (await fs.readFile(logFile(), 'utf8')).split('\n').filter((line) => line.trim().length > 0);
    const reanchor = (w: Parameters<typeof runReanchorAuditCheckpoint>[0]['writer'] = writer): Promise<void> =>
      runReanchorAuditCheckpoint({ workspaceRoot: workspace, notifier: notifier(), writer: w });

    /** Remove the last row, so the history no longer reaches the checkpointed entry. */
    const removeLastRow = async (): Promise<void> => {
      const kept = (await rows()).slice(0, -1);
      await fs.writeFile(logFile(), `${kept.join('\n')}\n`);
    };

    /** A writer double: the stored checkpoint it reads, and the outcome its step answers. */
    const stubWriter = (
      read: CheckpointRead,
      outcome: Awaited<ReturnType<AuditLogWriter['reanchorCheckpoint']>>
    ) => ({
      readCheckpoint: vi.fn(async () => read),
      reanchorCheckpoint: vi.fn(async () => outcome)
    });
    const ACTIVE = { status: 'active', checkpoint: { position: 4 } } as unknown as CheckpointRead;

    beforeEach(() => {
      modal.answer = REANCHOR_AUDIT_CHECKPOINT_TEXT.confirmLabel;
    });

    it('says there is no chain to re-anchor when no audit.log file is present, with no modal', async () => {
      const w = stubWriter(ACTIVE, 'reanchored');

      await reanchor(w);

      expect(sent).toEqual([{ level: 'info', message: REANCHOR_AUDIT_CHECKPOINT_TEXT.noChain }]);
      expect(modal.calls).toEqual([]);
      expect(w.reanchorCheckpoint).not.toHaveBeenCalled();
    });

    it('warns and writes nothing when the checkpoint cannot be reached, with no modal', async () => {
      await establishHistory(1);
      const w = stubWriter({ status: 'unreadable', reason: 'unreachable' } as CheckpointRead, 'reanchored');

      await reanchor(w);

      expect(sent).toEqual([{ level: 'warn', message: REANCHOR_AUDIT_CHECKPOINT_TEXT.unavailable }]);
      expect(modal.calls).toEqual([]);
      expect(w.reanchorCheckpoint).not.toHaveBeenCalled();
    });

    it('asks for modal confirmation, and writes nothing when the operator cancels', async () => {
      await establishHistory(4);
      await removeLastRow();
      const checkpointBefore = await fs.readFile(checkpointFile());
      const logBefore = await fs.readFile(logFile());
      modal.answer = undefined;

      await reanchor();

      expect(modal.calls).toHaveLength(1);
      expect(modal.calls[0]?.[0]).toBe(REANCHOR_AUDIT_CHECKPOINT_TEXT.confirmPrompt);
      expect(modal.calls[0]?.[1], 'a modal, not a toast').toMatchObject({ modal: true });
      expect((await fs.readFile(checkpointFile())).equals(checkpointBefore)).toBe(true);
      expect((await fs.readFile(logFile())).equals(logBefore)).toBe(true);
      expect(sent).toEqual([]);
    });

    it('asks the overwrite question for an unreadable checkpoint, and passes the consent to the step', async () => {
      await establishHistory(1);
      const w = stubWriter({ status: 'unreadable', reason: 'corrupt' }, 'reanchored');

      await reanchor(w);

      expect(modal.calls[0]?.[0]).toBe(REANCHOR_AUDIT_CHECKPOINT_TEXT.confirmUnreadablePrompt);
      expect(w.reanchorCheckpoint).toHaveBeenCalledWith({ allowOverwriteUnreadable: true });
    });

    it.each([
      ['reanchored', 'info', REANCHOR_AUDIT_CHECKPOINT_TEXT.done],
      ['no-chain', 'info', REANCHOR_AUDIT_CHECKPOINT_TEXT.noChain],
      ['chain-broken', 'warn', REANCHOR_AUDIT_CHECKPOINT_TEXT.chainBroken],
      ['not-owner', 'warn', REANCHOR_AUDIT_CHECKPOINT_TEXT.notOwner],
      ['unreadable-refused', 'warn', REANCHOR_AUDIT_CHECKPOINT_TEXT.unavailable],
      ['unavailable', 'warn', REANCHOR_AUDIT_CHECKPOINT_TEXT.unavailable]
    ] as const)('says what the step answered: %s', async (outcome, level, message) => {
      await establishHistory(1);
      const w = stubWriter(ACTIVE, outcome);

      await reanchor(w);

      expect(w.reanchorCheckpoint).toHaveBeenCalledWith({ allowOverwriteUnreadable: false });
      expect(sent).toEqual([{ level, message }]);
    });

    it('re-anchors in place when confirmed: one row appended, the finding cleared, no byte moved', async () => {
      await establishHistory(4);
      await removeLastRow();
      monitor.reportFailure('audit', 'history-shorter');
      const logBefore = await fs.readFile(logFile());

      await reanchor();

      expect(sent).toEqual([{ level: 'info', message: REANCHOR_AUDIT_CHECKPOINT_TEXT.done }]);
      expect(monitor.getSnapshot().audit.status, 'history-shorter is cleared by the re-anchor').toBe('healthy');
      const logAfter = await fs.readFile(logFile());
      expect(digestOf(logAfter.subarray(0, logBefore.length).toString('utf8'))).toBe(digestOf(logBefore.toString('utf8')));
      const last = JSON.parse((await rows()).at(-1) as string) as Record<string, unknown>;
      expect(last).toMatchObject({
        eventType: 'audit-integrity-condition',
        payload: { condition: 'checkpoint-reanchored', priorStatus: 'active', priorPosition: 4, newPosition: 4 }
      });
      expect(JSON.parse(await fs.readFile(checkpointFile(), 'utf8'))).toMatchObject({ state: 'active', position: 4 });
    });

    it('refuses a chain that is not intact, and leaves the finding and the checkpoint alone', async () => {
      await establishHistory(4);
      const tampered = (await rows()).map((row, n) => (n === 1 ? row.replace('row-1', 'row-X') : row));
      await fs.writeFile(logFile(), `${tampered.join('\n')}\n`);
      monitor.reportFailure('audit', 'chain-broken');
      const checkpointBefore = await fs.readFile(checkpointFile());

      await reanchor();

      expect(sent).toEqual([{ level: 'warn', message: REANCHOR_AUDIT_CHECKPOINT_TEXT.chainBroken }]);
      expect(monitor.getSnapshot().audit.status).toBe('unavailable');
      expect((await fs.readFile(checkpointFile())).equals(checkpointBefore)).toBe(true);
    });

    describe('registered beside the reset (T127)', () => {
      const register = (trusted: boolean, isOwner: () => Promise<boolean>): string[] => {
        const warnings: string[] = [];
        registerAuditChainCommands(
          {
            isWorkspaceTrusted: () => trusted,
            notifier: { warn: (message: string) => void warnings.push(message) },
            logger: { info: () => undefined },
            isOwner
          },
          {
            workspaceRoot: workspace,
            notifier: notifier() as unknown as Notifier,
            logger: new SanitizedLogger([]),
            auditWriter: writer
          }
        );
        return warnings;
      };

      it('uses the ids and titles of the one exported source', () => {
        expect(RESET_AUDIT_CHECKPOINT_COMMAND.id).toBe('schegent.resetAuditCheckpoint');
        expect(REANCHOR_AUDIT_CHECKPOINT_COMMAND.id).toBe('schegent.reanchorAuditCheckpoint');
      });

      it('registers the re-anchor, and it re-anchors in the owner window', async () => {
        await establishHistory(4);
        await removeLastRow();
        register(true, async () => true);

        const handler = registered.get(REANCHOR_AUDIT_CHECKPOINT_COMMAND.id);
        expect(handler, 'the re-anchor is registered').toBeDefined();
        await handler?.();

        expect(sent).toEqual([{ level: 'info', message: REANCHOR_AUDIT_CHECKPOINT_TEXT.done }]);
      });

      it('refuses untrusted with the trust refusal, before anything is read', async () => {
        await establishHistory(1);
        const warnings = register(false, async () => true);

        await registered.get(REANCHOR_AUDIT_CHECKPOINT_COMMAND.id)?.();

        expect(registered.has(REANCHOR_AUDIT_CHECKPOINT_COMMAND.id)).toBe(true);
        expect(modal.calls).toEqual([]);
        expect(warnings).toHaveLength(1);
      });

      it('refuses in a window that is not the owner, with the palette wording', async () => {
        await establishHistory(1);
        const warnings = register(true, async () => false);

        await registered.get(REANCHOR_AUDIT_CHECKPOINT_COMMAND.id)?.();

        expect(registered.has(REANCHOR_AUDIT_CHECKPOINT_COMMAND.id)).toBe(true);
        expect(modal.calls).toEqual([]);
        expect(warnings).toEqual(['Schegent: another window holds the workspace lock; ignoring request.']);
      });
    });
  });
});
