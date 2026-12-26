/**
 * Principal Review F1 — candidate-block legacy `retry-phase` receipt commit helper
 * extracted from `workflow-control-service.ts` to keep `workflow-control-service.ts`
 * cleanly within its LOC budget margin.
 *
 * Zero `vscode` imports (docs/hard-rules.md rule 13).
 */
import type { RunRequest } from '../../contracts/run-request';
import {
  appendCommandReceipt,
  resolveRootInvocationId,
  type CommittedCommandReceipt,
  type ConnectedWorkflowRun,
  type WorkflowControlOperation,
  type WorkflowPauseCause
} from '../../state/connected-workflow-run';
import {
  buildWorkflowRunControlProjection,
  type WorkflowRunControlProjection
} from './workflow-control-projector';
import type { ConnectedRunWriter } from './connected-run-writer';
import type { WorkflowControlRefusalCode } from './workflow-control-transition-table';

export interface WorkflowControlCommandRequest {
  readonly runId: string;
  readonly commandId: string;
  readonly expectedRevision: number;
  readonly operation: WorkflowControlOperation;
  readonly targetInvocationId?: string;
  readonly targetNodeId?: string;
  readonly pauseCause?: WorkflowPauseCause;
  readonly reason?: string;
  readonly continuationRequest?: RunRequest;
  /** FR-R6-F15 (FR-012) — expected phase-context handoff revision being approved on `continue-handoff`. */
  readonly expectedHandoffRevision?: number;
  readonly now: number;
}

export type WorkflowControlCommandOutcome =
  | {
      readonly accepted: true;
      readonly idempotentReplay: boolean;
      readonly run: ConnectedWorkflowRun;
      readonly receipt: CommittedCommandReceipt;
      readonly projection: WorkflowRunControlProjection;
    }
  | {
      readonly accepted: false;
      readonly refusalCode: WorkflowControlRefusalCode;
      readonly reason: string;
      readonly currentRevision: number | null;
      readonly run: ConnectedWorkflowRun | null;
      readonly projection: WorkflowRunControlProjection | null;
    };

export async function commitCandidateRetryReceipt(params: {
  readonly run: ConnectedWorkflowRun;
  readonly request: WorkflowControlCommandRequest;
  readonly candidateTargetFrameId: string;
  readonly writer: ConnectedRunWriter;
}): Promise<WorkflowControlCommandOutcome> {
  const { run, request, candidateTargetFrameId, writer } = params;

  const attachCandidateReceipt = (
    targetRun: ConnectedWorkflowRun
  ): {
    readonly withReceipt: ConnectedWorkflowRun;
    readonly receipt: CommittedCommandReceipt;
  } => {
    const rootId = resolveRootInvocationId(targetRun);
    const rootStatus = targetRun.invocations?.[rootId]?.status ?? 'in-flight';
    const targetStatus = targetRun.invocations?.[candidateTargetFrameId]?.status ?? rootStatus;
    const receipt: CommittedCommandReceipt = Object.freeze({
      commandId: request.commandId,
      operation: request.operation,
      targetInvocationId: candidateTargetFrameId,
      ...(request.targetNodeId !== undefined ? { targetNodeId: request.targetNodeId } : {}),
      committedRevision: targetRun.revision + 1,
      committedAt: request.now,
      resultingRunStatus: rootStatus,
      resultingInvocationStatus: targetStatus
    });
    return {
      withReceipt: appendCommandReceipt({ ...targetRun, revision: targetRun.revision }, receipt),
      receipt
    };
  };

  const first = attachCandidateReceipt(run);
  let written = await writer.compareAndSetConnectedRun(first.withReceipt, run.revision);
  let finalReceipt = first.receipt;

  if (written.outcome === 'stale' && written.current !== null) {
    const existing = written.current.commandReceipts?.find(
      (r) => r.commandId === request.commandId
    );
    if (existing !== undefined) {
      const sameTarget =
        existing.operation === request.operation &&
        existing.targetInvocationId === candidateTargetFrameId &&
        (request.targetNodeId === undefined ||
          existing.targetNodeId === undefined ||
          existing.targetNodeId === request.targetNodeId);
      if (sameTarget) {
        return {
          accepted: true,
          idempotentReplay: true,
          run: written.current,
          receipt: existing,
          projection: buildWorkflowRunControlProjection(written.current)
        };
      }
      return {
        accepted: false,
        refusalCode: 'invalid-state-for-operation',
        reason: `Command id '${request.commandId}' already committed for another target.`,
        currentRevision: written.current.revision,
        run: written.current,
        projection: buildWorkflowRunControlProjection(written.current)
      };
    } else if (
      written.reason === undefined &&
      written.current.revision > run.revision
    ) {
      const retry = attachCandidateReceipt(written.current);
      finalReceipt = retry.receipt;
      written = await writer.compareAndSetConnectedRun(
        retry.withReceipt,
        written.current.revision
      );
    }
  }

  if (written.outcome === 'stale') {
    const refusalCode =
      written.reason === 'ownership-lost'
        ? 'fence-lost'
        : written.reason === 'immutability-violation'
          ? 'invalid-state-for-operation'
          : 'stale-revision';
    const reason =
      written.reason === 'ownership-lost'
        ? 'Window lost workspace primacy or queue lease during command commit.'
        : written.reason === 'immutability-violation'
          ? 'Command commit refused by connected-run immutability guard.'
          : 'Concurrent modification detected during command commit.';
    return {
      accepted: false,
      refusalCode,
      reason,
      currentRevision: written.current?.revision ?? null,
      run: written.current,
      projection:
        written.current !== null ? buildWorkflowRunControlProjection(written.current) : null
    };
  }

  return {
    accepted: true,
    idempotentReplay: false,
    run: written.run,
    receipt: finalReceipt,
    projection: buildWorkflowRunControlProjection(written.run)
  };
}

