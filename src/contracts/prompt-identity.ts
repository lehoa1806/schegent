/**
 * FR-R9-03 — Browser-pure `PromptIdentity` contract type extracted from `src/runner/prompt-identity.ts`
 * to lower `CONTRACTS_REVERSE_TYPE_EDGE_CEILINGS.runner` (`2 -> 1`).
 */
export type PromptIdentity =
  | { readonly scope: 'contract'; readonly compositionVersion: number; readonly digest: string }
  | { readonly scope: 'resume' };
