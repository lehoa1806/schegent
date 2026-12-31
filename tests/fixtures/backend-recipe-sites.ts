/**
 * FR-R4-F06 (FR-035; research R44; data-model section 8) & FR-R7-06 (BackendDescriptor table) —
 * every surviving site that names a backend directly in code or manifest.
 *
 * HISTORY. `backend-kinds.ts` once claimed adding a backend was "three edits", while a sweep
 * found 54 scattered sites. FR-R7-06 consolidated static per-backend data into
 * `src/contracts/backend-descriptors.ts` (`BACKEND_DESCRIPTORS`), generated the webview mirror
 * (`webview-ui/src/lib/generated/backend-descriptors.ts`), and migrated all data-only host and
 * webview roles to read the table.
 *
 * WHAT REMAINS HERE. Only canonical definitions and genuine per-backend behavioural sites
 * (adapter construction, subprocess argv, ACP wire-format synthesis/bridging, capability
 * withhold policy, and usage JSONL parsing), plus the manifest enum verified by `contracts:check`.
 * Every remaining row MUST carry a non-empty one-line `note` stating why it is canonical or
 * behavioural. The census gate (`tests/lint/backend-recipe-sites.test.ts`) keeps this list true
 * in both directions and enforces the retired-census ceiling (< 27 rows).
 */
export type BackendRecipeHow = 'switch' | 'equality' | 'record' | 'literal';

export interface BackendRecipeSite {
  /** From `repo/`. */
  readonly path: string;
  readonly role: string;
  readonly how: BackendRecipeHow;
  /** Mandatory one-line rationale stating why this site is canonical data or genuine behaviour. */
  readonly note: string;
}

export const BACKEND_RECIPE_SITES: readonly BackendRecipeSite[] = [
  // ---- Canonical identity, descriptor table, and manifest
  {
    path: 'src/contracts/backend-kinds.ts',
    role: 'Kind list and manifest',
    how: 'literal',
    note: 'canonical BackendRunnerKind union, SUPPORTED_BACKENDS order, and DEFAULT_BACKEND'
  },
  {
    path: 'src/contracts/backend-descriptors.ts',
    role: 'Kind list and manifest',
    how: 'record',
    note: 'canonical exhaustive Record<BackendRunnerKind, BackendDescriptor> pure-data table'
  },
  {
    path: 'package.json',
    role: 'Kind list and manifest',
    how: 'literal',
    note: 'VS Code manifest backend enums, validated against BACKEND_DESCRIPTORS by contracts:check'
  },
  {
    path: 'src/contracts/backend-runner.ts',
    role: 'Runner label',
    how: 'literal',
    note: 'canonical closed RunnerLabel union identifying concrete subprocess adapters for audit payloads'
  },

  // ---- Construction and CLI subprocess adapters (behaviour)
  {
    path: 'src/runner/backend-runner-factory.ts',
    role: 'Construction',
    how: 'switch',
    note: 'behaviour: constructs per-backend CLI adapter class with adapter-specific constructor options; exhaustive never default'
  },
  {
    path: 'src/runner/claude-cli.ts',
    role: 'Permission posture and policy',
    how: 'literal',
    note: 'behaviour: Claude CLI subprocess adapter argv construction, transport probing, and unconditional permission literal'
  },
  {
    path: 'src/runner/codex-cli.ts',
    role: 'Permission posture and policy',
    how: 'literal',
    note: 'behaviour: Codex CLI subprocess adapter argv construction and unconditional workspace-write sandbox literal'
  },
  {
    path: 'src/runner/agy-cli.ts',
    role: 'Permission posture and policy',
    how: 'literal',
    note: 'behaviour: Agy CLI subprocess adapter argv construction, effort rejection, and unconditional permission literal'
  },

  // ---- ACP runtime protocol synthesis and stdio bridge (behaviour)
  {
    path: 'src/runner/acp-attempt-helpers.ts',
    role: 'ACP runtime and bridge launch',
    how: 'equality',
    note: 'behaviour: validates codex security scanner bindings, warns on unforwarded agy flags, and settles claude ACP session costs'
  },
  {
    path: 'src/services/acp-runtime/bridges/acp-stdio-bridge.ts',
    role: 'ACP runtime and bridge launch',
    how: 'equality',
    note: 'behaviour: maintained ACP v1 stdio bridge CLI flag translation and stdout stream parsing for bridged backends'
  },
  {
    path: 'src/services/acp-runtime/bridges/acp-stdio-bridge-helpers.ts',
    role: 'ACP runtime and bridge launch',
    how: 'equality',
    note: 'behaviour: extracts per-backend bridge usage-update payloads and error summaries for bridged backends'
  },
  {
    path: 'src/services/acp-runtime/profiles.ts',
    role: 'ACP runtime and bridge launch',
    how: 'equality',
    note: 'Checks the standalone Codex Security scanner against the declared Phase capability set'
  },
  {
    path: 'src/controller/native-review.ts',
    role: 'Native review and repair',
    how: 'equality',
    note: 'Chooses the vendor review entry point and records the reviewer invocation'
  },
  {
    path: 'src/controller/phase-runner.ts',
    role: 'Permission posture and policy',
    how: 'equality',
    note: 'behaviour: suppresses claude -c/--resume and pre-phase compaction when schegent.privacy.ephemeralVendorSessions is opted in'
  },
  {
    path: 'src/services/containment-qualification/spawn-admission-gate.ts',
    role: 'Permission posture and policy',
    how: 'equality',
    note: 'behaviour: routes codex native security reviews to standalone codex-security scanner admission'
  },
  {
    path: 'src/runner/spawn-gated-runner.ts',
    role: 'Permission posture and policy',
    how: 'equality',
    note: 'behaviour: forwards host-resolved codex-security path and SHA-256 digest only for codex security review'
  },
  {
    path: 'src/audit/audit-payload-acp-vocab.ts',
    role: 'Permission posture and policy',
    how: 'equality',
    note: 'behaviour: enforces cross-field audit invariant that codex-security is recorded only under codex unrestricted posture'
  },
  {
    path: 'src/runner/acp-runner-stream-helpers.ts',
    role: 'ACP runtime and bridge launch',
    how: 'equality',
    note: 'behaviour: synthesizes backend-specific wire-format JSONL terminal usage envelopes for ACP turns'
  },

  // ---- Capability withholding policy and usage stream parsing (behaviour)
  {
    path: 'src/contracts/capability-enforcement-plan.ts',
    role: 'Permission posture and policy',
    how: 'record',
    note: 'behaviour: declares per-backend CLI capability withholding flags, enforcement classes, and conditional residuals'
  },
  {
    path: 'src/contracts/effective-phase-timeout.ts',
    role: 'Permission posture and policy',
    how: 'equality',
    note: 'behaviour: omits unforwarded agy model/effort tuning fields from phase-start and sidecar audit metadata (H36/L021)'
  },
  {
    path: 'src/parser/invocation-usage.ts',
    role: 'Spend and usage',
    how: 'record',
    note: 'behaviour: function-valued JSONL usage row discriminators, envelope extractors, and token/cost field mappings per backend'
  },

  // ---- OS sandbox wrapper and enqueue-time frozen skills (FR-R9-01, behaviour)
  {
    path: 'src/contracts/os-sandbox.ts',
    role: 'OS sandbox and egress allowlist',
    how: 'record',
    note: 'canonical default HTTPS egress provider host allowlists per wrapped backend (claude, agy)'
  },
  {
    path: 'src/lib/frozen-skills.ts',
    role: 'Enqueue-time skill snapshot freezing',
    how: 'equality',
    note: 'behaviour: resolves per-backend workspace skill lookup candidate directories (.claude vs .agents)'
  },
  {
    path: 'src/services/os-sandbox/os-sandbox-runtime.ts',
    role: 'OS sandbox and egress allowlist',
    how: 'equality',
    note: 'behaviour: pins Claude ambient settings, skips nested Seatbelt on codex, enables agy local language-server loopback'
  },
  {
    path: 'src/services/os-sandbox/scratch-home.ts',
    role: 'OS sandbox and egress allowlist',
    how: 'equality',
    note: 'behaviour: stages minimal per-backend auth state and read-only frozen skills under per-Run scratch HOME'
  }
];
