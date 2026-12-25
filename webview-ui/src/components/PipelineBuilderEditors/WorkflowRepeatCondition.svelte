<script lang="ts">
  // M092 — Repeat stop-condition editor: shows grouped (`all`/`any`) conditions read-only
  // without overwriting them, and matches value controls to operator arity (`exists` = none,
  // `in` = homogeneous list up to MAX_IN_VALUES, all other operators = single literal).
  import {
    formatConditionSummary,
    MAX_IN_VALUES,
    TYPED_CONDITION_OPERATORS,
    type TypedCondition,
    type TypedLeaf,
    type TypedOperator,
  } from "../../lib/snapshot-types";
  import { conditionRightArity } from "./workflow-catalog-state";
  import {
    parseRepeatRightLiteral,
    repeatConditionLeaf,
    withRepeatOperator,
    withRepeatValues,
  } from "./workflow-node-control";
  import { OPERATOR_WORDS } from "./workflow-field-words";

  interface Props {
    readonly until: TypedCondition;
    readonly readonly: boolean;
    readonly onchange: (until: TypedCondition) => void;
  }

  const p: Props = $props();

  const leaf = $derived(repeatConditionLeaf(p.until));
  const arity = $derived(leaf ? conditionRightArity(leaf.operator) : "none");
  const listValues = $derived.by(() => {
    if (!leaf || arity !== "list") return [] as readonly string[];
    const right = leaf.right;
    if (Array.isArray(right) && right.length > 0) return right.map((item) => String(item));
    return right !== undefined ? [String(right)] : [""];
  });

  function emitLeaf(next: TypedLeaf): void {
    p.onchange({ version: 1, kind: "typed", test: next });
  }

  function updateListValue(idx: number, raw: string): void {
    if (!leaf) return;
    const nextTexts = listValues.map((val, i) => (i === idx ? raw : val));
    emitLeaf(withRepeatValues(leaf, nextTexts));
  }

  function removeListValue(idx: number): void {
    if (!leaf || listValues.length <= 1) return;
    const nextTexts = listValues.filter((_, i) => i !== idx);
    emitLeaf(withRepeatValues(leaf, nextTexts));
  }

  function addListValue(): void {
    if (!leaf || listValues.length >= MAX_IN_VALUES) return;
    emitLeaf(withRepeatValues(leaf, [...listValues, ""]));
  }
</script>

{#if leaf === null}
  <div class="cond-group" data-testid="repeat-until-summary">
    <p class="mono">{formatConditionSummary(p.until, false)}</p>
    <p class="inh">This condition is a group of comparisons. It is kept as stored.</p>
  </div>
{:else}
  <div class="cond">
    <label class="field full">
      <span>Until result field</span>
      <input
        type="text"
        class="input mono"
        data-testid="repeat-until-field"
        value={leaf.left.source === "result-field" ? leaf.left.fieldId : ""}
        disabled={p.readonly}
        oninput={(event) =>
          emitLeaf({
            ...leaf,
            left: { source: "result-field", fieldId: event.currentTarget.value.trim() },
          })}
      />
    </label>
    <label class="field">
      <span>Comparison</span>
      <select
        class="input"
        data-testid="repeat-until-operator"
        value={leaf.operator}
        disabled={p.readonly}
        onchange={(event) =>
          emitLeaf(withRepeatOperator(leaf, event.currentTarget.value as TypedOperator))}
      >
        {#each TYPED_CONDITION_OPERATORS as op (op)}
          <option value={op}>{OPERATOR_WORDS[op]}</option>
        {/each}
      </select>
    </label>

    {#if arity === "one"}
      <label class="field">
        <span>Value</span>
        <input
          type="text"
          class="input"
          data-testid="repeat-until-value"
          value={Array.isArray(leaf.right) ? String(leaf.right.at(0) ?? "") : String(leaf.right ?? "")}
          disabled={p.readonly}
          oninput={(event) =>
            emitLeaf({
              ...leaf,
              right: parseRepeatRightLiteral(event.currentTarget.value),
            })}
        />
      </label>
    {:else if arity === "list"}
      {#each listValues as val, idx (idx)}
        <div class="full wf-cond-value">
          <label class="field">
            <span>Value {idx + 1}</span>
            <input
              type="text"
              class="input"
              data-testid="repeat-until-value-{idx}"
              value={val}
              disabled={p.readonly}
              oninput={(event) => updateListValue(idx, event.currentTarget.value)}
            />
          </label>
          {#if !p.readonly && listValues.length > 1}
            <button
              type="button"
              class="icon-btn"
              data-testid="repeat-until-remove-value-{idx}"
              aria-label="Remove value {idx + 1}"
              onclick={() => removeListValue(idx)}
              ><svg class="i" aria-hidden="true"><use href="#i-x"></use></svg></button
            >
          {/if}
        </div>
      {/each}
      {#if !p.readonly && listValues.length < MAX_IN_VALUES}
        <p class="full wf-cond-add">
          <button
            type="button"
            class="linkbtn"
            data-testid="repeat-until-add-value"
            onclick={addListValue}>Add a value</button
          >
        </p>
      {/if}
    {/if}
  </div>
{/if}
