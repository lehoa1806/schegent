# Example Definitions

Importable `schegent/v1` YAML examples for **Dashboard → Builder → Import…** (review preflight, then **Confirm import**).

<!-- Source: speckit-new-feature.workflow.yaml -->
<!-- Source: speckit-bugfix.workflow.yaml -->
<!-- Source: model-catalog.yaml -->

## Included files

| File | Kind | Purpose |
|---|---|---|
| [`speckit-new-feature.workflow.yaml`](speckit-new-feature.workflow.yaml) | `Workflow` + `Phase` bundle | End-to-end spec-driven feature delivery workflow (specify, clarify, plan, tasks, checklist, analyze, implement, converge, code review, security review, finalize). **Mutates workspace files and Git**—test only in a disposable checkout. |
| [`speckit-bugfix.workflow.yaml`](speckit-bugfix.workflow.yaml) | `Workflow` + `Phase` bundle | Bug-fix workflow (report, patch, pre-verification, implementation, post-verification). |
| [`model-catalog.yaml`](model-catalog.yaml) | `ModelCatalog` | Starter backend model catalog grouped by `claude`, `codex`, and `agy`. |
| [`workflow-control/`](workflow-control/README.md) | `Workflow` + `Phase` bundles | Four focused control-flow examples covering phase repetition/branching, `CandidateBlock` recovery (`strict-usd`), scoped child-Workflow `Repeat`, and sequential `ForEach`. |

## This is documentation, not shipped state

Schegent ships an **empty runtime catalog** — although these YAML files travel as plain documentation files inside the `.vsix` archive under `extension/examples/` (typically `~/.vscode/extensions/schegent.schegent-<version>/examples/`) for offline import, they are **never compiled into the extension binary** and never auto-installed into a workspace's SQLite catalog. They arrive through the same Process YAML import and publish flow as your own definitions (see [Quickstart guide](../docs/user/quickstart.md) and [Process YAML grammar](../docs/reference/process-yaml.md)).

These examples track this checkout. A build older than this checkout can refuse them or report field defects on a valid file; if that happens, install the build that matches this checkout and reload the window before importing.
