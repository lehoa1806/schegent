/**
 * Round 10 L130 — shared string bounding, field-error limits, and frozen field
 * error builders used across the Phase, Pipeline, Workflow, and process-YAML
 * validators so limits and builders stay in one place.
 */

import { PIPELINE_ID_MAX_LEN, type PipelineFieldError } from '../contracts/pipeline-definitions';
import { WORKFLOW_ID_MAX_LEN, type WorkflowFieldError } from '../contracts/workflow-definitions';

export const VALIDATION_ERROR_MESSAGE_MAX = 512;
export const VALIDATION_ERROR_CODE_MAX = 64;
export const WORKFLOW_ERROR_FIELD_MAX = 48;
export const PIPELINE_ERROR_FIELD_MAX = 32;
export const PHASE_ERROR_FIELD_MAX = 48;

export function bounded(value: string, max: number): string {
  return value.length <= max ? value : value.slice(0, max);
}

export function makeWorkflowFieldError(
  workflowId: string,
  field: string,
  code: string,
  message: string
): WorkflowFieldError {
  return Object.freeze({
    workflowId: bounded(workflowId || '?', WORKFLOW_ID_MAX_LEN),
    field: bounded(field, WORKFLOW_ERROR_FIELD_MAX),
    code: bounded(code, VALIDATION_ERROR_CODE_MAX),
    message: bounded(message, VALIDATION_ERROR_MESSAGE_MAX)
  });
}

export function makePipelineFieldError(
  pipelineId: string,
  field: string,
  code: string,
  message: string
): PipelineFieldError {
  return Object.freeze({
    pipelineId: bounded(pipelineId || '?', PIPELINE_ID_MAX_LEN),
    field: bounded(field, PIPELINE_ERROR_FIELD_MAX),
    code: bounded(code, VALIDATION_ERROR_CODE_MAX),
    message: bounded(message, VALIDATION_ERROR_MESSAGE_MAX)
  });
}
