# Engineering Preview Release-Candidate Evidence (`FR-R8-03` / `FR-R8-04`)

**Updated (UTC)**: 2026-11-27 (private candidate `2ba08b9c` / merged `75508cd5`) · **Historical Round 8 baseline below**: 2026-11-25 (`804529b1`) · **Posture**: Private-to-author engineering preview (no Marketplace publish, no external GitHub Release, no external pilot; see `docs/architecture/release-posture-engineering-preview.md` in the planning envelope).

> **Current vs historical observations on this page.** Sections 1–3 and the numbered Round 8 list in Section 4 preserve the **2026-11-25 Round 8 baseline (`804529b1`)** for auditability. The **current 2026-11-27 private candidate** is execution commit `2ba08b9c` (merged into `develop` at `75508cd5`, archived clean-tree gate `docs/gate-records/2ba08b9cfb49c9d1f7f042806e433b6ba4f3bd92.json`), which raised the qualified runtime floors to Node `^22.22.3 || ^24.15.0` and VS Code `1.125.0`, passed live shipped-transport turns for all three providers (`claude` `2.1.332`, `codex` `0.171.0-alpha.13.2`, `agy` `1.5.18` — see [backend-qualification-log.md](backend-qualification-log.md#2026-11-27--macos-270-arm64-node-24222)), and verified loopback Collector Core `0.166.0` OTLP delivery. Read the **27 November distribution decision** in [Section 4](#4-explicit-unqualified--open-release-prerequisites) first for what remains open before any pilot. *(2026-12-02 `BUG-001` / `BUG-002` note: subsequent workspace work restored the manifest API floor `engines.vscode` / `@types/vscode` to `1.107.0` for Antigravity IDE `1.107.0` [`ideVersion: 2.6.0`, Electron `39.2.3`, Node `22.21.1`, SQLite `3.50.4`] under a time-bounded private-to-author `3.50.4` WAL-reset risk acceptance [`SQLITE_MIN_RISK_ACCEPTED_HOST_ENGINE_VERSION`, sunset once Antigravity IDE rebases past Electron `42`; disallowed for external pilot or Marketplace promotion], while enforcing `< 3.50.4` / missing `db.isTransaction` fail-closed ahead of legacy relocation, logging a sanitized warning on `3.50.4`–`3.51.2`, keeping the `engines.node` `^22.22.3 || ^24.15.0` and recommended SQLite `>= 3.51.3` floors intact, and exercising upstream VS Code `1.125.0` in `test:integration`; re-run `npm run gate:record` before preparing the next candidate.)*

This record binds the Round 8 preview candidate artifact, verification posture, advisory state, and explicit unqualified gaps to observable commits and digests. Post-commit invalidation (`wrong-commit`, `dirty-tree`, `stale-version`, `recorded-dirty`, and `QUALIFICATION_PATHS` / `QUALIFICATION_BUILD_OUTPUTS` fingerprint checks) is verified by `tests/unit/build/gate-attestation.test.ts`, `tests/unit/build/backend-qualification.test.ts`, and `tests/unit/build/release-candidate.test.ts`.

<!-- Source: scripts/require-local-gate.mjs -->
<!-- Source: scripts/release-candidate.mjs -->
<!-- Source: scripts/release-advisory.mjs -->
<!-- Source: scripts/check-vsix-smoke.mjs -->
<!-- Source: docs/release/qualification-matrix.md -->
<!-- Source: docs/release/advisory-dispositions.json -->
<!-- Source: docs/release/accessibility-at-matrix.md -->

---

## 1. Host, Runtime, and Package Binding

| Field | Observed Value |
|---|---|
| Target tuple | Local macOS 27.0 (`darwin/arm64`, Apple M4 Max), Node `v24.22.2` (`.nvmrc` pins `24.19.0`; `engines.node` `^22 \|\| ^24`), VS Code floor `1.107.0` (`engines.vscode` `^1.107.0`) |
| Latest archived Round 8 candidate (`repo/` / workspace) | `repo/` branch head `804529b1` (archived clean-tree gate record `804529b1` PASS, merged to `repo/` `develop` at `4216b6cd`) · workspace `develop` `132be0c1` (re-run `npm run gate:record` on any subsequent candidate commit before invoking `npm run release`) |
| Clean VSIX smoke package (`npm run package:smoke` at pre-rewrite `f39a1d84` (pre-rewrite provenance unavailable); post-rewrite FR-R8-04 branch head `804529b1`) | `68` files, **`1,942,079` compressed bytes** (`<= 2,097,152 B` / `2 MiB` ceiling), **`7,706,278` uncompressed bytes** (`<= 8,388,608 B` / `8 MiB` ceiling), VSIX SHA-256 `a1c2db892c0081e378e8801a2d20d32c3d3138024dae4aca5cf72f136c02ea3a` (final committed release archive digest is recorded by `npm run release` / `scripts/release-candidate.mjs` into `.release/schegent-0.2.0.release.json`), allowlist + SBOM + notices policy **PASS** |
| SBOM & third-party notices (`npm run sbom`, `npm run notices`) | `schegent-sbom.cdx.json`: `706` components across 2 lockfiles and 2 module graphs; **`0` declared runtime dependencies**, `2` bundled webview packages (`svelte`, `esm-env`), `2` attributed Vite virtual modules (`vite/modulepreload-polyfill.js`, `vite/preload-helper.js`); `THIRD-PARTY-NOTICES.md`: `3` packages, `2` attributed virtual modules |
| Clean-build & non-hermetic container notes | Host (`esbuild.config.mjs`) and webview (`vite build`) produce clean locked-tree artifacts (`dist/extension.js`, `dist/acp-stdio-bridge.js`, `dist/webview/`). The optional Linux container leg (`scripts/linux-leg/Dockerfile`) uses `node:24.19.0-bookworm-slim` + live Debian `apt-get` and is explicitly documented as non-hermetic (`RELEASE.md` §2b). |

---

## 2. Dependency Advisory Posture (`03-05`)

- **Dual-tree live captures (2026-11-24)**: `7` normalized findings in `root` (`5 moderate`, `2 critical`) and `7` normalized findings in `webview-ui` (`5 moderate`, `2 critical`).
- **Runtime reachability**: **`0` `shipped` findings**; all `14` findings are **`build-only`** devDependencies (`@vitest/mocker`, `vitest`, `tinypool`, `glob`, `minimatch`) absent from `dist/module-graph/host.json`, `dist/module-graph/webview.json`, and the shipped SBOM runtime set.
- **Release gate enforcement**: `scripts/release-advisory.mjs` fails closed unconditionally (`advisory-shipped`, checked before `advisory-uncovered`) on any finding whose runtime reachability is not proven `build-only` (`usage === 'shipped'` or `usage === 'unknown'`, including unmapped virtual modules or missing module graphs) once module graphs are supplied, even if an `accepted` disposition exists, alongside `advisory-uncovered` for uncovered, expired, or `actionable` findings.
- **Dispositions**: All `14` builder-only findings are covered in [`advisory-dispositions.json`](advisory-dispositions.json) (`decidedOn: 2026-11-24`, `expiresOn: 2027-02-22`) with exposure, mitigation, and upgrade triggers (`vitest@5.x` / `@vscode/vsce@4.x` tracked in [`held-major-upgrades.md`](held-major-upgrades.md)).

---

## 3. Round 8 Feature Verification Summary

| Workstream | Representative Verification Suites | Observed Result |
|---|---|---|
| `FR-R8-01` Ownership, atomic admission, candidate fallback, lane recovery, 8-checkpoint `SIGKILL` recovery | `workflow-checkpoint-crash-matrix.test.ts` (16/16), `workflow-candidate-fallback-launch.test.ts`, `execution-lane-recovery.test.ts`, archived gate `d416eb81` | **PASS** (merged at `repo/` `3bd92b2a`) |
| `FR-R8-02` Process authority, ACP billable usage, phase handoffs, strict-USD & post-turn spend, contradictory exit, workflow composition | `acp-backed-runner.test.ts`, `phase-handoff-coordinator.test.ts`, `spend-bound-watcher.test.ts`, `control-usage-accounting.test.ts`, archived gate `fe8bb8cb` | **PASS** (merged at `repo/` `120c7778`) |
| `FR-R8-03` Privacy & deletion drill (`03-01`), correlated metadata + OTLP + audit integrity (`03-02`), 1M-observation read-only worker (`03-03`), degraded op & restore drills (`03-04`), fail-closed `advisory-shipped` (`03-05`), setup rehearsal (`03-06`), small-viewport a11y (`03-07`) | `sensitive-run-retention-deletion-drill.test.ts` (3/3), `correlated-diagnostics-and-otlp.test.ts` (3/3), `accounting-query-worker.test.ts` (5/5), `usage-accounting-query.test.ts` (3/3; host blocking `1.46 ms p95` idle / `1.60 ms p95` concurrent-fsync contended `<= 50 ms`), `degraded-operation-and-restore-drill.test.ts` (6/6), `sqlite-large-restore-fencing.test.ts` (4/4), `release-advisory.test.ts` (54/54), `release-candidate.test.ts` (79/79), `npm run a11y` (19/19), archived gate `5d904c52` | **PASS** (merged at `repo/` `2ff8e9d9`) |
| `FR-R8-04` Capability effects (`04-01`), mandatory desktop composition types (`04-02`), AST import-graph & `services/` layer direction (`04-03`), boundary compatibility matrix (`04-04`), extension-point exercise (`04-05`), defect reproducers & route-unmount cleanup (`04-06`), reassessment (`04-07`) | `workflow-capability-effects.test.ts` (4/4), `production-workflow-composition-types.test.ts`, `import-graph-acyclic.test.ts` (5/5), `layer-dependency-direction.test.ts` (8/8), `boundary-compatibility-matrix.test.ts` (4/4), `extension-point-exercise.test.ts` (2/2), `round8-defect-reproducers.test.ts` (6/6), archived gate `804529b1` | **PASS** (merged at `repo/` `4216b6cd`) |

---

## 4. Explicit Unqualified / Open Release Prerequisites

**27 November distribution decision.** Keep the intended audience to the author on the local macOS arm64 desktop. The packaged README states this scope, and new release records carry it alongside the artifact digest even when the local provider override is used. The npm package is marked private. Opening a pilot requires a fresh macOS candidate, live qualification of each advertised backend, a human VoiceOver recovery journey, an independent Criterion 8 review, and the recipient verification procedure from the [distribution decision](../architecture/distribution-posture.md). An external recipient or pilot remains blocked until those records exist.

All three installed providers passed their shipped-transport canary at `6f8cace6` (pre-rewrite provenance unavailable) and again at `8306c78f` (pre-rewrite provenance unavailable) after release preflight detected a Codex CLI upgrade. A separate loopback check used Collector Core 0.166.0 and confirmed the received histogram count and sum. The human VoiceOver journey, independent review and recipient provenance remain open. [Provider versions and profiles](backend-qualification-log.md) · [Collector observation](../operations/telemetry-export.md#collector-verification)

The Round 8 candidate carried the following open items:

1. **Live paid shipped-transport provider canary (`npm run canary`)**: **UNQUALIFIED** in this round (not executed against paid `claude`, `codex`, or `agy` live provider accounts during Round 8 autonomous execution). Release preparation (`npm run release`) refuses without fresh live `.backend-qualification.json` unless overridden via `SCHEGENT_RELEASE_UNQUALIFIED=1` and logged in [`backend-qualification-log.md`](backend-qualification-log.md).
2. **Human assistive-technology (AT) verification**: **UNTESTED / NOT OBSERVED** on all four rows (macOS VoiceOver, Windows NVDA, Windows Narrator, Linux Orca) in [`accessibility-at-matrix.md`](accessibility-at-matrix.md) (review date stands at `2026-11-27`). Automated Playwright axe scans are not WCAG conformance.
3. **Cross-platform & remote host matrix**: **UNOBSERVED** on macOS/Node 22, Linux desktop, Windows desktop, and Remote SSH / Dev Container / WSL hosts ([`qualification-matrix.md`](qualification-matrix.md)).
4. **External OpenTelemetry Collector interoperability**: **UNOBSERVED** beyond loopback HTTP fixture collectors ([`docs/operations/telemetry-export.md`](../operations/telemetry-export.md)).
5. **Independent third-party Criterion 8 architecture review**: **NOT MET** (`docs/architecture/release-posture-engineering-preview.md`).

