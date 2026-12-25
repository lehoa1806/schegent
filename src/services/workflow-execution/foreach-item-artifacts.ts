/**
 * Round 10 M100 / L025 — Protected JSON artifact persistence under
 * `.schegent/foreach-results/` (owner-only 0700 dirs, 0600 files via
 * `openWithinRoot`, Hard Rule compliant). Zero `vscode` imports.
 */

import { createHash } from 'node:crypto';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import type { ResolvedPortValue } from '../../contracts/run-request';
import { openWithinRoot } from '../../lib/safe-open';

export async function writeProtectedJsonArtifact(
  workspaceRoot: string,
  subdir: string,
  leafId: string,
  rawText: string
): Promise<string | undefined> {
  try {
    const canonicalRoot = await fsp.realpath(path.resolve(workspaceRoot));
    const segments = ['.schegent', subdir, `${leafId}.json`];
    const opened = await openWithinRoot(canonicalRoot, segments, {
      flags: 'w',
      createDirs: true,
      dirMode: 0o700,
      fileMode: 0o600
    });
    if (opened.outcome === 'refused') return undefined;
    try {
      await opened.handle.writeFile(rawText, 'utf8');
      return segments.join('/');
    } finally {
      await opened.handle.close().catch(() => undefined);
    }
  } catch {
    return undefined;
  }
}

export interface ForEachItemResultArtifactPayload {
  readonly version: 1;
  readonly itemIndex: number;
  readonly itemKey: string;
  readonly childInvocationId: string;
  readonly outputs: Readonly<Record<string, ResolvedPortValue | string>>;
}

export async function writeForEachItemResultArtifact(input: {
  readonly workspaceRoot: string;
  readonly childInvocationId: string;
  readonly itemIndex: number;
  readonly itemKey: string;
  readonly outputs: Readonly<Record<string, ResolvedPortValue | string>>;
}): Promise<
  | { readonly ok: true; readonly relativePath: string }
  | { readonly ok: false; readonly message: string }
> {
  const digest = createHash('sha256')
    .update(input.childInvocationId, 'utf8')
    .digest('hex')
    .slice(0, 24);
  const leafId = `fe-item-${digest}`;
  const payload: ForEachItemResultArtifactPayload = Object.freeze({
    version: 1,
    itemIndex: input.itemIndex,
    itemKey: input.itemKey,
    childInvocationId: input.childInvocationId,
    outputs: input.outputs
  });
  const written = await writeProtectedJsonArtifact(
    input.workspaceRoot,
    'foreach-results',
    leafId,
    JSON.stringify(payload)
  );
  if (written === undefined) {
    return {
      ok: false,
      message: `Failed to write ForEach item ${input.itemIndex} result artifact under .schegent/foreach-results.`
    };
  }
  return { ok: true, relativePath: written };
}
