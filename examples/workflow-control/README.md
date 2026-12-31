# Workflow Control Flow Examples

Four self-contained `schegent/v1` YAML packages demonstrating Schegent's structured Workflow control constructs. Import any file via **Dashboard → Builder → Import YAML**.

<!-- Source: 01-phase-repetition-and-branching.workflow.yaml -->
<!-- Source: 02-candidate-block-recovery.workflow.yaml -->
<!-- Source: 03-scoped-workflow-repeat.workflow.yaml -->
<!-- Source: 04-sequential-workflow-foreach.workflow.yaml -->

| File | Demonstrates | Notes |
|---|---|---|
| [`01-phase-repetition-and-branching.workflow.yaml`](01-phase-repetition-and-branching.workflow.yaml) | Phase retry loops (`retryCondition`) and conditional Workflow edge branching. | Uses structured `resultContract` fields for deterministic routing. |
| [`02-candidate-block-recovery.workflow.yaml`](02-candidate-block-recovery.workflow.yaml) | `CandidateBlock` multi-backend recovery with a `strict-usd` budget ceiling and `Counted try now`. | Configure `schegent.spend.strictAttemptUpperBoundUsd` (for example `<= 5.00`) in User settings before launching; without it, pre-admission refuses with `strict-cost-unsupported`. |
| [`03-scoped-workflow-repeat.workflow.yaml`](03-scoped-workflow-repeat.workflow.yaml) | Scoped child-Workflow `Repeat` loop (up to 25 passes) with explicit carry mappings. | Stops on exit condition or configured `onExhausted` policy. |
| [`04-sequential-workflow-foreach.workflow.yaml`](04-sequential-workflow-foreach.workflow.yaml) | Sequential `ForEach` iteration over a frozen, digest-pinned item collection (up to 100 items). | Executes items serially with typed per-item error policy. |

See [Authoring Phases and Workflows](../../docs/user/authoring-phases-and-workflows.md) and [Workflow control recovery runbook](../../docs/reference/workflow-control-recovery.md) for full details.
