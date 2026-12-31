import { spawn } from 'node:child_process';
import type { BackendRunner, MonitorSidecarEvent, MonitorSidecarHook, TreeTeardownOutcome } from '../contracts/backend-runner';
import { SanitizedLogger } from '../lib/logger';
import type { InvocationOutputSink, InvocationRequest, RawInvocationOutput } from './invocation-result';
import { ProcessLifecycleRunner, type ProcessSpawnFn } from './process-lifecycle-runner';
import { buildSpawnEnv } from './spawn-env';
import { capabilityArgs } from './capability-args';
import type { EvidenceHealthReporter } from '../services/evidence-health/evidence-health-monitor';

export type SpawnFn = ProcessSpawnFn;
export type { MonitorSidecarEvent, MonitorSidecarHook };

/** Codex adapter; shared lifecycle behavior lives in ProcessLifecycleRunner. */
/**
 * FR-R3-031 / FR-R3-032 — the permission posture, as an unconditional module-scope
 * literal so that "unconditional" is CHECKABLE by reading this file.
 *
 * `tests/lint/backend-permission-posture.test.ts` parses this declaration. That
 * is not incidental: the disclosure those items shipped is only trustworthy while
 * the argv is legible where the spawn happens, and four gates read this source
 * text rather than the runtime argv for exactly that reason.
 *
 * FR-R3-086 narrows it per phase through `capabilityArgs`, and
 * `tests/lint/capability-argv-parity.test.ts` asserts this literal equals
 * `unboundedArgs(kind)` so the plan and the adapter cannot disagree about what
 * "unbounded" means.
 */
const UNBOUNDED_PERMISSION_ARGS = ['--sandbox', 'workspace-write'];

export class CodexCliRunner implements BackendRunner {
  private readonly lifecycle: ProcessLifecycleRunner;

  constructor(
    spawnFn: SpawnFn = spawn as unknown as SpawnFn,
    monitorHook: MonitorSidecarHook | null = null,
    logger: SanitizedLogger = new SanitizedLogger(),
    evidenceHealth?: EvidenceHealthReporter
  ) {
    this.lifecycle = new ProcessLifecycleRunner(spawnFn, monitorHook, logger, 'codex-cli', evidenceHealth);
  }

  public get hasActiveProcess(): boolean { return this.lifecycle.hasActiveProcess; }

  public async invoke(
    request: InvocationRequest,
    outputSink?: InvocationOutputSink
  ): Promise<RawInvocationOutput> {
    const args = [
      'exec',
      ...(request.ephemeralVendorSessions === true ? ['--ephemeral'] : []),
      '--json',
      ...capabilityArgs('codex', request, UNBOUNDED_PERMISSION_ARGS)
    ];
    if (request.model?.trim()) args.push('--model', request.model);
    if (request.effort?.trim()) args.push('--config', `model_reasoning_effort=${request.effort}`);
    return this.lifecycle.invoke({
      request,
      args,
      env: buildSpawnEnv(request),
      commandDisplay: [request.cliPath, ...args].join(' '),
      ...(outputSink !== undefined ? { outputSink } : {})
    });
  }

  public cancelActive(): boolean { return this.lifecycle.cancelActive(); }

  /** FR-R4-F06 (S2) -- the ladders are the lifecycle runner's; this delegates to it. */
  public settleTeardowns(deadline?: Promise<void>): Promise<readonly TreeTeardownOutcome[]> {
    return this.lifecycle.settleTeardowns(deadline);
  }

  public close(): void { this.lifecycle.close(); }
}
