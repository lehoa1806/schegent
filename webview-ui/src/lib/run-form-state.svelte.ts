// Round 10 L174 — shared composition form state, derived error/overwrite views,
// and in-flight abort controller shared across RunLauncher, WorkflowContinuation,
// and WorkflowTriggerForm. Each form keeps its own submit and result-mapping code.

import {
  composeRunRequest,
  errorsByField as mapErrorsByField,
  overwriteRequestedPorts,
  supplementalErrors as mapSupplementalErrors,
  type Composition
} from './run-composition';
import type { PipelineInputPort, PipelineOutputPort } from './snapshot-types';
import type { RunRequestFieldError } from '../../../src/contracts/run-request';

export interface RunFormStateOptions {
  readonly getPipelineId: () => string;
  readonly getInputPorts: () => readonly PipelineInputPort[];
  readonly getOutputPorts: () => readonly PipelineOutputPort[];
  readonly initialInputs?: Record<string, string>;
  readonly initialSupplemental?: Record<string, string>;
}

export interface RunFormState {
  inputValues: Record<string, string>;
  supplementalValues: Record<string, string>;
  outputTargets: Record<string, string>;
  sideEffectConfirmed: Record<string, boolean>;
  overwriteConfirmed: Record<string, string>;
  fieldErrors: readonly RunRequestFieldError[];
  statusMessage: string | null;
  pending: boolean;
  submittedSupplementalKeys: readonly string[];
  readonly composition: Composition;
  readonly errorsByField: ReadonlyMap<string, string>;
  readonly supplementalErrors: ReadonlyMap<string, string>;
  readonly overwriteRequested: ReadonlySet<string>;
  setInput(portId: string, value: string): void;
  setSupplemental(key: string, value: string): void;
  setOutputTarget(portId: string, value: string): void;
  setSideEffect(portId: string, confirmed: boolean): void;
  confirmOverwrite(portId: string, confirmedTarget: string): void;
  clearOverwriteConfirmed(): void;
  reset(): void;
  beginSubmission(): AbortController;
  abortSubmission(): void;
}

export function createRunFormState(options: RunFormStateOptions): RunFormState {
  let inputValues = $state<Record<string, string>>({ ...(options.initialInputs ?? {}) });
  let supplementalValues = $state<Record<string, string>>({ ...(options.initialSupplemental ?? {}) });
  let outputTargets = $state<Record<string, string>>({});
  let sideEffectConfirmed = $state<Record<string, boolean>>({});
  let overwriteConfirmed = $state<Record<string, string>>({});
  let fieldErrors = $state<readonly RunRequestFieldError[]>([]);
  let statusMessage = $state<string | null>(null);
  let pending = $state(false);
  let submittedSupplementalKeys = $state<readonly string[]>([]);

  const composition = $derived(
    composeRunRequest({
      pipelineId: options.getPipelineId(),
      inputPorts: options.getInputPorts(),
      outputPorts: options.getOutputPorts(),
      inputValues,
      supplementalValues,
      outputTargets,
      sideEffectConfirmed,
      overwriteConfirmed
    })
  );
  const errorsByField = $derived(mapErrorsByField(fieldErrors));
  const supplementalErrors = $derived(mapSupplementalErrors(fieldErrors, submittedSupplementalKeys));
  const overwriteRequested = $derived(overwriteRequestedPorts(fieldErrors));

  let submission: AbortController | null = null;

  return {
    get inputValues() {
      return inputValues;
    },
    set inputValues(v) {
      inputValues = v;
    },
    get supplementalValues() {
      return supplementalValues;
    },
    set supplementalValues(v) {
      supplementalValues = v;
    },
    get outputTargets() {
      return outputTargets;
    },
    set outputTargets(v) {
      outputTargets = v;
    },
    get sideEffectConfirmed() {
      return sideEffectConfirmed;
    },
    set sideEffectConfirmed(v) {
      sideEffectConfirmed = v;
    },
    get overwriteConfirmed() {
      return overwriteConfirmed;
    },
    set overwriteConfirmed(v) {
      overwriteConfirmed = v;
    },
    get fieldErrors() {
      return fieldErrors;
    },
    set fieldErrors(v) {
      fieldErrors = v;
    },
    get statusMessage() {
      return statusMessage;
    },
    set statusMessage(v) {
      statusMessage = v;
    },
    get pending() {
      return pending;
    },
    set pending(v) {
      pending = v;
    },
    get submittedSupplementalKeys() {
      return submittedSupplementalKeys;
    },
    set submittedSupplementalKeys(v) {
      submittedSupplementalKeys = v;
    },
    get composition() {
      return composition;
    },
    get errorsByField() {
      return errorsByField;
    },
    get supplementalErrors() {
      return supplementalErrors;
    },
    get overwriteRequested() {
      return overwriteRequested;
    },
    setInput(portId, value) {
      inputValues = { ...inputValues, [portId]: value };
    },
    setSupplemental(key, value) {
      supplementalValues = { ...supplementalValues, [key]: value };
    },
    setOutputTarget(portId, value) {
      outputTargets = { ...outputTargets, [portId]: value };
      if (Object.hasOwn(overwriteConfirmed, portId)) {
        const { [portId]: _cleared, ...rest } = overwriteConfirmed;
        overwriteConfirmed = rest;
      }
    },
    setSideEffect(portId, confirmed) {
      sideEffectConfirmed = { ...sideEffectConfirmed, [portId]: confirmed };
    },
    confirmOverwrite(portId, confirmedTarget) {
      overwriteConfirmed = { ...overwriteConfirmed, [portId]: confirmedTarget };
    },
    clearOverwriteConfirmed() {
      overwriteConfirmed = {};
    },
    reset() {
      inputValues = {};
      supplementalValues = {};
      outputTargets = {};
      sideEffectConfirmed = {};
      overwriteConfirmed = {};
      fieldErrors = [];
      statusMessage = null;
      submittedSupplementalKeys = [];
    },
    beginSubmission() {
      const controller = new AbortController();
      submission = controller;
      return controller;
    },
    abortSubmission() {
      submission?.abort();
    }
  };
}
