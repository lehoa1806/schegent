# Qualification matrix

**What was observed, on which platform and Node, and what was not.** The extension declares Node
`^22.22.3 || ^24.15.0` and is built on macOS. A gate record says that `npm run gate` passed on one machine
at one commit; it says nothing about the other five combinations below. This page keeps those
five visible instead of letting one passing run stand for all six.

Each cell has exactly one of two shapes (`FR-R4-F09`, `FR-033`):

- **observed**: the command, the full runtime version, a commit of at least seven hex digits, an
  exit code and a date, all five, taken from a gate record. Nothing is inferred from another cell.
- **unobserved**: the word `unobserved` and the prerequisite someone would need to observe it.

There is no third shape. A cell that says a platform "passed" without those five facts is a defect,
and `tests/lint/qualification-matrix-shape.test.ts` reports it by name.

| OS | Node | State | Command | Runtime | Commit | Outcome | Date | Prerequisite |
|---|---|---|---|---|---|---|---|---|
| macOS | 24 | observed | `npm run gate` | v24.19.0 | 5a8af6b0 | exit 0 | 2026-11-01 | — |
| macOS | 22 | unobserved | — | — | — | — | — | a macOS machine running Node 22, then `npm run gate:record` on it |
| Linux | 24 | unobserved | — | — | — | — | — | a Linux host running Node 24, then `npm run gate:record` on it |
| Linux | 22 | unobserved | — | — | — | — | — | a Linux host running Node 22, then `npm run gate:record` on it |
| Windows | 24 | unobserved | — | — | — | — | — | a Windows host running Node 24, then `npm run gate:record` on it (dated decline with reopening triggers in [platform observation record](../operations/platform-observation-record.md#what-would-change-this)) |
| Windows | 22 | unobserved | — | — | — | — | — | a Windows host running Node 22, then `npm run gate:record` on it (dated decline with reopening triggers in [platform observation record](../operations/platform-observation-record.md#what-would-change-this)) |

The macOS / Node 22 cell stays `unobserved` even though the floor was exercised on 2026-11-06. The
[Node 22 floor record](node-floor-record.md) covers a plain-Node run of `test:host`, `build` and
`sbom` under Node 22.23.2. It is not a gate observation: `npm run gate` did not run, and
`npm run gate:record` recorded nothing. A cell holds only what a gate record says.

The Linux / Node 24 cell stays `unobserved` for the same reason. On 2026-11-12 `npm run verify:linux`
ran the install, the build, the SBOM, both typechecks, lint, `contracts:check` and `test:host` in a
Linux container under Node v24.19.0 on aarch64, and what it saw is in the
[platform observation record](../operations/platform-observation-record.md#local-linux-leg-2026-11-12).
`FR-R9-05` (2026-12-11) added an opt-in `--with-host` Xvfb/Electron extension-host flag to
`scripts/linux-leg.sh` that unconditionally records `host-extension-run ran=true|false`, keeping
unit-tier runs distinct from host runs. Neither a unit-tier container run nor an unrun host flag is
a full Linux `npm run gate:record` observation: the workspace envelope is absent and no gate record
was made.

The full Node 22 gate remains outstanding (`macOS / Node 22` and `Linux / Node 22` remain
`unobserved`), and each new Linux, Windows, or remote desktop support claim requires scheduling its
own platform-specific qualification per [withdrawn CI controls](withdrawn-ci-controls.md#local-only-hardening-and-explicit-reversal-triggers-fr-r9-05-2026-12-11)
and `docs/architecture/release-posture-engineering-preview.md` in the planning envelope.

The Windows / Node 24 and Windows / Node 22 cells stay `unobserved` under a **dated decline**
(not a permanent limit: hosted multi-OS CI is permanently retired, while Windows hardware
verification reopens whenever a Windows machine or contributor becomes available, per
[platform observation record](../operations/platform-observation-record.md#what-would-change-this)).
Independent third-party Criterion 8 review also remains open before widening distribution beyond
private-to-author use; see [Preview release-candidate evidence](preview-rc-evidence.md) for the
current bound preview candidate summary and `docs/architecture/release-posture-engineering-preview.md`
in the planning envelope for the structured expansion triggers, owners, and qualifying experiments
required to lift any posture hold (`FR-R8-03` / `03-08`, `03-09`).

## What the one observed cell is, and is not

The macOS / Node 24 cell quotes a version-3 gate record made on this machine: `npm run gate`,
Node v24.19.0 on local `darwin/arm64`, exit 0, recorded 2026-11-01 at commit `5a8af6b0`. That
observation covers a **local** macOS arm64 desktop host only: remote extension hosts (where
`vscode.env.remoteName` is set, including remote `darwin/arm64`) are explicitly unqualified and
refused before ACP process spawn. The record states
four more facts beside those five, and they are copied here because the record is one ignored,
overwritable file (`.gate-attestation.json`) and the next `npm run gate:record` replaces it:

- **Pinned runtime.** The Node that ran, v24.19.0, is the Node the repository pins in `.nvmrc`
  (24.19.0). The record states both and says they match.
- **Clean tree.** The working tree was clean when the gate ran.
- **Envelope.** The workspace envelope was present, so the gates that read it ran.
- **Installs.** Both installed trees, the root and `webview-ui`, matched their lockfiles.

That commit is **older than the commit a release is prepared at**, and it is named so that no reader
takes the cell for an observation of the current tree. `npm run release` reads a record that names
the commit it prepares and refuses a record about any other commit, so this cell never stands in for
that record. A newer record replaces it.

## The Node 24 crash note

On Node 24.19.0 on arm64 macOS, `test:host` has died with `Segmentation fault: 11` and zero test
failures. The diagnosis, and what to do when it happens, is in
[the crash note in CONTRIBUTING.md](../../CONTRIBUTING.md) (the `Segmentation fault: 11` paragraph).
It is not worked around. **A newer patch version is not evidence of a fix**: a gate record under a
later Node proves that run passed, and does not prove the crash is gone. If the crash recurs during a
recorded run, the re-run is recorded as such, as that note instructs.

## Filling a cell

1. On the platform and Node to be observed, run `npm run gate:record` at a clean commit.
2. Copy `command`, `nodeVersion`, `head` (at least its first seven characters), `exitCode` and the
   date of `recordedAt` into the cell. Do not copy a result from another platform. Copy what the
   record says about the pinned Node (`nodeMatchesDeclared`), the envelope and each tree's install
   into the section "What the one observed cell is, and is not" on the same day, before any later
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
