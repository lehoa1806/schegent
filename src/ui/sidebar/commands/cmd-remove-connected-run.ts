// Feature 097 BUG-001 (FR-021, SC-011) — sidebar command handler for removing
// an entire connected Workflow run and all of its member queue rows as a unit.

import type { RemoveConnectedRunCommand } from '../messages';
import { appendTaskRemovedAudit } from './cmd-remove-queue-item';
import { ILLEGAL_STATE_MESSAGES } from './constants';
import type { CommandHandler } from './handler-contract';
import { ack, handleIllegalState } from './handler-helpers';

export const handler: CommandHandler<RemoveConnectedRunCommand> = async (ctx, command) => {
  const removeConnectedRun = ctx.deps.removeConnectedRun;
  if (!removeConnectedRun) {
    await ack(ctx, 'rejected', 'queue-ops-unavailable');
    return;
  }
  const result = await removeConnectedRun(command.payload.connectedRunId);
  if (result.ok) {
    await ack(ctx, 'accepted');
    for (const removed of result.removedTasks) {
      await appendTaskRemovedAudit(ctx, removed, '', result.queueId ?? null);
    }
    return;
  }
  const reason = result.reason ?? 'unknown-connected-run-id';
  const human = ILLEGAL_STATE_MESSAGES[reason] ?? `Cannot remove workflow run: ${reason}`;
  await handleIllegalState(ctx, reason, human);
};
