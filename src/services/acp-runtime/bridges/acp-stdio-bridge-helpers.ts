/**
 * FR-R8-02 — cohesive parsing, framing, and path-canonicalization helpers extracted from
 * `acp-stdio-bridge.ts`. Zero `vscode` or `child_process` imports.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  ACP_RUNTIME_LIMITS,
  parseAcpRateLimitInfo,
  type AcpBillableTokens,
  type AcpRateLimitInfo
} from '../../../contracts/acp-runtime';
import { canonicalizePathWithTailSync } from '../../../lib/protected-path-match';
import { isSafeProviderSessionId } from '../agent-identifier';

export const MAX_BILLABLE_COST_USD = 1e12;
export const MAX_TRACKED_TERMINAL_EVENTS = 16;
export const MAX_TERMINAL_ERROR_MESSAGE_CHARS = 256;
export const MAX_OUTBOUND_TEXT_CHUNK_CHARS = 256 * 1024;
export const MAX_OUTBOUND_TEXT_CHUNK_BYTES = 1024 * 1024;
export const MAX_OUTBOUND_RAW_INPUT_BYTES = 512 * 1024;
export const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

const EPHEMERAL_BRIDGE_SESSION_PREFIX_RE = /^acp-(?:claude|codex|agy)-session-/;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

/**
 * Strips `ELECTRON_RUN_AS_NODE` (case-insensitively) from the bridge's inherited env before
 * spawning downstream provider or scanner CLIs (312 BUG-001).
 */
export function stripElectronRunAsNodeEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const cleaned: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() === 'ELECTRON_RUN_AS_NODE') continue;
    if (value !== undefined) cleaned[key] = value;
  }
  return cleaned;
}

function safeNonNegativeInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export function parseStrictBillableTokens(raw: {
  readonly inputTokens: unknown;
  readonly outputTokens: unknown;
  readonly cacheCreationInputTokens: unknown;
  readonly cacheReadInputTokens: unknown;
}): AcpBillableTokens | undefined {
  let inputTokens: number | undefined;
  let outputTokens: number | undefined;
  let cacheCreationInputTokens: number | undefined;
  let cacheReadInputTokens: number | undefined;

  if (raw.inputTokens !== undefined) {
    inputTokens = safeNonNegativeInt(raw.inputTokens);
    if (inputTokens === undefined) return undefined;
  }
  if (raw.outputTokens !== undefined) {
    outputTokens = safeNonNegativeInt(raw.outputTokens);
    if (outputTokens === undefined) return undefined;
  }
  if (raw.cacheCreationInputTokens !== undefined) {
    cacheCreationInputTokens = safeNonNegativeInt(raw.cacheCreationInputTokens);
    if (cacheCreationInputTokens === undefined) return undefined;
  }
  if (raw.cacheReadInputTokens !== undefined) {
    cacheReadInputTokens = safeNonNegativeInt(raw.cacheReadInputTokens);
    if (cacheReadInputTokens === undefined) return undefined;
  }
  // Require at least one primary input/output token counter so cache-only subsets
  // (e.g. `{ cached_input_tokens: 0 }` with input/output omitted) cannot spoof a full reading.
  if (inputTokens === undefined && outputTokens === undefined) {
    return undefined;
  }
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(cacheCreationInputTokens !== undefined ? { cacheCreationInputTokens } : {}),
    ...(cacheReadInputTokens !== undefined ? { cacheReadInputTokens } : {})
  };
}

export function parseBridgeRateLimitInfo(raw: unknown): AcpRateLimitInfo | null {
  return parseAcpRateLimitInfo(raw, { strictOptionalFields: false });
}

export function safeUsedTokens(billableTokens: AcpBillableTokens | undefined): number {
  const sum = (billableTokens?.inputTokens ?? 0) + (billableTokens?.outputTokens ?? 0);
  return Math.min(Number.MAX_SAFE_INTEGER, sum);
}

export function truncateErrorMessage(raw: string): string {
  return raw.length > MAX_TERMINAL_ERROR_MESSAGE_CHARS
    ? raw.slice(0, MAX_TERMINAL_ERROR_MESSAGE_CHARS)
    : raw;
}

export function formatBridgeCostAmount(costUsd: unknown): string | undefined {
  if (
    typeof costUsd !== 'number' ||
    !Number.isFinite(costUsd) ||
    costUsd < 0 ||
    costUsd > MAX_BILLABLE_COST_USD
  ) {
    return undefined;
  }
  const formatted = costUsd === 0 ? '0' : costUsd.toFixed(12).replace(/\.?0+$/, '');
  if (costUsd > 0 && formatted === '0') return undefined;
  return formatted;
}

function fitJsonTextPrefix(text: string, offset: number, maxJsonBytes: number): number {
  let end = Math.min(text.length, offset + MAX_OUTBOUND_TEXT_CHUNK_CHARS);
  if (end < text.length) {
    const code = text.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  }
  if (end <= offset) end = Math.min(text.length, offset + 1);
  // Fast path: even at worst-case 6x JSON escape expansion (\u001b), check serialized UTF-8 bytes.
  let slice = text.slice(offset, end);
  if (Buffer.byteLength(JSON.stringify(slice), 'utf8') <= maxJsonBytes) {
    return end;
  }
  let lo = offset + 1;
  let hi = end;
  while (lo < hi) {
    const mid = Math.floor((lo + hi + 1) / 2);
    slice = text.slice(offset, mid);
    if (Buffer.byteLength(JSON.stringify(slice), 'utf8') <= maxJsonBytes) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  if (lo < text.length && lo > offset + 1) {
    const code = text.charCodeAt(lo - 1);
    if (code >= 0xd800 && code <= 0xdbff) lo -= 1;
  }
  return Math.max(offset + 1, lo);
}

export function chunkTextForFrame(text: string): readonly string[] {
  if (
    text.length <= MAX_OUTBOUND_TEXT_CHUNK_CHARS &&
    Buffer.byteLength(JSON.stringify(text), 'utf8') <= MAX_OUTBOUND_TEXT_CHUNK_BYTES
  ) {
    return [text];
  }
  const chunks: string[] = [];
  let offset = 0;
  while (offset < text.length) {
    const end = fitJsonTextPrefix(text, offset, MAX_OUTBOUND_TEXT_CHUNK_BYTES);
    chunks.push(text.slice(offset, end));
    offset = end;
  }
  return chunks;
}

export function truncateTextForJsonFrame(text: string, maxJsonBytes = MAX_OUTBOUND_TEXT_CHUNK_BYTES): string {
  if (Buffer.byteLength(JSON.stringify(text), 'utf8') <= maxJsonBytes) return text;
  const end = fitJsonTextPrefix(text, 0, maxJsonBytes);
  return text.slice(0, end);
}

export function boundRawInputForFrame(rawInput: unknown): unknown {
  if (rawInput === undefined) return undefined;
  try {
    const serialized = JSON.stringify(rawInput);
    if (typeof serialized !== 'string') return undefined;
    const bytes = Buffer.byteLength(serialized, 'utf8');
    if (bytes <= MAX_OUTBOUND_RAW_INPUT_BYTES) return rawInput;
    return { _truncated: true, originalBytes: bytes };
  } catch {
    return undefined;
  }
}

export function canonicalizeBridgeCwd(rawCwd: string): string | null {
  if (rawCwd.includes('\0')) return null;
  const resolved = path.resolve(rawCwd);
  const canonical = canonicalizePathWithTailSync(resolved);
  return canonical.ok ? canonical.canonical : null;
}

export function isValidBridgeProviderSessionId(backend: string, value: unknown): value is string {
  return (
    isSafeProviderSessionId(value) &&
    !value.startsWith(`acp-${backend}-session-`) &&
    !EPHEMERAL_BRIDGE_SESSION_PREFIX_RE.test(value)
  );
}

export function renderPromptBlocks(blocks: unknown): string | null {
  if (!Array.isArray(blocks) || blocks.length === 0) return null;
  const parts: string[] = [];
  for (const raw of blocks as readonly unknown[]) {
    if (!isRecord(raw) || typeof raw['type'] !== 'string') return null;
    if (raw['type'] === 'text') {
      if (typeof raw['text'] !== 'string') return null;
      parts.push(raw['text']);
    } else if (raw['type'] === 'resource_link') {
      if (!isNonEmptyString(raw['uri']) || !isNonEmptyString(raw['name'])) return null;
      parts.push(`[Resource Link: ${raw['name']} (${raw['uri']})]`);
    } else if (raw['type'] === 'resource') {
      const resource = raw['resource'];
      if (!isRecord(resource) || !isNonEmptyString(resource['uri']) || typeof resource['text'] !== 'string') {
        return null;
      }
      const mime = typeof resource['mimeType'] === 'string' ? ` (${resource['mimeType']})` : '';
      parts.push(`<embedded-resource uri="${resource['uri']}"${mime}>\n${resource['text']}\n</embedded-resource>`);
    } else {
      return null;
    }
  }
  const combined = parts.join('\n\n');
  if (Buffer.byteLength(combined, 'utf8') > ACP_RUNTIME_LIMITS.maxMessageBytes) return null;
  return combined;
}

const VALID_CLAUDE_SETTING_SOURCES: ReadonlySet<string> = new Set(['user', 'project', 'local']);

export interface ClaudePinningParseState {
  claudeSettingsPath?: string;
  claudeSettingSources?: string;
  claudeDisableSlashCommands: boolean;
}

/** Reject non-absolute paths, control chars, or `..` traversal segments on `--claude-settings`. */
export function isSafeClaudeSettingsPath(raw: unknown): raw is string {
  if (!isNonEmptyString(raw) || /[\0\r\n]/.test(raw) || !path.isAbsolute(raw)) {
    return false;
  }
  const segments = raw.split(/[\\/]+/);
  return !segments.includes('..');
}

/** Validate a deduplicated comma-separated `--setting-sources` value (`user`, `project`, `local`). */
export function isValidClaudeSettingSources(raw: string): boolean {
  const parts = raw.split(',');
  if (parts.length > 3) return false;
  const seen = new Set<string>();
  for (const part of parts) {
    if (!VALID_CLAUDE_SETTING_SOURCES.has(part) || seen.has(part)) return false;
    seen.add(part);
  }
  return true;
}

/**
 * Consume a FR-R9-01 Claude ambient-config pinning bridge flag.
 * Returns `0` (not matched), `1` (matched flag without value), `2` (matched flag+value), or `-1` (invalid/duplicate).
 */
export function consumeClaudePinningFlag(
  flag: string | undefined,
  next: string | undefined,
  state: ClaudePinningParseState
): -1 | 0 | 1 | 2 {
  if (flag === '--claude-settings') {
    if (state.claudeSettingsPath !== undefined || !isSafeClaudeSettingsPath(next)) {
      return -1;
    }
    state.claudeSettingsPath = next;
    return 2;
  }
  if (flag === '--claude-setting-sources') {
    if (
      state.claudeSettingSources !== undefined ||
      !isNonEmptyString(next) ||
      !isValidClaudeSettingSources(next)
    ) {
      return -1;
    }
    state.claudeSettingSources = next;
    return 2;
  }
  if (flag === '--claude-disable-slash-commands') {
    if (state.claudeDisableSlashCommands) return -1;
    state.claudeDisableSlashCommands = true;
    return 1;
  }
  return 0;
}

export function hasClaudePinningFlags(state: ClaudePinningParseState): boolean {
  return (
    state.claudeSettingsPath !== undefined ||
    state.claudeSettingSources !== undefined ||
    state.claudeDisableSlashCommands
  );
}

export function claudePinningFields(state: ClaudePinningParseState): {
  readonly claudeSettingsPath?: string;
  readonly claudeSettingSources?: string;
  readonly claudeDisableSlashCommands?: boolean;
} {
  return {
    ...(state.claudeSettingsPath !== undefined ? { claudeSettingsPath: state.claudeSettingsPath } : {}),
    ...(state.claudeSettingSources !== undefined ? { claudeSettingSources: state.claudeSettingSources } : {}),
    ...(state.claudeDisableSlashCommands ? { claudeDisableSlashCommands: true } : {})
  };
}

/** Fail-closed check ensuring a pinned `--claude-settings` path is an existing non-symlink regular file. */
export function assertClaudeSettingsFileSync(settingsPath: string | undefined): void {
  if (settingsPath === undefined) return;
  if (!isSafeClaudeSettingsPath(settingsPath)) {
    throw new Error('ACP_BRIDGE_INVALID_CLAUDE_SETTINGS_PATH');
  }
  const st = fs.lstatSync(settingsPath);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error('ACP_BRIDGE_CLAUDE_SETTINGS_NOT_REGULAR_FILE');
  }
}

export function appendClaudePinningArgs(
  args: string[],
  config: {
    readonly claudeSettingsPath?: string;
    readonly claudeSettingSources?: string;
    readonly claudeDisableSlashCommands?: boolean;
  }
): void {
  if (config.claudeSettingsPath !== undefined) {
    if (!isSafeClaudeSettingsPath(config.claudeSettingsPath)) {
      throw new Error('ACP_BRIDGE_INVALID_CLAUDE_SETTINGS_PATH');
    }
    args.push('--settings', config.claudeSettingsPath);
  }
  if (config.claudeSettingSources !== undefined) {
    if (!isNonEmptyString(config.claudeSettingSources) || !isValidClaudeSettingSources(config.claudeSettingSources)) {
      throw new Error('ACP_BRIDGE_INVALID_CLAUDE_SETTING_SOURCES');
    }
    args.push('--setting-sources', config.claudeSettingSources);
  }
  if (config.claudeDisableSlashCommands === true) args.push('--disable-slash-commands');
}

/** L030: true when a Claude assistant row belongs to a nested subagent (`parent_tool_use_id` non-null/non-empty). */
export function isSubagentAssistantRecord(record: Record<string, unknown>): boolean {
  const parentId = record['parent_tool_use_id'];
  return parentId !== undefined && parentId !== null && parentId !== '';
}

/** H28: emit Claude `result` text only when non-empty and not an exact duplicate of the last main-agent assistant text. */
export function shouldEmitClaudeResultText(
  resultText: unknown,
  lastMainAssistantText: string | null
): resultText is string {
  return typeof resultText === 'string' && resultText.length > 0 && resultText !== lastMainAssistantText;
}

/** Parse and validate Claude `result.stop_reason` onto closed ACP stop reasons. */
export function parseClaudeResultStopReason(
  rawStopReason: unknown
):
  | { readonly ok: true; readonly stopReason: 'end_turn' | 'max_tokens' | 'refusal' }
  | { readonly ok: false; readonly message: string } {
  if (rawStopReason === undefined || rawStopReason === null || rawStopReason === 'end_turn') {
    return { ok: true, stopReason: 'end_turn' };
  }
  if (rawStopReason === 'max_tokens') return { ok: true, stopReason: 'max_tokens' };
  if (rawStopReason === 'refusal') return { ok: true, stopReason: 'refusal' };
  return {
    ok: false,
    message: truncateErrorMessage(`claude reported unsupported stop_reason: ${String(rawStopReason)}`)
  };
}

/** Build a bounded `tool_call_update` payload for one Claude `tool_result` block. */
export function buildClaudeToolResultUpdate(
  block: Record<string, unknown>,
  toolCallId: string
): Record<string, unknown> {
  const isErr = block['is_error'] === true;
  const rawContent = block['content'];
  const fullText = typeof rawContent === 'string' ? rawContent : isErr ? 'failed' : 'completed';
  return {
    sessionUpdate: 'tool_call_update',
    toolCallId,
    status: isErr ? 'failed' : 'completed',
    content: [{ type: 'content', content: { type: 'text', text: truncateTextForJsonFrame(fullText) } }]
  };
}

/**
 * L160: build an attempt-attributable `usage_update` payload carrying a deterministic per-turn
 * `eventId` so bridge usage observations link cleanly to their admitted attempt without leaving
 * unattributed rows.
 */
export function buildBridgeUsageUpdatePayload(
  backend: 'claude' | 'codex',
  record: Record<string, unknown>,
  contextWindowTokens: number,
  eventId: string
): Record<string, unknown> | null {
  const usage = isRecord(record['usage']) ? record['usage'] : null;
  const billableTokens =
    usage !== null
      ? parseStrictBillableTokens(
          backend === 'claude'
            ? {
                inputTokens: usage['input_tokens'],
                outputTokens: usage['output_tokens'],
                cacheCreationInputTokens: usage['cache_creation_input_tokens'],
                cacheReadInputTokens: usage['cache_read_input_tokens']
              }
            : {
                inputTokens: usage['input_tokens'],
                outputTokens: usage['output_tokens'],
                cacheCreationInputTokens: usage['cache_write_input_tokens'],
                cacheReadInputTokens: usage['cached_input_tokens']
              }
        )
      : undefined;
  const formattedCost = backend === 'claude' ? formatBridgeCostAmount(record['total_cost_usd']) : undefined;
  const cost = formattedCost !== undefined ? { amount: formattedCost, currency: 'USD' } : undefined;
  if (billableTokens === undefined && cost === undefined) {
    return null;
  }
  return {
    sessionUpdate: 'usage_update',
    eventId,
    used: safeUsedTokens(billableTokens),
    size: contextWindowTokens,
    ...(cost !== undefined ? { cost } : {}),
    ...(billableTokens !== undefined ? { _meta: { billableTokens } } : {})
  };
}

