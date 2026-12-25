// FR-R9-01 — host-pinned Claude CLI `--settings` JSON generator (`0o600` inside read-only `controlDir`).
//
// Disables repository/plugin hooks (`disableAllHooks: true`) and auto-enabled project MCP
// servers (`enableAllProjectMcpServers: false`), and mirrors withheld Phase capabilities
// and read-only `sideEffects` into explicit `permissions.deny` rules alongside sensitive
// credential globs (both `~/` and absolute `realHomeDir` forms). Paired with `--setting-sources user`
// under an empty per-Run scratch `HOME` (with scratch `.claude/settings*.json` write-denied in Seatbelt)
// so repository or child-planted settings files cannot widen bounds.
import { randomUUID } from 'node:crypto';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import type { SandboxWriteProfile } from '../../contracts/os-sandbox';
import { grants, type DeclaredCapabilitySet } from '../../contracts/phase-capabilities';
import { resolveContainedLink } from '../../lib/path-containment';
import { openWithinRoot } from '../../lib/safe-open';

export interface PinnedClaudeSettingsInput {
  readonly writeProfile: SandboxWriteProfile;
  readonly capabilities?: DeclaredCapabilitySet;
  /** Optional real operator home directory used to emit absolute credential deny globs. */
  readonly realHomeDir?: string;
  /** When true on `read-only`, omit blanket `Write` deny because Seatbelt restricts writes to authorized sidecar literals. */
  readonly hasAuthorizedSidecarWrite?: boolean;
  /** Additional tool/path deny rules (e.g. synthetic credential fixtures in tests). */
  readonly extraDenyRules?: readonly string[];
}

export interface PinnedClaudeSettingsDocument {
  readonly disableAllHooks: true;
  readonly enableAllProjectMcpServers: false;
  readonly permissions: {
    readonly allow: readonly [];
    readonly deny: readonly string[];
  };
}

const CREDENTIAL_REL_SUBPATHS: readonly string[] = Object.freeze([
  '.ssh',
  '.aws',
  '.gnupg',
  '.kube',
  '.docker'
]);

export function buildPinnedClaudeSettings(
  input: PinnedClaudeSettingsInput
): PinnedClaudeSettingsDocument {
  const deny = new Set<string>();
  for (const rel of CREDENTIAL_REL_SUBPATHS) {
    deny.add(`Read(~/${rel}/**)`);
    if (input.realHomeDir !== undefined && path.isAbsolute(input.realHomeDir)) {
      // L033: Claude Code treats single-leading-slash paths as settings-relative; `//` anchors to filesystem root.
      const stripped = input.realHomeDir.replace(/^\/+/, '').replace(/\/+$/, '');
      if (stripped.length > 0) {
        deny.add(`Read(//${stripped}/${rel}/**)`);
      }
    }
  }
  const caps = input.capabilities;

  if (caps !== undefined) {
    if (!grants(caps, 'process-spawn')) {
      deny.add('Bash');
    }
    if (!grants(caps, 'network')) {
      deny.add('WebFetch');
      deny.add('WebSearch');
    }
    if (!grants(caps, 'workspace-write')) {
      deny.add('Edit');
      deny.add('MultiEdit');
      if (input.hasAuthorizedSidecarWrite !== true) {
        deny.add('Write');
      }
      deny.add('NotebookEdit');
    }
  }

  if (input.writeProfile === 'read-only') {
    deny.add('Edit');
    deny.add('MultiEdit');
    deny.add('NotebookEdit');
    if (input.hasAuthorizedSidecarWrite !== true) {
      deny.add('Write');
    }
  }

  if (input.writeProfile !== 'git-write') {
    deny.add('Edit(.git/**)');
    deny.add('MultiEdit(.git/**)');
    deny.add('Write(.git/**)');
  }

  for (const rule of input.extraDenyRules ?? []) {
    if (rule.trim().length > 0) {
      deny.add(rule.trim());
    }
  }

  return Object.freeze({
    disableAllHooks: true,
    enableAllProjectMcpServers: false,
    permissions: Object.freeze({
      allow: Object.freeze([] as const),
      deny: Object.freeze([...deny].sort((a, b) => a.localeCompare(b)))
    })
  });
}

/**
 * Write a pinned Claude settings JSON file inside `controlDir` with owner-only `0o600` mode
 * using `openWithinRoot` (`O_NOFOLLOW`, Hard Rule 69 compliant). Cleans up any partial file on error.
 */
export async function writePinnedClaudeSettingsFile(
  controlDir: string,
  document: PinnedClaudeSettingsDocument
): Promise<string> {
  const fileName = `claude-settings-${randomUUID()}.json`;
  const targetPath = path.join(controlDir, fileName);
  const opened = await openWithinRoot(controlDir, [fileName], {
    flags: 'wx',
    createDirs: false,
    fileMode: 0o600
  });
  if (opened.outcome === 'refused') {
    throw new Error(`Unable to write pinned Claude settings file (${opened.reason}).`);
  }
  try {
    await opened.handle.writeFile(`${JSON.stringify(document, null, 2)}\n`, 'utf8');
  } catch (err) {
    try {
      await opened.handle.close();
    } catch {
      // Ignore close error before removing partial settings file.
    }
    const verdict = await resolveContainedLink(targetPath, [controlDir]);
    if (verdict.outcome === 'contained') {
      try {
        await fsp.unlink(verdict.resolved);
      } catch {
        // Best-effort rollback of partial settings file.
      }
    }
    throw err;
  }
  try {
    await opened.handle.close();
  } catch {
    // Ignore close error after verified write so caller receives the written path.
  }
  return targetPath;
}
