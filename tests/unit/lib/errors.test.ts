import { describe, expect, it } from 'vitest';
import { errnoCode } from '../../../src/lib/errors';

describe('errnoCode (Round 10 M082)', () => {
  it('extracts string errno codes from Error instances and plain objects', () => {
    const enoent = Object.assign(new Error('not found'), { code: 'ENOENT' });
    expect(errnoCode(enoent)).toBe('ENOENT');
    expect(errnoCode(enoent, 'unknown')).toBe('ENOENT');

    expect(errnoCode({ code: 'EACCES' })).toBe('EACCES');
    expect(errnoCode({ code: 'EEXIST' }, 'fallback')).toBe('EEXIST');
  });

  it('returns undefined or the supplied fallback for missing, empty, numeric, or non-object inputs', () => {
    const cases: readonly unknown[] = [
      new Error('plain error without code'),
      { code: 42 },
      { code: '' },
      { code: null },
      { code: undefined },
      {},
      null,
      undefined,
      'ENOENT',
      123,
      true
    ];
    for (const value of cases) {
      expect(errnoCode(value)).toBeUndefined();
      expect(errnoCode(value, 'unknown')).toBe('unknown');
      expect(errnoCode(value, 'EUNKNOWN')).toBe('EUNKNOWN');
    }
  });
});
