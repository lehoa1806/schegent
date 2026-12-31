/**
 * FR-R6-F13 (FR-009, FR-011, research R4) — `session/request_permission`: validation and a
 * fail-closed answer.
 *
 * The host policy may choose one offered option. With no policy, an `undecided` answer, a choice
 * the agent did not offer, or a policy that throws, the answer is the first `reject_once`
 * option, then the first `reject_always`, then `cancelled`. While a cancellation is in progress
 * every request is answered `cancelled` and the policy is not consulted.
 *
 * Zero `vscode` imports.
 */
import {
  ACP_RUNTIME_LIMITS,
  type AcpPermissionDecision,
  type AcpPermissionOptionKind,
  type AcpPermissionPolicy,
  type AcpPermissionRequest
} from '../../contracts/acp-runtime';
import { isAgentIdentifier, sanitizeAgentDisplayTitle } from './agent-identifier';
import { isPromiseLike, isRecord } from './value-guards';

export type PermissionParams =
  | {
      readonly ok: true;
      readonly sessionId: string;
      readonly toolCallId: string | null;
      readonly toolTitle: string | null;
      readonly toolKind: string | null;
      readonly locations: readonly string[];
      readonly options: AcpPermissionRequest['options'];
    }
  | { readonly ok: false };

export type PermissionAnswer =
  | { readonly outcome: 'selected'; readonly optionId: string }
  | { readonly outcome: 'cancelled' };

const OPTION_KINDS: ReadonlySet<string> = new Set<AcpPermissionOptionKind>([
  'allow_once',
  'allow_always',
  'reject_once',
  'reject_always'
]);
const FALLBACK_ORDER: readonly AcpPermissionOptionKind[] = ['reject_once', 'reject_always'];
const REFUSED: PermissionParams = Object.freeze({ ok: false });
const CANCELLED: PermissionAnswer = Object.freeze({ outcome: 'cancelled' });

function parseOptions(value: unknown): AcpPermissionRequest['options'] | null {
  if (!Array.isArray(value) || value.length > ACP_RUNTIME_LIMITS.maxPermissionOptions) return null;
  const options: { optionId: string; kind: AcpPermissionOptionKind }[] = [];
  for (const option of value as readonly unknown[]) {
    if (!isRecord(option) || !isAgentIdentifier(option['optionId'])) return null;
    const kind = option['kind'];
    if (typeof kind !== 'string' || !OPTION_KINDS.has(kind)) return null;
    options.push({ optionId: option['optionId'], kind: kind as AcpPermissionOptionKind });
  }
  return options;
}

/**
 * FR-R7-17 (`R7-17-05`) — sanitizes an untrusted permission tool title before display, logging,
 * or policy evaluation (ANSI/Cc/Cf/Cs/Zl/Zp stripped, secrets redacted, bounded to 128 chars).
 */
export function formatPermissionTitleForDisplay(raw: unknown): string | null {
  return sanitizeAgentDisplayTitle(raw);
}

/** Returns a permission request whose `toolTitle` is bounded and sanitized for any host boundary. */
export function sanitizePermissionRequest(request: AcpPermissionRequest): AcpPermissionRequest {
  const safeTitle = sanitizeAgentDisplayTitle(request.toolTitle);
  return safeTitle === request.toolTitle ? request : { ...request, toolTitle: safeTitle };
}

const TOOL_KIND_RE = /^[a-z_]{1,32}$/;
const MAX_PERMISSION_LOCATIONS = 64;
const MAX_LOCATION_PATH_CHARS = 4_096;

function parseToolLocations(raw: unknown): readonly string[] | null {
  if (raw === undefined || raw === null) return Object.freeze([]);
  if (!Array.isArray(raw) || raw.length > MAX_PERMISSION_LOCATIONS) return null;
  const out: string[] = [];
  for (const item of raw as readonly unknown[]) {
    if (!isRecord(item)) return null;
    const candidate = item['path'];
    if (
      typeof candidate !== 'string' ||
      candidate.length === 0 ||
      candidate.length > MAX_LOCATION_PATH_CHARS ||
      candidate.includes('\0')
    ) {
      return null;
    }
    out.push(candidate);
  }
  return Object.freeze(out);
}

/** Reads `session/request_permission` params; anything malformed is refused. */
export function parsePermissionParams(params: unknown): PermissionParams {
  if (!isRecord(params) || !isAgentIdentifier(params['sessionId'])) return REFUSED;
  const options = parseOptions(params['options']);
  if (options === null) return REFUSED;
  const toolCall = isRecord(params['toolCall']) ? params['toolCall'] : {};
  const toolCallId = isAgentIdentifier(toolCall['toolCallId']) ? toolCall['toolCallId'] : null;
  const toolTitle = sanitizeAgentDisplayTitle(toolCall['title']);
  const rawKind = toolCall['kind'];
  if (rawKind !== undefined && rawKind !== null && (typeof rawKind !== 'string' || !TOOL_KIND_RE.test(rawKind))) {
    return REFUSED;
  }
  const toolKind = typeof rawKind === 'string' ? rawKind : null;
  const locations = parseToolLocations(toolCall['locations']);
  if (locations === null) return REFUSED;
  return { ok: true, sessionId: params['sessionId'], toolCallId, toolTitle, toolKind, locations, options };
}

function extractOptionId(choice: AcpPermissionDecision): string | null {
  return choice === 'undecided' ? null : choice.optionId;
}

function answerFromChoice(request: AcpPermissionRequest, chosen: string | null): PermissionAnswer {
  if (chosen !== null && request.options.some((option) => option.optionId === chosen)) {
    return { outcome: 'selected', optionId: chosen };
  }
  for (const kind of FALLBACK_ORDER) {
    const fallback = request.options.find((option) => option.kind === kind);
    if (fallback !== undefined) return { outcome: 'selected', optionId: fallback.optionId };
  }
  return CANCELLED;
}

/** The synchronous answer to one permission request (fails closed on an async policy). */
export function decidePermission(
  request: AcpPermissionRequest,
  policy: AcpPermissionPolicy | undefined,
  cancelling: boolean
): PermissionAnswer {
  if (cancelling) return CANCELLED;
  if (policy === undefined) return answerFromChoice(request, null);
  const safeRequest = sanitizePermissionRequest(request);
  try {
    const raw = policy(safeRequest);
    if (isPromiseLike(raw)) return answerFromChoice(safeRequest, null);
    return answerFromChoice(safeRequest, extractOptionId(raw));
  } catch {
    return answerFromChoice(safeRequest, null);
  }
}

/**
 * Evaluates a permission policy that may return synchronously or asynchronously.
 * Keeps a synchronous return on the fast path and returns a Promise only when the policy does;
 * any thrown error or rejected promise fails closed to the rejection fallback.
 */
export function decidePermissionMaybeAsync(
  request: AcpPermissionRequest,
  policy: AcpPermissionPolicy | undefined,
  cancelling: boolean
): PermissionAnswer | Promise<PermissionAnswer> {
  if (cancelling) return CANCELLED;
  if (policy === undefined) return answerFromChoice(request, null);
  const safeRequest = sanitizePermissionRequest(request);
  try {
    const raw = policy(safeRequest);
    if (isPromiseLike<AcpPermissionDecision>(raw)) {
      return Promise.resolve(raw).then(
        (decision) => answerFromChoice(safeRequest, extractOptionId(decision)),
        () => answerFromChoice(safeRequest, null)
      );
    }
    return answerFromChoice(safeRequest, extractOptionId(raw));
  } catch {
    return answerFromChoice(safeRequest, null);
  }
}
