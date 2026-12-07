<script lang="ts">
  import { untrack } from 'svelte';
  import type {
    CutoverAuthorityMode,
    StorageAuthorityDiagnostics
  } from '../../../src/contracts/sqlite-store/schema-types';
  import { requestStorageDetails } from '../lib/storage-details-ipc';

  const MODE_META: Record<
    CutoverAuthorityMode,
    { readonly label: string; readonly tone: string }
  > = {
    'sqlite-primary': { label: 'SQLite primary (read/write)', tone: 's-ok' },
    'sqlite-readonly': { label: 'SQLite read-only snapshot', tone: 's-warn' },
    'sqlite-unavailable-post-cutover': { label: 'SQLite unavailable (fail-closed)', tone: 's-err' },
    'pre-cutover': { label: 'Pre-cutover legacy Memento', tone: 's-idle' }
  };

  let loading = $state(false);
  let authority = $state<StorageAuthorityDiagnostics | null>(null);
  let loadedOnce = $state(false);
  let requestGen = 0;

  $effect(() => {
    untrack(() => {
      void refreshAuthority();
    });
  });

  async function refreshAuthority(): Promise<void> {
    const gen = ++requestGen;
    loading = true;
    const response = await requestStorageDetails();
    if (gen !== requestGen) return;
    loading = false;
    loadedOnce = true;
    authority = response.ok ? (response.value.authority ?? response.authority ?? null) : (response.authority ?? null);
  }
</script>

<section class="card storage-authority" aria-label="Operational storage authority" data-testid="storage-authority-card">
  <div class="titlerow">
    <h2>Storage authority</h2>
    <div class="storage-actions">
      {#if authority !== null}
        {@const meta = MODE_META[authority.mode]}
        <span class="chip {meta.tone}" data-testid="storage-authority-mode" data-mode={authority.mode}>
          <span class="dot"></span>{meta.label}
        </span>
      {:else if loadedOnce}
        <span class="chip s-idle" data-testid="storage-authority-unavailable">
          <span class="dot"></span>Unavailable
        </span>
      {/if}
      <button
        type="button"
        class="btn icon-btn"
        aria-label="Refresh storage authority diagnostics"
        disabled={loading}
        data-testid="storage-authority-refresh"
        onclick={() => {
          if (!loading) void refreshAuthority();
        }}
      >Refresh</button>
    </div>
  </div>

  {#if authority === null}
    <p class="empty small muted">
      {loadedOnce ? 'Storage authority diagnostics were not reported by the host.' : 'Reading storage authority…'}
    </p>
  {:else}
    <dl class="kv">
      <dt>Mode</dt>
      <dd class="mono">{authority.mode}</dd>
      {#if authority.reason !== null}
        <dt>Reason</dt>
        <dd class="mono" data-testid="storage-authority-reason">{authority.reason}</dd>
      {/if}
      <dt>Integrity check</dt>
      <dd class="mono" data-testid="storage-authority-integrity">
        {authority.integrity.status} (shutdown: {authority.integrity.shutdownStateAtOpen}{authority.integrity.offloaded ? ', off-thread' : ''}{authority.integrity.reason !== null ? `, ${authority.integrity.reason}` : ''})
      </dd>
      <dt>Corrupt KV keys</dt>
      <dd class="mono" data-testid="storage-authority-corrupt-kv">
        {#if authority.corruptKvKeys.length === 0}
          0
        {:else}
          {authority.corruptKvKeys.length} ({authority.corruptKvKeys.join(', ')})
        {/if}
      </dd>
      <dt>Over-depth intents</dt>
      <dd class="mono" data-testid="storage-authority-over-depth">{authority.overDepthTerminalIntentCount}</dd>
    </dl>
  {/if}
</section>

<style>
  .storage-authority {
    margin-top: 12px;
  }
  .storage-actions {
    display: flex;
    align-items: center;
    gap: 8px;
  }
</style>
