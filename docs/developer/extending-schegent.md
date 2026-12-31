# Extending Schegent

Practical recipes and exact file touchpoints for extending Schegent while keeping every contract, parity test, and lint gate green.

<!-- Source: ../../package.json -->
<!-- Source: ../../scripts/generate-contract-schemas.mjs -->
<!-- Source: ../../src/config/settings-schema.ts -->

## 1. Add a new `schegent.*` setting

1. **Declare in manifest:** Add the property under `contributes.configuration.properties` in `package.json` with exact `type`, `default`, `scope` (`application`, `window`, or `resource`), bounds (`minimum`/`maximum`/`enum`/`pattern`), and clean `markdownDescription`.
2. **Add to typed schema & regenerate contracts:** Mirror the exact key, type, default, bounds, and scope in `src/config/settings-schema.ts` (enforced bidirectionally by `tests/unit/config/settings-schema-parity.test.ts`), then run `npm run contracts:generate` so `src/contracts/generated/schemas/settings.schema.json` and `boundary-contracts.ts` stay in sync.
3. **Classify trust & limit disposition:** Add the key to `src/contracts/configuration-trust-dispositions.ts`. If its workspace value could widen permissions, suppress signals, or alter evidence paths, include it in `capabilities.untrustedWorkspaces.restrictedConfigurations` in `package.json` (enforced by `tests/lint/restricted-configurations-parity.test.ts` and `tests/lint/manifest-untrusted-claims.test.ts`). If it is a tighten-only `resource` run limit, wire it in `src/config/tighten-only-limits.ts`.
4. **Expose in Settings UI (if operator-editable in webview):** Add the key to `KEY_SPECS` in `src/config/general-settings-keys.ts` (and `ALLOWED_KEYS` in `src/config/general-settings.ts`), wire the control into the matching group component under `webview-ui/src/components/settings/`, and update the `CMD_SAVE_GENERAL_SETTINGS.updates` key count (`"these N keys"`) and list in [API and IPC reference](../reference/api-and-cli.md).
5. **Document & verify:** Add a `| \`schegent.<key>\` |` row under the matching group heading in [Settings reference](../reference/settings.md) (checked by `tests/lint/blueprint-configuration-parity.test.ts`), then run `npm run contracts:check && npm run docs:check && npm run test:gates`.

## 2. Add a new VS Code command

1. **Contribute or register:** Add user-facing commands to `contributes.commands` in `package.json` (or keep internal programmatic commands out of `contributes.commands`).
2. **Declare trust & primacy disposition:** Add the command ID to `MUTATING_COMMAND_ID_LIST` or `READ_ONLY_COMMAND_ID_LIST` in `src/contracts/entry-point-dispositions.ts`, add owner-only commands to `OWNER_ONLY_COMMAND_IDS` in `src/activation/guarded-command-registration.ts`, and update pinned counts/lists in `package.json` `capabilities.untrustedWorkspaces.description` (`tests/lint/manifest-untrusted-claims.test.ts`), `tests/lint/mutating-command-name-gate.test.ts`, and `tests/lint/asserted-counts.test.ts`.
3. **Implement & wire:** Place the handler under `src/commands/` and register it exclusively through `registerGuardedCommand` in `src/activation/`.
4. **Document & verify:** Update [Command Palette reference](../reference/commands.md) (for contributed commands) and [API and IPC reference](../reference/api-and-cli.md) (contributed or `## Registered-only VS Code commands` table), then run `npm run docs:check && npm run test:gates`.

## 3. Add or modify a Webview IPC command or snapshot field

Never hand-edit generated files under `src/contracts/generated/` or `webview-ui/src/lib/generated/`.

1. **Edit descriptors:** Update the relevant descriptor module under `scripts/contracts/ipc-descriptors/` (for inbound commands/payloads) and/or `scripts/contracts/snapshot-descriptors.mjs` (for `WorkflowSnapshot` fields).
2. **Regenerate artifacts:** Run `npm run contracts:generate` and verify with `npm run contracts:check`.
3. **Wire runtime contracts & authority:** Export/dispatch in `src/contracts/sidebar-ipc.ts` and `src/contracts/runtime-validators.ts`, declare the new `CMD_*` in `COMMAND_AUTHORITY` in `src/contracts/sidebar-command-metadata.ts` (marking `gatedConcurrent` if the command cancels work or waits on a child process/operator dialog), and update `tests/lint/asserted-counts.test.ts`.
4. **Route on host:** Handle the validated command in `src/ui/sidebar/message-router.ts` and `src/ui/sidebar/commands/`.
5. **Add typed webview client helper:** Wrap `postCommand` in a dedicated module under `webview-ui/src/lib/` (inline `postCommand` calls for wrapped families are forbidden). For destructive actions, gate the call behind `useConfirm` in `webview-ui/src/lib/use-confirm.ts` and register any new `ActionKey` in `src/contracts/action-keys.ts` (updating the `"these N keys"` paragraph in [API and IPC reference](../reference/api-and-cli.md)).
6. **Document & verify:** Add the 4-cell row to `## Webview command boundary` in [API and IPC reference](../reference/api-and-cli.md) and run `npm run contracts:check && npm run docs:check && npm run test:gates`.

## 4. Add an authored Phase or Workflow field

1. **Update contracts, readers & validators:** Add the field to `src/contracts/process-definitions.ts` (`AUTHORED_PHASE_FIELDS` for Phase fields) or `src/contracts/workflow-controls.ts`, enforce validation in `src/config/process-definition-validator.ts`, and wire a real production consumer (`tests/lint/authored-fields-have-readers.test.ts` fails if an authored field has no runtime reader).
2. **Update Process YAML parser & serializer:** Add parsing/serialization support in `src/services/process-yaml/yaml-serializer.ts` (`SPEC_KEY_ORDER` / `WORKFLOW_*_KEY_ORDER`) and validators without adding a general third-party YAML library, and add conformance fixtures under `tests/fixtures/process-yaml/`.
3. **Document & verify:** Add the field row to [Authoring Phases and Workflows](../user/authoring-phases-and-workflows.md) (checked by `tests/lint/authored-fields-are-documented.test.ts`) and [Process YAML grammar](../reference/process-yaml.md), then run `npm run test:gates`.

## 5. Add a new CLI backend or ACP profile

> **Expansion freeze:** Adding a fourth backend is currently frozen by `tests/lint/expansion-freeze.test.ts` (which pins `BACKEND_KINDS` to `['claude', 'codex', 'agy']`) until the expansion architectural prerequisites close.

When unfreezing and adding a backend, coordinate all **25** canonical and behavioral sites tracked in `tests/fixtures/backend-recipe-sites.ts` (`tests/lint/backend-recipe-sites.test.ts`):

1. **Register identity & descriptors:** Update `src/contracts/backend-kinds.ts`, `src/contracts/backend-descriptors.ts`, `src/contracts/backend-runner.ts`, `src/contracts/capability-enforcement-plan.ts`, `package.json`, and run `npm run contracts:generate`.
2. **Implement runner, ACP profile & admission:** Add the CLI adapter under `src/runner/`, declare the built-in ACP profile metadata in `src/contracts/backend-descriptors.ts` (projected by `src/contracts/acp-profiles.ts`) and stdio launch argv in `src/services/acp-runtime/profiles.ts`, and declare containment policy in `src/contracts/backend-containment-policy.ts`.
3. **Update disclosures & tests:** Regenerate/update [Storage, retention, and autonomy bounds](../reference/storage-and-retention-bounds.md), [Backend containment qualification](../reference/backend-containment-qualification.md), and [Backends and sandboxing](../user/backends-and-sandboxing.md), and add outcome/behavior fixtures under `tests/evals/`.

## 6. Add a forward-only SQLite schema migration

1. **Bump versions:** Increment `SQLITE_SCHEMA_CURRENT_VERSION` (and `SQLITE_MIN_READER_VERSION` if older readers cannot safely read the new layout) in `src/contracts/sqlite-store/schema-types.ts`.
2. **Append migration:** Add the idempotent `STRICT`-table DDL/backfill step to `BUILTIN_SCHEMA_MIGRATIONS` in `src/services/sqlite-store/schema-bootstrap.ts`. Never mutate earlier migration steps.
3. **Update backup/restore, census & docs:** Register any new authoritative table in `src/services/sqlite-store/authoritative-restore-tables.ts` and `STRUCTURED_STATE_CENSUS` (`src/contracts/sqlite-store/state-census.ts`), update `ARCHITECTURE.md` `## Schema Versions`, `docs/reference/file-layout.md`, `docs/reference/storage-and-retention-bounds.md`, and `docs/reference/sqlite-rollback-runbook.md`, and extend `tests/integration/sqlite-rollback-runbook-rehearsal.test.ts`.

## 7. Add a structured audit event type

1. **Register the closed literal:** Add the event name to its family constant and `ALL_AUDIT_EVENT_TYPES` in `src/contracts/audit-events.ts`, and add it to `SYSTEM_SCOPED_EVENT_TYPES` if it is run-independent (checked exhaustively by `tests/unit/audit-events/event-classification.test.ts`).
2. **Project a closed, path-free payload:** Add a metadata-only projector (`projectAuditPayload`) in `src/audit/audit-payload.ts` (never serialize workspace root paths, raw secrets, or raw model output).
3. **Document & verify:** Add the event to [Audit events](../reference/audit-events.md) (only backtick literals present in `ALL_AUDIT_EVENT_TYPES`), then run `npm run docs:check && npm run test:gates`.

## 8. Sharp edges and concurrency gotchas

- **Two-tree install:** Root `npm ci` does not install `webview-ui/` because `.npmrc` sets `ignore-scripts=true`. Always run `npm ci && npm --prefix webview-ui ci`.
- **Single sanitization pass:** Route all operator-visible logging through `SanitizedLogger` (`src/lib/logger.ts`) once; double-sanitizing corrupts JSON payloads and breaks parsers.
- **Window primacy vs. queue lease:** Never release `WorkspaceLockManager` when a Run finishes—it is held for the window lifetime until `dispose()`. Release only per-queue `ExecutionLeaseManager` claims.
- **Single `chmod` authority & safe-open:** Never call `fs.chmod` directly; narrow permissions exclusively via `src/lib/narrow-mode.ts` and open evidence paths through `src/lib/safe-open.ts`.
- **Forbidden Git verbs in execution lanes:** `tests/lint/execution-lanes-git-verbs.test.ts` scans string literals under `src/services/execution-lanes/` for destructive Git flags (`--force`, `-f`, `reset`, `rebase`, `stash`, `push`, `checkout`, `clean`, `--hard`), including inside comments or error messages—do not put them there.

## 9. Writing tests and lint gates

- **Unit tests:** `tests/unit/<subsystem>/*.test.ts` (host) and `webview-ui/src/**/__tests__/*.test.ts` (Svelte/UI). Prefer deterministic injected clocks over real-time `setTimeout` waits (`tests/lint/waits-are-bounded-by-time.test.ts`).
- **Scanning lint gates (`tests/lint/*.test.ts`):** Every gate that walks files and asserts `expect(offenders).toEqual([])` **must** include a non-vacuity control (an anchor file assertion, minimum count floor `toBeGreaterThan`, or seeded positive fixture) enforced by `tests/lint/scanning-gates-prove-they-scanned.test.ts`.
- **Visual & a11y tests:** Add fixture routes in `tests/visual/` and `tests/a11y/`; run `npm run test:visual` and `npm run a11y`.
- **Extension-host integration tests:** Add `*.host.test.ts` under `tests/integration/` and run `npm run test:integration`.
