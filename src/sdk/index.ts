/**
 * gzal SDK — programmatic embedding API.
 *
 * Exposes the full gzal loop as a typed, importable library.
 * Zero CLI dependency. No process.exit(), no printHelp().
 *
 * Usage (ESM):
 *   import { gzal, createGzalClient, GzalClient } from 'gzal/sdk';
 *
 *   // One-shot:
 *   const output = await gzal('refactor src/auth.ts', { cwd: '/project' });
 *
 *   // Stateful client (reuse provider/router across calls):
 *   const client = createGzalClient({ cwd: '/project', model: 'claude-opus-4-8' });
 *   const output = await client.run('refactor src/auth.ts');
 *   for await (const event of client.stream('explain the codebase')) { ... }
 */

import { resolve } from 'node:path';
import { loadConfig } from '../config.js';
import type { GzalConfig } from '../config.js';
import type {
  LoopOutput,
  TaskTier,
  ProviderConfig,
  RouterConfig,
  StreamChunk,
  Message,
} from '../types.js';

// ---------------------------------------------------------------------------
// Public option types
// ---------------------------------------------------------------------------

export interface GzalRunOptions {
  /** Working directory. Default: process.cwd(). */
  cwd?: string;
  /** Model override. Default: config or 'claude-sonnet-4-6'. */
  model?: string;
  /** Task tier for provider routing. Default: 'implement'. */
  tier?: TaskTier;
  /** Max loop iterations. Default: 20. */
  maxIterations?: number;
  /** Budget cap in USD. Default: 5.00. */
  maxBudgetUsd?: number;
  /** If true, no writes are performed. */
  dryRun?: boolean;
  /** Verbose tool-call logging to stderr. */
  verbose?: boolean;
  /** Full config override — merged on top of file/env config. */
  config?: Partial<GzalConfig>;
  /** RouterConfig override — merged on top of defaults. */
  router?: Partial<RouterConfig>;
  /** Abort signal for cooperative cancellation. */
  signal?: AbortSignal;
  /** Called after each iteration with progress state. */
  onIteration?: (state: IterationEvent) => void;
}

export interface GzalStreamOptions extends GzalRunOptions {
  /** Additional messages to prepend as conversation history. */
  priorMessages?: Message[];
  /** Provider config override for single-stream calls. */
  providerOverride?: Partial<ProviderConfig>;
}

export interface GzalClientOptions {
  /** Working directory. Default: process.cwd(). */
  cwd?: string;
  /** Default model for this client instance. */
  model?: string;
  /** Default task tier. */
  tier?: TaskTier;
  /** Full config override applied to every call. */
  config?: Partial<GzalConfig>;
  /** RouterConfig — applied once at client construction. */
  router?: Partial<RouterConfig>;
}

export interface IterationEvent {
  iteration: number;
  maxIterations: number;
  model: string;
  lastText: string;
  toolCallCount: number;
  elapsedMs: number;
}

// ---------------------------------------------------------------------------
// Internal: build a fully-resolved config from options
// ---------------------------------------------------------------------------

function resolveConfig(opts: GzalRunOptions): { config: GzalConfig; cwd: string } {
  const cwd = resolve(opts.cwd ?? process.cwd());
  const base = loadConfig(cwd);

  const merged: GzalConfig = {
    ...base,
    ...opts.config,
  };

  if (opts.model) {
    merged.model = opts.model;
    merged.provider = { ...merged.provider, model: opts.model };
  }
  if (opts.tier) merged.taskTier = opts.tier;
  if (opts.maxIterations !== undefined) merged.maxIterations = opts.maxIterations;
  if (opts.maxBudgetUsd !== undefined) merged.maxBudgetUsd = opts.maxBudgetUsd;
  if (opts.dryRun !== undefined) merged.dryRun = opts.dryRun;
  if (opts.verbose !== undefined) merged.verbose = opts.verbose;
  if (opts.router) {
    merged.router = {
      ...merged.router,
      ...opts.router,
      tiers: { ...merged.router.tiers, ...(opts.router.tiers ?? {}) },
    };
  }

  return { config: merged, cwd };
}

// ---------------------------------------------------------------------------
// gzal() — top-level one-shot function
// ---------------------------------------------------------------------------

/**
 * Run a task through the gzal orchestrator and return the result.
 *
 * @example
 * const result = await gzal('refactor src/auth.ts', {
 *   cwd: '/my/project',
 *   tier: 'implement',
 *   maxIterations: 15,
 * });
 * console.log(result.status, result.summary);
 */
export async function gzal(task: string, opts: GzalRunOptions = {}): Promise<LoopOutput> {
  const { config, cwd } = resolveConfig(opts);

  const { Orchestrator } = await import('../orchestrator.js');
  const { createRouter } = await import('../providers/index.js');

  const router = createRouter({ tiers: config.router.tiers });

  let provider;
  try {
    const decision = await router.select(config.taskTier ?? 'implement');
    provider = decision.provider;
  } catch {
    provider = undefined;
  }

  const orchestrator = new Orchestrator({
    config,
    cwd,
    task,
    provider,
    signal: opts.signal,
    onIteration: opts.onIteration
      ? (state) => opts.onIteration!({
          iteration: state.iteration,
          maxIterations: state.maxIterations,
          model: state.model,
          lastText: state.lastAssistantText,
          toolCallCount: state.toolCallCount,
          elapsedMs: state.elapsedMs,
        })
      : undefined,
  });

  return orchestrator.run();
}

// ---------------------------------------------------------------------------
// gzalStream() — streaming wrapper over a single provider call
// ---------------------------------------------------------------------------

/**
 * Stream a single model call (non-loop, no tool execution).
 * Useful for embedding gzal as a streaming chat backend.
 *
 * @example
 * for await (const chunk of gzalStream('Explain async/await', { cwd })) {
 *   if (chunk.type === 'text_delta') process.stdout.write(chunk.text ?? '');
 * }
 */
export async function* gzalStream(
  prompt: string,
  opts: GzalStreamOptions = {},
): AsyncIterable<StreamChunk> {
  const { config } = resolveConfig(opts);

  const { createRouter } = await import('../providers/index.js');
  const router = createRouter({ tiers: config.router.tiers });

  const decision = await router.select(config.taskTier ?? 'implement');
  const provider = decision.provider;

  const messages: Message[] = [
    ...(opts.priorMessages ?? []),
    { role: 'user', content: prompt },
  ];

  yield* provider.stream(messages, {
    ...config.provider,
    ...(opts.providerOverride ?? {}),
  });
}

// ---------------------------------------------------------------------------
// GzalClient — stateful client that caches router/provider
// ---------------------------------------------------------------------------

/**
 * Stateful gzal client. Creates the router once and reuses it across calls.
 *
 * @example
 * const client = createGzalClient({ cwd: '/project', model: 'claude-opus-4-8' });
 * const out = await client.run('fix the auth bug');
 * for await (const chunk of client.stream('explain the changes')) {
 *   process.stdout.write(chunk.text ?? '');
 * }
 */
export class GzalClient {
  private readonly opts: GzalClientOptions;

  constructor(opts: GzalClientOptions = {}) {
    this.opts = opts;
  }

  /**
   * Run a task through the orchestrator loop.
   * Accepts per-call option overrides merged on top of client defaults.
   */
  async run(task: string, overrides: GzalRunOptions = {}): Promise<LoopOutput> {
    return gzal(task, {
      cwd: this.opts.cwd,
      model: this.opts.model,
      tier: this.opts.tier,
      config: this.opts.config,
      router: this.opts.router,
      ...overrides,
    });
  }

  /**
   * Stream a single model call (non-loop).
   * Merges client defaults with per-call overrides.
   */
  stream(prompt: string, overrides: GzalStreamOptions = {}): AsyncIterable<StreamChunk> {
    return gzalStream(prompt, {
      cwd: this.opts.cwd,
      model: this.opts.model,
      tier: this.opts.tier,
      config: this.opts.config,
      router: this.opts.router,
      ...overrides,
    });
  }

  /**
   * Run a task with an AbortController for timeout/cancellation.
   *
   * @example
   * const { output, abort } = client.runCancellable('long task');
   * setTimeout(() => abort(), 30_000); // cancel after 30s
   * const result = await output;
   */
  runCancellable(
    task: string,
    overrides: GzalRunOptions = {},
  ): { output: Promise<LoopOutput>; abort: () => void } {
    const controller = new AbortController();
    const output = this.run(task, { ...overrides, signal: controller.signal });
    return { output, abort: () => controller.abort() };
  }
}

/**
 * Factory function — alias for `new GzalClient(opts)`.
 *
 * @example
 * const client = createGzalClient({ cwd: process.cwd() });
 */
export function createGzalClient(opts: GzalClientOptions = {}): GzalClient {
  return new GzalClient(opts);
}

// ---------------------------------------------------------------------------
// Re-export core types callers need
// ---------------------------------------------------------------------------
export type {
  LoopOutput,
  TaskTier,
  ProviderConfig,
  RouterConfig,
  StreamChunk,
  Message,
} from '../types.js';
export type { GzalConfig } from '../config.js';
