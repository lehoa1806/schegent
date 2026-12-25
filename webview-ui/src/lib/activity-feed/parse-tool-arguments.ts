// Feature 029 T014 — pure parser that produces an ordered
// ParsedToolArgument[] from a tool-use entry. Prefers the typed
// `body.toolArguments` payload (added in T005); falls back to
// JSON-parsing the legacy `body.toolInput` string when the typed
// payload is absent. On parse failure, returns the raw text so the
// renderer can display it inside a MultiLineCodeBlock.

import { classifyArgValue } from './classify-arg-value';
import type {
  ParseToolArgumentsResult,
  ParsedToolArgument,
  ToolArgumentValue
} from './types';
import type { PhaseLogDisplayEntry } from '../../../../src/services/phase-log/types';

function isPlainObject(v: unknown): v is { [k: string]: ToolArgumentValue } {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/**
 * Matches the host's whole-payload truncation sentinel produced by
 * `phase-log-truncator.ts` (`{ __truncated: true, originalBytes }`).
 */
function isWholePayloadTruncationMarker(
  rec: { [k: string]: ToolArgumentValue }
): boolean {
  if (!Object.hasOwn(rec, '__truncated') || rec['__truncated'] !== true) {
    return false;
  }
  return Object.keys(rec).every((k) => k === '__truncated' || k === 'originalBytes');
}

function recordToArgs(
  rec: { [k: string]: ToolArgumentValue }
): ParsedToolArgument[] {
  const out: ParsedToolArgument[] = [];
  for (const [k, v] of Object.entries(rec)) {
    out.push({
      key: k,
      value: v,
      classification: classifyArgValue(v, k)
    });
  }
  return out;
}

export function parseToolArguments(
  entry: PhaseLogDisplayEntry
): ParseToolArgumentsResult {
  // Path 1 — typed payload from host. The host has already sanitized
  // string leaves and may have replaced the value with one of two
  // sentinels (`__elided` or `__truncated`); when the whole payload is
  // the truncation marker and `toolInput` holds the bounded prefix,
  // fall through to Path 2 so the operator sees real input instead of
  // internal marker keys (M009).
  const typed = entry.body.toolArguments;
  const raw = entry.body.toolInput;
  if (typed !== undefined) {
    if (isPlainObject(typed)) {
      if (!(isWholePayloadTruncationMarker(typed) && raw !== undefined && raw !== '')) {
        return { ok: true, args: recordToArgs(typed) };
      }
    } else {
      // Defensive: should never happen (the host wraps bare strings as
      // `{value: '...'}`), but render as a single-key arg so we don't
      // throw inside a hot render path.
      return {
        ok: true,
        args: [
          {
            key: 'value',
            value: typed,
            classification: classifyArgValue(typed, 'value')
          }
        ]
      };
    }
  }
  // Path 2 — legacy string fallback (and truncated-arguments fallback).
  // Old iteration manifests only emit `toolInput` as a stringified JSON
  // blob; oversized tool calls retain a bounded `toolInput` prefix alongside
  // the truncation marker. Try to parse it; on failure, surface the raw text
  // so the renderer can display the bytes inside a code block.
  if (raw === undefined || raw === '') {
    return { ok: true, args: [] };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, rawText: raw };
  }
  if (isPlainObject(parsed)) {
    return { ok: true, args: recordToArgs(parsed as { [k: string]: ToolArgumentValue }) };
  }
  // The string parsed to something non-object (a bare string, number,
  // array, etc.) — wrap it so the renderer can still display it.
  return {
    ok: true,
    args: [
      {
        key: 'value',
        value: parsed as ToolArgumentValue,
        classification: classifyArgValue(parsed as ToolArgumentValue, 'value')
      }
    ]
  };
}
