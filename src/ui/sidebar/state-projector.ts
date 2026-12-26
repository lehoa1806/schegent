import type { Disposable } from '../../state/workspace-state';
import type { TelemetrySnapshot } from '../../telemetry/telemetry-snapshot';
import { StateProjectorRuntime } from './state-projector-runtime';
import type { AuditTailEntry, WorkflowSnapshot } from './snapshot';
import type {
  ProjectorListener,
  ProjectorTimer,
  StateProjectorDeps
} from './state-projector-types';

export { sanitizeAndCap, PAUSED_REASON_MAX_LENGTH } from './queue-projector';
export { projectAuditEntry } from './audit-tail-projector';
export { DEFAULT_MAX_WAIT_MS } from './state-projector-runtime';
export type { ProjectorListener, ProjectorTimer, StateProjectorDeps };

/** Public facade: lifecycle, subscription, telemetry sanitization, composition. */
export class StateProjector {
  private readonly runtime: StateProjectorRuntime;

  constructor(deps: StateProjectorDeps) {
    this.runtime = new StateProjectorRuntime(deps);
  }

  public start(): void { this.runtime.start(); }
  public getCurrentSnapshot(): WorkflowSnapshot { return this.runtime.getCurrentSnapshot(); }
  public kick(): void { this.runtime.kick(); }
  public updateTelemetry(snapshot: TelemetrySnapshot | null): void {
    this.runtime.updateTelemetry(snapshot);
  }
  public subscribe(listener: ProjectorListener): Disposable {
    return this.runtime.subscribe(listener);
  }
  public seedAuditTail(entries: readonly AuditTailEntry[]): void {
    this.runtime.seedAuditTail(entries);
  }
  public project(): WorkflowSnapshot { return this.runtime.project(); }
  public dispose(): void { this.runtime.dispose(); }
}
