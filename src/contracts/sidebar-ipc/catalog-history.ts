// Feature 101 (US4, T049) — the one new IPC command: read a past version's body.
//
// Everything about a definition's history rides the snapshot already, as
// metadata (FR-012). What does not, and must not, is the version *bodies*: a
// definition with fifty retained versions would put fifty bodies on every
// snapshot to serve the one an operator eventually opens. So a body is pulled
// on demand, on the acknowledgement, exactly as the phase-log, metrics,
// audit-pointer, and preflight reads already do (FR-012a).
//
// **A coordinate, never a path** (FR-034). The request names `(kind, id,
// versionId)` and there is no path field to fill — not as a convenience, but
// because the store is segment-addressed and a path on the wire would be a
// second way to name a record, one the store would then have to trust.
//
// The whole command is declared here rather than inline in the barrel because
// the barrel is at its LOC budget and this is the shape that keeps its footprint
// to the registration itself: the literal, the type entry, the union member, and
// the guard-map entry. The guard body lives with the shapes it checks.

import type { CatalogKind, CatalogVersionId } from '../catalog-store';
import type { ReadDefinitionVersionCommand } from '../generated/sidebar-ipc-types';

/**
 * Which version to read.
 *
 * A coordinate. No path crosses this boundary in either direction (FR-034).
 */
export interface ReadDefinitionVersionRequest {
  readonly kind: CatalogKind;
  readonly id: string;
  readonly versionId: CatalogVersionId;
}

export type { ReadDefinitionVersionCommand };

/**
 * The version's body, verbatim, and nothing else.
 *
 * A closed shape with one field, which is what lets the response validator
 * (`../validators/catalog-history`) reject a path smuggled in beside the body
 * rather than ignoring it. There is no `versionId` echo here: the webview
 * correlates on the acknowledgement id and already knows what it asked for, and
 * a second copy of the coordinate would be a second thing that can disagree.
 */
export interface ReadDefinitionVersionResponse {
  readonly body: Readonly<Record<string, unknown>>;
}
