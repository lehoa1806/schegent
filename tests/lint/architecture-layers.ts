// The layer declaration all dependency gates read.
//
// FR-R3-128 (T1486) — it was declared inside `dependency-direction.test.ts`, which
// was fine while one gate used it. `import-graph-acyclic.test.ts` and
// `layer-dependency-direction.test.ts` need the same declarations, and two lists
// of layers is how two gates come to disagree about the architecture they both
// police — the duplicate-authority shape this round has removed repeatedly.
//
// Lives outside any `.test.ts` so importing it does not re-register another file's
// suite, which is the same reason `envelope-presence.ts` sits here.

/** Layers that may not value-import a layer that acts. */
export const LEAF_LAYERS: ReadonlyArray<{ readonly dir: string; readonly role: string }> = [
  { dir: 'contracts', role: 'describes the shapes both sides agree on; it may not depend on either' },
  { dir: 'lib', role: 'small helpers with no domain knowledge' }
];

/** The layers that ACT. A leaf reaching one of these is the inversion. */
export const ACTING_LAYERS = [
  'activation',
  'catalog',
  'commands',
  'controller',
  'headless',
  'host-services',
  'metrics',
  'monitor',
  'parser',
  'queue',
  'runner',
  'services',
  'state',
  'telemetry',
  'ui',
  'watchdog'
] as const;

// FR-R3-128 — COPIED VERBATIM, and the first attempt was not.
//
// Extracting this list, I added `audit` and `config` to it. Both look like layers
// that act, and adding them is a defensible change — but it is a CHANGE, and it
// widened the rule inside a refactor whose whole premise is that nothing observable
// moves. It immediately reported `src/contracts/privacy-profiles.ts` (FR-R3-127,
// merged hours earlier) as an inversion for reading `SETTINGS_SCHEMA` from
// `src/config/`.
//
// The list is restored exactly. Whether `config` and `audit` belong here is a real
// question with a real consequence — under `config` as acting, a contract may not
// read a settings default, and `privacy-profiles.ts` deliberately does, so that
// module would have to move or the rule would need an exception. That is a decision
// about the architecture, not a line in a refactor, and it is recorded here for
// whoever takes it rather than taken in passing.

/**
 * FR-R7-07 (FR-006), FR-R8-04 (04-03), & principal-review-2026-11-27-r2 (F-06) —
 * Declarative per-layer value-import policy enforced by
 * `tests/lint/layer-dependency-direction.test.ts` (complementing the leaf-layer
 * gate in `dependency-direction.test.ts`).
 *
 * Each governed layer maps to the exact set of first-party layers it may
 * value-import. Non-acting layers (`config`, `audit`) remain outside
 * `ACTING_LAYERS` per the FR-R3-128 note above.
 *
 * Governed layers form a strict acyclic partial order:
 *   controller -> services -> {queue, runner, metrics} -> {parser, state} -> config -> {contracts, lib}
 *
 * `services` joined in FR-R8-04 (`04-03`); `controller`, `runner`, `queue`,
 * `config`, `parser`, and `metrics` joined in `principal-review-2026-11-27-r2 F-06`
 * so every layer currently participating in a layer-level cycle with `services`
 * (or sitting above `services`) has its allowed value-import surface locked down
 * and today's reverse edges frozen under the exact-target shrink-only allowlist.
 */
export const LAYER_ALLOWED_VALUE_IMPORTS: Readonly<Record<string, readonly string[]>> = {
  contracts: ['contracts'],
  lib: ['lib', 'contracts'],
  catalog: ['catalog', 'contracts'],
  audit: ['audit', 'contracts', 'lib'],
  telemetry: ['telemetry', 'lib'],
  monitor: ['monitor', 'contracts', 'lib'],
  config: ['config', 'contracts', 'lib', 'catalog'],
  parser: ['parser', 'contracts', 'lib', 'audit'],
  state: ['state', 'contracts', 'lib', 'config', 'audit'],
  'host-services': ['host-services', 'contracts', 'lib', 'catalog', 'state'],
  metrics: ['metrics', 'contracts', 'lib', 'audit', 'parser', 'state'],
  queue: ['queue', 'contracts', 'lib', 'config', 'audit', 'state'],
  runner: ['runner', 'contracts', 'lib', 'config', 'audit', 'parser', 'state'],
  watchdog: ['watchdog', 'contracts', 'lib', 'parser', 'runner', 'state'],
  services: [
    'services',
    'contracts',
    'lib',
    'config',
    'audit',
    'state',
    'queue',
    'catalog',
    'parser',
    'runner',
    'monitor',
    'metrics',
    'telemetry',
    'watchdog',
    'host-services'
  ],
  controller: [
    'controller',
    'contracts',
    'lib',
    'config',
    'audit',
    'state',
    'queue',
    'parser',
    'runner',
    'services'
  ],
  headless: ['headless', 'contracts', 'lib', 'config', 'services'],
  commands: [
    'commands',
    'contracts',
    'lib',
    'config',
    'audit',
    'state',
    'queue',
    'services',
    'controller'
  ],
  ui: [
    'ui',
    'contracts',
    'lib',
    'config',
    'catalog',
    'parser',
    'state',
    'metrics',
    'runner',
    'host-services',
    'services',
    'controller',
    'headless'
  ],
  activation: [
    'activation',
    'audit',
    'catalog',
    'commands',
    'config',
    'contracts',
    'controller',
    'headless',
    'host-services',
    'lib',
    'metrics',
    'monitor',
    'parser',
    'queue',
    'runner',
    'services',
    'state',
    'telemetry',
    'ui',
    'watchdog'
  ]
};

/**
 * principal-review-2026-11-27-r2 (F-06 / D3) & Feature 352 (`S04`) — Upper layers
 * that `src/contracts/` must not reverse-import even as TypeScript `import type`
 * edges. Ratcheted to zero across all five upper layers in `S04`.
 */
export const CONTRACTS_REVERSE_TYPE_EDGE_CEILINGS: Readonly<Record<string, number>> = {
  services: 0,
  state: 0,
  controller: 0,
  runner: 0,
  queue: 0
};

/**
 * A dated, owner- and filing-attributed exception to `LAYER_ALLOWED_VALUE_IMPORTS`.
 * Shrink-only: every entry must match a live value import (exact target when
 * `target` is declared) and cite the filing and owner responsible for retiring
 * or keeping it; stale entries fail the gate.
 */
export interface LayerImportAllowlistEntry {
  readonly from: string;
  readonly fromLayer: string;
  readonly intoLayer: string;
  readonly target?: string;
  readonly owner: string;
  readonly filing: string;
  readonly reason: string;
}

/**
 * FR-R7-07 (`state/`: 0 entries), FR-R8-04 `04-03`, FR-R9-03, Round 10 (`L178` / `L186` / `S04`),
 * Principal-Audit R-24, & R2-18 (2026-12-31): shrunk from 39 -> 14 -> 10 -> 4 -> 1
 * (`privacy-profiles -> settings-schema`, `run-driver -> phase-sequencer`, and
 * `retry-coordinator -> retry-handler` all retired to 0; only `inventories.ts -> logger.ts`
 * remains, documented fail-closed per Hard Rules 1 & 23).
 * Exact-target shrink-only registry: stale entries fail automatically and any new
 * reverse value import fails `layer-dependency-direction.test.ts`.
 */
export const LAYER_IMPORT_ALLOWLIST: readonly LayerImportAllowlistEntry[] = [
  {
    from: 'src/contracts/shared-memory-storage/inventories.ts',
    fromLayer: 'contracts',
    intoLayer: 'lib',
    target: 'src/lib/logger.ts',
    owner: 'storage-contracts',
    filing: 'FR-R7-07',
    reason: 'Inventory serializer sanitizes credential metadata via SanitizedLogger (fail-closed per Hard Rules 1 & 23).'
  }
];

/**
 * R2-18 — Declarative intra-webview value-import direction policy (`dashboard -> components -> lib`),
 * enforced across non-test `.ts` and `.svelte` `<script>` modules under `webview-ui/src/`.
 */
export const WEBVIEW_LAYER_ALLOWED_VALUE_IMPORTS: Readonly<Record<string, readonly string[]>> = {
  lib: ['lib'],
  components: ['components', 'lib'],
  dashboard: ['dashboard', 'components', 'lib']
};

/**
 * FR-R7-07 (SC-005) — Acting layers that no `src/state/` module may reach
 * transitively through static value imports.
 */
export const STATE_FORBIDDEN_TRANSITIVE_LAYERS = [
  'queue',
  'parser',
  'services',
  'controller',
  'ui'
] as const;

/**
 * FR-R7-07 (SC-002) — Per-file size bound for `src/state/` chosen from the
 * cohesive key-family split sizes (`connected-workflow-run.ts` 1,037 lines;
 * split `workspace-state-*.ts` modules ≤ ~850 lines).
 */
export const STATE_MAX_FILE_LINES = 1_100;
