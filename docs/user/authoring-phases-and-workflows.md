# Authoring Phases and Workflows

Schegent ships an empty catalog so every prompt, permission, and transition in your process is explicit and reviewed. You can author definitions visually in **Dashboard → Builder** or import portable `schegent/v1` YAML files (see [Process YAML grammar](../reference/process-yaml.md)).

<!-- Source: ../../src/contracts/process-definitions.ts -->
<!-- Source: ../../src/config/process-definition-validator.ts -->
<!-- Source: ../../src/contracts/workflow-controls.ts -->

## Catalog lifecycle in Builder

Every **Phase** and **Workflow** in the catalog tracks two independent pointers plus version history:

1. **Draft (`Save`):** Editable working copy validated on save with concurrent-edit protection (`expectedDraftVersion` / `expectedRevision`). Drafts coexist alongside an active published version without affecting running or queued Tasks.
2. **Active (`Publish`):** Immutable published snapshot stamped with an increasing host catalog version. Only **Active** definitions can be launched or referenced by published parent Workflows.
3. **Version history (`Restore this version`):** Creates a new Draft from any historical version (the catalog retains up to 50 eligible historical versions while protecting active, draft, live, and referenced versions).
4. **Deactivate (`More … actions (⋯) → Deactivate…`, confirmed with `Remove`):** Retires an active definition after verifying no active parent Workflow depends on it.

Saving non-default custom Phase definitions or custom `retryCondition` expressions requires a trusted workspace and obeys `schegent.trust.allowCustomPhases` / `schegent.trust.allowCustomRetryConditions` (see [Security, privacy, and storage](security-privacy-and-storage.md#fine-grained-trust-scopes)).

## Phase fields reference

A Phase defines one AI-backed execution step. Every Phase requires an `id` (`phaseId` in YAML), `name`, and `version` (positive integer `>= 1`), plus **exactly one** prompt source: inline `instruction` or a workspace `skill` name.

| Field | Required / Default | Purpose and validation rules |
|---|---|---|
| `version` | Required (`>= 1`) | Positive integer definition version (`metadata.version` in YAML). |
| `description` | Optional | Short human summary up to `1024` characters (`metadata.description` in YAML). |
| `instruction` | Mutually exclusive with `skill` | Inline prompt text sent to the backend (up to `8192` characters). |
| `skill` | Mutually exclusive with `instruction` | Workspace slash-command / skill identifier invoked by the backend (up to `256` characters, for example `/speckit-plan`). |
| `runner` | Optional (inherits `schegent.backend.runner`) | Per-Phase backend override: `claude`, `codex`, or `agy`. |
| `model` | Optional | Model identifier override forwarded to the backend (validated against leading-dash flag injection; must exist in `schegent.models` if selected via UI). |
| `effort` | Optional | Reasoning effort hint: `low`, `medium`, `high`, `xhigh`, or `max` (where supported by the backend). |
| `timeoutSeconds` | Optional (inherits `schegent.invocation.idleTimeoutSeconds`) | Per-Phase idle timeout override in seconds: integer **`1`–`3600`** (`PHASE_TIMEOUT_MIN`–`PHASE_TIMEOUT_MAX`). Values above `3600` are rejected at validation; omit this field to inherit the host default. |
| `spendBoundUsd` | Optional (inherits `schegent.spend.maxUsdPerRun`) | Per-Phase USD spend bound override (raises pre-dispatch reservation floor under `strict-usd`). |
| `spendBoundTokens` | Optional (inherits `schegent.spend.maxTokensPerRun`) | Per-Phase token spend bound override for token-denominated backends (`codex`, `agy`). |
| `loopable` | Optional (`false`) | Marks whether the Phase supports bounded retry iteration loops. |
| `retryCondition` | Optional | Safe bounded DSL expression (up to `512` characters) evaluated after a successful turn to decide whether to repeat the Phase up to `schegent.loop.maxIterations`. |
| `isRequired` | Optional (`true`) | When `false`, a non-fatal Phase failure can be treated as optional according to Workflow routing. |
| `forceContinueOnRetryCap` | Optional (inherits `schegent.retry.forceContinueOnCap`) | Legacy boolean override to advance when `retryCondition` remains true at the iteration cap; superseded by `onRetryCap`. |
| `onRetryCap` | Optional (`fail`) | Three-valued policy when `retryCondition` is still true at the iteration cap: `fail`, `continue` (logs `[notify] forced-continue`), or `continue-degraded` (advances while marking the Run degraded). |
| `sideEffects` | Optional (omitted = workspace-mutating) | Declares expected effect scope: `none`, `workspace`, `git`, or `unrestricted`. Drives host verification defaults, Git approval gates, and `seatbelt-darwin` write narrowing. Note: `sideEffects: git` is refused on `codex` because Codex keeps `.git` read-only. |
| `evidencePolicy` | Optional (`required`) | Declares how a missing trailing audit block is reported: `required` (default; records a constitution warning), `best-effort` (records an unmet expectation and allows a trailing-line token fallback), or `none` (produces no audit block and no warning). Governs missing-block reporting rather than blocking Phase advancement. |
| `hostVerification` | Optional (derived from `sideEffects` & outputs) | How the host decides Phase success: `exit-code` (default for any workspace-mutating or output-producing Phase) or `model-token` (default only when `sideEffects: none` and no outputs are declared). **Self-certification disclosure:** the host does not verify your phase's correctness — under `model-token` verification, the model itself emits the completion token in stdout. Do not use `model-token` as a security gate for untrusted or mutating work; add an independent verification Phase (`sideEffects: none` with `hostVerification: exit-code` and a bounded `retryCondition`) when a Workflow needs automated checks (see [Threat model](../reference/threat-model.md)). |
| `nativeReview` | Optional | Native review kind: **`code`** or **`security`**. Auto-populates the default native-review `retryCondition` unless overridden under `schegent.trust.allowCustomRetryConditions`. On `runner: codex`, `nativeReview: security` invokes the standalone `codex-security` scanner, which requires separate explicit consent in `schegent.backend.uncontainedScanners` and workspace binary fingerprint binding. |
| `capabilities` | Optional (omitted = all allowed) | Restricts permitted capability classes (`workspace-write`, `outside-workspace-write`, `process-spawn`, `network`). **YAML encoding note:** in `schegent/v1` YAML, `capabilities` is a **comma-separated scalar string** (for example `"workspace-write,process-spawn"` or `""` for the empty set), never a YAML sequence—omitting the key keeps the unbounded default. **Tool-access restriction, not OS isolation:** if the selected backend cannot enforce a requested restriction, Schegent refuses dispatch before spawning. |
| `resultContract` | Optional | Declares structured typed fields (**`string`**, **`number`**, or **`boolean`**) extracted from `source.kind` (`declared-output`, `backend-result`, or `diagnostic-records`) for downstream Workflow branching and inspection. |

## Composable Workflow authoring

A **Workflow** connects nodes into a versioned execution graph with explicit public `inputs` and `outputs`:

- **Nodes:** Each node has a stable `nodeId` (never positional indexes) and targets either a `phaseId` or a child `workflowId`.
- **Static closure limits:** At launch, Schegent freezes the entire transitive closure (`FrozenWorkflowClosure`) with hard bounds:
  - Maximum nesting depth: **8 levels**
  - Maximum distinct definitions: **64**
  - Maximum expanded nodes: **256**
- **Control edges:** Outgoing edges from a node are evaluated exclusively in ascending `priority` order (then authored order), with at most one `default` edge checked last. Conditions use structured typed comparisons against `resultContract` fields or outputs—never arbitrary script strings. If a higher-priority condition cannot be resolved, lower-priority and default edges are blocked rather than falling through.
- **Data bindings:** Connect Workflow public inputs or completed upstream node outputs to downstream node input ports. Collection selectors support `first`, `last`, `exactlyOne`, or full ordered collection pass-through.
- **Phase-to-phase context handoff (opt-in):** Edges may opt in to pinning declared upstream outputs into a digest-verified handoff manifest delivered directly in the downstream ACP prompt. Handoff content stored in SQLite is bounded by `schegent.storage.handoffContentRetentionMaxAgeDays` (default 30 days) and `schegent.storage.handoffContentRetentionMaxBytes` (default 32 MiB), with active/paused Runs protected.

## Structured control blocks

Workflows support three bounded control constructs (up to **2 nesting levels** of dynamic control and **100 controlled dispatches** per root Run):

1. **`Repeat`:** Repeats a child Workflow up to a required authored `maxIterations` ceiling (**1–25 passes**, no default) with explicit carry mappings between passes and an `onExhausted` policy (**`pause`** [default] or **`fail`**).
2. **`ForEach`:** Iterates serially over a frozen, digest-pinned item collection (default **50 items**, maximum **100 items**) from a Workflow input or upstream node output, with configurable `onItemError` handling.
3. **`CandidateBlock` (backend recovery & budgets):** Declares **1–8 ordered candidate backends/Phases** with per-candidate attempt caps (default **3**, max **20**, max **40** block dispatches), exponential backoff, availability monitoring (`first-ready`, `wait-for-selected`, `stop-on-unavailability`), shared quota permits (`waiting-permit`), and budget mode:
   - **`count-only`:** Bounds attempts by count.
   - **`strict-usd`:** Performs pre-dispatch USD spend reservation using `schegent.spend.strictAttemptUpperBoundUsd` (application-scoped floor) raised by any per-Phase `spendBoundUsd`, tightened live by `schegent.spend.maxUsdPerRun`. Only USD-denominated backends (`claude`) produce a verified reservation; token-only backends (`codex`, `agy`) remain `unavailable` under `strict-usd` without invented rate cards.

## Migrating legacy Pipeline definitions

If your workspace contains older `Pipeline` definitions or Workflows referencing `node.pipelineId`:

- Open **Builder** — invalid legacy Workflow rows appear with the diagnostic `legacy-pipeline-field`.
- Replace each `pipelineId` node target with a child `workflowId` (converting the old linear Pipeline sequence into a `kind: Workflow` document with explicit `nodes` and `connections`) and re-publish.
- Replace `schegent.defaultPipelineId` with `schegent.defaultWorkflowId` in your settings.

<!-- Source: ../../src/config/workflow-catalog.ts -->
<!-- Source: ../../src/services/workflow-execution/attempt-cost-estimator.ts -->
