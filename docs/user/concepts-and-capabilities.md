# Concepts and Capabilities

This guide explains how Schegent models work, enforces authority across windows, and separates local execution from external egress.

<!-- Source: ../../src/contracts/process-definitions.ts -->
<!-- Source: ../../src/contracts/workflow-controls.ts -->
<!-- Source: ../../src/state/workspace-state.ts -->

## Core domain model

| Concept | What it represents | Where it lives |
|---|---|---|
| **Phase** | One AI-backed execution step: either an inline `instruction` or a workspace `skill`, plus optional backend/model/effort overrides, typed inputs/outputs, `sideEffects`, `capabilities`, `hostVerification`, `evidencePolicy`, retry loop rules, and spend bounds. | Versioned catalog in SQLite (`definitions`, `definition_versions`, `catalog_heads`, `catalog_revisions` after one-time migration from pre-cutover `.schegent/catalog/`); portable via `schegent/v1` YAML. |
| **Workflow** | A directed graph of stable `nodeId` nodes where each node targets a published **Phase** or a child **Workflow**. Connects nodes via prioritized conditional control edges, typed data bindings, optional phase-to-phase context handoffs, and structured control blocks (`Repeat`, `ForEach`, `CandidateBlock`). | Versioned catalog in SQLite (`definitions`, `definition_versions`, `catalog_heads`, `catalog_revisions`); portable via `schegent/v1` YAML (references-only or transitive closure export). |
| **ModelCatalog** | Named model identifier lists grouped by backend (`claude`, `codex`, `agy`) used in Builder and Settings selectors. | `schegent.models` setting and portable `kind: ModelCatalog` YAML. |
| **Queue** | An ordered FIFO work stream (1–20 queues per workspace; `Default queue` [`default`] is always present, up to 100 pending Tasks per queue, max 32,000-character task descriptions). Owns lifecycle (`active-empty`, `idle-pending` [shown as **Waiting to start**], `operator-paused`, `running`), optional scheduled start (7-day horizon), failure policy (`halt-on-failure` or `continue`), and at most one in-flight Run at a time. | Folder-keyed SQLite operational store (`operational_queue_meta`, `operational_tasks`). |
| **Task** | A single queued work item on a Queue carrying a frozen execution plan (`ExecutionEnvelope`), status (`pending`, `in-flight`, `paused`, `completed`, `failed`, `canceled`), and operator metadata. | SQLite operational store (`operational_tasks`). |
| **ExecutionEnvelope (`FrozenRunPlan`)** | The immutable, validated execution snapshot frozen at Task submission: resolved Workflow transitive closure (`FrozenWorkflowClosure`), pinned definition digests and versions, validated inputs, resolved output targets, and execution choices. Publishing a new catalog version never mutates an already queued or running Task. | Embedded inside queued Task and active Run records. |
| **Run (`ConnectedWorkflowRun` / `WorkflowRun`)** | One execution of an admitted Task, tracking invocation frames (root and child Workflows), phase statuses, pause/retry states, declared outputs, recovery handoffs, and control ledger revisions. | SQLite operational store (`operational_runs`, `operational_connected_runs`, `operational_control_ledger_meta`, `operational_control_ledger_roots`, `operational_control_ledger_records`). |
| **Step, Attempt & Reports** | Durable relational records of each executed phase step, individual CLI invocation attempt (backend, model, ACP profile, lane, status, exit code, failure cause, and usage linkage), and saved Historical Reports (`Dashboard → Metrics → Reports → Create snapshot`, surviving 30-day audit retention pruning). | SQLite `steps`, `attempts`, and `report_manifests` tables (Schema 10). |

### Two-kind catalog model (legacy Pipeline retirement)

Schegent supports two authored process kinds: **`Phase`** and **`Workflow`**. Legacy linear `Pipeline` launch, scheduling, continuation, and raw rerun execution paths are retired:

- `kind: Pipeline` YAML documents are rejected on import with `unsupported-kind`.
- Stored Workflows containing legacy `node.pipelineId` nodes load as `invalid` (`legacy-pipeline-field`) in Builder so you can inspect and migrate them, and cannot be launched.
- Historical Pipeline Run records and History entries remain readable and inspectable (with `legacy-pipeline-retired` guidance on rerun attempts).
- `schegent.defaultWorkflowId` replaces the deprecated `schegent.defaultPipelineId` alias (which is honored only when `defaultWorkflowId` is unset and the value resolves to an effective Workflow).

## Local-first and egress boundaries

**Local-first, not offline.** Schegent runs completely locally inside your VS Code extension host with no Schegent-hosted control plane, no Schegent HTTP server, no remote database, and no multi-user tenant service:

- **What works locally without network access:** Authoring and publishing Phases/Workflows in Builder, YAML import/export, inspecting Queues, History, Metrics, System Log, Audit Log verification, SQLite backup/restore, and fixture-based development tests.
- **External egress paths you control:**
  1. **Model provider traffic (always external during live Runs):** The installed backend CLI (`claude`, `codex`, or `agy`) connects directly to its configured model provider API using your CLI login or forwarded credentials. Prompts, referenced inputs, and tool outputs leave your machine through the backend CLI regardless of Schegent's local transcript capture settings (`schegent.logging.rawTranscriptMode`).
  2. **Git remotes:** Authorized Git phases or hooks may interact with configured Git remotes when permitted by your workspace Git approvals and backend authority.
  3. **Optional OTLP metrics export:** Disabled by default (`schegent.telemetry.export.enabled: false`). When explicitly opted in, exports allowlisted metadata-only accounting counters over `otlp-http-json` to your configured endpoint—never prompts, source code, transcripts, or raw paths.

**Expansion boundary:** Supporting remote multi-user orchestration or remote extension hosts requires passing the expansion architecture gate (authentication, tenant isolation, server-side authority, and remote containment qualification). Today, remote VS Code extension hosts (Remote SSH, Dev Containers, WSL) are refused before spawning any backend CLI.

## Multi-window ownership and execution leases

Schegent uses two independent filesystem-backed lease families under `.schegent/ownership/` (5-second heartbeat, 15-second staleness threshold) so multiple VS Code windows open on the same folder never race on mutations:

1. **Window Primacy (`WorkspaceLockManager`):** Held from trusted Stage 2 activation until window disposal. Only the **elected primary window** in a trusted workspace can execute mutating commands, run auto-drain, persist state changes, or recover interrupted Runs. Secondary windows remain live read-only observers and display a secondary-window badge; mutating commands return `secondary-window-readonly`.
2. **Per-Queue Execution Lease (`ExecutionLeaseManager`):** Bound to an individual Queue ID from Run admission through terminal settlement (including while a Run is paused or waiting for operator handoff). Releasing a queue's lease wakes the coordinator for subsequent work without disturbing other queues or window primacy.

### Multi-root workspaces

In a `.code-workspace` with multiple folders, Schegent selects the **first workspace folder** as its canonical root (`getCanonicalWorkspaceRoot()`). `.schegent/` evidence and the folder-keyed SQLite database scope are anchored to that first folder; additional folders are ignored by Schegent. Set `schegent.multiRoot.suppressWarning: true` to hide the one-time activation notice.

<!-- Source: ../../src/state/ownership-registry.ts -->
## Current limitations

- **Platform scope (`0.2.0` Engineering Preview):** Live ACP execution is qualified only on local `darwin/arm64`; Linux, Windows, Intel macOS, and remote VS Code hosts (SSH, WSL, Dev Containers) fail closed at spawn (`acp-open-refused:profile-unqualified`).
- **Execution Lanes & Change Review UI boundary:** Opt-in isolated Git worktree lanes (`schegent.lanes.enabled`) provision and recover per-Run worktrees, while interactive Change Review integration/approval landing stays unwired (`integrationRequestId === null`) in `0.2.0`.
- **Legacy Pipeline compatibility substrate:** `kind: Pipeline` is retired for authoring, import, and UI launch; internal `PipelineDef` / `loadCatalog` compatibility structures remain only for single-node execution and migration safety, while `schegent.auto` redirects Workflow-only workspaces to Queue **Add work**.

<!-- Source: ../../src/host-services/workspace-folder-picker.ts -->
