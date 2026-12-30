<script lang="ts">
  // Feature 351 (FR-R10-08 S03 — L187 Gap 2, Hard Rule 30):
  // Explicit operator confirmation banner for releasing held-uncertain quota
  // permits after verifying that the interrupted backend process has stopped.

  import type { ControlUncertainPermitProjection } from '../../lib/snapshot-types';

  interface Props {
    readonly permits: readonly ControlUncertainPermitProjection[];
    readonly isPrimary: boolean;
    readonly commandPending: boolean;
    readonly onRelease: (permitId: string) => Promise<void> | void;
  }

  const p: Props = $props();
  let confirmedStopped = $state(false);
  const permitKey = $derived(p.permits.map((item) => item.permitId).join('\u0000'));
  $effect(() => {
    void permitKey;
    confirmedStopped = false;
  });
</script>

{#if p.permits.length > 0}
  <div
    class="cb-uncertain-banner"
    data-testid="candidate-block-uncertain-permits-banner"
    role="alert"
  >
    <strong>Held-uncertain quota permit{p.permits.length > 1 ? 's' : ''}:</strong>
    <span>
      Verify the backend process is stopped before releasing shared quota capacity.
    </span>
    <label class="cb-uncertain-confirm">
      <input
        type="checkbox"
        data-testid="uncertain-permit-confirm-checkbox"
        checked={confirmedStopped}
        disabled={p.commandPending || !p.isPrimary}
        onchange={(e) => (confirmedStopped = e.currentTarget.checked)}
      />
      <span>I have verified the backend process is stopped</span>
    </label>
    <ul class="cb-uncertain-list">
      {#each p.permits as permit (permit.permitId)}
        <li class="cb-uncertain-row" data-testid="uncertain-permit-row-{permit.permitId}">
          <span>
            <code>{permit.permitId}</code> (attempt <code>{permit.attemptId}</code> ·
            quotas: {permit.quotaIds.join(', ')}{#if permit.uncertainReason} · {permit.uncertainReason}{/if})
          </span>
          {#if p.isPrimary}
            <button
              type="button"
              class="cb-uncertain-btn"
              data-testid="release-uncertain-permit-btn-{permit.permitId}"
              disabled={p.commandPending || !confirmedStopped}
              onclick={() => {
                confirmedStopped = false;
                void p.onRelease(permit.permitId);
              }}
            >
              Release uncertain permit
            </button>
          {/if}
        </li>
      {/each}
    </ul>
  </div>
{/if}

<style>
  .cb-uncertain-banner { display: flex; flex-direction: column; gap: 4px; padding: 6px 8px; border: 1px solid var(--schegent-border); border-radius: var(--schegent-radius); font-size: 0.8em; }
  .cb-uncertain-confirm { display: inline-flex; align-items: center; gap: 4px; }
  .cb-uncertain-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 4px; }
  .cb-uncertain-row { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 6px; }
  .cb-uncertain-btn { padding: 3px 8px; font-size: 0.78em; background: var(--schegent-button-secondary-bg); color: var(--schegent-button-secondary-fg); border: 1px solid var(--schegent-border); border-radius: var(--schegent-radius); cursor: pointer; }
  .cb-uncertain-btn:disabled { cursor: default; opacity: 0.55; }
</style>
