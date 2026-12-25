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
  config: ['config', 'contracts', 'lib', 'catalog'],
  parser: ['parser', 'contracts', 'lib', 'audit'],
  state: ['state', 'contracts', 'lib', 'config', 'audit'],
  metrics: ['metrics', 'contracts', 'lib', 'audit', 'parser', 'state'],
  queue: ['queue', 'contracts', 'lib', 'config', 'audit', 'state'],
  runner: ['runner', 'contracts', 'lib', 'config', 'audit', 'parser', 'state'],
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
  ]
};

/**
 * principal-review-2026-11-27-r2 (F-06 / D3) — Upper layers that `src/contracts/`
 * should not reverse-import even as TypeScript `import type` edges. Today's
 * reverse type edges are pinned under a shrink-only per-layer ceiling so contract
 * modules cannot grow new upward type coupling.
 */
export const CONTRACTS_REVERSE_TYPE_EDGE_CEILINGS: Readonly<Record<string, number>> = {
  services: 7,
  state: 3,
  controller: 0,
  runner: 1,
  queue: 2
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
 * FR-R7-07 (`state/`: 0 entries), FR-R8-04 `04-03`, & FR-R9-03 (shrunk from 39 -> 14:
 * `parser -> services`, `config -> services`, and `queue -> services` all retired to 0;
 * `services -> controller` shrunk 11 -> 3; `runner -> services` shrunk 21 -> 9).
 * Exact-target shrink-only registry: stale entries fail automatically and any new
 * reverse value import fails `layer-dependency-direction.test.ts`.
 */
export const LAYER_IMPORT_ALLOWLIST: readonly LayerImportAllowlistEntry[] = [
  // ---- 3 remaining `services/ -> controller/` runtime edges (shrunk from 11 in FR-R9-03)
  {
    from: 'src/services/run-driver.ts',
    fromLayer: 'services',
    intoLayer: 'controller',
    target: 'src/controller/phase-sequencer.ts',
    owner: 'workflow-runtime',
    filing: 'FR-R8-04',
    reason: 'RunDriver advances phase order through PhaseSequencer in controller/; relocate pure sequencer logic or pass port on next touch.'
  },
  {
    from: 'src/services/run-driver.ts',
    fromLayer: 'services',
    intoLayer: 'controller',
    target: 'src/controller/incomplete-turn-resume.ts',
    owner: 'workflow-runtime',
    filing: 'FR-R8-04',
    reason: 'RunDriver uses incomplete-turn resume helper owned by controller/; move pure classification helper into contracts/ or lib/ on next touch.'
  },
  {
    from: 'src/services/retry-coordinator.ts',
    fromLayer: 'services',
    intoLayer: 'controller',
    target: 'src/controller/retry-handler.ts',
    owner: 'workflow-runtime',
    filing: 'FR-R8-04',
    reason: 'RetryCoordinator delegates retry timing computation to controller/retry-handler.ts; move pure backoff decision down to lib/ on next touch.'
  },

  // ---- 11 remaining reverse value edges into `services/` (shrunk from 28 in FR-R9-03)
  // metrics -> services (2)
  {
    from: 'src/metrics/metrics-rollup-writer.ts',
    fromLayer: 'metrics',
    intoLayer: 'services',
    target: 'src/services/evidence-health/evidence-health-monitor.ts',
    owner: 'operator-evidence',
    filing: 'principal-review-2026-11-27-r2 F-06',
    reason: 'Metrics rollup writer uses evidence-health helper from services/evidence-health/evidence-health-monitor.ts; invert via a narrow port in contracts/ on next touch.'
  },
  {
    from: 'src/metrics/metrics-service.ts',
    fromLayer: 'metrics',
    intoLayer: 'services',
    target: 'src/services/usage-reader.ts',
    owner: 'operator-evidence',
    filing: 'principal-review-2026-11-27-r2 F-06',
    reason: 'Metrics service reads usage records through services/usage-reader.ts; inject reader port or relocate pure usage reader below services/ on next touch.'
  },

  // runner -> services (9; shrunk from 21 in FR-R9-03)
  {
    from: 'src/runner/acp-backed-runner.ts',
    fromLayer: 'runner',
    intoLayer: 'services',
    target: 'src/services/acp-runtime/acp-client.ts',
    owner: 'acp-runtime',
    filing: 'principal-review-2026-11-27-r2 F-06',
    reason: 'AcpBackedRunner drives AcpClient currently housed in services/acp-runtime/; inject via port or relocate acp-runtime transport below runner/ on next touch.'
  },
  {
    from: 'src/runner/acp-backed-runner.ts',
    fromLayer: 'runner',
    intoLayer: 'services',
    target: 'src/services/acp-runtime/client-guards.ts',
    owner: 'acp-runtime',
    filing: 'principal-review-2026-11-27-r2 F-06',
    reason: 'AcpBackedRunner calls client guard predicates in services/acp-runtime/client-guards.ts; relocate pure guards to contracts/ or runner/ on next touch.'
  },
  {
    from: 'src/runner/acp-backed-runner.ts',
    fromLayer: 'runner',
    intoLayer: 'services',
    target: 'src/services/acp-runtime/acp-durable-runtime-store.ts',
    owner: 'acp-runtime',
    filing: 'principal-review-2026-11-27-r2 F-06',
    reason: 'AcpBackedRunner writes durable ACP runtime records via services/acp-runtime/acp-durable-runtime-store.ts; invert behind a narrow store port on next touch.'
  },
  {
    from: 'src/runner/acp-backed-runner.ts',
    fromLayer: 'runner',
    intoLayer: 'services',
    target: 'src/services/acp-runtime/profiles.ts',
    owner: 'acp-runtime',
    filing: 'principal-review-2026-11-27-r2 F-06',
    reason: 'AcpBackedRunner reads built-in ACP profile descriptors from services/acp-runtime/profiles.ts; relocate pure profile definitions to contracts/ on next touch.'
  },
  {
    from: 'src/runner/acp-backed-runner.ts',
    fromLayer: 'runner',
    intoLayer: 'services',
    target: 'src/services/acp-runtime/stdio-transport.ts',
    owner: 'acp-runtime',
    filing: 'principal-review-2026-11-27-r2 F-06',
    reason: 'AcpBackedRunner constructs stdio transport from services/acp-runtime/stdio-transport.ts; inject transport factory or move transport under runner/ on next touch.'
  },
  {
    from: 'src/runner/acp-backed-runner.ts',
    fromLayer: 'runner',
    intoLayer: 'services',
    target: 'src/services/containment-qualification/acp-authority-gate.ts',
    owner: 'containment-policy',
    filing: 'principal-review-2026-11-27-r2 F-06',
    reason: 'AcpBackedRunner enforces AcpAuthorityGate from services/containment-qualification/; invert behind a gate port injected from activation/ on next touch.'
  },
  {
    from: 'src/runner/acp-backed-runner.ts',
    fromLayer: 'runner',
    intoLayer: 'services',
    target: 'src/services/phase-context/handoff-delivery-coordinator.ts',
    owner: 'phase-handoff',
    filing: 'principal-review-2026-11-27-r2 F-06',
    reason: 'AcpBackedRunner invokes phase-context handoff helper in services/phase-context/; inject delivery port from activation/ on next touch.'
  },
  {
    from: 'src/runner/acp-backed-runner.ts',
    fromLayer: 'runner',
    intoLayer: 'services',
    target: 'src/services/execution-lanes/git-runner.ts',
    owner: 'execution-lanes',
    filing: 'principal-review-2026-11-27-r2 F-06',
    reason: 'AcpBackedRunner calls git-runner helper in services/execution-lanes/git-runner.ts; relocate low-level git runner to lib/ or inject port on next touch.'
  },
  {
    from: 'src/runner/acp-runner-stream-helpers.ts',
    fromLayer: 'runner',
    intoLayer: 'services',
    target: 'src/services/acp-runtime/terminal-reconciliation.ts',
    owner: 'acp-runtime',
    filing: 'principal-review-2026-11-27-r2 F-06',
    reason: 'ACP stream helpers call pure terminal-reconciliation helper in services/acp-runtime/; relocate pure helper to contracts/ or parser/ on next touch.'
  }
];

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
