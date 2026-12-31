## Summary

<!-- 1-3 bullets explaining what changed and why. -->

-

## Verification performed

- [ ] `npm run contracts:check`
- [ ] `npm run docs:check`
- [ ] `npm run typecheck` / `npm run typecheck:tests` / `npm run typecheck:webview`
- [ ] `npm run lint` / `npm run lint:webview`
- [ ] `npm run test:gates`
- [ ] `npm run test` (host + webview)
- [ ] `npm run build`
- [ ] `npm run gate` (full local verification)

## Invariant self-check

Review [Coding standards and invariants](../docs/developer/coding-standards-and-invariants.md) for any subsystem your change touches:

- [ ] **Redaction SoT** — Touched `SECRET_PATTERNS` or redaction labels in [`src/lib/logger.ts`](../src/lib/logger.ts)?
- [ ] **Trust & primary-host gate** — Added or modified an entry in `MUTATING_COMMANDS` (`src/contracts/sidebar-command-metadata.ts`) or `src/ui/sidebar/message-router.ts`?
- [ ] **`vscode`-import isolation** — Kept [`src/headless/`](../src/headless/) and [`src/telemetry/`](../src/telemetry/) free of direct or transitive `vscode` imports?
- [ ] **Lock & lease release** — Modified [`src/controller/workflow-controller.ts`](../src/controller/workflow-controller.ts), `WorkspaceLockManager`, or `ExecutionLeaseManager`?
- [ ] **Append-only audit log** — Preserved append-only writes through `appendAudit` and [Threat model](../docs/reference/threat-model.md) boundaries?
- [ ] **SQLite & state migrations** — Preserved forward-only migrations and out-of-workspace SQLite placement (`<globalStorageUri>/sqlite/<scope>/`)?
- [ ] **`-c` continuation gate** — Kept `-c` confined to [`src/runner/claude-cli.ts`](../src/runner/claude-cli.ts)'s strict `request.isContinue === true` gate?
- [ ] **Generated contracts** — Ran `npm run contracts:generate` if `scripts/contracts/ipc-descriptors/` changed?

## Schema, security, and privacy impact

- Schema compatibility impact:
- Security / privacy impact:
