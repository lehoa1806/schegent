# Schegent Webview UI

Svelte 5 + Vite 7 application rendering both the compact Schegent **Sidebar** and the full-window **Dashboard** inside VS Code webviews. A single Vite build emits two HTML entry points (`index.html` and `dashboard.html`) into `../dist/webview/`.

<!-- Source: package.json -->
<!-- Source: src/dashboard/routes.ts -->
<!-- Source: src/App.svelte -->

## Surfaces and routes

| Surface | Entry | Purpose |
|---|---|---|
| **Sidebar** | `src/App.svelte` (`index.html`) | Compact, non-scrolling status view with connection indicator, Status Row (status chip, feature, elapsed time, secondary-window badge), Stats Strip (active phase, progress, stream pressure, health), Current Task activity/process summary, and an **Open Dashboard** button. |
| **Dashboard** | `src/dashboard/App.svelte` (`dashboard.html`) | Full-window operator console with six top-level routes declared in `src/dashboard/routes.ts`: `operations` (**Queues**), `history` (**History**), `metrics` (**Metrics**), `system` (**System Log**), `builder` (**Builder**), and `settings` (**Settings**). |

### Three-tier drill-down under `operations` (`Queues`)

1. **`queues` (`QueuesTier`):** Overview of 1–20 queues, lifecycle status, failure policy badges, and **New Queue** / **Queue defaults** actions.
2. **`queue-detail` (`QueueDetailTier`):** Ordered task rows (`QueueDetailRows`), queue pause/resume/clear controls (`QueueControls`), `idle-pending` / schedule panel (`QueueIdlePendingPanel`), and the **Add work** task composer (`WorkflowTriggerForm` + `QueueTaskComposer`) where Workflows are launched.
3. **`run-detail` (`RunDetailTier`):** Connected Workflow topology and call stack, phase progression & breakpoints, live phase log tail (`MSG_PHASE_LOG_BATCH`), declared outputs, Change Review panel, context handoff inspector, and `CandidateBlockInspector` (including `Counted try now` and `UncertainPermitReleaseBanner`).

## Directory layout

```text
webview-ui/
├── src/
│   ├── App.svelte                   # Sidebar root
│   ├── main.ts                      # Sidebar entry point
│   ├── dashboard/                   # Dashboard entry, 6-route router (routes.ts), lazy route loader
│   ├── components/                  # Svelte 5 UI components
│   │   ├── drilldown/               # QueuesTier, QueueDetailTier, RunDetailTier
│   │   ├── Runs/                    # WorkflowTriggerForm, CandidateBlockInspector, UncertainPermitReleaseBanner
│   │   ├── PhaseLogFeed/            # Live sanitized phase-log entry cards
│   │   ├── PipelineBuilderEditors/  # Phase, Workflow, and ModelCatalog editors
│   │   ├── settings/                # SettingsView (7 one-at-a-time sections: Backends, Runs and retries, Queues, Logs and retention, Privacy and evidence, Trust and prompts, Failure signatures; 4 general/*.svelte <summary> headings match docs/reference/settings.md), QueueDefaultsSection, FatalSignaturesTab
│   │   └── WorkflowRun/             # Composable workflow topology & continuation panels
│   └── lib/
│       ├── generated/               # Generated IPC & snapshot mirrors (do not hand-edit; run npm run contracts:generate)
│       ├── snapshot-store.svelte.ts # Authoritative WorkflowSnapshot v4 state & delta reconciliation
│       ├── host-transport.ts        # VS Code webview postMessage transport + correlation tracking
│       ├── use-confirm.ts           # Destructive-action confirmation helper & NEVER_SUPPRESSIBLE set
│       └── *-ipc.ts                 # Typed per-family command wrappers around postCommand
├── vite.config.ts
└── vitest.config.ts
```

## Development and testing

Run commands from the repository root (`../`):

```bash
npm --prefix webview-ui ci
npm run build:webview
npm run dev:webview
npm run typecheck:webview
npm run lint:webview
npm run test:webview
npm run test:webview:coverage
```

## Boundary rules

- **No runtime host imports:** `webview-ui/src/` must never import runtime code from `../src/`; shared IPC types and snapshot shapes are generated into `src/lib/generated/` via `npm run contracts:generate`.
- **No remote assets:** Strict webview CSP forbids external fonts, scripts, or stylesheets (`vscode-webview://` local bundles only).
- **Typed command wrappers & confirmations:** Send host commands through the dedicated `src/lib/*-ipc.ts` modules and gate destructive commands through `useConfirm`.
- **Settings heading parity:** Settings renders 7 one-at-a-time navigation sections (`Backends`, `Runs and retries`, `Queues`, `Logs and retention`, `Privacy and evidence`, `Trust and prompts`, `Failure signatures`); the four `<summary>` headings inside `src/components/settings/general/*.svelte` still match the `## ` section headings in `../docs/reference/settings.md` verbatim (`tests/lint/settings-group-heading-parity.test.ts`).
