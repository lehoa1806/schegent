# Qualification matrix

**What was observed, on which platform and Node, and what was not.** The extension declares Node
`^22.22.3 || ^24.15.0` and is built on macOS. A gate record says that `npm run gate` passed on one machine
at one commit; it says nothing about the other five combinations below. This page keeps those
five visible instead of letting one passing run stand for all six.

Each cell has exactly one of two shapes:

- **observed**: the command, the full runtime version, a commit of at least seven hex digits, an
  exit code and a date, all five, taken from a gate record. Nothing is inferred from another cell.
- **unobserved**: the word `unobserved` and the prerequisite someone would need to observe it.

There is no third shape. A cell that says a platform "passed" without those five facts is a defect,
and `tests/lint/qualification-matrix-shape.test.ts` reports it by name.

| OS | Node | State | Command | Runtime | Commit | Outcome | Date | Prerequisite |
|---|---|---|---|---|---|---|---|---|
| macOS | 24 | observed | `npm run gate` | v24.19.0 | a3c839e4 | exit 0 | 2026-12-26 | — |
| macOS | 22 | observed | `npm run gate` | v22.23.2 | 8aa3edab | exit 0 | 2026-12-26 | — |
| Linux | 24 | unobserved | — | — | — | — | — | a Linux host running Node 24, then `npm run gate:record` on it |
| Linux | 22 | unobserved | — | — | — | — | — | a Linux host running Node 22, then `npm run gate:record` on it |
| Windows | 24 | unobserved | — | — | — | — | — | a Windows host running Node 24, then `npm run gate:record` on it (dated decline with reopening triggers recorded in envelope `docs/release/platform-observation-record.md`) |
| Windows | 22 | unobserved | — | — | — | — | — | a Windows host running Node 22, then `npm run gate:record` on it (dated decline with reopening triggers recorded in envelope `docs/release/platform-observation-record.md`) |

The **macOS / Node 22** cell moved from `unobserved` to **`observed`** on **2026-12-26**:
`fnm exec --using=22.23.2 -- npm run gate:record` executed the full `npm run gate` chain cleanly on
local `darwin/arm64` at commit `8aa3edab` (`exit 0`, `19m19s`, including `test:coverage`,
`coverage:headroom`, `test:webview:coverage`, `test:evals`, `test:visual`, `a11y`, `test:perf`,
`test:e2e`, `package:smoke`, and all 23 desktop `test:integration` modules across 4 launches). The
earlier 2026-11-06 plain-Node partial run remains preserved as historical context in the
[Node 22 floor record](../developer/packaging-and-release.md#runtime-and-node-22-floor-qualification).

The **Linux / Node 24** cell stays `unobserved` even though the local container leg has now run both
the unit tier and the Xvfb/Electron extension host. On 2026-11-12 `npm run verify:linux` ran the
unit tier in a Linux container under Node v24.19.0 on aarch64, and on **2026-12-26**
`sh scripts/linux-leg.sh --with-host` ran cleanly at `8aa3edab` (`Linux 7.2.12-orbstack-00394-gbecdd6130068 aarch64`,
Node v24.19.0, OrbStack 2.2.5 / Docker 29.8.2), passing every step (`install`, `install-webview`,
`build`, `sbom`, `typecheck-tests`, `lint`, `contracts`, `test-host` — 24,814 passed / 53 skipped —
and `test-integration` under `xvfb-run` with `host-extension-run ran=true reason=executed rc=0`,
completing all 23 extension-host modules across 4 launches on VS Code 1.125.0 / SQLite 3.51.3); see
the local Linux leg record in envelope `docs/release/platform-observation-record.md`.
Neither container run is a full Linux `npm run gate:record` observation: this repository,
coverage/visual/a11y/perf tiers, and native Linux desktop/CLI runs are absent, and no Linux gate
record was made.

The **Linux / Node 22**, **Linux / Node 24** (native full gate), and **Windows / Node 22 & 24**
cells remain `unobserved`, and each new Linux, Windows, or remote desktop support claim requires
scheduling its own platform-specific qualification per [withdrawn CI controls](../developer/packaging-and-release.md#retired-hosted-ci-and-local-substitutes)
and `RELEASE.md` in this repository.

The Windows / Node 24 and Windows / Node 22 cells stay `unobserved` under a **dated decline**
(not a permanent limit: hosted multi-OS CI is permanently retired, while Windows hardware
verification reopens whenever a Windows machine or contributor becomes available, per
envelope `docs/release/platform-observation-record.md`).
Independent third-party Criterion 8 review also remains open before widening distribution beyond
private-to-author use; see [Preview release-candidate evidence](../developer/packaging-and-release.md#preview-release-candidate-evidence) for the
current bound preview candidate summary and `RELEASE.md`
in this repository for the structured expansion triggers, owners, and qualifying experiments
required to lift any posture hold.

## What the observed cells are, and are not

Both observed cells quote version-3 gate records made on this local `darwin/arm64` machine (remote
extension hosts, including remote `darwin/arm64`, remain unqualified and refused before ACP process
spawn):

- **macOS / Node 24** (`a3c839e4`): `npm run gate`, pinned `.nvmrc`
  Node `v24.19.0` (`nodeDeclared: "24.19.0"`, `nodeMatchesDeclared: true`), `exit 0`, recorded
  `2026-12-26`, clean tree, envelope present, both root and `webview-ui` lockfile installs matched
  (superseding the earlier `2026-12-26` unpinned `v24.21.0` record at `f20fd53b` and matching the earlier pinned
  `v24.19.0` record at `347b8f30`).
- **macOS / Node 22** (`8aa3edab`): `npm run gate`, Node
  `v22.23.2` (`nodeDeclared: "24.19.0"`, `nodeMatchesDeclared: false` — exercised deliberately to
  qualify the declared `^22.22.3` floor), `exit 0`, recorded `2026-12-26`, clean tree, envelope
  present, both root and `webview-ui` lockfile installs matched.

Note that the `macOS / Node 22` run reused the installed `node_modules` trees verified against both
lockfiles (Schegent declares zero native runtime dependencies and uses built-in `node:sqlite`), and
both commits are named explicitly so no reader takes either cell for an observation of a newer
untested tree. `npm run release` reads a record that names the exact commit it prepares and refuses
a record about any other commit, so these cells never stand in for that record. A newer record
replaces them.

## The Node 24 crash note

On Node `24.19.0` on `darwin/arm64`, `test:host` has occasionally died with `Segmentation fault: 11`
and zero test failures. **It is not your change:** diagnosed `2026-08-24` from two macOS crash
reports (`EXC_BAD_ACCESS`, `KERN_INVALID_ADDRESS at 0x1` on a `V8Worker` platform thread inside
V8's concurrent Sparkplug JIT: `ConcurrentBaselineCompiler::JobDispatcher::Run` →
`BaselineCompilerTask::Compile` → `BaselineCompiler::GenerateCode` →
`AssemblerBase::AddEmbeddedObject`, with no JavaScript frame on the faulting stack). Confirm your
case via `ls -lt ~/Library/Logs/DiagnosticReports/node-*.ips` and inspect the faulting thread.
Re-running is the correct response (also noted in [CONTRIBUTING.md](../../CONTRIBUTING.md)), and the crash is not worked around because `--concurrent-sparkplug`
is rejected by both `NODE_OPTIONS` and worker `execArgv`. **A newer patch version is not evidence of a fix**:
a gate record under a later Node proves that run passed, and does not prove the crash is
gone. If the crash recurs during a recorded run, record the re-run beside the cell.

## Filling a cell

1. On the platform and Node to be observed, run `npm run gate:record` at a clean commit.
2. Copy `command`, `nodeVersion`, `head` (at least its first seven characters), `exitCode` and the
   date of `recordedAt` into the cell. Do not copy a result from another platform. Copy what the
   record says about the pinned Node (`nodeMatchesDeclared`), the envelope and each tree's install
   into the section "What the observed cells are, and are not" on the same day, before any later
   `npm run gate:record` overwrites the file. A difference in any of them is carried and printed, not
   refused, so it is said beside the cell.
3. A standalone clone records that the workspace envelope was absent. The gates that read the
   envelope skip or narrow without it: `basename-line-references` sets its corpus floors to what
   `repo/` alone holds, and `doc-references-outside-markdown` judges only the explicit `repo/`
   citations, since a bare one may be true of the envelope it cannot see. Until 2026-11-12 these two
   failed instead (observed in the Linux leg). The cell is still an observation of what did run; say
   so beside it.
4. Installing and running a release candidate is its own observation, recorded in
   [releasing](../../RELEASE.md) and not here.

<!-- Source: scripts/gate-recorder.mjs -->
<!-- Source: scripts/gate-observation.mjs -->
<!-- Source: tests/lint/qualification-matrix-shape.test.ts -->
