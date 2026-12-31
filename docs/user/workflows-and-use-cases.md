# Workflows and Use Cases

This guide provides goal-oriented, copy-pasteable recipes for everyday and advanced Schegent workflows. For incident recovery, see [Troubleshooting and recovery](troubleshooting-and-recovery.md) and the [SQLite rollback runbook](../reference/sqlite-rollback-runbook.md).

<!-- Source: ../../examples/speckit-new-feature.workflow.yaml -->
<!-- Source: ../../examples/workflow-control/02-candidate-block-recovery.workflow.yaml -->
<!-- Source: ../../src/queue/queue-manager.ts -->

## 1. Author and run a two-step Workflow from scratch

Save the following self-contained single-document `schegent/v1` YAML package (for example `review-and-summarize.workflow.yaml`) and import it via **Dashboard → Builder → Import… → Choose file…** (or paste and click **Check**), then click **Confirm import**:

```yaml
apiVersion: schegent/v1
kind: Workflow
metadata:
  id: inspect-and-summarize
  name: Inspect and Summarize
  description: Read-only repository inspection followed by a summary report.
  version: 1
spec:
  inputs:
    - portId: target-path
      label: Target file
      type: local-file
      required: true
  outputs:
    - portId: summary
      label: Summary report
      type: file
      required: true
  nodes:
    - nodeId: inspect
      kind: phase
      phaseId: inspect-files
      label: Inspect Files
    - nodeId: summarize
      kind: phase
      phaseId: write-summary
      label: Write Summary
  connections:
    - from:
        nodeId: inspect
      to:
        nodeId: summarize
        kind: node
  bindings:
    - kind: input
      nodeId: inspect
      inputKey: target-path
      type: local-file
      required: true
      source:
        from: workflow-input
        portId: target-path
    - kind: output
      nodeId: summarize
      portId: summary
      outputKey: summary
      type: file
  startNodeIds:
    - inspect
included:
  phases:
    - metadata:
        phaseId: inspect-files
        name: Inspect Files
        version: 1
      spec:
        instruction: Inspect the provided file and list key interfaces and risks.
        sideEffects: none
        evidencePolicy: best-effort
        hostVerification: exit-code
    - metadata:
        phaseId: write-summary
        name: Write Summary
        version: 1
      spec:
        instruction: Write a concise Markdown summary to the declared output target.
        sideEffects: workspace
        evidencePolicy: best-effort
        hostVerification: exit-code
```

**Launch it:**
1. Open **Dashboard → Queues → Default queue → Add work**.
2. Under **Workflows**, click **Inspect and Summarize** (clicking the row opens the launch form directly).
3. Pick an existing workspace file for `target-path`, enter a workspace-contained path (such as `out/summary.md`) for `summary`, and fill in **Instructions**.
4. Click **Add task**.
5. When an empty queue enters **Waiting to start** (`idle-pending`), click **Start queue → Start now** (and approve the Repository Agent-Config Acknowledgement modal if prompted for an uncontained backend, or the Git Mutation Plan Approval modal for Workflows with `sideEffects: git` Phases).

**Expected outcome:** Schegent freezes the two-node closure, admits the Task atomically, executes `inspect` then `summarize`, verifies `out/summary.md` stays inside the workspace, marks the Task `completed`, and records the Run in **History** and `.schegent/audit.log`.

## 2. Batch-enqueue multiple Tasks at once

In **Add work**, separate multiple task descriptions with `---schegent-task---` on its own line:

```text
Add unit tests for src/lib/format.ts
---schegent-task---
Add unit tests for src/lib/path-containment.ts
```

Schegent submits each Task sequentially in order and stops immediately at the first validation refusal or timeout so partial failures are obvious.

## 3. Manage multiple Queues, concurrency, schedules, and failure policies

- **Create up to 20 queues:** From **Queues**, click **New queue** (names must be unique case-insensitively, up to 64 characters; up to 100 pending Tasks per queue).
- **Raise global concurrency (`globalConcurrencyCap`):** Click **Queue defaults** (opens **Settings → Queues**) to set `globalConcurrencyCap` between `1` and `20` (default `1`). This value is workspace state saved via `CMD_SAVE_QUEUE_SETTINGS` rather than `settings.json`.
  - **Shared working-tree disclosure:** Above `1`, concurrent Runs across different queues **share one working tree** by default. They may edit the same files, semantic conflicts between Runs are possible, and a recovery checkpoint may be declined as unattributable. To provision a separate Git worktree per Run, enable [Execution lanes](execution-lanes-and-review.md) (`schegent.lanes.enabled: true`).
- **Waiting to start (`idle-pending`) and scheduled starts:** Adding a Task from **Add work** onto an empty queue parks the queue in **Waiting to start** (`idle-pending`) until you click **Start queue**. The start-mode chooser offers **Start now**, **Start in** (relative `HH:MM` offset), **Start at** (clock time), or **Cancel schedule** (up to 7 days ahead; survives reload and re-arms on activation).
- **Control behavior after a failed Task (`schegent.queue.haltOnTaskFailure`):**
  - Default **`halt-on-failure`**: stops that queue from starting any further pending Tasks until you retry, remove, or attest the failed Task as completed. Canceled rows never block a queue. Queue halts are derived fresh from failed rows on each drain—nothing about a halt is persisted separately.
  - **`continue`**: allows the queue to keep draining remaining Tasks after a failure.
  - Per-queue overrides in Queue Detail take precedence over the workspace setting.

## 4. Control in-flight Phases and Runs

Open **Run Detail** from **Queue Detail** to control an active or paused Run:

- **Breakpoints:** Toggle a breakpoint on any future Phase to pause automatically before dispatch.
- **Pause / Resume / Cancel:** Pause waits for the active attempt boundary or cancels safely; **Cancel** bypasses the global serialized mutation queue so it dispatches immediately even behind long start/clear operations.
- **Restart / Retry Now / Skip:** Retry an attempted Phase immediately, restart from an earlier Phase, or skip a failed Phase (`run-failed` skip handling).

### What Disable and Enable tell the operator

Disable and Enable travel the same host acknowledgement path as Pause, Resume, Restart, and Skip, and the control displays one sentence explaining every outcome:

| Outcome | Sentence the control shows |
|---|---|
| Accepted | Nothing; any earlier sentence on the control is cleared. |
| `run-terminal` | This Run has already finished, so its Phases can no longer be changed. |
| `phase-already-started` (Disable) | That Phase has already started, so it can no longer be disabled. |
| `no-disabled-override` (Enable) | That Phase is not disabled, so there is nothing to enable. |
| `phase-not-future` (Enable) | That Phase has already started, so it can no longer be enabled. |
| `workspace-not-trusted`, `untrusted-workspace` | The workspace is not trusted, so this control is unavailable. |
| `secondary-window-readonly` | This window is not the primary one, so it cannot change the Run. |
| No answer within the wait | The host has not answered yet. The change may still happen; this view will update when it does. |

If the wait times out, do not click repeatedly—the host may still complete the command and update the view when its acknowledgement arrives.

## 5. Run `strict-usd` Candidate Recovery Workflows and `Counted try now`

Shipped example `examples/workflow-control/02-candidate-block-recovery.workflow.yaml` demonstrates a `CandidateBlock` with a `strict-usd` budget ceiling:

1. **Configure the application-scoped per-attempt ceiling:** Set `schegent.spend.strictAttemptUpperBoundUsd` in your VS Code **User** settings (for example `1.50` for a `$5.00` workflow budget). Without this setting, launching a `strict-usd` Workflow refuses cleanly with `strict-cost-unsupported`.
2. **Optional live run ceiling:** Set `schegent.spend.maxUsdPerRun` to tighten admission dynamically across the Run without re-publishing the Workflow.
3. **Import and trigger `02-candidate-block-recovery.workflow.yaml`:** Schegent verifies closure feasibility before admission (at least one verified-USD candidate—such as `claude`—fits within the limit; token-only candidates like `codex` or `agy` are reported honestly as `unavailable`).
4. **Use `Counted try now`:** While a candidate block is waiting in backoff or availability monitoring, open the **Candidate Block Inspector** in Run Detail, select any candidate slot with `allowUnverifiedTrial: true` (where `tryNowAllowed` is true), and click **Counted try now**. Schegent atomically commits one counted attempt, reserves spend, records an idempotent command receipt, enqueues the attempt, and wakes the queue. Ineligible slots display their exact `tryNowRefusalReason`.

## 6. Shared quota permits and automatic wakeups

When multiple Runs compete for the same backend quota target across queues:

- `QuotaPermitArbiter` grants permits up to configured capacity and parks contending candidate blocks cleanly in **`waiting-permit`** with a durable FIFO `sequence` number (displayed as `permitWaitPosition` in Run Detail) instead of failing the Workflow.
- When an active attempt finishes or releases a permit, `WaitingBlockWakeupCoordinator` dispatches waiting Runs in ascending FIFO `sequence` order on `capacity-changed` or `frame-due` events without overriding `operator-paused` or `idle-pending` queues.
- If a crash leaves a permit in **`held-uncertain`**, see [Workflow control recovery runbook](../reference/workflow-control-recovery.md) for verified operator release (`confirmedProcessStopped: true`).

## 7. Rerun Workflows from History, inspect Metrics, and export Historical Reports

- **History Rerun:** Open **Dashboard → History**, select a completed or failed Workflow Run, and click **Run again…**. Schegent opens the **Repeat this run** drawer against the current **Active** published definition, pre-filling the retained task description while prompting you to enter any required Workflow input ports (History does not persist prior input port values or file/folder/URL attachments; legacy Pipeline entries display `legacy-pipeline-retired` migration guidance).
- **Usage & Cost Accounting:** Open **Dashboard → Metrics → Overview** to view reported USD costs (`claude`), token counts (`codex`, `agy`), estimated vs. reported lanes, completeness status, and historical revisions (switching between **Live log** and **With archives**).
- **Historical Reports & Exports:** Open **Dashboard → Metrics → Reports** to query bounded report views (including live `attempt-detail` populated from SQLite `steps`/`attempts` rows), click **Create snapshot** to persist durable reports in SQLite `report_manifests` that survive audit retention pruning, load or delete saved snapshots, and export as **JSON** (exact lossless format) or **CSV** (bounded spreadsheet profile).

## 8. Export metadata-only metrics over OTLP/HTTP

Telemetry export is **disabled by default** and never exports prompts, responses, transcripts, tool arguments, or file paths:

1. Store your bearer token or header value securely via **Command Palette → `Schegent: Set Telemetry Export Credential`** (stored in VS Code `SecretStorage` under a `schegent.telemetry.*` or `schegent.otlp.*` key—never put raw tokens in `settings.json`).
2. Configure these `application`-scoped User settings:
   - `schegent.telemetry.export.enabled`: `true`
   - `schegent.telemetry.export.endpoint`: `https://collector.example.com/v1/metrics` (or `http://127.0.0.1:4318/v1/metrics` with `schegent.telemetry.export.allowPlaintextLoopback: true`)
   - `schegent.telemetry.export.protocol`: `otlp-http-json` (only supported protocol; `otlp-http-protobuf` and `otlp-grpc` refuse explicitly)
   - `schegent.telemetry.export.credentialSecretKey`: your stored secret key name
   - `schegent.telemetry.export.credentialHeaderName`: `Authorization` (default; transport-reserved headers are rejected)
   - `schegent.telemetry.export.contentPolicy`: `metadata-only` (`content` is refused with `content-export-unsupported`)

<!-- Source: ../../src/services/telemetry-export/otlp-http-transport.ts -->
<!-- Source: ../../src/services/workflow-execution/quota-permit-arbiter.ts -->
<!-- Source: ../../webview-ui/src/lib/lifecycle-control-ipc.ts -->
