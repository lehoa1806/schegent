# Execution Lanes and Change Review

Isolated execution lanes give each Run its own Git working tree outside your primary checkout and freeze completed edits onto a `candidate` ref. If a lane becomes stuck or needs cleanup, see [Troubleshooting and recovery](troubleshooting-and-recovery.md).

<!-- Source: ../../src/contracts/execution-lanes.ts -->
<!-- Source: ../../src/services/execution-lanes/lane-service.ts -->
<!-- Source: ../../src/contracts/change-review.ts -->

## What an execution lane is—and is not

By default (`schegent.lanes.enabled: false`), raising the concurrency cap above `1` means concurrent Runs across queues **share one working tree**, which can produce **conflicting edits to the same files** without isolation. When `schegent.lanes.enabled` is set to `true`, every admitted Run provisions an isolated Git worktree outside the workspace root (under extension storage `lanes/<workspaceId>/<laneId>`).

- **Working-tree separation:** Each admitted lane runs in its own Git worktree rather than overwriting uncommitted files in your primary working tree.
- **Not an OS security sandbox:** A Git worktree still shares your repository's `.git` object store, Git configuration, and local user credentials. Host-spawned Git commands disable repository hooks via `-c core.hooksPath=/dev/null -c core.fsmonitor=false`, though `.gitattributes` clean/smudge filters may still run on checkout. For process-level filesystem and egress restriction on macOS arm64, combine lanes with [Backends and sandboxing](backends-and-sandboxing.md#macos-seatbelt-os-sandbox-seatbelt-darwin).
- **Fail-closed admission (no silent fallback):** If a lane cannot be provisioned, Schegent refuses Run admission with a named `LaneRefusalReason` rather than silently running in your shared checkout.

## Configuring execution lanes

| Setting | Default | Range | Purpose |
|---|---|---|---|
| `schegent.lanes.enabled` | `false` | boolean | Opt in to per-Run isolated Git worktrees. |
| `schegent.lanes.liveCap` | `1` | `1`–`20` | Maximum simultaneous live (`preparing`, `active`, `paused`) lanes. |
| `schegent.lanes.provisioningDeadlineSeconds` | `120` | `1`–`600` | Absolute wall-clock deadline to create a worktree before failing with `provisioning-deadline-exceeded`. |

## Provisioning refusal and failure reasons

Schegent checks repository topology, Git capabilities, and capacity before creating a lane and refuses admission with one of eight typed `PROVISIONING_REFUSAL_REASONS` (`src/contracts/execution-lanes.ts`):

1. `git-version-unsupported` — Git is older than `2.17` (`LANE_GIT_FLOOR`) or unavailable.
2. `nested-repository-unsupported` — the workspace root is a nested repository or unsupported worktree layout.
3. `lane-root-inside-workspace` — the resolved lane path falls inside the workspace root instead of extension storage.
4. `dependency-recipe-unsupported` — a requested lane dependency provisioning recipe is unsupported.
5. `source-revision-unresolved` — `HEAD` or the base revision cannot be resolved (for example, an unborn repository).
6. `submodules-unsupported` — the repository contains Git submodules or gitlinks.
7. `lfs-unsupported` — the repository enables `filter=lfs` attributes.
8. `lane-bound-reached` — live lanes are already at `schegent.lanes.liveCap`.

If worktree creation fails after preflight passes, provisioning fails closed with a runtime failure reason such as `provisioning-deadline-exceeded` (wall-clock deadline reached) or `git-worktree-add-failed`, and interrupted startup states surface as `provisioning-interrupted` for recovery.

## What runs in 0.2.0 (and what remains internal)

When `schegent.lanes.enabled` is `true`, `RunLaneCoordinator` (`src/services/execution-lanes/run-lane-binding.ts`) drives the following lifecycle automatically for each admitted Run:

1. **Worktree provisioning (`provisionLane`):** Creates a dedicated Git worktree under `<globalStorageUri>/lanes/<scopeId>/<laneId>/` with `-c core.hooksPath=/dev/null -c core.fsmonitor=false` (repository Git hooks are disabled during host Git calls; `.gitattributes` filters may still run on checkout).
2. **Candidate freeze (`freezeCandidate`):** On Run completion, freezes the lane's changes onto an immutable `candidate` Git commit ref and records a `candidate_snapshots` entry in SQLite.
3. **Lane status visibility & completion (`completeLane`):** Displays the **Execution workspace & change review** card in **Run Detail** and **History** showing the lane ID, lane state, candidate ID, and comparison revision.
4. **Inspection, recovery, and cleanup:** Use **Command Palette** commands below to inspect lanes, pin/unpin worktrees, reconcile interrupted states, and clean up unpinned clean worktrees (`completeLane` → `releaseLane` → `cleanupLanes` protects `lane-pinned`, `lane-dirty`, and `worktree-locked` lanes as well as SQLite receipts and audit logs).

> **Scope note for 0.2.0 (no interactive UI integration/landing trigger):** `LaneService` and `ChangeReviewService` implement internal seams for integration requests (`requestIntegration`), verification execution (`verifyRequest`), Change Review diff opening (`CMD_OPEN_CHANGE_REVIEW`), approval (`approveRequest`), and guarded branch landing (`landRequest`). By design, `RunLaneCoordinator` never invokes those methods automatically so an agent cannot self-approve or auto-land commits, and `0.2.0` does not yet expose a Command Palette command or Dashboard button to create an integration request. Because `integrationRequestId` stays `null` in the shipped UI, the **Inspect changed files** and **Open diff in editor** buttons in the **Execution workspace & change review** card remain hidden; inspect or merge the frozen `candidate` commit manually with Git after reviewing it.

## Inspecting and recovering lanes

Use the Command Palette (no headless script required):

- **`Schegent: Inspect Execution Lanes`** (`schegent.inspectExecutionLanes`) — read-only inspection (works even in untrusted or secondary windows) showing active, paused, stuck, and cleanable lanes.
- **`Schegent: Recover Execution Lane`** (`schegent.recoverExecutionLane`) — trusted primary-window guided recovery for `provisioning-interrupted`, `cleanup-interrupted`, `root-missing`, `containment-refused`, `blocked`, and `uncertain` landing states (see [Troubleshooting and recovery](troubleshooting-and-recovery.md#stuck-execution-lanes)).
