/**
 * gzal orchestration — public barrel.
 *
 * Three modules:
 *   fanout        — parallel multi-agent dispatch (bounded concurrency)
 *   shell-manager — long-running background shell process registry
 *   workflow      — deterministic JS workflow DSL (agent/parallel/pipeline)
 *
 * Sub-agent spawning is handled by AgentBus in ../acp/bus.ts;
 * the workflow runner uses it internally via ctx.bus.spawn().
 *
 * Wiring into CLI commands:
 *   gzal fanout  → import { fanout, FanoutDispatcher } from './orchestration/index.js'
 *   gzal shell   → import { ShellManager } from './orchestration/index.js'
 *   gzal workflow <script> → import { runWorkflowFile } from './orchestration/index.js'
 */

// ---------------------------------------------------------------------------
// Fanout
// ---------------------------------------------------------------------------
export {
  FanoutDispatcher,
  fanout,
} from './fanout.js';
export type {
  FanoutTask,
  FanoutTaskResult,
  FanoutResult,
  FanoutDispatcherOptions,
} from './fanout.js';

// ---------------------------------------------------------------------------
// Shell manager
// ---------------------------------------------------------------------------
export {
  ShellProcess,
  ShellManager,
} from './shell-manager.js';
export type {
  ShellProcessOptions,
  ShellProcessStatus,
  ShellLine,
  ShellProcessSnapshot,
} from './shell-manager.js';

// ---------------------------------------------------------------------------
// Workflow DSL
// ---------------------------------------------------------------------------
export {
  agent,
  parallel,
  pipeline,
  workflow,
  runWorkflow,
  runWorkflowFile,
} from './workflow.js';
export type {
  AgentStepOptions,
  AgentStepResult,
  ParallelStepResult,
  PipelineStepResult,
  StepResult,
  WorkflowContext,
  WorkflowDefinition,
  WorkflowRunOptions,
  WorkflowRunResult,
  WorkflowStep,
  AgentRunnerFn,
} from './workflow.js';
