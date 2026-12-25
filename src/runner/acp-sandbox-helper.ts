// FR-R9-01 — cohesive helpers keeping OS sandbox preparation and teardown compact inside `AcpBackedRunner`.
import type { AcpPromptBlock } from '../contracts/acp-runtime';
import type { BackendRunnerKind } from '../contracts/backend-kinds';
import type {
  OsSandboxLaunchCommand,
  OsSandboxPrepareInput,
  OsSandboxPrepareResult,
  OsSandboxPreparedAttempt,
  OsSandboxRuntimePort
} from '../contracts/os-sandbox';
import {
  formatFrozenSkillSnapshotBlock,
  verifyFrozenSkillSnapshots
} from '../lib/frozen-skills';
import type { InvocationRequest } from './invocation-result';

export async function prepareAcpSandboxAttempt(
  osSandbox: OsSandboxRuntimePort | undefined,
  params: {
    readonly backend: BackendRunnerKind;
    readonly invocationId: string;
    readonly effectiveCliPath: string;
    readonly bridgeScriptPath?: string;
    readonly primaryWorkspaceRoot?: string;
    readonly effectivePlatform: NonNullable<OsSandboxPrepareInput['platform']>;
    readonly request: InvocationRequest;
  }
): Promise<OsSandboxPrepareResult> {
  // Always verify frozen skill snapshot integrity before spawn even when sandbox is absent or bypassed.
  verifyFrozenSkillSnapshots(params.request.frozenSkills);
  if (osSandbox === undefined) {
    return { outcome: 'bypass' };
  }
  const { request } = params;
  const realRunId =
    typeof request.runId === 'string' && request.runId.length > 0 ? request.runId : null;
  const sandboxRunId = realRunId ?? `adhoc-${params.invocationId}`;
  const extraWriteAnchorRoots =
    params.primaryWorkspaceRoot !== undefined && params.primaryWorkspaceRoot !== request.cwd
      ? [params.primaryWorkspaceRoot]
      : undefined;
  return osSandbox.prepareAttempt({
    backend: params.backend,
    runId: sandboxRunId,
    ...(realRunId === null ? { ephemeralRun: true } : {}),
    workspaceRoot: request.cwd,
    ...(extraWriteAnchorRoots !== undefined ? { extraWriteAnchorRoots } : {}),
    resolvedCliPath: params.effectiveCliPath,
    ...(params.bridgeScriptPath !== undefined ? { bridgeScriptPath: params.bridgeScriptPath } : {}),
    ...(request.sideEffects !== undefined ? { sideEffects: request.sideEffects } : {}),
    ...(request.capabilities !== undefined ? { capabilities: request.capabilities } : {}),
    ...(request.phaseMessagePath !== undefined ? { phaseMessagePath: request.phaseMessagePath } : {}),
    ...(request.authorizedOutputPaths !== undefined
      ? { authorizedOutputPaths: request.authorizedOutputPaths }
      : {}),
    ...(request.frozenSkills !== undefined ? { frozenSkills: request.frozenSkills } : {}),
    ...(request.review !== undefined ? { isNativeReview: true } : {}),
    platform: params.effectivePlatform
  });
}

export function applySandboxEnv(
  baseEnv: NodeJS.ProcessEnv,
  prepared: OsSandboxPreparedAttempt | null
): NodeJS.ProcessEnv {
  if (prepared === null) return baseEnv;
  const next: NodeJS.ProcessEnv = { ...baseEnv };
  for (const key of prepared.envUnset ?? []) {
    delete next[key];
  }
  return { ...next, ...prepared.envOverlay };
}

export function sandboxClaudePinningOptions(prepared: OsSandboxPreparedAttempt | null): {
  readonly claudeSettingsPath?: string;
  readonly claudeSettingSources?: string;
  readonly claudeDisableSlashCommands?: boolean;
} {
  if (prepared === null) return {};
  return {
    ...(prepared.claudeSettingsPath !== undefined
      ? { claudeSettingsPath: prepared.claudeSettingsPath }
      : {}),
    ...(prepared.claudeSettingSources !== undefined
      ? { claudeSettingSources: prepared.claudeSettingSources }
      : {}),
    ...(prepared.claudeDisableSlashCommands === true ? { claudeDisableSlashCommands: true } : {})
  };
}

export function applySandboxToLaunch<T extends OsSandboxLaunchCommand>(
  raw: T,
  prepared: OsSandboxPreparedAttempt | null
): T {
  return prepared !== null
    ? { ...raw, ...prepared.wrapLaunch({ command: raw.command, args: raw.args }) }
    : raw;
}

export function resolveAcpPromptBlocks(
  request: Pick<InvocationRequest, 'prompt' | 'acpPromptBlocks' | 'frozenSkills'>
): readonly AcpPromptBlock[] {
  if (!request.acpPromptBlocks || request.acpPromptBlocks.length === 0) {
    return [{ type: 'text', text: request.prompt }];
  }
  // Round 10 H30 — when block 0 is the handoff plan's bare target-instruction text block, replace
  // it with the full composed `request.prompt` (output contract, completion token, inputs,
  // attachments, and native review evidence) while preserving block 1 (digest-verified rendered
  // handoff context) and any artifact blocks at index >= 2 in exact order. Non-text block 0 arrays
  // (e.g. direct resource-link/embedded-resource calls) are kept untouched.
  const baseBlocks: readonly AcpPromptBlock[] =
    request.acpPromptBlocks[0]?.type === 'text'
      ? [{ type: 'text', text: request.prompt }, ...request.acpPromptBlocks.slice(1)]
      : request.acpPromptBlocks;
  const frozenBlock = formatFrozenSkillSnapshotBlock(request.frozenSkills);
  if (frozenBlock === null || frozenBlock.length === 0) {
    return baseBlocks;
  }
  const alreadyIncluded = baseBlocks.some(
    (block) => block.type === 'text' && block.text.includes(frozenBlock)
  );
  return alreadyIncluded
    ? baseBlocks
    : [...baseBlocks, { type: 'text', text: frozenBlock }];
}

export async function disposeAcpSandboxAttempt(
  prepared: OsSandboxPreparedAttempt | null
): Promise<void> {
  if (prepared === null) return;
  try {
    await prepared.dispose();
  } catch {
    // Best-effort per-attempt proxy/temp-file cleanup after process-tree teardown.
  }
}
