# Schegent Architecture

Schegent is a local VS Code extension host that turns catalog definitions into
queued backend-CLI executions. The product has no listening server and no
remote control plane: operator actions enter through contributed VS Code
commands or the sidebar and Dashboard webviews, then cross typed host-side
boundaries before they may change persisted state or spawn a backend process.
Remote, multi-user, or service-hosted operation remains behind the expansion architecture gate.

<!-- Source: package.json -->
<!-- Source: src/extension.ts -->
<!-- Source: src/activation/stage2-producers.ts -->
<!-- Source: src/activation/ui-wiring.ts -->

## Runtime shape

Activation starts in `src/extension.ts`. It resolves the canonical workspace,
constructs logging and evidence services, acquires the workspace ownership
lease, loads workspace state and the effective catalog, composes the queue and
workflow controller, and finally registers operator commands and webviews. A
workspace-less window receives only the reduced UI and evidence wiring that can
operate without a project root.

Stage 2 splits on the ACT, not on construction. The graph is built
eagerly whether or not the workspace is trusted — that is what keeps the
read-only surfaces working in an untrusted window — and everything that *does*
something moved into `src/activation/stage2-producers.ts`: the election, the
terminal-transition replay, the evidence-backlog replay, the catalog refresh, the
four recovery installers, and the backend capability probe. The producer half
runs when the workspace is trusted, and exactly once more if trust is granted
later, through a single `onDidGrantWorkspaceTrust` subscriber. The criterion for
the split is stated at the top of that module: a unit is a producer if it writes
to a workspace-influenced path, spawns a child process, or arms a timer that
fires one of those. Read-side timers stay on the eager side.

The election moved with them, because acquiring the resource *is* a write:
`store.ownership.acquire` creates `.schegent/` and writes a generation file, and
being primary is what authorizes the four installers behind it. Before window primacy gating was enforced
an untrusted window elected.

Election precedes recovery: the primacy claim is the producer half's
first statement, taken immediately after the lock and lease managers are
constructed, and every recovery
installer — the scheduled-start re-arm, the credit-watchdog reattach, the
delayed-retry resume, and the persisted-run sweep — is gated on its result. A
non-primary window installs no recovery timers and leaves persisted deadlines
addressable for the primary; the resume path additionally claims its queue's
execution lease before marking anything in flight, so activation ordering is
defence in depth rather than the only defence. The scheduled-start coordinator
re-verifies primacy with the authoritative fenced predicate at fire time.

The fence reaches the point of effect. `WorkspaceStateStore.setRun`
and `updateQueue` both take a **required** ownership claim and verify it inside
the serialized link that performs the write, so a revived stale host is refused
at the commit rather than merely late; a call site that provably holds no lease
names its reason from a closed set in `src/state/ownership-claim.ts`, and a test
pins that set. The read side declines a record stamped at a superseded
generation and records the decline as evidence, which is the answer to the write
that lands between the verify and the update — the window a memento with no
conditional write cannot close.

Output targets are re-judged where they take effect.
`RunDriver.dispatchObserved` re-walks every declared target's component chain
immediately before the frozen plan reaches the runner; a refusal fails the Run
with a named cause recorded in evidence, before the child exists. The frozen
plan is read, never rewritten.

The production **runtime value-edge** dependency direction is intentionally one-way
(enforced across the eight governed layers — `controller -> services -> {queue, runner, metrics} -> {parser, state} -> config -> {contracts, lib}` — by
`tests/lint/layer-dependency-direction.test.ts`, with remaining legacy reverse value edges frozen under a shrink-only `LAYER_IMPORT_ALLOWLIST` and `contracts/` type-only reverse edges ratcheted under `CONTRACTS_REVERSE_TYPE_EDGE_CEILINGS`):

```text
VS Code commands / sidebar / Dashboard
                    |
                    v
      validation + trust + primacy gates
                    |
                    v
         catalog and run-plan services
                    |
                    v
        queue admission and scheduling
                    |
                    v
        workflow controller / run driver
                    |
                    v
       backend runner -> local CLI process
                    |
                    v
     state, audit, transcript, runtime log
```

### System and ownership boundaries

```mermaid
flowchart LR
    U["Operator and VS Code Workspace Trust"]
    UI["Svelte sidebar and dashboard"]
    Router["Host validators, command router and permissions"]
    Catalog["Versioned catalog and frozen workflow closures"]
    Engine["Desktop workflow composition, control ledger, queues and run driver"]
    Guard["Phase runner, consent, scanner/spawn admission and live fence"]
    ACP["ACP over stdio (bounded stream + authority gate)"]
    Vendors["Claude / Codex bridge or native Agy CLI"]
    Model["Configured model provider"]
    DB[("SQLite under VS Code global storage (v10)")]
    Files[("Workspace files, Git lanes and .schegent evidence")]
    OTLP["Optional user-authorized OTLP collector"]
    U --> UI
    U --> Router
    UI -->|"validated IPC v3"| Router
    Router --> Catalog
    Router --> Engine
    Catalog -->|"immutable FrozenWorkflowClosure"| Engine
    Engine <-->|"BEGIN IMMEDIATE + ownership fence"| DB
    Engine --> Guard --> ACP --> Vendors
    Vendors --> Model
    Vendors --> Files
    Guard --> Files
    Engine -->|"revisioned v4 snapshots, logs and CMD_ACK"| UI
    DB -->|"redacted metadata-only metrics"| OTLP
```

The system boundary diagram tracks the same ownership commitments tested in
[`docs/user/workflows-and-use-cases.md`](docs/user/workflows-and-use-cases.md):
desktop activation (`src/activation/sqlite-cutover-wiring.ts`) constructs
`ProductionWorkflowComposition` exclusively through
`createDesktopWorkflowComposition`, making Workspace Trust, live filesystem
primacy/queue fencing (`createDesktopOwnershipFenceForStore`), durable SQLite
handoffs, `PhaseHandoffCoordinator`, and `post-cutover-strict` authority
mandatory at compile time and runtime.

`src/activation/` is the composition root, **together with `wireStage2()` in
`src/extension.ts`, which is still part of it.** Late-bound `bind[A-Z]*` setters
returned by `src/activation/` wiring modules are checked for live call sites in
`src/extension.ts` / `src/activation/` by
`tests/lint/activation-late-binding-wiring-census.test.ts`. Domain modules do not construct VS
Code adapters themselves (`src/state/` now carries zero runtime `vscode` imports; the trust, folder-picking, and confirmation-config adapters live under `src/host-services/`).

That sentence used to stop at the first clause, and it overstated the shipped shape:
`src/activation/` was twelve focused modules totalling ~2,200 lines while
`wireStage2` was a single 1,221-line function doing the same kind of work in the
entry file. Subsequent extraction reconciled the two by moving, not by rewording — the largest
independent span became `src/activation/sidebar-router-wiring.ts` — and by pinning
the remainder under a shrink-only bound in `tests/lint/source-loc-budget.test.ts`, so
the sentence becomes unqualifiedly true by extraction rather than by editing. Until
it does, the qualification stays (extraction measurements and facade-removal decisions are preserved in the workspace envelope's `docs/architecture/` records). `src/host-services/` holds four focused VS Code host adapters (`catalog-fs-adapter.ts`, `capability-trust-resolver.ts`, `confirmations-config.ts`, `workspace-folder-picker.ts`); other configuration, storage, notification, command, and lifecycle facilities are wired at the composition root by the module that needs them, which is the only composition model that ships (the earlier unused nine-member `HostServices` facade was removed).
`src/headless/` exposes
process validation/import/export and run-launch entrypoints over the same
services without importing `vscode`.

<!-- Source: src/extension.ts -->
<!-- Source: src/activation/backend-wiring.ts -->
<!-- Source: src/activation/ui-wiring.ts -->
<!-- Source: src/headless/process-definition-api.ts -->
<!-- Source: src/headless/process-yaml-api.ts -->
<!-- Source: src/headless/workflow-run-api.ts -->

## Source ownership map

Every top-level production directory has one primary architectural role. The
table is an ownership map, not permission for cross-layer shortcuts.

| Directory | Primary responsibility |
|---|---|
| `src/activation/` | Extension-host composition and lifecycle wiring. |
| `src/audit/` | Structured audit envelopes, rotation, raw transcripts, and diagnostic evidence writers. |
| `src/catalog/` | Versioned Phase and Workflow catalog persistence and lifecycle state (plus transitional internal Pipeline loader compatibility). |
| `src/commands/` | Contributed VS Code command handlers. |
| `src/config/` | Settings schemas, effective catalog projections, Pipeline snapshots, and definition validators. |
| `src/contracts/` | Shared host/webview, runner, state, audit, and catalog types plus validators. |
| `src/controller/` | Run and Phase orchestration, retries, pause/resume controls, and terminal transitions. |
| `src/headless/` | VS Code-independent facades over process, run and Round 6 services. They began as seams for parity tests and non-editor callers, and they are now also production facades: `src/activation/sqlite-cutover-wiring.ts` and `src/activation/round6-visibility-wiring.ts` import them, and `src/ui/sidebar/commands/` imports their types and the usage-accounting query. Nothing is published from them. |
| `src/host-services/` | Four focused VS Code host adapters: `catalog-fs-adapter.ts` (on the checked `safe-open` path), `capability-trust-resolver.ts`, `confirmations-config.ts`, and `workspace-folder-picker.ts`. Not a general host facade: every other host facility is constructed where it is used. |
| `src/lib/` | Cross-cutting redaction, path-safety, runtime-log, and small utility modules. |
| `src/metrics/` | Read-only derivation of task, phase, cost, and coverage metrics from retained evidence. |
| `src/monitor/` | Bounded subprocess activity, transport, and progress observation. |
| `src/parser/` | Backend output, audit line, usage, reset-time, rate-limit, and error parsing. |
| `src/queue/` | Queue registry, task lifecycle, admission capacity, ordering, and scheduling state. |
| `src/runner/` | Backend-specific argv construction, spawn environment, prompt composition, and output collection. |
| `src/services/` | Application services for guarded starts, process YAML, checkpoints, retention, and projections, plus the Round 6 stack (SQLite store, ACP runtime, lanes, reporting, telemetry export). The subdirectories are listed in the next table. |
| `src/state/` | Workspace memento records, forward migrations, ownership leases, run history, and recovery journals. |
| `src/telemetry/` | In-memory local process resource sampling and platform shims. |
| `src/ui/` | Status bar, notifications, sidebar IPC, Dashboard bridge, HTML, CSP, and immutable view projections. |
| `src/watchdog/` | Credit polling: `/status` classification, the per-Run 24-hour polling window, and the poll timer. |

<!-- Source: src -->

### Services subsystems

`src/services/` holds many loose files for single-purpose services, and these
subdirectories for larger subsystems. Features named `F<NN>` are Round 6 features.

| Subdirectory | Purpose |
|---|---|
| `src/services/acp-runtime/` | Agent Client Protocol client: connection, stdio transport and bridge, built-in agent profiles, and the fail-closed permission policy (F13). |
| `src/services/artifact-lifecycle/` | Artifact records, pins, availability, deletion plans, and preservation of legacy artifacts (F05). |
| `src/services/audit-export/` | Shared schema-v3 metadata-only counts-only audit export sanitizer used by audit export commands and diagnostics bundles. |
| `src/services/change-review/` | Read-only review of the changes a Run made: diff inventory, comparison revisions, content handles, and the view-request gate (F12). |
| `src/services/containment-qualification/` | Per-backend containment qualification, acceptance bindings, the spawn admission gate, and `AcpAuthorityGate` (F09). |
| `src/services/decision-record/` | Opens a queue row's `decisions.md` through the root-bounded safe open for a read-only presenter. |
| `src/services/diagnostics-bundle/` | Plans, collects and writes a redacted diagnostics bundle for one Run. |
| `src/services/evidence-health/` | Tracks the health of each evidence sink (audit, transcript, runtime log, and others). |
| `src/services/evidence-maintenance/` | Scheduled pass that runs the session retention sweep and the transport log pass. |
| `src/services/execution-lanes/` | Isolated execution lanes: lane lifecycle, candidate freezing, the integration store and requests, and landing (F10). |
| `src/services/failed-row-census/` | Read-only census of how each failed queue row was later resolved. |
| `src/services/failure-record/` | Writes and retains the failure record for a failed Phase and builds the matching notice. |
| `src/services/history/` | Resolves the audit pointer of a history entry and maintains history descriptions. |
| `src/services/os-sandbox/` | Optional macOS Seatbelt (`sandbox-exec`) subprocess containment wrapper, per-Run scratch `HOME`/`TMPDIR` staging, pinned Claude settings, and loopback HTTPS `CONNECT` egress allowlist proxy. |
| `src/services/phase-context/` | Phase-context handoff: manifests, acceptance, delivery plans, review-loop history, and attempt result publication (F15). |
| `src/services/phase-log/` | Phase log selection, display projection, and the live-log batcher, cursor and segment index (F07). |
| `src/services/process-yaml/` | Import, export and preflight of Phase, Workflow and model-catalog YAML packages. |
| `src/services/recovery-handoff/` | Recovery handoff envelopes, identity, pins, and settlement (F08). |
| `src/services/reporting/` | Report engine, saved reports, off-thread typed read-only SQLite snapshot worker (`dist/run-snapshot.worker.js`, bounded with V8 `resourceLimits`), and the CSV/JSON export pipeline over the run store (F11). |
| `src/services/run-output/` | Resolves and probes the declared outputs of a Run, with a per-check time bound. |
| `src/services/run-request/` | Validates Run request inputs, output targets, and workspace containment. |
| `src/services/runtime-resource-budgets/` | Bounded-window primitive, resource inventory, and pressure status (F03). |
| `src/services/session-cleanup/` | Best-effort removal of a Run's session tree and raw transcript. |
| `src/services/session-retention/` | Age and size retention sweep over session artifacts. |
| `src/services/shared-memory-storage/` | Shared storage contract boundary: consumer projections, untrusted-workspace read-only guard, and cross-feature fixtures (F02). |
| `src/services/sqlite-store/` | The `node:sqlite` operational store: driver, location resolver, schema and migrations, writer coordination, transaction units, backup and restore (F04). |
| `src/services/telemetry-export/` | Optional OTLP/HTTP JSON metrics exporter: destination policy, mapping, batching, retry, and the transport (F14-A). |
| `src/services/telemetry-host/` | Host side of export: SQLite-backed durable ledger, cardinality dictionary and private file spool (F14-B). |
| `src/services/usage-accounting/` | Revisioned usage and cost ledger, corrections, and bounded aggregate reads (F06). |
| `src/services/workflow-execution/` | Composable Workflow execution: binding resolution, condition evaluation, connected Runs, control ledger, and continuation. |

<!-- Source: src/services/sqlite-store/index.ts -->
<!-- Source: src/services/acp-runtime/acp-client.ts -->
<!-- Source: src/services/execution-lanes/index.ts -->
<!-- Source: src/services/telemetry-export/index.ts -->
<!-- Source: src/services/usage-accounting -->

## Operator request boundary

There are two interactive entry paths. Contributed commands are registered by
the activation wiring and call command handlers directly. Webview requests are
typed `SidebarCommand` values carrying a known command type and correlation ID;
the sidebar router dispatches them through the handler registry.

For every command classified as mutating, the sidebar route checks Workspace
Trust first and authoritative-window primacy second. Both checks fail closed:
an absent callback, thrown check, or non-true answer rejects the mutation. The
mutation executor serializes acknowledged work and preserves correlation IDs.
Read-only commands do not acquire mutation authority merely because they share
the same transport.

Direct command-palette commands have their own guards and must be evaluated
individually. Queue admission goes through `GuardedRunService`, which validates
the request, refuses a fresh foreign workspace lock, addresses the requested
queue's pause state, and enforces the scheduled-start horizon. Reset and Git
approval have explicit host dialogs rather than relying on a webview click.

The acknowledgement a route posts is the host command's own answer, narrowed to
one closed vocabulary — `accepted`, `no-op`, `refused`, `failed` — by a single
converter rather than by each route. Eligibility is decided once, host-side, and
the route reports that decision; a second oracle at the boundary would be a
second way to be wrong. Two shapes carry no value of their own and are converted
in the same place: `undefined` from the Workspace Trust gate becomes a refusal,
and a result no reading covers becomes `failed`. The asymmetry is deliberate —
an unrecognized result is a wiring defect, and a false `failed` is recoverable
where a false `accepted` is not. Non-accepting reasons are codes, never error
messages, because the reason crosses to the webview and a message from that
layer carries paths; the sanitized message goes to the log.

A confirmable action's key is likewise one declaration. `src/contracts/action-keys.ts`
holds the tuple; the host allowlist is a set built over it and the webview's
`ActionKey` union is a generated whole-file mirror of it, so the two sides cannot
be edited apart without a `contracts:check` failure that names the stale file.

<!-- Source: src/contracts/sidebar-ipc.ts -->
<!-- Source: src/contracts/sidebar-command-metadata.ts -->
<!-- Source: src/contracts/command-outcome.ts -->
<!-- Source: src/contracts/action-keys.ts -->
<!-- Source: src/ui/sidebar/message-router.ts -->
<!-- Source: src/ui/sidebar/mutation-command-executor.ts -->
<!-- Source: src/services/guarded-run-service.ts -->
<!-- Source: src/commands/reset.ts -->
<!-- Source: src/activation/git-approval.ts -->

## Catalog and immutable execution plans

The public catalog and Builder surface expose two definition kinds: Phase and
composable Workflow (legacy Pipeline was retired as a user-facing
third kind, while `loadCatalog` retains `'pipeline'` as an internal execution
and migration compatibility substrate; a few older user-facing Pipeline surfaces remain, listed in
[Current limitations](docs/user/concepts-and-capabilities.md#current-limitations)). Each kind has versioned published
content, an optional draft, and lifecycle state. The effective projection
supplies only runtime-eligible definitions. Lifecycle writes use expected
versions or revisions so stale editors are rejected rather than overwriting a
newer decision.

A composable `Workflow` DAG contains nodes whose `target.kind` is either
`'phase'` or `'workflow'` (nested child workflow invocation). A Workflow Run
passes through these hops, in order. Files are under
`src/services/workflow-execution/` unless a full path is given.

1. `launchWorkflow` (`workflow-launcher.ts`) calls `validateRunRequest`
   (`src/services/run-request/run-request-validator.ts`).
2. Validation calls `createFrozenWorkflowClosure`
   (`src/config/pipeline-snapshot.ts`). It snapshots the root Workflow, every
   transitively referenced child Workflow and every referenced Phase into an
   immutable `FrozenWorkflowClosure`. `launchComposableWorkflow`
   (`workflow-launcher.ts`) then starts the connected run.
3. `dispatchComposableNode` (`connected-run-coordinator.ts`) dispatches each
   ready node. It claims the node with a compare-and-set on the connected-run
   record, then calls its `dispatchPhase` dependency.
4. For a Phase node, `startPhaseAttempt` (`phase-attempt-start.ts`) builds the
   attempt's transient `RunRequest` (`buildPhaseAttemptRequest`) and calls
   `startPhaseNodeRun` (`node-run-starter.ts`). That synthesizes the Phase's
   snapshot, adds it to the request and calls `startPipelineRun` in the same
   file, which validates the request into an immutable `ExecutionEnvelope`. The envelope holds the expanded
   snapshot, the frozen inputs, supplemental inputs, outputs, instructions,
   timestamp and published catalog version.
5. `GuardedRunService.scheduleOrEnqueue`
   (`src/services/guarded-run-service.ts`) hands the attempt to
   `QueueManager.enqueue` (`src/queue/queue-manager.ts`).
6. `WorkspaceStateStore` (`src/state/workspace-state.ts`) holds the queue under
   `schegent.queue`, and the `ConnectedWorkflowRun` records with their per-node
   `WorkflowInvocationFrame` entries under `schegent.connectedRuns`. Its
   `compareAndSetConnectedRun` is the claim in hop 3.
7. Evidence is written by `AuditLogWriter` (`src/audit/audit-log-writer.ts`)
   and `RawTranscriptWriter` (`src/audit/raw-transcript-writer.ts`).

The enqueue boundary persists the frozen snapshot, and execution consumes that
frozen value instead of re-reading a changed live catalog. For composable
Workflows, launch first prepares the unstarted control-ledger root (`prepareRootLink`
/ `activateRootLink`) and admits the initial attempt (`prepareAttempt` / `commitAttempt`),
then `admitComposableWorkflowLaunchAtomically` publishes the connected run parent,
the first queue task, and the linked active control-ledger transition in one
atomic SQLite batch under the live ownership fence.
On restart, recovery classifies each ledger root's parent with tri-state presence
(`present` | `unreadable-refused` | `absent`): only genuinely `absent` unstarted
roots are eligible for orphan cleanup, while `unreadable-refused` (e.g. corrupt or
future-schema) parents and their linked permits/waiters are preserved untouched and
surfaced via metadata-only diagnostics:

```mermaid
flowchart TD
    A["Author or import Phase / Workflow"] --> B["Preflight YAML, validate graph and publish version"]
    B --> C["Launch via CMD_LAUNCH_WORKFLOW or headless API"]
    C --> D{"Validate IPC v3, trust, primacy, live fence, inputs and 20-root cap"}
    D -->|refused| N["Return typed refusal + CMD_ACK rejected (0 effects)"]
    D -->|accepted| E["Freeze FrozenWorkflowClosure + prepareRootLink unstarted control root & attempt"]
    E -->|crash or restart| R["Startup recovery: tri-state parent check preserves refused/future parents; cleans absent unstarted orphans"]
    E --> F["Atomic SQLite publication batch: connected parent + first queue item + activateRootLink"]
    F --> G{"Primary drain, queue lease, consent, handoff eligibility and quota"}
    G -->|deferred| W["Wait on queue, retry deadline or quota wakeup (spawnedDirectly: false)"]
    W --> G
    G -->|admitted| H["Dispatch ACP turn via SpawnGatedRunner + AcpAuthorityGate"]
    H --> I["Bounded stream buffer + usage parser + ResultOperator contract evaluation"]
    I -->|next node / Repeat / ForEach / Candidate fallback| G
    I -->|retryable or freeze failed| W
    I -->|uncertain effect or intervention| P["Pause (recovery-uncertain-effect) + hold permit; operator recovers"]
    I -->|terminal| K["Settle attempt, run, history, audit and lane candidate"]
    P -->|validated resume or schegent.recoverExecutionLane| G
    K --> L["Project revisioned v4 snapshot and usage metrics to editor"]
```

A Phase definition's `sideEffects` declaration selects mutation planning,
operator consent, rollback checkpoint behavior, and the refusal of a
Git-capable phase on a runner that cannot perform Git writes. It does not
restrict the spawned process by itself; actual backend permission posture comes
from the argv used by that backend adapter.

<!-- Source: src/catalog/catalog-store.ts -->
<!-- Source: src/contracts/catalog-lifecycle.ts -->
<!-- Source: src/contracts/run-request.ts -->
<!-- Source: src/services/run-request/run-request-validator.ts -->
<!-- Source: src/services/workflow-run-factory.ts -->
<!-- Source: src/services/mutation-plan.ts -->

## Queues, Runs, and scheduling

The queue registry contains at least one queue and at most `MAX_QUEUES = 20`.
Each queue is sequential: it can have at most one in-flight Task. Workspace-wide
capacity is independent and is held in workspace state under
`schegent.queue.globalConcurrencyCap`, default `1`, range `[1, 20]`. It is not a
`settings.json` key: the value is chosen in the Settings page's Queues section,
saved through `CMD_SAVE_QUEUE_SETTINGS`, and read back from that same memento by
the predicates the drain gates on. The default keeps parallel work opt-in;
raising the value allows different queues to run at the same time against the
same operator-owned working tree.

Queue state is addressed by queue ID. Pending Tasks retain order, one task may
be marked in flight, and queue lifecycle distinguishes ordinary idle state,
held `idle-pending`, active execution, and operator pause. An explicit start
intent decides whether enqueueing should start now, schedule a start, cancel a
schedule, or remain queued. Scheduled starts beyond seven days are refused
before any queue write.

The auto-drain coordinator is the single policy site that turns eligible queued
work into run admission. It checks queue and workspace capacity, claims a
per-queue execution lease, asks the controller to admit the task, and releases
or transitions ownership at the appropriate terminal boundary. A paused queue
does not block a sibling queue, and a queue never runs two Tasks concurrently.

**A queue can stop itself on a failed Task.** `drainQueueOnce` asks
nine ordered questions before starting a Task; the ninth, step 2a, sits between
the operator-pause check and the pending-head selection. It derives a per-queue
`QueueFailurePolicy` (`halt-on-failure`, the workspace default, or `continue`)
from `QueueState.failurePolicy` and evaluates `evaluateQueueHalt` over the
queue's current rows (`src/queue/queue-halt-policy.ts`): under `halt-on-failure`,
a row that ended `failed` refuses every further start on that queue until an
operator retries or removes it, with `canceled` explicitly excluded from the
blocking set. Nothing about the halt is stored — it is recomputed from the
queue's own rows on every drain attempt, so retrying or removing the failed row
clears it with no code of its own. The check reads only state step 1 already
fetched, costs no additional store call, and sits before the execution-lease
acquire, so a halted queue's lease is never touched and no other queue's drain
is affected. `QueueStartFailure` (`src/services/queue-start-failure-registry.ts`)
is a discriminated union of the pre-existing admission-refusal variant and a new
`halted` variant carrying the failed Task's id and sanitized name, reported
through the same queue-surface channel an admission refusal already used — no
new lifecycle value, no new audit event.

**Task status transitions are one closed table.** `QueueManager`'s
status writers — `markInFlight`, `pause`, `finish`, and `retry` — and
`restart-canceled-task.ts`'s return-to-pending writer each consult
`decideTaskTransition` (`src/queue/task-transition-decision.ts`), a pure,
effect-free classifier mirroring `decidePhaseControl`'s shape exactly, before
writing anything. It reads a task's current status and (for `mark-in-flight`)
whether the queue's one execution slot already belongs to a different task, and
returns either eligibility or one reason from a closed vocabulary —
`task-not-found`, `illegal-source-status`, `in-flight-ownership-conflict` —
folded into the existing `QueueMutationRejectReason` union rather than a
second, parallel type. A legacy fourth reason and the input that
produced it: the classifier used to also read whether the addressed queue owned
the task, but every caller resolves the row out of the queue it addresses and
derived that answer from the same resolution, so the input was a tautology and
`queue-mismatch` a refusal nothing could return. The queue manager's runtime
copy of the vocabulary went with it — the set it classifies rejections with is
now derived from the union itself, so the two cannot drift. A census test
(`tests/lint/task-transition-decision-census.test.ts`) fails if a future
writer bypasses it. The one safety invariant this closes is a *different*
task stealing a queue's one execution slot; `mark-in-flight`'s own source-
status allowlist stays wide open to `pending`, `in-flight`, `paused`, and
`failed` because this product's own resume mechanisms legitimately re-admit
a task from each of those statuses (a delayed-retry countdown that never
moved the row off `in-flight`, an operator resume after a mid-phase pause
that did, and a direct resume of a halted, `failed` run) — only `completed`
and `canceled` are finished in both senses and stay refused, the same split
`isOperableRunStatus` already draws for Runs. Deletion (any visible status to
absent) is a row removal, not a status write, and is not decided by this
classifier — it stays `task-deletion.ts`'s concern, which already brings an
in-flight task's run to cancellation and releases its execution lease before
the row is removed, for any Run status short of terminal. Task-deletion consolidation made that
the *only* deletion route. A second one existed — `QueueManager.remove`, its
storage primitive `WorkspaceStateStore.removePendingRequest`, and a
`queueRemover` capability the sidebar router declared and the wiring supplied —
which dropped the row without cancelling the run, releasing the lease, or
refreshing the queue's lifecycle, and reported "no such task" and "not
removable" as one boolean. It was reachable only through a fallback branch the
wiring made unreachable; all five sites are gone, and an unwired host now
refuses `CMD_REMOVE_QUEUE_ITEM` with `queue-ops-unavailable` rather than
deleting a task a weaker way.

**What a Run leaves on its Task is one concept, not two lines.** A queue's
single execution slot means a Run is disposed as soon as the next Task starts,
so anything about a finished Task that must outlive it is copied onto the row at
the moment it ends: `terminalCapture` (`src/queue/terminal-capture.ts`) pairs
the settled-phase count with the degraded-phase list and
`finish` spreads both into the same object literal as the terminal status, so no
reader observes a row carrying the status but not the evidence. `retry` drops
both together through `withoutTerminalCapture`, since a fresh attempt is not
degraded by, and has not reached the phase count of, a previous one — and both
are *removed* rather than emptied, so a pre-feature record still re-persists
byte-identical. A `continue-degraded` Phase produces a Task that **completed**,
so it does not halt its queue under `halt-on-failure`; that trade is the reason
the durable mark exists, and a Phase whose unsatisfied condition should stop the
queue declares `fail` instead.

**Queue cleanup is addressed, and workspace-wide reset is a separate
operation.** Queue Detail's Clean All clears *the queue the
operator is looking at* via `CMD_CLEAR_QUEUE { queueId }`, handled by
`src/commands/clear-queue.ts`; `schegent.clearAll` remains the one
workspace-wide reset and is no longer reachable from Queue Detail. The two
are deliberately distinct rather than one command with an optional
`queueId`, at every layer: separate IPC commands, separate orchestrators,
and separate audit events (`queue-cleared` vs `queue-cleared-all`), because
an omitted or defaulted queue id is precisely the failure this closes — an
operator wiping one queue and silently resetting the workspace. The
`no-unaddressed-queue-command.test.ts` gate fails the build on a webview
queue-lifecycle sender that does not name its queue.

The queue-scoped orchestrator mirrors the workspace-wide one's sequence —
confirm, cancel active work, wait for a bounded runner acknowledgement,
write once, emit — but every step is addressed. Its runner-ack probe
(`src/controller/queue-runner-ack.ts`) races the queue-addressed
`controller.isDriving(queueId)` rather than the workspace-wide
`controller.running` getter, so cleaning one queue never waits on, or
reports on, a sibling's still-executing Run; the poll budget and the
runner-state vocabulary the two probes share live in
`src/controller/runner-ack-shared.ts` so a change to either is made once.
The state write is a single `QueueManager.clearQueue(queueId)` memento
write that clears that queue's tasks, in-flight id, pause fields, and
scheduled start together and settles its lifecycle at `active-empty` —
one write, so no reader observes a half-cleared queue. Cancelling an armed
scheduled start is unconditional rather than gated on the queue having
tasks, because a schedule is itself state Clean All promises to clear
(LC-Q-05), and a queue whose only remaining state is an armed schedule is
therefore not a no-op.

The workspace-wide reset (`clearAll`) is a separate method, not a loop over
the queue-scoped one, and both statements above hold for it per queue: it
disarms every armed timer before it writes, settles each queue's lifecycle
and schedule fields in the same write that empties it, counts an armed
schedule as dirty state, and reports `scheduleCleared` on its result and in
its `queue-cleared-all` history entry. It stays a separate method because it
runs one workspace-wide runner-ack probe rather than one per queue, it
iterates queue *states* where the queue-scoped path refuses ids absent from
the *registry*, and it alone resets the workspace-wide watchdog backoff that
stays out of the queue-scoped path. The one lifecycle its per-queue
write preserves is `operator-paused`, because the pause release is a later
step that also clears `pauseSource`, resumes the queue's matching Run, and
records the mutation — and that step's own already-not-paused early return
would swallow all three if the emptying write settled the lifecycle first.
What the two methods do share is the per-queue field write and the no-op
predicate, and those live in `src/queue/queue-reset-settle.ts` as two pure
functions — pure so each method still issues its own single `updateQueue`
call, which is what keeps the one-write invariant above intact.

<!-- Source: src/queue/queue-registry.ts -->
<!-- Source: src/queue/queue-manager.ts -->
<!-- Source: src/queue/queue-reset-settle.ts -->
<!-- Source: src/queue/feature-request.ts -->
<!-- Source: src/queue/task-transition-decision.ts -->
<!-- Source: src/queue/terminal-capture.ts -->
<!-- Source: src/commands/clear-queue.ts -->
<!-- Source: src/controller/queue-runner-ack.ts -->
<!-- Source: src/controller/runner-ack-shared.ts -->
<!-- Source: src/services/auto-drain-coordinator.ts -->
<!-- Source: src/services/guarded-run-service.ts -->
<!-- Source: src/services/queue-start-failure-registry.ts -->
<!-- Source: src/contracts/queue-failure-policy.ts -->
<!-- Source: src/queue/queue-halt-policy.ts -->
<!-- Source: src/state/execution-lease.ts -->
<!-- Source: src/state/workspace-state.ts -->
<!-- Source: src/controller/task-deletion.ts -->
<!-- Source: src/commands/restart-canceled-task.ts -->

## Controller and Phase execution

`SchegentWorkflowController` owns active Run sessions and delegates one Phase
at a time to `RunDriver` and `PhaseRunner`. A `WorkflowRun` carries the immutable
Pipeline snapshot, phase cursor, iteration and retry state, pause controls,
breakpoints, mutation-plan decision, transcript mode, and terminal status.
Catalog edits made after admission therefore affect later Runs, never the
in-flight snapshot.

The Phase runner resolves the pinned backend, constructs the prompt, starts the
raw evidence sink when enabled, invokes the runner, and classifies bounded
stdout and stderr. The controller records liveness, advances successful phases,
applies bounded delayed retry policy, pauses on operator or breakpoint control,
and hands terminal Runs to history and cleanup services. A terminal transition
journal makes a partially completed terminal write recoverable at activation;
it journals the sanitized run description so crash-replay records
the operator's text, and it clears once the queue projection has landed and
history is durable, and is dropped without writing anything when its Run has
moved on since it was journalled (resumed, re-run or in another status).
History replay resolves descriptions through the sidecar
description store's typed read — the host commands and the sidebar rerun
surface share one resolver, and force retains its meaning of "replay the
truncated preview knowingly".

Each backend invocation carries two independent bounds: an idle
window (`schegent.invocation.idleTimeoutSeconds`, reset by output, suspended
under sink backpressure) and an absolute wall-clock deadline
(`schegent.invocation.maxDurationSeconds`, armed once at spawn and never
reset). Evidence distinguishes the two terminations — `timeout` for a child
that went quiet, `deadline` for one that ran long — end to end: raw output,
monitor events, transcript, and the phase-end audit record.

The only pre-fire state either bound writes is a warning threshold. The
monitor arms a third timer per invocation, at `APPROACH_THRESHOLD_FRACTION`
(0.8) of the wall-clock bound, and appends one `monitor-deadline-approaching`
record when it crosses — elapsed as observed, the bound, the invocation id, and
whether it was a helper. It is deliberately not a `StallDetector`: that one
suspends under sink backpressure and banks the paused time, and a warning that
inherited those semantics would arrive after the kill it exists to predict. The
record is informational and terminal-adjacent only in subject: it changes no
status, stops nothing, and the deadline it observes is unchanged.

Workflows compose Phase and child Workflow nodes. At run admission,
`validateRunRequest()` freezes the complete transitive `FrozenWorkflowClosure`,
through `createFrozenWorkflowClosure()`,
(`workflowsById`, `phasesById`, `definitionDigestsById`, `catalogVersionsById`)
into the `ExecutionEnvelope` (`FrozenRunPlan`). Connected-run state tracks
hierarchical `WorkflowInvocationFrame` call/return occurrences, per-node
`NodeAttemptRecord` attempts, `pendingHandoff`, and append-only
`InvocationInputEnvelope` continuation records (`acceptedAt`) so child Workflow
calls execute within the root run's bound `queueId` and manual handoff edits
never mutate or reconstruct the frozen closure. Conditions are structured data
rather than evaluated operator-authored source.

Nested Workflow runtime controls and restart recovery are governed
by `workflow-control-transition-table.ts`, `WorkflowControlService`,
`WorkflowRecoveryService`, and `workflow-control-projector.ts` under
`src/services/workflow-execution/`. Control operations (`pause`, `resume`, root
and child-only `cancel`, `retry-phase`, `retry-invocation`, `continue-handoff`)
execute inside a per-queue serialized mutation boundary with `expectedRevision`
compare-and-set, bounded `commandId` idempotency receipts (`MAX_COMMAND_RECEIPTS = 64`),
and paired `InvocationControlMarkers`. Restart recovery reconciles persisted
`ConnectedWorkflowRun` records into explicit `RecoveryDispositionRecord`
outcomes (`clean-handoff`, `pending-dispatch-recovered`,
`settled-from-evidence`, `uncertain-effect-paused`, `orphaned-canceled`) without
blind replay, and publishes authoritative `WorkflowRunControlProjection` and
bounded `AncestryEvidenceMetadata` contracts identically across host and
`src/headless/workflow-run-api.ts` entry points.

**Operator Phase controls are one authoritative state machine.**
`PhaseControlService` is the sole writer for every operator-driven Phase
mutation — pause, resume, restart, skip, disable, enable, delete, and
set/clear breakpoint — sitting between `SchegentWorkflowController` (the
public facade the sidebar commands call) and the store. Before writing
anything, each of those methods consults `decidePhaseControl`
(`src/controller/phase-control-decision.ts`), a pure, effect-free classifier
that reads the target's frozen Run, its current Phase/index, completed-phase
ledger, pause/retry markers, and Phase overrides, and returns either
eligibility or one reason from a closed vocabulary — `run-terminal`,
`phase-not-active`, `phase-already-started`, `phase-not-future`,
`no-disabled-override`, `run-failed`, and
the reasons the service already returned before this feature. The
classifier is the only place this eligibility logic lives;
a census test (`tests/lint/phase-control-decision-census.test.ts`) fails if a
future mutation method bypasses it. It reads `run.pipeline` and never writes
or retargets it — transition-specific writes (the override array, iteration
reset, audit events, drain/resume triggers) stay in `PhaseControlService`
after eligibility is established. Delete's own eligibility is deliberately
unnarrowed by the classifier (any visible Phase state remains a valid
target); the classifier's `'delete'` branch is a
pass-through kept only so Delete is still routed through the shared decision
point. Restarting a **canceled Task** (`CMD_RESTART_CANCELED_TASK`) is a
separate, Task-level fresh-Run operation and is not a
path through this classifier — completing it never grants permission to
restart a Phase inside a terminal Run.

**The retry-cap outcome is per-Phase and three-valued.** When a
Phase's `retryCondition` is still truthy at its final allowed iteration, the
Phase decides between `fail` (end failed, with the cap-exhausted cause),
`continue` (advance, with the explicit unverified warning), and
`continue-degraded` (advance exactly as `continue` does, *and* record on the
**Task** that this Phase's condition was never satisfied). `phase-sequencer.ts`
resolves that once, through `resolveRetryCapOutcome`
(`src/contracts/retry-cap-outcome.ts`), and hands `decideRetry` the answer
already resolved — the classifier receives an outcome, it does not derive one.
Precedence runs the Phase's own `onRetryCap`, then its deprecated boolean
`forceContinueOnRetryCap` under the mapping that boolean always had
(`true` → `continue`, `false` → `fail`), then the workspace default
`schegent.retry.forceContinueOnCap` under the same mapping, then `fail`; so
every definition file already on disk keeps its behaviour and none needs editing,
now or later. The resolver is the **only** reader of either spelling, and
`tests/lint/retry-cap-resolution-site.test.ts` fails on a second one, because a
second reader would disagree with the first exactly on a Phase declaring both.
It sits in `contracts/` rather than `controller/` because the Phase editor needs
the same answer to render its control, and a webview copy of the precedence
would be that second reader. The `fail` path — behaviour, warning text, and
cause value — is unchanged by this feature.

The sidebar projection follows the same override, not just the completed-
phase ledger: `ui/sidebar/phase-projector.ts#buildPhasesFromRun` marks a
future Phase carrying a `disabled` override as `disabled` at tile
construction, before the runner ever reaches it, rather than only once a
matching entry lands in `phasesCompleted`. A Phase that instead executed and
was skipped while active still reads `skipped` from that ledger, so the two
paths to a bypassed Phase remain visually distinct.

**A Run completes only when its last Phase finishes.** A required
last Phase with no `retryCondition` that ends `issues_remain` — remaining
issues, open questions, or an exit 0 with no contract block and no
backgrounded task open at its last result — halts the Run
`failed` with `currentPhase` still on it, so a resume re-runs it. It used to
advance to `done` like a clean Phase: the Run read `completed`, the queue
started its next Task, and `errors-only` retention deleted the transcript. A
verify Phase that ends the bugfix Workflow still pauses instead.

<!-- Source: src/controller/phase.ts -->
<!-- Source: src/controller/workflow-controller.ts -->
<!-- Source: src/controller/phase-runner.ts -->
<!-- Source: src/controller/phase-control-service.ts -->
<!-- Source: src/controller/phase-control-decision.ts -->
<!-- Source: src/controller/phase-sequencer.ts -->
<!-- Source: src/contracts/retry-cap-outcome.ts -->
<!-- Source: src/ui/sidebar/phase-projector.ts -->
<!-- Source: src/services/run-driver.ts -->
<!-- Source: src/services/retry-coordinator.ts -->
<!-- Source: src/services/terminal-transition-coordinator.ts -->
<!-- Source: src/state/workflow-run.ts -->
<!-- Source: src/state/connected-workflow-run.ts -->
<!-- Source: src/services/workflow-execution/continuation-service.ts -->

## Backend process boundary

The supported runner kinds are `claude`, `codex`, and `agy`; `claude` is the
default. All adapters spawn with `shell: false`, receive prompts over stdin, use
the shared environment builder, and return the common `BackendRunner` result.
They do not have equal authority. In a running extension these CLI adapters
are wrapped by the ACP dispatch layer described below, which carries every new
invocation; the CLI adapters are the inner runners behind it.

Claude and Agy disable their CLI approval prompts and therefore act without
asking through those CLIs. Codex runs non-interactively with an OS-enforced
`workspace-write` sandbox whose Git metadata is read-only. Runner selection is
resolved when a Run is created and frozen in its Pipeline snapshot. CLI path
resolution is backend-specific; the spawn environment follows the configured
minimal, allowlist, or inherit policy.

Output is bounded before it reaches parsers or UI projections. Structured audit
events do not receive arbitrary subprocess output. Raw transcripts, when
enabled, are a separate evidence class and may contain sensitive backend output.

**Backend identity is separate from backend construction.** The
backend enum — `BackendRunnerKind`, `SUPPORTED_BACKENDS`, `DEFAULT_BACKEND`,
`isBackendRunnerKind` — lives in `src/contracts/backend-kinds.ts`, a leaf module
that imports nothing. The runner family keeps construction. Before the move,
validators in `config/` and `services/` that only needed to know *which backend
names exist* imported them from the module that knows *how to build one*, and the
visible symptom was a module cycle: `services/backend-containment-policy.ts`
took `SUPPORTED_BACKENDS` from the factory as a value while the factory imported
`judgeBackendContainment` from the policy.

**The cycle is gone as a consequence of the move**, not as a separate fix: the
policy now reads identity from contracts, so only the `factory → policy` edge
remains and it is acyclic.

**The stated limit is retired.** This paragraph used to
end by admitting that the repository shipped no dependency-cycle checker, so the
claim rested on one directional assertion plus inspection, and *"a cycle elsewhere
in the tree would not be caught by either"*. That admission was honest and is now
false, which is the one way a true statement goes wrong.
`tests/lint/import-graph-acyclic.test.ts` walks the whole first-party graph — 673
modules and 1,484 value edges as of 2026-08-27 — and fails on any cycle. No
`madge`-class dependency was added: it reads relative static imports with one
regex per file, excludes type-only edges (erased at compile time, and legitimately
circular in a recursive type model) and dynamic imports (a deliberate deferral, and
the technique used to break a cycle).

It found one on its first run, which is the argument for having built it:
`ui/sidebar/state-projector.ts` and `state-projector-runtime.ts` imported each
other over a single constant, and neither existing gate could see it — both files
are in `ui/`, so `dependency-direction.test.ts`'s leaf-to-acting rule never looked.
The constant moved to the module that consumes it as a default.

**Layer-level value-import direction and `state/` isolation.**
File-level acyclicity alone still permits bidirectional *layer* cycles (`state <-> queue`,
`state <-> services`). `tests/lint/architecture-layers.ts` now declares the
extensible per-layer allowed value-import map (`LAYER_ALLOWED_VALUE_IMPORTS`) and
shrink-only, filing-attributed exception list (`LAYER_IMPORT_ALLOWLIST`), enforced
by `tests/lint/layer-dependency-direction.test.ts` with non-vacuity mutation
controls. `src/state/` may value-import only `contracts/`, `lib/`, within `state/`,
and the non-acting `config/` and `audit/` layers (outside `ACTING_LAYERS` per
`architecture-layers.ts`); it starts green with an empty allowlist (zero
exceptions) and permanently enforces that no `src/state/` module transitively
value-imports `queue/`, `parser/`, `services/`, `controller/`, or `ui/`. Shared
pure queue shapes/helpers (`src/contracts/queue-registry.ts`,
`src/contracts/queue-feature-request-helpers.ts`,
`src/contracts/queue-lifecycle-refresh.ts`), `isSessionIdShape`
(`src/lib/session-id-shape.ts`), and pure JSON/value helpers
(`src/lib/operational-value-helpers.ts`) live in leaf layers; `buildMutationPlan`
lives in `src/state/mutation-plan.ts`; and `SqliteOperationalBacking` takes its
connection and store through `state/`-owned ports (`src/state/sqlite-operational-port.ts`,
`src/state/sqlite-operational-rows.ts`). In the current SQLite Schema 10 storage model, all 20 top-level `src/` directories are governed
under an acyclic layer DAG (`LAYER_ALLOWED_VALUE_IMPORTS`), the production import graph has zero
runtime cycles, zero combined `value + typeOnly` SCCs, and zero `contracts/` reverse type edges
(`CONTRACTS_REVERSE_TYPE_EDGE_CEILINGS = 0`), with only 4 remaining value edges pinned under
`LAYER_IMPORT_ALLOWLIST` (2 `services -> controller` and 2 `contracts -> {config, lib}`).

**Agent capability boundary.** A Phase may declare a capability set —
`workspace-write`, `outside-workspace-write`, `process-spawn`, `network` — frozen
into the Run's plan snapshot. `contracts/capability-enforcement-plan.ts` (re-exported by
`services/capability-enforcement-plan.ts`) translates
it into the chosen backend's own enforcement flags, so the backend's permission
engine refuses at the attempt. **Omission means every capability**, and the plan
turns that into each adapter's current argv byte for byte, so a phase that
declares nothing spawns exactly as it did before. A capability the backend cannot
express refuses the phase before it starts, via
`controller/capability-decision-recorder.ts`, recording `capability-refused` first.
A set the backend **can** enforce is recorded too, as `capability-applied`: the
bound lives in argv and `argv` is an omitted key in `audit/audit-payload.ts` by
design, so without that event a successful narrowing would be indistinguishable
in evidence from no narrowing at all. The two are mutually exclusive, and a phase
that declares nothing emits neither.
The limits — the host does not observe tool calls, and `agy` can express one of
four — are stated in `docs/reference/threat-model.md` beside what it does bound.

**ACP dispatch.** `createBackendRunner` wraps the
constructed CLI runner in `AcpBackedRunner` (`src/runner/acp-backed-runner.ts`)
whenever its `acpDispatch.enabled` option is `true`. The activation wiring in
`src/activation/acp-execution-wiring.ts` builds that option with `enabled: true`
as a literal: ACP is the default execution path, and there is no setting that
turns it off. `schegent.acp.profile` only selects the agent profile (`auto` maps
`claude`, `codex` and `agy` to `claude-acp-bridge`, `codex-acp-bridge` and
`agy-acp-native`); naming a profile that does not match the Run's backend refuses
with `acp-profile-mismatch`. Profiles are host constants, and the setting is
`application`-scoped so repository files cannot install one. For each invocation
the runner opens one connection through `src/services/acp-runtime/`, which
launches the agent over a stdio transport with `shell: false` in its own process
group; for `claude` and `codex` the agent is the maintained bridge
`dist/acp-stdio-bridge.js` wrapping the CLI. An ACP refusal, disconnect or error
ends the attempt and never falls back to the CLI. The ACP result is not accepted
as is: the host's own result validation still runs. The connection layout,
limits and refusals are in `docs/user/backends-and-sandboxing.md`.

Authority over the agent's callbacks is the host's, not the agent's. The client
advertises no filesystem and no terminal method, so the one agent-initiated
request it answers is `session/request_permission`; any other is refused with
`-32601`. `AcpAuthorityGate`
(`src/services/containment-qualification/acp-authority-gate.ts`) binds each ACP
session to one attempt and connection generation. On every permission request it
re-checks workspace trust, window primacy and ownership generation, the Phase's
declared capabilities and a replayed `toolCallId`. The runner also asks the gate
to authorize each `file://` resource link before it goes into a prompt: the path
must be inside the execution root and must not be a SQLite database or its WAL
files, `.schegent/` or a credential file, unless a declared upstream input or
output names it. The gate's decision type covers permission, filesystem, terminal, and resource-link
checks; `src/activation/acp-execution-wiring.ts` supplies `protectedDatabasePaths`
from the active SQLite cutover coordinator (`getDatabaseProtectedPaths()`) so the
store and its WAL/SHM sidecars are rejected explicitly alongside root containment,
while filesystem and terminal agent methods remain unadvertised (`-32601`). Each decision is a bounded receipt without tool arguments
or paths, kept in memory and, when a SQLite store is attached, inserted into
`acp_authorization_receipts`. The permission policy the gate supplies answers
with an `allow_once` option only when the gate allows the request; otherwise the
policy answers `undecided` and the ACP client falls back to the agent's
`reject_once` option, then `reject_always`, then `cancelled`. During cancellation
every answer is `cancelled`. After a turn or a cancel the runner verifies that
the agent's process group is gone.

The dormant pre-cutover `legacyDrain` bypass has been removed from
`src/activation/acp-execution-wiring.ts` and `src/runner/acp-backed-runner.ts`;
every invocation reaching `AcpBackedRunner` goes over ACP with no direct-CLI
fallback.

**Local evidence controls.** `services/retention-disclosure.ts` derives
the operator-facing retention document from the constants that enforce it;
`services/evidence-export.ts` produces a manifest checked in both directions with
an export-side digest chain; `services/evidence-delete.ts` refuses rather than
races and reports both what it removed and what it retained. All three route
through the shared containment oracle and act on the resolved path.

<!-- Source: src/contracts/phase-capabilities.ts -->
<!-- Source: src/services/capability-enforcement-plan.ts -->
<!-- Source: src/controller/capability-decision-recorder.ts -->
<!-- Source: src/services/evidence-export.ts -->
<!-- Source: src/services/evidence-delete.ts -->
<!-- Source: src/services/retention-disclosure.ts -->
<!-- Source: src/contracts/backend-kinds.ts -->
<!-- Source: src/runner/backend-runner-factory.ts -->
<!-- Source: src/runner/acp-backed-runner.ts -->
<!-- Source: src/activation/acp-execution-wiring.ts -->
<!-- Source: src/services/acp-runtime/permission-policy.ts -->
<!-- Source: src/services/containment-qualification/acp-authority-gate.ts -->
<!-- Source: src/runner/claude-cli.ts -->
<!-- Source: src/runner/codex-cli.ts -->
<!-- Source: src/runner/agy-cli.ts -->
<!-- Source: src/runner/spawn-env.ts -->
<!-- Source: src/runner/zipped-stream-buffer.ts -->
<!-- Source: src/parser/stdout-parser.ts -->

## Persistence and ownership

Workspace-scoped durable files live below `.schegent/`; memento-backed state is
owned by `WorkspaceStateStore` (`src/state/workspace-state.ts`).
`WorkspaceStateStore` is a thin coordinating facade over cohesive key-family
modules — `workspace-state-types.ts` (key catalog, constants, types, errors, and
shared `WorkspaceStateFamilyContext`), `workspace-state-migrations.ts` (forward
migrations v2–v15), `workspace-state-queue.ts` (queue states, registry, task CRUD,
concurrency cap and notice), `workspace-state-runs.ts` (Run map, quarantine,
atomic admission, terminal transition intents), `workspace-state-locks.ts`
(workspace lock, guarded mirror refresh, execution leases, watchdog, operator
pseudonym), `workspace-state-history.ts` (per-queue history partitions),
`workspace-state-grants.ts` (confirmation suppression, Git plan grants, agent
config grants), and `workspace-state-connected.ts` (connected workflow runs,
control ledger, reset transaction). The facade exclusively owns the single
`serialize` / `serializeAcrossKeys` promise chain, the single `MementoWriteGate`,
and the single `OwnershipRegistry` commit fence, injecting them into every family
module through `WorkspaceStateFamilyContext` (Hard Rules 57 & 58). Before the
SQLite cutover below, the host writes whole addressed queue, Run, and history
maps rather than partially mutating independently serialized fragments. Schema
upgrades are forward-only. State written by a newer unsupported version is
refused rather than guessed backward.

**SQLite operational store.** Structured operational state moves into
an embedded `node:sqlite` database, `schegent-state.db`, at
`<globalStorageUri>/sqlite/<scope>/schegent-state.db` in host global storage, outside
the workspace (with legacy per-window `storageUri` retained only as a one-time
relocation source or unwritable-target fallback), where `<scope>` is the 16-hex SHA-256
prefix of the workspace root. `src/services/sqlite-store/` owns the driver, the
trusted location resolver, schema bootstrap and migrations, the writer
coordinator, the atomic transaction units, and backup and restore.
`src/activation/sqlite-cutover-wiring.ts` wires it at activation; the store is
opened for writing only in a trusted primary window, and any other window
attaches a read-only snapshot at most.
The cutover is staged and resumable: until its `publish-authority` stage
completes, the legacy Memento and JSON copies stay authoritative. After it,
`WorkspaceStateStore` delegates Run, Queue, terminal-transition journal, and
related operational writes to `SqliteOperationalBacking`, which commits schema-10
per-entity diffs (`operational_queue_meta`, `operational_tasks`,
`operational_runs`), relational `runs` and `containment_acceptance_bindings`
projections, and non-entity `operational_kv_documents` in direct serialized
`BEGIN IMMEDIATE ... COMMIT` transactions with monotonic `revision = revision + 1`
upserts under `WorkspaceStateStore`'s write chain and `.schegent/ownership/`
primacy fence, while direct writes to legacy Memento keys are refused (Hard Rule
58; only `KEYS.lock`, `KEYS.executionLeases`, and `KEYS.operatorPseudonym` pass
through). Once cutover completes, `KEYS.sqliteCutoverAuthority`
(`src/state/sqlite-cutover-authority.ts`) persists a durable cutover tombstone in
legacy Memento so a missing or corrupt database fails closed with
`durable-store-unavailable` rather than silently resurrecting pre-cutover state;
`src/state/terminal-transition-journal.ts` preserves opaque or future-version
sibling journal entries across rewrites and refuses corrupt envelopes. SQLite-level `expectedRevision` Compare-And-Set fencing, `steps` /
`attempts` rows, and bounded `WriterCoordinator` lanes live in
`AtomicTransactionUnitsService` (`src/services/sqlite-store/transaction-units.ts`)
and `WorkflowControlService`, not inside `SqliteOperationalBacking.updateBatch()`.
Streaming ACP `display` observations coalesce over a microtask batch via
`recordObservationBatch` (`src/services/acp-runtime/acp-durable-runtime-store.ts`)
and `createCoalescedAcpObservationRecorder` (`src/activation/sqlite-cutover-wiring.ts`),
flushing synchronously on non-`display`, demotion, terminal, and purge boundaries and
discarding queued display chunks on backup restore.
The census in `src/contracts/sqlite-store/state-census.ts` classifies each state
surface: 15 of 20 are `sqlite-authoritative`; window primacy and execution leases
remain on the filesystem ownership fence (`.schegent/ownership/` plus Memento
passthrough keys), and the audit log, content-addressed blobs and log segment
bytes, and UI layout preferences remain external. The store's pragma profile,
write limits and migration stages are in
`docs/user/security-privacy-and-storage.md`; its schema version is in the
Schema Versions table below.

The workspace lock decides which VS Code window is authoritative for mutations.
Its durable ownership record is filesystem-fenced and freshness-aware.
Containment for the on-disk stores is anchored at the workspace root, never at a store directory the checkout itself supplies: the
catalog and ownership adapters take the trusted workspace root and the
untrusted store directory as separate required parameters, resolve the store
against the root per operation, and create store chains only through the
safe-open anchor walk — so a cloned workspace arriving with `.schegent`,
`.schegent/catalog`, or `.schegent/ownership` symlinked out of the workspace
refuses instead of adopting the link target as its own boundary, while a link
that stays inside the workspace is admitted. Each store narrows its own
directories to owner-only by name, and nothing above them: the
opens walk the resolved path from the workspace root, and for a store an
in-workspace link relocated, that walk passes through the operator's own
directories, which are not the store's to change. The
separate execution lease is per queue and lasts from admission to terminal
transition. This split prevents a Run from releasing window primacy while still
letting separate queues carry independent execution ownership. A window's claim
on a queue is held, lost, released or never held; a loss stops only that queue's
driver, and it never releases window primacy.

Multi-root workspaces select one canonical folder; other folders remain normal
VS Code roots but do not receive another Schegent state authority. Trust is a
ceiling for catalog and sidebar mutations, with capability-specific decisions
applied only below that ceiling.

<!-- Source: src/state/workspace-state.ts -->
<!-- Source: src/state/workspace-state-types.ts -->
<!-- Source: src/state/workspace-state-migrations.ts -->
<!-- Source: src/state/workspace-state-queue.ts -->
<!-- Source: src/state/workspace-state-runs.ts -->
<!-- Source: src/state/workspace-state-locks.ts -->
<!-- Source: src/state/workspace-state-history.ts -->
<!-- Source: src/state/workspace-state-grants.ts -->
<!-- Source: src/state/workspace-state-connected.ts -->
<!-- Source: src/state/mutation-plan.ts -->
<!-- Source: src/state/sqlite-operational-backing.ts -->
<!-- Source: src/state/sqlite-cutover-authority.ts -->
<!-- Source: src/state/terminal-transition-journal.ts -->
<!-- Source: src/state/sqlite-operational-port.ts -->
<!-- Source: src/state/sqlite-operational-rows.ts -->
<!-- Source: src/activation/sqlite-cutover-wiring.ts -->
<!-- Source: src/services/sqlite-store/index.ts -->
<!-- Source: src/contracts/sqlite-store/state-census.ts -->
<!-- Source: src/state/lock.ts -->
<!-- Source: src/state/ownership-registry.ts -->
<!-- Source: src/state/execution-lease.ts -->
<!-- Source: src/host-services/workspace-folder-picker.ts -->
<!-- Source: src/host-services/capability-trust-resolver.ts -->

## Evidence, logs, and metrics

The audit writer serializes metadata-only JSON-line events with a schema version
and correlation ID, rotates the active file, and prunes archives by bounded
retention rules. Its append-only behavior is an application write pattern; the
tamper-evidence is separate and real. Every entry carries the
previous entry's digest, so a local operator, backend process, or any process
with filesystem authority may still alter or delete local evidence, but not
without the break becoming detectable — `npm run audit:verify` names the first
one. Evident, not impossible: the chain head sits on the same disk, so an actor
who can edit the log can recompute every later digest; what they cannot do is
edit one entry and leave the rest consistent.

The writer's step enforces three invariants. **One step, in order** (the only code that writes
rows): ask the workspace lock who may write, so a window that does not own the workspace records nothing
and notices the refusal; read the chain's last line as bytes when the end of the log is uncertain, and
keep a damaged final line as found, with a versioned `audit-integrity-condition` row naming it; then link
the row to the last row that landed, write it, and only then move the link forward. A rejected write is
never a predecessor, and the audit sink recovers when an append lands. **A head checkpoint** (the digest
and position of the newest landed row) is advanced after each landing, ordered between one step and the
next and never ahead of the log, in the extension's per-user storage outside the workspace, so
verification can report a history that is shorter than it was or missing. It makes removal of rows at or
before the checkpoint detectable. It does not stop the same OS user from editing both stores, and it says
nothing about rows written after it. **Construction is read-only**: the writer's retention sweep is an
explicit step, run once after trust in the owner window.
<!-- Source: src/audit/audit-chain.ts -->
<!-- Source: src/audit/audit-checkpoint.ts -->
<!-- Source: src/audit/audit-log-writer.ts -->

Raw transcripts are separately configurable and written below
`.schegent/sessions`. They preserve backend streams for diagnosis and can hold
source content or secrets that the structured audit projection rejects. The
sanitized runtime log uses the shared redaction logger; its configured sink is
restricted to the canonical workspace, extension global storage, or OS
temporary root. Recovery checkpoints live in extension global storage and can
contain unredacted Git patches, so they have their own restrictive permissions
and retention service.

**Evidence at rest is owner-only.** Evidence files are declared
`0o600` and evidence directories `0o700`. `SafeOpenOptions` makes `fileMode`
required on a writing open and `dirMode` required on one that creates
directories, so an omitted mode does not compile unless a cast or a computed key
whose type is wider than one literal hides it from the checker, or a setter with
no getter declares a mode it never holds. The helper refuses each of those
before it creates anything, as it does any mode that is not an integer from 0 to
`0o7777`, and it reads each option and path segment once, so what it checks is
what it uses. A declared mode applies only when a path is created, so a path an
earlier release made under the umask is narrowed in place by the one routine
that narrows a mode, `narrowMode` in `src/lib/narrow-mode.ts`. It only clears
bits of the mode it read, refuses a symbolic link rather than following it, and
never recreates or truncates, so a hash-chained log stays the same file.
`openWithinRoot` narrows the leaf a writing open reaches and, when the open
declares a `dirMode`, each directory it walks through below the caller's root,
and returns what it narrowed as path-free notices.
`src/lib/evidence-narrowing.ts` narrows the rotated generations and archives no
open reaches, and its `NarrowingReporter` is how a writer says what was
narrowed: under the writer's name, never a path, each distinct message once, and
a report that cannot be delivered never fails the write. Every writer that
narrows reports through it except the verbose diagnostic writer, which keeps its
own. That writer and the catalog and ownership stores narrow the directories
they prepare themselves. `tests/lint/evidence-sink-mode-census.test.ts` fails on
any place `src/` creates a path through `node:fs` or VS Code's `workspace.fs`
without the helper, or calls `chmod`, `lchmod` or `fchmod` outside
`narrow-mode.ts`, unless that place carries a stated reason, and a raw call that
can declare a mode fails without one whatever its reason. Outside the helper, an
open through it fails too unless its options are a bare literal the census can
read whole, every key spelled out once as a property or a getter, none spread in
and none `__proto__`, that declares each mode the open needs: a `fileMode` unless
its flags only read, and a `dirMode` whenever its `createDirs` may be true,
whatever its flags. It
fails any use of the helper's name but a call that spells it, bare or after a
dot, an import or export under that name, and a type (`typeof openWithinRoot`),
since it never reads what any other use passes the helper. It reads a mode
change in every member syntax the source spells: after a dot, in brackets, and
as a key a declaration or assignment destructures, where a name in brackets or a
computed key counts when it is a literal string, bare or under parentheses,
`as`, `satisfies`, `!` or `<T>`. It reads `workspace.fs` after the dotted chain
that names it: on the workspace `vscode` exports, under any name the import
gives it or through the module, and on any other value spelled `workspace`. A
name through which it cannot follow `node:fs` or VS Code's `workspace` fails too
rather than passing unread: a `node:fs` module handed on untyped or indexed in
brackets; `vscode`, the workspace it exports, or any workspace's `fs` read any
way but a dotted member; an import alias; a `require` or `import()` of either
module or of one named at run time; `require` used any way but a direct call or
`require.resolve`; and a re-export. It reads syntax, not types, so what lies
past those forms is outside what it sees, and review is the control for each: a
cast past a port's declared interface; a `chmod` or a helper whose name the
source does not spell, as a key any other expression computes or reflection over
its receiver; a `workspace` the import does not bind, reached other than by that
dotted chain; a module loaded any other way, such as by `module.require`, a
function `createRequire` returns or `process.getBuiltinModule`; a file VS Code
writes other than through `workspace.fs`, such as by `workspace.applyEdit` or a
document's `save()`; and a path or mode that a process the host spawns creates
or changes.
<!-- Source: src/lib/narrow-mode.ts -->
<!-- Source: src/lib/evidence-narrowing.ts -->
<!-- Source: src/lib/safe-open.ts -->

Metrics are read-only projections over the retained audit corpus plus durable
rollups. Detail coverage follows the evidence retention window; cumulative
rollups prevent already-accounted terminal Runs from disappearing merely
because an audit archive rotated away. Telemetry samples local process resource
usage in memory and does not create a remote telemetry channel.

<!-- Source: src/audit/audit-log-writer.ts -->
<!-- Source: src/audit/audit-payload.ts -->
<!-- Source: src/audit/raw-transcript-writer.ts -->
<!-- Source: src/lib/logger.ts -->
<!-- Source: src/activation/backend-wiring.ts -->
<!-- Source: src/services/run-checkpoint-service.ts -->
<!-- Source: src/services/run-checkpoint-retention.ts -->
<!-- Source: src/metrics/metrics-service.ts -->
<!-- Source: src/metrics/metrics-rollup.ts -->
<!-- Source: src/telemetry/telemetry-sampler.ts -->

## Failure and recovery model

Failures remain explicit state. Backend nonzero exits, detected rate limits,
credit exhaustion, timeouts, cancellation, evidence degradation, stale
ownership, and invalid input take distinct paths. Sanitized errors are stored
on the Run; unbounded raw strings do not cross into structured audit or webview
state. Rate-limit retry is capped and delayed: a delayed retry's deadline lives on
the retry coordinator's own timer, and the credit watchdog polls credits only,
for Runs paused for credits, and reattaches that poll after activation. Every
unattended resume goes through one eligibility decision and one capacity method.

Run mutation checkpoints bracket Git-capable phases. The mutation ledger
attributes observed changes to one Run, and the checkpoint service records the
patch needed for operator recovery. Checkpoint creation is not proof that a
backend stayed within an intended file set. Terminal transition recovery,
scheduled-start reattachment, and ownership reconciliation are activation-time
repairs over persisted intent.

Evidence sinks are best-effort where losing evidence must not corrupt workflow
state, but their health is projected so degradation is visible. State writes
that define admission, queue ownership, or terminal completion are not silently
reclassified as optional evidence.

<!-- Source: src/controller/retry-handler.ts -->
<!-- Source: src/watchdog/credit-watchdog.ts -->
<!-- Source: src/services/retry-coordinator.ts -->
<!-- Source: src/services/unattended-eligibility.ts -->
<!-- Source: src/services/run-checkpoint-service.ts -->
<!-- Source: src/services/run-mutation-ledger.ts -->
<!-- Source: src/services/terminal-transition-coordinator.ts -->
<!-- Source: src/services/evidence-health/evidence-health-monitor.ts -->

## Schema Versions

The table is the current persisted and wire compatibility contract across all six core version
families (plus the legacy string workspace state version). Migration arrows and version numbers in
prose columns are kept as plain text so the Current cells remain the sole numeric code spans on
their constant rows.

| Store / Boundary | Constant | Current | Compatibility & Refusals |
|---|---|---|---|
| Sidebar IPC contract | `SIDEBAR_IPC_SCHEMA_VERSION` | `3` | Contract schema artifact version (`src/contracts/sidebar-ipc.ts`). Inbound wire messages may omit `schemaVersion` for backwards compatibility; any explicitly supplied mismatch is refused by `validateInboundMessage` with `unsupported-ipc-schema-version`. |
| Sidebar / Dashboard snapshot body (`src/ui/sidebar/snapshot.ts`) | `SCHEMA_VERSION` | `4` | Carried on `WorkflowSnapshot`. Host `SnapshotTransport` (`src/ui/sidebar/snapshot-transport.ts`) uses `isWorkflowSnapshot` to skip delta encoding and forward non-matching shapes as full snapshots; the webview receiver (`reconcileSnapshotMessage` in `webview-ui/src/lib/snapshot-merge.ts`) validates the schema version, returns `unknown-schema`, and renders `IncompatibleSnapshotNotice`. |
| Workspace state numeric (`schegent.schemaVersionNumeric`) | `STATE_SCHEMA_VERSION` | `15` | 1→2, 2→3, 3→4, 4→5, 5→6, 6→7, 7→8, 8→9, 9→10, 10→11, 11→12, 12→13, 13→14, 14→15 (credit-pause default). Future or malformed numeric values throw `UnsupportedStateSchemaVersionError` (`UNSUPPORTED_NUMERIC_STATE_VERSION` / `MALFORMED_NUMERIC_STATE_VERSION`). |
| Workspace state legacy string (`schegent.schemaVersion`, `src/state/workspace-state.ts`) | `SCHEMA_VERSION` | `1.0.0` | Same-major strings upgrade forward in place; incompatible major strings or corrupted non-string values throw `UnsupportedStateSchemaVersionError` (`UNSUPPORTED_LEGACY_STATE_VERSION` / `MALFORMED_LEGACY_STATE_VERSION`). |
| SQLite operational store | `SQLITE_SCHEMA_CURRENT_VERSION` | `10` | Forward-only migrations 1 to 10 applied by `schema-bootstrap.ts`; Migration 9 (`009_fr_r7_02_operational_per_entity_rows`) and Migration 10 (`010_fr_r9_02_per_entity_connected_ledger_history_intents`) are non-additive, a database written by a newer schema or unreadable version throws `SqliteUnsupportedSchemaError` (`UNSUPPORTED_FUTURE_SCHEMA_VERSION`), and rollback uses a verified pre-upgrade backup ([`docs/reference/sqlite-rollback-runbook.md`](docs/reference/sqlite-rollback-runbook.md)). |
| SQLite operational store reader floor | `SQLITE_MIN_READER_VERSION` | `10` | Older builds below the reader floor (or reading an unreadable floor) fail closed at open with `SqliteUnsupportedSchemaError` (`UNSUPPORTED_MIN_READER_VERSION`) without modifying the database; downgrade requires restoring a verified pre-upgrade backup ([`docs/reference/sqlite-rollback-runbook.md`](docs/reference/sqlite-rollback-runbook.md)). |
| Process-YAML exchange (`Phase`, `Workflow`, `ModelCatalog`) | `PHASE_YAML_API_VERSION` | `schegent/v1` | Enforced across `validatePhaseDocument`, `parseWorkflowPackage`, `parseModelCatalogDocument`, and `preflightProcessDocument`; missing or unsupported `apiVersion` returns typed `DocumentRefusal` `{ code: 'unsupported-version' }`. |
| Audit event envelope (and checkpoint) | `AUDIT_SCHEMA_VERSION` | `3` | Additive event types and payload fields retain the current envelope version; `parseAuditLogLineDetailed` warns and preserves newer-schema rows, `readSpendReplay` marks spans containing newer `phase-end` rows as `unknown-row-schema` lower bounds, and `audit-checkpoint.ts` (`CHECKPOINT_VERSION`, version 1) refuses unknown checkpoint versions with `{ status: 'unreadable', reason: 'version-unknown' }` (`checkpoint-version-unknown`). |

Workspace migration history includes the legacy Run lift, queue-registry lift,
breakpoint additions, queue coalescing, explicit queue lifecycle, frozen
evidence and mutation metadata, connected Runs, queue/run/history map
pluralization, and the final collapse to one persisted pause answer. A downgrade
migrator is intentionally absent.

<!-- Source: src/contracts/sidebar-ipc.ts -->
<!-- Source: src/ui/sidebar/snapshot.ts -->
<!-- Source: src/contracts/state-schema.ts -->
<!-- Source: src/state/workspace-state.ts -->
<!-- Source: src/contracts/sqlite-store/schema-types.ts -->
<!-- Source: src/services/process-yaml/types.ts -->
<!-- Source: src/contracts/audit-events.ts -->
<!-- Source: src/audit/audit-checkpoint.ts -->
<!-- Source: src/state/workflow-run-migrator.ts -->
<!-- Source: src/state/queue-state-migrator.ts -->
<!-- Source: src/state/connected-run-migrator.ts -->
<!-- Source: src/state/run-state-migrator.ts -->
<!-- Source: src/state/history-state-migrator.ts -->

## Extension points and review obligations

### Extending workflows and adding a built-in backend

An operator or contributor can add a new authored **Workflow** over existing
Phases without modifying host code: author or import `schegent/v1` YAML, run
`preflightProcessDocument` / catalog validation, publish, and execute through
the normal `ProductionWorkflowComposition` launch path (exercised end-to-end
in `tests/integration/extension-point-exercise.test.ts`).

Adding a fourth **built-in backend** is governed by the expansion freeze
(`tests/lint/expansion-freeze.test.ts`) and requires coordinated changes across
the exact 25 canonical and behavioral production sites tracked by
`tests/fixtures/backend-recipe-sites.ts` (enforced by
`tests/lint/backend-recipe-sites.test.ts`):

1. **Identity, pure-data descriptor, and manifest** (owner: contracts & manifest — `src/contracts/backend-kinds.ts`, `src/contracts/backend-descriptors.ts`, `src/contracts/backend-runner.ts`, `package.json`, plus regenerated `webview-ui/src/lib/generated/backend-descriptors.ts` via `npm run contracts:generate`). Every descriptor field uses explicit sentinels (`null`, `false`, `'none'`, `[]`) rather than optional omissions.
2. **Subprocess construction and CLI adapter** (owner: runner — `src/runner/backend-runner-factory.ts` exhaustive switch plus `src/runner/<backend>-cli.ts` implementing `BackendRunner`, `shell: false`, `spawn-env.ts`, bounded `ZippedStreamBuffer`, and `AbortSignal` cancellation).
3. **ACP transport, spawn qualification, and audit posture** (owner: runner, ACP runtime & containment qualification — `src/runner/acp-backed-runner.ts`, `src/runner/acp-runner-stream-helpers.ts`, `src/services/acp-runtime/bridges/acp-stdio-bridge.ts`, `src/services/acp-runtime/profiles.ts`, `src/controller/native-review.ts`, `src/services/containment-qualification/spawn-admission-gate.ts`, `src/runner/spawn-gated-runner.ts`, `src/audit/audit-payload-acp-vocab.ts`).
4. **Capability withholding and usage/spend extraction** (owner: policy & parser — `src/contracts/capability-enforcement-plan.ts` [re-exported by `src/services/capability-enforcement-plan.ts`] and `src/parser/invocation-usage.ts`, preserving explicit `unknown`/missing usage rather than synthetic `0` so `evaluateSpend` in `src/services/spend-bound.ts` never reports `within` on unmeasured spend).

### Alternate storage engine obligations

Replacing the `node:sqlite` operational store (`src/services/sqlite-store/index.ts`)
requires an owner for every contract across four boundaries:

1. **Transactions & concurrency** (`src/services/sqlite-store/transaction-units.ts`, `src/services/sqlite-store/writer-coordinator.ts`, `src/state/sqlite-operational-backing.ts`): single primary-window serialized writer fenced by `.schegent/ownership/`, atomic multi-entity commits (connected run + queue row + control root), and `expectedRevision` compare-and-set.
2. **Forward-only migrations & reader floor** (`src/services/sqlite-store/schema-bootstrap.ts`, `src/contracts/sqlite-store/schema-types.ts`): monotonic schema upgrades (`SQLITE_SCHEMA_CURRENT_VERSION = 10`), fail-closed `SqliteUnsupportedSchemaError` when `min_reader_version` exceeds the running build with zero byte modifications, and untrusted/secondary read-only snapshot isolation (`withZeroMutationReadOnlySqliteConnection`).
3. **Projections & bounded reads** (`src/state/workspace-state.ts`, `src/services/usage-accounting/accounting-query-worker.ts`, `src/services/reporting/run-snapshot-worker.ts`, `src/services/result-operator.ts`, `src/services/sqlite-store/sqlite-integrity-worker.ts`): opaque preservation of malformed or future records alongside healthy sibling writes, plus four off-thread typed esbuild worker bundles (`dist/run-snapshot.worker.js`, `dist/accounting-query.worker.js`, `dist/result-operator.worker.js`, `dist/sqlite-integrity.worker.js`) bounded by V8 `resourceLimits` and meeting the `<= 50 ms p95` host-thread blocking target at retention limits.
4. **Backup, verification, and atomic restore** (`src/services/sqlite-store/backup-restore-service.ts`, `src/services/sqlite-store/backup-restore-executor.ts`, `src/headless/backup-restore-api.ts`): consistent online snapshot with SHA-256 manifest (`0600`/`0700`), read-only integrity/FK/schema pre-flight verification, refusal while any Run is non-terminal (`RUN_IN_FLIGHT`), atomic full-table replacement, and distinct `committed_refresh_failed` recovery reporting.

### Accidental coupling observed during extension exercise

Exercising a test-only backend profile strictly inside `tests/` highlighted two
deliberate but real coupling points to review before unfreezing a fourth
backend: (a) `BackendRunnerKind` is a closed TypeScript union enforced across
`BACKEND_DESCRIPTORS`, `RunnerLabel`, and `audit-payload-acp-vocab.ts`, so even
a test-only profile cannot register through `createBackendRunner` without a
narrow test seam or union change (preventing accidental unreviewed backends at
compile time, at the cost of testing production seams individually via
composition/descriptor/admission/parser/bounds ports); and (b) `LAYER_IMPORT_ALLOWLIST` in `tests/lint/architecture-layers.ts` locks **4** owned legacy upward edges across all 20 governed `src/` layers (2 `services/ -> controller/` shrunk from 11 and 2 `contracts/ -> {config, lib}`; all 8 `runner/ -> services/` edges, all `services/ -> commands|ui` edges, and all `contracts/` reverse type edges are retired to 0), so no
new reverse coupling can accumulate.

### Review obligations for existing boundaries

A new mutating IPC command must join the command
metadata registry, receive runtime payload validation, and pass through the
trust and primacy executor. It must also acknowledge what the host command
answered rather than the fact that it asked: a route that dispatches and then
acknowledges `accepted` unconditionally reports a refusal as a success, which is
a defect no test of the host command can catch. A new confirmable action adds
its key to the canonical tuple, never to one side's copy. A new persisted field
requires an old-record read story and, when record shape changes, the next
forward migration.

A new catalog definition or lifecycle operation must preserve the two-kind
public catalog union (Phase and Workflow), optimistic concurrency, trust
ordering, published-version history, and immutable execution snapshots
(`FrozenWorkflowClosure` and `ExecutionEnvelope`). A new destructive filesystem action
must call the shared path-safety oracle immediately before effect. A new audit
event keeps payloads bounded and paths-free, while readers continue to tolerate
unknown event types.

Remote command submission, multiple operators, multiple host processes, tenant
boundaries, or a service-owned scheduler do not fit the current local ownership
model. Those changes require the remote/multi-user decision record's threat
model and exit criteria; increasing local queue concurrency does not silently
authorize any of them.

<!-- Source: src/contracts/backend-runner.ts -->
<!-- Source: src/contracts/backend-descriptors.ts -->
<!-- Source: src/runner/backend-runner-factory.ts -->
<!-- Source: src/services/sqlite-store/index.ts -->
<!-- Source: src/contracts/sidebar-command-metadata.ts -->
<!-- Source: src/ui/sidebar/ipc-validator.ts -->
<!-- Source: src/catalog/catalog-store.ts -->
<!-- Source: src/lib/path-containment.ts -->
<!-- Source: src/parser/audit-log-parser.ts -->

## Architectural invariants

The following statements summarize the boundaries the implementation relies
on:

1. One canonical workspace root owns one local Schegent state tree.
2. One authoritative window may perform host mutations for that workspace.
3. Each queue has at most one executing Task; workspace parallelism is bounded
   independently and remains opt-in.
4. A validated execution envelope is frozen before enqueue and is the value the
   controller executes.
5. Workspace Trust and primacy are checked before mutating sidebar handlers.
6. Backend subprocess authority is determined by its adapter and operating
   environment, not by catalog metadata alone.
7. Structured audit, raw transcripts, runtime logs, checkpoints, and metrics are
   distinct evidence classes with different sensitivity and retention.
8. Persisted migrations move forward; an unknown future state version is
   refused.
9. Absolute workspace paths and unsanitized backend output do not belong in
   webview projections or structured audit payloads.
10. A mutation acknowledgement reports the host's own decision, from one closed
    outcome vocabulary; the boundary does not re-decide eligibility, and it
    never reports an unattempted or unrecognized result as accepted.
11. Remote or multi-user expansion requires a new authority model, not merely a
    larger local concurrency setting.

<!-- Source: src/extension.ts -->
<!-- Source: src/contracts/run-request.ts -->
<!-- Source: src/ui/sidebar/message-router.ts -->
<!-- Source: src/state/workspace-state.ts -->
<!-- Source: src/queue/queue-manager.ts -->
<!-- Source: src/runner/backend-runner-factory.ts -->
