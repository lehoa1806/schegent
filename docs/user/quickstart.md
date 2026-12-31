# Quickstart Guide

Go from a fresh checkout to a queued Task, a running Workflow, and inspected Run evidence in minutes.

<!-- Source: ../../package.json -->
<!-- Source: ../../examples/speckit-new-feature.workflow.yaml -->
<!-- Source: ../../src/config/pipeline-config.ts -->

## Prerequisites

- **VS Code `1.125.0+`** recommended (ships SQLite `3.51.3+`; minimum declared API floor is `1.107.0` with SQLite `3.50.4+` required by the embedded store).
- **Node.js `22.22.3+` (22.x) or `24.15.0+` (24.x)** (`.nvmrc` pins `24.19.0`) to build the VSIX from source.
- **Git** installed and on `PATH`.
- **At least one authenticated local coding-agent CLI**:
  - `claude` (Claude Code CLI — default backend)
  - `codex` (OpenAI Codex CLI — runs with `--sandbox workspace-write`)
  - `agy` (Antigravity CLI)

Verify your chosen CLI works non-interactively in a terminal before launching Schegent (for example, `claude --version`, `codex --version`, or `agy --version`).

## Step 1: Build and install Schegent

Schegent is currently installed from a locally packaged VSIX (or launched via VS Code's Extension Development Host):

```bash
nvm use
npm ci
npm --prefix webview-ui ci
npm run build
npm run package
```

Install the generated VSIX into VS Code:

```bash
code --install-extension schegent-0.2.0.vsix --force
```

> **Alternative (source development launch):** Open this repository in VS Code, run the two-command install and `npm run build`, then press **F5** and select the **`Run Extension`** configuration defined in `.vscode/launch.json`.

## Step 2: Open a disposable, trusted workspace

> **Before your first live Run:** Schegent is local-first for state and evidence, **not** offline for AI execution. The backend CLI you choose sends your prompt, referenced files, and tool context to its configured model provider using your CLI login, regardless of Schegent's local capture settings. Review [Concepts and capabilities](concepts-and-capabilities.md#local-first-and-egress-boundaries) and [Security, privacy, and storage](security-privacy-and-storage.md) before running against sensitive repositories.

Create or open a **disposable Git checkout** you can reset or delete:

```bash
mkdir -p /tmp/schegent-demo && cd /tmp/schegent-demo
git init
mkdir -p .specify
git commit --allow-empty -m "chore: initial commit"
```

Open `/tmp/schegent-demo` in VS Code and **Trust** the folder when prompted. Schegent activates automatically when a workspace contains `.specify/` or `.schegent/`, or whenever you run **Schegent: Open Dashboard** from the Command Palette.

## Step 3: Check backend availability and permissions

1. Click the **Schegent** icon in the Activity Bar and click **Open Dashboard** (or run **Schegent: Open Dashboard**).
2. Open **Settings** in the Dashboard top navigation to verify that your backend binary (`claude`, `codex`, or `agy`) reports as available. If the binary is outside `PATH`, set `schegent.cli.path`, `schegent.codex.path`, or `schegent.agy.path`.
3. Understand the default permission prompt:
   - `claude` (default) and `agy` invoke the CLI with `--dangerously-skip-permissions` and no native backend OS sandbox. A fresh install refuses its first run until you add the backend ID to `schegent.backend.uncontainedBackends` (an `application`-scoped User setting, default `[]`).
   - When you trigger your first Run on `claude` or `agy`, Schegent displays a confirmation dialog explaining what granting that backend means. Approving writes only that one backend ID to your User settings; cancelling starts nothing.
   - `codex` runs with `--sandbox workspace-write` and requires no uncontained grant on containment-qualified tuples (see [Backends and sandboxing](backends-and-sandboxing.md)).

## Step 4: Import a starter Workflow definition

Schegent ships with an **empty active catalog** so it never runs hidden prompts.

For your first run in the bare `/tmp/schegent-demo` repository from Step 2, import this self-contained, read-only starter Workflow (it requires zero `/speckit-*` skills, zero `.specify/` templates, and no Git mutations):

```yaml
apiVersion: schegent/v1
kind: Workflow
metadata:
  id: hello-repository
  name: Hello Repository Walkthrough
  description: Inspect the workspace and summarize its structure without modifying files.
  version: 1
spec:
  inputs:
    - portId: focus
      label: Inspection focus
      type: text
      required: false
      description: Optional question or area to inspect.
  nodes:
    - nodeId: inspect
      kind: phase
      phaseId: repo-overview
      label: Inspect Repository
  bindings:
    - kind: input
      nodeId: inspect
      inputKey: focus
      type: text
      required: false
      source:
        from: workflow-input
        portId: focus
  startNodeIds:
    - inspect
included:
  phases:
    - metadata:
        phaseId: repo-overview
        name: Repository Overview
        version: 1
        description: Read-only repository summary phase.
      spec:
        instruction: Inspect the current repository layout in read-only mode, summarize what exists, and end with a concise Markdown overview of key files.
        runner: claude
        sideEffects: none
        evidencePolicy: best-effort
        hostVerification: exit-code
        capabilities: ""
        timeoutSeconds: 300
        onRetryCap: fail
```

To import it:

1. In the Dashboard, open **Builder**.
2. Click **Import…**, paste the YAML above (or click **Choose file…** for a `.yaml` file on disk), and click **Check**.
3. Review the preflight plan showing the Phase and Workflow that will be imported, then click **Confirm import**.
4. Confirm **Hello Repository Walkthrough** appears as **Active** in the Builder list.

> **Using the shipped `examples/` packages:** Both the repository and the packaged VSIX (under `~/.vscode/extensions/schegent.schegent-<version>/examples/` as plain YAML files, never auto-loaded into the runtime SQLite catalog) include `examples/speckit-new-feature.workflow.yaml` (full spec-driven workflow — expects `.specify/` templates and `/speckit-*` skills, pins model IDs, and **mutates workspace files and Git**), `examples/speckit-bugfix.workflow.yaml`, and `examples/workflow-control/` (`Repeat`, `ForEach`, and `CandidateBlock` examples). Use the Speckit examples only in disposable checkouts initialized with Speckit skills and templates.

## Step 5: Queue and run your first Task

1. Open **Queues** in the Dashboard and click **Default queue** to open **Queue Detail**.
2. Click **Add work**.
3. Under **Workflows**, click **Hello Repository Walkthrough** (clicking the row opens the launch form directly).
4. Enter your **Instructions** (and an optional **Inspection focus** value) and click **Add task**.
5. Adding work to an empty queue places the queue in **Waiting to start** (`idle-pending`) so nothing spawns before you are ready. Click **Start queue**, then choose **Start now** (or **Start in** / **Start at** to schedule a delayed start).
6. Watch for pre-run VS Code confirmation dialogs when applicable:
   - **Repository Agent-Config Acknowledgement:** Appears before an uncontained backend runs if the repository contains vendor agent config files (`.claude/`, `.codex/`, `.agy/`, `CLAUDE.md`, `AGENTS.md`).
   - **Git Mutation Plan Approval:** Appears when a Workflow includes any Phase declaring `sideEffects: git` (such as `examples/speckit-new-feature.workflow.yaml`).

## Step 6: Inspect live progress and evidence

1. Click the running Task in **Queue Detail** to open **Run Detail**.
2. Watch phase progression, live phase logs (redacted and bounded), declared outputs, and elapsed time. Use the Phase controls to pause, resume, skip, restart, or cancel if needed.
3. After the Run finishes, inspect:
   - **History** — terminal summary, failure cause, cost/phase counts, retained description preview, execution visibility, evidence export/delete actions, and **Run again…** (opens **Repeat this run**, carrying forward the retained description while prompting for any required Workflow input ports, which History does not store).
   - **Metrics** — **Overview** (token/USD usage accounting across live log or live + archives) and **Reports** (**Create snapshot** to persist durable historical reports in SQLite).
   - **System Log** — structured runtime logs.
   - **Command Palette → `Schegent: Show Audit Log`** and **`Schegent: Verify Audit Chain`** — SHA-256 hash-chained metadata audit log in `.schegent/audit.log`.

## Cleaning up after a trial

Closing the window and deleting `/tmp/schegent-demo` removes the disposable repository and its `.schegent/` evidence files, **but does not remove machine-level User settings or extension global storage**:

- If you granted `claude` or `agy` in `schegent.backend.uncontainedBackends`, remove that ID from your VS Code User settings (`settings.json`) to revoke the grant across all workspaces.
- To remove SQLite operational records stored in VS Code global storage for a workspace before deleting the folder, run **Schegent: Purge Workspace Store Data** from the Command Palette while the folder is open.

## Next steps

- Learn how Schegent models work and manages leases: [Concepts and capabilities](concepts-and-capabilities.md)
- Build your own Phases and composable Workflows: [Authoring Phases and Workflows](authoring-phases-and-workflows.md)
- Explore multi-queue, `strict-usd`, isolated lanes, and OTLP recipes: [Workflows and use cases](workflows-and-use-cases.md)
- When something stops or refuses: [Troubleshooting and recovery](troubleshooting-and-recovery.md)
