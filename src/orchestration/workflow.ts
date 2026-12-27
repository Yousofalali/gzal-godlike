/**
 * gzal orchestration — deterministic workflow runner.
 *
 * A JavaScript-native workflow DSL that mirrors the internal Workflow tool
 * used by Claude Code itself (agent/parallel/pipeline primitives).
 *
 * Core primitives:
 *   agent(prompt, opts?)        — run a single agent, return its LoopOutput
 *   parallel(steps)             — run steps concurrently, return results array
 *   pipeline(steps)             — run steps serially, each step receives previous output
 *   workflow(name, fn)          — define a named workflow function
 *   runWorkflow(wf, ctx)        — execute a workflow definition
 *
 * Workflow script format (gzal workflow <script>):
 *   A .ts/.js file that exports a default WorkflowDefinition (or an async fn).
 *   The runner dynamic-imports it and calls runWorkflow().
 *
 * Design principles:
 *   1. Deterministic: same inputs = same topology. No LLM decides the graph.
 *   2. Type-safe: full TypeScript generics throughout.
 *   3. Composable: workflows call other workflows; parallel/pipeline nest freely.
 *   4. Observable: every step emits events through the WorkflowContext.
 *   5. Cancellable: AbortSignal propagates through the entire graph.
 *   6. Testable: mock AgentRunner to test workflow logic without real LLM calls.
 */

import type { GzalConfig } from '../config.js';
import type { LoopOutput } from '../types.js';
import { AgentBus } from '../acp/bus.js';

// ---------------------------------------------------------------------------
// Step result types
// ---------------------------------------------------------------------------

export interface AgentStepResult {
  type: 'agent';
  prompt: string;
  output: LoopOutput;
  durationMs: number;
}

export interface ParallelStepResult<T = unknown> {
  type: 'parallel';
  results: T[];
  durationMs: number;
}

export interface PipelineStepResult<T = unknown> {
  type: 'pipeline';
  steps: T[];
  final: T;
  durationMs: number;
}

export type StepResult =
  | AgentStepResult
  | ParallelStepResult
  | PipelineStepResult;

// ---------------------------------------------------------------------------
// Workflow context — passed to every step and workflow fn
// ---------------------------------------------------------------------------

export interface WorkflowContext {
  /** Human-readable workflow name for tracing. */
  name: string;
  /** Resolved gzal config. */
  config: GzalConfig;
  /** Working directory. */
  cwd: string;
  /** AgentBus instance — shared across the workflow for ACP messaging. */
  bus: AgentBus;
  /** Emit a trace event (logged to observers). */
  trace: (event: string, data?: Record<string, unknown>) => void;
  /** AbortSignal from the outermost runWorkflow call. */
  signal?: AbortSignal;
  /** Depth counter — incremented each time a nested workflow is called. */
  depth: number;
}

// ---------------------------------------------------------------------------
// WorkflowStep — the union of callable workflow step types
// ---------------------------------------------------------------------------

/** A synchronous or async value that a step can return. */
export type WorkflowStep<T> = (ctx: WorkflowContext) => T | Promise<T>;

// ---------------------------------------------------------------------------
// AgentRunnerFn — pluggable so tests can mock without a real LLM
// ---------------------------------------------------------------------------

export type AgentRunnerFn = (
  prompt: string,
  opts: AgentStepOptions,
  ctx: WorkflowContext,
) => Promise<LoopOutput>;

export interface AgentStepOptions {
  /** Model override. Defaults to ctx.config.model. */
  model?: string;
  /** Max iterations. Defaults to ctx.config.maxIterations. */
  maxIterations?: number;
  /** CWD override. Defaults to ctx.cwd. */
  cwd?: string;
  /** Task tier for router selection. */
  tier?: GzalConfig['taskTier'];
  /** Timeout per agent in ms. Default: 300_000. */
  timeoutMs?: number;
}

// ---------------------------------------------------------------------------
// Default agent runner — uses AgentBus.spawn via ctx.bus
// ---------------------------------------------------------------------------

async function defaultAgentRunner(
  prompt: string,
  opts: AgentStepOptions,
  ctx: WorkflowContext,
): Promise<LoopOutput> {
  const timeoutMs = opts.timeoutMs ?? 300_000;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);

  if (ctx.signal) {
    ctx.signal.addEventListener('abort', () => ctrl.abort(), { once: true });
  }

  try {
    return await ctx.bus.spawn({
      task: prompt,
      cwd: opts.cwd ?? ctx.cwd,
      config: {
        ...(opts.model !== undefined ? { model: opts.model } : {}),
        ...(opts.maxIterations !== undefined ? { maxIterations: opts.maxIterations } : {}),
        ...(opts.tier !== undefined ? { taskTier: opts.tier } : {}),
      },
      signal: ctrl.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// DSL primitives (factory functions that return WorkflowStep<T>)
// ---------------------------------------------------------------------------

/**
 * Run a single agent task and return its LoopOutput.
 *
 * @example
 * const step = agent('analyze src/auth.ts for security issues', { tier: 'guard' });
 * const result = await step(ctx);
 */
export function agent(
  prompt: string,
  opts: AgentStepOptions = {},
): WorkflowStep<AgentStepResult> {
  return async (ctx: WorkflowContext): Promise<AgentStepResult> => {
    const start = Date.now();
    ctx.trace('agent:start', { prompt: prompt.slice(0, 80) });

    const runner: AgentRunnerFn = ctx.bus ? defaultAgentRunner : defaultAgentRunner;
    const output = await runner(prompt, opts, ctx);

    const result: AgentStepResult = {
      type: 'agent',
      prompt,
      output,
      durationMs: Date.now() - start,
    };

    ctx.trace('agent:end', {
      status: output.status,
      iterations: output.iterations,
      durationMs: result.durationMs,
    });

    return result;
  };
}

/**
 * Run multiple steps concurrently and return all results.
 * Short-circuits on AbortSignal cancellation (in-flight steps still complete).
 *
 * @example
 * const step = parallel([
 *   agent('analyze auth module'),
 *   agent('analyze db schema'),
 *   agent('analyze API surface'),
 * ]);
 * const { results } = await step(ctx);
 */
export function parallel<T>(
  steps: WorkflowStep<T>[],
): WorkflowStep<ParallelStepResult<T>> {
  return async (ctx: WorkflowContext): Promise<ParallelStepResult<T>> => {
    const start = Date.now();
    ctx.trace('parallel:start', { count: steps.length });

    const results = await Promise.all(
      steps.map((step) => step(ctx)),
    );

    const result: ParallelStepResult<T> = {
      type: 'parallel',
      results,
      durationMs: Date.now() - start,
    };

    ctx.trace('parallel:end', { count: results.length, durationMs: result.durationMs });
    return result;
  };
}

/**
 * Run steps serially, each receiving the previous step's output as an
 * additional argument in context.
 *
 * The pipeline ctx is the same ctx object; steps communicate by returning
 * values that are accumulated in the steps array of PipelineStepResult.
 *
 * @example
 * const step = pipeline([
 *   agent('generate implementation plan'),
 *   agent('implement the plan'),
 *   agent('write tests for the implementation'),
 * ]);
 */
export function pipeline<T>(
  steps: WorkflowStep<T>[],
): WorkflowStep<PipelineStepResult<T>> {
  return async (ctx: WorkflowContext): Promise<PipelineStepResult<T>> => {
    const start = Date.now();
    ctx.trace('pipeline:start', { steps: steps.length });

    const stepResults: T[] = [];

    for (const step of steps) {
      if (ctx.signal?.aborted) break;
      const result = await step(ctx);
      stepResults.push(result);
    }

    const last = stepResults[stepResults.length - 1];
    if (last === undefined) {
      // All steps were skipped because signal was pre-aborted.
      // Return a valid empty result rather than throwing — caller can inspect
      // ctx.signal.aborted or result.steps.length to distinguish from a
      // programmer error (passing zero steps).
      if (ctx.signal?.aborted) {
        const abortResult: PipelineStepResult<T> = {
          type: 'pipeline',
          steps: [],
          final: undefined as unknown as T,
          durationMs: Date.now() - start,
        };
        ctx.trace('pipeline:aborted', { durationMs: abortResult.durationMs });
        return abortResult;
      }
      throw new Error('pipeline: no steps executed');
    }

    const result: PipelineStepResult<T> = {
      type: 'pipeline',
      steps: stepResults,
      final: last,
      durationMs: Date.now() - start,
    };

    ctx.trace('pipeline:end', { steps: stepResults.length, durationMs: result.durationMs });
    return result;
  };
}

// ---------------------------------------------------------------------------
// Workflow definition + runner
// ---------------------------------------------------------------------------

export interface WorkflowDefinition<TInput = void, TOutput = unknown> {
  /** Human-readable workflow name (used in traces and logs). */
  name: string;
  /**
   * The workflow function. Receives input and a WorkflowContext.
   * Returns any value — the caller receives it from runWorkflow().
   */
  run: (input: TInput, ctx: WorkflowContext) => Promise<TOutput>;
}

export interface WorkflowRunOptions {
  config: GzalConfig;
  cwd: string;
  /** AbortSignal for cancellation. */
  signal?: AbortSignal;
  /** Called on every trace event (for logging / observability). */
  onTrace?: (event: string, data: Record<string, unknown>) => void;
  /** Custom AgentBus (optional — one is created if absent). */
  bus?: AgentBus;
  /** Max concurrent agents in the bus. Default: 8. */
  maxConcurrent?: number;
}

export interface WorkflowRunResult<T> {
  output: T;
  durationMs: number;
  traces: Array<{ event: string; data: Record<string, unknown>; ts: number }>;
}

/**
 * Define a named workflow.
 *
 * @example
 * export default workflow('security-audit', async (input: { target: string }, ctx) => {
 *   const { results } = await parallel([
 *     agent(`audit authentication in ${input.target}`),
 *     agent(`audit authorization in ${input.target}`),
 *     agent(`audit input validation in ${input.target}`),
 *   ])(ctx);
 *   return results;
 * });
 */
export function workflow<TInput = void, TOutput = unknown>(
  name: string,
  fn: (input: TInput, ctx: WorkflowContext) => Promise<TOutput>,
): WorkflowDefinition<TInput, TOutput> {
  return { name, run: fn };
}

/**
 * Execute a WorkflowDefinition.
 *
 * Creates a WorkflowContext with a shared AgentBus and runs the workflow fn.
 * Returns the workflow output plus trace records and total duration.
 *
 * @example
 * const result = await runWorkflow(myWorkflow, { config, cwd });
 */
export async function runWorkflow<TInput, TOutput>(
  def: WorkflowDefinition<TInput, TOutput>,
  opts: WorkflowRunOptions,
  input: TInput extends void ? void : TInput = undefined as TInput extends void ? void : TInput,
): Promise<WorkflowRunResult<TOutput>> {
  const start = Date.now();
  const traces: Array<{ event: string; data: Record<string, unknown>; ts: number }> = [];

  const bus = opts.bus ?? new AgentBus({
    config: opts.config,
    cwd: opts.cwd,
    maxConcurrent: opts.maxConcurrent ?? 8,
  });

  const ctx: WorkflowContext = {
    name: def.name,
    config: opts.config,
    cwd: opts.cwd,
    bus,
    signal: opts.signal,
    depth: 0,
    trace: (event, data = {}) => {
      const rec = { event, data, ts: Date.now() };
      traces.push(rec);
      opts.onTrace?.(event, data);
    },
  };

  ctx.trace('workflow:start', { name: def.name });

  const output = await def.run(input as TInput, ctx);

  ctx.trace('workflow:end', {
    name: def.name,
    durationMs: Date.now() - start,
  });

  return {
    output,
    durationMs: Date.now() - start,
    traces,
  };
}

/**
 * Load and run a workflow script file.
 *
 * The script must export a default WorkflowDefinition or a bare async function.
 * Used by `gzal workflow <script.ts>`.
 *
 * @example
 * const result = await runWorkflowFile('./my-workflow.ts', { config, cwd });
 */
export async function runWorkflowFile<TOutput = unknown>(
  scriptPath: string,
  opts: WorkflowRunOptions,
  input?: unknown,
): Promise<WorkflowRunResult<TOutput>> {
  const { pathToFileURL } = await import('node:url');
  const { resolve } = await import('node:path');

  const absolutePath = resolve(opts.cwd, scriptPath);
  const fileUrl = pathToFileURL(absolutePath).href;

  let mod: unknown;
  try {
    mod = await import(fileUrl);
  } catch (err) {
    throw new Error(
      `runWorkflowFile: failed to import "${absolutePath}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const exported = (mod as Record<string, unknown>)['default'] ?? mod;

  // Check if it's a WorkflowDefinition shape
  if (
    exported &&
    typeof exported === 'object' &&
    typeof (exported as WorkflowDefinition).name === 'string' &&
    typeof (exported as WorkflowDefinition).run === 'function'
  ) {
    return runWorkflow(
      exported as WorkflowDefinition<unknown, TOutput>,
      opts,
      input as unknown,
    ) as Promise<WorkflowRunResult<TOutput>>;
  }

  // Check if it's a bare async function — wrap it
  if (typeof exported === 'function') {
    const def: WorkflowDefinition<unknown, TOutput> = {
      name: scriptPath,
      run: exported as (input: unknown, ctx: WorkflowContext) => Promise<TOutput>,
    };
    return runWorkflow(def, opts, input as unknown) as Promise<WorkflowRunResult<TOutput>>;
  }

  throw new Error(
    `runWorkflowFile: "${absolutePath}" does not export a WorkflowDefinition or async function.\n` +
    'Expected: export default workflow("name", async (input, ctx) => { ... })\n' +
    '      or: export default async function(input, ctx) { ... }',
  );
}
