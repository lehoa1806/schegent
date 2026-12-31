<script lang="ts">
  // Feature 029 T015 — render a multi-line string inside <pre><code>
  // with horizontal scroll, vertical max-height, a copy-to-clipboard
  // affordance, and an expand toggle for very long blocks. The
  // component is a pure renderer: it never mutates the input text.
  //
  // The host has already sanitized any string leaves before the IPC
  // boundary (see src/services/phase-log/phase-log-reader.ts) and the
  // single-sanitization-point invariant is preserved. We never use
  // `{@html}` for operator-influenced strings (FR-017).

  import { copyText } from '../../../lib/copy-text';

  interface Props {
    readonly text: string;
    readonly language?: string;
    readonly maxLines?: number;
  }

  let { text, language, maxLines = 800 }: Props = $props();

  const lineStats = $derived.by(() => {
    if (text.length === 0) return { lineCount: 0, previewEnd: 0 };
    let count = 1;
    let previewEnd = text.length;
    let idx = text.indexOf('\n');
    while (idx !== -1) {
      if (count === maxLines) previewEnd = idx;
      count += 1;
      idx = text.indexOf('\n', idx + 1);
    }
    return { lineCount: count, previewEnd };
  });
  const lineCount = $derived(lineStats.lineCount);
  const canExpand = $derived(lineCount > maxLines);

  let expanded = $state(false);

  // When the block is over `maxLines`, collapse by default and show
  // only the first `maxLines` lines. The user expands explicitly.
  const displayedText = $derived(
    canExpand && !expanded ? text.slice(0, lineStats.previewEnd) : text
  );

  let copiedFlash = $state(false);
  let flashTimeout: ReturnType<typeof setTimeout> | null = null;

  $effect(() => () => {
    if (flashTimeout !== null) {
      clearTimeout(flashTimeout);
      flashTimeout = null;
    }
  });

  async function handleCopy(): Promise<void> {
    const ok = await copyText(text);
    if (!ok) return;
    copiedFlash = true;
    if (flashTimeout !== null) clearTimeout(flashTimeout);
    flashTimeout = setTimeout(() => {
      copiedFlash = false;
      flashTimeout = null;
    }, 1500);
  }

  function handleExpandToggle(): void {
    expanded = !expanded;
  }
</script>

<!-- Drawn in the redesign's terms: a framed monospace block on the editor ground, its two actions
     small and quiet above it. -->
<div class="multiline-code-block" data-testid="multiline-code-block">
  <div class="code-actions">
    {#if canExpand}
      <button
        type="button"
        class="action"
        data-testid="multiline-expand"
        onclick={handleExpandToggle}
      >
        {expanded ? 'Collapse' : `Expand (${lineCount} lines)`}
      </button>
    {/if}
    <button
      type="button"
      class="action"
      data-testid="multiline-copy"
      onclick={handleCopy}
      aria-label="Copy text"
    >
      {copiedFlash ? 'Copied' : 'Copy'}
    </button>
  </div>
  <pre class="block" class:collapsed={canExpand && !expanded}><code
      data-lang={language ?? null}>{displayedText}</code></pre>
  {#if canExpand && !expanded}
    <div class="overflow-hint">
      … {lineCount - maxLines} more lines (Expand to view)
    </div>
  {/if}
</div>

<style>
  .multiline-code-block {
    display: flex;
    flex-direction: column;
    gap: var(--schegent-space-1);
    margin: var(--schegent-space-1) 0;
  }
  .code-actions {
    display: flex;
    gap: var(--schegent-space-1);
    justify-content: flex-end;
  }
  .action {
    padding: 1px var(--schegent-space-2);
    border: 1px solid var(--schegent-border);
    border-radius: var(--schegent-radius-sm);
    background: transparent;
    color: var(--schegent-muted-fg);
    font-size: var(--schegent-text-caption);
    cursor: pointer;
  }
  .action:hover {
    background: var(--schegent-list-hover);
    color: var(--schegent-fg);
  }
  pre.block {
    margin: 0;
    padding: var(--schegent-space-2) var(--schegent-space-2-5);
    background: var(--schegent-bg);
    border: 1px solid var(--schegent-border);
    border-radius: var(--schegent-radius-sm);
    overflow-x: auto;
    overflow-y: auto;
    max-height: 24rem;
    font-family: var(--schegent-mono-font);
    font-size: inherit;
    line-height: 1.45;
  }
  pre.block.collapsed {
    max-height: 12rem;
  }
  pre.block > code {
    /* Honour newlines and preserve column alignment. */
    white-space: pre;
    display: block;
  }
  .overflow-hint {
    color: var(--schegent-muted-fg);
    font-size: var(--schegent-text-caption);
    text-align: right;
  }
</style>
