/**
 * Pure RFC-compliant IPv4/IPv6 parsing helpers shared across network containment
 * and telemetry transport filters. Zero `vscode` imports (docs/hard-rules.md rule 13).
 */

export type Ipv4Octets = readonly [number, number, number, number];
export type Ipv6Groups = readonly [number, number, number, number, number, number, number, number];

/** Parse a strict canonical dotted-quad IPv4 literal (`0`–`255`, no leading zeros). */
export function parseIpv4Octets(ip: string): Ipv4Octets | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    nums.push(n);
  }
  const a = nums.at(0);
  const b = nums.at(1);
  const c = nums.at(2);
  const d = nums.at(3);
  if (a === undefined || b === undefined || c === undefined || d === undefined) return null;
  return [a, b, c, d];
}

/** Expand an IPv6 literal (with optional `%zone`, `::` compression, or trailing IPv4) into 8 16-bit groups. */
export function expandIpv6Groups(raw: string): Ipv6Groups | null {
  const withoutZone = raw.split('%').at(0) ?? raw;
  const lower = withoutZone.toLowerCase();
  const doubleColon = lower.indexOf('::');
  if (doubleColon !== -1 && lower.indexOf('::', doubleColon + 2) !== -1) return null;

  const parseSide = (segment: string): number[] | null => {
    if (segment.length === 0) return [];
    const tokens = segment.split(':');
    const out: number[] = [];
    for (let idx = 0; idx < tokens.length; idx += 1) {
      const tok = tokens.at(idx) ?? '';
      if (tok.includes('.')) {
        if (idx !== tokens.length - 1) return null;
        const v4 = parseIpv4Octets(tok);
        if (v4 === null) return null;
        out.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
        out.push(Number.parseInt(tok, 16));
      }
    }
    return out;
  };

  let groups: number[] | null;
  if (doubleColon === -1) {
    groups = parseSide(lower);
    if (groups === null || groups.length !== 8) return null;
  } else {
    const left = parseSide(lower.slice(0, doubleColon));
    const right = parseSide(lower.slice(doubleColon + 2));
    if (left === null || right === null) return null;
    const missing = 8 - left.length - right.length;
    if (missing < 1) return null;
    groups = [...left, ...new Array<number>(missing).fill(0), ...right];
  }
  const g0 = groups.at(0);
  const g1 = groups.at(1);
  const g2 = groups.at(2);
  const g3 = groups.at(3);
  const g4 = groups.at(4);
  const g5 = groups.at(5);
  const g6 = groups.at(6);
  const g7 = groups.at(7);
  if (
    g0 === undefined ||
    g1 === undefined ||
    g2 === undefined ||
    g3 === undefined ||
    g4 === undefined ||
    g5 === undefined ||
    g6 === undefined ||
    g7 === undefined
  ) {
    return null;
  }
  return [g0, g1, g2, g3, g4, g5, g6, g7];
}

/**
 * Extract embedded IPv4 octets from IPv4-mapped (`::ffff:0:0/96`), IPv4-translated
 * (`::ffff:0:0:0/96`), or deprecated IPv4-compatible (`::/96`, excluding `::` and `::1`)
 * expanded IPv6 groups.
 */
export function extractEmbeddedIpv4FromIpv6Groups(groups: Ipv6Groups): Ipv4Octets | null {
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups;
  const zero0to3 = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0;
  const isMapped = zero0to3 && g4 === 0 && g5 === 0xffff;
  const isTranslated = zero0to3 && g4 === 0xffff && g5 === 0;
  const isCompat = zero0to3 && g4 === 0 && g5 === 0 && (g6 !== 0 || g7 > 1);
  if (!isMapped && !isTranslated && !isCompat) return null;
  return [g6 >> 8, g6 & 0xff, g7 >> 8, g7 & 0xff];
}
