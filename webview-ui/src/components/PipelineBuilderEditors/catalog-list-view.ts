// Shared list view filtering, count formatting, and return-focus helper for
// the Phases and Workflows catalog lists (L096).

import type { DefinitionState } from '../../lib/snapshot-types';
import type { DefinitionValidity } from '../Builder/definition-row-state';

export type CatalogStatusView = 'all' | 'active' | 'draft' | 'invalid';

export const CATALOG_STATUS_VIEWS: readonly {
  readonly id: CatalogStatusView;
  readonly label: string;
}[] = [
  { id: 'all', label: 'All' },
  { id: 'active', label: 'Active' },
  { id: 'draft', label: 'Draft' },
  { id: 'invalid', label: 'Invalid' }
];

const VIEW_STATES: Readonly<Record<'active' | 'draft', readonly DefinitionState[]>> = {
  active: ['active', 'active-with-draft'],
  draft: ['draft', 'active-with-draft']
};

export interface CatalogRowFacts {
  readonly name: string;
  readonly id: string;
  readonly description?: string;
  readonly sourceStatus: DefinitionValidity;
  readonly state?: DefinitionState;
}

export function catalogRowVisible(
  row: CatalogRowFacts,
  view: CatalogStatusView,
  query: string
): boolean {
  const viewMatch =
    view === 'all'
      ? true
      : view === 'invalid'
        ? row.sourceStatus === 'invalid'
        : row.state !== undefined && VIEW_STATES[view].includes(row.state);
  if (!viewMatch) return false;
  const needle = query.trim().toLowerCase();
  if (needle === '') return true;
  return [row.name, row.id, row.description ?? ''].some((text) =>
    text.toLowerCase().includes(needle)
  );
}

export function catalogCountLine(
  shown: number,
  total: number,
  singular: string,
  plural: string
): string {
  const noun = total === 1 ? singular : plural;
  return shown === total ? `${total} ${noun}` : `${shown} of ${total} ${noun}`;
}

export function restoreCatalogRowFocus(
  node: HTMLElement,
  takeReturnFocus: () => string | null
): void {
  const key = takeReturnFocus();
  if (key === null) return;
  const focused = document.activeElement;
  if (focused !== null && focused !== document.body) return;
  [...node.querySelectorAll<HTMLElement>('[data-row-key]')]
    .find((element) => element.dataset.rowKey === key)
    ?.focus();
}
