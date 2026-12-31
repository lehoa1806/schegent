import type { ReadPhaseLogCommand, ReadPhaseLogResponse } from '../messages';
import type { CommandHandler } from './handler-contract';
import { ack, appendPhaseLogAudit } from './handler-helpers';

import { errorMessage } from '../../../lib/errors';

// Feature 020 T031 — a read handler, originally kept out of MUTATING_COMMANDS so
// secondary VS Code hosts could dispatch it too. FR-R4-F05 (FR-003) gates it: it
// appends a `phase-log-read` audit row on every read, so the router's trust and
// primary-host gates run first and a secondary window can no longer read phase
// logs; it is not serialized. The adapter resolves the
// selection tuple against the current snapshot and loads the manifest;
// sanitization happens inside the adapter at the IPC boundary
// (research.md §5). The audit event payload is paths-free per
// contracts/phase-log-ipc.md §1.
export const handler: CommandHandler<ReadPhaseLogCommand> = async (ctx, command) => {
  if (!ctx.deps.phaseLogService) {
    await ack(
      ctx,
      'rejected',
      'internal-error',
      { outcome: 'failure', reason: 'internal-error' } satisfies ReadPhaseLogResponse
    );
    return;
  }
  const req = command.payload;
  let response: ReadPhaseLogResponse;
  try {
    response = await ctx.deps.phaseLogService.read(req);
  } catch (err) {
    ctx.deps.logger.warn(
      `sidebar router: phase-log read failed: ${ctx.deps.logger.sanitize(
        errorMessage(err)
      )}`
    );
    response = { outcome: 'failure', reason: 'internal-error' };
  }
  await ack(
    ctx,
    response.outcome === 'success' ? 'accepted' : 'rejected',
    response.outcome === 'success' ? undefined : response.reason,
    response
  );
  await appendPhaseLogAudit(ctx, 'phase-log-read', {
    selection: req.selection,
    response
  });
};
