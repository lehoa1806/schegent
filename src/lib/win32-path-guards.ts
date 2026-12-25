/**
 * Pure Win32 path-guard helpers used by `protected-path-match.ts`.
 *
 * Extracted unchanged into a standalone module so cross-platform unit tests can
 * exercise every Windows namespace, UNC, driveless root-relative, trailing-dot/space,
 * and Alternate Data Stream (ADS) guard directly in `win32Mode = true` from any OS.
 */

const IS_WIN32 = process.platform === 'win32';

export function isValidWin32UncHostAndShare(server: string, share: string): boolean {
  if (
    server.length === 0 ||
    share.length === 0 ||
    server === '.' ||
    server === '..' ||
    server === '?' ||
    share === '.' ||
    share === '..' ||
    share === '?' ||
    server.includes(':') ||
    share.includes(':') ||
    isUnsafeWin32TrailingDotOrSpaceSegment(server, true) ||
    isUnsafeWin32TrailingDotOrSpaceSegment(share, true)
  ) {
    return false;
  }
  return true;
}

export function hasForbiddenVerbatimWin32Rest(rest: string): boolean {
  if (rest.includes('/')) {
    return true;
  }
  return rest.split('\\').some((seg) => seg === '.' || seg === '..');
}

export function normalizeWin32Namespace(
  rawPath: string,
  win32Mode: boolean = IS_WIN32
): { readonly ok: true; readonly normalized: string } | { readonly ok: false } {
  if (!win32Mode) {
    return { ok: true, normalized: rawPath };
  }
  // Only accept exact backslash-only Win32 verbatim extended-length prefixes
  // (`\\?\UNC\...` and `\\?\<drive>:\...`, as emitted by `fs.realpathSync.native`)
  // with zero forward slashes and zero `.` / `..` segments. All `\\.\`, `//./`,
  // `//?/`, and `\\?/` local-device namespaces fail closed so `..` can never
  // traverse into `\??\` / `GLOBALROOT` / raw disk devices.
  const uncExt = /^\\\\\?\\UNC\\([^/\\]+)\\([^/\\]+)(?:\\(.*))?$/i.exec(rawPath);
  if (uncExt !== null) {
    const server = uncExt.at(1);
    const share = uncExt.at(2);
    const rest = uncExt.at(3) ?? '';
    if (
      server === undefined ||
      share === undefined ||
      !isValidWin32UncHostAndShare(server, share) ||
      hasForbiddenVerbatimWin32Rest(rest)
    ) {
      return { ok: false };
    }
    return {
      ok: true,
      normalized: rest.length > 0 ? `\\\\${server}\\${share}\\${rest}` : `\\\\${server}\\${share}\\`
    };
  }
  const driveExt = /^\\\\\?\\([A-Za-z]:)\\(.*)$/.exec(rawPath);
  if (driveExt !== null) {
    const drive = driveExt.at(1);
    const rest = driveExt.at(2) ?? '';
    if (drive === undefined || hasForbiddenVerbatimWin32Rest(rest)) {
      return { ok: false };
    }
    return {
      ok: true,
      normalized: rest.length > 0 ? `${drive}\\${rest}` : `${drive}\\`
    };
  }
  if (/^[/\\]{2}[?.](?:[/\\]|$)/.test(rawPath)) {
    return { ok: false };
  }
  if (/^[/\\]{2}/.test(rawPath)) {
    const plainUnc = /^[/\\]{2}([^/\\]+)[/\\]([^/\\]+)(?:[/\\](.*))?$/.exec(rawPath);
    const server = plainUnc?.at(1);
    const share = plainUnc?.at(2);
    if (
      plainUnc === null ||
      server === undefined ||
      share === undefined ||
      !isValidWin32UncHostAndShare(server, share)
    ) {
      return { ok: false };
    }
  }
  return { ok: true, normalized: rawPath };
}

export function isWin32DrivelessRootRelative(
  rawPath: string,
  win32Mode: boolean = IS_WIN32
): boolean {
  return win32Mode && /^[/\\](?![/\\])/.test(rawPath);
}

export function stripWin32TrailingDotsAndSpaces(segment: string): string {
  if (segment === '.' || segment === '..') return segment;
  return segment.replace(/[. ]+$/, '');
}

export function isUnsafeWin32TrailingDotOrSpaceSegment(
  segment: string,
  win32Mode: boolean = IS_WIN32
): boolean {
  return win32Mode && segment !== '.' && segment !== '..' && /[. ]$/.test(segment);
}

export function hasUnsafeWin32TrailingSegment(
  rawPath: string,
  win32Mode: boolean = IS_WIN32
): boolean {
  if (!win32Mode) return false;
  return rawPath
    .split(/[/\\]+/)
    .some((s) => s.length > 0 && isUnsafeWin32TrailingDotOrSpaceSegment(s, true));
}

export function hasWin32AdsColonInSegments(
  rawPath: string,
  win32Mode: boolean = IS_WIN32
): boolean {
  if (!win32Mode) return false;
  const ns = normalizeWin32Namespace(rawPath, true);
  if (!ns.ok) return true;
  const p = ns.normalized;
  let rest = p;
  const uncMatch = /^[/\\]{2}[^/\\:]+[/\\][^/\\:]+(?:[/\\]|$)/.exec(p);
  if (uncMatch !== null) {
    rest = p.slice(uncMatch[0].length);
  } else {
    const driveMatch = /^[A-Za-z]:[/\\]/.exec(p);
    if (driveMatch !== null) {
      rest = p.slice(driveMatch[0].length);
    }
  }
  return rest.includes(':');
}
