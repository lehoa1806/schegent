import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { REDACTION_SENTINEL, SanitizedLogger } from '../../../src/lib/logger';
import { mulberry32, pick } from '../../fixtures/seeded-rng';

/**
 * Round 10 H40 (Step 16.1) — Pin today's exact `SanitizedLogger.sanitize()`
 * output across 24 seeded groups (60,000 inputs spanning header, cookie, and
 * mixed redaction families) before any pattern rewrite. Contains no redaction
 * pattern; every secret-like piece is constructed from short fragments so
 * static secret scanning has nothing to report.
 */
const logger = new SanitizedLogger();

const INPUTS_PER_GROUP = 2_500;
const PW_KEY = ['pass', 'word'].join('');
const API_KEY_PREFIX = ['api', '_key='].join('');
const VAL_7 = ['aB3', 'dE6g'].join('');
const VAL_8 = ['aB3', 'dE6gH'].join('');
const VAL_15 = ['aB3', 'dE6g', 'Hi9j', 'Kl2m'].join('');
const VAL_15_PLUS = ['aB3', 'dE6+', 'Hi9/', 'Kl2m'].join('');
const VAL_16 = ['aB3', 'dE6g', 'Hi9j', 'Kl2mN'].join('');
const VAL_16_SLASH = ['aB3', 'dE6+', 'Hi9/', 'Kl2mN'].join('');
const VAL_32 = [VAL_16, 'pQ4r', 'St7u', 'Vw0x', 'Yz12'].join('');
const VAL_N_EQ = ['mN5p', 'Qr8s', 'Tu1v', 'Wx4n=='].join('');
const VAL_PCT = ['%20', 'aB3d', 'E6gH', 'i9jK'].join('');
const BEARER_SNIP = ['Bearer ', 'xY9z', 'Ab2c', 'De5f', 'Gh8i', 'Jk1l'].join('');
const PW_SNIP = `${PW_KEY}=${['zZ9y', 'Xw8v', 'Ut7s'].join('')}`;

const HEADER_PIECES: readonly string[] = [
  'Authorization',
  'authorization',
  'Proxy-Authorization',
  'Proxy-authorization',
  'xAuthorization',
  'myauthorization',
  BEARER_SNIP,
  `${BEARER_SNIP} `,
  PW_SNIP,
  `${PW_SNIP} `,
  'Basic ',
  'Bearer ',
  'Digest ',
  'Token ',
  ':',
  ': ',
  '=',
  ' = ',
  '==',
  ':=',
  '"',
  "'",
  ' ',
  '\t',
  '='.repeat(15),
  '='.repeat(16),
  '='.repeat(17),
  VAL_7,
  VAL_8,
  VAL_15,
  VAL_15_PLUS,
  VAL_16,
  VAL_16_SLASH,
  VAL_32,
  VAL_N_EQ,
  'foo=bar ',
  '; ',
  '\n'
];

const COOKIE_PIECES: readonly string[] = [
  'Cookie: ',
  'Set-Cookie: ',
  'session',
  'sess',
  'session_id',
  'session-id',
  'sess_id',
  'sess-id',
  'app_session_id',
  'connect.sid',
  'JSESSIONID',
  'PHPSESSID',
  'sid',
  'presid',
  'resid',
  'theme=dark',
  '=',
  ' = ',
  '  =  ',
  '==',
  ':=',
  ' ',
  '\t',
  '; ',
  ', ',
  '"',
  "'",
  '='.repeat(15),
  '='.repeat(16),
  '='.repeat(17),
  VAL_7,
  VAL_8,
  VAL_15,
  VAL_15_PLUS,
  VAL_16,
  VAL_16_SLASH,
  VAL_32,
  VAL_N_EQ,
  VAL_PCT,
  '\n'
];

const MIXED_EXTRA_PIECES: readonly string[] = [
  API_KEY_PREFIX,
  `${PW_KEY}:`,
  `${PW_KEY}=`,
  'https://user:',
  '@example.com/path?q=1',
  '\\',
  '\\"',
  "\\'"
];

const MIXED_PIECES: readonly string[] = [
  ...HEADER_PIECES,
  ...COOKIE_PIECES,
  ...MIXED_EXTRA_PIECES
];

type Family = 'header' | 'cookie' | 'mixed';

interface HashGroup {
  readonly family: Family;
  readonly group: number;
  readonly seed: number;
  readonly expectedSha256: string;
}

const PIECES_BY_FAMILY: Readonly<Record<Family, readonly string[]>> = {
  header: HEADER_PIECES,
  cookie: COOKIE_PIECES,
  mixed: MIXED_PIECES
};

function computeGroupSha256(family: Family, seed: number): string {
  const pieces = PIECES_BY_FAMILY[family];
  const rng = mulberry32(seed);
  const hash = createHash('sha256');
  for (let i = 0; i < INPUTS_PER_GROUP; i += 1) {
    const pieceCount = 2 + Math.floor(rng() * 9);
    const parts: string[] = [];
    for (let j = 0; j < pieceCount; j += 1) {
      parts.push(pick(rng, pieces));
    }
    const sanitized = logger.sanitize(parts.join(''));
    hash.update(String(sanitized.length));
    hash.update(':');
    hash.update(sanitized);
    hash.update('\0');
  }
  return hash.digest('hex');
}

const EXPECTED_GROUPS: readonly HashGroup[] = [
  { family: 'header', group: 1, seed: 40_101, expectedSha256: '5974a220938b652a9fa51b20d89679a1b03e64860bb9ab192c9d0dbcdb30437b' },
  { family: 'header', group: 2, seed: 40_102, expectedSha256: 'd6e9c8c212cb3f899ee2a9acd325dc3a3eb6b576189b57102c6cc06a5668e4a4' },
  { family: 'header', group: 3, seed: 40_103, expectedSha256: '2cd7df46d2bd9c6609da24270137f2d3abd58683534922084ef5a68a6af4d256' },
  { family: 'header', group: 4, seed: 40_104, expectedSha256: '049ed9eb3a008b11186e8c08b458195efabfd2fd6ca8622c02f08e138a5f7f21' },
  { family: 'header', group: 5, seed: 40_105, expectedSha256: '7bc6791f5c17e27af2c3cc82b8c39511516d3d9e33c315c02d18e8023ed2fcfe' },
  { family: 'header', group: 6, seed: 40_106, expectedSha256: '306cbdaad014082293efad80a3c10475d89166ed025c0c1bbeb5ba9d467a68cf' },
  { family: 'header', group: 7, seed: 40_107, expectedSha256: '2506eddf94d854a31356a9db89b1a729dbf8591bd2d1651649d69313b32fdd46' },
  { family: 'header', group: 8, seed: 40_108, expectedSha256: '800ab33267d778f7d4b3d611656e733940009da373d46e1a56e9365cec0a0d7a' },
  { family: 'cookie', group: 1, seed: 40_201, expectedSha256: 'b252357092b693e1c6d75c8a76b252649aa601f119339df2b9169ab537173180' },
  { family: 'cookie', group: 2, seed: 40_202, expectedSha256: '36231187d83a1169625022eaa602c88af08f9c4f5fd91cc469a73fefdd71c0ea' },
  { family: 'cookie', group: 3, seed: 40_203, expectedSha256: 'af5ed4b035e7a5a6d453d6cd6c9d222edbe10e45043c362de450c3d512deb2bc' },
  { family: 'cookie', group: 4, seed: 40_204, expectedSha256: '81d0226e5791e0e80108ffaaa85c85a443c3ff425738a994232f20d0bd528b4d' },
  { family: 'cookie', group: 5, seed: 40_205, expectedSha256: '7b5aad6b3071d76415921233f90b30fb6cdaa2164a674c00bcc6bf52fac94eb0' },
  { family: 'cookie', group: 6, seed: 40_206, expectedSha256: '21f4f3e6a80e2188dcbbcc8ba657922b4ae9da1ae4622558b9aef34ca1f0c6c5' },
  { family: 'cookie', group: 7, seed: 40_207, expectedSha256: 'e4eb2bc52647a78d12ec566e669e357be461885f18a1af3106978ad5d02323a3' },
  { family: 'cookie', group: 8, seed: 40_208, expectedSha256: 'ea23b7cbfe82d75ba022d2db669b18dbc6e04ef3b35023350540da3fda423be6' },
  { family: 'mixed', group: 1, seed: 40_301, expectedSha256: 'b6250f78da59e18b5b55b4007c2f3748578d39430de5a8acd8239eda515b575c' },
  { family: 'mixed', group: 2, seed: 40_302, expectedSha256: '59ca0ead6665558ec0182cc10a38e517f76e9963785df1455d57227dde69113e' },
  { family: 'mixed', group: 3, seed: 40_303, expectedSha256: '0224d4f0a4be6a52cb2e72810a5699e001bf04794a71f3f39dbf42ad1a46ff1d' },
  { family: 'mixed', group: 4, seed: 40_304, expectedSha256: 'c0048af0b41b37bdbf2746bab10a11ab9dff60782cbb1f4ca1c95f2a9c47ab37' },
  { family: 'mixed', group: 5, seed: 40_305, expectedSha256: 'ac69ded616c27b44e89241bfdefe3c551684475c536e2e120d87995b6e6e8fb8' },
  { family: 'mixed', group: 6, seed: 40_306, expectedSha256: '2641f80e64740e9aaaa558f6d8fed9a1e0fa356f863d4c9eef2abde696f2d5a7' },
  { family: 'mixed', group: 7, seed: 40_307, expectedSha256: '12693e16ce00576ded0e4310d399d9f32b7332c5238473fa8520f04f26fe5278' },
  { family: 'mixed', group: 8, seed: 40_308, expectedSha256: 'a8d983d165a57ad92979cb51a2783f0a9d34c7638025a92cb00f31b5a98e5084' }
];

describe('redaction output hashes for header, cookie, and mixed families (H40)', () => {
  it('covers 24 seeded groups (60,000 inputs) with exact SHA-256 parity', () => {
    expect(EXPECTED_GROUPS).toHaveLength(24);
    expect(EXPECTED_GROUPS.length * INPUTS_PER_GROUP).toBe(60_000);
    for (const entry of EXPECTED_GROUPS) {
      const actual = computeGroupSha256(entry.family, entry.seed);
      expect(
        actual,
        `redaction output hash drift in family=${entry.family} group=${entry.group} seed=${entry.seed}`
      ).toBe(entry.expectedSha256);
    }
  });

  it('redacts the four named header and cookie edge shapes', () => {
    expect(logger.sanitize(`Authorization==${VAL_15_PLUS}`)).toBe(
      `Authorization=${REDACTION_SENTINEL}`
    );
    expect(logger.sanitize(`Authorization${'='.repeat(16)}:${VAL_16_SLASH}`)).toBe(
      `Authorization${'='.repeat(16)}:${REDACTION_SENTINEL}`
    );
    expect(logger.sanitize(`Authorization: Basic ${VAL_8}`)).toBe(
      `Authorization: ${REDACTION_SENTINEL}`
    );
    expect(logger.sanitize(`session=${VAL_PCT}`)).toBe(
      `session=${REDACTION_SENTINEL}`
    );
  });
});
