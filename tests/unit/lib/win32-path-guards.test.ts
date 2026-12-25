import { describe, expect, it } from 'vitest';
import {
  hasForbiddenVerbatimWin32Rest,
  hasUnsafeWin32TrailingSegment,
  hasWin32AdsColonInSegments,
  isUnsafeWin32TrailingDotOrSpaceSegment,
  isValidWin32UncHostAndShare,
  isWin32DrivelessRootRelative,
  normalizeWin32Namespace,
  stripWin32TrailingDotsAndSpaces
} from '../../../src/lib/win32-path-guards';

describe('M060 — Win32 protected-path guards (cross-platform win32Mode=true)', () => {
  it('validates UNC host and share names against special segments, colons, and trailing dots/spaces', () => {
    expect(isValidWin32UncHostAndShare('fileserver', 'workspace')).toBe(true);
    expect(isValidWin32UncHostAndShare('srv-01.corp', 'share$')).toBe(true);

    const invalidPairs: ReadonlyArray<readonly [string, string]> = [
      ['', 'share'],
      ['srv', ''],
      ['.', 'share'],
      ['..', 'share'],
      ['?', 'share'],
      ['srv', '.'],
      ['srv', '..'],
      ['srv', '?'],
      ['srv:445', 'share'],
      ['srv', 'share:stream'],
      ['srv.', 'share'],
      ['srv ', 'share'],
      ['srv', 'share.'],
      ['srv', 'share ']
    ];
    for (const [server, share] of invalidPairs) {
      expect(isValidWin32UncHostAndShare(server, share), `${server}/${share}`).toBe(false);
    }
  });

  it('rejects forward slashes and dot traversal segments in verbatim Win32 tails', () => {
    expect(hasForbiddenVerbatimWin32Rest('repo\\src\\index.ts')).toBe(false);
    expect(hasForbiddenVerbatimWin32Rest('.env')).toBe(false);
    expect(hasForbiddenVerbatimWin32Rest('')).toBe(false);

    expect(hasForbiddenVerbatimWin32Rest('repo/src/index.ts')).toBe(true);
    expect(hasForbiddenVerbatimWin32Rest('repo\\..\\secret')).toBe(true);
    expect(hasForbiddenVerbatimWin32Rest('repo\\.\\file')).toBe(true);
    expect(hasForbiddenVerbatimWin32Rest('..')).toBe(true);
    expect(hasForbiddenVerbatimWin32Rest('.')).toBe(true);
  });

  it('normalizes valid verbatim/plain Win32 paths and fails closed on device namespaces and malformed UNC', () => {
    // Non-win32 mode passes paths through unchanged.
    expect(normalizeWin32Namespace('\\\\.\\PhysicalDrive0', false)).toEqual({
      ok: true,
      normalized: '\\\\.\\PhysicalDrive0'
    });

    const validCases: ReadonlyArray<readonly [string, string]> = [
      ['C:\\ws\\src\\app.ts', 'C:\\ws\\src\\app.ts'],
      ['\\\\?\\C:\\ws\\src\\app.ts', 'C:\\ws\\src\\app.ts'],
      ['\\\\?\\D:\\', 'D:\\'],
      ['\\\\?\\UNC\\srv\\share\\ws\\.env', '\\\\srv\\share\\ws\\.env'],
      ['\\\\?\\unc\\srv\\share', '\\\\srv\\share\\'],
      ['\\\\srv\\share\\ws\\file.txt', '\\\\srv\\share\\ws\\file.txt'],
      ['//srv/share/ws/file.txt', '//srv/share/ws/file.txt']
    ];
    for (const [raw, expected] of validCases) {
      expect(normalizeWin32Namespace(raw, true), raw).toEqual({ ok: true, normalized: expected });
    }

    const rejectedCases: readonly string[] = [
      '\\\\.\\PhysicalDrive0',
      '\\\\.\\GLOBALROOT\\Device\\HarddiskVolume1',
      '//./C:/ws/.env',
      '//?/C:/ws/.env',
      '\\\\?/C:/ws/.env',
      '\\\\?\\C:\\ws/slash',
      '\\\\?\\C:\\ws\\..\\secret',
      '\\\\?\\C:\\ws\\.\\file',
      '\\\\?\\UNC\\srv\\share\\..\\escape',
      '\\\\?\\UNC\\srv\\share\\a/b',
      '\\\\?\\UNC\\..\\share\\file',
      '\\\\?\\UNC\\srv.\\share\\file',
      '\\\\?\\GLOBALROOT\\foo',
      '\\\\onlyserver',
      '//srv/share.',
      '\\\\.\\',
      '//?'
    ];
    for (const raw of rejectedCases) {
      expect(normalizeWin32Namespace(raw, true), raw).toEqual({ ok: false });
    }
  });

  it('detects Win32 driveless root-relative paths only in win32 mode', () => {
    expect(isWin32DrivelessRootRelative('\\Windows\\System32', false)).toBe(false);
    expect(isWin32DrivelessRootRelative('\\Windows\\System32', true)).toBe(true);
    expect(isWin32DrivelessRootRelative('/ws/.env', true)).toBe(true);
    expect(isWin32DrivelessRootRelative('\\\\srv\\share\\file', true)).toBe(false);
    expect(isWin32DrivelessRootRelative('//srv/share/file', true)).toBe(false);
    expect(isWin32DrivelessRootRelative('C:\\ws\\file', true)).toBe(false);
    expect(isWin32DrivelessRootRelative('relative\\file', true)).toBe(false);
  });

  it('strips and detects unsafe trailing dots and spaces while preserving dot navigation segments', () => {
    expect(stripWin32TrailingDotsAndSpaces('.')).toBe('.');
    expect(stripWin32TrailingDotsAndSpaces('..')).toBe('..');
    expect(stripWin32TrailingDotsAndSpaces('.env. .')).toBe('.env');
    expect(stripWin32TrailingDotsAndSpaces('.ssh   ')).toBe('.ssh');
    expect(stripWin32TrailingDotsAndSpaces('normal.txt')).toBe('normal.txt');

    expect(isUnsafeWin32TrailingDotOrSpaceSegment('.env.', false)).toBe(false);
    expect(isUnsafeWin32TrailingDotOrSpaceSegment('.', true)).toBe(false);
    expect(isUnsafeWin32TrailingDotOrSpaceSegment('..', true)).toBe(false);
    expect(isUnsafeWin32TrailingDotOrSpaceSegment('.env.', true)).toBe(true);
    expect(isUnsafeWin32TrailingDotOrSpaceSegment('.env ', true)).toBe(true);
    expect(isUnsafeWin32TrailingDotOrSpaceSegment('plain.txt', true)).toBe(false);

    expect(hasUnsafeWin32TrailingSegment('C:\\ws\\.env.', false)).toBe(false);
    expect(hasUnsafeWin32TrailingSegment('C:\\ws\\.env.', true)).toBe(true);
    expect(hasUnsafeWin32TrailingSegment('C:\\ws\\.schegent \\audit.log', true)).toBe(true);
    expect(hasUnsafeWin32TrailingSegment('C:\\ws\\..\\src\\index.ts', true)).toBe(false);
  });

  it('detects Alternate Data Stream colons in drive, UNC, and verbatim paths and fails closed on invalid namespaces', () => {
    expect(hasWin32AdsColonInSegments('C:\\ws\\file.txt:stream', false)).toBe(false);

    expect(hasWin32AdsColonInSegments('C:\\ws\\src\\index.ts', true)).toBe(false);
    expect(hasWin32AdsColonInSegments('\\\\?\\C:\\ws\\src\\index.ts', true)).toBe(false);
    expect(hasWin32AdsColonInSegments('\\\\srv\\share\\ws\\index.ts', true)).toBe(false);
    expect(hasWin32AdsColonInSegments('\\\\?\\UNC\\srv\\share\\ws\\index.ts', true)).toBe(false);

    expect(hasWin32AdsColonInSegments('C:\\ws\\.env:$DATA', true)).toBe(true);
    expect(hasWin32AdsColonInSegments('\\\\?\\C:\\ws\\.env:hidden', true)).toBe(true);
    expect(hasWin32AdsColonInSegments('\\\\srv\\share\\ws\\file.txt:ads', true)).toBe(true);
    expect(hasWin32AdsColonInSegments('\\\\?\\UNC\\srv\\share\\ws\\file:ads', true)).toBe(true);
    expect(hasWin32AdsColonInSegments('relative:stream', true)).toBe(true);
    // Unparseable device namespaces fail closed as unsafe.
    expect(hasWin32AdsColonInSegments('\\\\.\\PhysicalDrive0', true)).toBe(true);
  });
});
