/**
 * Round 10 L106 — narrow compare-and-set writer port for connected workflow runs,
 * extracted from `workflow-launcher.ts` to break the 28-file type cycle across
 * `src/services/workflow-execution/`.
 *
 * Zero `vscode` imports.
 */
import type { ConnectedWorkflowRun } from '../../state/connected-workflow-run';
import type { ConnectedRunWriteResult } from '../../state/workspace-state-types';

/** The compare-and-set write path (FR-046). Structurally the workspace store. */
export interface ConnectedRunWriter {
  get?(connectedRunId: string): ConnectedWorkflowRun | null | undefined;
  getConnectedRun?(connectedRunId: string): ConnectedWorkflowRun | null;
  getConnectedRunPresence?(connectedRunId: string): 'present' | 'unreadable-refused' | 'absent';
  compareAndSetConnectedRun(
    next: ConnectedWorkflowRun,
    expectedRevision: number
  ): Promise<ConnectedRunWriteResult>;
  deleteUnstartedConnectedRun?(
    connectedRunId: string,
    expectedRevision: number
  ): Promise<boolean>;
}
