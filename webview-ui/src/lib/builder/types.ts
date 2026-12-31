import type {
  CandidateBlockControl,
  PhaseBinding,
  PhaseCatalogSourceRecord,
  PhaseDefinition,
  PhaseSourceStatus,
  PipelineCatalogSourceRecord,
  PipelineDefinition,
  PipelineExecutionDefaults,
  PipelineInputPort,
  PipelineInputPortType,
  PipelineOutputPort,
  PipelineOutputPortType,
  PipelineSourceStatus,
  RetryCapOutcome,
  WorkflowBinding,
  WorkflowCatalogFieldErrorProjection,
  WorkflowCatalogPortProjection,
  WorkflowConnection,
  WorkflowDecisionResults,
  WorkflowInputPort,
  WorkflowNode,
  WorkflowOutputPort,
  WorkflowSourceStatus
} from '../snapshot-types';

export interface PipelinePortPatch {
  readonly portId?: string;
  readonly label?: string;
  readonly type?: PipelineInputPortType | PipelineOutputPortType;
  readonly required?: boolean;
  readonly description?: string;
}

export type MutablePipeline = Omit<PipelineDefinition, 'phases'> & {
  phases: string[];
  version: number;
  inputs: PipelineInputPort[];
  outputs: PipelineOutputPort[];
  bindings: PhaseBinding[];
  executionDefaults?: PipelineExecutionDefaults;
  recommendedNext: string[];
  sourceKey: string;
  sourceStatus: PipelineSourceStatus;
  sourceErrors: PipelineCatalogSourceRecord['errors'];
  persisted: boolean;
};

export type MutablePhase = {
  id: string;
  name: string;
  description?: string;
  version: number;
  instruction?: string;
  skill?: string;
  model?: string;
  effort?: PhaseDefinition['effort'];
  timeoutSeconds?: number;
  loopable?: boolean;
  retryCondition?: string;
  isRequired?: boolean;
  onRetryCap?: RetryCapOutcome;
  forceContinueOnRetryCap?: boolean;
  runner?: PhaseDefinition['runner'];
  sourceKey: string;
  sourceStatus: PhaseSourceStatus;
  sourceErrors: PhaseCatalogSourceRecord['errors'];
  modelAvailable?: boolean;
  persisted: boolean;
  [key: string]: unknown;
};

export type BuilderTab = 'phases' | 'workflows' | 'models';

export interface WorkflowBreadcrumbEntry {
  readonly sourceKey: string;
  readonly workflowId: string;
  readonly name: string;
  readonly fromNodeId?: string;
}

export type PhaseEditState = {
  rawJsonMode: boolean;
};

export type MutableWorkflow = {
  workflowId: string;
  name: string;
  description?: string;
  version: number;
  inputs?: WorkflowInputPort[];
  outputs?: WorkflowOutputPort[];
  nodes: WorkflowNode[];
  connections: WorkflowConnection[];
  bindings?: WorkflowBinding[];
  startNodeIds: string[];
  executionDefaults?: PipelineExecutionDefaults;
  recommendedNext?: string[];
  control?: CandidateBlockControl;
  decisionResults?: WorkflowDecisionResults;
  sourceKey: string;
  sourceStatus: WorkflowSourceStatus;
  sourceErrors: readonly WorkflowCatalogFieldErrorProjection[];
  persisted: boolean;
  derivedInputs: readonly WorkflowCatalogPortProjection[];
  derivedOutputs: readonly WorkflowCatalogPortProjection[];
};
