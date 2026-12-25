/**
 * Monotonic local-time archive rotation stamp helper (`Round 10 L190`, reopens `specs/251` R19).
 *
 * Audit archives keep the existing local-time `YYYYMMDD-HHMMSS-mmm-<uuid8>` format (never
 * switching to UTC, which would sort after existing local-time archives east of UTC). When the
 * wall clock moves backwards (e.g., DST fall-back or NTP step), computing the next stamp as
 * `newestArchiveStamp + 1 ms` via pure wall-clock calendar arithmetic guarantees every new
 * archive sorts strictly after all existing archives under `collectChainFiles`.
 *
 * Zero `vscode` imports.
 */
import { AUDIT_LOG_BASENAME } from './audit-chain';

const STAMP_PARTS_RE = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})(?:-(\d{3})-[0-9a-f]{8})?$/;

const pad2 = (n: number): string => String(n).padStart(2, '0');
const pad3 = (n: number): string => String(n).padStart(3, '0');
const pad4 = (n: number): string => String(n).padStart(4, '0');

function daysInMonth(year: number, month: number): number {
  if (month === 2) {
    const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
    return leap ? 29 : 28;
  }
  return month === 4 || month === 6 || month === 9 || month === 11 ? 30 : 31;
}

/** Format a local-time `YYYYMMDD-HHMMSS-mmm` prefix from a `Date`. */
export function formatLocalStampPrefix(d: Date): string {
  return (
    `${pad4(d.getFullYear())}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}` +
    `-${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}` +
    `-${pad3(d.getMilliseconds())}`
  );
}

/** Advance a parsed local-time `YYYYMMDD-HHMMSS-mmm` prefix by exactly +1 ms (DST-proof). */
function incrementLocalStampPrefix(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  ms: number
): string {
  ms += 1;
  if (ms >= 1000) {
    ms = 0;
    second += 1;
    if (second >= 60) {
      second = 0;
      minute += 1;
      if (minute >= 60) {
        minute = 0;
        hour += 1;
        if (hour >= 24) {
          hour = 0;
          day += 1;
          if (day > daysInMonth(year, month)) {
            day = 1;
            month += 1;
            if (month > 12) {
              month = 1;
              year += 1;
            }
          }
        }
      }
    }
  }
  return (
    `${pad4(year)}${pad2(month)}${pad2(day)}` +
    `-${pad2(hour)}${pad2(minute)}${pad2(second)}` +
    `-${pad3(ms)}`
  );
}

/**
 * Produce an archive stamp (`YYYYMMDD-HHMMSS-mmm-<uuid8>`) that sorts strictly after every
 * existing archive name in `existingFileNames`, preserving local-time naming.
 */
export function nextMonotonicRotationStamp(
  now: Date,
  existingFileNames: readonly string[],
  uuid8: string
): string {
  let prefix = formatLocalStampPrefix(now);
  let newestPrefix: string | null = null;
  let newestMatch: RegExpExecArray | null = null;

  const archivePrefix = `${AUDIT_LOG_BASENAME}.`;
  for (const name of existingFileNames) {
    if (!name.startsWith(archivePrefix)) continue;
    const suffix = name.slice(archivePrefix.length);
    const match = STAMP_PARTS_RE.exec(suffix);
    if (match === null) continue;
    const msPart = match[7] ?? '000';
    const candidate = `${match[1]}${match[2]}${match[3]}-${match[4]}${match[5]}${match[6]}-${msPart}`;
    if (newestPrefix === null || candidate > newestPrefix) {
      newestPrefix = candidate;
      newestMatch = match;
    }
  }

  if (newestPrefix !== null && newestMatch !== null && prefix <= newestPrefix) {
    prefix = incrementLocalStampPrefix(
      Number(newestMatch[1]),
      Number(newestMatch[2]),
      Number(newestMatch[3]),
      Number(newestMatch[4]),
      Number(newestMatch[5]),
      Number(newestMatch[6]),
      Number(newestMatch[7] ?? '0')
    );
  }

  return `${prefix}-${uuid8}`;
}
